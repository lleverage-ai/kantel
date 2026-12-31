package microvm

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/guestinit"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

const bootArgs = "console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda ro init=/usr/sbin/kantel-init quiet loglevel=3 systemd.show_status=false"

// balloonStatsSeconds is how often a VM's balloon has its guest's memory figures from the guest's driver, for the usage
// samples (every 5 s by default): so a reading is at most this old.
const balloonStatsSeconds = 1

// browserSurfaceBootArg tells the guest image this host forwards its agent's browserSurface report, so the image may
// run Chromium on a display of its own (kantel-browser-display, whose units have it as their condition) rather than
// on the desktop. A host from before it boots the same image with Chromium on the desktop, where its browser view (the
// desktop's page) still shows it: that host would drop the report, and the control plane would never open the
// browser's own stream. A snapshot keeps the command line it booted with, so it is in the template's fingerprint too.
const browserSurfaceBootArg = " " + guest.BrowserSurfaceBootArg

// psiBootArg turns on the guest kernel's pressure figures, which Firecracker's guest config builds in but leaves off
// (CONFIG_PSI_DEFAULT_DISABLED): its agent reads /proc/pressure/io for the sandbox's IO pressure (guest.Stats). A
// sandbox restored from a snapshot made before it keeps its kernel's command line, so has no IO pressure until it is
// cold-booted. In the template's fingerprint too.
const psiBootArg = " psi=1"

// bootConfig is a cold boot of a shape on kernel (kernelFor: its root filesystem's version's), with drives bundle
// drives and sticky sticky drives after them: through Kantel's initramfs when the host injects the agent, with its hotpluggable memory when it has some
// (a shared template).
func (m *Manager) bootConfig(sh shape, kernel, tap, mac string, cid uint32, drives, sticky int) fc.BootConfig {
	cfg := fc.BootConfig{
		VCPUs: sh.VCPUs, MemoryMiB: sh.MemoryMiB, Kernel: kernel, BootArgs: bootArgs, TapDevice: tap, MAC: mac, GuestCID: cid,
		HotplugMiB: sh.HotplugMiB, BalloonStatsSeconds: balloonStatsSeconds, Drives: append(bundleDrives(drives), stickyDrives(sticky, m.cfg.Discard)...),
		Discard: m.cfg.Discard, FreePageReporting: m.cfg.FreePageReporting,
	}
	if m.cfg.Initrd != "" {
		cfg.Initrd, cfg.BootArgs = m.cfg.Initrd, guestinit.BootArgs
	}
	cfg.BootArgs += browserSurfaceBootArg + psiBootArg
	if sh.HotplugMiB > 0 {
		cfg.BootArgs += hotplugBootArgs
	}
	return cfg
}

func (m *Manager) cid() uint32 { return m.nextCID.Add(1) }

// launch starts a VM's Firecracker in vm. from says the files it is to boot (Images) or restore from (Snapshot).
func (m *Manager) launch(ctx context.Context, vm string, from fc.LaunchConfig) (*fc.Machine, error) {
	from.Binary, from.Dir, from.Confine, from.Tap = m.cfg.Firecracker, vm, m.cfg.Confine, true
	return fc.Launch(ctx, from)
}

// drivesOf are the bundle and sticky drives s's VM has.
func (m *Manager) drivesOf(s *sandbox) []fc.Drive {
	return append(bundleDrives(s.meta.BundleDrives), stickyDrives(s.meta.StickyDrives, m.cfg.Discard)...)
}

// boot cold-boots s from its own disk (Start, or a snapshot with no memory), on the kernel of the version its root
// filesystem is (kernelFor): the one it was made on, or a rebase moved it to. ph, when set, has its boot and its guest
// agent's wait.
func (m *Manager) boot(ctx context.Context, s *sandbox, size proto.Size, ph *proto.StartPhases) error {
	start := time.Now()
	vm := s.vmDir()
	// The kernel it boots, and its runtime as it launches with that kernel and the sticky drives it has (none for a
	// sandbox from before them).
	kernel := m.bootKernel(vmRootfs(vm))
	s.starting = m.runtimeOf(vmRootfs(vm), kernel, s.meta.StickyDrives)
	machine, err := m.launch(ctx, vm, fc.LaunchConfig{Images: []string{kernel, m.cfg.Initrd}})
	if err != nil {
		return err
	}
	s.meta.CID = m.cid()
	// Its bundle drives as they are: the guest mounts what is on them once it's up. A drive whose file is gone is empty.
	for i := 0; i < s.meta.BundleDrives; i++ {
		if _, err := os.Stat(filepath.Join(vm, bundleDriveFile(i))); err != nil {
			if err := os.WriteFile(filepath.Join(vm, bundleDriveFile(i)), nil, 0o600); err != nil {
				machine.Kill()
				return err
			}
			if i < len(s.meta.BundleSlots) {
				s.meta.BundleSlots[i] = ""
			}
		}
	}
	// Its sticky drives as they are: the guest mounts them again once it's up (mountSticky).
	if err := keepStickyFiles(s); err != nil {
		machine.Kill()
		return err
	}
	// What was on its way to the memory this boots in place of never reaches this guest.
	if s.guest != nil {
		s.guest.End()
	}
	if err := machine.Boot(ctx, m.bootConfig(shape{Size: size}, kernel, s.link.Tap, s.link.MAC, s.meta.CID, s.meta.BundleDrives, s.meta.StickyDrives)); err != nil {
		machine.Kill()
		return err
	}
	booted(ph, &start)
	client := guest.NewClient(filepath.Join(vm, fc.VsockSocket))
	readyCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	if _, err := client.WaitReady(readyCtx); err != nil {
		machine.Kill()
		return fmt.Errorf("boot: %w (firecracker log: %s)", err, tail(filepath.Join(vm, fc.LogFile)))
	}
	answered(ph, &start)
	s.machine, s.guest = machine, client
	return nil
}

// restore starts a VM in dir/vm from a snapshot (state and memory, with dir/vm/disk.ext4 already in place).
func (m *Manager) restore(ctx context.Context, vmDir, statePath, memPath string, drives []fc.Drive, link network.Link, ph *proto.StartPhases) (*fc.Machine, *guest.Client, error) {
	start := time.Now()
	machine, err := m.launch(ctx, vmDir, fc.LaunchConfig{Snapshot: []string{statePath, memPath}})
	if err != nil {
		return nil, nil, err
	}
	if err := machine.Load(ctx, statePath, memPath, link.Tap, drives); err != nil {
		machine.Kill()
		return nil, nil, fmt.Errorf("%w (firecracker log: %s)", err, tail(filepath.Join(vmDir, fc.LogFile)))
	}
	booted(ph, &start)
	client := guest.NewClient(filepath.Join(vmDir, fc.VsockSocket))
	readyCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if _, err := client.WaitReady(readyCtx); err != nil {
		machine.Kill()
		return nil, nil, err
	}
	answered(ph, &start)
	return machine, client, nil
}

// memFile is where a snapshot's memory is written: the spool when it has room, else path itself. done places it
// at path (or gives the room back when the snapshot failed).
func (m *Manager) memFile(sizeName, path string) (write string, done func(ok bool) error) {
	size, err := m.size(sizeName)
	if err != nil || m.spool == nil {
		return path, func(bool) error { return nil }
	}
	n := int64(size.MemoryMiB) << 20
	spooled := m.spool.reserve(n)
	if spooled == "" {
		return path, func(bool) error { return nil }
	}
	return spooled, func(ok bool) error {
		if !ok {
			m.spool.cancel(spooled)
			return nil
		}
		return m.spool.place(spooled, path)
	}
}

func tail(path string) string {
	raw, _ := os.ReadFile(path)
	if len(raw) > 1500 {
		raw = raw[len(raw)-1500:]
	}
	return strings.TrimSpace(string(raw))
}
