package microvm

import (
	"context"
	"fmt"
	"path/filepath"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// sandboxOrigin is where a new sandbox's machine comes from: the root filesystem it reads,
// the snapshot it restores (state and memory; none: it boots) with the disk it copies (none: a new empty one), and the
// setup it runs once it has its identity (a template's, booted fresh).
type sandboxOrigin struct {
	rootfs, state, mem, disk string
	setup                    string
	source                   string
	timings                  timings
	// templateSnapshot is the template snapshot it restores, if any; release gives back its share of the snapshot's
	// lock once the files are copied and loaded.
	templateSnapshot string
	// templateDiskGiB is that template snapshot's disk, which a sandbox of a bigger one is grown from once it runs.
	templateDiskGiB int
	release         func()
	// unhold releases the base lock, held to read (holdBases) from reading where rootfs comes from until it is linked
	// (startMachine), so a prune finds the base in one or the other; nil when it isn't held.
	unhold func()
	// guest is what a template's image has (of a pulled base or the host's image), as its agent reported it at the
	// build, kept with the template snapshot or the sandbox snapshot restored; askGuest: not known yet (a template
	// booted fresh, or the host's image booted as a custom shape, which has no size template to have asked), so the new
	// machine's agent is asked once it is up.
	guest    *proto.GuestCapabilities
	askGuest bool
	// reshape is the shared template's shape when it restores one (shared.go): the sandbox is grown from it, its
	// memory plugged and its disk grown, to its own size.
	reshape *shape
	// snapshotDir, bundleDrives and bundleSlots are a sandbox snapshot's bundle drives when it restores one with memory
	// (p.From): the same images on the same drives (bundles.go). A template snapshot's drives are empty, as many as its
	// directory says; a boot has the host's BundleDrives.
	snapshotDir  string
	bundleDrives int
	bundleSlots  []string
	// stickyDir and stickyDisks are a sandbox snapshot's sticky disks (p.From, with its memory or not), whose files are
	// cloned onto the same drives (sticky.go); stickyDrives is how many sticky drives the snapshot's VM has when it
	// restores its memory.
	stickyDir    string
	stickyDisks  []stickyDisk
	stickyDrives int
	// takeDisk moves the snapshot's disk into the new sandbox rather than copying it: a live fork's own snapshot, which
	// nothing else uses and which is deleted once the fork has started (Fork).
	takeDisk bool
	// runtime is the portable runtime the memory it restores was made on (fingerprint.go): the snapshot's or template
	// snapshot's own record, "" when that has none.
	runtime string
}

// startOf is a new sandbox's origin as a machine of size: p.From, a snapshot; p.Template, a template's snapshot or its
// image booted fresh; else, with shared templates on, its vCPU count's shared template (or, while that is made or for a
// shape it can't make, the host's image booted on a new disk); else the size's template, or for a custom shape (which
// has none) the host's image booted on a new disk. Its rootfs is the images the snapshot or template it starts from is over, so its memory matches its disk; it is
// read with the base lock held (origin.unhold), which startMachine releases once it has linked it.
func (m *Manager) startOf(ctx context.Context, p proto.CreateParams, size proto.Size) (sandboxOrigin, error) {
	if p.From != "" {
		unhold := m.holdBases()
		snap, err := m.readSnapshot(p.From)
		if err != nil {
			unhold()
			return sandboxOrigin{}, err
		}
		// A copy's memory only over every file its guest had on its drives (snapshotsync.go), which it gets before its
		// memory: else it boots on its disk.
		memory := snap.Memory && (!snap.Fetched || m.snapshotDrivesHere(snap))
		if snap.Size != size.Name && memory {
			unhold()
			return sandboxOrigin{}, &proto.Error{Code: proto.ErrInvalid, Message: fmt.Sprintf("snapshot %s holds the memory of a %s sandbox, so a sandbox made from it has to be that machine too, not %s (%d vCPU, %d MiB)", p.From, snap.Size, size.Name, size.VCPUs, size.MemoryMiB)}
		}
		sdir := m.snapshotDir(p.From)
		origin := sandboxOrigin{rootfs: m.snapshotRootfs(snap), disk: filepath.Join(sdir, fc.DiskFile), source: "snapshot", guest: snap.Guest, unhold: unhold}
		origin.stickyDir, origin.stickyDisks = sdir, append([]stickyDisk(nil), snap.StickyDisks...)
		if memory {
			origin.stickyDrives = snap.StickyDrives
			origin.state, origin.mem = filepath.Join(sdir, "state"), filepath.Join(sdir, "mem")
			// Its memory holds the guest's mounts of the bundles on its drives then: the same images, on the same drives.
			origin.snapshotDir, origin.bundleDrives = sdir, snap.BundleDrives
			origin.bundleSlots = append([]string(nil), snap.BundleSlots...)
			origin.runtime = snap.Runtime
		}
		return origin, nil
	}
	if p.Template != nil {
		return m.templateOrigin(ctx, *p.Template, size)
	}
	sh, fits, ready := m.sharedPlan(size)
	if ready {
		origin, err := m.sizeTemplateOrigin(ctx, sh)
		if err != nil {
			return sandboxOrigin{}, err
		}
		origin.reshape = &sh
		return origin, nil
	}
	if isCustom(size.Name) || fits || m.sharedOn() {
		// No template: a fresh disk, then a cold boot (and, when it fits, its shared template is being made), on the
		// current images as they resolve now (the version itself with PinBase, so a later update doesn't move it:
		// pinRootfs). No template asked the image what it has, so this boot does, as a template's would.
		return sandboxOrigin{rootfs: m.cfg.Rootfs, source: "boot", askGuest: true, unhold: m.holdBases()}, nil
	}
	origin, err := m.sizeTemplateOrigin(ctx, shape{Size: size})
	if err != nil {
		return sandboxOrigin{}, err
	}
	if origin.timings != nil {
		origin.source = "boot"
	}
	return origin, nil
}

// sizeTemplateOrigin is the origin of a sandbox restored from a shape's template (template), a shared one's or a named
// size's. It uses the template until it is restored (release, once started): a background rebuild swaps it in between
// creates.
func (m *Manager) sizeTemplateOrigin(ctx context.Context, sh shape) (sandboxOrigin, error) {
	unuse := m.useTemplate(sh.Name)
	tpl, tt, err := m.template(ctx, sh)
	if err != nil {
		unuse()
		return sandboxOrigin{}, err
	}
	unhold := m.holdBases()
	return sandboxOrigin{rootfs: m.sizeTemplateRootfs(tpl), state: filepath.Join(tpl, "state"), mem: filepath.Join(tpl, "mem"), disk: filepath.Join(tpl, fc.DiskFile), source: "snapshot", timings: tt, release: unuse, unhold: unhold, runtime: sizeTemplateRuntime(tpl)}, nil
}

// smallerDisk says the disk a sandbox of size was made with may be smaller than the size's, for growDisk to grow: a
// shared template's, or a template's snapshot built with less than it was asked for (restorableTemplateSnapshot); or a
// snapshot's, which may be from before its sandbox's disk was grown (or of another size, made without memory).
func (o sandboxOrigin) smallerDisk(p proto.CreateParams, size proto.Size) bool {
	switch {
	case o.reshape != nil:
		return size.DiskGiB > o.reshape.DiskGiB
	case p.From != "":
		return true
	case o.templateSnapshot != "":
		return size.DiskGiB > o.templateDiskGiB
	}
	return false
}

// sharedPlan is sharedFor when shared templates are on; nothing fits when they're off.
func (m *Manager) sharedPlan(size proto.Size) (sh shape, fits, ready bool) {
	if !m.sharedOn() {
		return shape{}, false, false
	}
	return m.sharedFor(size)
}

// validateInheritedSticky checks a create's sticky disks with those of the snapshot it is made from (p.From), whose
// clones it inherits on the same drives, and its mounts (validateEffectiveSticky). A snapshot that can't be read is
// startOf's to refuse.
func (m *Manager) validateInheritedSticky(p proto.CreateParams) error {
	if p.From == "" {
		return nil
	}
	unhold := m.holdBases()
	snap, err := m.readSnapshot(p.From)
	unhold()
	if err != nil {
		return nil
	}
	return validateEffectiveSticky(snap.StickyDisks, p.StickyDisks, p.Mounts)
}
