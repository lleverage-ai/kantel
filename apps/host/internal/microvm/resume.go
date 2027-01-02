package microvm

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/images"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// ErrNotAnswering is a start or resume, without Reset, of a running sandbox whose guest agent doesn't answer: running as
// far as the host knows, but of no use. Nothing is changed: whoever asked has it booted again (Reset) with what that boot
// is to have, its egress above all.
var ErrNotAnswering = conflict("the sandbox's guest agent doesn't answer")

// Resume restores a stopped sandbox from its memory snapshot, or boots it from its disk when it has none.
//
// A start that fails after it let go of the sandbox's memory (a rebase clears it, a reset ends it) says so, as a
// proto.MemoryDroppedError (FeatureStartMemoryDropped).
func (m *Manager) Resume(ctx context.Context, p proto.ResumeParams, coldBoot bool) (_ proto.SandboxInfo, err error) {
	s, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// The memory it was stopped with, or runs in: one this start lets go of, and then fails, is said gone, so Kantel ends
	// the commands that ran in it rather than wait for them to come back.
	hadMemory := s.meta.Memory
	defer func() {
		if err != nil && hadMemory && !s.meta.Memory {
			err = &proto.MemoryDroppedError{Err: err}
		}
	}()
	if err := m.stillEnding(s.vmDir()); err != nil {
		return proto.SandboxInfo{}, err
	}
	if s.meta.State == proto.StateRunning && s.machine != nil {
		if p.Reset {
			hadMemory = true
			// Its disk kept and its memory lost, and booted cold from that disk below, with the egress and signing p gives it.
			if err := m.reset(s, "asked to"); err != nil {
				return proto.SandboxInfo{}, err
			}
			coldBoot = true
		} else if !m.answers(ctx, s) {
			return proto.SandboxInfo{}, ErrNotAnswering
		}
	}
	if s.meta.State == proto.StateRunning {
		return m.runningAlready(s, p, coldBoot)
	}
	if s.meta.State != proto.StateStopped {
		return proto.SandboxInfo{}, conflict("sandbox %s is %s", s.meta.ID, s.meta.State)
	}
	size, err := m.size(s.meta.Size)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	// A rebase onto a version this host's images aren't on, or of a sandbox on a template's own base image, is refused
	// before anything changes (rebase checks again as it relinks).
	if coldBoot && p.Rebase {
		if err := m.rebaseable(s); err != nil {
			return proto.SandboxInfo{}, err
		}
		if err := m.rebaseTarget(p.RebaseTo); err != nil {
			return proto.SandboxInfo{}, err
		}
	}
	// Admitted against the budget like a create, and held until it runs (counted then as running) or has failed.
	release, err := m.holdResume(s, size)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	defer release()
	s.takeBootParams(p)
	if coldBoot && p.Rebase {
		if err := m.rebase(s, p.RebaseTo); err != nil {
			return proto.SandboxInfo{}, err
		}
	}
	t := timings{}
	ph := &proto.StartPhases{}
	start := time.Now()
	began := start
	link, err := m.cfg.Network.Add(egressMode(s.meta.Egress))
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	s.link = &link
	t.step("network", &start)
	// On disk, running, with its slot, before its machine starts: a host that restarts before the start ends finds that
	// one ran, and ends it (adopt).
	s.meta.State, s.meta.Slot = proto.StateRunning, link.Slot
	if err := m.writeMeta(s); err != nil {
		m.dropLink(s)
		s.meta.State = proto.StateStopped
		return proto.SandboxInfo{}, err
	}
	t.step("record", &start)
	disks := []string{filepath.Join(s.vmDir(), fc.DiskFile)}
	for k := range s.meta.StickyDrives {
		disks = append(disks, filepath.Join(s.vmDir(), stickyDriveFile(k)))
	}
	writes, err := watchWrites(disks...)
	if err == nil {
		defer writes.close()
	}
	source, err := m.startMachineOf(ctx, s, size, p, coldBoot, t, ph, &start)
	if err != nil {
		ended := m.endMachine(s)
		// What it ran wrote on its disks, or may yet, isn't in the memory it was stopped with, which would go on over those it
		// knew.
		if ended != nil || writes == nil || writes.written() {
			s.meta.Memory = false
		}
		if werr := m.writeMeta(s); werr != nil {
			m.log.Warn("recording a failed start", "sandbox", s.meta.ID, "error", werr)
		}
		return proto.SandboxInfo{}, err
	}
	return m.started(s, t, ph, source, began), nil
}

// startMachineOf starts a stopped sandbox's machine on its link (startStopped), gives it its identity and its mounts, and
// has it run, recorded and watched. After an error the caller ends what there is of it (endMachine). Called with s.mu
// held.
func (m *Manager) startMachineOf(ctx context.Context, s *sandbox, size proto.Size, p proto.ResumeParams, coldBoot bool, t timings, ph *proto.StartPhases, since *time.Time) (source string, err error) {
	source, err = m.startStopped(ctx, s, size, p, coldBoot, t, ph, since)
	if err != nil {
		return "", err
	}
	m.attach(s, s.link.Slot)
	m.listenSigning(s)
	// A cold boot needs the sandbox's identity like a fresh one, but keeps its SSH host keys.
	ictx, cancel := context.WithTimeout(ctx, identityWait)
	defer cancel()
	if err := s.guest.SetIdentity(ictx, m.identity(s, false)); err != nil {
		return "", fmt.Errorf("identity: %w", err)
	}
	t.step("identity", since)
	pending := m.mountAgain(ctx, s, t, since)
	bootedAt := s.meta.BootedAt
	if source == "boot" {
		// Before its first health stamp (watch), so what Kantel records of this run is never earlier.
		s.setUnresponsive("")
		s.meta.BootedAt = s.healthAt
	}
	if err := m.nowRunning(s, size, pending); err != nil {
		// It never ran: the memory it was stopped with may be there still.
		s.meta.BootedAt = bootedAt
		return "", err
	}
	return source, nil
}

// runningAlready answers a start or resume of a sandbox that runs (a retry, say). A rebase is a cold boot on the target
// images: a machine running on others (one a gateway lost track of) isn't that, so it is refused rather than answered
// as done. One already on them is that boot, retried. Called with s.mu held.
func (m *Manager) runningAlready(s *sandbox, p proto.ResumeParams, coldBoot bool) (proto.SandboxInfo, error) {
	if coldBoot && p.Rebase {
		target := p.RebaseTo
		if target == "" {
			target = images.VersionOf(m.baseRootfs())
		}
		if have := baseOf(s.vmDir()); have != target {
			return proto.SandboxInfo{}, conflict("sandbox %s is running on images %q, not %q: stop it before restarting it on them", s.meta.ID, have, target)
		}
	}
	// What it holds is on disk before it says so: an earlier boot that couldn't write it failed, and a restart mustn't
	// bring back the egress before it.
	if s.unsaved {
		if err := m.writeMeta(s); err != nil {
			return proto.SandboxInfo{}, err
		}
	}
	return m.info(s), nil
}

// takeBootParams takes the egress, the env and the signing key a start or resume gives the sandbox, but a signing key
// older than the one it has. They are written with its meta once it runs (unsaved until then). Called with s.mu held.
func (s *sandbox) takeBootParams(p proto.ResumeParams) {
	if p.Egress != nil {
		s.meta.Egress = p.Egress
		s.unsaved = true
	}
	if p.Env != nil {
		s.takeEnv(p.Env)
		s.unsaved = true
	}
	if p.ClearGitSigning || p.GitSigning != nil {
		ver := signingVersionOf(p.GitSigning, p.SigningVersion)
		if ver == 0 || ver >= s.signingVersion() {
			s.meta.GitSigning = nextGitSigning(s.meta.GitSigning, p.GitSigning, p.ClearGitSigning)
			if ver > s.meta.SigningVersion {
				s.meta.SigningVersion = ver
			}
			s.unsaved = true
		}
	}
}

// startStopped starts a stopped sandbox's machine on its link: restored from the memory it was stopped with, or booted
// from its disk when it has none, or coldBoot asks for that. It says which. After an error the caller ends a machine it
// left. Called with s.mu held.
func (m *Manager) startStopped(ctx context.Context, s *sandbox, size proto.Size, p proto.ResumeParams, coldBoot bool, t timings, ph *proto.StartPhases, since *time.Time) (source string, err error) {
	vm := s.vmDir()
	_, statErr := os.Stat(filepath.Join(vm, "mem"))
	if s.meta.Memory && statErr == nil && !coldBoot {
		s.starting = m.restoredRuntime(s.meta.Runtime)
		machine, client, err := m.restore(ctx, vm, filepath.Join(vm, "state"), filepath.Join(vm, "mem"), m.drivesOf(s), *s.link, ph)
		if err != nil {
			return "", err
		}
		s.machine, s.guest = machine, client
		t.step("restore", since)
		return "snapshot", nil
	}
	if err := m.boot(ctx, s, size, ph); err != nil {
		return "", err
	}
	t.step("boot", since)
	if coldBoot && p.Rebase {
		if err := m.rebasedGuest(ctx, s.guest, baseOf(vm), size); err != nil {
			return "", fmt.Errorf("boot: %w", err)
		}
		t.step("capabilities", since)
	}
	return "boot", nil
}

// mountAgain mounts what a started sandbox had. Restored, its mounts are there still, and its FUSE mounts reach the host
// again; cold-booted (a recovery too), it mounts them anew, from the same drives and files. pending says a bundle is
// still being built (finishBundles). Called with s.mu held.
func (m *Manager) mountAgain(ctx context.Context, s *sandbox, t timings, since *time.Time) (pending bool) {
	ctx, cancel := context.WithTimeout(ctx, m.bundleWait()+mountsWait)
	defer cancel()
	if len(bundleMounts(s)) > 0 || anyAttached(s.meta.BundleSlots) {
		pending = m.attachBundles(ctx, s, m.bundleWait())
		t.step("bundles", since)
	}
	if len(s.meta.StickyDisks) > 0 {
		m.mountSticky(ctx, s)
		t.step("sticky", since)
	}
	if len(s.meta.Mounts) > 0 {
		m.applyMounts(ctx, s, false)
		t.step("mounts", since)
	}
	return pending
}

// nowRunning records that a sandbox's machine runs, on disk before anything answers so, and then watches it, grows its
// disk where it is still to be (once this call answers, which holds the sandbox's lock until then: growing ext4 online
// takes a while, and nothing fills the disk it has in that time) and, pending, goes on waiting for its bundles. An error
// is a record that couldn't be written: the caller ends the machine, which a restart would otherwise take for one that
// never ran. Called with s.mu held.
func (m *Manager) nowRunning(s *sandbox, size proto.Size, pending bool) error {
	s.meta.State = proto.StateRunning
	s.meta.Slot = s.link.Slot
	s.meta.Pid = s.machine.Pid()
	s.meta.Runtime = s.starting
	s.meta.Error = ""
	if err := m.watch(s, s.machine); err != nil {
		return err
	}
	if s.meta.GrowDisk {
		go m.growDisk(s, size.DiskGiB)
	}
	if pending {
		m.finishBundles(s)
	}
	return nil
}

// started is the answer of a create, start or resume that began at began, which the control plane is told of too.
func (m *Manager) started(s *sandbox, t timings, ph *proto.StartPhases, source string, began time.Time) proto.SandboxInfo {
	t["total"] = msSince(began)
	ph.TotalMs = t["total"]
	info := m.info(s)
	info.Timings, info.Source, info.Phases = t, source, ph
	m.emit(s)
	return info
}
