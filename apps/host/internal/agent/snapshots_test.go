package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Kantel takes not_found to say that nothing of a snapshot is left on the host, a copy it had only begun to fetch included.
func TestDeletingASnapshotLeavesNothingOfIt(t *testing.T) {
	root := t.TempDir()
	tier, err := microvm.New(microvm.Config{Root: root, Sizes: microvm.DefaultSizes, SpoolMaxMiB: -1, Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	defer tier.Close()
	h := newLifecycleHost(t, newLifecycleTier())
	h.tiers[microvm.Tier] = tier
	published := func(id string) string { return filepath.Join(root, "snapshots", id) }
	begun := func(id string) string { return filepath.Join(root, "snapshot-fetches", id) }
	put := func(dir, name, text string) {
		t.Helper()
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	remove := func(id string) error {
		return call(t, h, proto.MethodSnapshotDel, proto.SnapshotParams{SnapshotID: id})
	}
	notFound := func(err error) bool {
		var e *proto.Error
		return errors.As(err, &e) && e.Code == proto.ErrNotFound
	}

	put(begun("ssnap_begun"), "disk.partial", "some of it")
	put(published("ssnap_held"), "meta.json", `{"id":"ssnap_held","kind":"saved"}`)
	put(begun("ssnap_held"), "memory.partial", "some of it")
	for _, id := range []string{"ssnap_begun", "ssnap_held"} {
		if err := remove(id); err != nil {
			t.Errorf("%s: %v", id, err)
		}
		for _, dir := range []string{published(id), begun(id)} {
			if _, err := os.Stat(dir); !os.IsNotExist(err) {
				t.Errorf("%s is left (%v)", dir, err)
			}
		}
		if err := remove(id); !notFound(err) {
			t.Errorf("%s again: %v", id, err)
		}
	}
	for _, id := range []string{"ssnap_none", "../snapshots"} {
		if err := remove(id); !notFound(err) {
			t.Errorf("%s: %v", id, err)
		}
	}

	// One it can't delete isn't said to have gone.
	if os.Geteuid() == 0 {
		t.Skip("root deletes it")
	}
	put(begun("ssnap_stuck"), "disk.partial", "some of it")
	if err := os.Chmod(begun("ssnap_stuck"), 0o500); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(begun("ssnap_stuck"), 0o700)
	if err := remove("ssnap_stuck"); err == nil || notFound(err) {
		t.Errorf("one that can't be deleted: %v", err)
	}
}

// makingTier makes a snapshot once it is let, and has it from then on.
type makingTier struct {
	Tier
	begun, let chan struct{}
	made       sync.Map
}

func (f *makingTier) Usage() (int64, int, int) { return 0, 0, 0 }

func (f *makingTier) HasSnapshot(id string) (bool, error) {
	_, ok := f.made.Load(id)
	return ok || id == "snap_source", nil
}

func (f *makingTier) make(id string) (proto.SnapshotInfo, error) {
	f.begun <- struct{}{}
	<-f.let
	f.made.Store(id, true)
	return proto.SnapshotInfo{ID: id, Kind: "saved"}, nil
}

func (f *makingTier) SaveSnapshot(_ context.Context, p proto.SnapshotParams) (proto.SnapshotInfo, error) {
	return f.make(p.SnapshotID)
}

func (f *makingTier) KeepSnapshot(_ context.Context, p proto.SnapshotParams) (proto.SnapshotInfo, error) {
	return f.make(p.SnapshotID)
}

func (f *makingTier) DeleteSnapshot(id string) error {
	if _, had := f.made.LoadAndDelete(id); !had {
		return &proto.Error{Code: proto.ErrNotFound, Message: "no such snapshot"}
	}
	return nil
}

// A snapshot still being made can't be deleted, asked as soon as it has been sent for: not_found would say that nothing of
// it will be here.
func TestASnapshotBeingMadeIsNotSaidToHaveGone(t *testing.T) {
	tier := newLifecycleTier()
	tier.running["sbx_running"] = true
	h := newLifecycleHost(t, tier)
	slow := &makingTier{Tier: h.tiers[h.order[0]], begun: make(chan struct{}), let: make(chan struct{})}
	h.tiers[h.order[0]] = slow
	l := next(t, runLinked(t, h))
	if !slices.Contains(h.makeFacts().Features, proto.FeatureSnapshotMaking) {
		t.Error("the host doesn't say so")
	}
	remove := func(id string) string {
		l.send(proto.Message{ID: "delete", Method: proto.MethodSnapshotDel}, proto.SnapshotParams{SnapshotID: id})
		answer := l.result()
		if answer.ID != "delete" {
			t.Fatalf("%s: answered %+v", id, answer)
		}
		if answer.Error == nil {
			return ""
		}
		return answer.Error.Code
	}
	for n := range 40 {
		id, ask := fmt.Sprintf("snap_%d", n), proto.Message{ID: "make", Method: proto.MethodSnapshotSave}
		if n%2 == 1 {
			ask.Method = proto.MethodSnapshotKeep
		}
		if n%4 > 1 {
			ask.OperationID = "op_" + id
		}
		l.send(ask, proto.SnapshotParams{SnapshotID: id, SandboxID: "sbx_running", From: "snap_source"})
		if code := remove(id); code != proto.ErrConflict {
			t.Errorf("%s, just sent for: %q", id, code)
		}
		<-slow.begun
		if code := remove(id); code != proto.ErrConflict {
			t.Errorf("%s, still being made: %q", id, code)
		}
		slow.let <- struct{}{}
		if made := l.result(); made.ID != "make" || made.Error != nil {
			t.Fatalf("%s: answered %+v", id, made)
		}
		if code := remove(id); code != "" {
			t.Errorf("%s, made: %q", id, code)
		}
		if code := remove(id); code != proto.ErrNotFound {
			t.Errorf("%s, deleted: %q", id, code)
		}
	}
}

// lookupTier is a tier that has the snapshots in has, and can't tell of any other while untold is set.
type lookupTier struct {
	Tier
	has    []string
	untold error
}

func (f *lookupTier) HasSnapshot(id string) (bool, error) {
	if slices.Contains(f.has, id) {
		return true, nil
	}
	return false, f.untold
}

func (f *lookupTier) DeleteSnapshot(id string) error {
	if has, err := f.HasSnapshot(id); err != nil {
		return err
	} else if !has {
		return &proto.Error{Code: proto.ErrNotFound, Message: "no such snapshot"}
	}
	return nil
}

// not_found is every tier's answer: while one can't tell, a snapshot none of the others has is a failure, for Kantel to
// ask again, and one another has is that tier's.
func TestASnapshotATierCantTellOfIsNotSaidToHaveGone(t *testing.T) {
	h := newLifecycleHost(t, newLifecycleTier())
	vm, iso := &lookupTier{has: []string{"snap_vm"}}, &lookupTier{has: []string{"snap_iso"}}
	h.tiers = map[string]Tier{microvm.Tier: vm, isolate.Tier: iso}
	h.order = []string{microvm.Tier, isolate.Tier}
	ask := func(method, id string) error {
		raw, _ := json.Marshal(proto.SnapshotParams{SnapshotID: id, From: id})
		_, err := h.Call(context.Background(), method, raw, nil)
		return err
	}
	methods := []string{proto.MethodSnapshotDel, proto.MethodSnapshotKeep, proto.MethodSnapshotTree, proto.MethodSnapshotRead}
	for _, method := range methods {
		var refused *proto.Error
		if err := ask(method, "snap_none"); !errors.As(err, &refused) || refused.Code != proto.ErrNotFound || !refused.NoSnapshot {
			t.Errorf("%s of one no tier has: %+v", method, err)
		}
	}
	for name, tier := range map[string]*lookupTier{"microvm": vm, "isolate": iso} {
		tier.untold = errors.New("input/output error")
		for _, method := range methods {
			if err := ask(method, "snap_none"); err == nil || proto.IsNotFound(err) {
				t.Errorf("%s with the %s tier unable to tell: %v", method, name, err)
			}
		}
		for _, id := range []string{"snap_vm", "snap_iso"} {
			if err := ask(proto.MethodSnapshotDel, id); err != nil {
				t.Errorf("delete of %s with the %s tier unable to tell: %v", id, name, err)
			}
		}
		tier.untold = nil
	}
}
