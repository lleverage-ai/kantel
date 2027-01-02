package microvm

import (
	"context"
	"os"
	"path/filepath"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Stop snapshots a running sandbox (memory too unless asked not to) and ends its VM. The snapshot is also kept as
// the sandbox's newest automatic snapshot. An error once the VM is down, whatever failed, is a proto.StoppedError. One whose
// VM is killed and hasn't gone is an unavailable error, and no stop yet: it is stopping until the VM has gone, and then
// stopped as asked, its memory kept where it was to be.
func (m *Manager) Stop(ctx context.Context, p proto.StopParams) (_ proto.SnapshotInfo, err error) {
	s, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// One rule for every way it can fail: a sandbox that no longer runs is said not to, with the memory it has.
	defer func() {
		if err != nil && s.meta.State == proto.StateStopped {
			err = &proto.StoppedError{Err: err, Memory: s.meta.Memory}
		}
	}()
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
	if err := m.stillEnding(s.vmDir()); err != nil {
		return proto.SnapshotInfo{}, err
	}
	if s.meta.State != proto.StateRunning || s.machine == nil {
		return proto.SnapshotInfo{}, conflict("sandbox %s is %s, not running", s.meta.ID, s.meta.State)
	}
	t := timings{}
	start := time.Now()
	defer func() { m.log.Debug("stop", "sandbox", s.meta.ID, "timings", t) }()
	if s.unresponsive == "" && s.killed != s.machine {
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
	s.meta.Error = ""
	// Where it hasn't gone, no snapshot is made: the stop sent again takes one of the sandbox stopped since.
	if err := m.stoppedOnceGone(s, func() { m.keepStopped(s, memory) }); err != nil {
		return proto.SnapshotInfo{}, err
	}
	err = m.writeMeta(s)
	m.emit(s)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	snap, err := m.stopSnapshot(s, p.SnapshotID)
	t.step("save", &start)
	return snap, err
}

// keepStopped gives back what the host has for a stopped sandbox's VM, which has gone, and keeps the memory it was stopped
// with (nil: none). Called with s.mu held.
func (m *Manager) keepStopped(s *sandbox, memory *stoppedMemory) {
	dropMemory(s.vmDir())
	s.meta.Memory = memory != nil
	if s.meta.Memory {
		if err := memory.place(); err != nil {
			m.log.Error("a stopped sandbox's memory couldn't be kept", "sandbox", s.meta.ID, "error", err)
			s.meta.Memory = false
		}
	}
	m.dropLink(s)
	// A bundle it was still waiting for is waited for again by its next start, which reserves it again.
	m.releaseBundles(s, nil)
	if s.meta.Memory {
		s.suspends++
	}
}

// stopSnapshot is a stop's answer once the VM is down: a snapshot of the disk as id, the sandbox's newest automatic one,
// or none without an id. MemoryKept says where the sandbox keeps memory the snapshot couldn't hold too.
// One that can't be saved is an error, not a stop answered without its snapshot: the control plane records the snapshot
// a stop answers as the sandbox's newest. Called with s.mu held.
func (m *Manager) stopSnapshot(s *sandbox, id string) (proto.SnapshotInfo, error) {
	snap := proto.SnapshotInfo{ID: id, SandboxID: s.meta.ID, Kind: "auto", CreatedAt: time.Now().UnixMilli(), Memory: s.meta.Memory, Tier: Tier}
	if id == "" {
		return snap, nil
	}
	if err := m.saveSnapshot(s, &snap, true); err != nil {
		return snap, err
	}
	m.pruneAuto(s.meta.ID)
	snap.MemoryKept = s.meta.Memory && !snap.Memory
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
	return m.stopSnapshot(s, p.SnapshotID)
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

// place puts the memory where the sandbox's next start finds it: both of its files, or, with an error, neither.
func (sm *stoppedMemory) place() error {
	err := os.Rename(filepath.Join(sm.vm, "state.new"), filepath.Join(sm.vm, "state"))
	if err == nil {
		if sm.beside != "" {
			err = os.Rename(sm.beside, filepath.Join(sm.vm, "mem"))
		} else {
			err = sm.spooled(true)
		}
	}
	if err != nil {
		sm.discard()
		dropMemory(sm.vm)
	}
	return err
}

// discard takes away what has been written of the memory, and gives back its room in the spool.
func (sm *stoppedMemory) discard() {
	_ = sm.spooled(false)
	_ = os.Remove(filepath.Join(sm.vm, "state.new"))
	_ = os.Remove(filepath.Join(sm.vm, "mem.new"))
}

// suspend pauses a sandbox's VM for its stop and, with keepMemory, writes its memory: nil when it is to be stopped cold,
// as asked or because its VM won't pause, was killed, or won't resume after its snapshot failed. An error is that
// snapshot's, with the VM running on. Called with s.mu held.
func (m *Manager) suspend(ctx context.Context, s *sandbox, keepMemory bool, t timings, since *time.Time) (*stoppedMemory, error) {
	machine, vm := s.machine, s.vmDir()
	if s.killed == machine {
		// Killed by the host already, and on its way out: it pauses no more, and may never say so.
		return nil, nil
	}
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
	memory.discard()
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
