package fc

import (
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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
	c := &Confiner{spool: spool, empty: empty, used: map[uint32]bool{}}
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
	inView(t, "", LaunchConfig{Binary: binary, Dir: linked, Reads: []string{state, mem}}, func(v *view) {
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
	inView(t, spool, LaunchConfig{Binary: binary, Dir: vm, Reads: []string{state, mem}}, func(v *view) {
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
		inView(t, "", LaunchConfig{Binary: binary, Dir: vm, Reads: []string{mem}}, func(*view) {})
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
