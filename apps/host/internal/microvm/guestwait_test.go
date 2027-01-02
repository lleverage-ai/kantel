package microvm

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc/fctest"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/mounts"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// shorter has a limit be d for a test.
func shorter(t *testing.T, limit *time.Duration, d time.Duration) {
	t.Helper()
	was := *limit
	*limit = d
	t.Cleanup(func() { *limit = was })
}

// held is a guest agent that answers path only once it is let go, and says when it is asked. version is what it shows of a
// mount (nil: it is given none).
func held(t *testing.T, path string, version func() int64) (client *guest.Client, asked chan struct{}, letGo func()) {
	t.Helper()
	asked, gate := make(chan struct{}, 9), make(chan struct{})
	var once sync.Once
	letGo = func() { once.Do(func() { close(gate) }) }
	client = guest.NewClient(handlerAgent(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.URL.Path == path {
			asked <- struct{}{}
			select {
			case <-gate:
			case <-r.Context().Done():
				return
			}
		}
		if r.URL.Path == "/mounts" {
			_ = json.NewEncoder(w).Encode([]guest.MountResult{{Path: "/data", Version: version(), Current: true}})
			return
		}
		_, _ = io.WriteString(w, `{"ok":true}`)
	})))
	t.Cleanup(client.Close)
	t.Cleanup(letGo)
	return client, asked, letGo
}

// free is whether nothing holds a sandbox's lock, which a stop, a delete and its rules need.
func free(s *sandbox) bool {
	if !s.mu.TryLock() {
		return false
	}
	s.mu.Unlock()
	return true
}

// A save waits for its guest to write its files back without holding the sandbox: its rules change meanwhile, and a guest
// that takes its time is saved all the same. One that stops meanwhile is saved as its stop left it.
func TestASaveWaitsForTheGuestWithoutTheSandbox(t *testing.T) {
	for _, stopped := range []bool{false, true} {
		api := &fakeVMAPI{}
		m, s := liveDiskSetup(t, api, http.StatusOK)
		client, asked, letGo := held(t, "/sync", nil)
		s.guest = client
		saved := make(chan error, 1)
		go func() {
			_, err := m.SaveSnapshot(context.Background(), proto.SnapshotParams{SandboxID: s.meta.ID, SnapshotID: "snap_1"})
			saved <- err
		}()
		<-asked
		if !free(s) {
			t.Fatal("a save holds the sandbox while it waits for the guest")
		}
		if stopped {
			s.mu.Lock()
			s.meta.State = proto.StateStopped
			s.mu.Unlock()
		}
		letGo()
		if err := <-saved; err != nil {
			t.Fatal(err)
		}
		if asked, _ := api.state(); (len(asked) == 0) != stopped {
			t.Errorf("stopped %v: its machine was asked %v", stopped, asked)
		}
		present(t, filepath.Join(m.snapshotDir("snap_1"), fc.DiskFile))
	}
}

// A save whose guest never writes its files back fails at the limit, leaving nothing. One broken by a snapshot of the
// memory, which resets the guest's connections, asks again.
func TestASaveOfAGuestThatNeverAnswers(t *testing.T) {
	shorter(t, &flushWait, 50*time.Millisecond)
	m, s := liveDiskSetup(t, &fakeVMAPI{}, http.StatusOK)
	s.guest, _, _ = held(t, "/sync", nil)
	if _, err := m.SaveSnapshot(context.Background(), proto.SnapshotParams{SandboxID: s.meta.ID, SnapshotID: "snap_1"}); err == nil {
		t.Fatal("a guest that never wrote its files back was saved")
	}
	noSnapshotDir(t, m, "snap_1")

	flushWait = time.Minute
	m, s = liveDiskSetup(t, &fakeVMAPI{}, http.StatusOK)
	times := 0
	s.guest = guest.NewClient(handlerAgent(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/sync" {
			if times++; times == 1 {
				s.mu.Lock()
				s.resets++
				s.mu.Unlock()
				http.Error(w, "its connection was reset", http.StatusInternalServerError)
				return
			}
		}
		_, _ = io.WriteString(w, `{"ok":true}`)
	})))
	t.Cleanup(s.guest.Close)
	if _, err := m.SaveSnapshot(context.Background(), proto.SnapshotParams{SandboxID: s.meta.ID, SnapshotID: "snap_2"}); err != nil || times != 2 {
		t.Fatalf("a save broken by another snapshot: %v, asked %d times", err, times)
	}
}

// A refresh holds the sandbox for neither its listing nor its guest, fails at the limit, and ends with a sandbox that
// stops meanwhile.
func TestARefreshWaitsForTheGuestWithoutTheSandbox(t *testing.T) {
	store := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>`)
	}))
	t.Cleanup(store.Close)
	setup := func(t *testing.T) (*Manager, *sandbox, chan struct{}, func()) {
		m, s := liveDiskSetup(t, &fakeVMAPI{}, http.StatusOK)
		m.cfg.Mounts = mounts.New(mounts.Config{HTTP: store.Client(), Resolve: func(context.Context, string, string) (proto.BucketSource, error) {
			return proto.BucketSource{ID: "bks_1", Provider: "s3", Bucket: "b", Endpoint: store.URL, Region: "r"}, nil
		}})
		s.meta.Mounts = []proto.Mount{{Kind: proto.MountBucket, Path: "/data", BucketSourceID: "bks_1"}}
		client, asked, letGo := held(t, "/mounts", func() int64 { return m.cfg.Mounts.Get(s.meta.ID).Versions("")["/data"] })
		s.guest = client
		return m, s, asked, letGo
	}
	refresh := func(m *Manager, s *sandbox, sync bool) chan error {
		out := make(chan error, 1)
		go func() {
			_, err := m.RefreshMounts(context.Background(), proto.MountsRefreshParams{SandboxID: s.meta.ID, Sync: sync})
			out <- err
		}()
		return out
	}
	for _, sync := range []bool{false, true} {
		m, s, asked, letGo := setup(t)
		done := refresh(m, s, sync)
		<-asked
		if !free(s) {
			t.Fatal("a refresh holds the sandbox while it waits for the guest")
		}
		letGo()
		if err := <-done; err != nil {
			t.Fatalf("sync %v: %v", sync, err)
		}

		m, s, asked, letGo = setup(t)
		done = refresh(m, s, sync)
		<-asked
		s.mu.Lock()
		s.meta.State = proto.StateStopped
		s.mu.Unlock()
		letGo()
		var perr *proto.Error
		if err := <-done; !errors.As(err, &perr) || perr.Code != proto.ErrConflict {
			t.Fatalf("sync %v, stopped meanwhile: %v", sync, err)
		}
	}
	shorter(t, &refreshWait, 50*time.Millisecond)
	m, s, _, _ := setup(t)
	if err := <-refresh(m, s, true); err == nil {
		t.Fatal("a guest that never took its mounts was refreshed")
	}
}

// A boot whose guest never takes its identity fails at the limit, with its machine gone and its sandbox stopped, free to be
// started or deleted; one whose guest never mounts what it has runs without it, saying so.
func TestABootOfAGuestThatNeverAnswers(t *testing.T) {
	shorter(t, &identityWait, 200*time.Millisecond)
	shorter(t, &mountsWait, 200*time.Millisecond)
	for _, silent := range []string{"/identity", "/mounts"} {
		m, _ := standInHost(t, "", "")
		m.cfg.BundleWait = time.Millisecond
		m.cfg.Mounts = mounts.New(mounts.Config{Resolve: func(context.Context, string, string) (proto.BucketSource, error) {
			return proto.BucketSource{}, errors.New("no source")
		}})
		s := pausedSandbox(t, m)
		s.meta.Mounts = []proto.Mount{{Kind: proto.MountBucket, Path: "/data", BucketSourceID: "bks_1"}}
		if err := os.WriteFile(filepath.Join(s.vmDir(), fctest.Silent), []byte(silent), 0o600); err != nil {
			t.Fatal(err)
		}
		info, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: s.meta.ID}, false)
		if silent == "/identity" {
			if err == nil || !strings.Contains(err.Error(), "identity") || s.meta.State != proto.StateStopped || !ended(t, s.vmDir()) || !s.meta.Memory {
				t.Fatalf("no identity: %v, %s, memory %v", err, s.meta.State, s.meta.Memory)
			}
		} else if err != nil || info.State != proto.StateRunning || len(info.Mounts) != 1 || info.Mounts[0].State != proto.MountFailed {
			t.Fatalf("no mounts: %v, %+v", err, info)
		}
		if err := m.Delete(context.Background(), s.meta.ID); err != nil {
			t.Fatal(err)
		}
	}
}

// A live snapshot of the memory goes on without the guest's sync once that has had as long as a stop's has: the memory
// holds what it hadn't written.
func TestALiveSnapshotWaitsSoLongForTheGuest(t *testing.T) {
	shorter(t, &stopSyncTimeout, 50*time.Millisecond)
	api := &fakeVMAPI{}
	m, s := liveDiskSetup(t, api, http.StatusOK)
	s.guest, _, _ = held(t, "/sync", nil)
	began := time.Now()
	// The stand-in has no memory to write, so it fails there: once it has paused the machine.
	_, _ = m.liveSnapshot(context.Background(), s, &proto.SnapshotInfo{ID: "snap_1", SandboxID: s.meta.ID}, timings{}, true, func() {}, nil)
	if asked, _ := api.state(); len(asked) == 0 || time.Since(began) > 5*time.Second {
		t.Fatalf("its machine was asked %v after %s", asked, time.Since(began))
	}
	if s.resets != 1 {
		t.Fatal("what the guest was asked isn't known to have been broken")
	}
}
