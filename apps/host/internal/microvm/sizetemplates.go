package microvm

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// templateDevices is the devices' part of a template's fingerprint: a snapshot keeps the devices it was made with, so
// a template from before the reporting balloon is made again, and the sandboxes restored from it report their guest's
// memory.
const templateDevices = " devices=balloon-stats"

// templateLock is the lock a template's directory is made under: a named size's, or a shared template's (made on
// first use). nil for any other name: no template is kept for a custom shape.
func (m *Manager) templateLock(name string) *sync.Mutex {
	m.mu.Lock()
	defer m.mu.Unlock()
	lock := m.templates[name]
	if lock == nil && strings.HasPrefix(name, sharedPrefix) {
		lock = &sync.Mutex{}
		m.templates[name] = lock
	}
	return lock
}

// templateShape is the size's part of a template's fingerprint: a snapshot restores the vCPUs and memory it was made
// with, so a size that changes (a new default, or the host's settings) needs a new template.
func templateShape(size proto.Size) string {
	return fmt.Sprintf(" size=%d/%d/%d", size.VCPUs, size.MemoryMiB, size.DiskGiB)
}

// shapeKey is a shape's part of its template's fingerprint: the size's, its bundle and sticky drives (a VM restored
// from it has the drives it was made with, so a template with another number, or one made before sticky drives, is
// rebuilt, not reused while a background rebuild runs), and a shared template's hotpluggable memory and the boot arguments its guest needs to plug it.
func (m *Manager) shapeKey(sh shape) string {
	// The sticky drives before the size, which tests and older keys have at the end of a shape without bundle drives.
	key := fmt.Sprintf(" sticky=%d", StickyDrives) + templateShape(sh.Size)
	if m.cfg.BundleDrives > 0 {
		key += fmt.Sprintf(" bundles=%d", m.cfg.BundleDrives)
	}
	if sh.HotplugMiB > 0 {
		key += fmt.Sprintf(" hotplug=%d args=%q", sh.HotplugMiB, m.bootConfig(sh, "", "", "", 0, 0, 0).BootArgs)
	}
	return key
}

// templateFingerprint is what a shape's template is made with: Firecracker, the kernel, the images, Kernel's
// initramfs when it injects the guest agent (its name has the agent's digest: another agent, or turning injection on
// or off, makes a new template), the devices and the shape. The shape stays last: a template of the same shape on
// other images (or devices) is still used while its replacement builds, with BackgroundTemplates.
func (m *Manager) templateFingerprint(sh shape) string {
	images := []string{m.cfg.Firecracker, m.cfg.Kernel, m.cfg.Rootfs}
	if m.cfg.Initrd != "" {
		images = append(images, m.cfg.Initrd)
	}
	devices := templateDevices
	if m.cfg.Discard {
		// A template from before keeps a disk without discard, and so would every sandbox restored from it; and one
		// from before discard on its sticky drives keeps those without it, so a sticky disk's freed blocks would stay
		// in every version committed from it.
		devices += ",discard,sticky-discard"
	}
	if m.cfg.FreePageReporting {
		// The balloon is a device the snapshot keeps: one made without reporting never reports.
		devices += ",free-page-reporting"
	}
	return fc.Fingerprint(images...) + devices + " boot=" + guest.BrowserSurfaceBootArg + psiBootArg + m.shapeKey(sh)
}

// templateReady says whether the shape's template can be restored now without making it: made for these images, or,
// with BackgroundTemplates, for others but the same shape (template then starts its rebuild and returns it meanwhile).
func (m *Manager) templateReady(sh shape) bool {
	dir := filepath.Join(m.cfg.Root, "templates", sh.Name)
	if _, err := os.Stat(filepath.Join(dir, "ready")); err != nil {
		return false
	}
	made, _ := os.ReadFile(filepath.Join(dir, "images"))
	return string(made) == m.templateFingerprint(sh) || m.cfg.BackgroundTemplates && strings.HasSuffix(string(made), m.shapeKey(sh))
}

// template returns the shape's template snapshot (a named size's, or a shared one), cold-booting one if there is none.
// With BackgroundTemplates, one made with other images (but the same shape) is still returned while its replacement
// builds (base.go).
func (m *Manager) template(ctx context.Context, sh shape) (string, timings, error) {
	size := sh.Size
	lock := m.templateLock(size.Name)
	if lock == nil {
		// A custom shape (or a size this host doesn't have): templates are kept for the named sizes only.
		return "", nil, &proto.Error{Code: proto.ErrInternal, Message: fmt.Sprintf("no template is kept for size %q", size.Name)}
	}
	lock.Lock()
	defer lock.Unlock()
	dir := filepath.Join(m.cfg.Root, "templates", size.Name)
	if _, err := os.Stat(filepath.Join(dir, "ready")); err == nil {
		made, _ := os.ReadFile(filepath.Join(dir, "images"))
		if string(made) == m.templateFingerprint(sh) {
			m.loadGuest(dir)
			return dir, nil, nil
		}
		if m.cfg.BackgroundTemplates && strings.HasSuffix(string(made), m.shapeKey(sh)) {
			// Sandboxes made from it meanwhile are on its images, as their Base says.
			m.rebuildTemplate(sh)
			return dir, nil, nil
		}
		// Made with other images (an update) or another shape: running sandboxes keep their mapping of the old memory file.
		m.log.Info("template is for other images or another shape; rebuilding", "size", size.Name)
	}
	t, err := m.buildTemplate(ctx, sh, dir)
	if err != nil {
		return "", nil, err
	}
	return dir, t, nil
}

// buildTemplate cold-boots a VM of the shape on the current images, waits for its services, and snapshots it into
// dir (replacing what is there), recording the images it was made with and the root filesystem it is over (rootfs).
func (m *Manager) buildTemplate(ctx context.Context, sh shape, dir string) (timings, error) {
	size := sh.Size
	fingerprint := m.templateFingerprint(sh)
	_ = os.RemoveAll(dir)
	t, caps, _, err := m.bootSnapshot(ctx, snapshotBoot{
		dir: dir, name: size.Name, rootfs: m.cfg.Rootfs, size: size, hotplugMiB: sh.HotplugMiB, egress: network.EgressNone,
		record: func(building, rootfs, runtime string) error {
			// And its runtime as it boots (fingerprint.go), which the sandboxes restored from it run.
			if err := os.WriteFile(filepath.Join(building, templateRuntimeFile), []byte(runtime), 0o600); err != nil {
				return err
			}
			return os.WriteFile(filepath.Join(building, "rootfs"), []byte(rootfs), 0o600)
		},
	})
	if err != nil {
		return nil, err
	}
	start := time.Now()
	if sh.HotplugMiB > 0 {
		// The memory file holds every page of the boot memory, most of them never touched (zero): holes cost no disk.
		_ = exec.Command("fallocate", "--dig-holes", filepath.Join(dir, "mem")).Run()
		t.step("holes", &start)
	}
	raw, _ := json.Marshal(map[string]any{"size": size, "hotplugMiB": sh.HotplugMiB, "timings": t, "at": time.Now().UnixMilli()})
	m.noteGuest(dir, caps)
	_ = os.WriteFile(filepath.Join(dir, "images"), []byte(fingerprint), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "ready"), raw, 0o600)
	m.log.Info("template ready", "size", size.Name, "timings", t)
	return t, nil
}

// TemplateTimings is the cold boot of each size's template, as measured when it was made.
func (m *Manager) TemplateTimings() map[string]json.RawMessage {
	out := map[string]json.RawMessage{}
	for _, size := range m.cfg.Sizes {
		if raw, err := os.ReadFile(filepath.Join(m.cfg.Root, "templates", size.Name, "ready")); err == nil {
			out[size.Name] = raw
		}
	}
	return out
}
