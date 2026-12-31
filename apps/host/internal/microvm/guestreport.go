package microvm

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/images"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// guestReports are what each image has, as the agent in a template on it reported (guestFile), by that image's version
// ("" when the images aren't versioned); a nil report is an agent too old to say. A sandbox is told its own base's:
// with image patching, sandboxes on older versions run beside ones on the current version.
type guestReports struct {
	mu     sync.Mutex
	byBase map[string]*proto.GuestCapabilities
}

// guestFile, in a template, is its agent's capability report. The manager's root keeps each image's too (guestPath),
// from a template or a custom shape's boot (which has no template), so a host that restarts still has them, and a
// sandbox on an older version still has its own once its template has been rebuilt.
const (
	guestFile = "guest.json"
	guestsDir = "guests"
)

// noteGuest keeps what a template's agent reported (nil: an agent too old to say), as what the image version the
// template is on has.
func (m *Manager) noteGuest(dir string, caps *proto.GuestCapabilities) {
	// Even nil: a template with no report mustn't keep the one before it on the same image.
	base := images.VersionOf(m.sizeTemplateRootfs(dir))
	m.keepGuest(base, caps)
	writeGuest(filepath.Join(dir, guestFile), caps)
}

// noteBootGuest keeps what a custom shape's boot on image version base reported: there is no template to keep it in,
// so the root does.
func (m *Manager) noteBootGuest(base string, caps *proto.GuestCapabilities) {
	m.keepGuest(base, caps)
}

// keepGuest is what image version base has, in memory and in the root (guestPath).
func (m *Manager) keepGuest(base string, caps *proto.GuestCapabilities) {
	m.guests.mu.Lock()
	if m.guests.byBase == nil {
		m.guests.byBase = map[string]*proto.GuestCapabilities{}
	}
	m.guests.byBase[base] = caps
	m.guests.mu.Unlock()
	if m.cfg.Root != "" {
		writeGuest(m.guestPath(base), caps)
	}
}

// guestPath is where the root keeps image version base's report: guest.json for images that aren't versioned, as
// before versions, and guests/<version>.json for each version.
func (m *Manager) guestPath(base string) string {
	if base == "" {
		return filepath.Join(m.cfg.Root, guestFile)
	}
	return filepath.Join(m.cfg.Root, guestsDir, base+".json")
}

// writeGuest puts a report in file, or removes it for nil.
func writeGuest(file string, caps *proto.GuestCapabilities) {
	if caps == nil {
		_ = os.Remove(file)
		return
	}
	if raw, err := json.Marshal(caps); err == nil {
		_ = os.MkdirAll(filepath.Dir(file), 0o700)
		_ = fsutil.WriteFileDurably(file, raw, 0o600)
	}
}

// sandboxGuest is what a sandbox's image has: its template's own report, else (a sandbox of the host's image with
// none, such as one of an agent too old to say) the report of the host image version it is on (guestOf).
func (m *Manager) sandboxGuest(s *sandbox) *proto.GuestCapabilities {
	if s.meta.Guest != nil || s.meta.Rootfs != "" {
		return s.meta.Guest
	}
	return m.guestOf(baseOf(s.vmDir()))
}

// guestReport asks a freshly booted guest's agent what its image has, before the image's services start (detection
// reads its files). An injected agent always reports, so an error then is the boot's; an agent too old to say answers
// nil.
func (m *Manager) guestReport(ctx context.Context, client *guest.Client, name string) (*proto.GuestCapabilities, error) {
	capsCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	caps, err := client.Capabilities(capsCtx)
	if err != nil && m.cfg.Initrd != "" {
		return nil, fmt.Errorf("the guest agent's capabilities: %w", err)
	}
	if err != nil {
		m.log.Warn("guest agent's capabilities", "boot", name, "error", err)
		return nil, nil
	}
	return caps, nil
}

// keepAskedGuest keeps what a new sandbox's agent answered when its origin had no report (askGuest). A sandbox made
// from a template keeps it as its own, the host's image's included (the default base before a digest is published),
// as a restore of the template's snapshot has it, whether or not the host's image has a report for its version yet. A
// custom shape's boot of the host's image had no size template to ask what the image has, so it answers for the image
// version it booted on (noteBootGuest): every sandbox of that version shares the report.
func (m *Manager) keepAskedGuest(s *sandbox, fromTemplate bool, origin sandboxOrigin, caps *proto.GuestCapabilities) {
	if fromTemplate || m.pulledRootfs(origin.rootfs) {
		s.meta.Guest = caps
		return
	}
	if caps != nil {
		m.noteBootGuest(baseOf(s.vmDir()), caps)
	}
}

// rebasedGuest asks the guest a rebase has just booted what its image has, unless image version base's report is kept
// already (a template built on it, or an earlier boot): a host on custom shapes alone may have no template on it, and a
// sandbox without its version's report would be offered what that image may lack. An injected agent that can't say
// fails the boot, as for a custom shape's create.
func (m *Manager) rebasedGuest(ctx context.Context, client *guest.Client, base string, size proto.Size) error {
	m.guests.mu.Lock()
	_, known := m.guests.byBase[base]
	m.guests.mu.Unlock()
	if known {
		return nil
	}
	caps, err := m.guestReport(ctx, client, size.Name)
	if err != nil {
		return err
	}
	if caps != nil {
		m.noteBootGuest(base, caps)
	}
	return nil
}

// loadGuest reads a ready template's report, for a host that restarted (its templates are kept), unless its image's is
// already known. A versioned image's is kept in the root too: a template from before reports were kept by version (one
// PinBases has just pinned) would otherwise take its image's report with it when it is rebuilt on another.
func (m *Manager) loadGuest(dir string) {
	base := images.VersionOf(m.sizeTemplateRootfs(dir))
	m.guests.mu.Lock()
	defer m.guests.mu.Unlock()
	if _, known := m.guests.byBase[base]; known {
		return
	}
	var caps proto.GuestCapabilities
	if raw, err := os.ReadFile(filepath.Join(dir, guestFile)); err == nil && json.Unmarshal(raw, &caps) == nil {
		if m.guests.byBase == nil {
			m.guests.byBase = map[string]*proto.GuestCapabilities{}
		}
		m.guests.byBase[base] = &caps
		if base != "" && m.cfg.Root != "" {
			writeGuest(m.guestPath(base), &caps)
		}
	}
}

// loadGuests reads the reports kept for each image version (guestsDir), for a host that restarted.
func (m *Manager) loadGuests() {
	bases := []string{""}
	entries, _ := os.ReadDir(filepath.Join(m.cfg.Root, guestsDir))
	for _, e := range entries {
		if base, ok := strings.CutSuffix(e.Name(), ".json"); ok && images.ValidVersion(base) {
			bases = append(bases, base)
		}
	}
	m.guests.mu.Lock()
	defer m.guests.mu.Unlock()
	for _, base := range bases {
		var caps proto.GuestCapabilities
		if raw, err := os.ReadFile(m.guestPath(base)); err == nil && json.Unmarshal(raw, &caps) == nil {
			if m.guests.byBase == nil {
				m.guests.byBase = map[string]*proto.GuestCapabilities{}
			}
			m.guests.byBase[base] = &caps
		}
	}
}

// guestOf is what the image version base has, as its template's agent reported (nil when no report is known).
func (m *Manager) guestOf(base string) *proto.GuestCapabilities {
	m.guests.mu.Lock()
	defer m.guests.mu.Unlock()
	return m.guests.byBase[base]
}

// ForgetGuests drops the reports kept for image versions a prune removed.
func (m *Manager) ForgetGuests(versions []string) {
	m.guests.mu.Lock()
	defer m.guests.mu.Unlock()
	for _, v := range versions {
		if !images.ValidVersion(v) {
			continue
		}
		delete(m.guests.byBase, v)
		_ = os.Remove(m.guestPath(v))
	}
}
