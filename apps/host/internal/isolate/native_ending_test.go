package isolate

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc/fctest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// nativeDirs is a native host's directories for a test. As root, they are where the runtimes' uids can reach them, and no
// cgroup can be made, as in a container that isn't given its cgroups to write.
func nativeDirs(t *testing.T) Config {
	t.Helper()
	root, err := os.MkdirTemp("", "kantel-native-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	cfg := Config{
		Runtime: "native", Root: filepath.Join(root, "state"), RunDir: filepath.Join(root, "run"),
		Binary: os.Args[0], Assets: filepath.Join(root, "assets"),
	}
	if os.Geteuid() == 0 {
		cfg.CgroupRoot = "/proc/kantel-no-cgroup"
	}
	if err := errors.Join(os.Chmod(root, 0o755), os.MkdirAll(cfg.RunDir, 0o755), os.MkdirAll(cfg.Assets, 0o755)); err != nil {
		t.Fatal(err)
	}
	return cfg
}

func newManager(t *testing.T, cfg Config) *Manager {
	t.Helper()
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.DiscardHandler)
	}
	m, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Close)
	return m
}

// hostOfOneSandbox is a kantel-host's isolate tier as a process of its own (TestMain), with nativeDirs' directories in args:
// it makes one sandbox, says its runtime's process, and runs until it is killed.
func hostOfOneSandbox(args []string) int {
	m, err := New(Config{
		Runtime: "native", Root: args[0], RunDir: args[1], Binary: args[2], Assets: args[3], CgroupRoot: args[4],
		Log: slog.New(slog.NewTextHandler(os.Stderr, nil)),
	})
	if err != nil {
		panic(err)
	}
	sandbox := proto.CreateParams{SandboxID: fmt.Sprint("iso_", os.Getpid()), Owner: "acct_before"}
	if _, err := m.Create(context.Background(), sandbox); err != nil {
		panic(err)
	}
	fmt.Println(m.runtimes["acct_before"].proc.Pid)
	select {}
}

// killedHost runs a host's isolate tier on cfg until it has one runtime, kills it as a crash or an operator's kill -9 does,
// and answers the runtime it left running.
func killedHost(t *testing.T, cfg Config) (pid int) {
	t.Helper()
	host := exec.Command(os.Args[0], "host", cfg.Root, cfg.RunDir, cfg.Binary, cfg.Assets, cfg.CgroupRoot)
	host.Stderr = os.Stderr
	out, err := host.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := host.Start(); err != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(out).ReadString('\n')
	_ = host.Process.Kill()
	_ = host.Wait()
	if err != nil {
		t.Fatal("the host never had its runtime:", err)
	}
	if pid, err = strconv.Atoi(strings.TrimSpace(line)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Kill(pid, syscall.SIGKILL) })
	if fctest.Gone(pid) {
		t.Fatal("its runtime went with it, so nothing was left to end")
	}
	return pid
}

// The runtimes of a host that was killed are ended as the next one starts, with no cgroup to end them by, one whose
// directory an earlier start removed from under it too.
func TestAKilledHostsRuntimesAreEnded(t *testing.T) {
	cfg := nativeDirs(t)
	first := killedHost(t, cfg)
	dirs, _ := filepath.Glob(filepath.Join(cfg.RunDir, "rt-*"))
	if len(dirs) != 1 {
		t.Fatalf("its directories: %v", dirs)
	}
	if err := os.RemoveAll(dirs[0]); err != nil {
		t.Fatal(err)
	}
	m := newManager(t, cfg)
	if !fctest.Gone(first) {
		t.Errorf("the runtime with no directory, %d, runs on", first)
	}
	m.Close()
	second := killedHost(t, cfg)
	newManager(t, cfg)
	if !fctest.Gone(second) {
		t.Errorf("the runtime with its directory, %d, runs on", second)
	}
	if left, _ := filepath.Glob(filepath.Join(cfg.RunDir, "rt-*")); len(left) != 0 {
		t.Errorf("directories left: %v", left)
	}
}

// listener is a process that stands for a runtime: it works in dir, with the arguments of one that listens at socket, and as
// root runs as a runtime's uid.
func listener(t *testing.T, dir, socket string, uid uint32) *exec.Cmd {
	t.Helper()
	// A shell's script named as kantel-isolate's subcommand is, so that its arguments are a runtime's.
	if err := errors.Join(os.MkdirAll(dir, 0o755), os.WriteFile(filepath.Join(dir, "serve"), []byte("read x\n"), 0o644)); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("sh", nativeArgs("", "unix:"+socket, "unix:"+dir+"/store.sock", "unix:"+dir+"/egress.sock", "/assets")[1:]...)
	cmd.Dir = dir
	if os.Geteuid() == 0 {
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uid, Gid: uid, Groups: []uint32{}}}
	}
	return cmd
}

// Only a runtime of an earlier run is ended: nothing else that works where one does, or has a runtime's name, arguments or
// uid, is.
func TestAStartEndsNoOtherProcess(t *testing.T) {
	cfg := nativeDirs(t)
	dir := func(name string) string { return filepath.Join(cfg.RunDir, name) }
	uid := uint32(DefaultUIDBase)
	shell := exec.Command("sh", "-c", "read x")
	shell.Dir = dir("rt-shell")
	if err := os.MkdirAll(shell.Dir, 0o755); err != nil {
		t.Fatal(err)
	}
	elsewhere := filepath.Join(t.TempDir(), "rt-1")
	others := map[string]*exec.Cmd{
		"an operator's shell in a runtime's directory":   shell,
		"a kantel-isolate that listens somewhere else":   listener(t, dir("rt-other"), elsewhere+"/"+runtimeSocket, uid),
		"a program with a runtime's socket in its words": exec.Command("sh", "-c", "read x", "serve", "--listen", "unix:"+dir("rt-words")+"/"+runtimeSocket),
	}
	if os.Geteuid() == 0 {
		own := listener(t, dir("rt-own"), dir("rt-own")+"/"+runtimeSocket, uid)
		own.SysProcAttr = nil
		others["an operator's own kantel-isolate, as root"] = own
	}
	pids := map[string]int{}
	for what, cmd := range others {
		pids[what], _ = fctest.Start(t, cmd, false)
	}
	left, _ := fctest.Start(t, listener(t, dir("rt-left"), dir("rt-left")+"/"+runtimeSocket, uid), false)
	newManager(t, cfg)
	for what, pid := range pids {
		if fctest.Gone(pid) {
			t.Errorf("%s was ended", what)
		}
	}
	if !fctest.Gone(left) {
		t.Error("the runtime an earlier run left runs on")
	}
}

// A kantel-host in a container on the machine has its runtimes in directories called what this one's are, and gives them the
// same uids: they are seen here, and left alone.
func TestAnotherHostsRuntimeInAContainerIsLeftAlone(t *testing.T) {
	cfg := nativeDirs(t)
	dir := filepath.Join(cfg.RunDir, "rt-theirs")
	inside := listener(t, dir, dir+"/"+runtimeSocket, DefaultUIDBase)
	words := inside.Args
	flags := "-Urpf"
	if os.Geteuid() == 0 {
		// Its uid is the runtime's there too.
		words = append([]string{"setpriv", "--reuid", fmt.Sprint(DefaultUIDBase), "--clear-groups"}, words...)
		flags = "-pf"
	}
	if err := exec.Command("unshare", flags, "true").Run(); err != nil {
		t.Skip("no PID namespace of our own:", err)
	}
	// Beside the namespace's first process, as one a host in a container starts is. Its input is the container's.
	container := exec.Command("unshare", append([]string{flags, "--kill-child", "sh", "-c", `exec 3<&0; "$@" <&3 & wait`, "sh"}, words...)...)
	container.Dir = dir
	first, _ := fctest.Start(t, container, false)
	pid := 0
	for deadline := time.Now().Add(10 * time.Second); pid == 0; time.Sleep(10 * time.Millisecond) {
		if fctest.Gone(first) || time.Now().After(deadline) {
			t.Fatal("the container never had its runtime")
		}
		found, _ := filepath.Glob("/proc/[0-9]*/cmdline")
		for _, name := range found {
			raw, _ := os.ReadFile(name)
			if strings.HasPrefix(string(raw), "sh\x00serve\x00--listen\x00unix:"+dir+"/") {
				pid, _ = strconv.Atoi(filepath.Base(filepath.Dir(name)))
			}
		}
	}
	newManager(t, cfg)
	if fctest.Gone(pid) {
		t.Error("it was ended")
	}
}

// A runtime left running that is killed and doesn't go is counted, and keeps its directory, until it has.
func TestALeftRuntimeThatDoesntGoIsCountedUntilItHas(t *testing.T) {
	was := fc.LeftoverExit
	fc.LeftoverExit = 200 * time.Millisecond
	t.Cleanup(func() { fc.LeftoverExit = was })
	cfg := nativeDirs(t)
	dir := filepath.Join(cfg.RunDir, "rt-stuck")
	pid, letGo := fctest.Start(t, listener(t, dir, dir+"/"+runtimeSocket, DefaultUIDBase), true)
	m := newManager(t, cfg)
	if used, _, _ := m.Usage(); used == 0 {
		t.Error("its memory isn't counted")
	}
	if _, err := os.Stat(dir); err != nil {
		t.Errorf("its directory was removed from under it: %v", err)
	}
	if os.Geteuid() == 0 {
		if uid, err := m.takeUID(&runtime{}); err != nil || uid == DefaultUIDBase {
			t.Errorf("its uid was given to another: %d %v", uid, err)
		}
	}
	letGo()
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		_, err := os.Stat(dir)
		if used, _, _ := m.Usage(); used == 0 && os.IsNotExist(err) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d is still counted, or its directory there, once it has gone", pid)
		}
	}
}

// What a runtime of this run has is given up once its process has gone, not because it was killed; and closing it doesn't
// wait for ever for one that doesn't go.
func TestARuntimeThatDoesntGoKeepsWhatItHas(t *testing.T) {
	was := fc.KilledExit
	fc.KilledExit = 200 * time.Millisecond
	t.Cleanup(func() { fc.KilledExit = was })
	dir := filepath.Join(t.TempDir(), "rt-1")
	pid, letGo := fctest.Start(t, listener(t, dir, dir+"/"+runtimeSocket, uint32(os.Geteuid())), true)
	proc, err := os.FindProcess(pid)
	if err != nil {
		t.Fatal(err)
	}
	givenUp := make(chan struct{})
	r := &runtime{dir: dir, proc: proc, done: make(chan struct{}), ending: fc.NewEnding(slog.New(slog.DiscardHandler))}
	r.cleanup = []func(){func() { close(givenUp) }}
	closed := make(chan struct{})
	go func() { r.close(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(10 * time.Second):
		t.Error("its close still waits")
	}
	select {
	case <-givenUp:
		t.Error("what it has was given up while it runs")
	default:
	}
	if _, err := os.Stat(dir); err != nil {
		t.Errorf("its directory was removed from under it: %v", err)
	}
	letGo()
	select {
	case <-givenUp:
	case <-time.After(20 * time.Second):
		t.Fatal("what it has wasn't given up once it had gone")
	}
}

// A uid is given to a runtime only when nothing on the machine runs as it, whatever this run of the host knows of, which the
// log says once; and again once nothing does.
func TestAUIDIsGivenOnlyWhenNothingRunsAsIt(t *testing.T) {
	var said strings.Builder
	base := uint32(os.Geteuid())
	take := func(m *Manager) uint32 {
		t.Helper()
		r := &runtime{}
		uid, err := m.takeUID(r)
		if err != nil {
			t.Fatal(err)
		}
		r.cleanup[0]()
		return uid
	}
	// This test's process runs as the first of them.
	m := &Manager{cfg: Config{UIDBase: base, UIDs: 1}, log: slog.New(slog.NewTextHandler(&said, nil))}
	for range 2 {
		if uid, err := m.takeUID(&runtime{}); err == nil {
			t.Errorf("given %d, which process %d runs as", uid, os.Getpid())
		}
	}
	if n := strings.Count(said.String(), fmt.Sprintf("uid=%d", base)); n != 1 {
		t.Errorf("said %d times: %s", n, said.String())
	}
	if base != 0 {
		return
	}
	m = &Manager{cfg: Config{UIDBase: DefaultUIDBase, UIDs: 65536}, log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	cmd := exec.Command("sh", "-c", "read x")
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: DefaultUIDBase, Gid: DefaultUIDBase, Groups: []uint32{}}}
	pid, _ := fctest.Start(t, cmd, false)
	if uid := take(m); uid != DefaultUIDBase+1 {
		t.Errorf("given %d, not the first that is free", uid)
	}
	_ = syscall.Kill(pid, syscall.SIGKILL)
	given := slices.ContainsFunc(make([]struct{}, 500), func(struct{}) bool {
		time.Sleep(10 * time.Millisecond)
		return take(m) == DefaultUIDBase
	})
	if !given {
		t.Error("never given again once nothing ran as it")
	}
}
