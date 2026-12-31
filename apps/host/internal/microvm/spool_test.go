package microvm

import (
	"bytes"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// A stop that lands while the previous stop's memory is still being copied: the copy must not be renamed over the
// newer symlink (seen end to end: stop, resume, stop again within seconds, and the next resume's guest hung).
func TestSpoolNeverRenamesOverANewerStop(t *testing.T) {
	root := t.TempDir()
	sp := newSpool(filepath.Join(root, "spool"), 1<<20, slog.New(slog.NewTextHandler(io.Discard, nil)))
	vm := filepath.Join(root, "mem")
	write := func(b byte) string {
		path := sp.reserve(4096)
		if path == "" {
			t.Fatal("no room")
		}
		if err := os.WriteFile(path, bytes.Repeat([]byte{b}, 4096), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	old := write(1)
	newer := write(2)
	var once bool
	sp.beforeRename = func(target string) {
		if once {
			return
		}
		once = true
		// The second stop, while the first one's copy is done but not yet renamed. The worker is busy here, so the
		// second place queues behind it.
		_ = os.Remove(vm)
		if err := sp.place(newer, vm); err != nil {
			t.Error(err)
		}
	}
	if err := sp.place(old, vm); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		sp.mu.Lock()
		pending := len(sp.targets)
		sp.mu.Unlock()
		if pending == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the spool never drained")
		}
		time.Sleep(10 * time.Millisecond)
	}
	got, err := os.ReadFile(vm)
	if err != nil {
		t.Fatal(err)
	}
	if got[0] != 2 {
		t.Fatalf("mem holds stop %d's memory, want the newer stop's (2)", got[0])
	}
	left, _ := filepath.Glob(filepath.Join(root, ".*"))
	if len(left) != 0 {
		t.Fatalf("copies left behind: %v", left)
	}
}

func TestSpoolMovesMemoryToDiskAndKeepsLinks(t *testing.T) {
	root := t.TempDir()
	sp := newSpool(filepath.Join(root, "spool"), 1<<20, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if sp.reserve(2<<20) != "" {
		t.Fatal("reserved more than the spool holds")
	}
	path := sp.reserve(4096)
	if path == "" {
		t.Fatal("no room")
	}
	data := bytes.Repeat([]byte{7}, 4096)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	vm := filepath.Join(root, "vm-mem")
	snap := filepath.Join(root, "snap-mem")
	gone := filepath.Join(root, "gone-mem")
	// Hold the worker off while the links are made, as a stop's snapshot does right after the stop.
	sp.mu.Lock()
	sp.targets[path] = append(sp.targets[path], vm)
	if err := os.Symlink(path, vm); err != nil {
		t.Fatal(err)
	}
	sp.mu.Unlock()
	if err := sp.link(vm, snap); err != nil {
		t.Fatal(err)
	}
	if err := sp.link(vm, gone); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(gone) // a pruned snapshot
	sp.queue <- path
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(path); os.IsNotExist(err) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("spool file never moved")
		}
		time.Sleep(10 * time.Millisecond)
	}
	for _, p := range []string{vm, snap} {
		info, err := os.Lstat(p)
		if err != nil || info.Mode()&os.ModeSymlink != 0 {
			t.Fatalf("%s: still a link or missing (%v)", p, err)
		}
		got, _ := os.ReadFile(p)
		if !bytes.Equal(got, data) {
			t.Fatalf("%s: wrong contents", p)
		}
	}
	if _, err := os.Lstat(gone); !os.IsNotExist(err) {
		t.Fatal("a deleted target came back")
	}
	sp.mu.Lock()
	used := sp.used
	sp.mu.Unlock()
	if used != 0 {
		t.Fatalf("spool still counts %d bytes", used)
	}
}

// A shared template's sandbox's memory file spans its whole hotplug region, mostly holes: draining it gives back what
// was reserved for it, not its length, so the spool never counts below empty (and then holds more than its max).
func TestSpoolGivesBackWhatItReserved(t *testing.T) {
	root := t.TempDir()
	sp := newSpool(filepath.Join(root, "spool"), 1<<20, slog.New(slog.NewTextHandler(io.Discard, nil)))
	path := sp.reserve(4096)
	if path == "" {
		t.Fatal("no room")
	}
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(bytes.Repeat([]byte{1}, 4096)); err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(64 << 20); err != nil { // 64 MiB long, 4 KiB written
		t.Fatal(err)
	}
	f.Close()
	if err := sp.place(path, filepath.Join(root, "mem")); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		sp.mu.Lock()
		pending, used := len(sp.targets), sp.used
		sp.mu.Unlock()
		if pending == 0 {
			if used != 0 {
				t.Fatalf("the spool counts %d bytes used once empty, want 0", used)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the spool never drained")
		}
		time.Sleep(10 * time.Millisecond)
	}
	// A cancelled reservation gives back what it took too.
	cancelled := sp.reserve(8192)
	sp.cancel(cancelled)
	if sp.used != 0 {
		t.Fatalf("a cancelled reservation left %d bytes used", sp.used)
	}
}

// spooledMemory is a spool whose tries at a disk that takes nothing come quickly, and a
// file of 48 KiB in it.
func spooledMemory(t *testing.T) (sp *spool, path string, data []byte) {
	t.Helper()
	sp = newSpool(filepath.Join(t.TempDir(), "spool"), 1<<20, slog.New(slog.DiscardHandler))
	sp.retry = 5 * time.Millisecond
	data = bytes.Repeat([]byte{7}, 48<<10)
	if path = sp.reserve(int64(len(data))); path == "" {
		t.Fatal("no room")
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return sp, path, data
}

// triedAgain waits until the disk hasn't taken path several times over, and checks that it is kept, and counted.
func triedAgain(t *testing.T, sp *spool, path string, size int) {
	t.Helper()
	waitFor(t, "several tries", func() bool {
		sp.mu.Lock()
		defer sp.mu.Unlock()
		return sp.waits[path] >= 4*sp.retry
	})
	sp.mu.Lock()
	defer sp.mu.Unlock()
	if _, err := os.Stat(path); err != nil || sp.used != int64(size) {
		t.Fatalf("the memory a machine needs: %v, %d bytes counted, want %d", err, sp.used, size)
	}
}

// drained waits until the spool has let go of path, and of all it counted for it.
func drained(t *testing.T, sp *spool, path string) {
	t.Helper()
	waitFor(t, "the spool to drain", func() bool {
		_, err := os.Lstat(path)
		sp.mu.Lock()
		defer sp.mu.Unlock()
		return os.IsNotExist(err) && sp.used == 0 && len(sp.targets) == 0 && len(sp.waits) == 0
	})
}

// A disk too full for a paused machine's memory: it is there to resume from all along, also for a snapshot linked
// meanwhile, and goes to the disk once that has room. On a small disk of the test's own (a mount namespace).
func TestSpoolKeepsMemoryAFullDiskHasNoRoomFor(t *testing.T) {
	const inside = "KANTEL_TEST_SMALL_DISK"
	if os.Getenv(inside) == "" {
		if out, err := exec.Command("unshare", "-Urm", "sh", "-c", `mount -t tmpfs tmpfs "$0"`, t.TempDir()).CombinedOutput(); err != nil {
			t.Skipf("needs unshare with a mount namespace: %v: %s", err, out)
		}
		cmd := exec.Command("unshare", "-Urm", os.Args[0], "-test.run", "^"+t.Name()+"$", "-test.v")
		cmd.Env = append(os.Environ(), inside+"=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		return
	}
	disk := t.TempDir()
	if err := syscall.Mount("tmpfs", disk, "tmpfs", 0, "size=64k"); err != nil {
		t.Fatal(err)
	}
	defer syscall.Unmount(disk, 0)
	fill := filepath.Join(disk, "fill")
	if err := os.WriteFile(fill, make([]byte, 40<<10), 0o600); err != nil {
		t.Fatal(err)
	}
	sp, path, data := spooledMemory(t)
	vm, snap := filepath.Join(disk, "vm-mem"), filepath.Join(disk, "snap-mem")
	if err := sp.place(path, vm); err != nil {
		t.Fatal(err)
	}
	triedAgain(t, sp, path, len(data))
	if err := sp.link(vm, snap); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(snap); err != nil || !bytes.Equal(got, data) {
		t.Fatalf("a snapshot's memory meanwhile: %d bytes, %v", len(got), err)
	}
	if err := os.Remove(fill); err != nil {
		t.Fatal(err)
	}
	drained(t, sp, path)
	for _, target := range []string{vm, snap} {
		info, err := os.Lstat(target)
		if err != nil || !info.Mode().IsRegular() {
			t.Fatalf("%s isn't on the disk: %v", target, err)
		}
		if got, _ := os.ReadFile(target); !bytes.Equal(got, data) {
			t.Fatalf("%s: wrong contents", target)
		}
	}
	if left, _ := os.ReadDir(disk); len(left) != 2 {
		t.Fatalf("copies left behind: %v", left)
	}
}

// Memory that can't take the place of one target's symlink is kept for that one alone, until it is gone.
func TestSpoolLetsGoOfMemoryOnceNothingNeedsIt(t *testing.T) {
	sp, path, data := spooledMemory(t)
	root := t.TempDir()
	stuck, fine := filepath.Join(root, "stuck-mem"), filepath.Join(root, "fine-mem")
	// A directory where the target's file is made: it can't be renamed over the symlink.
	if err := os.MkdirAll(filepath.Join(stuck+".spool", "full"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(path, stuck); err != nil {
		t.Fatal(err)
	}
	sp.targets[path] = []string{stuck}
	if err := sp.place(path, fine); err != nil {
		t.Fatal(err)
	}
	triedAgain(t, sp, path, len(data))
	if info, err := os.Lstat(fine); err != nil || !info.Mode().IsRegular() {
		t.Errorf("the other target isn't on the disk: %v", err)
	}
	if got, err := os.ReadFile(stuck); err != nil || !bytes.Equal(got, data) {
		t.Errorf("its memory: %d bytes, %v", len(got), err)
	}
	// Its sandbox deleted.
	if err := os.Remove(stuck); err != nil {
		t.Fatal(err)
	}
	drained(t, sp, path)
}
