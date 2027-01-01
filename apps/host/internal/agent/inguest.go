package agent

import (
	"context"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// What the host does in a running guest after a change (the egress certificates it trusts, its env file, its Git
// configuration) takes as long as that guest does, so nothing else waits for it: it is done without the sandbox's
// lifecycle lock, once the change is in force on the host. A stop, a boot, a fork of it or a delete cuts it off.

// guestWorkLimit is the longest one piece of it may take, past any limit the guest agent keeps to.
const guestWorkLimit = 70 * time.Second

// guestStep is one kind of it: what to do in a sandbox's guest to bring it to what the host has now, nil where nothing is.
// settle, where there is one, is told how that went, and whether the host has something else by now (again). Both are
// called with the sandbox's lifecycle lock held, do without.
type guestStep func(t Tier, tier, sandboxID string) (do func(context.Context) error, settle func(error) (again bool, err error))

// inGuest takes steps in a sandbox's guest, one sandbox's at a time, whichever calls they are for. Cut off, a step is
// looked at again: for the guest that runs by then, if any. One that doesn't run needs nothing, as its boot sees to it. The
// caller holds no lifecycle lock. It goes on though the call that asked ends, so the next never starts beside it.
func (h *Host) inGuest(ctx context.Context, sandboxID string, steps ...guestStep) error {
	if len(steps) == 0 {
		return nil
	}
	defer h.guests.lock(sandboxID)()
	for _, step := range steps {
		for again := true; again; {
			var err error
			if again, err = h.stepInGuest(context.WithoutCancel(ctx), sandboxID, step); err != nil {
				return err
			}
		}
	}
	return nil
}

func (h *Host) stepInGuest(ctx context.Context, sandboxID string, step guestStep) (again bool, err error) {
	ctx, cut := context.WithCancel(ctx)
	defer cut()
	do, settle, err := h.beginInGuest(sandboxID, step, cut)
	if do == nil || err != nil {
		return false, err
	}
	limited, done := context.WithTimeout(ctx, guestWorkLimit)
	err = do(limited)
	done()
	defer h.lifecycle.lock(sandboxID)()
	h.cuts.Delete(sandboxID)
	switch {
	case ctx.Err() != nil:
		return true, nil
	case settle == nil:
		return false, err
	}
	return settle(err)
}

func (h *Host) beginInGuest(sandboxID string, step guestStep, cut context.CancelFunc) (func(context.Context) error, func(error) (bool, error), error) {
	defer h.lifecycle.lock(sandboxID)()
	t, tier, err := h.tierOfNamed(sandboxID)
	if err != nil {
		return nil, nil, err
	}
	if info, err := t.Get(sandboxID); err != nil || info.State != proto.StateRunning {
		return nil, nil, nil
	}
	do, settle := step(t, tier, sandboxID)
	if do != nil {
		h.cuts.Store(sandboxID, cut)
	}
	return do, settle, nil
}

// cutInGuest ends what the host is doing in a sandbox's guest: its call, and so the command there. The caller holds the
// sandbox's lifecycle lock, and is about to stop, boot or fork it, or has deleted it.
func (h *Host) cutInGuest(sandboxID string) {
	if cut, ok := h.cuts.Load(sandboxID); ok {
		cut.(context.CancelFunc)()
	}
}

// trustAgain is how long after a guest failed to take its certificates it is given them again.
var trustAgain = 30 * time.Second

// trustTimers are the next time each sandbox's guest is looked at again (finishTrust): one each.
type trustTimers struct {
	mu   sync.Mutex
	next map[string]*time.Timer
}

// finishTrust sees to it after wait, in its own time, that a guest trusts what is in force, where that is still to be done:
// cut off, come while it was stopped, or failed. The host alone knows of it once it has said it took the change
// (proto.EventTaken), so it tries again itself for as long as that fails (trustStep).
func (h *Host) finishTrust(sandboxID string, wait time.Duration) {
	if h.cas == nil || !h.cas.Unfinished(sandboxID) {
		return
	}
	f := &h.finishing
	f.mu.Lock()
	defer f.mu.Unlock()
	if due := f.next[sandboxID]; due != nil {
		if wait > 0 {
			return
		}
		due.Stop()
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
		if !h.cas.Unfinished(sandboxID) {
			return
		}
		if err := h.inGuest(context.Background(), sandboxID, h.trustStep); err != nil {
			h.logf("sandbox %s: %v", sandboxID, err)
		}
	})
	f.next[sandboxID] = timer
}
