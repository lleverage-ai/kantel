package microvm

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

type meta struct {
	ID        string            `json:"id"`
	Size      string            `json:"size"`
	State     string            `json:"state"`
	CreatedAt int64             `json:"createdAt"`
	Slot      int               `json:"slot"`
	Pid       int               `json:"pid"`
	CID       uint32            `json:"cid"`
	Memory    bool              `json:"memory"`
	Egress    *proto.Egress     `json:"egress,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	SSHKeys   []string          `json:"sshKeys,omitempty"`
	// GitSigning is the public half of the sandbox's Git signing key, which its identity carries. The private key is
	// never here: the host fetches it from Kantel and holds it in memory only (package signing). SigningVersion tracks
	// the newest accepted signing revision even across clears so older notifications can't roll metadata back.
	GitSigning     *proto.GitSigning `json:"gitSigning,omitempty"`
	SigningVersion int64             `json:"signingVersion,omitempty"`
	Owner          string            `json:"owner,omitempty"`
	// Admission is the placement it was made for (proto.CreateParams.Admission).
	Admission string `json:"admission,omitempty"`
	Error     string `json:"error,omitempty"`
	// HealthAt is the sandbox's healthAt as last written (FeatureExitStamps): its last machine's last health stamp, so a
	// stopped sandbox's exit keeps naming the machine that ended across restarts of the host, and the next machine's
	// stamps start above it.
	HealthAt int64 `json:"healthAt,omitempty"`
	// BootedAt is SandboxInfo.BootedAt: 0 until a start or resume boots the sandbox from its disk.
	BootedAt int64 `json:"bootedAt,omitempty"`
	// GrowDisk: the disk (its file, or the guest's file system) may still be smaller than the size's, as a sandbox
	// restored from a shared template's or a snapshot's disk starts. Set until growDisk has made it the size's, so a
	// stop, a host restart or a snapshot before then doesn't leave it smaller for good.
	GrowDisk bool `json:"growDisk,omitempty"`
	// Rootfs is the root filesystem when it isn't the host's image: a template's (images/templates/<key>.ext4). Its
	// snapshots keep it, so a sandbox made from one reads the same.
	Rootfs string `json:"rootfs,omitempty"`
	// Guest is what its image has when it was made from a template (of a pulled base or of the host's image), as that
	// template's agent reported it (nil: an agent too old to say). Other sandboxes of the host's image have none and
	// report the shared Manager.guest instead. Its snapshots keep it.
	Guest *proto.GuestCapabilities `json:"guest,omitempty"`
	// Mounts are the sandbox's read-only mounts as created, bundles and buckets in one list (no credentials: the host
	// resolves those). MountStatus is how each bundle mount is doing; a bucket mount's is its mounts.Sandbox's.
	Mounts      []proto.Mount       `json:"mounts,omitempty"`
	MountStatus []proto.MountStatus `json:"mountStatus,omitempty"`
	// MountsAt is when MountStatus was last set (SandboxInfo.MountsAt).
	MountsAt int64 `json:"mountsAt,omitempty"`
	// BundleDrives is how many bundle drives its VM has (fixed by the template or snapshot it came from), and
	// BundleSlots the digest of the bundle attached to each ("" none).
	BundleDrives int      `json:"bundleDrives,omitempty"`
	BundleSlots  []string `json:"bundleSlots,omitempty"`
	// StickyDrives is how many sticky drives its VM has (StickyDrives, or none for a VM made before them), and
	// StickyDisks the sticky disks attached to it (sticky.go).
	StickyDrives int          `json:"stickyDrives,omitempty"`
	StickyDisks  []stickyDisk `json:"stickyDisks,omitempty"`
	// Runtime is the portable runtime fingerprint of the machine it runs (fingerprint.go), as it was when it booted,
	// or restored: its snapshots record it. Empty when it can't be told, such as a machine started before it was kept.
	Runtime string `json:"runtime,omitempty"`
	// Imported is the version of a move that made it here from another host (sandboxmove.go): a sandbox.import sent
	// again finds it made, and a create of its ID isn't taken for it.
	Imported string `json:"imported,omitempty"`
	// Exported is the version of the last move that exported it from here (sandboxmove.go): only a delete of that
	// export's copy (DeleteExported) removes it once moved.
	Exported string `json:"exported,omitempty"`
	// SetUpFences are the fences taken of its environment set-ups' files (TakeSetUpFence). Never changed in place.
	SetUpFences proto.SetUpFences `json:"setUpFences,omitempty"`
}

type sandbox struct {
	mu      sync.Mutex
	meta    meta
	dir     string
	machine *fc.Machine
	guest   *guest.Client
	link    *network.Link
	// networkOff: link gets no traffic, as the host couldn't write its rules; its watch tries again (restoreNetwork).
	networkOff bool
	// starting is the runtime of the machine a create or start is starting (fingerprint.go), taken as it launches:
	// meta.Runtime once it runs, and never if its start fails, so a stopped sandbox's memory keeps its own.
	starting string
	// unsaved: meta differs from meta.json (a write failed). A call that would otherwise change nothing, a retried
	// start, writes it before it answers.
	unsaved bool
	// adoptedMounts: the host adopted the sandbox running, with mounts its guest still holds, whose status the host
	// hasn't confirmed with the guest since (ReconcileMounts).
	adoptedMounts atomic.Bool
	// reserved are the bundle images the sandbox waits for, each reserved in the cache from its first wait until its
	// drive links it or the sandbox gives it up (bundles.go: reserveBundles, releaseBundles).
	reserved map[string]func()
	// mountsSeen is what the sandbox last reported of its mounts' states (mountStatus), whose change moves MountsAt on.
	mountsSeen string
	// unresponsive is why its guest agent is taken not to answer (health.go: watchHealth), while it runs; "" while it
	// answers.
	unresponsive string
	// healthAt is when unresponsive was last set (Unix ms), from its machine's start on: SandboxInfo.HealthAt, which
	// orders its reports.
	healthAt int64
	// probe stands in for its guest agent's health in a test (nil: its guest).
	probe healthClient
	// killedFor is why the host itself ended the VM killed (memory.go: KillForMemory), the error that machine's exit is
	// reported with; "" when it didn't.
	killedFor string
	killed    *fc.Machine
	// reclaiming is a Reclaim under way (memory.go), which a stop or snapshot ends first.
	reclaiming *reclaim
	// resets counts the snapshots of its memory as it ran, each of which broke what its guest was being asked (unlocked).
	resets int
	// mounting is held by a refresh of its mounts, which holds mu only before and after its guest takes them.
	mounting sync.Mutex
	// suspends counts its stops that kept its memory (a pause, a move that keeps it), so a call to its guest that
	// broke can tell whether one of them broke it (Exec): the guest's commands carry on in that memory.
	suspends int
	// seen is what info last answered, or its start: what a List says of a sandbox an operation holds, without waiting
	// for its lock. nil for one no one has asked about yet.
	seen atomic.Pointer[proto.SandboxInfo]
	// kept is its record as last written: what EgressOf reads of a sandbox an operation holds.
	kept atomic.Pointer[meta]
}

func (s *sandbox) vmDir() string { return filepath.Join(s.dir, "vm") }

func validID(id string) bool {
	if id == "" || len(id) > 100 || strings.Contains(id, "..") || strings.ContainsAny(id, `/\`) {
		return false
	}
	for _, r := range id {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-') {
			return false
		}
	}
	return true
}

// sandboxDir returns the sandbox directory under Root/sandboxes, anchored to Root so path traversal is rejected.
func (m *Manager) sandboxDir(id string) (string, error) {
	if !validID(id) || strings.Contains(id, "..") || strings.Contains(id, "/") || strings.Contains(id, `\`) {
		return "", &proto.Error{Code: proto.ErrInvalid, Message: "bad sandbox ID"}
	}
	base := filepath.Clean(filepath.Join(m.cfg.Root, "sandboxes"))
	dir := filepath.Clean(filepath.Join(base, id))
	rel, err := filepath.Rel(base, dir)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || !strings.HasPrefix(dir, base+string(filepath.Separator)) {
		return "", &proto.Error{Code: proto.ErrInvalid, Message: "bad sandbox ID"}
	}
	return dir, nil
}

func (m *Manager) get(id string) (*sandbox, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sandboxes[id]
	if !ok {
		return nil, notFound(id)
	}
	return s, nil
}

// readRecord is the record of the sandbox whose directory is dir: fs.ErrNotExist where it has none, and any other error one
// that is there and can't be read, or isn't that sandbox's.
func readRecord(dir string) (meta, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil {
		return meta{}, err
	}
	var rec meta
	if err := json.Unmarshal(raw, &rec); err != nil {
		return meta{}, err
	}
	if rec.ID != filepath.Base(dir) {
		return meta{}, fmt.Errorf("it is the record of %q", rec.ID)
	}
	return rec, nil
}

// Unread is why what the host has of sandbox id isn't known, where it has a record of one that isn't among the tier's: it
// couldn't be read as the host started, and is taken on only as it starts again, put right since or not. Nil where the tier
// has the sandbox, and where there is nothing of it, or only what a create that failed leaves until its VM has gone.
func (m *Manager) Unread(id string) error {
	if !validID(id) || m.Has(id) {
		return nil
	}
	dir := filepath.Join(m.cfg.Root, "sandboxes", id)
	if _, err := os.Lstat(filepath.Join(dir, "meta.json")); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if rec, err := readRecord(dir); err == nil && rec.State == proto.StateStarting {
		return nil
	}
	return conflict("this host has a sandbox %s whose record can't be read, or couldn't as the host started: it is kept for an operator, and kantel-host's log says why", id)
}

func (m *Manager) writeMeta(s *sandbox) error {
	s.meta.HealthAt = s.healthAt
	kept := s.meta
	s.kept.Store(&kept)
	raw, err := json.MarshalIndent(s.meta, "", "  ")
	if err != nil {
		return err
	}
	// Durably: what it holds (its egress, and that egress's revision) is what the host has acknowledged.
	err = fsutil.WriteFileDurably(filepath.Join(s.dir, "meta.json"), raw, 0o600)
	s.unsaved = err != nil
	return err
}

func (m *Manager) info(s *sandbox) proto.SandboxInfo {
	info := proto.SandboxInfo{ID: s.meta.ID, Admission: s.meta.Admission, Tier: Tier, Size: s.meta.Size, State: s.meta.State, Memory: s.meta.Memory, Error: s.meta.Error, CreatedAt: s.meta.CreatedAt, Owner: s.meta.Owner, Base: baseOf(s.vmDir())}
	if info.Base != "" {
		info.BaseAt = baseAtOf(s.vmDir())
	}
	if s.link != nil {
		info.Address = s.link.GuestIP.String()
	}
	// Its own image's report: its template's, else its version's (a template rebuilt on a newer version doesn't change
	// what this one boots).
	info.Guest = m.sandboxGuest(s)
	info.Mounts, info.MountsAt = m.mountStatus(s)
	if s.meta.State == proto.StateRunning && s.unresponsive != "" {
		info.Health, info.HealthReason = proto.HealthUnresponsive, s.unresponsive
	} else if s.meta.State == proto.StateRunning && s.networkOff {
		info.Health, info.HealthReason = proto.HealthUnresponsive, networkOffReason
	}
	// Its machine's last health stamp, from its start on, kept once it stops: with the error of an exit the host didn't
	// cause by a call, it names the machine that ended, so Kantel never takes a late report of it for a later run's.
	info.HealthAt = s.healthAt
	info.BootedAt = s.meta.BootedAt
	info.StickyDisks = stickyStatus(s.meta.StickyDisks)
	seen := info
	s.seen.Store(&seen)
	return info
}

func (m *Manager) emit(s *sandbox) {
	if m.cfg.Events != nil {
		m.cfg.Events(m.info(s))
	}
}

// Has is whether the tier has a sandbox, without waiting for what is being done to it.
func (m *Manager) Has(id string) bool {
	_, err := m.get(id)
	return err == nil
}

// Get is one sandbox.
func (m *Manager) Get(id string) (proto.SandboxInfo, error) {
	s, err := m.get(id)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return m.info(s), nil
}

// List is every sandbox of the tier. It doesn't wait for one an operation holds (a create, a stop, a boot: minutes, at
// worst), which it answers as it was last seen: a host says hello with this list, and one slow operation mustn't keep
// every other sandbox on it out of reach.
func (m *Manager) List() []proto.SandboxInfo {
	m.mu.Lock()
	list := make([]*sandbox, 0, len(m.sandboxes))
	for _, s := range m.sandboxes {
		list = append(list, s)
	}
	m.mu.Unlock()
	out := make([]proto.SandboxInfo, 0, len(list))
	for _, s := range list {
		if !s.mu.TryLock() {
			if seen := s.seen.Load(); seen != nil {
				out = append(out, *seen)
				continue
			}
			s.mu.Lock()
		}
		out = append(out, m.info(s))
		s.mu.Unlock()
	}
	return out
}
