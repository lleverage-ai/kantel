package fc

import (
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
