package microvm

import (
	"slices"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
)

// Every boot tells the guest this host forwards its browser-surface report, through the initramfs or not, so Kantel's
// image runs Chromium on a display of its own only on a host that would pass the surface on.
func TestBootTellsTheGuestItsBrowserSurfaceIsForwarded(t *testing.T) {
	sh := shape{HotplugMiB: 1024}
	for _, m := range []*Manager{{}, {cfg: Config{Initrd: "/var/lib/kantel-host/initramfs.cpio"}}} {
		for _, s := range []shape{{}, sh} {
			args := m.bootConfig(s, "vmlinux", "", "", 3, 0, 0).BootArgs
			if !slices.Contains(strings.Fields(args), guest.BrowserSurfaceBootArg) {
				t.Errorf("initrd %q, hotplug %d: %q", m.cfg.Initrd, s.HotplugMiB, args)
			}
		}
	}
	// A template from before it was booted without it, so it is made again.
	if fp := (&Manager{}).templateFingerprint(shape{}); !strings.Contains(fp, " boot="+guest.BrowserSurfaceBootArg) {
		t.Errorf("fingerprint %q", fp)
	}
}

// Every boot turns on the guest kernel's pressure figures (off by default in Firecracker's guest config), which its
// agent reads for the sandbox's IO pressure; a template booted without them is made again.
func TestBootTurnsOnTheGuestsPressureFigures(t *testing.T) {
	for _, m := range []*Manager{{}, {cfg: Config{Initrd: "/var/lib/kantel-host/initramfs.cpio"}}} {
		for _, s := range []shape{{}, {HotplugMiB: 1024}} {
			if args := m.bootConfig(s, "vmlinux", "", "", 3, 0, 0).BootArgs; !slices.Contains(strings.Fields(args), "psi=1") {
				t.Errorf("initrd %q, hotplug %d: %q", m.cfg.Initrd, s.HotplugMiB, args)
			}
		}
	}
	if fp := (&Manager{}).templateFingerprint(shape{}); !strings.Contains(fp, "psi=1") {
		t.Errorf("fingerprint %q", fp)
	}
}

// No boot waits for a serial console nobody is at to say its size and type, or tests the kernel's ciphers, whichever init
// it goes by: together most of a second of every start of a stopped sandbox.
func TestBootAsksTheConsoleNothing(t *testing.T) {
	for _, m := range []*Manager{{}, {cfg: Config{Initrd: "/var/lib/kantel-host/initramfs.cpio"}}} {
		args := strings.Fields(m.bootConfig(shape{}, "vmlinux", "", "", 3, 0, 0).BootArgs)
		for _, want := range []string{"systemd.tty.term.console=dumb", "systemd.tty.rows.console=24", "systemd.tty.columns.console=80", "cryptomgr.notests"} {
			if !slices.Contains(args, want) {
				t.Errorf("initrd %q: no %s in %q", m.cfg.Initrd, want, args)
			}
		}
	}
}
