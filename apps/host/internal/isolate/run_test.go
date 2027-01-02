package isolate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// commandsManager is upgradeManager with a runtime whose commands each say they have begun and then run until the test
// lets them go, leaving one file, late.txt.
func commandsManager(t *testing.T) (m *Manager, begun <-chan string, finish chan<- struct{}) {
	t.Helper()
	m, _ = upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	began, let := make(chan string, 8), make(chan struct{})
	r := runtimeAt(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Command string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		if r.URL.Path == "/exec" {
			began <- body.Command
			select {
			case <-let:
			case <-r.Context().Done():
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"manifest": Manifest{"late.txt": {Kind: "dir"}}})
	}))
	t.Cleanup(func() { close(let) }) // Before the runtime's own, which waits for its commands.
	m.runtimes = map[string]*runtime{"acct": r}
	return m, began, let
}

type execEnd struct {
	res proto.ExecResult
	err error
}

func startCommand(m *Manager, command string) <-chan execEnd {
	ended := make(chan execEnd, 1)
	go func() {
		res, err := m.Exec(context.Background(), proto.ExecParams{SandboxID: "iso_1", Command: command, TimeoutMs: 60_000}, nil)
		ended <- execEnd{res, err}
	}()
	return ended
}

func soon[T any](t *testing.T, what string, c <-chan T) T {
	t.Helper()
	select {
	case v := <-c:
		return v
	case <-time.After(5 * time.Second):
		t.Fatalf("%s: nothing after 5 s", what)
		panic("unreachable")
	}
}

func filesOf(t *testing.T, m *Manager, dir string) string {
	t.Helper()
	man, err := readManifest(filepath.Join(m.cfg.Root, dir, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, name := range []string{"a.txt", "b.txt", "late.txt"} {
		if _, ok := man[name]; ok {
			names = append(names, name)
		}
	}
	return strings.Join(names, " ")
}

// A stop ends the command under way and those waiting their turn, at once: none is run, or leaves its files, in the
// stopped sandbox or once it has been started again, so it holds what its snapshot does.
func TestAStopEndsTheCommandsOfItsRun(t *testing.T) {
	m, begun, _ := commandsManager(t)
	first := startCommand(m, "first")
	soon(t, "the first command", begun)
	second := startCommand(m, "second")
	written := make(chan error, 1)
	go func() {
		written <- m.WriteFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/b.txt"}, []byte("b"))
	}()
	time.Sleep(50 * time.Millisecond) // Both wait for the first now.
	if _, err := m.Stop(context.Background(), proto.StopParams{SandboxID: "iso_1", SnapshotID: "snap_stop"}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "iso_1"}, false); err != nil {
		t.Fatal(err)
	}
	if end := soon(t, "the first command", first); end.err == nil || !strings.Contains(end.err.Error(), "stopped") {
		t.Errorf("the first command ended %+v", end)
	}
	// Refused, as a command that was never begun is.
	var refused *proto.Error
	if end := soon(t, "the second", second); !errors.As(end.err, &refused) || refused.Code != proto.ErrConflict {
		t.Errorf("the second command ended %+v", end)
	}
	if err := soon(t, "the write", written); err == nil {
		t.Error("a write from before the stop landed after it")
	}
	if got, snap := filesOf(t, m, "sandboxes/iso_1"), filesOf(t, m, "snapshots/snap_stop"); got != "a.txt" || snap != "a.txt" {
		t.Errorf("it holds %q, and its snapshot %q", got, snap)
	}
}

// A file's bytes are put with the sandbox free for whoever looks at it or stops it: one that stops and starts meanwhile
// doesn't get the file.
func TestAWritePutsItsBytesWithoutHoldingTheSandbox(t *testing.T) {
	m, _, _ := commandsManager(t)
	s := m.sandboxes["iso_1"]
	// Held, so that the write gets no further than its first put.
	m.uses.mu.Lock()
	written := make(chan error, 1)
	go func() {
		written <- m.WriteFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "b.txt"}, []byte("b"))
	}()
	eventually(t, "the write is under way", func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.run != nil
	})
	// No snapshot, as its save would wait for the put too.
	_, stopErr := m.Stop(context.Background(), proto.StopParams{SandboxID: "iso_1"})
	_, startErr := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "iso_1"}, false)
	m.uses.mu.Unlock()
	if err := errors.Join(stopErr, startErr); err != nil {
		t.Fatal(err)
	}
	var refused *proto.Error
	if err := soon(t, "the write", written); !errors.As(err, &refused) || refused.Code != proto.ErrConflict {
		t.Errorf("the write ended %v", err)
	}
	if got := filesOf(t, m, "sandboxes/iso_1"); got != "a.txt" {
		t.Errorf("the sandbox holds %q", got)
	}
}

// A write has its turn before its bytes are put, so a change asked for after it is made after it; a read doesn't wait.
func TestALaterChangeWaitsForAWriteThatPutsItsBytes(t *testing.T) {
	m, _, _ := commandsManager(t)
	s := m.sandboxes["iso_1"]
	// Held, so that the write gets no further than its first put.
	m.uses.mu.Lock()
	written, deleted := make(chan error, 1), make(chan error, 1)
	go func() {
		written <- m.WriteFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "b.txt"}, []byte("b"))
	}()
	eventually(t, "the write has its turn", func() bool {
		if s.exec.TryLock() {
			s.exec.Unlock()
			return false
		}
		return true
	})
	go func() {
		deleted <- m.DeleteFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "b.txt"})
	}()
	_, readErr := m.ReadFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "a.txt"})
	m.uses.mu.Unlock()
	if err := errors.Join(readErr, soon(t, "the write", written), soon(t, "the delete", deleted)); err != nil {
		t.Fatal(err)
	}
	if got := filesOf(t, m, "sandboxes/iso_1"); got != "a.txt" {
		t.Errorf("the sandbox holds %q", got)
	}
}

// An answer that comes as its sandbox stops, before the command has kept its files, is dropped with them.
func TestAnAnswerAfterItsRunEndedIsDropped(t *testing.T) {
	m, begun, finish := commandsManager(t)
	s := m.sandboxes["iso_1"]
	ended := startCommand(m, "first")
	soon(t, "the command", begun)
	// Held, as the stop holds it, until the runtime's answer is in and the command waits to keep its files.
	s.mu.Lock()
	finish <- struct{}{}
	time.Sleep(100 * time.Millisecond)
	s.endCommands("stopped")
	s.mu.Unlock()
	if end := soon(t, "the command", ended); end.err == nil {
		t.Errorf("it ended %+v", end)
	}
	if got := filesOf(t, m, "sandboxes/iso_1"); got != "a.txt" {
		t.Errorf("the stopped sandbox holds %q", got)
	}
}

// A sandbox made again under a deleted one's ID never gets the files of the deleted one's command.
func TestADeletedSandboxsCommandLeavesTheNextOneAlone(t *testing.T) {
	m, begun, finish := commandsManager(t)
	ended := startCommand(m, "first")
	soon(t, "the command", begun)
	if err := m.Delete(context.Background(), "iso_1"); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Create(context.Background(), proto.CreateParams{SandboxID: "iso_1", Owner: "acct"}); err != nil {
		t.Fatal(err)
	}
	select {
	case finish <- struct{}{}:
	case <-time.After(200 * time.Millisecond): // Its call has been let go already.
	}
	if end := soon(t, "the command", ended); end.err == nil {
		t.Errorf("it ended %+v", end)
	}
	if got := filesOf(t, m, "sandboxes/iso_1"); got != "" {
		t.Errorf("the new sandbox holds %q", got)
	}
}

// A fork, or a saved snapshot, of an isolate whose command runs holds its files as the last command left them, whole,
// and the command runs on to keep its own.
func TestAForkLeavesTheSourcesCommandRunning(t *testing.T) {
	m, begun, finish := commandsManager(t)
	ended := startCommand(m, "first")
	soon(t, "the command", begun)
	if _, err := m.Fork(context.Background(), proto.ForkParams{SandboxID: "iso_1", NewID: "iso_2"}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.SaveSnapshot(context.Background(), proto.SnapshotParams{SandboxID: "iso_1", SnapshotID: "snap_saved"}); err != nil {
		t.Fatal(err)
	}
	finish <- struct{}{}
	if end := soon(t, "the command", ended); end.err != nil {
		t.Fatal(end.err)
	}
	for dir, want := range map[string]string{"sandboxes/iso_1": "late.txt", "sandboxes/iso_2": "a.txt", "snapshots/snap_saved": "a.txt"} {
		if got := filesOf(t, m, dir); got != want {
			t.Errorf("%s holds %q, want %q", dir, got, want)
		}
	}
}

// A fork has the egress it is given, none included: what one inherits is resolved before it comes to the tier.
func TestAForkTakesNoEgressOfItsSource(t *testing.T) {
	m, _, _ := commandsManager(t)
	if err := m.SetEgress("iso_1", &proto.Egress{Mode: "proxy", Upstream: "http://upstream.example:3128"}); err != nil {
		t.Fatal(err)
	}
	for id, given := range map[string]*proto.Egress{"iso_2": nil, "iso_3": {Mode: "none"}} {
		if _, err := m.Fork(context.Background(), proto.ForkParams{SandboxID: "iso_1", NewID: id, Egress: given}); err != nil {
			t.Fatal(err)
		}
		if e, err := m.EgressOf(id); err != nil || (e == nil) != (given == nil) || e != nil && e.Mode != given.Mode {
			t.Errorf("%s has %+v (%v), want %+v", id, e, err, given)
		}
	}
}

// A command that leaves the manifest unchanged does not rewrite manifest.json, and a changed one updates both disk and
// the in-memory manifest seen by later file calls.
func TestExecSkipsUnchangedManifestWrite(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	s := m.sandboxes["iso_1"]
	manPath := filepath.Join(s.dir, "manifest.json")
	initial, err := readManifest(manPath)
	if err != nil {
		t.Fatal(err)
	}
	returned := initial
	m.runtimes = map[string]*runtime{"acct": runtimeAt(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"exitCode": 0, "stdout": "ok\n", "manifest": returned})
	}))}

	before, err := os.Stat(manPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.Exec(context.Background(), proto.ExecParams{SandboxID: "iso_1", Command: "true"}, nil); err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(manPath)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(before, after) {
		t.Fatal("unchanged Exec replaced manifest.json on disk")
	}

	// A command that changes the manifest writes it durably and updates what file calls see.
	sha, err := m.putBlob("acct", []byte("next"))
	if err != nil {
		t.Fatal(err)
	}
	returned = Manifest{"a.txt": initial["a.txt"], "b.txt": {Kind: "file", SHA: sha, Size: 4, Mode: 0o644}}
	if _, err := m.Exec(context.Background(), proto.ExecParams{SandboxID: "iso_1", Command: "touch b.txt"}, nil); err != nil {
		t.Fatal(err)
	}
	changed, err := os.Stat(manPath)
	if err != nil {
		t.Fatal(err)
	}
	if os.SameFile(before, changed) {
		t.Fatal("changed Exec did not write a new manifest.json")
	}
	read, err := m.ReadFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/b.txt"})
	if err != nil || string(read.Data) != "next" {
		t.Fatalf("ReadFile after Exec change: %q %v", read.Data, err)
	}
	if got := filesOf(t, m, "sandboxes/iso_1"); got != "a.txt b.txt" {
		t.Fatalf("on-disk manifest holds %q, want %q", got, "a.txt b.txt")
	}
}

// Exec opts into omitting unchanged manifests, handles an omitted manifest on unchanged commands, writes `{}` when all
// files are removed, and refuses a reply that reports changes without returning a manifest.
func TestExecOmitUnchangedManifestCompat(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	s := m.sandboxes["iso_1"]
	manPath := filepath.Join(s.dir, "manifest.json")

	var sawOptIn bool
	var reply map[string]any
	m.runtimes = map[string]*runtime{"acct": runtimeAt(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		if v, ok := req["omitUnchangedManifest"].(bool); ok && v {
			sawOptIn = true
		}
		_ = json.NewEncoder(w).Encode(reply)
	}))}

	before, err := os.Stat(manPath)
	if err != nil {
		t.Fatal(err)
	}

	// 1. New runtime omits `manifest` when unchanged: skips disk write and keeps s.man intact.
	reply = map[string]any{"exitCode": 0, "stdout": "ok\n", "changed": []string{}}
	if _, err := m.Exec(context.Background(), proto.ExecParams{SandboxID: "iso_1", Command: "true"}, nil); err != nil {
		t.Fatal(err)
	}
	if !sawOptIn {
		t.Fatal("Exec did not send omitUnchangedManifest: true")
	}
	after, err := os.Stat(manPath)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(before, after) {
		t.Fatal("omitted unchanged manifest replaced manifest.json on disk")
	}
	if got := filesOf(t, m, "sandboxes/iso_1"); got != "a.txt" {
		t.Fatalf("manifest holds %q, want %q", got, "a.txt")
	}

	// 2. Runtime reporting changes without returning a manifest is an error, never taken as unchanged.
	reply = map[string]any{"exitCode": 0, "stdout": "", "changed": []string{"b.txt"}}
	if _, err := m.Exec(context.Background(), proto.ExecParams{SandboxID: "iso_1", Command: "echo x > b.txt"}, nil); err == nil {
		t.Fatal("expected error when runtime reported changed paths without a manifest")
	}

	// 3. Removing every file returns `"manifest": {}` (non-nil empty map) and clears manifest.json.
	reply = map[string]any{"exitCode": 0, "stdout": "", "manifest": Manifest{}, "changed": []string{"a.txt"}}
	if _, err := m.Exec(context.Background(), proto.ExecParams{SandboxID: "iso_1", Command: "rm a.txt"}, nil); err != nil {
		t.Fatal(err)
	}
	if got := filesOf(t, m, "sandboxes/iso_1"); got != "" {
		t.Fatalf("after removing all files, manifest holds %q, want empty", got)
	}
	if _, err := m.ReadFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/a.txt"}); err == nil {
		t.Fatal("ReadFile still saw deleted a.txt in cached manifest")
	}
}

// A failed durable manifest replacement drops the cached manifest so later reads reload what is actually on disk.
func TestManifestCacheInvalidatedOnWriteError(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	s := m.sandboxes["iso_1"]
	manPath := filepath.Join(s.dir, "manifest.json")

	// Warm s.man through a normal read.
	if _, err := m.ReadFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/a.txt"}); err != nil {
		t.Fatal(err)
	}
	if s.man == nil {
		t.Fatal("expected s.man to be populated after ReadFile")
	}

	// Replacing manifest.json with a directory makes os.Rename fail with EISDIR even when running as root.
	replaceWithDir := func() {
		t.Helper()
		if err := os.Remove(manPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(manPath, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	restoreManifest := func(content string, name string) {
		t.Helper()
		if err := os.Remove(manPath); err != nil {
			t.Fatal(err)
		}
		sha, err := m.putBlob("acct", []byte(content))
		if err != nil {
			t.Fatal(err)
		}
		if err := writeJSONFile(manPath, Manifest{name: {Kind: "file", SHA: sha, Size: int64(len(content)), Mode: 0o644}}); err != nil {
			t.Fatal(err)
		}
	}

	// 1. withManifest (WriteFile) clears s.man on writeJSONFile error.
	replaceWithDir()
	if err := m.WriteFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/b.txt"}, []byte("b")); err == nil {
		t.Fatal("expected WriteFile to fail when manifest.json is a directory")
	}
	if s.man != nil || s.manRaw != nil {
		t.Fatal("expected s.man and s.manRaw to be cleared after failed WriteFile manifest write")
	}
	restoreManifest("from-disk-1", "disk1.txt")
	got, err := m.ReadFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/disk1.txt"})
	if err != nil || string(got.Data) != "from-disk-1" {
		t.Fatalf("ReadFile after WriteFile failure: %q %v", got.Data, err)
	}

	// 2. Exec clears s.man and s.manRaw on writeJSONFile error.
	sha, err := m.putBlob("acct", []byte("exec-out"))
	if err != nil {
		t.Fatal(err)
	}
	m.runtimes = map[string]*runtime{"acct": runtimeAt(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"exitCode": 0,
			"manifest": Manifest{"exec.txt": {Kind: "file", SHA: sha, Size: 8, Mode: 0o644}},
		})
	}))}
	replaceWithDir()
	if _, err := m.Exec(context.Background(), proto.ExecParams{SandboxID: "iso_1", Command: "true"}, nil); err == nil {
		t.Fatal("expected Exec to fail when manifest.json is a directory")
	}
	if s.man != nil || s.manRaw != nil {
		t.Fatal("expected s.man and s.manRaw to be cleared after failed Exec manifest write")
	}
	restoreManifest("from-disk-2", "disk2.txt")
	got, err = m.ReadFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/disk2.txt"})
	if err != nil || string(got.Data) != "from-disk-2" {
		t.Fatalf("ReadFile after Exec failure: %q %v", got.Data, err)
	}
}

// The cached encoded manifest (s.manRaw) is kept byte-for-byte from each durable write (WriteFile, DeleteFile, and
// mutating Exec), reused without re-marshalling across subsequent Exec calls, and cleared when the sandbox stops.
func TestEncodedManifestCacheInvalidation(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	s := m.sandboxes["iso_1"]
	manPath := filepath.Join(s.dir, "manifest.json")
	var sent []Manifest
	var reply Manifest
	m.runtimes = map[string]*runtime{"acct": runtimeAt(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Manifest Manifest `json:"manifest"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode /exec body: %v", err)
		}
		sent = append(sent, body.Manifest)
		ans := map[string]any{"exitCode": 0, "changed": []string{}}
		if reply != nil {
			ans["manifest"] = reply
			ans["changed"] = []string{"c.txt"}
		}
		_ = json.NewEncoder(w).Encode(ans)
	}))}

	if _, err := m.Exec(context.Background(), proto.ExecParams{SandboxID: "iso_1", Command: "true"}, nil); err != nil {
		t.Fatal(err)
	}
	firstPtr := &s.manRaw[0]
	if _, err := m.Exec(context.Background(), proto.ExecParams{SandboxID: "iso_1", Command: "true"}, nil); err != nil {
		t.Fatal(err)
	}
	if len(s.manRaw) == 0 || &s.manRaw[0] != firstPtr {
		t.Fatal("expected s.manRaw to be reused across unchanged Exec calls")
	}

	// WriteFile keeps the exact compact JSON bytes just written to manifest.json, and the next Exec reuses them.
	if err := m.WriteFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/b.txt"}, []byte("b")); err != nil {
		t.Fatal(err)
	}
	if len(s.manRaw) == 0 || &s.manRaw[0] == firstPtr {
		t.Fatal("expected WriteFile to replace s.manRaw with the newly written bytes")
	}
	onDisk, err := os.ReadFile(manPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(s.manRaw) != string(onDisk) {
		t.Fatalf("s.manRaw differs from manifest.json on disk:\nraw:  %s\ndisk: %s", s.manRaw, onDisk)
	}
	afterWritePtr := &s.manRaw[0]

	shaC, err := m.putBlob("acct", []byte("c"))
	if err != nil {
		t.Fatal(err)
	}
	reply = Manifest{
		"a.txt": s.man["a.txt"],
		"b.txt": s.man["b.txt"],
		"c.txt": {Kind: "file", SHA: shaC, Size: 1, Mode: 0o644},
	}
	if _, err := m.Exec(context.Background(), proto.ExecParams{SandboxID: "iso_1", Command: "write c"}, nil); err != nil {
		t.Fatal(err)
	}
	if _, ok := sent[2]["b.txt"]; !ok {
		t.Fatalf("Exec after WriteFile sent stale manifest: %+v", sent[2])
	}
	// Mutating Exec keeps the exact bytes just written to manifest.json; the next Exec reuses them directly.
	if len(s.manRaw) == 0 || &s.manRaw[0] == afterWritePtr {
		t.Fatal("expected mutating Exec to replace s.manRaw with the newly written bytes")
	}
	onDisk, err = os.ReadFile(manPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(s.manRaw) != string(onDisk) {
		t.Fatalf("s.manRaw after Exec differs from manifest.json on disk:\nraw:  %s\ndisk: %s", s.manRaw, onDisk)
	}
	afterExecPtr := &s.manRaw[0]
	reply = nil
	if _, err := m.Exec(context.Background(), proto.ExecParams{SandboxID: "iso_1", Command: "true"}, nil); err != nil {
		t.Fatal(err)
	}
	if _, ok := sent[3]["c.txt"]; !ok {
		t.Fatalf("Exec after changed Exec sent stale manifest: %+v", sent[3])
	}
	if len(s.manRaw) == 0 || &s.manRaw[0] != afterExecPtr {
		t.Fatal("expected follow-up Exec to reuse s.manRaw retained by mutating Exec")
	}

	// Stop drops both s.man and s.manRaw; writing while stopped keeps neither in memory.
	if _, err := m.Stop(context.Background(), proto.StopParams{SandboxID: "iso_1"}); err != nil {
		t.Fatal(err)
	}
	if s.man != nil || s.manRaw != nil {
		t.Fatal("expected Stop to clear both s.man and s.manRaw")
	}
	if err := m.WriteFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/stopped.txt"}, []byte("s")); err != nil {
		t.Fatal(err)
	}
	if s.man != nil || s.manRaw != nil {
		t.Fatal("expected WriteFile on a stopped sandbox to retain neither s.man nor s.manRaw")
	}
}

// Cold manifest reads retain the disk bytes as s.manRaw when they are byte-for-byte identical to json.Marshal(man),
// avoiding a re-marshal on the first Exec after a restart or resume, and fall back to json.Marshal for older hosts'
// indented files or any non-canonical JSON.
func TestColdManifestRetainsCanonicalBytesOnly(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{
		"a.txt":        "a",
		"my dir/b.txt": "hello",
		"café.txt":     "coffee",
	}, nil, map[string]string{"link": "a.txt"})
	s := m.sandboxes["iso_1"]
	manPath := filepath.Join(s.dir, "manifest.json")

	// Write canonical compact JSON as writeManifestFile does, then drop the in-memory cache (simulating restart/resume).
	man, err := s.manifest()
	if err != nil {
		t.Fatal(err)
	}
	canonical, err := writeManifestFile(manPath, man)
	if err != nil {
		t.Fatal(err)
	}
	s.dropManifest()

	// Loading via ReadFile populates both s.man and s.manRaw from the disk bytes; the next Exec reuses the same slice.
	if _, err := m.ReadFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/a.txt"}); err != nil {
		t.Fatal(err)
	}
	if len(s.manRaw) == 0 || string(s.manRaw) != string(canonical) {
		t.Fatalf("cold ReadFile did not retain canonical bytes:\ngot:  %s\nwant: %s", s.manRaw, canonical)
	}
	cachedPtr := &s.manRaw[0]
	var sentRaw json.RawMessage
	m.runtimes = map[string]*runtime{"acct": runtimeAt(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Manifest json.RawMessage `json:"manifest"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode /exec body: %v", err)
		}
		sentRaw = body.Manifest
		_ = json.NewEncoder(w).Encode(map[string]any{"exitCode": 0, "changed": []string{}})
	}))}
	if _, err := m.Exec(context.Background(), proto.ExecParams{SandboxID: "iso_1", Command: "true"}, nil); err != nil {
		t.Fatal(err)
	}
	if &s.manRaw[0] != cachedPtr {
		t.Fatal("expected Exec after cold ReadFile to reuse retained s.manRaw without re-marshalling")
	}
	if string(sentRaw) != string(canonical) {
		t.Fatalf("Exec sent %s, want %s", sentRaw, canonical)
	}

	// Empty canonical manifest `{}` is retained too.
	emptyPath := filepath.Join(t.TempDir(), "empty.json")
	if err := os.WriteFile(emptyPath, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if gotMan, gotRaw, err := readManifestWithRaw(emptyPath); err != nil || len(gotMan) != 0 || string(gotRaw) != "{}" {
		t.Fatalf("empty manifest: man=%v raw=%q err=%v", gotMan, gotRaw, err)
	}

	// Non-canonical files (older hosts' indented JSON, null, whitespace, zero omitempty fields, unknown or reordered
	// fields, unsorted/duplicate keys, null entries, escaped strings) must NOT retain raw bytes, and must marshal
	// canonically instead.
	sha := man["a.txt"].SHA
	indented, err := json.MarshalIndent(man, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	nonCanonical := map[string]string{
		"indented":        string(indented),
		"null":            "null",
		"trailing_nl":     "{}\n",
		"spaces":          `{"a": {"kind":"dir"}}`,
		"zero_mode":       fmt.Sprintf(`{"a.txt":{"kind":"file","sha":"%s","size":1,"mode":0}}`, sha),
		"zero_size":       fmt.Sprintf(`{"a.txt":{"kind":"file","sha":"%s","size":0}}`, sha),
		"empty_sha":       `{"a.txt":{"kind":"file","sha":""}}`,
		"empty_target":    `{"l":{"kind":"symlink","target":""}}`,
		"extra_field":     `{"a":{"kind":"dir","extra":1}}`,
		"reordered_field": fmt.Sprintf(`{"a.txt":{"sha":"%s","kind":"file"}}`, sha),
		"unsorted_keys":   `{"b":{"kind":"dir"},"a":{"kind":"dir"}}`,
		"duplicate_keys":  `{"a":{"kind":"dir"},"a":{"kind":"file"}}`,
		"null_entry":      `{"a":null}`,
		"html_escape":     `{"a\u003cb":{"kind":"dir"}}`,
	}
	for name, body := range nonCanonical {
		t.Run(name, func(t *testing.T) {
			p := filepath.Join(t.TempDir(), "manifest.json")
			if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
			gotMan, gotRaw, err := readManifestWithRaw(p)
			if err != nil {
				t.Fatalf("readManifestWithRaw(%s): %v", name, err)
			}
			if gotRaw != nil {
				t.Fatalf("%s: expected nil raw so manifestRaw re-marshals, got %q", name, gotRaw)
			}
			// Loading through manifestRaw still produces byte-for-byte json.Marshal(gotMan).
			want, err := json.Marshal(gotMan)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(manPath, []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
			s.dropManifest()
			_, raw, err := s.manifestRaw()
			if err != nil {
				t.Fatal(err)
			}
			if string(raw) != string(want) {
				t.Fatalf("%s: manifestRaw=%s, want %s", name, raw, want)
			}
		})
	}
}
