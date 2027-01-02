package isolate

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Exec runs a command line in the sandbox's shell (just-bash) over its files, and keeps the files it leaves.
func (m *Manager) Exec(ctx context.Context, p proto.ExecParams, onOutput func(stdout, stderr string)) (proto.ExecResult, error) {
	if p.Detached {
		return proto.ExecResult{}, unsupported("a detached command")
	}
	s, err := m.get(p.SandboxID)
	if err != nil {
		return proto.ExecResult{}, err
	}
	run := s.currentRun()
	s.exec.Lock()
	defer s.exec.Unlock()
	defer m.uses.begin()()
	s.mu.Lock()
	state, owner, frozen, memoryMiB := s.meta.State, s.meta.Owner, s.meta.Frozen, s.meta.memoryLimit()
	env := map[string]string{}
	for k, v := range s.meta.Env {
		env[k] = v
	}
	s.mu.Unlock()
	if frozen != "" {
		return proto.ExecResult{}, beingUpgraded(p.SandboxID)
	}
	if state != proto.StateRunning {
		return proto.ExecResult{}, conflict("sandbox %s is %s, not running", p.SandboxID, state)
	}
	if ended := context.Cause(run); ended != nil {
		return proto.ExecResult{}, conflict("%v", ended)
	}
	if p.Stdin != "" {
		return proto.ExecResult{}, unsupported("stdin")
	}
	s.mu.Lock()
	manifest, manifestRaw, err := s.manifestRaw()
	s.mu.Unlock()
	if err != nil {
		return proto.ExecResult{}, err
	}
	r, _, err := m.runtimeFor(ctx, owner)
	if err != nil {
		return proto.ExecResult{}, err
	}
	for k, v := range p.Env {
		env[k] = v
	}
	timeout := time.Duration(p.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	defer context.AfterFunc(run, cancel)()
	started := time.Now()
	var res execAnswer
	cwd := p.Cwd
	if strings.HasPrefix(cwd, "/workspace") {
		cwd = strings.TrimPrefix(strings.TrimPrefix(cwd, "/workspace"), "/")
	}
	done := s.markBusy()
	// memoryMiB as on /load: the runtime drops an idle session (idle expiry, eviction at its cap, /reseed) and this
	// /exec makes it again, with the runtime's default unless it's told the sandbox's.
	// omitUnchangedManifest tells newer runtimes to omit `manifest` when the command left the workspace unchanged;
	// older runtimes ignore the flag and return the full manifest as before.
	err = r.call(callCtx, "/exec", map[string]any{"sandboxId": p.SandboxID, "command": commandLine(p), "cwd": cwd, "env": env, "manifest": manifestRaw, "timeoutMs": timeout.Milliseconds(), "memoryMiB": memoryMiB, "omitUnchangedManifest": true}, &res)
	done()
	if errors.Is(callCtx.Err(), context.DeadlineExceeded) {
		return proto.ExecResult{ExitCode: 124, TimedOut: true, DurationMs: time.Since(started).Milliseconds()}, nil
	}
	if err == nil && res.Manifest == nil && len(res.Changed) > 0 {
		// Never treat a changed workspace as unchanged: collection and snapshots go by the manifest on disk.
		err = fmt.Errorf("isolate runtime /exec: %d path(s) changed without a manifest in the answer", len(res.Changed))
	}
	if err == nil {
		// Not under mu, which those who only look at the sandbox wait for.
		err = m.syncBlobs(owner, newBlobs(manifest, res.Manifest, res.Changed))
	}
	s.mu.Lock()
	if ended := context.Cause(run); ended != nil {
		err = ended
	} else if err == nil && res.Manifest != nil && manifestChanged(manifest, res.Manifest, res.Changed) {
		if raw, writeErr := writeManifestFile(filepath.Join(s.dir, "manifest.json"), res.Manifest); writeErr == nil {
			s.keepWithRaw(res.Manifest, raw)
		} else {
			// writeManifestFile renames before syncing the directory, so on error the file on disk may already hold the new manifest.
			s.dropManifest()
			err = writeErr
		}
	}
	s.mu.Unlock()
	if err != nil {
		return proto.ExecResult{}, err
	}
	if onOutput != nil {
		onOutput(res.Stdout, res.Stderr)
	}
	return res.result(started), nil
}

// newBlobs are the blobs next names and before doesn't: what a command put. When changed is non-empty, only those
// paths are inspected; when a runtime omits changed, every path in next is checked.
func newBlobs(before, next Manifest, changed []string) []string {
	if len(next) == 0 {
		return nil
	}
	var out []string
	seen := map[string]bool{}
	check := func(path string, e Entry) {
		if e.Kind == "file" && (before[path].Kind != "file" || before[path].SHA != e.SHA) && !seen[e.SHA] {
			seen[e.SHA] = true
			out = append(out, e.SHA)
		}
	}
	if len(changed) > 0 {
		for _, path := range changed {
			if e, ok := next[path]; ok {
				check(path, e)
			}
		}
	} else {
		for path, e := range next {
			check(path, e)
		}
	}
	if len(out) == 0 {
		return nil
	}
	// A file moved or copied is one before had, at another path. Check the small candidate set against before instead of
	// allocating a full map over before.
	if len(out) == 1 {
		target := out[0]
		for _, e := range before {
			if e.Kind == "file" && e.SHA == target {
				return nil
			}
		}
		return out
	}
	for _, e := range before {
		if e.Kind == "file" && seen[e.SHA] {
			delete(seen, e.SHA)
			if len(seen) == 0 {
				return nil
			}
		}
	}
	return slices.DeleteFunc(out, func(sha string) bool { return !seen[sha] })
}

// manifestChanged says whether next differs from before. When the runtime reported changed paths, only those paths
// (and the map lengths) are checked; when changed is omitted, the full maps are compared.
func manifestChanged(before, next Manifest, changed []string) bool {
	if len(changed) == 0 {
		return !maps.Equal(before, next)
	}
	if len(before) != len(next) {
		return true
	}
	for _, path := range changed {
		b, bok := before[path]
		n, nok := next[path]
		if bok != nok || b != n {
			return true
		}
	}
	return false
}

// commandLine is the command as the isolate's shell takes it: p.Command, or p.Argv quoted into one.
func commandLine(p proto.ExecParams) string {
	if p.Command != "" || len(p.Argv) == 0 {
		return p.Command
	}
	quoted := make([]string, len(p.Argv))
	for i, a := range p.Argv {
		quoted[i] = "'" + strings.ReplaceAll(a, "'", `'\''`) + "'"
	}
	return strings.Join(quoted, " ")
}

// execAnswer is the runtime's answer to /exec.
type execAnswer struct {
	ExitCode int      `json:"exitCode"`
	Stdout   string   `json:"stdout"`
	Stderr   string   `json:"stderr"`
	Manifest Manifest `json:"manifest"`
	Changed  []string `json:"changed"`
	// From a runtime that says (the deno_core one): what the command needed a microVM for, and why it stopped it.
	NeedsMicrovm *proto.NeedsMicrovm `json:"needsMicrovm,omitempty"`
	Terminated   string              `json:"terminated,omitempty"`
}

// result is the answer as the host gives it, for a command started at started.
func (res execAnswer) result(started time.Time) proto.ExecResult {
	out := proto.ExecResult{ExitCode: res.ExitCode, Stdout: res.Stdout, Stderr: res.Stderr, DurationMs: time.Since(started).Milliseconds(), NeedsMicrovm: res.NeedsMicrovm}
	if out.NeedsMicrovm == nil {
		// A runtime that doesn't say (workerd's): read from its shell's answer.
		out.NeedsMicrovm = needsMicrovm(res.ExitCode, res.Stderr)
	}
	switch res.Terminated {
	case "cpu", "memory", "wall":
		out.Terminated = res.Terminated
	}
	return out
}
