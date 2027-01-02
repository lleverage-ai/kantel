package isolate

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func hasSnapshot(t *testing.T, m *Manager, id string) bool {
	t.Helper()
	has, err := m.HasSnapshot(id)
	if err != nil {
		t.Fatal(err)
	}
	return has
}

// A record or a manifest that is there and can't be read is a failure, in everything that asks for the snapshot, and the
// snapshot stays: only one that isn't there is not found.
func TestASnapshotThatCantBeReadIsNotSaidToHaveGone(t *testing.T) {
	m := &Manager{cfg: Config{Root: t.TempDir(), AutoSnapshots: 5}, log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	asks := map[string]func(id string) error{
		"has":    func(id string) error { _, err := m.HasSnapshot(id); return err },
		"delete": m.DeleteSnapshot,
		"keep": func(id string) error {
			_, err := m.KeepSnapshot(context.Background(), proto.SnapshotParams{SnapshotID: "snap_k", From: id})
			return err
		},
		"create": func(id string) error { _, err := m.snapshotManifest(id, "acct"); return err },
		"list":   func(id string) error { _, err := m.SnapshotFiles(t.Context(), id, "/workspace"); return err },
		"read":   func(id string) error { _, _, err := m.SnapshotRead(t.Context(), id, "/workspace/a", 1); return err },
	}
	for _, tc := range []struct {
		name, file string
		asks       []string
	}{
		{"its record", "meta.json", []string{"has", "delete", "keep", "create", "list", "read"}},
		{"its manifest", "manifest.json", []string{"keep", "create", "list", "read"}},
	} {
		for how, spoil := range map[string]func(path string) error{
			"cut short":  func(path string) error { return os.Truncate(path, 1) },
			"unreadable": func(path string) error { _ = os.Remove(path); return os.Mkdir(path, 0o700) },
		} {
			writeAuto(t, m, "snap_a", 1)
			if err := spoil(filepath.Join(m.snapshotDir("snap_a"), tc.file)); err != nil {
				t.Fatal(err)
			}
			for _, ask := range tc.asks {
				if err := asks[ask]("snap_a"); err == nil || proto.IsNotFound(err) {
					t.Errorf("%s with %s %s: %v", ask, tc.name, how, err)
				}
			}
			if _, err := os.Stat(m.snapshotDir("snap_a")); err != nil {
				t.Errorf("%s %s: the snapshot went: %v", tc.name, how, err)
			}
			_ = os.RemoveAll(m.snapshotDir("snap_a"))
		}
	}
	if hasSnapshot(t, m, "snap_none") || hasSnapshot(t, m, "../snap") {
		t.Error("it has a snapshot that isn't there")
	}
}

// A snapshot is there whole or not at all: one whose record can't be written, or that can't be moved to its place, leaves
// nothing of it, whether it is a save or a keep. One saved again under its ID is replaced.
func TestASnapshotIsMadeWholeOrNotAtAll(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	save := func(id string) error {
		_, err := m.SaveSnapshot(t.Context(), proto.SnapshotParams{SandboxID: "iso_1", SnapshotID: id})
		return err
	}
	keep := func(id string) error {
		_, err := m.KeepSnapshot(t.Context(), proto.SnapshotParams{From: "snap_auto", SnapshotID: id})
		return err
	}
	snapshots, aside := filepath.Join(m.cfg.Root, "snapshots"), filepath.Join(m.cfg.Root, "aside")
	for name, make := range map[string]func(id string) error{"save": save, "keep": keep} {
		// Nowhere to be made.
		making := filepath.Join(m.cfg.Root, makingDir)
		if err := os.Rename(making, aside); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(making, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := make("snap_" + name); err == nil || hasSnapshot(t, m, "snap_"+name) {
			t.Errorf("a %s that couldn't be written: %v", name, err)
		}
		if err := errors.Join(os.Remove(making), os.Rename(aside, making)); err != nil {
			t.Fatal(err)
		}
		if err := make("snap_" + name); err != nil || !hasSnapshot(t, m, "snap_"+name) {
			t.Errorf("a %s: %v", name, err)
		}
		if left := unfinished(t, m); len(left) > 0 {
			t.Errorf("a %s left %v", name, left)
		}
	}
	// No place to be moved to.
	if err := os.Rename(snapshots, aside); err != nil {
		t.Fatal(err)
	}
	if err := save("snap_late"); err == nil || len(unfinished(t, m)) > 0 {
		t.Errorf("a save with nowhere to go: %v, leaving %v", err, unfinished(t, m))
	}
	if err := os.Rename(aside, snapshots); err != nil {
		t.Fatal(err)
	}
	if err := m.WriteFile(t.Context(), proto.FileParams{SandboxID: "iso_1", Path: "b.txt"}, []byte("b")); err != nil {
		t.Fatal(err)
	}
	if err := save("snap_save"); err != nil || filesOf(t, m, "snapshots/snap_save") != "a.txt b.txt" {
		t.Errorf("saved again: %v, with %s", err, filesOf(t, m, "snapshots/snap_save"))
	}
}

// A snapshot saved again under its ID is the one or the other, never the files of one with the record of the other,
// wherever its save fails: before its record is written over, and as it is put in its place.
func TestASnapshotSavedAgainIsReplacedWholeOrNotAtAll(t *testing.T) {
	const first, second = "first (1 bytes): a.txt", "second (3 bytes): a.txt b.txt"
	for name, hinder := range map[string]func(snapshots, snap string) (undo func() error, err error){
		// A record is written through a file beside it.
		"its record": func(_, snap string) (func() error, error) {
			beside := filepath.Join(snap, "meta.json.tmp")
			return func() error { return os.RemoveAll(beside) }, os.Mkdir(beside, 0o700)
		},
		"its place": func(snapshots, _ string) (func() error, error) {
			return func() error { return os.Chmod(snapshots, 0o700) }, os.Chmod(snapshots, 0o500)
		},
	} {
		t.Run(name, func(t *testing.T) {
			m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
			save := func(name string) error {
				_, err := m.SaveSnapshot(t.Context(), proto.SnapshotParams{SandboxID: "iso_1", SnapshotID: "snap_1", Name: name})
				return err
			}
			holds := func() string {
				t.Helper()
				snap, err := m.readSnapshot("snap_1")
				if err != nil {
					t.Fatal(err)
				}
				return fmt.Sprintf("%s (%d bytes): %s", snap.Name, snap.SizeBytes, filesOf(t, m, "snapshots/snap_1"))
			}
			err := save("first")
			if err := errors.Join(err, m.WriteFile(t.Context(), proto.FileParams{SandboxID: "iso_1", Path: "b.txt"}, []byte("bb"))); err != nil {
				t.Fatal(err)
			}
			undo, err := hinder(filepath.Join(m.cfg.Root, "snapshots"), m.snapshotDir("snap_1"))
			if err != nil {
				t.Fatal(err)
			}
			want := second
			if err = save("second"); err != nil {
				want = first
			}
			if got := holds(); got != want {
				t.Errorf("saved again (%v), it is %s", err, got)
			}
			if err := undo(); err != nil {
				t.Fatal(err)
			}
			if err := save("second"); err != nil || holds() != second {
				t.Errorf("saved once more (%v), it is %s", err, holds())
			}
			if left := unfinished(t, m); len(left) > 0 {
				t.Errorf("left %v", left)
			}
		})
	}
}

// What a host left as it ended while making or deleting a sandbox or a snapshot, files with no record, goes as the next
// one starts, so a collection deletes those files: and with it what was still being made. Whatever has a record stays,
// one that can't be read too.
func TestAStartClearsWhatAnEarlierRunLeftUnfinished(t *testing.T) {
	c := newCollector(t)
	c.create("iso_1", "")
	c.run("iso_1", "write a.txt a")
	c.save("iso_1", "snap_whole")
	c.run("iso_1", "write a.txt unnamed")
	c.save("iso_1", "snap_cut")
	c.save("iso_1", "snap_unreadable")
	c.create("iso_cut", "snap_cut")
	c.run("iso_1", "rm a.txt")
	in := func(path ...string) string { return filepath.Join(append([]string{c.cfg.Root}, path...)...) }
	c.must(os.Remove(in("snapshots", "snap_cut", "meta.json")))
	c.must(os.Remove(in("sandboxes", "iso_cut", "meta.json")))
	c.must(os.WriteFile(in("snapshots", "snap_unreadable", "meta.json"), []byte("{"), 0o600))
	c.must(os.MkdirAll(in(makingDir, "snapshot-1"), 0o700))
	c.must(os.WriteFile(in(makingDir, "blob-1"), nil, 0o600))

	m := nativeManager(t, Config{Root: c.cfg.Root, Binary: os.Args[0], Assets: t.TempDir()})
	for path, stays := range map[string]bool{
		"snapshots/snap_whole": true, "snapshots/snap_unreadable": true, "snapshots/snap_cut": false,
		"sandboxes/iso_1": true, "sandboxes/iso_cut": false,
	} {
		if _, err := os.Stat(in(path)); (err == nil) != stays {
			t.Errorf("%s: %v", path, err)
		}
	}
	if left := unfinished(t, m); len(left) > 0 {
		t.Errorf("still being made: %v", left)
	}
	c.must(os.RemoveAll(in("snapshots", "snap_unreadable")))
	m.collectBlobs()
	if got := c.blobs("acct"); got != 1 {
		t.Errorf("%d files are kept, not the whole snapshot's one", got)
	}
}

// What the host didn't make in sandboxes/ or snapshots/ (symlinks, regular files, or directories whose names aren't
// valid IDs) is left alone on startup, isn't listed, and doesn't break blob collection.
func TestAStartLeavesWhatTheHostDidntMake(t *testing.T) {
	c := newCollector(t)
	c.create("iso_1", "")
	c.run("iso_1", "write a.txt a")
	c.save("iso_1", "snap_whole")
	c.run("iso_1", "write a.txt orphan")
	c.run("iso_1", "rm a.txt")
	in := func(path ...string) string { return filepath.Join(append([]string{c.cfg.Root}, path...)...) }

	// Foreign entries with no meta.json in sandboxes/ and snapshots/, plus a symlink to a real snapshot.
	targetDir := t.TempDir()
	c.must(os.WriteFile(filepath.Join(targetDir, "keep.txt"), []byte("keep"), 0o600))
	c.must(os.Symlink(targetDir, in("sandboxes", "iso_link")))
	c.must(os.Symlink(in("snapshots", "snap_whole"), in("snapshots", "snap_alias")))
	c.must(os.Symlink(filepath.Join(targetDir, "missing"), in("snapshots", "broken.bak")))
	c.must(os.WriteFile(in("sandboxes", "README.txt"), []byte("operator notes"), 0o600))
	c.must(os.WriteFile(in("snapshots", "notes"), []byte("notes"), 0o600))
	c.must(os.MkdirAll(in("sandboxes", "iso_1.bak"), 0o700))
	c.must(os.WriteFile(in("sandboxes", "iso_1.bak", "copy.txt"), []byte("backup"), 0o600))
	c.must(os.MkdirAll(in("snapshots", "snap_whole.bak"), 0o700))
	// And a genuine unfinished host directory, which must still be removed.
	c.must(os.MkdirAll(in("sandboxes", "iso_unfinished"), 0o700))
	c.must(os.MkdirAll(in("snapshots", "snap_unfinished"), 0o700))

	m := nativeManager(t, Config{Root: c.cfg.Root, Binary: os.Args[0], Assets: t.TempDir()})
	for _, kept := range []string{
		"sandboxes/iso_1",
		"sandboxes/iso_link",
		"sandboxes/README.txt",
		"sandboxes/iso_1.bak",
		"snapshots/snap_whole",
		"snapshots/snap_alias",
		"snapshots/broken.bak",
		"snapshots/notes",
		"snapshots/snap_whole.bak",
	} {
		if _, err := os.Lstat(in(kept)); err != nil {
			t.Errorf("%s was removed or unreadable: %v", kept, err)
		}
	}
	for _, gone := range []string{"sandboxes/iso_unfinished", "snapshots/snap_unfinished"} {
		if _, err := os.Lstat(in(gone)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s was not removed: %v", gone, err)
		}
	}
	// Listing snapshots does not follow snap_alias to duplicate snap_whole.
	if snaps := m.snapshotsOf("iso_1"); len(snaps) != 1 {
		t.Errorf("snapshotsOf = %d, want 1 (%+v)", len(snaps), snaps)
	}
	// Blob collection still succeeds and removes the orphaned blob despite regular files and broken symlinks.
	m.collectBlobs()
	if got := c.blobs("acct"); got != 1 {
		t.Errorf("blobs kept = %d, want 1", got)
	}
}

// A sandbox and a snapshot an operator moved to another disk, with a link here by the ID of each, are the host's still: they
// are loaded and listed, and the files they name are kept, as all are while that disk isn't there.
func TestASandboxKeptElsewhereKeepsItsFiles(t *testing.T) {
	c := newCollector(t)
	c.create("iso_1", "")
	c.run("iso_1", "write a.txt first")
	c.save("iso_1", "snap_1")
	c.run("iso_1", "write a.txt second")
	elsewhere := t.TempDir()
	for _, path := range []string{"sandboxes/iso_1", "snapshots/snap_1"} {
		here, there := filepath.Join(c.cfg.Root, path), filepath.Join(elsewhere, filepath.Base(path))
		c.must(exec.Command("cp", "-a", here, there).Run())
		c.must(os.RemoveAll(here))
		c.must(os.Symlink(there, here))
	}
	m := nativeManager(t, Config{Root: c.cfg.Root, Binary: os.Args[0], Assets: t.TempDir()})
	if _, err := m.Get("iso_1"); err != nil {
		t.Errorf("the sandbox isn't loaded: %v", err)
	}
	if snaps := m.snapshotsOf("iso_1"); len(snaps) != 1 {
		t.Errorf("%d snapshots are listed, not 1", len(snaps))
	}
	m.collectBlobs()
	if got := c.blobs("acct"); got != 2 {
		t.Errorf("%d files are kept, not both", got)
	}
	c.must(os.Rename(elsewhere, elsewhere+".away"))
	defer os.Rename(elsewhere+".away", elsewhere)
	m.collectBlobs()
	if got := c.blobs("acct"); got != 2 {
		t.Errorf("%d files are kept with the disk away, not both", got)
	}
}

// While a sandbox's directory can't be looked at, what it names isn't known, and no file is deleted.
func TestACollectionKeepsAllItCantLookAt(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root may look at anything")
	}
	c := newCollector(t)
	c.create("iso_1", "")
	c.run("iso_1", "write a.txt kept")
	m := nativeManager(t, Config{Root: c.cfg.Root, Binary: os.Args[0], Assets: t.TempDir()})
	sandboxes := filepath.Join(c.cfg.Root, "sandboxes")
	// Listed, but nothing in it opened.
	c.must(os.Chmod(sandboxes, 0o400))
	defer os.Chmod(sandboxes, 0o700)
	m.collectBlobs()
	if got := c.blobs("acct"); got != 1 {
		t.Errorf("%d files are kept, not the one", got)
	}
}
