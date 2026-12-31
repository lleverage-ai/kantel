package microvm

import (
	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/hostinfo"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// watch marks a sandbox stopped (with an error) when its VM exits without being asked to, and watches its guest
// agent's health while it runs (watchHealth). An error is its record's, which couldn't be written: it is watched all the
// same, until it exits or is let go.
func (m *Manager) watch(s *sandbox, machine *fc.Machine) error {
	// Healthy, as of now: a machine's first health has a time too, so Kantel orders it against what it took of the
	// machine before (an unresponsive report from before a restart of the host, say).
	s.setUnresponsive("")
	// Written before the boot answers with it (FeatureExitStamps): Kantel fences this machine's exit by it, so a restart
	// of the host must never leave the stamp behind it, even if the host's clock has gone back.
	err := m.writeMeta(s)
	m.watchHealth(s, machine)
	go func() {
		<-machine.Done()
		s.mu.Lock()
		defer s.mu.Unlock()
		killedFor := ""
		if s.killed == machine {
			killedFor, s.killedFor, s.killed = s.killedFor, "", nil
		}
		if s.machine != machine {
			return
		}
		s.machine = nil
		if s.unresponsive != "" {
			s.setUnresponsive("")
		}
		m.dropLink(s)
		if mt := m.mountsOf(s); mt != nil {
			mt.Close()
		}
		m.closeSigning(s)
		s.meta.State = proto.StateStopped
		s.meta.Memory = false
		s.meta.Error = "the VM exited"
		if killedFor != "" {
			s.meta.Error = killedFor
		} else {
			// The counted cause is read for every exit the host didn't cause, so a kill the kernel's log names for this VM
			// is also counted as explained, and doesn't explain another VM's exit later.
			counted := ""
			if m.cfg.ExitCause != nil {
				counted = m.cfg.ExitCause()
			}
			if m.oomKilled(machine.Pid()) {
				s.meta.Error = OOMExit
			} else if counted != "" {
				s.meta.Error = counted
			}
		}
		s.meta.Pid = 0
		_ = m.writeMeta(s)
		m.log.Warn("sandbox VM exited", "sandbox", s.meta.ID)
		m.emit(s)
	}()
	return err
}

// OOMExit is what a microVM's exit is reported with when the kernel's out-of-memory killer ended its VM.
const OOMExit = "the host ran out of memory, and the kernel stopped this sandbox's VM to free it"

// oomKilled says whether the kernel's out-of-memory killer ended Firecracker process pid (Config.OOMKilled).
func (m *Manager) oomKilled(pid int) bool {
	if m.cfg.OOMKilled != nil {
		return m.cfg.OOMKilled(pid)
	}
	return hostinfo.OOMKilled(pid, "firecracker")
}
