package isolate

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func nativeManager(t *testing.T, cfg Config) *Manager {
	t.Helper()
	cfg.Runtime = "native"
	if cfg.Root == "" {
		cfg.Root = t.TempDir()
	}
	cfg.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	m, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Close)
	return m
}

// A sandbox whose record can't be read, or is another's, is left on the disk as it was as the host starts, and none is
// taken to be it; a tier whose sandboxes can't be listed doesn't start as one that has none.
func TestAStartLeavesARecordItCantRead(t *testing.T) {
	root := t.TempDir()
	records := map[string]string{"iso_whole": `{"id":"iso_whole","owner":"acct","state":"running"}`, "iso_torn": `{"id":"iso_`, "iso_moved": `{"id":"iso_gone","owner":"acct"}`}
	for id, record := range records {
		dir := filepath.Join(root, "sandboxes", id)
		if err := errors.Join(os.MkdirAll(dir, 0o700), os.WriteFile(filepath.Join(dir, "manifest.json"), []byte("{}"), 0o600), os.WriteFile(filepath.Join(dir, "meta.json"), []byte(record), 0o600)); err != nil {
			t.Fatal(err)
		}
	}
	m := nativeManager(t, Config{Root: root, Binary: os.Args[0], Assets: t.TempDir()})
	if list := m.List(); len(list) != 1 || list[0].ID != "iso_whole" {
		t.Errorf("listed %+v", list)
	}
	for id, record := range records {
		if kept, err := os.ReadFile(filepath.Join(root, "sandboxes", id, "meta.json")); err != nil || string(kept) != record {
			t.Errorf("%s: %q %v", id, kept, err)
		}
	}
	if os.Getuid() == 0 {
		return
	}
	if err := os.Chmod(filepath.Join(root, "sandboxes"), 0o300); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(filepath.Join(root, "sandboxes"), 0o700) })
	if again, err := New(Config{Root: root, Runtime: "native", Binary: os.Args[0], Assets: t.TempDir(), Log: slog.New(slog.DiscardHandler)}); err == nil {
		t.Errorf("it started with %+v", again.List())
		again.Close()
	}
}

func TestNativeRuntimeOverUnixSockets(t *testing.T) {
	m := nativeManager(t, Config{Binary: os.Args[0], Assets: t.TempDir()})
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := m.Create(ctx, proto.CreateParams{SandboxID: "iso_unix", Owner: "acct"}); err != nil {
		t.Fatal(err)
	}
	res, err := m.Exec(ctx, proto.ExecParams{SandboxID: "iso_unix", Command: "cat x"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	// The runtime reached the host's store over its socket (a blob it doesn't have: 404).
	if res.Stdout != "ran cat x\n" || res.Stderr != "store 404 Not Found" {
		t.Fatalf("exec: %+v", res)
	}
	m.mu.Lock()
	dir := m.runtimes["acct"].dir
	m.mu.Unlock()
	if st, err := os.Stat(dir); err != nil || st.Mode().Perm() != 0o700 {
		t.Fatalf("runtime directory: %v %v", st.Mode(), err)
	}
	for _, name := range []string{"runtime.sock", "store.sock", "egress.sock"} {
		st, err := os.Stat(filepath.Join(dir, name))
		if err != nil || st.Mode()&os.ModeSocket == 0 {
			t.Fatalf("%s: %v", name, err)
		}
		if name != "runtime.sock" && st.Mode().Perm() != 0o600 {
			t.Fatalf("%s is %v", name, st.Mode().Perm())
		}
	}
	if st, err := os.Stat(m.cfg.RunDir); err != nil || st.Mode().Perm() != 0o711 {
		t.Fatalf("run directory: %v %v", st.Mode(), err)
	}
}

func TestVersionTakesUnix(t *testing.T) {
	for out, want := range map[string]bool{
		`{"version":"1","unixSockets":true}`:  true,
		`{"version":"1","unixSockets":false}`: false,
		`{"version":"1"}`:                     false,
		`kantel-isolate 1.0`:                  false,
	} {
		if got := versionTakesUnix([]byte(out)); got != want {
			t.Errorf("%s: %v", out, got)
		}
	}
}

// A kantel-isolate that takes no Unix sockets, or doesn't answer what it takes, isn't run, and the create says what to do.
// Once it is replaced, the next create runs it.
func TestAKantelIsolateWithoutUnixSocketsIsntRun(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "kantel-isolate")
	ran := filepath.Join(t.TempDir(), "ran")
	install := func(version string) {
		t.Helper()
		script := fmt.Sprintf("#!/bin/sh\n[ \"$1\" = version ] && { %s; exit; }\necho >> %s\nexec %s \"$@\"\n", version, ran, os.Args[0])
		if err := errors.Join(os.WriteFile(binary+".new", []byte(script), 0o755), os.Rename(binary+".new", binary)); err != nil {
			t.Fatal(err)
		}
	}
	install("false")
	m := nativeManager(t, Config{Binary: binary, Assets: t.TempDir()})
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	for version, says := range map[string]string{
		"false":                                  "asking " + binary + " its version",
		`echo '{"version":"0.0.9"}'`:             "run the install command again",
		`echo '{"version":"0.0.9","unixSockets'`: "run the install command again",
	} {
		install(version)
		if _, err := m.Create(ctx, proto.CreateParams{SandboxID: "iso_old", Owner: "acct"}); err == nil || !strings.Contains(err.Error(), says) {
			t.Errorf("%s: %v", version, err)
		}
	}
	if _, err := os.Stat(ran); err == nil {
		t.Error("it was run")
	}
	install(`echo '{"version":"1","unixSockets":true}'`)
	if _, err := m.Create(ctx, proto.CreateParams{SandboxID: "iso_old", Owner: "acct"}); err != nil {
		t.Errorf("once replaced: %v", err)
	}
}

// As root, each account's runtime is a uid of its own in a cgroup of its own, and can reach none of another
// account's sockets: neither its runtime's nor the host's store and egress bridges for it. (Run as root, as
// apps/host/test/isolate.sh does.)
func TestNativeRuntimesApart(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root")
	}
	runDir := fmt.Sprintf("/run/kantel-isolate-test-%d", os.Getpid())
	t.Cleanup(func() { _ = os.RemoveAll(runDir) })
	cgroups := fmt.Sprintf("/sys/fs/cgroup/kantel-isolate-test-%d", os.Getpid())
	t.Cleanup(func() { _ = os.Remove(cgroups) })
	m := nativeManager(t, Config{Binary: os.Args[0], Assets: t.TempDir(), RunDir: runDir, CgroupRoot: cgroups, MemoryMiB: 512})
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	runtimes := map[string]*runtime{}
	for _, account := range []string{"acct_a", "acct_b"} {
		if _, err := m.Create(ctx, proto.CreateParams{SandboxID: "iso_" + account, Owner: account}); err != nil {
			t.Fatal(err)
		}
		m.mu.Lock()
		runtimes[account] = m.runtimes[account]
		m.mu.Unlock()
	}
	a, b := runtimes["acct_a"], runtimes["acct_b"]
	probe := func(r *runtime, path string) (string, int) {
		var out struct {
			Result string `json:"result"`
			UID    int    `json:"uid"`
		}
		if err := r.call(ctx, "/probe", map[string]string{"path": path}, &out); err != nil {
			t.Fatal(err)
		}
		return out.Result, out.UID
	}
	result, uidA := probe(a, filepath.Join(a.dir, "store.sock"))
	if result != "connected" {
		t.Fatalf("a can't reach its own store: %s", result)
	}
	_, uidB := probe(b, filepath.Join(b.dir, "store.sock"))
	if uidA == 0 || uidB == 0 || uidA == uidB {
		t.Fatalf("runtimes' uids: a %d, b %d", uidA, uidB)
	}
	for _, name := range []string{"runtime.sock", "store.sock", "egress.sock"} {
		if result, _ := probe(a, filepath.Join(b.dir, name)); !strings.Contains(result, "permission denied") {
			t.Errorf("a reaching b's %s: %s", name, result)
		}
	}
	for _, r := range []*runtime{a, b} {
		dir := filepath.Join(cgroups, filepath.Base(r.dir))
		procs, err := os.ReadFile(filepath.Join(dir, "cgroup.procs"))
		if err != nil || !strings.Contains(string(procs), strconv.Itoa(r.proc.Pid)) {
			t.Fatalf("%s's cgroup holds %q (%v), not its runtime %d", r.dir, procs, err, r.proc.Pid)
		}
		for file, want := range map[string]string{"memory.max": strconv.Itoa(512 << 20), "pids.max": strconv.Itoa(NativePids)} {
			if got, _ := os.ReadFile(filepath.Join(dir, file)); strings.TrimSpace(string(got)) != want {
				t.Errorf("%s: %q, want %s", file, got, want)
			}
		}
	}
	// A closed runtime's cgroup is gone, and its uid free again.
	m.Close()
	if _, err := os.Stat(filepath.Join(cgroups, filepath.Base(a.dir))); !os.IsNotExist(err) {
		t.Fatalf("a's cgroup after close: %v", err)
	}
}

// The runtime drops an idle session (after 15 minutes, at its live-isolate cap, or on /reseed) and the next /exec
// makes it again: that /exec must carry the sandbox's memory, or the isolate comes back at the runtime's default.
func TestExecCarriesTheSandboxMemory(t *testing.T) {
	m := nativeManager(t, Config{Binary: os.Args[0], Assets: t.TempDir()})
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := m.Create(ctx, proto.CreateParams{SandboxID: "iso_mem", Owner: "acct", MemoryMiB: 512}); err != nil {
		t.Fatal(err)
	}
	memory := func() string {
		t.Helper()
		res, err := m.Exec(ctx, proto.ExecParams{SandboxID: "iso_mem", Command: "memory"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(res.Stdout)
	}
	evict := func() {
		t.Helper()
		m.mu.Lock()
		r := m.runtimes["acct"]
		m.mu.Unlock()
		if err := r.call(ctx, "/evict", map[string]any{}, nil); err != nil {
			t.Fatal(err)
		}
	}
	if got := memory(); got != "512" {
		t.Fatalf("loaded isolate has %s MiB, want 512", got)
	}
	evict()
	if got := memory(); got != "512" {
		t.Fatalf("isolate made again by /exec has %s MiB, want 512", got)
	}
	// A sandbox made before memory was recorded (0 in its metadata) runs at the default, as /load gives it.
	s, err := m.get("iso_mem")
	if err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	s.meta.MemoryMiB = 0
	s.mu.Unlock()
	evict()
	if got := memory(); got != strconv.Itoa(DefaultMemoryMiB) {
		t.Fatalf("older isolate made again by /exec has %s MiB, want %d", got, DefaultMemoryMiB)
	}
}
