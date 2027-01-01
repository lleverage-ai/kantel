package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"strings"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// envSetter is a tier that keeps each sandbox's env (microvm and isolate, in their meta.json): what it boots with,
// what its commands take, and what a fork with none of its own inherits.
type envSetter interface {
	SetEnv(id string, env map[string]string) error
}

// currentEnv is the env a sandbox.env applies: the sandbox's as Kantel has it now (env.fetch), asked under the
// sandbox's lifecycle lock, so of two notifications however they land, the later applied is the newer env. Only a
// Kantel from before env.fetch (ErrUnsupported) leaves the notification's own env: any other failure, a lost link
// included, applies nothing, so an older notification can never put its env back.
func (h *Host) currentEnv(ctx context.Context, p proto.EnvParams) (map[string]string, error) {
	fetch := h.envFetch
	if fetch == nil {
		fetch = func(ctx context.Context, sandboxID string) (map[string]string, error) {
			raw, err := h.kantelCall(ctx, proto.MethodEnvFetch, proto.SandboxRef{SandboxID: sandboxID})
			if err != nil {
				return nil, err
			}
			var answer proto.EnvAnswer
			if err := json.Unmarshal(raw, &answer); err != nil {
				return nil, errors.New("env.fetch answered something that isn't an env")
			}
			return answer.Env, nil
		}
	}
	env, err := fetch(ctx, p.SandboxID)
	var perr *proto.Error
	if errors.As(err, &perr) && perr.Code == proto.ErrUnsupported {
		return p.Env, nil
	}
	return env, err
}

// setEnv is sandbox.env's change on the host: the sandbox's env as Kantel has it now, taken (takeEnv).
func (h *Host) setEnv(ctx context.Context, t Tier, tier string, p proto.EnvParams) (untold bool, err error) {
	s, ok := t.(envSetter)
	if !ok {
		return false, &proto.Error{Code: proto.ErrUnsupported, Message: fmt.Sprintf("%s sandboxes don't change their env", tier)}
	}
	env, err := h.currentEnv(ctx, p)
	if err != nil {
		return false, err
	}
	return h.takeEnv(s, tier, p.SandboxID, env)
}

// takeEnv replaces a sandbox's whole env where its tier keeps it. A running microVM's guest is then to be told (untold,
// envStep); a stopped sandbox gets it with its identity when it next boots, and an isolate reads it from there with each
// command. The caller holds the sandbox's lifecycle lock.
func (h *Host) takeEnv(s envSetter, tier, sandboxID string, env map[string]string) (untold bool, err error) {
	if tier == microvm.Tier {
		if err := h.leaveUntold(sandboxID, toldEnv); err != nil {
			return false, err
		}
	}
	return tier == microvm.Tier, s.SetEnv(sandboxID, env)
}

// envReader is a tier whose guests keep a file of their env (the microVM tier), and the env it keeps of each.
type envReader interface {
	EnvOf(id string) (map[string]string, error)
}

// envStep rewrites a running microVM's env file with the env the sandbox has, so new shells, terminals, ssh sessions and
// commands see it.
func (h *Host) envStep(t Tier, _, sandboxID string) *guestWork {
	r, ok := t.(envReader)
	if !ok {
		return nil
	}
	env, err := r.EnvOf(sandboxID)
	return h.telling(toldEnv, sandboxID, func(ctx context.Context) error {
		if err == nil {
			err = writeGuestEnv(ctx, t, sandboxID, env)
		}
		if err != nil {
			return fmt.Errorf("the sandbox's env changed, but its running machine's %s couldn't be rewritten (it is tried again): %w", guest.EnvFile, err)
		}
		return nil
	})
}

// Scripts that rewrite a running guest's env file, as the guest agent's writeEnv does at boot. The content comes on
// stdin, never in the script, so no value is ever parsed by the shell; it replaces the file in one rename, so a shell
// starting meanwhile reads the old file or the new one, never half of it.
const (
	// Its own PATH, not the sandbox's (which its env may have changed), so the system's tools are the ones run.
	envPath         = `PATH=/usr/sbin:/usr/bin:/sbin:/bin; export PATH; `
	envWriteScript  = envPath + `set -e; mkdir -p "$(dirname ` + guest.EnvFile + `)"; cat > ` + guest.EnvFile + `.new; chmod 644 ` + guest.EnvFile + `.new; mv -f ` + guest.EnvFile + `.new ` + guest.EnvFile
	envRemoveScript = envPath + `rm -f ` + guest.EnvFile
)

// writeGuestEnv makes a running microVM's env file hold exactly env (none for an empty one), as root.
func writeGuestEnv(ctx context.Context, t Tier, sandboxID string, env map[string]string) error {
	p := proto.ExecParams{SandboxID: sandboxID, Argv: []string{"/bin/sh", "-c", envRemoveScript}, User: "root", TimeoutMs: 30_000, Configures: true}
	if len(env) > 0 {
		p.Argv[2] = envWriteScript
		p.Stdin = base64.StdEncoding.EncodeToString([]byte(guest.EnvFileContent(env)))
	}
	res, err := t.Exec(ctx, p, nil)
	if err != nil {
		return err
	}
	if res.ExitCode != 0 {
		return fmt.Errorf("exited %d: %s", res.ExitCode, strings.TrimSpace(res.Stderr))
	}
	return nil
}

// fencedWrite is a sandbox.files.write with a fence (an environment set-up's): writes to one path of one sandbox are
// made one at a time, and one whose fence is below the highest taken for that path is dropped (answered fenced), so a
// set-up's write delivered after a newer set-up's write of the same path never lands over it. A fence is taken only
// once its write is made, so a dropped write means a newer one of that path landed. The guest's write isn't cancelled
// with the call (a cancelled call would leave it running unordered): it runs to its own end, up to fencedWriteTimeout,
// with the path's lock held, so the next write of the path waits for it. One from before the sandbox was deleted here is
// refused, should it be back by then (a move's return): it isn't said to be fenced, as nothing newer need have landed.
func (h *Host) fencedWrite(ctx context.Context, t Tier, p proto.FileParams, data []byte) (map[string]bool, error) {
	s, f := h.fences.of(p.SandboxID, p.Path)
	f.mu.Lock()
	defer f.mu.Unlock()
	// Looked for again now it has a fence: one deleted before that has let go of its fences already.
	if _, err := h.tierOf(p.SandboxID); err != nil {
		h.fences.forget(p.SandboxID)
		return nil, err
	}
	if h.fences.late(s, p) {
		return nil, &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("sandbox %s has been deleted from this host since this write was asked for", p.SandboxID)}
	}
	if p.Fence < f.highest {
		return map[string]bool{"ok": true, "fenced": true}, nil
	}
	writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), fencedWriteTimeout)
	defer cancel()
	if err := t.WriteFile(writeCtx, p, data); err != nil {
		return nil, err
	}
	f.highest = p.Fence
	h.fences.took(s, p)
	return map[string]bool{"ok": true}, nil
}

// fencedWriteTimeout bounds a fenced write's guest write, which the call's own cancellation doesn't end. A secret file
// is at most 1 MiB, so this is far past any healthy write.
const fencedWriteTimeout = 2 * time.Minute

// writeFences are the fences of the paths written with one, of the sandboxes here, and the highest of each sandbox lately
// deleted, kept for as long as a write from before that can still be on its way (endedAdmissionsKept).
type writeFences struct {
	mu        sync.Mutex
	bySandbox map[string]*sandboxFences
	deleted   map[string]deletedFence
}

// sandboxFences are one sandbox's, by path, and the highest of them all. deleted is once it has been.
type sandboxFences struct {
	byPath  map[string]*fence
	highest int64
	deleted bool
}

// fence is one sandbox path's highest set-up fence taken, and the lock its fenced writes are made under.
type fence struct {
	mu      sync.Mutex
	highest int64
}

type deletedFence struct {
	highest int64
	at      time.Time
}

// of is a sandbox's fences, and its fence of a path.
func (w *writeFences) of(sandboxID, path string) (*sandboxFences, *fence) {
	w.mu.Lock()
	defer w.mu.Unlock()
	s := w.bySandbox[sandboxID]
	if s == nil {
		s = &sandboxFences{byPath: map[string]*fence{}}
		if w.bySandbox == nil {
			w.bySandbox = map[string]*sandboxFences{}
		}
		w.bySandbox[sandboxID] = s
	}
	f := s.byPath[path]
	if f == nil {
		f = &fence{}
		s.byPath[path] = f
	}
	return s, f
}

// late is whether a write is from before its sandbox was deleted here: it waited with that one's fences, or carries none
// past what that one had taken.
func (w *writeFences) late(s *sandboxFences, p proto.FileParams) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return s.deleted || p.Fence <= w.deleted[p.SandboxID].highest
}

// took records a write made.
func (w *writeFences) took(s *sandboxFences, p proto.FileParams) {
	w.mu.Lock()
	defer w.mu.Unlock()
	s.highest = max(s.highest, p.Fence)
	if s.deleted {
		w.rememberLocked(p.SandboxID, s.highest)
	}
}

// forget lets go of a deleted sandbox's fences, all but the highest. It waits for no write under way.
func (w *writeFences) forget(sandboxID string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	maps.DeleteFunc(w.deleted, func(_ string, d deletedFence) bool { return time.Since(d.at) > endedAdmissionsKept })
	s := w.bySandbox[sandboxID]
	if s == nil {
		return
	}
	s.deleted = true
	delete(w.bySandbox, sandboxID)
	if s.highest > 0 {
		w.rememberLocked(sandboxID, s.highest)
	}
}

func (w *writeFences) rememberLocked(sandboxID string, highest int64) {
	if w.deleted == nil {
		w.deleted = map[string]deletedFence{}
	}
	w.deleted[sandboxID] = deletedFence{highest: max(highest, w.deleted[sandboxID].highest), at: time.Now()}
}
