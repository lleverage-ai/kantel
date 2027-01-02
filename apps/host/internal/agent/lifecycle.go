package agent

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// The control plane's calls that make, start, stop, change and delete a sandbox: one at a time for each sandbox
// (Host.lifecycle).

// createSandbox is sandbox.create: a new sandbox on the tier it asks for, with an interception CA of its own.
func (h *Host) createSandbox(ctx context.Context, p proto.CreateParams) (_ any, err error) {
	t, err := h.tier(p.Tier)
	if err != nil {
		return nil, err
	}
	if p.Template != nil && h.tierName(p.Tier) != microvm.Tier {
		return nil, invalid("a sandbox made from a template is a microVM")
	}
	if len(p.Mounts) > 0 && !supportsMounts(t, p.Mounts...) {
		return nil, &proto.Error{Code: proto.ErrUnsupported, Message: fmt.Sprintf("the %s tier on this host doesn't take these mounts", h.tierName(p.Tier))}
	}
	if _, ok := t.(StickyDisks); len(p.StickyDisks) > 0 && !ok {
		return nil, &proto.Error{Code: proto.ErrUnsupported, Message: fmt.Sprintf("the %s tier on this host has no sticky disks", h.tierName(p.Tier))}
	}
	defer h.making.begin(p.SandboxID, p.Admission)()
	defer h.lifecycle.lock(p.SandboxID)()
	if err := h.ended.refuse(p.SandboxID, p.Admission); err != nil {
		return nil, err
	}
	if _, err := h.tierOf(p.SandboxID); err == nil {
		// Before any CA is made: a new one would replace the CA the running sandbox of that ID trusts.
		return nil, &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("sandbox %s already exists on this host", p.SandboxID)}
	}
	defer func() {
		if err != nil {
			h.unmade(p.SandboxID)
		}
	}()
	if err := h.orderNew(t, p.SandboxID, createRevisionOf(p)); err != nil {
		return nil, err
	}
	h.takeEgress(p.SandboxID, p.Egress)
	h.requireSigningVersion(p.SandboxID, p.GitSigning, p.SigningVersion)
	e, _, err := h.prepareEgress(h.tierName(p.Tier), p.SandboxID, p.Egress)
	if err != nil {
		return nil, err
	}
	p.Egress = e
	if err := h.bootsTrusting(t, h.tierName(p.Tier), "", p.SandboxID, e); err != nil {
		return nil, err
	}
	info, err := t.Create(ctx, p)
	if err != nil {
		return nil, err
	}
	if err := requireGuest(ctx, t, p); err != nil {
		// Its own context: the call's may be what ended.
		cleanup, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if derr := t.Delete(cleanup, p.SandboxID); derr != nil {
			h.log.Warn("create: the sandbox its guest agent can't serve couldn't be deleted", "sandbox", p.SandboxID, "err", derr)
		}
		return nil, err
	}
	return info, nil
}

// holdForUpgrade is sandbox.upgrade.freeze, and releaseFromUpgrade its .thaw. Both take the lifecycle lock, so a thaw (a
// rollback, perhaps on a new connection) can't answer before a freeze still waiting for a command or file write has
// frozen the isolate after it. The freeze can wait under it: commands and file writes take none.
func (h *Host) holdForUpgrade(_ context.Context, p proto.UpgradeRef) (any, error) {
	defer h.lifecycle.lock(p.SandboxID)()
	return done(h.freezeIsolate(p))
}

// releaseFromUpgrade is sandbox.upgrade.thaw (holdForUpgrade).
func (h *Host) releaseFromUpgrade(_ context.Context, p proto.UpgradeRef) (any, error) {
	defer h.lifecycle.lock(p.SandboxID)()
	return done(h.thawIsolate(p))
}

// stopSandbox is sandbox.stop.
func (h *Host) stopSandbox(ctx context.Context, p proto.StopParams) (any, error) {
	// With the other lifecycle calls, so a start or resume's look at whether the sandbox runs holds while it acts.
	defer h.lifecycle.lock(p.SandboxID)()
	t, err := h.tierOf(p.SandboxID)
	if err != nil {
		return nil, err
	}
	if err := h.refuseEarlierRun(t, p.SandboxID, p.Revision, "stop"); err != nil {
		return nil, err
	}
	h.cutInGuest(p.SandboxID)
	snap, err := t.Stop(ctx, p)
	var stopped *proto.StoppedError
	if err == nil || errors.As(err, &stopped) {
		// Its values and signing key aren't needed until it runs again; its CA is, as the guest trusts that one.
		h.forgetSecrets(p.SandboxID)
		h.forgetSigning(p.SandboxID)
	}
	return snap, err
}

// refuseEarlierRun refuses what (a stop, a delete or a boot) decided at revision before the sandbox last booted, its gateway held
// up since and another at it: that isn't the run it was to end. One that may have been, where the sandbox's floor can't be
// read, is refused for a while too (afterUnreadFloor). No revision is an older control plane's, never refused.
func (h *Host) refuseEarlierRun(t Tier, id string, revision int64, what string) error {
	if revision <= 0 {
		return nil
	}
	held, unread := h.egressRevision(t, id)
	if held > revision {
		return &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("sandbox %s has been started or changed since this %s was asked for", id, what)}
	}
	if unread != nil && !h.afterUnreadFloor(id, revision) {
		return h.errFloorUnread(id, what, unread)
	}
	return nil
}

// refuseLateBoot refuses a boot whose gateway gave up on it before it had its turn here, and whose sandbox has been
// booted or changed since: it would boot one stopped since, or reset the machine that runs now. Every boot has a revision
// of its own (refuseEarlierRun), so an older one than the host has taken is late. A recovery is late at the host's own
// too: its gateway sends that revision's rules only once it has published the sandbox as it found it here.
func (h *Host) refuseLateBoot(t Tier, p proto.ResumeParams) error {
	if p.Reset {
		return h.refuseEarlierRun(t, p.SandboxID, revisionOf(p)-1, "recovery")
	}
	return h.refuseEarlierRun(t, p.SandboxID, revisionOf(p), "start")
}

// bootSandbox is sandbox.start (coldBoot) and sandbox.resume. What is left to do in the guest of one that runs already, its
// answer waits for and nothing else does.
func (h *Host) bootSandbox(ctx context.Context, p proto.ResumeParams, coldBoot bool) (any, error) {
	info, left, err := h.boot(ctx, p, coldBoot)
	if err == nil {
		err = h.inGuest(ctx, p.SandboxID, left...)
	}
	if err != nil {
		return nil, err
	}
	return info, nil
}

func (h *Host) boot(ctx context.Context, p proto.ResumeParams, coldBoot bool) (_ proto.SandboxInfo, left []guestStep, err error) {
	defer h.lifecycle.lock(p.SandboxID)()
	failed := func(err error) (proto.SandboxInfo, []guestStep, error) { return proto.SandboxInfo{}, nil, err }
	t, name, err := h.tierOfNamed(p.SandboxID)
	if err != nil {
		return failed(err)
	}
	if err := h.refuseLateBoot(t, p); err != nil {
		return failed(err)
	}
	// A rebase onto images this host hasn't taken is refused before anything changes (the tier checks again as it
	// relinks).
	if coldBoot && p.Rebase && p.RebaseTo != "" {
		if err := h.rebaseTarget(p.SandboxID, p.RebaseTo); err != nil {
			return failed(err)
		}
	}
	if info, err := t.Get(p.SandboxID); err == nil && info.State == proto.StateRunning && !p.Reset {
		info, left, err := h.startRunning(ctx, t, name, p, coldBoot)
		if !errors.Is(err, microvm.ErrNotAnswering) {
			return info, left, err
		}
		// Of no use as it runs: booted again, as a recovery is, which takes its egress before its network is up.
		p.Reset = true
	}
	if p, err = h.bootEgress(t, name, p); err != nil {
		return failed(err)
	}
	info, err := t.Resume(ctx, h.bootSigning(t, p), coldBoot)
	if err == nil {
		h.finishInGuest(p.SandboxID, 0)
	}
	return info, nil, err
}

// startRunning is bootSandbox for one that runs already, in which the tier changes nothing: the egress, the env and the
// signing key it states are taken as a sandbox.egress, a sandbox.env and a sandbox.signing are. One whose guest doesn't answer is left as it is (microvm.ErrNotAnswering).
func (h *Host) startRunning(ctx context.Context, t Tier, name string, p proto.ResumeParams, coldBoot bool) (_ proto.SandboxInfo, left []guestStep, err error) {
	revision := revisionOf(p)
	// Taken from here on, so a stop from before it is refused.
	if err := h.raiseFloor(p.SandboxID, revision); err != nil {
		return proto.SandboxInfo{}, nil, err
	}
	boot := p
	boot.Egress, boot.Env, boot.GitSigning, boot.ClearGitSigning, boot.SigningVersion = nil, nil, nil, false, 0
	info, err := t.Resume(ctx, boot, coldBoot)
	if err != nil {
		return proto.SandboxInfo{}, nil, err
	}
	if p.Egress != nil || revision > 0 {
		untold, err := h.setEgress(t, name, p)
		if err != nil {
			return proto.SandboxInfo{}, nil, err
		}
		if untold {
			left = append(left, h.trustStep())
		}
	}
	if s, ok := t.(envSetter); ok && p.Env != nil {
		untold, err := h.takeEnv(s, name, p.SandboxID, p.Env)
		if err != nil {
			return proto.SandboxInfo{}, nil, err
		}
		if untold {
			left = append(left, h.envStep())
		}
	}
	if _, signs := t.(signingSetter); signs && (p.ClearGitSigning || p.GitSigning != nil) {
		signing := proto.SigningParams{SandboxID: p.SandboxID, Signing: p.GitSigning, Version: p.SigningVersion}
		if p.ClearGitSigning {
			signing.Signing = nil
		}
		untold, err := h.setSigning(t, name, signing)
		if err != nil {
			return proto.SandboxInfo{}, nil, err
		}
		if untold {
			left = append(left, h.signingStep())
		}
	}
	return info, left, nil
}

// bootEgress is p with the egress its boot takes on tier t (named name): p's, prepared; or none, which
// keeps the one the sandbox has.
func (h *Host) bootEgress(t Tier, name string, p proto.ResumeParams) (proto.ResumeParams, error) {
	revision := revisionOf(p)
	// A boot with a revision states the sandbox's egress, none being the host's default; one without an egress
	// and without a revision keeps the egress it has, CA certificate included.
	states := p.Egress != nil || revision > 0
	// Never older than the egress the host has (refuseLateBoot).
	if err := h.raiseFloor(p.SandboxID, revision); err != nil {
		return p, err
	}
	p.Egress = withRevision(p.Egress, revision)
	if p.Egress == nil {
		// Before the egress it had goes, which says what its guest was given where nothing else does.
		if err := h.bootsTrusting(t, name, p.SandboxID, p.SandboxID, nil); err != nil {
			return p, err
		}
	}
	if !states {
		p.Egress = nil
	} else if p.Egress == nil {
		// The host's default from now: the egress it had goes, as a sandbox.egress clear does, before it boots.
		if h.cas != nil {
			_ = h.cas.Forget(p.SandboxID)
		}
		if err := t.SetEgress(p.SandboxID, nil); err != nil {
			return p, err
		}
	} else {
		h.takeEgress(p.SandboxID, p.Egress)
		e, _, err := h.prepareEgress(name, p.SandboxID, p.Egress)
		if err != nil {
			return p, err
		}
		if err := h.bootsTrusting(t, name, p.SandboxID, p.SandboxID, e); err != nil {
			return p, err
		}
		p.Egress = e
	}
	return p, nil
}

// bootSigning is p with the signing key its boot takes: p's, or none, which keeps the one the sandbox has, when the
// host has accepted a newer.
func (h *Host) bootSigning(t Tier, p proto.ResumeParams) proto.ResumeParams {
	if p.ClearGitSigning || p.GitSigning != nil {
		ver := signingVersionOf(p.GitSigning, p.SigningVersion)
		if ver > 0 && ver < h.acceptedSigningVersion(t, p.SandboxID) {
			p.GitSigning = nil
			p.ClearGitSigning = false
			p.SigningVersion = 0
		} else {
			if p.ClearGitSigning && h.signing != nil {
				h.signing.Store().Invalidate(p.SandboxID)
			}
			h.requireSigningVersion(p.SandboxID, p.GitSigning, ver)
		}
	}
	return p
}

// lockFork takes a fork's locks: its own, and its source's, so nothing changes the source until the fork has all it
// takes of it. Forks of one microVM share the source's where each has its own snapshot of it (proto.FeatureLiveForks).
// Any others may drop the snapshot another is still being made from, so they go one at a time.
func (h *Host) lockFork(p proto.ForkParams) func() {
	if h.liveForks() {
		if _, name, err := h.tierWith(p.SandboxID); err == nil && name == microvm.Tier {
			return h.lifecycle.lockSharing(p.SandboxID, p.NewID)
		}
	}
	return h.lifecycle.lock(p.SandboxID, p.NewID)
}

// liveForks is whether several live forks of one microVM may be made at once: those a host keeps the snapshots of
// (Config.KeepForkSnapshots) are pruned, each fork's by the next one's.
func (h *Host) liveForks() bool {
	_, ok := h.tiers[microvm.Tier]
	return ok && !h.cfg.KeepForkSnapshots
}

// forkSandbox is sandbox.fork.
func (h *Host) forkSandbox(ctx context.Context, p proto.ForkParams) (_ any, err error) {
	defer h.making.begin(p.NewID, p.Admission)()
	defer h.lockFork(p)()
	if err := h.ended.refuse(p.NewID, p.Admission); err != nil {
		return nil, err
	}
	t, name, err := h.tierWith(p.SandboxID)
	if err != nil {
		return nil, err
	}
	if _, _, err := h.tierWith(p.NewID); err == nil {
		return nil, &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("sandbox %s already exists on this host", p.NewID)}
	}
	if p.Egress == nil && p.Revision <= 0 {
		// Nothing said of its egress (an older control plane): its source's. A revision says there is none, as a boot's
		// does (bootEgress): the source may still have one that was removed since. Resolved here, for every tier, so the
		// fork's CA is made for what it inherits and its revision is ordered like a given one.
		if p.Egress, err = h.inheritedEgress(t, p.SandboxID); err != nil {
			return nil, err
		}
	}
	defer func() {
		if err != nil {
			h.unmade(p.NewID)
		}
	}()
	if err := h.orderNew(t, p.NewID, forkRevisionOf(p)); err != nil {
		return nil, err
	}
	h.takeEgress(p.NewID, p.Egress)
	h.requireSigningVersion(p.NewID, p.GitSigning, p.SigningVersion)
	// The fork gets its own CA: its parent's would let one sandbox's key be used for another's traffic.
	e, _, err := h.prepareEgress(name, p.NewID, p.Egress)
	if err != nil {
		return nil, err
	}
	p.Egress = e
	if err := h.bootsTrusting(t, name, p.SandboxID, p.NewID, e); err != nil {
		return nil, err
	}
	info, err := t.Fork(ctx, p)
	if err != nil {
		return nil, err
	}
	h.finishInGuest(p.NewID, 0)
	return info, nil
}

// deleteSandbox is sandbox.delete.
func (h *Host) deleteSandbox(ctx context.Context, p proto.DeleteParams) (any, error) {
	defer h.lifecycle.lock(p.SandboxID)()
	// Else what an upgrade left on the other tier would be the sandbox again.
	if err := h.endUpgrade(ctx, p.SandboxID); err != nil {
		return nil, err
	}
	t, name, err := h.tierOfNamed(p.SandboxID)
	if err == nil && p.Tier != "" && name != p.Tier {
		return nil, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no %s sandbox %s on this host", p.Tier, p.SandboxID)}
	}
	if err == nil {
		if err := h.refuseEarlierRun(t, p.SandboxID, p.Revision, "delete"); err != nil {
			return nil, err
		}
	}
	h.ended.add(p.Admission)
	if err == nil && (p.Admission != "" || p.Unnamed) {
		// What another attempt at making it made, perhaps while this waited for the lock: not what is to go.
		if made := admissionOf(t, p.SandboxID); made != "" && made != p.Admission {
			return nil, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("sandbox %s on this host was made for another placement", p.SandboxID)}
		}
	}
	if err != nil {
		// What a create that failed leaves until its VM has gone isn't said to be gone before.
		if mv, ok := h.tiers[microvm.Tier].(interface{ StillEnding(id string) error }); ok && p.Tier != isolate.Tier {
			if ending := mv.StillEnding(p.SandboxID); ending != nil {
				return nil, ending
			}
		}
		// A source's cleanup (exported, or of a tier) finds nothing of its own: an import under way here is a later
		// move's, left as it is. So does the delete of what one attempt made.
		if p.Exported != "" || p.Tier != "" || p.Admission != "" {
			return nil, err
		}
		// Only an import of it from another host under way here (a move rolled back): that ends, and the delete is done.
		if mover, ok := h.tiers[microvm.Tier].(SandboxMover); ok {
			if mover.(Tier).Delete(ctx, p.SandboxID) == nil {
				return done(nil)
			}
		}
		return nil, err
	}
	if err := removeSandbox(ctx, t, p); err != nil {
		return nil, err
	}
	h.forgetSandbox(p.SandboxID)
	return done(nil)
}

// removeSandbox deletes a sandbox from tier t. The isolate an upgrade to another host left goes as one upgraded here
// does, its snapshots kept; so does a microVM moved to another host.
func removeSandbox(ctx context.Context, t Tier, p proto.DeleteParams) error {
	if source, ok := t.(upgradeSource); ok && p.KeepSnapshots {
		return source.Dispose(p.SandboxID)
	}
	if moved, ok := t.(SandboxMover); ok && p.Exported != "" {
		return moved.DeleteExported(p.SandboxID, p.Exported)
	}
	if moved, ok := t.(SandboxMover); ok && p.KeepSnapshots {
		return moved.DeleteMoved(p.SandboxID)
	}
	return t.Delete(ctx, p.SandboxID)
}

// change makes a change to a sandbox on the host (set, under its lifecycle lock) and then, where that leaves its guest
// untold, takes step there, which only the answer waits for: onEvent hears first that the host has the change.
func (h *Host) change(ctx context.Context, sandboxID string, onEvent func(proto.Event), step guestStep, set func(t Tier, tier string) (untold bool, err error)) (any, error) {
	untold, err := func() (bool, error) {
		defer h.lifecycle.lock(sandboxID)()
		t, name, err := h.tierOfNamed(sandboxID)
		if err != nil {
			return false, err
		}
		return set(t, name)
	}()
	if err == nil && untold {
		if onEvent != nil {
			onEvent(proto.Event{Kind: proto.EventTaken})
		}
		err = h.inGuest(ctx, sandboxID, step)
	}
	return done(err)
}

// changeEgress is sandbox.egress. It is answered once the guest's programs trust its certificates: what is left then, its
// trust store built again, no request waits for, and the host sees to it (finishInGuest). Whose change has them installed
// makes no difference. A call that ends before then leaves the change, and its guest's trust, to be finished all the same.
func (h *Host) changeEgress(ctx context.Context, p proto.ResumeParams, onEvent func(proto.Event)) (any, error) {
	say, answered := untilAnswered(onEvent)
	defer answered()
	trusted, all, left := make(chan struct{}), make(chan error), make(chan struct{})
	defer close(left)
	go func() {
		_, err := h.change(ctx, p.SandboxID, say, h.trustStep(), func(t Tier, tier string) (bool, error) {
			untold, err := h.setEgress(t, tier, p)
			if err == nil && untold {
				h.awaitTrust(p.SandboxID, trusted)
			}
			return untold, err
		})
		h.stopAwaiting(p.SandboxID, trusted)
		select {
		case all <- err:
		case <-left:
			if err != nil {
				h.logf("sandbox %s: %v", p.SandboxID, err)
			}
		}
	}()
	select {
	case <-trusted:
		return done(nil)
	case err := <-all:
		return done(err)
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// untilAnswered is onEvent for a call whose work may go on past its answer: what say is given once answered has been
// called goes nowhere, as nothing of a call may follow its answer.
func untilAnswered(onEvent func(proto.Event)) (say func(proto.Event), answered func()) {
	var mu sync.Mutex
	over := onEvent == nil
	say = func(e proto.Event) {
		mu.Lock()
		defer mu.Unlock()
		if !over {
			onEvent(e)
		}
	}
	return say, func() {
		mu.Lock()
		defer mu.Unlock()
		over = true
	}
}

// changeEnv is sandbox.env.
func (h *Host) changeEnv(ctx context.Context, p proto.EnvParams, onEvent func(proto.Event)) (any, error) {
	if p.SandboxID == "" {
		return nil, invalid("sandbox.env needs sandboxId")
	}
	return h.change(ctx, p.SandboxID, onEvent, h.envStep(), func(t Tier, tier string) (bool, error) { return h.setEnv(ctx, t, tier, p) })
}

// changeSecrets is sandbox.secrets.
func (h *Host) changeSecrets(_ context.Context, p proto.SecretsParams) (any, error) {
	if p.SandboxID == "" {
		return nil, invalid("sandbox.secrets needs sandboxId")
	}
	// The placeholders stay the same, so nothing in the sandbox changes: the next request fetches the new values.
	if h.secrets != nil {
		h.secrets.Invalidate(p.SandboxID)
		h.secrets.Require(p.SandboxID, p.Version)
	}
	return struct{}{}, nil
}

// changeSigning is sandbox.signing.
func (h *Host) changeSigning(ctx context.Context, p proto.SigningParams, onEvent func(proto.Event)) (any, error) {
	if p.SandboxID == "" {
		return nil, invalid("sandbox.signing needs sandboxId")
	}
	return h.change(ctx, p.SandboxID, onEvent, h.signingStep(), func(t Tier, tier string) (bool, error) { return h.setSigning(t, tier, p) })
}

// forgetSandbox lets go of what the host keeps of a sandbox it has deleted: what forgetHeld does, and its egress
// revision floor.
func (h *Host) forgetSandbox(id string) {
	h.forgetHeld(id)
	h.forgetFloor(id)
}

// unmade lets go of what the host keeps of a sandbox whose create or fork failed, unless a tier has it all the same (its
// clean-up failed). Its floor stays, on disk where it could be written, so that an older attempt still on its way makes
// nothing: sweepFloors drops it once none can be. The caller holds the sandbox's lifecycle lock.
func (h *Host) unmade(id string) {
	if _, _, err := h.tierWith(id); err == nil {
		return
	}
	h.forgetHeld(id)
	h.floors.release(id)
}

// forgetHeld lets go of a sandbox's protected values, its signing key, its egress CA, its commands and what its guest was
// to be told.
func (h *Host) forgetHeld(id string) {
	h.cutInGuest(id)
	h.forgetUntold(id)
	h.undropped.Delete(id)
	h.forgetSecrets(id)
	h.forgetSigning(id)
	if h.cas != nil {
		_ = h.cas.Drop(id)
	}
	h.runs.forget(id)
}
