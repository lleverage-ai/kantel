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
	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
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
	err = s.SetEnv(sandboxID, env)
	h.cutSlow(sandboxID)
	return tier == microvm.Tier, err
}

// envReader is a tier whose guests keep a file of their env (the microVM tier), and the env it keeps of each.
type envReader interface {
	EnvOf(id string) (map[string]string, error)
}

// envStep rewrites a running microVM's env file with the env the sandbox has, so new shells, terminals, ssh sessions and
// commands see it.
func (h *Host) envStep() guestStep { return guestStep{work: h.tellingEnv} }

func (h *Host) tellingEnv(t Tier, _, sandboxID string) *guestWork {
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

// fenceKeeper is a tier that keeps the set-up fences taken of each sandbox's paths in its record (microvm and isolate).
type fenceKeeper interface {
	SetUpFence(id, path string) proto.SetUpFence
	TakeSetUpFence(id, path string, taken proto.SetUpFence, since int64) error
}

var _, _ fenceKeeper = (*microvm.Manager)(nil), (*isolate.Manager)(nil)

// fencedWrite is a sandbox.files.write with a fence (an environment set-up's): writes to one path of one sandbox are
// made one at a time, and one whose fence is below the highest taken for that path is dropped (answered fenced), so a
// set-up's write delivered after a newer set-up's write of the same path never lands over it. A fence is taken only
// once its write is made, so a dropped write means a newer one of that path landed. The guest's write isn't cancelled
// with the call (a cancelled call would leave it running unordered): it runs to its own end, up to fencedWriteTimeout,
// with the path's lock held, so the next write of the path waits for it. The fence is kept with the sandbox's record before
// the write is answered, for an agent that restarts and for the sandbox's next host.
//
// With it is kept the piece of set-up the write was for: the same piece's write again leaves the file as it is, and is
// answered as the first was. So a gateway that went before it could record the write, or never heard its answer, costs the
// sandbox nothing it has made of the file since. What the record says is all that counts here, never what this run
// remembers: a sandbox made again under its ID has a new record, and a new disk. Only an agent that goes between the write
// and its record writes it twice.
func (h *Host) fencedWrite(ctx context.Context, t Tier, p proto.FileParams, data []byte) (map[string]bool, error) {
	f := h.fences.of(p.SandboxID, p.Path)
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	since := now.Add(-fencesKept).UnixMilli()
	keeper, keeps := t.(fenceKeeper)
	written := false
	if keeps {
		kept := keeper.SetUpFence(p.SandboxID, p.Path)
		// One from too long ago holds back no write that may still come.
		if kept.At >= since {
			f.highest = max(f.highest, kept.Fence)
		}
		written = p.Piece != "" && kept.Piece == p.Piece
	}
	if p.Fence < f.highest {
		return map[string]bool{"ok": true, "fenced": true}, nil
	}
	if !written {
		writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), fencedWriteTimeout)
		defer cancel()
		if err := t.WriteFile(writeCtx, p, data); err != nil {
			return nil, err
		}
	}
	f.highest = p.Fence
	if keeps {
		if err := keeper.TakeSetUpFence(p.SandboxID, p.Path, proto.SetUpFence{Fence: p.Fence, At: now.UnixMilli(), Piece: p.Piece}, since); err != nil {
			// Answered as a failure, though the file is written and this run has its fence: the set-up's work stays pending, so
			// a write that a restarted agent lets past is put right by the next.
			h.logf("the set-up fence of a file of %s couldn't be kept: %v", p.SandboxID, err)
			return nil, errFenceUnsaved
		}
	}
	return map[string]bool{"ok": true}, nil
}

// errFenceUnsaved is a fenced write whose fence couldn't be kept.
var errFenceUnsaved = &proto.Error{Code: proto.ErrUnavailable, Message: "the file was written, but the host couldn't save which set-up wrote it"}

// fencedWriteTimeout bounds a fenced write's guest write, which the call's own cancellation doesn't end. A secret file
// is at most 1 MiB, so this is far past any healthy write.
const fencedWriteTimeout = 2 * time.Minute

// fencesKept is how long a fence is kept after a write last asked for it. Kantel sends a set-up's write only within
// minutes of finding that no newer set-up has begun (begins in packages/compute/src/environments/environment-setup.ts), or, from before
// it did, within a day of the set-up's start, and one sent has come within endedAdmissionsKept, or never will.
const fencesKept = 24*time.Hour + endedAdmissionsKept

// fencesSweptEvery is how often the fences no write has asked for in fencesKept are looked for, all of them each time.
const fencesSweptEvery = time.Hour

// writeFences are the fences of the paths lately written with one, by sandbox and path.
type writeFences struct {
	mu     sync.Mutex
	byPath map[string]*fence
	// swept is when those past fencesKept were last let go of.
	swept time.Time
}

// fence is one sandbox path's highest set-up fence taken, and the lock its fenced writes are made under.
type fence struct {
	mu      sync.Mutex
	highest int64
	// asked is when a write last asked for it, under writeFences.mu.
	asked time.Time
}

// of is the fence of a sandbox's path. One that no write has asked for in fencesKept is let go of in time
// (fencesSweptEvery), its sandbox here or not: no write is under way with it, nor is an older one still to come.
func (w *writeFences) of(sandboxID, path string) *fence {
	now := time.Now()
	w.mu.Lock()
	defer w.mu.Unlock()
	if now.Sub(w.swept) > fencesSweptEvery {
		maps.DeleteFunc(w.byPath, func(_ string, f *fence) bool { return now.Sub(f.asked) > fencesKept })
		w.swept = now
	}
	if w.byPath == nil {
		w.byPath = map[string]*fence{}
	}
	key := sandboxID + "\x00" + path
	f := w.byPath[key]
	if f == nil {
		f = &fence{}
		w.byPath[key] = f
	}
	f.asked = now
	return f
}
