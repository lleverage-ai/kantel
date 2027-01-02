package microvm

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// snapshotBoot is one cold boot made into a snapshot: a size's template, or a template build's.
type snapshotBoot struct {
	// dir gets the snapshot (state, mem, disk.ext4); it is made in dir.building and renamed into place.
	dir string
	// name is what the log calls it.
	name string
	// rootfs is the root filesystem it boots: Rootfs, the host's image, boots the version it resolves to (pinRootfs).
	rootfs string
	size   proto.Size
	// hotplugMiB is the memory it can have plugged after a restore, beyond size's (virtio-mem: a shared template's).
	hotplugMiB int
	// egress is the boot's network mode.
	egress string
	// record writes, in the building directory, the snapshot's own reference to the root filesystem it boots, which
	// moves with it to dir: a prune finds the base there once the VM directory has gone. runtime is the portable
	// runtime it boots with (fingerprint.go).
	record func(building, rootfs, runtime string) error
	// prepare, when set, runs once the guest's services are up and before the snapshot (a template build's setup).
	prepare func(ctx context.Context, client *guest.Client, link network.Link) error
}

// bootSnapshot cold-boots a VM of b.rootfs with an empty disk, waits for its services, prepares it, and snapshots its
// memory and disk into b.dir. It answers what the image has, as its guest agent reported it (nil: an agent too old to
// say), and the root filesystem it booted (b.rootfs, or the host image version Rootfs resolved to). The kernel is that
// root filesystem's version's (kernelFor), chosen with it, so an activation while it builds can't pair one version's
// kernel with another's root filesystem.
func (m *Manager) bootSnapshot(ctx context.Context, b snapshotBoot) (timings, *proto.GuestCapabilities, string, error) {
	t := timings{}
	start := time.Now()
	building := b.dir + ".building"
	// An earlier boot's VM may still be there, working in the directory this one would remove.
	if err := m.stillEnding(filepath.Join(building, "vm")); err != nil {
		return nil, nil, "", err
	}
	_ = os.RemoveAll(building)
	vm := filepath.Join(building, "vm")
	defer m.onceGone(vm, func() { _ = os.RemoveAll(building) })
	if err := os.MkdirAll(vm, 0o700); err != nil {
		return nil, nil, "", err
	}
	rootfs, kernel, err := m.prepareBoot(b, building, vm)
	if err != nil {
		return nil, nil, "", err
	}
	t.step("disk", &start)
	link, err := m.cfg.Network.Add(b.egress)
	if err != nil {
		return nil, nil, "", err
	}
	defer m.onceGone(vm, func() { m.cfg.Network.Remove(link) })
	// So a host that restarts while the boot runs can free its link (reapInterruptedBuilds).
	if err := os.WriteFile(filepath.Join(building, buildSlotFile), []byte(strconv.Itoa(link.Slot)), 0o600); err != nil {
		return nil, nil, "", err
	}
	machine, err := m.launch(ctx, vm, fc.LaunchConfig{Images: []string{kernel, m.cfg.Initrd}})
	if err != nil {
		return nil, nil, "", err
	}
	// Until the process has gone, whatever ended the boot: a template build holds its machine's memory until it returns.
	defer func() {
		machine.Kill()
		<-machine.Done()
	}()
	t.step("launch", &start)
	if err := machine.Boot(ctx, m.bootConfig(shape{Size: b.size, HotplugMiB: b.hotplugMiB}, kernel, link.Tap, link.MAC, m.cid(), m.cfg.BundleDrives, StickyDrives)); err != nil {
		return nil, nil, "", err
	}
	client := guest.NewClient(filepath.Join(vm, fc.VsockSocket))
	defer client.Close()
	caps, err := m.readyBoot(ctx, b, client, link, vm, t, &start)
	if err != nil {
		return nil, nil, "", err
	}
	client.Close()
	if err := machine.Pause(ctx); err != nil {
		return nil, nil, "", err
	}
	if err := machine.Snapshot(ctx, filepath.Join(building, "state"), filepath.Join(building, "mem")); err != nil {
		return nil, nil, "", err
	}
	t.step("snapshot", &start)
	machine.Kill()
	<-machine.Done()
	if err := m.publishBoot(building, vm, b.dir); err != nil {
		return nil, nil, "", err
	}
	return t, caps, rootfs, nil
}

// prepareBoot fills the VM directory vm of a snapshot's boot in building: its root filesystem linked and recorded
// (b.record), a new disk, and its drives. It answers the root filesystem and the kernel it is to boot.
func (m *Manager) prepareBoot(b snapshotBoot, building, vm string) (rootfs, kernel string, err error) {
	// The base is picked and linked under the base lock, and recorded (b.record) before the VM directory goes, so a
	// prune finds it in the building directory, then in the snapshot, from here on.
	unhold := m.holdBases()
	rootfs = m.pinRootfs(b.rootfs)
	// The kernel it boots, and the runtime that makes it (fingerprint.go), which the snapshot keeps.
	kernel = m.bootKernel(rootfs)
	err = m.linkRootfs(vm, rootfs)
	if err == nil && b.record != nil {
		err = b.record(building, rootfs, m.runtimeOf(rootfs, kernel, StickyDrives))
	}
	unhold()
	if err != nil {
		return "", "", err
	}
	if err := newDisk(filepath.Join(vm, fc.DiskFile), b.size.DiskGiB); err != nil {
		return "", "", err
	}
	// Every snapshot has the host's bundle drives, empty: a VM restored from it has the devices it was made with.
	if err := emptyDrives(vm, m.cfg.BundleDrives); err != nil {
		return "", "", err
	}
	// And the sticky drives, empty: a sandbox restored from it attaches its sticky disks to them.
	if err := emptyStickyDrives(vm, StickyDrives); err != nil {
		return "", "", err
	}
	return rootfs, kernel, nil
}

// readyBoot waits until the guest of a snapshot's boot is as the snapshot is to have it: its services up, prepared
// (b.prepare), and its files on its disk. It answers what its image has.
func (m *Manager) readyBoot(ctx context.Context, b snapshotBoot, client *guest.Client, link network.Link, vm string, t timings, since *time.Time) (*proto.GuestCapabilities, error) {
	bootCtx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	if _, err := client.WaitReady(bootCtx); err != nil {
		return nil, fmt.Errorf("template boot: %w (firecracker log: %s)", err, tail(filepath.Join(vm, fc.LogFile)))
	}
	t.step("agent", since)
	if b.hotplugMiB > 0 {
		if err := checkVirtioMem(bootCtx, client); err != nil {
			return nil, fmt.Errorf("template boot: %w", err)
		}
	}
	// What the image has, which detection reads from its files: so before the service wait, whose timeout would
	// otherwise cancel this too.
	caps, err := m.guestReport(ctx, client, b.name)
	if err != nil {
		return nil, fmt.Errorf("template boot: %w", err)
	}
	// What the image says it runs (/etc/kantel/ready), else the desktop, browser and Docker. Not SSH: the image has
	// no host keys, so sshd starts only once a sandbox has its identity.
	if _, err := client.WaitExpected(bootCtx, "desktop", "browser", "docker"); err != nil {
		m.log.Warn("template services not all ready; snapshotting anyway", "template", b.name, "error", err)
	}
	t.step("services", since)
	if b.prepare != nil {
		if err := b.prepare(ctx, client, link); err != nil {
			return nil, err
		}
		t.step("prepare", since)
	}
	_ = client.Sync(ctx)
	return caps, nil
}

// publishBoot moves the snapshot made in building to dir, without the VM directory it was made in, and with how many
// bundle and sticky drives it was made with: a VM restored from it has those (startMachine).
func (m *Manager) publishBoot(building, vm, dir string) error {
	_ = os.Remove(filepath.Join(building, buildSlotFile))
	if err := os.Rename(filepath.Join(vm, fc.DiskFile), filepath.Join(building, fc.DiskFile)); err != nil {
		return err
	}
	_ = os.RemoveAll(vm)
	if err := writeSnapshotDriveCount(building, m.cfg.BundleDrives); err != nil {
		return err
	}
	if err := writeSnapshotStickyCount(building, StickyDrives); err != nil {
		return err
	}
	// Its record of its base moves with it: not while a prune walks the references.
	defer m.holdBases()()
	return os.Rename(building, dir)
}

// buildSlotFile, in a snapshot boot's building directory, is the network slot its machine's link has.
const buildSlotFile = "slot"
