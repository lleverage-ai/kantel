package agent

import (
	"context"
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
	case err == nil:
		h.cutOff.Delete(sandboxID)
	}
	if settle == nil {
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
//
// That ends the host's wait, and not at once the guest's work, which a pause or a fork takes along in its memory. A guest
// agent applies one change at a time, and a later one ends and waits for it (guest's configuration). One from before that
// doesn't, so what was cut off is told again once the guest runs (finishInGuest), by when such work is long over.
func (h *Host) cutInGuest(sandboxID string) {
	if cut, ok := h.cuts.Load(sandboxID); ok {
		h.cutOff.Store(sandboxID, struct{}{})
		cut.(context.CancelFunc)()
	}
}

// finishInGuest tells a guest that runs now, in its own time, what was cut off or came while it was stopped: what it
// trusts, which is known to be unfinished however long ago that was, and what else cutInGuest ended.
func (h *Host) finishInGuest(sandboxID string) {
	var steps []guestStep
	if h.cas != nil && h.cas.Unfinished(sandboxID) {
		steps = append(steps, h.trustStep)
	}
	if _, cut := h.cutOff.LoadAndDelete(sandboxID); cut {
		steps = append(steps, envStep, signingStep)
	}
	if len(steps) == 0 {
		return
	}
	go func() {
		if err := h.inGuest(context.Background(), sandboxID, steps...); err != nil {
			h.logf("sandbox %s: %v", sandboxID, err)
		}
	}()
}
