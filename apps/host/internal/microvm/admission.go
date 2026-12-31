package microvm

import (
	"fmt"
	"path/filepath"
	"slices"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/memplan"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// admit refuses (ErrCapacity) a machine of size that the budget hasn't room for beside what the tier holds
// (heldLocked). Called with m.mu held: what it admits is registered or held before the lock goes, so two never share
// the same room.
//
// With AdmitMemory (memory over-commit on), memory is admitted by what the machine's VMs use (memplan.Plan.Check)
// instead of by what they were given; the disk as before.
func (m *Manager) admit(size proto.Size, what string, vm memplan.VM) error {
	if m.cfg.Budget == nil {
		return nil
	}
	memory, disk := m.cfg.Budget()
	used, held := m.heldLocked()
	if m.cfg.AdmitMemory != nil {
		if disk-held < int64(size.DiskGiB) {
			return &proto.Error{Code: proto.ErrCapacity, Message: fmt.Sprintf("this host hasn't %d GiB of disk free for a %s now", size.DiskGiB, what)}
		}
		if err := m.cfg.AdmitMemory(vm, m.heldVMsLocked()); err != nil {
			return &proto.Error{Code: proto.ErrCapacity, Message: fmt.Sprintf("no room for a %s of %d MiB: %v", what, size.MemoryMiB, err)}
		}
		return nil
	}
	if memory-used < int64(size.MemoryMiB) || disk-held < int64(size.DiskGiB) {
		return &proto.Error{Code: proto.ErrCapacity, Message: fmt.Sprintf("this host hasn't %d MiB and %d GiB free for a %s now", size.MemoryMiB, size.DiskGiB, what)}
	}
	return nil
}

// register adds a new sandbox of machine size, once admitted: from then on Usage counts it.
func (m *Manager) register(s *sandbox, size proto.Size) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.sandboxes[s.meta.ID]; ok {
		return conflict("sandbox %s already exists on this host", s.meta.ID)
	}
	if err := m.admit(size, "sandbox", memplan.VM{ID: s.meta.ID, SizeMiB: int64(size.MemoryMiB)}); err != nil {
		return err
	}
	m.sandboxes[s.meta.ID] = s
	return nil
}

func (m *Manager) unregister(id string) {
	m.mu.Lock()
	delete(m.sandboxes, id)
	m.mu.Unlock()
}

// holdBuild admits a template build of machine size and holds its memory and disk, by its snapshot ID, until release.
// One of a snapshot already building (its control plane gave up waiting, and tries again) waits for that one: its
// next try takes the result kept.
func (m *Manager) holdBuild(id string, size proto.Size) (release func(), err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.builds[id]; ok {
		return nil, &proto.Error{Code: proto.ErrCapacity, Message: fmt.Sprintf("template snapshot %s is building already", id)}
	}
	if err := m.admit(size, "template build", memplan.VM{SizeMiB: int64(size.MemoryMiB), Full: true}); err != nil {
		return nil, err
	}
	if m.builds == nil {
		m.builds = map[string]proto.Size{}
	}
	m.builds[id] = size
	return func() {
		m.mu.Lock()
		delete(m.builds, id)
		m.mu.Unlock()
	}, nil
}

// holdOwnBuild admits one of the tier's own background template builds, of shape sh, and holds the memory and disk its
// machine boots with until release, which its builder calls once the machine has exited (buildTemplate waits for it):
// a create, a resume or another build can't take that room meanwhile. A shared template's hotplug range takes no
// memory until a sandbox restored from it is given some.
func (m *Manager) holdOwnBuild(sh shape) (release func(), err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.admit(sh.Size, "template build", memplan.VM{SizeMiB: int64(sh.Size.MemoryMiB), Full: true}); err != nil {
		return nil, err
	}
	if m.ownBuilds == nil {
		m.ownBuilds = map[int]proto.Size{}
	}
	m.ownBuildSeq++
	id := m.ownBuildSeq
	m.ownBuilds[id] = sh.Size
	return func() {
		m.mu.Lock()
		delete(m.ownBuilds, id)
		m.mu.Unlock()
	}, nil
}

// holdResume admits a stopped sandbox of machine size to start again (Resume, a start or a resume) and holds its
// memory, and the room its disk may still grow into, until release: from then on a create or a build can't take the
// room the sandbox left when it stopped. Called with s.mu held.
func (m *Manager) holdResume(s *sandbox, size proto.Size) (release func(), err error) {
	id := s.meta.ID
	need := size
	// Its disk is on the host already, and the free disk the budget reports leaves out what it uses.
	need.DiskGiB = max(0, size.DiskGiB-int(diskUsage(filepath.Join(s.vmDir(), fc.DiskFile))>>30))
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.admit(need, "sandbox to start", memplan.VM{ID: id, SizeMiB: int64(need.MemoryMiB)}); err != nil {
		return nil, err
	}
	if m.resuming == nil {
		m.resuming = map[string]proto.Size{}
	}
	m.resuming[id] = need
	return func() {
		m.mu.Lock()
		delete(m.resuming, id)
		m.mu.Unlock()
	}, nil
}

// heldLocked is what the tier's machines hold against its budget: the memory of the sandboxes starting, resuming or
// running and of the template builds; and the disk of the work under way, whose files are still being written: the
// creates starting, the resumes and the builds. Called with m.mu held.
func (m *Manager) heldLocked() (memoryMiB, diskGiB int64) {
	memoryMiB = m.sandboxMemoryLocked()
	for _, s := range m.sandboxes {
		if s.meta.State != proto.StateStarting {
			continue
		}
		if size, err := m.size(s.meta.Size); err == nil {
			diskGiB += int64(size.DiskGiB)
		}
	}
	for _, resume := range m.resuming {
		diskGiB += int64(resume.DiskGiB)
	}
	for _, build := range m.builds {
		memoryMiB += int64(build.MemoryMiB)
		diskGiB += int64(build.DiskGiB)
	}
	for _, build := range m.ownBuilds {
		memoryMiB += int64(build.MemoryMiB)
		diskGiB += int64(build.DiskGiB)
	}
	return memoryMiB, diskGiB
}

// sandboxMemoryLocked is the memory of the sandboxes starting, resuming or running. Called with m.mu held.
func (m *Manager) sandboxMemoryLocked() (memoryMiB int64) {
	for _, resume := range m.resuming {
		memoryMiB += int64(resume.MemoryMiB)
	}
	for _, s := range m.sandboxes {
		if s.meta.State != proto.StateRunning && s.meta.State != proto.StateStarting {
			continue
		}
		if size, err := m.size(s.meta.Size); err == nil {
			memoryMiB += int64(size.MemoryMiB)
		}
	}
	return memoryMiB
}

// TemplateBuilds are the template builds admitted and not yet ended (their snapshot IDs), and the memory and disk
// their machines hold.
func (m *Manager) TemplateBuilds() (ids []string, memoryMiB, diskGiB int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, size := range m.builds {
		ids = append(ids, id)
		memoryMiB += int64(size.MemoryMiB)
		diskGiB += int64(size.DiskGiB)
	}
	for _, size := range m.ownBuilds {
		memoryMiB += int64(size.MemoryMiB)
		diskGiB += int64(size.DiskGiB)
	}
	slices.Sort(ids)
	return ids, memoryMiB, diskGiB
}

// Usage is the memory the tier's running sandboxes were given, and how many run and are stopped.
func (m *Manager) Usage() (memoryMiB int64, running int, stopped int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, s := range m.sandboxes {
		switch s.meta.State {
		case proto.StateRunning, proto.StateStarting:
			running++
		case proto.StateStopped:
			stopped++
		}
	}
	return m.sandboxMemoryLocked(), running, stopped
}
