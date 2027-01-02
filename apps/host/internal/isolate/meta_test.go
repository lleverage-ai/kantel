package isolate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// A boot that got its sandbox running but couldn't write meta.json failed; its retry finds it running, and saves
// what it holds before it answers, so a restart doesn't bring back the egress from before. A retry with nothing
// unsaved changes nothing.
func TestARetriedBootSavesWhatTheFailedOneCouldNot(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "sbx_1")
	egress := &proto.Egress{Mode: "proxy", Revision: 30}
	s := &sandbox{meta: meta{ID: "sbx_1", State: proto.StateRunning, Egress: egress}, dir: dir, unsaved: true}
	m := &Manager{sandboxes: map[string]*sandbox{"sbx_1": s}}
	// The disk is still unwritable (its directory isn't there): the retry fails too.
	if _, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "sbx_1"}, false); err == nil {
		t.Fatal("a retry acknowledged an egress it couldn't save")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "sbx_1"}, false); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil {
		t.Fatalf("the retry didn't save it: %v", err)
	}
	var saved meta
	if err := json.Unmarshal(raw, &saved); err != nil || saved.Egress == nil || saved.Egress.Revision != 30 {
		t.Fatalf("saved %s (%v)", raw, err)
	}
	// Saved, a retry writes nothing.
	if err := os.Remove(filepath.Join(dir, "meta.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "sbx_1"}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "meta.json")); !os.IsNotExist(err) {
		t.Fatalf("a no-op retry wrote meta.json: %v", err)
	}
}

// sandbox.env replaces an isolate's whole env in meta.json, which its next command and a fork with none read; an
// empty one leaves none.
func TestSetEnvReplacesTheRecordedEnv(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "iso_1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	s := &sandbox{meta: meta{ID: "iso_1", State: proto.StateRunning, Env: map[string]string{"OLD": "1"}}, dir: dir}
	m := &Manager{sandboxes: map[string]*sandbox{"iso_1": s}}
	read := func() meta {
		raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
		if err != nil {
			t.Fatal(err)
		}
		var got meta
		if err := json.Unmarshal(raw, &got); err != nil {
			t.Fatal(err)
		}
		return got
	}
	given := map[string]string{"NEW": "2"}
	if err := m.SetEnv("iso_1", given); err != nil {
		t.Fatal(err)
	}
	given["NEW"] = "changed by the caller"
	if got := read().Env; len(got) != 1 || got["NEW"] != "2" || s.meta.Env["NEW"] != "2" {
		t.Fatalf("meta.json env %v, in memory %v", got, s.meta.Env)
	}
	if err := m.SetEnv("iso_1", nil); err != nil {
		t.Fatal(err)
	}
	if got := read().Env; got != nil || s.meta.Env != nil {
		t.Fatalf("an empty env kept %v", got)
	}
	if err := m.SetEnv("iso_nope", nil); err == nil {
		t.Fatal("an unknown sandbox's env was set")
	}
}

// The fences taken of an isolate's set-up files are in meta.json, for an agent that restarts.
func TestSetUpFencesAreKeptInMeta(t *testing.T) {
	dir := t.TempDir()
	m := &Manager{sandboxes: map[string]*sandbox{"iso_1": {meta: meta{ID: "iso_1"}, dir: dir}}}
	for path, taken := range map[string]proto.SetUpFence{"/a": {Fence: 2, At: 10}, "/b": {Fence: 3, At: 20}} {
		if err := m.TakeSetUpFence("iso_1", path, taken, 0); err != nil {
			t.Fatal(err)
		}
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "meta.json"))
	var saved meta
	if err := json.Unmarshal(raw, &saved); err != nil || len(saved.SetUpFences) != 2 || saved.SetUpFences["/a"].Fence != 2 {
		t.Fatalf("saved %s (%v)", raw, err)
	}
	if got := m.SetUpFence("iso_1", "/b"); got.Fence != 3 {
		t.Fatalf("/b's fence is %+v", got)
	}
}

// A stop that fails once its isolate is stopped says so, and so does a stop of one stopped already.
func TestAFailedStopSaysItsIsolateIsStopped(t *testing.T) {
	// Its record can't be written: its directory isn't there.
	s := &sandbox{meta: meta{ID: "sbx_1", State: proto.StateRunning}, dir: filepath.Join(t.TempDir(), "sbx_1")}
	m := &Manager{sandboxes: map[string]*sandbox{"sbx_1": s}}
	for range 2 {
		var stopped *proto.StoppedError
		if _, err := m.Stop(context.Background(), proto.StopParams{SandboxID: "sbx_1"}); !errors.As(err, &stopped) || stopped.Memory {
			t.Fatalf("answered %v", err)
		}
	}
}

// A start or resume has an isolate keep the env it carries, which its commands read, in place of the one it had: none
// where it is empty. One that says nothing of it (an older control plane) leaves the isolate its own. So does a recovery,
// which finds it running.
func TestAResumeKeepsTheEnvItCarries(t *testing.T) {
	for _, running := range []bool{false, true} {
		t.Run(fmt.Sprintf("running %v", running), func(t *testing.T) { resumeKeepsEnv(t, running) })
	}
}

func resumeKeepsEnv(t *testing.T, running bool) {
	m, _, _ := commandsManager(t)
	s := m.sandboxes["iso_1"]
	s.meta.Env = map[string]string{"REMOVED": "1"}
	if err := s.saveMeta(); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ sent, want map[string]string }{
		{nil, map[string]string{"REMOVED": "1"}},
		{map[string]string{"NEW": "2"}, map[string]string{"NEW": "2"}},
		{map[string]string{}, nil},
	} {
		if !running {
			if _, err := m.Stop(t.Context(), proto.StopParams{SandboxID: "iso_1"}); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := m.Resume(t.Context(), proto.ResumeParams{SandboxID: "iso_1", Env: c.sent, Reset: running}, false); err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(filepath.Join(s.dir, "meta.json"))
		if err != nil {
			t.Fatal(err)
		}
		var kept meta
		if err := json.Unmarshal(raw, &kept); err != nil {
			t.Fatal(err)
		}
		if !maps.Equal(s.meta.Env, c.want) || !maps.Equal(kept.Env, c.want) {
			t.Errorf("sent %v, it has %v and keeps %v", c.sent, s.meta.Env, kept.Env)
		}
	}
}

// An isolate whose record couldn't be read as the host started is still there: none is made over its files.
func TestNoIsolateIsMadeOverOneThatCantBeRead(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "sandboxes", "iso_torn")
	for name, what := range map[string]string{"meta.json": `{"id":"iso_`, "manifest.json": `{"a":{"kind":"file","sha":"b"}}`} {
		if err := errors.Join(os.MkdirAll(dir, 0o700), os.WriteFile(filepath.Join(dir, name), []byte(what), 0o600)); err != nil {
			t.Fatal(err)
		}
	}
	m := nativeManager(t, Config{Root: root, Binary: os.Args[0], Assets: t.TempDir()})
	if m.Unread("iso_torn") == nil || m.Unread("iso_none") != nil {
		t.Errorf("unread: %v, and with nothing there %v", m.Unread("iso_torn"), m.Unread("iso_none"))
	}
	if _, err := m.Create(t.Context(), proto.CreateParams{SandboxID: "iso_torn", Owner: "acct"}); codeOf(err) != proto.ErrConflict {
		t.Errorf("a create of its ID: %v", err)
	}
	if man, err := readManifest(filepath.Join(dir, "manifest.json")); err != nil || man["a"].SHA != "b" {
		t.Errorf("its files: %v %v", man, err)
	}
}
