// Package fctest has what tests of ending VMs need: a process that stands for a VM's Firecracker and doesn't go when it is
// killed.
package fctest

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
)

// Left starts a process that works in dir and has the arguments fc.Launch gives a Firecracker, noted nowhere, and reaps it
// once it has gone. It has files open beside its own.
func Left(t testing.TB, dir string, files ...*os.File) (pid int) {
	pid, _ = start(t, dir, false, files...)
	return pid
}

// Stuck is Left with a process that, once killed, keeps all it has until letGo, as one with a thread stuck in the kernel
// does: it is held by ptrace at its exit.
func Stuck(t testing.TB, dir string) (pid int, letGo func()) {
	return start(t, dir, true)
}

// Note notes pid in dir as fc.Launch does.
func Note(t testing.TB, dir string, pid int) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, fc.PidFile), []byte(fmt.Sprint(pid)), 0o600); err != nil {
		t.Fatal(err)
	}
}

// Gone says process pid has gone, or is a zombie.
func Gone(pid int) bool {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
	return err != nil || len(raw) == 0
}

func start(t testing.TB, dir string, stuck bool, files ...*os.File) (int, func()) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	stdin, open, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("sh", "-c", "read x", "firecracker", "--api-sock", fc.APISocket, "--level", "Warning")
	cmd.Dir, cmd.Stdin, cmd.ExtraFiles = dir, stdin, files
	release, started, reaped := make(chan struct{}), make(chan error, 1), make(chan struct{})
	go func() {
		defer close(reaped)
		// One thread traces it, and is the only one that waits for it.
		runtime.LockOSThread()
		err := cmd.Start()
		if err == nil && stuck {
			if _, _, no := unix.Syscall6(unix.SYS_PTRACE, unix.PTRACE_SEIZE, uintptr(cmd.Process.Pid), 0, unix.PTRACE_O_TRACEEXIT, 0, 0); no != 0 {
				err = fmt.Errorf("ptrace: %w", no)
			}
		}
		started <- err
		if cmd.Process == nil {
			return
		}
		for {
			var status syscall.WaitStatus
			_, err := syscall.Wait4(cmd.Process.Pid, &status, syscall.WALL, nil)
			if err == syscall.EINTR {
				continue
			}
			if err != nil || status.Exited() || status.Signaled() {
				return
			}
			<-release
			_ = unix.PtraceDetach(cmd.Process.Pid)
		}
	}()
	err = <-started
	letGo := sync.OnceFunc(func() { close(release) })
	t.Cleanup(func() {
		letGo()
		if cmd.Process != nil {
			_ = syscall.Kill(cmd.Process.Pid, syscall.SIGKILL)
		}
		<-reaped
		stdin.Close()
		open.Close()
	})
	if err != nil {
		t.Skip("no process to hold at its exit:", err)
	}
	// Its arguments can be read only some milliseconds after its start is known: until then it is no VM's to who looks.
	for deadline := time.Now().Add(20 * time.Second); Gone(cmd.Process.Pid); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the process never had its arguments")
		}
	}
	return cmd.Process.Pid, letGo
}
