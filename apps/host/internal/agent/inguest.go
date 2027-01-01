package agent

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// What the host does in a running guest after a change (the egress certificates it trusts, its env file, its Git
// configuration) takes as long as that guest does, so nothing else waits for it: it is done without the sandbox's
// lifecycle lock, once the change is in force on the host. A stop, a boot, a fork of it or a delete cuts it off, as does a
// change that leaves it telling what is no longer in force.

// guestWorkLimit is the longest one piece of it may take, past any limit the guest agent keeps to.
const guestWorkLimit = 70 * time.Second

// guestStep is one kind of it.
type guestStep struct {
	// work is what is to be done in a sandbox's guest to bring it to what the host has now, nil where nothing is. It is
	// called with the sandbox's lifecycle lock held.
	work func(t Tier, tier, sandboxID string) *guestWork
	// slow is one that takes many seconds in a small guest. Those that aren't go before it, and cut it off to (cutSlow).
	slow bool
}

type guestWork struct {
	// do does it, without the sandbox's lifecycle lock.
	do func(context.Context) error
	// settle, called with that lock held, is told how it went, and says whether the host has something else by now (again).
	settle func(error) (again bool, err error)
	// outdated, called with it held too, says whether what the guest is being told is no longer so, and not worth its while.
	// nil is for what a guest takes at once.
	outdated func() bool
	cut      context.CancelFunc
	slow     bool
	// ended is that it was cut off, which forks that share the sandbox's lifecycle lock may each do.
	ended atomic.Bool
	// trusted is that the guest's programs trust the certificates it is about (nowTrusted), under that lock alone.
	trusted bool
}

// end cuts it off. The caller holds the sandbox's lifecycle lock.
func (w *guestWork) end() {
	w.ended.Store(true)
	w.cut()
}

// inGuest takes steps in a sandbox's guest, one sandbox's at a time, whichever calls they are for, and each whether or not
// another failed. Cut off, a step is looked at again: for the guest that runs by then, if any. One that doesn't run needs
// nothing, as its boot sees to it. The caller holds no lifecycle lock. It goes on though the call that asked ends, so the
// next never starts beside it.
func (h *Host) inGuest(ctx context.Context, sandboxID string, steps ...guestStep) error {
	if len(steps) == 0 {
		return nil
	}
	defer h.guests.lock(sandboxID)()
	var failed error
	for _, step := range steps {
		for again := true; again; {
			tried := ""
			if step.slow {
				tried = h.quickInGuest(ctx, sandboxID)
			}
			var err error
			again, err = h.stepInGuest(context.WithoutCancel(ctx), sandboxID, step, tried)
			failed = errors.Join(failed, err)
		}
	}
	return failed
}

// quickInGuest tells a guest the quick things it is still to be told, ahead of a slow one, and answers what those were. One
// that fails is not that one's failure: it is told again in its own time (telling).
func (h *Host) quickInGuest(ctx context.Context, sandboxID string) (tried string) {
	tried = h.quickUntold(sandboxID)
	if tried == "" {
		return ""
	}
	for _, step := range []guestStep{h.envStep(), h.signingStep()} {
		for again := true; again; {
			again, _ = h.stepInGuest(context.WithoutCancel(ctx), sandboxID, step, "")
		}
	}
	return tried
}

// quickUntold names the changes quickInGuest tells a guest of, "" for none.
func (h *Host) quickUntold(sandboxID string) string {
	return h.untold(sandboxID, toldEnv) + h.untold(sandboxID, toldSigning)
}

// stepInGuest takes one step. A slow one is only begun where nothing quick is left but what was just tried, and failed.
func (h *Host) stepInGuest(ctx context.Context, sandboxID string, step guestStep, tried string) (again bool, err error) {
	ctx, cut := context.WithCancel(ctx)
	defer cut()
	work, again, err := h.beginInGuest(sandboxID, step, tried, cut)
	if work == nil || err != nil {
		return again, err
	}
	limited, done := context.WithTimeout(ctx, guestWorkLimit)
	err = work.do(limited)
	done()
	defer h.lifecycle.lock(sandboxID)()
	h.cuts.Delete(sandboxID)
	if ctx.Err() != nil {
		return true, nil
	}
	return work.settle(err)
}

func (h *Host) beginInGuest(sandboxID string, step guestStep, tried string, cut context.CancelFunc) (_ *guestWork, again bool, err error) {
	defer h.lifecycle.lock(sandboxID)()
	t, tier, err := h.tierOfNamed(sandboxID)
	if err != nil {
		return nil, false, err
	}
	if info, err := t.Get(sandboxID); err != nil || info.State != proto.StateRunning {
		return nil, false, nil
	}
	if step.slow {
		if left := h.quickUntold(sandboxID); left != "" && left != tried {
			return nil, true, nil
		}
	}
	work := step.work(t, tier, sandboxID)
	if work != nil {
		work.cut, work.slow = cut, step.slow
		h.cuts.Store(sandboxID, work)
	}
	return work, false, nil
}

// cutInGuest ends what the host is doing in a sandbox's guest: its call, and so the command there. The caller holds the
// sandbox's lifecycle lock, and is about to stop, boot or fork it, or has deleted it.
//
// That ends the host's wait, and not at once the guest's work, which a pause or a fork takes along in its memory. A guest
// agent applies one change at a time, and a later one ends and waits for it (guest's configuration). One from before that
// doesn't, so what was cut off, which is still untold, is told again once the guest runs (finishInGuest), by when such work
// is long over.
func (h *Host) cutInGuest(sandboxID string) {
	if work, ok := h.cuts.Load(sandboxID); ok {
		work.(*guestWork).end()
	}
}

// cutOutdated is cutInGuest for a change just made, where the guest is at work on what that replaced: it is given what is in
// force now at once. The caller holds the sandbox's lifecycle lock.
func (h *Host) cutOutdated(sandboxID string) {
	if work, ok := h.cuts.Load(sandboxID); ok {
		if work := work.(*guestWork); work.outdated != nil && work.outdated() {
			work.end()
		}
	}
}

// cutSlow is cutInGuest for something quick a guest is now to be told, where it is at work on something slow: that goes on
// once it has been told. The caller holds the sandbox's lifecycle lock.
func (h *Host) cutSlow(sandboxID string) {
	if work, ok := h.cuts.Load(sandboxID); ok && work.(*guestWork).slow {
		work.(*guestWork).end()
	}
}

// What a guest is told of besides its certificates (whose own record is egress.CAStore's).
const (
	toldEnv     = "env"
	toldSigning = "signing"
)

// untoldFile is there from before what of a sandbox changes until its guest has been told, so a restart of the host
// remembers. It names the change and holds nothing of it, as an env or a key is never written for this. "" is for an ID
// that is no sandbox's.
func (h *Host) untoldFile(sandboxID, what string) string {
	if !h.plainID(sandboxID) {
		return ""
	}
	return filepath.Join(h.cfg.Root, "untold", sandboxID+"."+what)
}

// leaveUntold records that what of a sandbox is about to change. It and those below are called with the sandbox's
// lifecycle lock held.
func (h *Host) leaveUntold(sandboxID, what string) error {
	path := h.untoldFile(sandboxID, what)
	if path == "" {
		return invalid("%q is no sandbox's ID", sandboxID)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return fsutil.WriteFileDurably(path, []byte(rand.Text()), 0o600)
}

// untold is the latest change of what that a sandbox's guest hasn't been told of, "" for none. One that can't be read is one.
func (h *Host) untold(sandboxID, what string) string {
	change, err := os.ReadFile(h.untoldFile(sandboxID, what))
	if errors.Is(err, os.ErrNotExist) {
		return ""
	}
	if err != nil {
		return "unread"
	}
	return string(change)
}

// inheritUntold leaves a fork's guest to be told what its source's is, whose work there its memory may have with it.
func (h *Host) inheritUntold(sourceID, sandboxID string) error {
	if sourceID == "" || sourceID == sandboxID {
		return nil
	}
	for _, what := range []string{toldEnv, toldSigning} {
		if h.untold(sourceID, what) != "" {
			if err := h.leaveUntold(sandboxID, what); err != nil {
				return err
			}
		}
	}
	return nil
}

// forgetUntold lets go of what a deleted sandbox's guest was still to be told.
func (h *Host) forgetUntold(sandboxID string) {
	for _, what := range []string{toldEnv, toldSigning} {
		if path := h.untoldFile(sandboxID, what); path != "" {
			_ = os.Remove(path)
			// What a write that was cut short left.
			_ = os.Remove(path + partialFile)
		}
	}
}

// telling is the step that tells a guest what has changed, by tell, where it hasn't been. It is told once it has the latest
// change, and until then, the host itself asks it again for as long as that fails.
func (h *Host) telling(what, sandboxID string, tell func(context.Context) error) *guestWork {
	change := h.untold(sandboxID, what)
	if change == "" {
		return nil
	}
	return &guestWork{do: tell, settle: func(err error) (bool, error) {
		if h.untold(sandboxID, what) != change {
			return true, nil
		}
		if err == nil {
			err = os.Remove(h.untoldFile(sandboxID, what))
		}
		if err != nil {
			h.finishInGuest(sandboxID, tellAgain)
		}
		return false, err
	}}
}

// tellAgain is how long after a guest failed to take something it is given it again.
var tellAgain = 30 * time.Second

// guestTimers are the next time each sandbox's guest is looked at again (finishInGuest): one each.
type guestTimers struct {
	mu   sync.Mutex
	next map[string]*time.Timer
}

// finishInGuest tells a guest after wait, in its own time, what was cut off, came while it was stopped or failed, however
// long ago that was. The host alone knows of it once it has said it took the change (proto.EventTaken), so it asks again
// for as long as that fails (trustStep, telling).
func (h *Host) finishInGuest(sandboxID string, wait time.Duration) {
	f := &h.finishing
	f.mu.Lock()
	defer f.mu.Unlock()
	if due := f.next[sandboxID]; due != nil {
		if wait > 0 {
			return
		}
		due.Stop()
	}
	if len(h.unfinished(sandboxID)) == 0 {
		delete(f.next, sandboxID)
		return
	}
	if f.next == nil {
		f.next = map[string]*time.Timer{}
	}
	var timer *time.Timer
	timer = time.AfterFunc(wait, func() {
		f.mu.Lock()
		if f.next[sandboxID] == timer {
			delete(f.next, sandboxID)
		}
		f.mu.Unlock()
		if err := h.inGuest(context.Background(), sandboxID, h.unfinished(sandboxID)...); err != nil {
			h.logf("sandbox %s: %v", sandboxID, err)
		}
	})
	f.next[sandboxID] = timer
}

// unfinished is what a guest is still to be told.
func (h *Host) unfinished(sandboxID string) []guestStep {
	var steps []guestStep
	if h.cas != nil && h.cas.Unfinished(sandboxID) {
		steps = append(steps, h.trustStep())
	}
	if h.untold(sandboxID, toldEnv) != "" {
		steps = append(steps, h.envStep())
	}
	if h.untold(sandboxID, toldSigning) != "" {
		steps = append(steps, h.signingStep())
	}
	return steps
}
