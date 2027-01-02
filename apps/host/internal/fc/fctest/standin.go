package fctest

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
)

// A stand-in for Firecracker and the guest in its VM, a process as they are: this test binary, run by the script
// StandIn makes. It takes any API call; the one that has the VM run (a snapshot's load, or a boot's start) first runs
// standInRuns, a shell command, in the VM's directory, and a guest agent answers from then on.
const standInRuns = "KANTEL_STAND_IN_RUNS"

// Identity is where the stand-in guest writes the identity it was last given, in its VM's directory.
const Identity = "identity"

// Asked is where the stand-in guest writes the commands it is asked to run, in its VM's directory.
const Asked = "asked"

// Silent is a file in the stand-in's VM's directory naming the one path its guest never answers, asked from then on, and Held
// one it makes there once it has been asked that.
const (
	Silent = "silent"
	Held   = "held"
)

func init() {
	if pid := os.Getenv(holds); pid != "" {
		hold(pid)
	}
	runs, ok := os.LookupEnv(standInRuns)
	if !ok {
		return
	}
	if _, err := os.Stat(stuck); err == nil {
		beHeld()
	}
	api, err := net.Listen("unix", fc.APISocket)
	if err != nil {
		panic(err)
	}
	panic(http.Serve(api, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/snapshot/load" || r.URL.Path == "/actions" {
			if out, err := exec.Command("sh", "-c", runs).CombinedOutput(); err != nil {
				http.Error(w, fmt.Sprintf("%v: %s", err, out), http.StatusBadRequest)
				return
			}
			guest, err := net.Listen("unix", fc.VsockSocket)
			if err != nil {
				panic(err)
			}
			go func() {
				panic(http.Serve(VsockListener{guest}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if silent, _ := os.ReadFile(Silent); string(silent) == r.URL.Path {
						_, _ = io.Copy(io.Discard, r.Body)
						_ = os.WriteFile(Held, nil, 0o600)
						<-r.Context().Done()
						return
					}
					if r.URL.Path == "/exec" || r.URL.Path == "/commands" {
						body, _ := io.ReadAll(r.Body)
						log, _ := os.OpenFile(Asked, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
						_, _ = log.Write(append(body, '\n'))
						_ = log.Close()
					}
					if r.URL.Path == "/identity" {
						body, _ := io.ReadAll(r.Body)
						_ = os.WriteFile(Identity, body, 0o600)
					}
					_, _ = io.WriteString(w, `{"ok":true}`)
				})))
			}()
		}
		if r.URL.Path == "/snapshot/create" {
			var into struct {
				State  string `json:"snapshot_path"`
				Memory string `json:"mem_file_path"`
			}
			_ = json.NewDecoder(r.Body).Decode(&into)
			for _, path := range []string{into.State, into.Memory} {
				if err := os.WriteFile(path, []byte("saved"), 0o600); err != nil {
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
			}
		}
		w.WriteHeader(http.StatusNoContent)
	})))
}

// VsockListener takes connections as Firecracker's vsock socket does: a line asking for a port, and its answer.
type VsockListener struct{ net.Listener }

func (l VsockListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	// Nothing follows the line until it is answered.
	if _, err := bufio.NewReader(conn).ReadString('\n'); err == nil {
		_, _ = io.WriteString(conn, "OK 1\n")
	}
	return conn, nil
}

// StandIn makes a program in root, a host's state directory, that stands in for Firecracker, and answers its path. launches is
// shell run as each starts, and runs as each VM does, both in the VM's directory.
func StandIn(t testing.TB, root, launches, runs string) string {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "firecracker")
	script := fmt.Sprintf("#!/bin/sh\n%s\n%s='%s' exec '%s' \"$@\"\n", launches, standInRuns, runs, self)
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

// stuck is a file in the state directory, as a VM's directory there names it.
const stuck = "../../../stuck"

// holds has this test binary hold a process at its exit: the one with the number it is set to.
const holds = "KANTEL_HOLDS"

// StickStandIns has each stand-in started in root from now on keep all it has once it is killed, until letGo, as Stuck's
// process does.
func StickStandIns(t testing.TB, root string) (letGo func()) {
	t.Helper()
	// Skipped here where no process can be held.
	_, over := Stuck(t, t.TempDir())
	over()
	file := filepath.Join(root, "stuck")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	letGo = func() { _ = os.Remove(file) }
	t.Cleanup(letGo)
	return letGo
}

// beHeld has a process of its own hold this one at its exit (hold), and returns once it does.
func beHeld() {
	// A process may be traced by one it isn't descended from only where it says so.
	_ = unix.Prctl(unix.PR_SET_PTRACER, ^uintptr(0), 0, 0, 0)
	self, err := os.Executable()
	if err != nil {
		panic(err)
	}
	holder := exec.Command(self)
	holder.Env = append(os.Environ(), fmt.Sprintf("%s=%d", holds, os.Getpid()))
	// Not the VM's group, nor its arguments.
	holder.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	said, err := holder.StdoutPipe()
	if err != nil {
		panic(err)
	}
	if err := holder.Start(); err != nil {
		panic(err)
	}
	if line, err := bufio.NewReader(said).ReadString('\n'); err != nil {
		panic(fmt.Sprintf("it isn't held: %q %v", line, err))
	}
}

// hold holds process pid at its exit for as long as the file stuck is there, and ends this one.
func hold(pid string) {
	runtime.LockOSThread()
	held, err := strconv.Atoi(pid)
	if err != nil {
		panic(err)
	}
	if _, _, no := unix.Syscall6(unix.SYS_PTRACE, unix.PTRACE_SEIZE, uintptr(held), 0, unix.PTRACE_O_TRACEEXIT, 0, 0); no != 0 {
		panic(no)
	}
	fmt.Println("held")
	for {
		var status syscall.WaitStatus
		if _, err := syscall.Wait4(held, &status, syscall.WALL, nil); err == syscall.EINTR {
			continue
		} else if err != nil || !status.Stopped() {
			os.Exit(0)
		}
		if status.TrapCause() != unix.PTRACE_EVENT_EXIT {
			_ = syscall.PtraceCont(held, int(status.StopSignal()))
			continue
		}
		// Not for ever, should the test have gone without letting go.
		for deadline := time.Now().Add(2 * time.Minute); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
			if _, err := os.Stat(stuck); err != nil {
				break
			}
		}
		_ = unix.PtraceDetach(held)
		os.Exit(0)
	}
}
