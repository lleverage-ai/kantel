package isolate

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"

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

// A read holds nothing while it reads the disk: others, and lists, go on beside one that waits for its file.
func TestAReadHoldsUpNoOther(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"slow": "slow", "fast": "fast"}, nil, nil)
	ctx := t.Context()
	sum := sha256.Sum256([]byte("slow"))
	blob := m.blobPath("acct", hex.EncodeToString(sum[:]))
	// A pipe in its blob's place, whose opening waits for a writer.
	if err := errors.Join(os.Remove(blob), syscall.Mkfifo(blob, 0o600)); err != nil {
		t.Fatal(err)
	}
	read := make(chan error, 1)
	go func() {
		_, err := m.ReadFile(ctx, proto.FileParams{SandboxID: "iso_1", Path: "/workspace/slow"})
		read <- err
	}()
	time.Sleep(50 * time.Millisecond)
	others := make(chan error, 1)
	go func() {
		got, err := m.ReadFile(ctx, proto.FileParams{SandboxID: "iso_1", Path: "/workspace/fast"})
		if err == nil && string(got.Data) != "fast" {
			err = fmt.Errorf("read %q", got.Data)
		}
		_, lerr := m.ListFiles(ctx, proto.FileParams{SandboxID: "iso_1", Path: "/workspace"})
		others <- errors.Join(err, lerr)
	}()
	select {
	case err := <-others:
		if err != nil {
			t.Error(err)
		}
	case <-time.After(5 * time.Second):
		t.Error("a read and a list waited for another read")
	}
	w, err := os.OpenFile(blob, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	w.Close()
	<-read
}

// What an upgrade lists of an isolate it holds still is what is there, directory by directory, as it is when nothing
// holds it: a stopped one's manifest is then kept too, rather than read again for every call, and let go by the thaw.
func TestAFrozenIsolateListsAsAnyOther(t *testing.T) {
	for _, state := range []string{proto.StateRunning, proto.StateStopped} {
		m, _ := upgradeManager(t, state, map[string]string{"a": "a", "src/b": "b", "src/deep/c": "c", "srcs/d": "d"}, nil, map[string]string{"src/link": "b"})
		s := m.sandboxes["iso_1"]
		list := func() map[string][]proto.FileEntry {
			out := map[string][]proto.FileEntry{}
			for _, dir := range []string{"/workspace", "/workspace/src", "/workspace/src/", "/workspace/src/deep", "/workspace/srcs"} {
				got, err := m.ListFiles(t.Context(), proto.FileParams{SandboxID: "iso_1", Path: dir})
				if err != nil {
					t.Fatal(dir, err)
				}
				out[dir] = got.Entries
			}
			for _, none := range []string{"/workspace/a", "/workspace/none"} {
				if _, err := m.ListFiles(t.Context(), proto.FileParams{SandboxID: "iso_1", Path: none}); codeOf(err) != proto.ErrNotFound {
					t.Errorf("listing %s: %v", none, err)
				}
			}
			return out
		}
		before := list()
		if err := m.Freeze("iso_1", "upg_1", 0); err != nil {
			t.Fatal(err)
		}
		if frozen := list(); !reflect.DeepEqual(frozen, before) || len(frozen["/workspace/src"]) != 3 {
			t.Errorf("%s, frozen, lists %v, not %v", state, frozen, before)
		}
		if s.man == nil || s.children == nil {
			t.Errorf("%s, frozen: its manifest isn't kept", state)
		}
		if err := m.Thaw("iso_1", "upg_1", true); err != nil {
			t.Fatal(err)
		}
		if s.man != nil || s.children != nil {
			t.Errorf("%s, thawed: what was listed is kept", state)
		}
		if err := m.WriteFile(t.Context(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/src/new"}, []byte("new")); err != nil {
			t.Fatal(err)
		}
		if after := list(); len(after["/workspace/src"]) != 4 {
			t.Errorf("%s: a file written since isn't listed: %v", state, after["/workspace/src"])
		}
	}
}

// A path is one thing. A write where a directory is, or under a file or a link, is refused and changes nothing, as the
// isolate's shell refuses a file over a directory; else the file there, or what is under it, is out of every listing.
func TestAWriteThatWouldMakeAPathTwoThingsIsRefused(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"f": "f", "d/x": "x"}, nil, map[string]string{"l": "d"})
	s := m.sandboxes["iso_1"]
	write := func(path string) error {
		return m.WriteFile(t.Context(), proto.FileParams{SandboxID: "iso_1", Path: path}, []byte("new"))
	}
	before, err := s.manifest()
	if err != nil {
		t.Fatal(err)
	}
	for path, says := range map[string]string{
		"/workspace/d":     "/workspace/d is a directory",
		"/workspace/f/y":   "/workspace/f is a file",
		"/workspace/f/y/z": "/workspace/f is a file",
		"/workspace/l/y":   "/workspace/l is a link",
	} {
		if err := write(path); codeOf(err) != proto.ErrConflict || !strings.Contains(err.Error(), says) {
			t.Errorf("%s: %v, want %q", path, err, says)
		}
	}
	after, err := readManifest(filepath.Join(s.dir, "manifest.json"))
	if err != nil || !reflect.DeepEqual(before, after) {
		t.Errorf("a refused write changed the files: %v, from %v (%v)", after, before, err)
	}
	for _, path := range []string{"/workspace/f", "/workspace/d/x", "/workspace/d/new/y", "/workspace/l"} {
		if err := write(path); err != nil {
			t.Errorf("%s: %v", path, err)
		}
	}
}

// What an older host let be written under a file is left by that file's delete, and goes by its own.
func TestDeletingAFileLeavesWhatIsUnderIt(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a/b": "b", "c": "c"}, nil, nil)
	s := m.sandboxes["iso_1"]
	man, err := s.manifest()
	if err != nil {
		t.Fatal(err)
	}
	man["a"] = man["c"]
	if err := writeJSONFile(filepath.Join(s.dir, "manifest.json"), man); err != nil {
		t.Fatal(err)
	}
	if err := m.DeleteFile(t.Context(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/a"}); err != nil {
		t.Fatal(err)
	}
	if got, err := m.ReadFile(t.Context(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/a/b"}); err != nil || string(got.Data) != "b" {
		t.Fatalf("a/b reads %q (%v)", got.Data, err)
	}
	if _, err := m.ReadFile(t.Context(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/a"}); codeOf(err) != proto.ErrNotFound {
		t.Fatalf("a is still there: %v", err)
	}
}
