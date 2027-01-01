package microvm

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// When a keep falls back to measuring every snapshot on the host (a link count says another snapshot may share one of
// its files), another sandbox's delete and prune, and a prune of old image versions, don't wait for that.
func TestKeepSnapshotMeasuresWithoutHoldingUpDeletes(t *testing.T) {
	f := newKeepFixture(t)
	f.auto("snap_a", 1, true)
	f.auto("snap_b", 2, false)
	// A prior keep of snap_a raises its files' link counts so a second keep has to inspect the host's other snapshots.
	if _, err := f.m.KeepSnapshot(context.Background(), proto.SnapshotParams{SnapshotID: "snap_prev", From: "snap_a", Name: "prev"}); err != nil {
		t.Fatal(err)
	}
	// A snapshot whose record can't be read until the test writes it: the measurement waits there.
	slow := f.m.snapshotDir("snap_slow")
	if err := os.MkdirAll(slow, 0o700); err != nil {
		t.Fatal(err)
	}
	record := filepath.Join(slow, "meta.json")
	if err := syscall.Mkfifo(record, 0o600); err != nil {
		t.Skip("no named pipes here:", err)
	}
	type answer struct {
		info proto.SnapshotInfo
		err  error
	}
	kept := make(chan answer, 1)
	go func() {
		info, err := f.m.KeepSnapshot(context.Background(), proto.SnapshotParams{SnapshotID: "snap_k", From: "snap_a", Name: "kept"})
		kept <- answer{info, err}
	}()
	// Opening it to write succeeds once the measurement has it open to read.
	var pipe *os.File
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(time.Millisecond) {
		var err error
		if pipe, err = os.OpenFile(record, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
			break
		}
		if !errors.Is(err, syscall.ENXIO) || time.Now().After(deadline) {
			t.Fatal("the keep never measured the host's snapshots:", err)
		}
	}
	others := make(chan error, 1)
	go func() {
		f.m.LockBases()()
		others <- f.m.DeleteSnapshot("snap_b")
	}()
	var waited bool
	select {
	case err := <-others:
		if err != nil {
			t.Error(err)
		}
	case <-time.After(5 * time.Second):
		waited = true
	}
	raw, _ := json.Marshal(snapshotMeta{SnapshotInfo: proto.SnapshotInfo{ID: "snap_slow", SandboxID: "sbx_2", Kind: "auto", CreatedAt: 3}})
	if _, err := pipe.Write(raw); err != nil {
		t.Error(err)
	}
	_ = pipe.Close()
	got := <-kept
	if waited {
		t.Fatal("another snapshot's delete waited for the keep's measurement")
	}
	if got.err != nil {
		t.Fatal(got.err)
	}
	if len(got.info.Shared) != 1 || got.info.SizeBytes == 0 {
		t.Fatalf("the keep answered %+v", got.info)
	}
}
