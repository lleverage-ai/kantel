package microvm

import (
	"context"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Fork makes a new sandbox from the source's current state: a running source is snapshotted live (paused for the
// snapshot only, which forks asked for together share: captures), a stopped one forks from its newest snapshot, but for
// a fork asked for of it as it runs (Live), which is refused.
//
// A live fork's snapshot is its forks' alone: the control plane is never told its ID, so nothing restores it again.
// Unless KeepForkSnapshots is set, it is deleted once the last of them has started, so it neither takes the source's disk
// space nor counts among its automatic snapshots (pruneAuto would drop the memory of the one before it). A fork with one
// to itself takes its disk (a rename, not a second copy of a disk that can be tens of gigabytes).
func (m *Manager) Fork(ctx context.Context, p proto.ForkParams) (proto.SandboxInfo, error) {
	src, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	began := time.Now()
	of := p.SandboxID
	if m.cfg.KeepForkSnapshots {
		// Each fork's own is kept in the source's history, so none is shared.
		of = p.NewID
	}
	c, err := m.captures.join(ctx, of, func(ctx context.Context, c *capture, begin func()) error {
		return m.capture(ctx, src, p.SnapshotID, c, begin)
	}, m.dropCapture)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	defer m.captures.leave(c, m.dropCapture)
	if p.Live && !c.live {
		return proto.SandboxInfo{}, conflict("sandbox %s stopped before it could be forked as it ran; fork it again", p.SandboxID)
	}
	t := c.steps()
	from := &c.source
	env := from.Env
	if p.Env != nil {
		// The fork's own: its protected placeholders aren't its source's.
		env = p.Env
	}
	params := proto.CreateParams{SandboxID: p.NewID, Admission: p.Admission, Size: from.Size, From: c.from, Env: env, SSHAuthorizedKeys: from.SSHKeys, Egress: p.Egress, Owner: from.Owner, Mounts: from.Mounts}
	if params.Egress == nil {
		params.Egress = from.Egress
	}
	params.GitSigning = nextGitSigning(from.GitSigning, p.GitSigning, p.ClearGitSigning)
	if p.ClearGitSigning || p.GitSigning != nil {
		params.SigningVersion = signingVersionOf(params.GitSigning, p.SigningVersion)
	} else {
		params.SigningVersion = signingVersionOf(from.GitSigning, from.SigningVersion)
	}
	start := time.Now()
	if !c.own {
		m.pruneAuto(from.ID)
		t.step("prune", &start)
	}
	info, err := m.create(ctx, params, c.own && c.forks == 1)
	if err == nil && c.spooled != "" {
		// Its machine has the memory file open (and mapped), so it keeps it when the snapshot goes.
		m.keepMapped(p.NewID, c.spooled)
	}
	if err != nil {
		return info, err
	}
	for k, v := range info.Timings {
		t["clone."+k] = v
	}
	t["total"] = float64(time.Since(began).Microseconds()) / 1000
	info.Timings = t
	if info.Phases != nil {
		// The whole fork: its own create, and before it the source's live snapshot.
		ph := *info.Phases
		ph.SnapshotMs, ph.TotalMs = c.ms, t["total"]
		info.Phases = &ph
	}
	info.Source = "fork"
	// At info: the control plane keeps no host timings, so a host's log is where a slow fork can be taken apart.
	m.log.Info("fork", "sandbox", p.NewID, "from", p.SandboxID, "size", from.Size, "together", c.forks, "timings", t)
	return info, nil
}

// capture takes what c's forks are made from: a running source's live snapshot, calling begin before the source is
// paused, or a stopped one's newest snapshot.
func (m *Manager) capture(ctx context.Context, src *sandbox, snapshotID string, c *capture, begin func()) error {
	src.mu.Lock()
	defer src.mu.Unlock()
	switch src.meta.State {
	case proto.StateRunning:
		if snapshotID == "" {
			return &proto.Error{Code: proto.ErrInvalid, Message: "forking a running sandbox needs snapshotId"}
		}
		start := time.Now()
		snap := proto.SnapshotInfo{ID: snapshotID, SandboxID: src.meta.ID, Kind: "auto", CreatedAt: start.UnixMilli(), Memory: true, Tier: Tier}
		c.timings, c.own, c.live = timings{}, !m.cfg.KeepForkSnapshots, true
		spooled, err := m.liveSnapshot(ctx, src, &snap, c.timings, c.own, begin, nil)
		if err != nil {
			return err
		}
		c.from, c.spooled, c.ms = snap.ID, spooled, msSince(start)
	case proto.StateStopped:
		if c.from = m.latestSnapshot(src.meta.ID); c.from == "" {
			return conflict("sandbox %s has no snapshot to fork", src.meta.ID)
		}
	default:
		return conflict("sandbox %s is %s", src.meta.ID, src.meta.State)
	}
	c.source = src.meta
	return nil
}

// dropCapture deletes a live capture's snapshot once its last fork has started or failed. Its memory, in RAM, was never
// queued for the disk: it goes too, unless a fork that started maps it (keepMapped).
func (m *Manager) dropCapture(c *capture) {
	if !c.own {
		return
	}
	if err := m.DeleteSnapshot(c.from); err != nil {
		m.log.Warn("deleting a live fork's snapshot", "snapshot", c.from, "error", err)
	}
	if c.spooled != "" {
		m.spool.letGo(c.spooled)
	}
}

// keepMapped keeps a running fork's spooled memory file, and the spool's charge for it, until its machine exits: its
// Firecracker maps the file, so the RAM is in use until then whether or not the file is deleted. After a daemon
// restart, adoptMappedMemory finds it again in the machine's mappings.
func (m *Manager) keepMapped(id, spooled string) {
	if s, err := m.get(id); err == nil {
		s.mu.Lock()
		machine := s.machine
		s.mu.Unlock()
		if machine != nil {
			m.holdUntilExit(spooled, machine)
		}
	}
}

// holdUntilExit holds spooled memory for each of the machines that map it until that one has exited, however it ends. All
// are held before any is let go of, as one may have exited already.
func (m *Manager) holdUntilExit(spooled string, machines ...*fc.Machine) {
	for range machines {
		m.spool.hold(spooled)
	}
	for _, machine := range machines {
		go func() {
			<-machine.Done()
			m.spool.letGo(spooled)
		}()
	}
}
