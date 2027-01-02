package microvm

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Create makes a sandbox by restoring a template (or p.From, a snapshot; or p.Template, a template's). With shared
// templates on, any shape (a named size, or a custom one: p.VCPUs, p.MemoryMiB and p.DiskGiB with no p.Size) restores
// its vCPU count's template, and cold-boots while that is being made. With them off, a named size restores its own
// template and a custom shape cold-boots unless it is made from a snapshot or from a template snapshot built as that
// shape.
func (m *Manager) Create(ctx context.Context, p proto.CreateParams) (proto.SandboxInfo, error) {
	return m.create(ctx, p, false)
}

// create is Create; takeDisk (a live fork's) moves p.From's disk into the sandbox instead of copying it, which leaves
// that snapshot without one: the caller deletes it.
func (m *Manager) create(ctx context.Context, p proto.CreateParams, takeDisk bool) (proto.SandboxInfo, error) {
	size, err := m.validateCreate(p)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	t := timings{}
	ph := &proto.StartPhases{}
	start := time.Now()
	began := start
	dir, err := m.sandboxDir(p.SandboxID)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	s := &sandbox{dir: dir, meta: meta{ID: p.SandboxID, Size: size.Name, State: proto.StateStarting, CreatedAt: time.Now().UnixMilli(), Egress: p.Egress, Env: p.Env, SSHKeys: p.SSHAuthorizedKeys, GitSigning: p.GitSigning, SigningVersion: signingVersionOf(p.GitSigning, p.SigningVersion), Owner: p.Owner, Admission: p.Admission, Mounts: p.Mounts}}
	s.seen.Store(&proto.SandboxInfo{ID: s.meta.ID, Admission: s.meta.Admission, Tier: Tier, Size: s.meta.Size, State: s.meta.State, CreatedAt: s.meta.CreatedAt, Owner: s.meta.Owner})
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := m.register(s, size); err != nil {
		return proto.SandboxInfo{}, err
	}
	// While the VM starts.
	m.prefetchBundles(s)
	fail := func(err error) (proto.SandboxInfo, error) {
		m.abandonCreate(s)
		return proto.SandboxInfo{}, err
	}
	origin, err := m.startSandbox(ctx, p, size, func(origin sandboxOrigin) error {
		origin.takeDisk = takeDisk && p.From != ""
		// A template snapshot that didn't restore leaves what it got to: the fresh boot's phases replace them.
		*ph = proto.StartPhases{}
		return m.startMachine(ctx, s, origin, size, p.Egress, t, ph)
	})
	if err != nil {
		return fail(err)
	}
	for k, v := range origin.timings {
		t["template."+k] = v
	}
	source, setup := origin.source, origin.setup
	if origin.state == "" {
		source = "boot"
	}
	start = time.Now()
	if origin.askGuest {
		// Asked where a build asks it, before the setup: a restore of the template's snapshot reports the same.
		caps, err := m.guestReport(ctx, s.guest, p.SandboxID)
		if err != nil {
			return fail(fmt.Errorf("boot: %w", err))
		}
		m.keepAskedGuest(s, p.Template != nil, origin, caps)
		t.step("capabilities", &start)
	}
	m.attach(s, s.link.Slot)
	t.step("attach", &start)
	if err := m.settleNew(ctx, s, size, origin.reshape, t, &start); err != nil {
		return fail(err)
	}
	s.meta.GrowDisk = origin.smallerDisk(p, size)
	if setup != "" {
		if err := runSetup(ctx, s.guest, setup, s.meta.Env); err != nil {
			return fail(err)
		}
		t.step("setup", &start)
	}
	pending := m.mountNew(ctx, s, p, t, &start)
	if err := m.nowRunning(s, size, pending); err != nil {
		return fail(err)
	}
	t.step("finish", &start)
	info := m.started(s, t, ph, source, began)
	m.log.Debug("create", "sandbox", s.meta.ID, "size", size.Name, "source", source, "timings", t)
	return info, nil
}

// validateCreate checks a create's params before anything is made, and answers the size it asks for.
func (m *Manager) validateCreate(p proto.CreateParams) (proto.Size, error) {
	if !validID(p.SandboxID) {
		return proto.Size{}, &proto.Error{Code: proto.ErrInvalid, Message: "bad sandbox ID"}
	}
	size, err := m.createSize(p)
	if err != nil {
		return proto.Size{}, err
	}
	if err := m.validateMounts(p.Mounts); err != nil {
		return proto.Size{}, err
	}
	if err := validateStickyDisks(p.StickyDisks, p.Mounts); err != nil {
		return proto.Size{}, err
	}
	return size, m.validateInheritedSticky(p)
}

// abandonCreate removes all there is of a sandbox whose create failed: its link and its directory only once its VM has gone,
// until when neither its slot nor its ID is another's here. Called with s.mu held.
func (m *Manager) abandonCreate(s *sandbox) {
	m.releaseBundles(s, nil)
	if machine := s.machine; machine != nil {
		// Let go first, so its watch, if it got that far, doesn't take the exit for the VM's own.
		s.machine = nil
		machine.Kill()
	}
	if m.cfg.Mounts != nil {
		m.cfg.Mounts.Forget(s.meta.ID)
	}
	if m.cfg.Signing != nil {
		m.cfg.Signing.Forget(s.meta.ID)
	}
	link := s.link
	s.link = nil
	m.onceGone(s.vmDir(), func() {
		m.removeLink(link)
		_ = os.RemoveAll(s.dir)
	})
	m.unregister(s.meta.ID)
}

// settleNew gives a new sandbox's machine its identity and, beside it, the memory it has beyond the shared template it
// was restored from (reshape; nil when it was made as its size): the memory is Firecracker's and the guest kernel's to
// plug, the identity the agent's. Called with s.mu held.
func (m *Manager) settleNew(ctx context.Context, s *sandbox, size proto.Size, reshape *shape, t timings, since *time.Time) error {
	var reshaped chan reshapeResult
	if reshape != nil {
		reshaped = make(chan reshapeResult, 1)
		machine := s.machine
		go func() { reshaped <- m.reshape(ctx, machine, size, *reshape) }()
	}
	m.listenSigning(s)
	ictx, cancel := context.WithTimeout(ctx, identityWait)
	defer cancel()
	steps, err := s.guest.SetIdentitySteps(ictx, m.identity(s, true))
	for k, v := range steps {
		t["identity."+k] = v
	}
	if err != nil {
		if reshaped != nil {
			<-reshaped
		}
		return fmt.Errorf("identity: %w", err)
	}
	t.step("identity", since)
	if reshaped == nil {
		return nil
	}
	r := <-reshaped
	for k, v := range r.timings {
		t["reshape."+k] = v
	}
	if r.err != nil {
		return fmt.Errorf("memory: %w", r.err)
	}
	t.step("reshape", since)
	return nil
}

// mountNew mounts what a new sandbox asks for, and what the snapshot it is made from had: bundles on their drives, its
// sticky disks (its snapshot's on the same drives, then its own), then the bucket mounts. One that fails says so in its
// status; the sandbox runs without it. pending says a bundle is still being built (finishBundles). Called with s.mu
// held.
func (m *Manager) mountNew(ctx context.Context, s *sandbox, p proto.CreateParams, t timings, since *time.Time) (pending bool) {
	ctx, cancel := context.WithTimeout(ctx, m.bundleWait()+mountsWait)
	defer cancel()
	if len(bundleMounts(s)) > 0 || anyAttached(s.meta.BundleSlots) {
		pending = m.attachBundles(ctx, s, m.bundleWait())
		t.step("bundles", since)
	}
	if len(p.StickyDisks) > 0 || len(s.meta.StickyDisks) > 0 {
		m.attachSticky(ctx, s, p.StickyDisks)
		m.mountSticky(ctx, s)
		t.step("sticky", since)
	}
	if len(s.meta.Mounts) > 0 || p.From != "" {
		m.applyMounts(ctx, s, p.From != "")
		t.step("mounts", since)
	}
	return pending
}

// startSandbox starts a new sandbox's machine with start from its origin (startOf). A template snapshot that won't
// restore (its files gone or broken, or Firecracker refusing them) is a cache miss: once start has cleaned up, the
// template is booted fresh and runs its setup. A sandbox's own snapshot (p.From) that won't restore is an error.
func (m *Manager) startSandbox(ctx context.Context, p proto.CreateParams, size proto.Size, start func(sandboxOrigin) error) (sandboxOrigin, error) {
	origin, err := m.startOf(ctx, p, size)
	if err != nil {
		return sandboxOrigin{}, err
	}
	err = start(origin)
	if origin.release != nil {
		origin.release()
		origin.release = nil
	}
	// Nor is another started there while the VM of the one that failed hasn't gone.
	if err == nil || origin.templateSnapshot == "" || ctx.Err() != nil || m.StillEnding(p.SandboxID) != nil {
		return origin, err
	}
	m.log.Warn("template snapshot didn't restore; booting the template fresh", "snapshot", origin.templateSnapshot, "error", err)
	fresh := *p.Template
	fresh.Snapshot = ""
	origin, err = m.templateOrigin(ctx, fresh, size)
	if err != nil {
		return sandboxOrigin{}, err
	}
	return origin, start(origin)
}

// startMachine starts s's machine from origin in s's vm directory: the root filesystem linked, the disk copied (or a
// new one), a network link, its record (meta.json, starting), and the snapshot restored (restoreParallel) or the machine
// booted. On failure it leaves no machine, link or vm directory behind, once the machine has gone; the record goes with s's
// directory (abandonCreate).
func (m *Manager) startMachine(ctx context.Context, s *sandbox, origin sandboxOrigin, size proto.Size, e *proto.Egress, t timings, ph *proto.StartPhases) (err error) {
	vm := s.vmDir()
	// A restore runs the memory's kernel and image under the Firecracker it launches; a boot sets its own (boot).
	s.starting = ""
	if origin.state != "" {
		s.starting = m.restoredRuntime(origin.runtime)
	}
	defer func() {
		if err == nil {
			return
		}
		if s.machine != nil {
			s.machine.Kill()
			s.machine, s.guest = nil, nil
		}
		link := s.link
		s.link = nil
		m.onceGone(vm, func() {
			m.removeLink(link)
			_ = os.RemoveAll(vm)
		})
	}()
	// The root filesystem is linked under the base lock its origin was read with (released whatever happens), the host's
	// image as the version it resolves to now (pinRootfs).
	err = func() error {
		if origin.unhold != nil {
			defer origin.unhold()
		}
		if err := os.MkdirAll(vm, 0o700); err != nil {
			return err
		}
		origin.rootfs = m.pinRootfs(origin.rootfs)
		m.recordImage(s, origin)
		if err := m.linkRootfs(vm, origin.rootfs); err != nil {
			return err
		}
		return m.makeDrives(s, origin)
	}()
	if err != nil {
		return err
	}
	disk := func() (string, error) {
		path := filepath.Join(vm, fc.DiskFile)
		switch {
		case origin.disk == "":
			return proto.DiskNew, newDisk(path, size.DiskGiB)
		case origin.takeDisk:
			return takeFile(origin.disk, path)
		default:
			return cloneDisk(origin.disk, path)
		}
	}
	// On disk, starting, with its slot, before its machine runs: a host that restarts before the create ends (a
	// template's setup can run for many minutes) finds the machine and its link and ends them (reapInterruptedCreates).
	record := func(link network.Link) error {
		s.meta.Slot = link.Slot
		return m.writeMeta(s)
	}
	if origin.state != "" {
		machine, client, link, err := m.restoreParallel(ctx, vm, origin.state, origin.mem, m.drivesOf(s), egressMode(e), t, ph, disk, record)
		s.link = link
		if err != nil {
			return err
		}
		s.machine, s.guest = machine, client
		return nil
	}
	start := time.Now()
	if ph.Disk, err = disk(); err != nil {
		return err
	}
	ph.DiskMs = msSince(start)
	t.step("disk", &start)
	link, err := m.cfg.Network.Add(egressMode(e))
	if err != nil {
		return err
	}
	s.link = &link
	t.step("network", &start)
	if err := record(link); err != nil {
		return err
	}
	if err := m.boot(ctx, s, size, ph); err != nil {
		return err
	}
	t.step("boot", &start)
	return nil
}

// makeDrives gives s's new VM its bundle drives, before it boots or restores, and records them in its meta: a restored
// VM has the devices its snapshot was made with. A boot has the host's BundleDrives, empty; a sandbox snapshot's
// restore its drives as they were, its images linked from the snapshot (bundles.go); a template snapshot's as many as
// it was made with, empty.
func (m *Manager) makeDrives(s *sandbox, origin sandboxOrigin) error {
	if err := m.makeStickyDrives(s, origin); err != nil {
		return err
	}
	vm := s.vmDir()
	switch {
	case origin.state == "":
		s.meta.BundleDrives, s.meta.BundleSlots = m.cfg.BundleDrives, nil
	case origin.snapshotDir != "":
		slots, err := snapshotDrives(vm, origin.snapshotDir, origin.bundleDrives, origin.bundleSlots)
		if err != nil {
			return err
		}
		s.meta.BundleDrives, s.meta.BundleSlots = origin.bundleDrives, slots
		return nil
	default:
		s.meta.BundleDrives, s.meta.BundleSlots = snapshotDriveCount(filepath.Dir(origin.state)), nil
	}
	return emptyDrives(vm, s.meta.BundleDrives)
}

// recordImage records in s's meta the image origin starts it from: its root filesystem when that is a template's
// pulled base (pulledRootfs), not the host's image, and the report origin has (a template's, whatever its root
// filesystem; none for the host's image's other sandboxes, which share their image version's, guestOf).
func (m *Manager) recordImage(s *sandbox, origin sandboxOrigin) {
	s.meta.Rootfs, s.meta.Guest = "", origin.guest
	if m.pulledRootfs(origin.rootfs) {
		s.meta.Rootfs = origin.rootfs
	}
}
