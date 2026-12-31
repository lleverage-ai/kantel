package microvm

import (
	"context"
	"os"
	"path/filepath"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Stop snapshots a running sandbox (memory too unless asked not to) and ends its VM. The snapshot is also kept as
// the sandbox's newest automatic snapshot.
func (m *Manager) Stop(ctx context.Context, p proto.StopParams) (proto.SnapshotInfo, error) {
	s, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	keepMemory := p.Memory == nil || *p.Memory
	if p.Export != "" {
		// A running sandbox's move's stop: only while its first copy is here, which its rollback deletes first.
		if !m.exportWhole(p.SandboxID, p.Export) {
			return proto.SnapshotInfo{}, conflict("sandbox %s's move %s was undone here", s.meta.ID, p.Export)
		}
		if s.meta.State == proto.StateStopped && p.SnapshotID == "" {
			// Stopped by it already (a move sent again): done, its memory let go as it asked.
			if !keepMemory {
				if err := m.letMemoryGo(s); err != nil {
					return proto.SnapshotInfo{}, err
				}
			}
			return proto.SnapshotInfo{SandboxID: s.meta.ID, Kind: "auto", Tier: Tier}, nil
		}
	}
	if s.meta.State == proto.StateStopped && p.SnapshotID != "" {
		return m.stopStopped(s, p, keepMemory)
	}
	if s.meta.State != proto.StateRunning || s.machine == nil {
		return proto.SnapshotInfo{}, conflict("sandbox %s is %s, not running", s.meta.ID, s.meta.State)
	}
	t := timings{}
	start := time.Now()
	defer func() { m.log.Debug("stop", "sandbox", s.meta.ID, "timings", t) }()
	if s.unresponsive == "" {
		// Bounded: a guest that doesn't answer is stopped without its sync, as a crash would leave its disk.
		sctx, cancel := context.WithTimeout(ctx, stopSyncTimeout)
		_ = s.guest.Sync(sctx)
		cancel()
	}
	if s.unresponsive != "" {
		s.setUnresponsive("")
	}
	t.step("sync", &start)
	s.guest.Close()
	// Its balloon given back first, so its memory isn't saved inflated.
	s.endReclaimLocked()
	machine := s.machine
	memory, err := m.suspend(ctx, s, keepMemory, t, &start)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	s.machine = nil
	machine.Kill()
	if mt := m.mountsOf(s); mt != nil {
		mt.Close()
	}
	m.closeSigning(s)
	t.step("kill", &start)
	dropMemory(s.vmDir())
	keepMemory = memory != nil && memory.place()
	m.dropLink(s)
	s.meta.State = proto.StateStopped
	// A bundle it was still waiting for is waited for again by its next start, which reserves it again.
	m.releaseBundles(s, nil)
	s.meta.Memory = keepMemory
	if keepMemory {
		s.suspends++
	}
	s.meta.Pid = 0
	s.meta.Error = ""
	if err := m.writeMeta(s); err != nil {
		return proto.SnapshotInfo{}, err
	}
	m.emit(s)
	snap := proto.SnapshotInfo{ID: p.SnapshotID, SandboxID: s.meta.ID, Kind: "auto", CreatedAt: time.Now().UnixMilli(), Memory: keepMemory, Tier: Tier}
	if p.SnapshotID != "" {
		// An error, not a stop answered without its snapshot: the control plane records the snapshot a stop answers
		// as the sandbox's newest. The sandbox is stopped all the same, its disk and memory kept.
		if err := m.saveSnapshot(s, &snap, true); err != nil {
			return snap, err
		}
		t.step("save", &start)
		m.pruneAuto(s.meta.ID)
		t.step("prune", &start)
	}
	return snap, nil
}

// stopStopped is Stop of a sandbox stopped already (its VM exited or was reset, or an earlier stop the control plane
// never heard back from): the stop is done, and answers a snapshot of its disk as it is, so a sandbox the control plane
// has in error can be stopped rather than refused. One paused with its memory and now stopped without it lets that
// memory go, so its next start boots from its disk, as the stop said. Called with s.mu held.
func (m *Manager) stopStopped(s *sandbox, p proto.StopParams, keepMemory bool) (proto.SnapshotInfo, error) {
	if !keepMemory {
		if err := m.letMemoryGo(s); err != nil {
			return proto.SnapshotInfo{}, err
		}
	}
	snap := proto.SnapshotInfo{ID: p.SnapshotID, SandboxID: s.meta.ID, Kind: "auto", CreatedAt: time.Now().UnixMilli(), Memory: keepMemory && s.meta.Memory, Tier: Tier}
	if err := m.saveSnapshot(s, &snap, true); err != nil {
		return snap, err
	}
	m.pruneAuto(s.meta.ID)
	return snap, nil
}

// dropMemory removes the memory a VM in vm was stopped with, if it was.
func dropMemory(vm string) {
	_ = os.Remove(filepath.Join(vm, "state"))
	_ = os.Remove(filepath.Join(vm, "mem"))
}

// letMemoryGo drops the memory a stopped sandbox keeps, so its next start boots from its disk. Called with s.mu held.
func (m *Manager) letMemoryGo(s *sandbox) error {
	if !s.meta.Memory {
		return nil
	}
	dropMemory(s.vmDir())
	s.meta.Memory = false
	return m.writeMeta(s)
}

// stoppedMemory is a paused VM's memory and state as its stop wrote them, not yet the sandbox's: place makes them so
// once the VM is gone.
type stoppedMemory struct {
	vm string
	// beside is where memory written to the disk is, beside the sandbox's old one; "" for memory in the spool, which
	// spooled places.
	beside  string
	spooled func(ok bool) error
}

// place puts the memory where the sandbox's next start finds it, and says whether it did.
func (sm *stoppedMemory) place() bool {
	_ = os.Rename(filepath.Join(sm.vm, "state.new"), filepath.Join(sm.vm, "state"))
	if sm.beside != "" {
		_ = os.Rename(sm.beside, filepath.Join(sm.vm, "mem"))
		return true
	}
	return sm.spooled(true) == nil
}

// suspend pauses a sandbox's VM for its stop and, with keepMemory, writes its memory: nil when it is to be stopped cold,
// as asked or because its VM won't pause, or won't resume after its snapshot failed. An error is that snapshot's, with
// the VM running on. Called with s.mu held.
func (m *Manager) suspend(ctx context.Context, s *sandbox, keepMemory bool, t timings, since *time.Time) (*stoppedMemory, error) {
	machine, vm := s.machine, s.vmDir()
	if err := machine.Pause(ctx); err != nil {
		// Its Firecracker doesn't answer (its API socket refused after a reconnect, say): stopped cold, its disk as a
		// crash would leave it and its memory lost, rather than left running with the stop failed.
		m.log.Warn("couldn't pause a sandbox's VM for its stop; stopping it cold", "sandbox", s.meta.ID, "error", err)
		keepMemory = false
	}
	t.step("pause", since)
	if !keepMemory {
		return nil, nil
	}
	memory := &stoppedMemory{vm: vm}
	write, done := m.memFile(s.meta.Size, filepath.Join(vm, "mem"))
	memory.spooled = done
	if write == filepath.Join(vm, "mem") {
		// On disk: written beside the old one, renamed over it once the VM is gone.
		memory.beside = filepath.Join(vm, "mem.new")
		write = memory.beside
	}
	err := machine.Snapshot(ctx, filepath.Join(vm, "state.new"), write)
	if err == nil {
		t.step("snapshot", since)
		return memory, nil
	}
	_ = done(false)
	_ = os.Remove(filepath.Join(vm, "state.new"))
	_ = os.Remove(filepath.Join(vm, "mem.new"))
	// Resumed on a context of its own: the call's may be what ended the snapshot. A VM that won't resume isn't left
	// paused and said to run: it is stopped cold, as one that won't pause is.
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), stopResumeTimeout)
	rerr := machine.Resume(rctx)
	cancel()
	if rerr == nil {
		return nil, err
	}
	m.log.Warn("a sandbox's VM won't resume after its stop's snapshot failed; stopping it cold", "sandbox", s.meta.ID, "snapshot", err, "error", rerr)
	return nil, nil
}
