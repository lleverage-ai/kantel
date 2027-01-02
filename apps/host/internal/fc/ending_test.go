package fc_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc/fctest"
)

func shortExit(t *testing.T) {
	was := fc.LeftoverExit
	fc.LeftoverExit = 200 * time.Millisecond
	t.Cleanup(func() { fc.LeftoverExit = was })
}

func processes(t *testing.T, root string) *fc.Processes {
	t.Helper()
	vms, err := fc.ReadProcesses(root)
	if err != nil {
		t.Fatal(err)
	}
	return vms
}

func until(t *testing.T, what string, done func() bool) {
	t.Helper()
	for deadline := time.Now().Add(20 * time.Second); !done(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("never:", what)
		}
	}
}

// A VM's process is found by where it works and how it was started, whatever its PID file says; another process that works
// there, or has the number noted there, is none of the host's.
func TestLeftoversAreFoundWithoutTheirPidFile(t *testing.T) {
	elsewhere := exec.Command("sleep", "60")
	if err := elsewhere.Start(); err != nil {
		t.Skip("no sleep:", err)
	}
	t.Cleanup(func() { _ = elsewhere.Process.Kill(); _ = elsewhere.Wait() })
	for name, note := range map[string]func(dir string){
		"none":              func(string) {},
		"empty":             func(dir string) { _ = os.WriteFile(filepath.Join(dir, fc.PidFile), nil, 0o600) },
		"another process's": func(dir string) { fctest.Note(t, dir, elsewhere.Process.Pid) },
	} {
		t.Run(name, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "state")
			// Reached through a link, as an operator's may be.
			if err := os.Symlink(t.TempDir(), root); err != nil {
				t.Fatal(err)
			}
			dir := filepath.Join(root, "sbx_a", "vm")
			pid := fctest.Left(t, dir)
			note(dir)
			shell := exec.Command("sleep", "60")
			shell.Dir = dir
			if err := shell.Start(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = shell.Process.Kill(); _ = shell.Wait() })
			vms := processes(t, root)
			if left := vms.In(filepath.Join(root, "sbx_b", "vm")); len(left) != 0 {
				t.Fatalf("found in another directory: %+v", left)
			}
			then := false
			ending := fc.NewEnding(slog.New(slog.DiscardHandler))
			ending.End(dir, vms.In(dir), func() { then = true })
			if !fctest.Gone(pid) || !then || ending.Has(dir) {
				t.Errorf("its process gone %v, what follows done %v", fctest.Gone(pid), then)
			}
			if fctest.Gone(shell.Process.Pid) || fctest.Gone(elsewhere.Process.Pid) {
				t.Error("another process was ended")
			}
		})
	}
}

// One whose directory has been deleted is found too, though another has its name since.
func TestStraysAreFound(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "rt-1", "vm")
	pid := fctest.Left(t, dir)
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	vms := processes(t, root)
	if left := vms.In(dir); len(left) != 0 {
		t.Errorf("found in the new directory: %+v", left)
	}
	strays := vms.Strays()
	if len(strays) != 1 || strays[0].Dir != dir {
		t.Fatalf("found %+v", strays)
	}
	fc.NewEnding(slog.New(slog.DiscardHandler)).End(dir, strays, func() {})
	if !fctest.Gone(pid) {
		t.Error("it runs on")
	}
}

// A container's processes are seen from outside it, and a kantel-host in one has its VMs in directories called what this
// host's are: they are left alone, noted, found or strays. A confined VM of this host's is the first process of a PID
// namespace of its own.
func TestAnotherHostsVMInAContainerIsLeftAlone(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const args = ` --api-sock ` + fc.APISocket + ` --level Warning`
	const vm = `sh -c "sleep 60; :" firecracker` + args
	for name, c := range map[string]struct {
		script string
		// inside is how many processes the VM's is below the namespace's first.
		inside int
		found  int
	}{
		"a container's": {vm + " & wait", 1, 0},
		"a confined VM": {"exec " + vm, 0, 1},
		"a confined VM killed, with a thread left": {"KANTEL_FIRST_THREAD_ENDS=1 exec '" + self + "'" + args, 0, 1},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			dir, script := filepath.Join(root, "template.building", "vm"), filepath.Join(t.TempDir(), "script")
			if err := errors.Join(os.MkdirAll(dir, 0o700), os.WriteFile(script, []byte(c.script), 0o600)); err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command("unshare", "-Urpf", "--kill-child", "sh", script)
			cmd.Dir = dir
			if err := cmd.Start(); err != nil {
				t.Skip("no unshare:", err)
			}
			over := make(chan struct{})
			go func() { defer close(over); _ = cmd.Wait() }()
			t.Cleanup(func() { _ = cmd.Process.Kill(); <-over })
			// unshare starts its child before it knows that it may have the namespace, so that can end at any of these waits.
			wait := func(what string, done func() bool) {
				until(t, what, func() bool {
					select {
					case <-over:
						t.Skip("no PID namespace of our own")
					default:
					}
					return done()
				})
			}
			pid := 0
			wait("the VM's start", func() bool {
				pid = cmd.Process.Pid
				for range c.inside + 1 {
					pid = child(pid)
				}
				return pid != 0
			})
			threads := func(name, says string) bool {
				files, _ := filepath.Glob(fmt.Sprintf("/proc/%d/task/*/%s", pid, name))
				return slices.ContainsFunc(files, func(file string) bool {
					raw, _ := os.ReadFile(file)
					return strings.Contains(string(raw), says)
				})
			}
			wait("the VM's arguments", func() bool { return threads("cmdline", "--api-sock") })
			if strings.Contains(c.script, self) {
				wait("its first thread's end", func() bool { return threads("stat", ") Z ") })
			}
			if left := processes(t, root).In(dir); len(left) != c.found {
				t.Errorf("found %d by its directory, not %d", len(left), c.found)
			}
			fctest.Note(t, dir, pid)
			if left := processes(t, root).In(dir); len(left) != c.found {
				t.Errorf("found %d noted, not %d", len(left), c.found)
			}
			if err := os.RemoveAll(dir); err != nil {
				t.Fatal(err)
			}
			if left := processes(t, root).Strays(); len(left) != c.found {
				t.Errorf("found %d strays, not %d", len(left), c.found)
			}
		})
	}
}

// child is the first process pid started, 0 for none.
func child(pid int) (first int) {
	raw, _ := os.ReadFile(fmt.Sprintf("/proc/%d/task/%d/children", pid, pid))
	_, _ = fmt.Sscan(string(raw), &first)
	return first
}

// A killed process that doesn't go keeps its memory and its directory: it is counted, no VM is started there, and what was
// to follow its end waits until it has gone.
func TestAVMThatDoesntGoIsCountedUntilItHas(t *testing.T) {
	shortExit(t)
	root := t.TempDir()
	dir := filepath.Join(root, "vm")
	_, letGo := fctest.Stuck(t, dir)
	var log strings.Builder
	ending := fc.NewEnding(slog.New(slog.NewTextHandler(&log, nil)))
	then := make(chan struct{})
	ending.End(dir, processes(t, root).In(dir), func() { close(then) })
	if !ending.Has(dir) || ending.MemoryMiB() == 0 {
		t.Fatalf("counted %v, with %d MiB", ending.Has(dir), ending.MemoryMiB())
	}
	if said := log.String(); !strings.Contains(said, dir) {
		t.Errorf("the log doesn't name it: %q", said)
	}
	if _, err := fc.Launch(context.Background(), fc.LaunchConfig{Binary: "/bin/true", Dir: dir, Ending: ending}); err == nil || !strings.Contains(err.Error(), "hasn't gone") {
		t.Errorf("a VM started beside it: %v", err)
	}
	select {
	case <-then:
		t.Fatal("what follows its end didn't wait for it")
	default:
	}
	letGo()
	until(t, "its end", func() bool { return !ending.Has(dir) })
	<-then
	if ending.MemoryMiB() != 0 {
		t.Errorf("%d MiB still counted", ending.MemoryMiB())
	}
}

// The same of a VM this run of the host ends (Kill), which says that it hasn't gone; what is to follow its end does so in
// order, what is given meanwhile too.
func TestKillCountsAVMThatDoesntGo(t *testing.T) {
	was := fc.KilledExit
	fc.KilledExit = 100 * time.Millisecond
	t.Cleanup(func() { fc.KilledExit = was })
	dir := t.TempDir()
	pid, letGo := fctest.Stuck(t, dir)
	if err := os.WriteFile(filepath.Join(dir, fc.APISocket), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	machine, err := fc.Attach(dir, pid)
	if err != nil {
		t.Fatal(err)
	}
	ending := fc.NewEnding(slog.New(slog.DiscardHandler))
	machine.Ending = ending
	if ending.Follow(dir, func() { t.Error("followed the end of a VM that runs") }) {
		t.Error("a VM that runs is taken for one that ends")
	}
	if machine.Kill() {
		t.Error("said to have gone")
	}
	one := ending.MemoryMiB()
	// Again, as its sandbox's delete does: once counted, not twice.
	if machine.Kill() {
		t.Error("said to have gone")
	}
	if one == 0 || ending.MemoryMiB() != one {
		t.Fatalf("counted %d MiB, then %d", one, ending.MemoryMiB())
	}
	followed := make(chan string, 3)
	if !ending.Follow(dir, func() {
		followed <- "first"
		ending.Follow(dir, func() { followed <- "last" })
	}) || !ending.Follow(dir, func() { followed <- "second" }) {
		t.Fatal("nothing can follow its end")
	}
	select {
	case what := <-followed:
		t.Fatalf("the %s didn't wait for its end", what)
	case <-time.After(50 * time.Millisecond):
	}
	letGo()
	until(t, "its end", func() bool { return !ending.Has(dir) })
	if got := []string{<-followed, <-followed, <-followed}; !slices.Equal(got, []string{"first", "second", "last"}) || ending.MemoryMiB() != 0 {
		t.Errorf("followed by %v, with %d MiB still counted", got, ending.MemoryMiB())
	}
}

// A process whose first thread has ended, and another not, hasn't gone: its memory is still there.
func TestAProcessWithAThreadLeftHasntGone(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(self, "-test.run=^"+t.Name()+"$")
	cmd.Env = append(os.Environ(), "KANTEL_FIRST_THREAD_ENDS=1")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	stat := fmt.Sprintf("/proc/%d/stat", cmd.Process.Pid)
	until(t, "its first thread's end", func() bool { raw, _ := os.ReadFile(stat); return strings.Contains(string(raw), ") Z ") })
	if fc.Exited(cmd.Process) {
		t.Error("taken for gone")
	}
	if fc.UsedMiB(cmd.Process.Pid) == 0 {
		t.Error("its memory isn't seen")
	}
	_ = syscall.Kill(cmd.Process.Pid, syscall.SIGKILL)
	until(t, "its end", func() bool { return fc.Exited(cmd.Process) })
}

// A launch that can't note its process fails, and leaves none running: what the host can't find again, it doesn't start.
func TestALaunchNotesItsProcess(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, fc.PidFile), 0o700); err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(t.TempDir(), "firecracker")
	if err := os.WriteFile(binary, []byte("#!/bin/sh\necho $$ > ran\nexec sleep 60\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := fc.Launch(context.Background(), fc.LaunchConfig{Binary: binary, Dir: dir}); err == nil || !strings.Contains(err.Error(), "noting") {
		t.Fatalf("answered %v", err)
	}
	proc, err := os.ReadDir("/proc")
	if err != nil {
		t.Skip("no /proc:", err)
	}
	for _, e := range proc {
		if cwd, _ := os.Readlink(filepath.Join("/proc", e.Name(), "cwd")); cwd == dir {
			t.Errorf("process %s runs on", e.Name())
		}
	}
}

// The network device a VM has open is read from its process, which is all that says it where its record can't be read. In
// a network namespace of its own, where making one needs no root.
func TestALeftoversNetworkDeviceIsKnown(t *testing.T) {
	const inside = "KANTEL_TEST_TAP"
	if os.Getenv(inside) == "" {
		if out, err := exec.Command("unshare", "-rn", "ip", "tuntap", "add", "dev", "kt7", "mode", "tap").CombinedOutput(); err != nil {
			t.Skipf("no TAP device of our own: %v: %s", err, out)
		}
		cmd := exec.Command("unshare", "-rn", os.Args[0], "-test.run=^"+t.Name()+"$", "-test.v")
		cmd.Env = append(os.Environ(), inside+"=1")
		if out, err := cmd.CombinedOutput(); err != nil || !strings.Contains(string(out), "--- PASS: "+t.Name()) {
			t.Fatalf("%v\n%s", err, out)
		}
		return
	}
	fd, err := unix.Open("/dev/net/tun", unix.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	tun := os.NewFile(uintptr(fd), "tun")
	defer tun.Close()
	req, err := unix.NewIfreq("kt7")
	if err != nil {
		t.Fatal(err)
	}
	req.SetUint16(unix.IFF_TAP | unix.IFF_NO_PI)
	if err := unix.IoctlIfreq(fd, unix.TUNSETIFF, req); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	dir := filepath.Join(root, "vm")
	fctest.Left(t, dir, tun)
	if left := processes(t, root).In(dir); len(left) != 1 || !slices.Equal(left[0].Taps, []string{"kt7"}) {
		t.Fatalf("found %+v", left)
	}
}

// A process is known by its user while any thread of it runs, and not once it only waits to be reaped.
func TestProcessesAreFoundByTheirUser(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	first := exec.Command(self)
	first.Env = append(os.Environ(), "KANTEL_FIRST_THREAD_ENDS=1")
	ended := exec.Command("true")
	if err := errors.Join(first.Start(), ended.Start()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = first.Process.Kill(), first.Wait(); _ = ended.Wait() })
	state := func(pid int) string {
		raw, _ := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
		_, rest, _ := strings.Cut(string(raw), ") ")
		return strings.SplitN(rest, " ", 2)[0]
	}
	until(t, "the end of the first thread and of the other process", func() bool {
		return state(first.Process.Pid) == "Z" && state(ended.Process.Pid) == "Z"
	})
	me := uint32(os.Geteuid())
	running, err := fc.RunningAs(me, 1)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(running[me], first.Process.Pid) || !slices.Contains(running[me], os.Getpid()) {
		t.Error("a process that runs isn't found")
	}
	if slices.Contains(running[me], ended.Process.Pid) {
		t.Error("one that has ended is")
	}
	if others, err := fc.RunningAs(me+1, 1); err != nil || slices.Contains(others[me+1], os.Getpid()) {
		t.Errorf("found as another user: %v %v", others, err)
	}
}
