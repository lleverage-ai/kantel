package microvm

import (
	"context"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Fork makes a new sandbox from the source's current state: a running source is snapshotted live (paused for the
// snapshot only), a stopped one forks from its newest snapshot.
//
// A live fork's snapshot is the fork's alone: the control plane is never told its ID, so nothing restores it again.
// Unless KeepForkSnapshots is set, the fork takes its disk (a rename, not a second copy of a disk that can be tens of
// gigabytes) and the snapshot is deleted once the fork has started, so it neither takes the source's disk space nor
// counts among its automatic snapshots (pruneAuto would drop the memory of the one before it).
func (m *Manager) Fork(ctx context.Context, p proto.ForkParams) (proto.SandboxInfo, error) {
	src, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	t := timings{}
	start := time.Now()
	began := start
	var snapID, spooled string
	var snapshotMs float64
	live := false
	src.mu.Lock()
	switch src.meta.State {
	case proto.StateRunning:
		if p.SnapshotID == "" {
			src.mu.Unlock()
			return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrInvalid, Message: "forking a running sandbox needs snapshotId"}
		}
		snap := proto.SnapshotInfo{ID: p.SnapshotID, SandboxID: src.meta.ID, Kind: "auto", CreatedAt: time.Now().UnixMilli(), Memory: true, Tier: Tier}
		var err error
		snapAt := time.Now()
		if spooled, err = m.liveSnapshot(ctx, src, &snap, t, !m.cfg.KeepForkSnapshots, nil); err != nil {
			src.mu.Unlock()
			return proto.SandboxInfo{}, err
		}
		snapshotMs = msSince(snapAt)
		snapID, live = snap.ID, true
	case proto.StateStopped:
		latest := m.latestSnapshot(src.meta.ID)
		if latest == "" {
			src.mu.Unlock()
			return proto.SandboxInfo{}, conflict("sandbox %s has no snapshot to fork", src.meta.ID)
		}
		snapID = latest
	default:
		src.mu.Unlock()
		return proto.SandboxInfo{}, conflict("sandbox %s is %s", src.meta.ID, src.meta.State)
	}
	env := src.meta.Env
	if p.Env != nil {
		// The fork's own: its protected placeholders aren't its source's.
		env = p.Env
	}
	params := proto.CreateParams{SandboxID: p.NewID, Admission: p.Admission, Size: src.meta.Size, From: snapID, Env: env, SSHAuthorizedKeys: src.meta.SSHKeys, Egress: p.Egress, Owner: src.meta.Owner, Mounts: src.meta.Mounts}
	if params.Egress == nil {
		params.Egress = src.meta.Egress
	}
	params.GitSigning = nextGitSigning(src.meta.GitSigning, p.GitSigning, p.ClearGitSigning)
	if p.ClearGitSigning || p.GitSigning != nil {
		params.SigningVersion = signingVersionOf(params.GitSigning, p.SigningVersion)
	} else {
		params.SigningVersion = src.signingVersion()
	}
	src.mu.Unlock()
	start = time.Now()
	takeDisk := live && !m.cfg.KeepForkSnapshots
	if !takeDisk {
		m.pruneAuto(src.meta.ID)
		t.step("prune", &start)
	}
	info, err := m.create(ctx, params, takeDisk)
	if takeDisk {
		// Started or not, it has no disk now. The fork's machine has the memory file open (and mapped), so it keeps it.
		if derr := m.DeleteSnapshot(snapID); derr != nil {
			m.log.Warn("deleting a live fork's snapshot", "snapshot", snapID, "error", derr)
		}
		// Its memory, in RAM, was never queued for the disk. A fork that started maps it, which keeps the RAM in use until
		// its machine exits, so the spool counts it until then.
		if spooled != "" {
			if err != nil {
				m.spool.cancel(spooled)
			} else {
				m.keepMapped(p.NewID, spooled)
			}
		}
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
		ph.SnapshotMs, ph.TotalMs = snapshotMs, t["total"]
		info.Phases = &ph
	}
	info.Source = "fork"
	// At info: the control plane keeps no host timings, so a host's log is where a slow fork can be taken apart.
	m.log.Info("fork", "sandbox", p.NewID, "from", p.SandboxID, "size", src.meta.Size, "timings", t)
	return info, nil
}

// keepMapped keeps a running fork's spooled memory file, and the spool's charge for it, until its machine exits: its
// Firecracker maps the file, so the RAM is in use until then whether or not the file is deleted. After a daemon
// restart, adoptMappedMemory finds it again in the machine's mappings.
func (m *Manager) keepMapped(id, spooled string) {
	var machine *fc.Machine
	if s, err := m.get(id); err == nil {
		s.mu.Lock()
		machine = s.machine
		s.mu.Unlock()
	}
	if machine == nil {
		m.spool.cancel(spooled)
		return
	}
	m.releaseOnExit(machine, spooled)
}

// releaseOnExit gives back a fork's spooled memory once its machine has exited, however it ends.
func (m *Manager) releaseOnExit(machine *fc.Machine, spooled string) {
	go func() {
		<-machine.Done()
		m.spool.cancel(spooled)
	}()
}
