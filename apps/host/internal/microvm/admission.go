package microvm

import (
	"fmt"
	"path/filepath"
	"slices"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/memplan"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// heldMachines are the machines the tier has admitted beside its sandboxes running or starting, with what each holds.
// Guarded by Manager.mu, with sandboxes, so a create and a build are admitted one at a time against what both hold.
type heldMachines struct {
	// builds are the template builds admitted and not yet ended, by snapshot ID, with their machines.
	builds map[string]proto.Size
	// resuming are the stopped sandboxes admitted to start again (Resume) and not yet running, by ID, with the memory
	// and disk each holds meanwhile (holdResume).
	resuming map[string]proto.Size
	// ownBuilds are the tier's own background template builds (a shared template's, or a template's rebuild on new
	// images) admitted and not yet ended, with their machines (holdOwnBuild): held as builds are, but no control plane
	// asked for them, so TemplateBuilds counts them without naming them. ownBuildSeq names them.
	ownBuilds   map[int]proto.Size
	ownBuildSeq int
}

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

// register adds a new sandbox of machine size, once admitted: from then on Usage counts it. Refused where the host holds
// one of its ID whose record it couldn't read (Unread): a create is made over what is in its directory, and one that
// fails removes it.
func (m *Manager) register(s *sandbox, size proto.Size) error {
	if err := m.stillEnding(s.vmDir()); err != nil {
		return err
	}
	if err := m.Unread(s.meta.ID); err != nil {
		return err
	}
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
	if _, ok := m.held.builds[id]; ok {
		return nil, &proto.Error{Code: proto.ErrCapacity, Message: fmt.Sprintf("template snapshot %s is building already", id)}
	}
	if err := m.admit(size, "template build", memplan.VM{SizeMiB: int64(size.MemoryMiB), Full: true}); err != nil {
		return nil, err
	}
	if m.held.builds == nil {
		m.held.builds = map[string]proto.Size{}
	}
	m.held.builds[id] = size
	return func() {
		m.mu.Lock()
		delete(m.held.builds, id)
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
	if m.held.ownBuilds == nil {
		m.held.ownBuilds = map[int]proto.Size{}
	}
	m.held.ownBuildSeq++
	id := m.held.ownBuildSeq
	m.held.ownBuilds[id] = sh.Size
	return func() {
		m.mu.Lock()
		delete(m.held.ownBuilds, id)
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
	if m.held.resuming == nil {
		m.held.resuming = map[string]proto.Size{}
	}
	m.held.resuming[id] = need
	return func() {
		m.mu.Lock()
		delete(m.held.resuming, id)
		m.mu.Unlock()
	}, nil
}

// stillEnding refuses what would be made in the VM directory vm, or done with what is there, while the VM that ran there,
// killed, hasn't gone: it may still write its disk.
func (m *Manager) stillEnding(vm string) error {
	if !m.ending.Has(vm) {
		return nil
	}
	return errStillEnding
}

// StillEnding is an unavailable error while the VM of a sandbox of this ID, or of a create of it that failed, was killed and
// hasn't gone.
func (m *Manager) StillEnding(id string) error {
	if !validID(id) {
		return nil
	}
	return m.stillEnding(filepath.Join(m.cfg.Root, "sandboxes", id, "vm"))
}

// errStillEnding is unavailable, after which Kantel still owes the sandbox its delete, and sends it again.
var errStillEnding = &proto.Error{Code: proto.ErrUnavailable, Message: "its VM was killed and hasn't gone yet; try again once it has"}

// onceGone runs then once the VM killed in the VM directory vm has gone: now, where none is ending there.
func (m *Manager) onceGone(vm string, then func()) {
	if !m.ending.Follow(vm, then) {
		then()
	}
}

// stoppedOnceGone has a sandbox whose VM was killed be stopped, and then give back what the VM had, once that has gone: now,
// for the caller to record, or, with an error, whenever it does, recorded and said then. Until then it is stopping, which
// refuses all that needs it running or stopped. Called with s.mu held, as then is.
func (m *Manager) stoppedOnceGone(s *sandbox, then func()) error {
	stopped := func() {
		s.meta.State, s.meta.Pid = proto.StateStopped, 0
		then()
	}
	record := func() {
		if err := m.writeMeta(s); err != nil {
			m.log.Warn("recording a sandbox whose VM was killed", "sandbox", s.meta.ID, "state", s.meta.State, "error", err)
		}
		m.emit(s)
	}
	later := m.ending.Follow(s.vmDir(), func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		stopped()
		record()
	})
	if !later {
		stopped()
		return nil
	}
	// Written too: a restart of the host then ends the VM rather than take it on as running.
	s.meta.State = proto.StateStopping
	record()
	return errStillEnding
}

// heldLocked is what the tier's machines hold against its budget: the memory of the sandboxes starting, resuming or
// running, of the VMs killed that haven't gone, and of the template builds; and the disk of the work under way, whose files are still being written: the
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
	for _, resume := range m.held.resuming {
		diskGiB += int64(resume.DiskGiB)
	}
	for _, build := range m.held.builds {
		memoryMiB += int64(build.MemoryMiB)
		diskGiB += int64(build.DiskGiB)
	}
	for _, build := range m.held.ownBuilds {
		memoryMiB += int64(build.MemoryMiB)
		diskGiB += int64(build.DiskGiB)
	}
	return memoryMiB, diskGiB
}

// sandboxMemoryLocked is the memory of the sandboxes starting, resuming or running, and of the VMs killed that haven't gone.
// One of those whose sandbox or build still waits for it is counted twice until it has: too much, for a while, and never
// too little. Called with m.mu held.
func (m *Manager) sandboxMemoryLocked() (memoryMiB int64) {
	memoryMiB = m.ending.MemoryMiB()
	for _, resume := range m.held.resuming {
		memoryMiB += int64(resume.MemoryMiB)
	}
	for _, s := range m.sandboxes {
		if !m.holdsLocked(s) {
			continue
		}
		if size, err := m.size(s.meta.Size); err == nil {
			memoryMiB += int64(size.MemoryMiB)
		}
	}
	return memoryMiB
}

// holdsLocked says a sandbox's machine holds memory of its own: it is starting or running, and isn't counted among the
// resuming, as one is until its start ends, though its record says it runs from before its machine does. Called with m.mu
// held.
func (m *Manager) holdsLocked(s *sandbox) bool {
	if _, resuming := m.held.resuming[s.meta.ID]; resuming {
		return false
	}
	return s.meta.State == proto.StateRunning || s.meta.State == proto.StateStarting
}

// TemplateBuilds are the template builds admitted and not yet ended (their snapshot IDs), and the memory and disk
// their machines hold.
func (m *Manager) TemplateBuilds() (ids []string, memoryMiB, diskGiB int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, size := range m.held.builds {
		ids = append(ids, id)
		memoryMiB += int64(size.MemoryMiB)
		diskGiB += int64(size.DiskGiB)
	}
	for _, size := range m.held.ownBuilds {
		memoryMiB += int64(size.MemoryMiB)
		diskGiB += int64(size.DiskGiB)
	}
	slices.Sort(ids)
	return ids, memoryMiB, diskGiB
}

// Usage is the memory the tier's running sandboxes were given, with what VMs killed that haven't gone still have, and how many run and are stopped.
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
