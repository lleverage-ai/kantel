package microvm

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/images"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Resume restores a stopped sandbox from its memory snapshot, or boots it from its disk when it has none.
//
// A start that fails after it let go of the memory the sandbox was stopped with (a rebase clears it) says so, as a
// proto.MemoryDroppedError (FeatureStartMemoryDropped).
func (m *Manager) Resume(ctx context.Context, p proto.ResumeParams, coldBoot bool) (_ proto.SandboxInfo, err error) {
	s, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.meta.State == proto.StateRunning && s.machine != nil && (p.Reset || !m.answers(ctx, s)) {
		// A recovery (Reset), or a start or resume of a machine whose guest agent doesn't answer: running as far as the
		// host knows, but of no use. It is reset, its disk kept and its memory lost, and booted cold from that disk below,
		// rather than answered as running.
		why := "its guest agent doesn't answer"
		if p.Reset {
			why = "a recovery"
		}
		m.reset(s, why)
		coldBoot = true
	}
	if s.meta.State == proto.StateRunning {
		// A rebase is a cold boot on the target images: a machine running on others (one a gateway lost track of) isn't
		// that, so it is refused rather than answered as done. One already on them is that boot, retried.
		if coldBoot && p.Rebase {
			target := p.RebaseTo
			if target == "" {
				target = images.VersionOf(m.baseRootfs())
			}
			if have := baseOf(s.vmDir()); have != target {
				return proto.SandboxInfo{}, conflict("sandbox %s is running on images %q, not %q: stop it before restarting it on them", s.meta.ID, have, target)
			}
		}
		// Running already (a retry, say). What it holds is on disk before it says so: an earlier boot that couldn't
		// write it failed, and a restart mustn't bring back the egress before it.
		if s.unsaved {
			if err := m.writeMeta(s); err != nil {
				return proto.SandboxInfo{}, err
			}
		}
		return m.info(s), nil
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
	if p.Egress != nil {
		s.meta.Egress = p.Egress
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
	// Its memory as it was stopped: one this start lets go of, and then fails, is said gone, so Kantel ends the commands
	// that ran in it rather than wait for them to come back.
	hadMemory := s.meta.Memory
	defer func() {
		if err != nil && hadMemory && !s.meta.Memory {
			err = &proto.MemoryDroppedError{Err: err}
		}
	}()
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
	vm := s.vmDir()
	source := "snapshot"
	_, statErr := os.Stat(filepath.Join(vm, "mem"))
	if s.meta.Memory && statErr == nil && !coldBoot {
		s.starting = m.restoredRuntime(s.meta.Runtime)
		machine, client, err := m.restore(ctx, vm, filepath.Join(vm, "state"), filepath.Join(vm, "mem"), m.drivesOf(s), link, ph)
		if err != nil {
			m.cfg.Network.Remove(link)
			s.link = nil
			return proto.SandboxInfo{}, err
		}
		s.machine, s.guest = machine, client
		t.step("restore", &start)
	} else {
		if err := m.boot(ctx, s, size, ph); err != nil {
			m.cfg.Network.Remove(link)
			s.link = nil
			return proto.SandboxInfo{}, err
		}
		source = "boot"
		t.step("boot", &start)
		if coldBoot && p.Rebase {
			if err := m.rebasedGuest(ctx, s.guest, baseOf(vm), size); err != nil {
				s.machine.Kill()
				m.cfg.Network.Remove(link)
				s.machine, s.link = nil, nil
				return proto.SandboxInfo{}, fmt.Errorf("boot: %w", err)
			}
			t.step("capabilities", &start)
		}
	}
	m.attach(s, link.Slot)
	m.listenSigning(s)
	// A cold boot needs the sandbox's identity like a fresh one, but keeps its SSH host keys.
	if err := s.guest.SetIdentity(ctx, m.identity(s, false)); err != nil {
		m.closeSigning(s)
		s.machine.Kill()
		m.cfg.Network.Remove(link)
		s.machine, s.link = nil, nil
		return proto.SandboxInfo{}, fmt.Errorf("identity: %w", err)
	}
	t.step("identity", &start)
	pending := false
	if len(bundleMounts(s)) > 0 || anyAttached(s.meta.BundleSlots) {
		// Restored, its mounts are there still; cold-booted, it mounts its drives' bundles anew.
		pending = m.attachBundles(ctx, s, m.bundleWait())
		t.step("bundles", &start)
	}
	if len(s.meta.StickyDisks) > 0 {
		// Restored, they are mounted still; cold-booted (a recovery too), they are mounted anew from the same files.
		m.mountSticky(ctx, s)
		t.step("sticky", &start)
	}
	if len(s.meta.Mounts) > 0 {
		// Restored, its FUSE mounts are still there and reach the host again; cold-booted, it mounts them anew.
		m.applyMounts(ctx, s, false)
		t.step("mounts", &start)
	}
	s.meta.State = proto.StateRunning
	s.meta.Slot = link.Slot
	s.meta.Pid = s.machine.Pid()
	s.meta.Runtime = s.starting
	s.meta.Error = ""
	if err := m.writeMeta(s); err != nil {
		m.releaseBundles(s, nil)
		return proto.SandboxInfo{}, err
	}
	if s.meta.GrowDisk {
		// Stopped (or snapshotted) before its disk was grown: grown now, as a create would.
		go m.growDisk(s, size.DiskGiB)
	}
	m.watch(s, s.machine)
	if pending {
		m.finishBundles(s)
	}
	t["total"] = float64(time.Since(began).Microseconds()) / 1000
	ph.TotalMs = t["total"]
	info := m.info(s)
	info.Timings, info.Source, info.Phases = t, source, ph
	m.emit(s)
	return info, nil
}
