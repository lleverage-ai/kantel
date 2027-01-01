package isolate

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// A file is read only as far as was asked: a range of a live one, and of a snapshot's none past the most wanted. The
// blob's own size is what counts, whatever the manifest, which the sandbox's runtime writes, says of it.
func TestAFileIsReadOnlyAsFarAsAsked(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "0123456789"}, nil, nil)
	read := func(offset, length int64) proto.FileRead {
		t.Helper()
		got, err := m.ReadFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/a.txt", Offset: offset, Length: length})
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	for _, c := range []struct {
		offset, length int64
		want           string
	}{{0, 0, "0123456789"}, {0, 4, "0123"}, {8, 4, "89"}, {10, 4, ""}, {40, 4, ""}} {
		if got := read(c.offset, c.length); string(got.Data) != c.want || got.Size != 10 {
			t.Errorf("%d from %d: %q of %d", c.length, c.offset, got.Data, got.Size)
		}
	}

	if _, err := m.SaveSnapshot(context.Background(), proto.SnapshotParams{SandboxID: "iso_1", SnapshotID: "snap_1"}); err != nil {
		t.Fatal(err)
	}
	if data, size, err := m.SnapshotRead(t.Context(), "snap_1", "/workspace/a.txt", 10); err != nil || string(data) != "0123456789" || size != 10 {
		t.Errorf("a snapshot's: %q of %d (%v)", data, size, err)
	}
	snap, err := m.readSnapshot("snap_1")
	if err != nil {
		t.Fatal(err)
	}
	man, err := m.snapshotManifest("snap_1", snap.Owner)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(m.blobPath(snap.Owner, man["a.txt"].SHA), 1<<40); err != nil {
		t.Skipf("no sparse file of 1 TiB here: %v", err)
	}
	if data, size, err := m.SnapshotRead(t.Context(), "snap_1", "/workspace/a.txt", 10); err != nil || len(data) != 0 || size != 1<<40 {
		t.Errorf("a large one's: %d bytes of %d (%v)", len(data), size, err)
	}
}

// A snapshot that has gone, or its files, is told from a path that isn't in it.
func TestAMissingSnapshotIsToldFromAMissingPath(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	if _, err := m.SaveSnapshot(t.Context(), proto.SnapshotParams{SandboxID: "iso_1", SnapshotID: "snap_1"}); err != nil {
		t.Fatal(err)
	}
	refused := func(what, id string, gone bool) {
		t.Helper()
		_, listed := m.SnapshotFiles(t.Context(), id, "/workspace/none")
		_, _, read := m.SnapshotRead(t.Context(), id, "/workspace/none", 1)
		for _, err := range []error{listed, read} {
			var refusal *proto.Error
			if !errors.As(err, &refusal) || refusal.Code != proto.ErrNotFound || refusal.NoSnapshot != gone {
				t.Errorf("%s: %+v", what, err)
			}
		}
	}
	refused("a path", "snap_1", false)
	refused("a snapshot", "snap_none", true)
	if err := os.Remove(filepath.Join(m.snapshotDir("snap_1"), "manifest.json")); err != nil {
		t.Fatal(err)
	}
	refused("a snapshot's files", "snap_1", true)
}
