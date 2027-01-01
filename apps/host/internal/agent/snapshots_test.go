package agent

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"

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

func (f *makingTier) HasSnapshot(id string) bool {
	_, ok := f.made.Load(id)
	return ok || id == "snap_source"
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

// A snapshot still being made can't be deleted: not_found would say that nothing of it will be here.
func TestASnapshotBeingMadeIsNotSaidToHaveGone(t *testing.T) {
	tier := newLifecycleTier()
	tier.running["sbx_running"] = true
	h := newLifecycleHost(t, tier)
	slow := &makingTier{Tier: h.tiers[h.order[0]], begun: make(chan struct{}), let: make(chan struct{})}
	h.tiers[h.order[0]] = slow
	code := func(err error) string {
		var e *proto.Error
		errors.As(err, &e)
		if e == nil {
			return ""
		}
		return e.Code
	}
	remove := func(id string) error {
		return call(t, h, proto.MethodSnapshotDel, proto.SnapshotParams{SnapshotID: id})
	}
	for id, method := range map[string]string{"snap_saved": proto.MethodSnapshotSave, "snap_kept": proto.MethodSnapshotKeep} {
		done := make(chan error, 1)
		go func() {
			done <- call(t, h, method, proto.SnapshotParams{SnapshotID: id, SandboxID: "sbx_running", From: "snap_source"})
		}()
		<-slow.begun
		if err := remove(id); code(err) != proto.ErrConflict {
			t.Errorf("%s, still being made: %v", id, err)
		}
		slow.let <- struct{}{}
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if err := remove(id); err != nil {
			t.Errorf("%s, made: %v", id, err)
		}
		if err := remove(id); code(err) != proto.ErrNotFound {
			t.Errorf("%s, deleted: %v", id, err)
		}
	}
	if !slices.Contains(h.makeFacts().Features, proto.FeatureSnapshotMaking) {
		t.Error("the host doesn't say so")
	}
}
