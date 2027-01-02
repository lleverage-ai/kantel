package fc

import (
	"bytes"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

// What a VM's Firecracker may add to its directory is its two sockets: anything else there, which the host would open
// by name as root, is refused.
func TestCloseDirRefusesWhatFirecrackerPlanted(t *testing.T) {
	id := uint32(os.Getuid())
	if id == 0 {
		t.Skip("the VM's files are told from the host's by their owner")
	}
	dir := t.TempDir()
	for _, name := range []string{APISocket, VsockSocket} {
		ln, err := net.Listen("unix", filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()
	}
	m := &Machine{Dir: dir, id: id}
	if err := m.closeDir(); err != nil {
		t.Fatalf("its sockets alone: %v", err)
	}
	if info, _ := os.Stat(dir); info.Mode().Perm() != 0o750 {
		t.Errorf("the directory is %v once closed: its group can still add to it", info.Mode())
	}
	if err := os.Symlink("/etc/shadow", filepath.Join(dir, "state.new")); err != nil {
		t.Fatal(err)
	}
	if err := m.closeDir(); err == nil {
		t.Error("took a link it planted")
	}
	_ = os.Remove(filepath.Join(dir, "state.new"))
	_ = os.Remove(filepath.Join(dir, VsockSocket))
	if err := os.Symlink("/run/other.sock", filepath.Join(dir, VsockSocket)); err != nil {
		t.Fatal(err)
	}
	if err := m.closeDir(); err == nil {
		t.Error("took a link in its socket's place")
	}
}

// What onOwnThread's function changes of its thread is its child's, and never the host's own threads'.
func TestOnOwnThreadKeepsToItself(t *testing.T) {
	var out []byte
	for range 20 {
		if err := onOwnThread(func() (err error) {
			if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
				return err
			}
			out, err = exec.Command("grep", "NoNewPrivs", "/proc/self/status").Output()
			return err
		}); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(out), "1") {
			t.Fatalf("the child has %q", out)
		}
	}
	// Threads that ran f are ending; any other with it set would run the host's own work.
	for range 100 {
		if set, _ := unix.PrctlRetInt(unix.PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0); set != 0 {
			t.Fatal("a thread of the host's has no_new_privs set")
		}
		done := make(chan int)
		go func() { set, _ := unix.PrctlRetInt(unix.PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0); done <- set }()
		if <-done != 0 {
			t.Fatal("a thread of the host's has no_new_privs set")
		}
	}
}

// inView builds the view cfg's Firecracker would have, and runs f in it, on a thread of its own.
func inView(t *testing.T, spool string, cfg LaunchConfig, f func(v *view)) {
	t.Helper()
	if _, err := os.Stat("/dev/kvm"); err != nil || os.Getuid() != 0 {
		t.Skip("needs root and /dev/kvm")
	}
	empty, err := emptyNamespace()
	if err != nil {
		t.Skipf("can't mount here: %v", err)
	}
	defer empty.Close()
	c := &Confiner{spool: spool, groups: filepath.Join(t.TempDir(), "groups"), empty: empty, used: map[uint32]bool{}}
	if err := onOwnThread(func() error {
		v, err := c.enter(cfg, vmmGroup+1)
		if err == nil {
			f(v)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func write(t *testing.T, path, text string, mode fs.FileMode) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), mode); err != nil {
		t.Fatal(err)
	}
	return path
}

func holds(t *testing.T, path, want string) {
	t.Helper()
	if got, err := os.ReadFile(path); err != nil || string(got) != want {
		t.Errorf("%s holds %q (%v), want %q", path, got, err, want)
	}
}

// A host whose state directory is a link to another disk: the VM's directory is given by the link, and so are the files
// in it, whose own paths then need no link of their own.
func TestAViewThroughALinkedRoot(t *testing.T) {
	dir := t.TempDir()
	vm := filepath.Join(dir, "disk", "vm")
	write(t, filepath.Join(vm, "state"), "state", 0o600)
	write(t, filepath.Join(vm, "mem"), "mem", 0o600)
	write(t, filepath.Join(dir, "disk", "images", "root"), "root", 0o644)
	binary := write(t, filepath.Join(dir, "firecracker"), "fc", 0o755)
	root := filepath.Join(dir, "root")
	if err := os.Symlink("disk", root); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "images", "root"), filepath.Join(vm, RootfsFile)); err != nil {
		t.Fatal(err)
	}
	linked := filepath.Join(root, "vm")
	state, mem := filepath.Join(linked, "state"), filepath.Join(linked, "mem")
	inView(t, "", LaunchConfig{Binary: binary, Dir: linked, Snapshot: []string{state, mem}}, func(v *view) {
		holds(t, v.names[state], "state")
		holds(t, v.names[mem], "mem")
		holds(t, state, "state")
		holds(t, filepath.Join(v.dir, RootfsFile), "root")
	})
}

// The spool's worker puts a stopped VM's memory on the disk, and removes the file, whenever it is done: also between a
// restore's Firecracker starting and its reading the memory.
func TestAViewKeepsSpooledMemoryTheSpoolMoves(t *testing.T) {
	dir := t.TempDir()
	vm, spool := filepath.Join(dir, "vm"), filepath.Join(dir, "spool")
	write(t, filepath.Join(vm, "state"), "state", 0o600)
	spooled := write(t, filepath.Join(spool, "1.mem"), "memory", 0o600)
	state, mem := filepath.Join(vm, "state"), filepath.Join(vm, "mem")
	if err := os.Symlink(spooled, mem); err != nil {
		t.Fatal(err)
	}
	binary := write(t, filepath.Join(dir, "firecracker"), "fc", 0o755)
	entered, moved := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(moved)
		<-entered
		onDisk := write(t, mem+".spool", "memory", 0o600)
		if err := os.Rename(onDisk, mem); err != nil {
			t.Error(err)
		}
		if err := os.Remove(spooled); err != nil {
			t.Error(err)
		}
	}()
	inView(t, spool, LaunchConfig{Binary: binary, Dir: vm, Snapshot: []string{state, mem}}, func(v *view) {
		close(entered)
		<-moved
		if _, err := os.Stat(spooled); err == nil {
			t.Error("the spool's file is still there")
		}
		holds(t, v.names[mem], "memory")
		holds(t, v.names[state], "state")
		if want := Pinned + spooled; v.names[mem] != want {
			t.Errorf("shown as %s, want %s, which a restarted host looks for", v.names[mem], want)
		}
	})
}

// Letting a VM run Firecracker takes nothing from anyone who could: the host starts it unconfined too.
func TestAViewLeavesFirecrackerItsMode(t *testing.T) {
	for _, mode := range []fs.FileMode{0o700, 0o750, 0o755, 0o500} {
		dir := t.TempDir()
		binary := write(t, filepath.Join(dir, "firecracker"), "fc", mode)
		vm := filepath.Join(dir, "vm")
		mem := write(t, filepath.Join(vm, "mem"), "mem", 0o700)
		inView(t, "", LaunchConfig{Binary: binary, Dir: vm, Snapshot: []string{mem}}, func(*view) {})
		info, err := os.Stat(binary)
		if err != nil {
			t.Fatal(err)
		}
		if got := info.Mode().Perm(); got&mode != mode || got&0o055 == 0 {
			t.Errorf("a firecracker of mode %o is left %o", mode, got)
		}
		if info, _ := os.Stat(mem); info.Mode().Perm() != 0o640 {
			t.Errorf("a memory file is left %o", info.Mode().Perm())
		}
	}
}

// No two snapshots' files are given one group, whatever stops the host between them; a file keeps the one it has.
func TestSnapshotFilesNeverShareAGroup(t *testing.T) {
	groups := filepath.Join(t.TempDir(), "groups")
	seen := map[uint32]bool{}
	take := func(c *Confiner, gid uint32) uint32 {
		t.Helper()
		group, err := c.fileGroup(gid)
		if err != nil {
			t.Fatal(err)
		}
		if group < fileGroups || group >= fileGroups+fileGroupCount {
			t.Fatalf("group %d isn't a snapshot file's", group)
		}
		return group
	}
	for range 3 {
		c := &Confiner{groups: groups}
		for range groupBlock + 1 {
			group := take(c, 0)
			if seen[group] {
				t.Fatalf("group %d was given twice", group)
			}
			seen[group] = true
			if again := take(c, group); again != group {
				t.Fatalf("a file of group %d is given %d", group, again)
			}
		}
	}
	// One picked at random, by a kantel-host from before they were counted, may be another file's too.
	if old := uint32(vmmGroup + vmmIDs + 7); take(&Confiner{groups: groups}, old) == old {
		t.Error("a file keeps a group picked at random")
	}
	if err := os.WriteFile(groups, []byte("not a number\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if group, err := (&Confiner{groups: groups}).fileGroup(0); err == nil {
		t.Errorf("gave group %d without knowing which are given", group)
	}
}

// VMs restored from one snapshot at once are let read its file by the same group: one given to each would shut out all but
// the last.
func TestVMsRestoringOneSnapshotShareItsGroup(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("needs root, to give a file a group")
	}
	dir := t.TempDir()
	c := &Confiner{groups: filepath.Join(dir, "groups")}
	for i := range 50 {
		mem := write(t, filepath.Join(dir, strconv.Itoa(i)), "mem", 0o600)
		groups := make(chan uint32, 8)
		start := make(chan struct{})
		for range cap(groups) {
			go func() {
				<-start
				v := &view{names: map[string]string{}, links: map[string]string{}}
				if err := c.pin(v, mem, 0); err != nil {
					t.Error(err)
				}
				for _, mt := range v.mounts {
					_ = unix.Close(mt.tree)
				}
				groups <- append(v.groups, 0)[0]
			}()
		}
		close(start)
		first := <-groups
		for range cap(groups) - 1 {
			if group := <-groups; group != first || group == 0 {
				t.Fatalf("one VM has group %d, another %d", first, group)
			}
		}
	}
}

// A snapshot's files are its VMs' alone, whoever could read them (a Firecracker that wasn't confined leaves them readable
// by all); what VMs share is left as it is where all may read it, and is every VM's where not.
func TestAViewsFilesAreReadOnlyByWhoMay(t *testing.T) {
	dir := t.TempDir()
	vm := filepath.Join(dir, "vm")
	mode := func(path string) (fs.FileMode, uint32) {
		t.Helper()
		var st unix.Stat_t
		if err := unix.Stat(path, &st); err != nil {
			t.Fatal(err)
		}
		return fs.FileMode(st.Mode & 0o777), st.Gid
	}
	binary := write(t, filepath.Join(dir, "firecracker"), "fc", 0o755)
	kernel := write(t, filepath.Join(dir, "vmlinux"), "kernel", 0o644)
	private := write(t, filepath.Join(dir, "initramfs"), "initramfs", 0o600)
	state := write(t, filepath.Join(vm, "state"), "state", 0o644)
	mem := write(t, filepath.Join(vm, "mem"), "mem", 0o666)
	if err := os.Chmod(mem, 0o666); err != nil {
		t.Fatal(err)
	}
	inView(t, "", LaunchConfig{Binary: binary, Dir: vm, Images: []string{kernel, private, ""}, Snapshot: []string{state, mem}}, func(v *view) {
		holds(t, v.names[kernel], "kernel")
		holds(t, v.names[mem], "mem")
		_, ofState := mode(v.names[state])
		_, ofMem := mode(v.names[mem])
		if !slices.Equal(v.groups, []uint32{vmmGroup, ofState, ofMem}) || ofState == ofMem {
			t.Errorf("the VM has groups %v; its files' are %d and %d", v.groups, ofState, ofMem)
		}
	})
	for _, path := range []string{state, mem} {
		if perm, group := mode(path); perm != 0o640 || group < fileGroups {
			t.Errorf("%s is left %o, group %d", filepath.Base(path), perm, group)
		}
	}
	if perm, group := mode(kernel); perm != 0o644 || group == vmmGroup {
		t.Errorf("a kernel all may read is left %o, group %d", perm, group)
	}
	if perm, group := mode(private); perm != 0o640 || group != vmmGroup {
		t.Errorf("an image only the host could read is left %o, group %d", perm, group)
	}
}

// copySparse copies files in Go without invoking PATH binaries, preserving exact contents, mode, logical size and
// holes (including turning dense zero pages into holes).
func TestCopySparsePreservesDataModeAndHoles(t *testing.T) {
	// Empty PATH proves no external `cp` binary is ever executed.
	t.Setenv("PATH", "")

	dir := t.TempDir()
	// 1. Empty file.
	emptySrc := write(t, filepath.Join(dir, "empty.src"), "", 0o600)
	emptyDst := filepath.Join(dir, "empty.dst")
	if err := copySparse(emptySrc, emptyDst); err != nil {
		t.Fatal(err)
	}
	holds(t, emptyDst, "")

	// 2. Sparse file with leading hole, data island, dense zero run, middle hole, data at an unaligned offset, and
	// trailing hole (8 MiB logical size, only ~12 KiB of non-zero data).
	const totalSize = 8 << 20
	srcPath := filepath.Join(dir, "mem.src")
	f, err := os.OpenFile(srcPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	want := make([]byte, totalSize)
	put := func(off int64, data []byte) {
		t.Helper()
		if _, err := f.WriteAt(data, off); err != nil {
			t.Fatal(err)
		}
		copy(want[off:], data)
	}
	// Leading hole [0, 1 MiB), data at 1 MiB, dense zeros at 1 MiB + 4 KiB..2 MiB, hole [2 MiB, 5 MiB), unaligned data
	// at 5 MiB + 123, trailing hole to 8 MiB.
	put(1<<20, bytes.Repeat([]byte("A"), 4096))
	put(1<<20+4096, make([]byte, 1<<20-4096)) // dense zero blocks: should become sparse holes in dst
	put(5<<20+123, []byte("hello-sparse-tail"))
	if err := f.Truncate(totalSize); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	dstPath := filepath.Join(dir, "mem.dst")
	if err := copySparse(srcPath, dstPath); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(dstPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("copied bytes differ (got %d bytes, want %d)", len(got), len(want))
	}
	var st syscall.Stat_t
	if err := syscall.Stat(dstPath, &st); err != nil {
		t.Fatal(err)
	}
	if perm := fs.FileMode(st.Mode & 0o777); perm != 0o600 {
		t.Fatalf("mode = %o, want 0600", perm)
	}
	if alloc := st.Blocks * 512; alloc >= 1<<20 {
		t.Fatalf("copied file allocated %d bytes (expected sparse holes < 1 MiB for 8 MiB logical)", alloc)
	}

	// 3. Symlink at destination is replaced atomically rather than followed.
	target := write(t, filepath.Join(dir, "secret"), "untouched", 0o600)
	linkDst := filepath.Join(dir, "link.dst")
	if err := os.Symlink(target, linkDst); err != nil {
		t.Fatal(err)
	}
	if err := copySparse(emptySrc, linkDst); err != nil {
		t.Fatal(err)
	}
	holds(t, target, "untouched")
	if fi, err := os.Lstat(linkDst); err != nil || fi.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("destination remained a symlink or failed stat: %v %v", fi, err)
	}

	// 4. Missing destination directory returns an error without panicking.
	if err := copySparse(emptySrc, filepath.Join(dir, "nope", "out")); err == nil {
		t.Fatal("expected error writing to missing directory")
	}
}

// move crosses filesystems using copySparse without relying on PATH, removing the source and keeping holes sparse.
func TestMoveAcrossFilesystemsWithoutPATH(t *testing.T) {
	t.Setenv("PATH", "")

	srcDir := t.TempDir()
	var srcStat syscall.Stat_t
	if err := syscall.Stat(srcDir, &srcStat); err != nil {
		t.Fatal(err)
	}
	var dstDir string
	for _, parent := range []string{"/dev/shm", "."} {
		cand, err := os.MkdirTemp(parent, "fc-move-")
		if err != nil {
			continue
		}
		t.Cleanup(func() { _ = os.RemoveAll(cand) })
		var st syscall.Stat_t
		if syscall.Stat(cand, &st) == nil && st.Dev != srcStat.Dev {
			dstDir = cand
			break
		}
	}
	if dstDir == "" {
		t.Skip("no second filesystem available to trigger EXDEV")
	}

	src := filepath.Join(srcDir, "snap.mem.out")
	f, err := os.OpenFile(src, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	const size = 4 << 20
	if _, err := f.WriteAt([]byte("snapshot-mem"), 2<<20); err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(size); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	dst := filepath.Join(dstDir, "snap.mem")
	if err := move(src, dst); err != nil {
		t.Fatalf("cross-fs move failed: %v", err)
	}
	if _, err := os.Lstat(src); !os.IsNotExist(err) {
		t.Fatalf("source %s still exists after move: %v", src, err)
	}
	var st syscall.Stat_t
	if err := syscall.Stat(dst, &st); err != nil {
		t.Fatal(err)
	}
	if st.Size != size {
		t.Fatalf("dst size = %d, want %d", st.Size, size)
	}
	if alloc := st.Blocks * 512; alloc >= 1<<20 {
		t.Fatalf("cross-fs moved file allocated %d bytes (expected sparse)", alloc)
	}
	got, err := os.ReadFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	if string(got[2<<20:2<<20+12]) != "snapshot-mem" {
		t.Fatalf("unexpected data at 2 MiB: %q", got[2<<20:2<<20+12])
	}
}
