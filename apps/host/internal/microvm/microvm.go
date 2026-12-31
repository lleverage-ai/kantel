// Package microvm is the microVM tier: each sandbox is a Firecracker VM with its own kernel, systemd, Docker, SSH, a
// desktop and Chromium, and /dev/kvm when the host CPU nests.
//
// How a sandbox is fast to get:
//
//   - Template snapshots. For each size the host cold-boots one VM once, waits until every service is up, and
//     snapshots it (memory and disk). A new sandbox restores that snapshot instead of booting: the memory file is
//     mapped copy-on-write (MAP_PRIVATE), so every sandbox shares its unchanged pages.
//   - No warm pool. The host keeps no idle running VMs waiting for a create: a create restores a snapshot.
//   - Stop keeps memory. A stop snapshots memory and disk, so resume is a restore, not a boot, and the sandbox's
//     processes carry on.
//
// On disk (Root, default /var/lib/kantel-host):
//
//	images/vmlinux, images/sandbox.ext4      the kernel and the shared read-only root filesystem (with image
//	                                          patching, links to images/current: package images, base.go)
//	templates/<size>/{state,mem,disk.ext4}    each size's template snapshot (rootfs: the image it was made on)
//	sandboxes/<id>/meta.json                  the sandbox's record
//	sandboxes/<id>/vm/                        Firecracker's working directory: rootfs.ext4 (a link to the image),
//	                                          disk.ext4 (the sandbox's own disk), state and mem after a stop
//	                                          bundle<n>.erofs (its bundle drives: an empty file, or a link to a bundle's
//	                                          image in the host's bundle cache; bundles.go), sticky<n>.ext4 (its
//	                                          sticky drives: an empty file, or its clone of a sticky disk; sticky.go)
//	sticky/<disk>/<version>.img               the sticky disk versions the host holds (sticky.go)
//	snapshots/<id>/{meta.json,disk.ext4,...}  automatic and saved snapshots, with links to the bundle images attached
//	images/templates/<key>.ext4               templates' root filesystems, made from their pulled bases (rootfs.go)
//	template-snapshots/<id>/                  templates' snapshots (templates.go), never under snapshots/
package microvm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/hostinfo"
	"github.com/lleverage-ai/kantel/apps/host/internal/images"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Tier is the microVM tier's name.
const Tier = "microvm"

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
	Error          string            `json:"error,omitempty"`
	// HealthAt is the sandbox's healthAt as last written (FeatureExitStamps): its last machine's last health stamp, so a
	// stopped sandbox's exit keeps naming the machine that ended across restarts of the host, and the next machine's
	// stamps start above it.
	HealthAt int64 `json:"healthAt,omitempty"`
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
}

type sandbox struct {
	mu      sync.Mutex
	meta    meta
	dir     string
	machine *fc.Machine
	guest   *guest.Client
	link    *network.Link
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
	// suspends counts its stops that kept its memory (a pause, a move that keeps it), so a call to its guest that
	// broke can tell whether one of them broke it (Exec): the guest's commands carry on in that memory.
	suspends int
	// seen is what info last answered, or its start: what a List says of a sandbox an operation holds, without waiting
	// for its lock. nil for one no one has asked about yet.
	seen atomic.Pointer[proto.SandboxInfo]
}

func (s *sandbox) vmDir() string { return filepath.Join(s.dir, "vm") }

// Manager runs the tier.
type Manager struct {
	cfg       Config
	log       *slog.Logger
	mu        sync.Mutex
	sandboxes map[string]*sandbox
	// templates are the template directories' locks, by name: a named size's (with shared templates off) or a
	// shared template's (shared-<n>vcpu, made on first use).
	templates map[string]*sync.Mutex
	// shared is the shared templates' shape when Config.SharedTemplate is on, and sharedOff set once the guest
	// kernel turns out unable to grow one. preparing are the vCPU counts whose template is being made in the
	// background, sharedFailed when a count's last failed.
	shared       *sharedConfig
	sharedOff    atomic.Bool
	preparing    map[int]bool
	sharedFailed map[int]time.Time
	// sharedDeferred: until when a count whose template had no room on the host waits (holdOwnBuild).
	sharedDeferred map[int]time.Time
	// sizeTemplatesDropped: the named sizes' templates (from shared templates off, or a host from before them) are
	// removed once, when a shared template is first ready.
	sizeTemplatesDropped sync.Once
	nextCID              atomic.Uint32
	closed               atomic.Bool
	// bg is the background template builds' context, ended by Close, which waits for builders (counted, under mu, only
	// while not closed) to settle: their VMs are disposable, unlike sandboxes', which outlive the daemon.
	bg       context.Context
	bgStop   context.CancelFunc
	builders sync.WaitGroup
	// holdGrowth (tests) makes growDisk give up as a stop or a restart before it would: the growth stays pending.
	holdGrowth atomic.Bool
	// statfs measures the file system a stop's snapshot goes on (roomForSnapshot): syscall.Statfs when nil, tests
	// replace it.
	statfs func(path string, st *syscall.Statfs_t) error
	// snapshotRoom guards snapshotReserved: the bytes snapshots and sticky disks' full copies have been let copy and
	// haven't finished copying, which the file system's free space doesn't show yet (reserveRoom).
	snapshotRoom     sync.Mutex
	snapshotReserved int64
	spool            *spool
	// inUse is held (read) from picking a template until restoring it, so a background rebuild swaps it in between
	// creates (base.go): a named size's (made in New) or a shared template's (made on first use), by name.
	inUse map[string]*sync.RWMutex
	// rebuilding are the templates being rebuilt in the background, by name; rebuild does it (swapTemplate when nil,
	// tests replace it).
	rebuilding map[string]bool
	rebuild    func(ctx context.Context, sh shape) error
	// bases is the base lock: read while a reference to an image version is made or moved, written by a prune from its
	// walk of what is in use until its removals (base.go).
	bases sync.RWMutex
	// autoMu is held while automatic snapshots are removed (pruneAuto, a sandbox's delete) and while one is kept as a
	// saved snapshot (KeepSnapshot), so a keep never links a snapshot half removed. Taken after bases, never before.
	autoMu sync.Mutex
	// pinning serialises PinBases; pinned is its first success (base.go).
	pinning sync.Mutex
	pinned  atomic.Bool
	// guests are what each image has, as the agent in a template on it reported (guestFile), by that image's version
	// ("" when the images aren't versioned); a nil report is an agent too old to say. A sandbox is told its own base's:
	// with image patching, sandboxes on older versions run beside ones on the current version.
	guestsMu sync.Mutex
	guests   map[string]*proto.GuestCapabilities
	// hostMemoryMiB is the machine's memory, a custom shape's ceiling (0: unknown, no ceiling but the sanity cap).
	hostMemoryMiB int64
	// tpl is templates' root filesystems and snapshots (templates.go).
	tpl *templateCache
	// snapshotMaps is saved snapshots' block maps (snapshotsync.go).
	snapshotMaps snapshotMaps
	// snapshotRetired are the snapshots deleted on this host since it started, which no fetch from a peer publishes
	// again (snapshotsync.go); under autoMu.
	snapshotRetired map[string]bool
	// builds are the template builds admitted and not yet ended, by snapshot ID, with their machines: guarded by mu,
	// with sandboxes, so a create and a build are admitted one at a time against what both hold.
	builds map[string]proto.Size
	// resuming are the stopped sandboxes admitted to start again (Resume) and not yet running, by ID, with the memory
	// and disk each holds meanwhile (holdResume): guarded by mu, as builds are.
	resuming map[string]proto.Size
	// ownBuilds are the tier's own background template builds (a shared template's, or a template's rebuild on new
	// images) admitted and not yet ended, with their machines (holdOwnBuild): held as builds are, but no control plane
	// asked for them, so TemplateBuilds counts them without naming them. Guarded by mu; ownBuildSeq names them.
	ownBuilds   map[int]proto.Size
	ownBuildSeq int
	// prepareOnce starts the shared templates' preparation once (PrepareTemplates).
	prepareOnce sync.Once
	// stickyMu guards the sticky disk versions the host holds (sticky.go): read while one is cloned, written while one
	// is added or removed.
	stickyMu sync.RWMutex
	// holdingsGen advances whenever this manager publishes, maps or deletes a sticky disk version, template root
	// filesystem, template snapshot or saved snapshot, so callers can reuse cached holdings between changes.
	holdingsGen atomic.Uint64
	// stickyCommits are the versions being committed now, by "<disk>/<version>" (reserveStickyVersion). Guarded by
	// stickyMu.
	stickyCommits map[string]bool
	// stickyMaps are the sticky disk versions' block maps being made now, by "<disk>/<version>" (startStickyMap), and
	// stickyDigests each map's digest as last read (stickyMapDigest). Guarded by stickyMapMu.
	stickyMapMu   sync.Mutex
	stickyMaps    map[string]*stickyMapJob
	stickyDigests map[string]stickyDigest
	// stickyAnswering are the versions published whose commit isn't answered yet, by "<disk>/<version>", each until
	// when it is kept from a prune at most (pinStickyAnswer). Guarded by stickyMu.
	stickyAnswering map[string]time.Time
	// holdMaps (tests), when set, holds every block map started meanwhile once its files are open.
	holdMaps *mapHold
	// fingerprints is the CPU and the runtime's files, as fingerprint.go reads them.
	fingerprints fingerprints
	// templateMaps are the template snapshots' block maps being made, and their manifests' digests; templateFetches
	// keeps a fetch of one deleted from publishing it (templatesync.go).
	templateMaps    templateMaps
	templateFetches templateFetches
	// moves are sandboxes moved to and from this host (sandboxmove.go).
	moves sandboxMoves
}

func New(cfg Config) (*Manager, error) {
	if cfg.AutoSnapshots <= 0 {
		cfg.AutoSnapshots = 5
	}
	if len(cfg.Sizes) == 0 {
		cfg.Sizes = DefaultSizes
	}
	if cfg.Log == nil {
		cfg.Log = slog.Default()
	}
	for _, dir := range []string{"templates", "sandboxes", "snapshots"} {
		if err := os.MkdirAll(filepath.Join(cfg.Root, dir), 0o700); err != nil {
			return nil, err
		}
	}
	m := &Manager{cfg: cfg, log: cfg.Log.With("tier", Tier), sandboxes: map[string]*sandbox{}, templates: map[string]*sync.Mutex{}, inUse: map[string]*sync.RWMutex{}, rebuilding: map[string]bool{}, preparing: map[int]bool{}, sharedFailed: map[int]time.Time{}}
	m.bg, m.bgStop = context.WithCancel(context.Background())
	if !canReflink(filepath.Join(cfg.Root, "snapshots")) {
		m.log.Warn("the host's file system has no reflinks, so each sandbox made or forked from a snapshot copies its whole disk; XFS or btrfs clones it at once", "root", cfg.Root)
	}
	// Template builds a previous run left (it stopped or crashed mid-build) are ended by reapInterruptedBuilds, below.
	m.hostMemoryMiB = hostinfo.MemoryMiB()
	m.shared = sharedShape(cfg, m.hostMemoryMiB, defaultCPUs())
	m.nextCID.Store(uint32(time.Now().UnixMilli()%100000) + 100)
	m.spool = newSpool(cfg.SpoolDir, cfg.SpoolMaxMiB<<20, m.log)
	// Each image's report, a custom shape's boot's included; a host from before the root kept them has its templates'.
	m.loadGuests()
	m.tpl = newTemplateCache(cfg.Root, execRunner, cfg.TemplateRegistry)
	m.tpl.rootfs.pool = cfg.Pool
	for _, size := range cfg.Sizes {
		m.templates[size.Name] = &sync.Mutex{}
		m.inUse[size.Name] = &sync.RWMutex{}
		// What the image has, before any sandbox needs a template: from one made before a restart.
		m.loadGuest(filepath.Join(cfg.Root, "templates", size.Name))
	}
	// Warm VMs a host before warm pools were removed left behind: ended, with their directory.
	entries, _ := os.ReadDir(filepath.Join(cfg.Root, "pool"))
	for _, e := range entries {
		dir := filepath.Join(cfg.Root, "pool", e.Name())
		fc.KillLeftover(filepath.Join(dir, "vm"))
		fc.KillLeftover(dir)
		_ = os.RemoveAll(dir)
	}
	_ = os.Remove(filepath.Join(cfg.Root, "pool"))
	// Before anything reads them: disk copies the previous run left with no record (a crash, or a full disk).
	m.reapUnpublished()
	if err := m.adopt(); err != nil {
		return nil, err
	}
	// After adopt, which takes the running sandboxes' network slots: a build's or an unfinished create's is freed only if
	// no sandbox has it.
	m.reapInterruptedBuilds()
	m.reapInterruptedCreates()
	// After adopt: a fork it found running has its disk already, and keeps the memory it has mapped.
	m.reapTransientSnapshots()
	m.adoptMappedMemory()
	if err := m.PinBases(); err != nil {
		// Retried before each image update and prune, which wait for it.
		m.log.Warn("couldn't pin everything to its images; image updates and prunes wait until it is", "error", err)
	}
	// A template from before its base was recorded is on a version now it is pinned: its report is that version's.
	for _, size := range cfg.Sizes {
		m.loadGuest(filepath.Join(cfg.Root, "templates", size.Name))
	}
	if m.shared != nil && cfg.Budget == nil {
		// Made now, on disk, so the first create restores one rather than booting: they cost disk, not memory. With a
		// budget, once it can say what is free (PrepareTemplates).
		m.PrepareTemplates()
	}
	// Memory files a previous run spooled and hadn't yet moved to disk.
	m.spool.adopt(spoolLinks(cfg.Root))
	// Block maps of the sticky disk versions committed before them, and of templates' root filesystems made before them.
	m.mapOldSticky(m.bg)
	m.mapOldRootfs()
	// And of template snapshots, for peers to fetch (templatesync.go).
	m.mapOldTemplates()
	// And of saved snapshots.
	m.mapOldSnapshots()
	return m, nil
}

func notFound(id string) error {
	return &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no sandbox %s on this host", id)}
}

func conflict(format string, args ...any) error {
	return &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf(format, args...)}
}

func (m *Manager) writeMeta(s *sandbox) error {
	s.meta.HealthAt = s.healthAt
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
	info := proto.SandboxInfo{ID: s.meta.ID, Tier: Tier, Size: s.meta.Size, State: s.meta.State, Memory: s.meta.Memory, Error: s.meta.Error, CreatedAt: s.meta.CreatedAt, Owner: s.meta.Owner, Base: baseOf(s.vmDir())}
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
	}
	// Its machine's last health stamp, from its start on, kept once it stops: with the error of an exit the host didn't
	// cause by a call, it names the machine that ended, so Kantel never takes a late report of it for a later run's.
	info.HealthAt = s.healthAt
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

// adopt picks up the sandboxes a previous run of the host left: running VMs whose Firecracker is still alive keep
// running; the rest are stopped. Creates it left unfinished (starting) aren't sandboxes: reapInterruptedCreates ends them.
func (m *Manager) adopt() error {
	entries, err := os.ReadDir(filepath.Join(m.cfg.Root, "sandboxes"))
	if err != nil {
		return err
	}
	for _, e := range entries {
		dir := filepath.Join(m.cfg.Root, "sandboxes", e.Name())
		raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
		if err != nil {
			continue
		}
		s := &sandbox{dir: dir}
		if err := json.Unmarshal(raw, &s.meta); err != nil || s.meta.State == proto.StateStarting {
			continue
		}
		// Its last machine's stamp: a stopped sandbox's exit keeps it, and a later machine's stamps start above it.
		s.healthAt = s.meta.HealthAt
		if s.meta.State == proto.StateRunning {
			machine, err := fc.Attach(s.vmDir(), s.meta.Pid)
			if err == nil {
				// Its API asked once, for the log: one that doesn't answer can't be paused, so the VM runs on as it is and its
				// stop ends it cold (its disk kept, its memory lost), as Stop does for any VM that won't pause.
				actx, cancel := context.WithTimeout(context.Background(), adoptAPITimeout)
				if err := machine.Barrier(actx); err != nil {
					m.log.Warn("adopted a running sandbox whose Firecracker API doesn't answer; its stop will be cold", "sandbox", s.meta.ID, "pid", s.meta.Pid, "error", err)
				}
				cancel()
				link := m.cfg.Network.LinkFor(s.meta.Slot, egressMode(s.meta.Egress))
				if err := m.cfg.Network.Adopt(link); err != nil {
					m.log.Warn("adopted sandbox's network rules", "sandbox", s.meta.ID, "error", err)
				}
				s.machine, s.link = machine, &link
				s.guest = guest.NewClient(filepath.Join(s.vmDir(), fc.VsockSocket))
				m.attach(s, link.Slot)
				m.watch(s, machine)
				if m.cfg.Signing != nil {
					if v := s.signingVersion(); v > 0 {
						m.cfg.Signing.Store().Require(s.meta.ID, v)
					}
				}
				m.listenSigning(s)
				if mt := m.mountsOf(s); mt != nil {
					// The guest's mounts are still up: serve them again (each lists its prefix when first asked). Their
					// status is pending until ReconcileMounts confirms them with the guest, once the host is connected.
					if err := mt.Listen(s.vmDir(), fc.VsockSocket); err != nil {
						m.log.Warn("adopted sandbox's mounts", "sandbox", s.meta.ID, "error", err)
					}
					s.adoptedMounts.Store(true)
				}
				m.sandboxes[s.meta.ID] = s
				// A bundle still being built when the host stopped: build it again, and attach it then.
				m.finishBundles(s)
				// A commit the previous run had under way may have left a sticky disk frozen.
				m.thawStickyAfterRestart(s)
				m.log.Info("adopted running sandbox", "sandbox", s.meta.ID, "pid", s.meta.Pid)
				if s.meta.GrowDisk {
					// The previous run answered its create but restarted before growing its disk.
					if size, err := m.size(s.meta.Size); err == nil {
						go m.growDisk(s, size.DiskGiB)
					}
				}
				continue
			}
		}
		if s.meta.State != proto.StateStopped {
			s.meta.State = proto.StateStopped
			s.meta.Error = "the host restarted while it ran"
			// The kernel's out-of-memory killer ended it, which, before kantel-host's unit kept running past such a kill
			// (OOMPolicy=continue), also restarted the host: that is the cause to report.
			if s.meta.Pid > 0 && m.oomKilled(s.meta.Pid) {
				s.meta.Error = OOMExit
			}
			// Stamped now: after its machine's start, before any later machine's, so Kantel takes the report of this exit
			// (the hello's) only for the run that machine was. One already stopped keeps the stamp its exit had.
			s.healthAt = max(time.Now().UnixMilli(), s.healthAt+1)
			_ = m.writeMeta(s)
		}
		m.sandboxes[s.meta.ID] = s
	}
	return nil
}

// OOMExit is what a microVM's exit is reported with when the kernel's out-of-memory killer ended its VM.
const OOMExit = "the host ran out of memory, and the kernel stopped this sandbox's VM to free it"

// oomKilled says whether the kernel's out-of-memory killer ended Firecracker process pid (Config.OOMKilled).
func (m *Manager) oomKilled(pid int) bool {
	if m.cfg.OOMKilled != nil {
		return m.cfg.OOMKilled(pid)
	}
	return hostinfo.OOMKilled(pid, "firecracker")
}

// watch marks a sandbox stopped (with an error) when its VM exits without being asked to, and watches its guest
// agent's health while it runs (watchHealth).
func (m *Manager) watch(s *sandbox, machine *fc.Machine) {
	// Healthy, as of now: a machine's first health has a time too, so Kantel orders it against what it took of the
	// machine before (an unresponsive report from before a restart of the host, say).
	s.setUnresponsive("")
	// Written before the boot answers with it (FeatureExitStamps): Kantel fences this machine's exit by it, so a restart
	// of the host must never leave the stamp behind it, even if the host's clock has gone back.
	_ = m.writeMeta(s)
	m.watchHealth(s, machine)
	go func() {
		<-machine.Done()
		s.mu.Lock()
		defer s.mu.Unlock()
		killedFor := ""
		if s.killed == machine {
			killedFor, s.killedFor, s.killed = s.killedFor, "", nil
		}
		if s.machine != machine {
			return
		}
		s.machine = nil
		if s.unresponsive != "" {
			s.setUnresponsive("")
		}
		if s.link != nil {
			m.cfg.Network.Remove(*s.link)
			m.detach(s.link.Slot)
			s.link = nil
		}
		if mt := m.mountsOf(s); mt != nil {
			mt.Close()
		}
		m.closeSigning(s)
		s.meta.State = proto.StateStopped
		s.meta.Memory = false
		s.meta.Error = "the VM exited"
		if killedFor != "" {
			s.meta.Error = killedFor
		} else {
			// The counted cause is read for every exit the host didn't cause, so a kill the kernel's log names for this VM
			// is also counted as explained, and doesn't explain another VM's exit later.
			counted := ""
			if m.cfg.ExitCause != nil {
				counted = m.cfg.ExitCause()
			}
			if m.oomKilled(machine.Pid()) {
				s.meta.Error = OOMExit
			} else if counted != "" {
				s.meta.Error = counted
			}
		}
		s.meta.Pid = 0
		_ = m.writeMeta(s)
		m.log.Warn("sandbox VM exited", "sandbox", s.meta.ID)
		m.emit(s)
	}()
}

// reapInterruptedBuilds ends the snapshot boots (size templates' and template builds') a previous run of the host left
// running in their building directories, when it stopped without ending them (a crash, or an update's exit): each
// Firecracker is killed and gone before New returns, its link is removed, and its building directory with it, so
// none of their memory, disk or network slots is in use, unaccounted, once the tier takes work. Their builds failed
// with the run; a retry builds again. Finished snapshots and running sandboxes (adopted already) are left as they are.
// The helper containers of root filesystems being made go the same way (rootfsBuilder.reap).
func (m *Manager) reapInterruptedBuilds() {
	adopted := m.adoptedSlots()
	var dirs []string
	for _, parent := range []string{"templates", templateSnapshotsDir} {
		found, _ := filepath.Glob(filepath.Join(m.cfg.Root, parent, "*.building"))
		dirs = append(dirs, found...)
	}
	for _, dir := range dirs {
		fc.KillLeftover(filepath.Join(dir, "vm"))
		raw, err := os.ReadFile(filepath.Join(dir, buildSlotFile))
		slot, convErr := strconv.Atoi(strings.TrimSpace(string(raw)))
		if err == nil && convErr == nil {
			m.removeLeftoverLink(slot, adopted)
		}
		if err := os.RemoveAll(dir); err != nil {
			m.log.Warn("interrupted build's directory", "dir", dir, "error", err)
			continue
		}
		m.log.Info("ended a snapshot boot the host's previous run left", "dir", dir)
	}
	m.reapInterruptedBuilders(adopted)
	if m.tpl != nil {
		m.tpl.rootfs.reap()
	}
}

// reapInterruptedCreates ends the creates a previous run of the host left unfinished when it stopped (a crash, or an
// update's exit) while their machine started or ran its template's setup, which can take many minutes: each sandbox
// recorded as starting (startMachine records it before its machine starts) has its Firecracker killed and gone, its
// link removed, and its directory with them, before New returns, so none of its memory, disk or network slot is in
// use, unaccounted, once the tier takes work. It isn't adopted as a sandbox, since its setup may have run only in
// part: its create failed with the run, as one that fails does, so the host doesn't have it and a retry of the create
// (the control plane's, from the sandbox's saved recipe) makes it again under the same ID.
func (m *Manager) reapInterruptedCreates() {
	adopted := m.adoptedSlots()
	entries, _ := os.ReadDir(filepath.Join(m.cfg.Root, "sandboxes"))
	for _, e := range entries {
		dir := filepath.Join(m.cfg.Root, "sandboxes", e.Name())
		raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
		if err != nil {
			continue
		}
		var started meta
		if err := json.Unmarshal(raw, &started); err != nil || started.State != proto.StateStarting {
			continue
		}
		fc.KillLeftover(filepath.Join(dir, "vm"))
		m.removeLeftoverLink(started.Slot, adopted)
		if err := os.RemoveAll(dir); err != nil {
			m.log.Warn("interrupted create's directory", "dir", dir, "error", err)
			continue
		}
		m.log.Info("ended a create the host's previous run left unfinished", "sandbox", started.ID)
	}
}

// reapUnpublished deletes, when the host starts, the sandbox and snapshot directories a previous run began and never
// published: one with no meta.json. A snapshot's meta.json is written last (liveSnapshot, saveSnapshot), and a
// create's first after its disk is copied (startMachine, restoreParallel), so a crash or a full disk in between leaves
// a disk copy that adopt, reapInterruptedCreates and every listing pass over, which nothing would ever delete. One
// whose meta.json is there but doesn't decode is left, with a warning: records are written durably now, but an older
// host's could be torn, and that directory may hold a sandbox's only disk. Only at startup, when no create or snapshot
// is under way, and only directories directly under sandboxes/ and snapshots/: their contents are removed without
// following links (a sandbox's root filesystem and bundle drives, a snapshot's spooled memory), and a sandbox's
// Firecracker, if one was launched, is ended first. Its network link, made before its record, is the one thing left:
// the slot is known only from that record.
func (m *Manager) reapUnpublished() {
	for _, kind := range []string{"sandboxes", "snapshots"} {
		root := filepath.Join(m.cfg.Root, kind)
		entries, _ := os.ReadDir(root)
		for _, e := range entries {
			// A link, a file or a name no ID has isn't the host's to remove.
			if !e.IsDir() || !validID(e.Name()) {
				continue
			}
			dir := filepath.Join(root, e.Name())
			raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
			if err == nil {
				// Decoded as adopt and readSnapshot decode it.
				var record any = &meta{}
				if kind == "snapshots" {
					record = &snapshotMeta{}
				}
				if json.Unmarshal(raw, record) != nil {
					m.log.Warn("a record that doesn't decode; leaving its directory for an operator", "dir", dir, "bytes", dirUsage(dir))
				}
				continue
			}
			if !errors.Is(err, os.ErrNotExist) {
				// Unreadable for another reason (an I/O error): it may be whole.
				m.log.Warn("couldn't read a record; leaving its directory", "dir", dir, "error", err)
				continue
			}
			if kind == "sandboxes" {
				fc.KillLeftover(filepath.Join(dir, "vm"))
			}
			size := dirUsage(dir)
			if err := os.RemoveAll(dir); err != nil {
				m.log.Warn("an unpublished directory the host's previous run left", "dir", dir, "error", err)
				continue
			}
			m.log.Info("deleted an unpublished directory the host's previous run left", "dir", dir, "bytes", size)
		}
	}
}

// reapTransientSnapshots deletes the live forks' snapshots (snapshotMeta.Transient) a previous run left: one whose fork
// was made, or failed, before it could delete it, or whose fork was cut short (reapInterruptedCreates) after taking its
// disk. None is restored again.
func (m *Manager) reapTransientSnapshots() {
	entries, _ := os.ReadDir(filepath.Join(m.cfg.Root, "snapshots"))
	for _, e := range entries {
		if snap, err := m.readSnapshot(e.Name()); err == nil && snap.Transient {
			if err := os.RemoveAll(m.snapshotDir(snap.ID)); err != nil {
				m.log.Warn("a live fork's leftover snapshot", "snapshot", snap.ID, "error", err)
				continue
			}
			m.log.Info("deleted a live fork's snapshot the host's previous run left", "snapshot", snap.ID)
		}
	}
}

// keepMapped keeps a running fork's spooled memory file, and the spool's charge for it, until its machine exits: its
// Firecracker maps the file, so the RAM is in use until then whether or not the file is deleted. After a daemon
// restart, adoptMappedMemory finds it again in the machine's mappings.
func (m *Manager) keepMapped(id, spooled string) {
	var machine *fc.Machine
	if s, err := m.get(id); err == nil {
		s.mu.Lock()
		machine = s.machine
		s.mu.Unlock()
	}
	if machine == nil {
		m.spool.cancel(spooled)
		return
	}
	m.releaseOnExit(machine, spooled)
}

// releaseOnExit gives back a fork's spooled memory once its machine has exited, however it ends.
func (m *Manager) releaseOnExit(machine *fc.Machine, spooled string) {
	go func() {
		<-machine.Done()
		m.spool.cancel(spooled)
	}()
}

// spoolLinks are the memory files that may be links to spooled files: the sandboxes' and the snapshots'.
func spoolLinks(root string) []string {
	vmMems, _ := filepath.Glob(filepath.Join(root, "sandboxes", "*", "vm", "mem"))
	snapMems, _ := filepath.Glob(filepath.Join(root, "snapshots", "*", "mem"))
	return append(vmMems, snapMems...)
}

// adoptMappedMemory, after the daemon restarts, deals with the spooled files no sandbox or snapshot links to (those that
// are linked, spool.adopt queues for the disk): one a running machine maps, a live fork's, is counted again until that
// machine exits; any other, such as an interrupted live fork's, is deleted. A fork's mapping is found in its
// Firecracker's /proc maps, so nothing about it needs to have been written down before the restart.
func (m *Manager) adoptMappedMemory() {
	if m.cfg.SpoolDir == "" {
		return
	}
	dir := filepath.Clean(m.cfg.SpoolDir)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	linked := map[string]bool{}
	for _, link := range spoolLinks(m.cfg.Root) {
		if dest, err := os.Readlink(link); err == nil {
			linked[dest] = true
		}
	}
	mapped := map[string]*fc.Machine{}
	for _, s := range m.sandboxes {
		// Under its lock: adopt's watch clears it when the machine exits.
		s.mu.Lock()
		machine := s.machine
		s.mu.Unlock()
		if machine != nil {
			for _, path := range mappedFiles(machine.Pid(), dir) {
				mapped[path] = machine
			}
		}
	}
	for _, e := range entries {
		path := filepath.Join(dir, e.Name())
		if !strings.HasSuffix(e.Name(), ".mem") || linked[path] {
			continue
		}
		if machine := mapped[path]; machine != nil && m.spool.adoptMapped(path) {
			m.releaseOnExit(machine, path)
			m.log.Info("counting a running fork's spooled memory again", "file", path)
			continue
		}
		// Mapped with the spool now off, it is unlinked: the RAM goes when the machine does.
		if err := os.Remove(path); err == nil {
			m.log.Info("deleted spooled memory nothing uses", "file", path)
		}
	}
}

// mappedFiles are the files under dir that process pid maps (/proc/<pid>/maps).
func mappedFiles(pid int, dir string) []string {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/maps", pid))
	if err != nil {
		return nil
	}
	seen := map[string]bool{}
	var out []string
	for _, line := range strings.Split(string(raw), "\n") {
		// address perms offset dev inode path, the path last (and possibly with spaces).
		fields := strings.Fields(line)
		if len(fields) < 6 {
			continue
		}
		path := strings.TrimSuffix(strings.Join(fields[5:], " "), " (deleted)")
		path = strings.TrimPrefix(path, fc.Pinned)
		if strings.HasPrefix(path, dir+"/") && !seen[path] {
			seen[path] = true
			out = append(out, path)
		}
	}
	return out
}

// adoptedSlots are the network slots of the sandboxes adopt found running.
func (m *Manager) adoptedSlots() map[int]bool {
	adopted := map[int]bool{}
	for _, s := range m.sandboxes {
		if s.link != nil {
			adopted[s.link.Slot] = true
		}
	}
	return adopted
}

// removeLeftoverLink removes the link a machine a previous run of the host left had in slot, unless a sandbox adopted
// running has that slot (a record of it gone stale).
func (m *Manager) removeLeftoverLink(slot int, adopted map[int]bool) {
	if slot > 0 && !adopted[slot] && m.cfg.Network != nil {
		m.cfg.Network.Remove(m.cfg.Network.LinkFor(slot, network.EgressNone))
	}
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
		// Until it is restored (release, once started): a background rebuild swaps the template in between creates.
		unuse := m.useTemplate(sh.Name)
		tpl, tt, err := m.template(ctx, sh)
		if err != nil {
			unuse()
			return sandboxOrigin{}, err
		}
		unhold := m.holdBases()
		return sandboxOrigin{rootfs: m.sizeTemplateRootfs(tpl), state: filepath.Join(tpl, "state"), mem: filepath.Join(tpl, "mem"), disk: filepath.Join(tpl, fc.DiskFile), source: "snapshot", timings: tt, release: unuse, unhold: unhold, reshape: &sh, runtime: sizeTemplateRuntime(tpl)}, nil
	}
	if isCustom(size.Name) || fits || m.sharedOn() {
		// No template: a fresh disk, then a cold boot (and, when it fits, its shared template is being made), on the
		// current images as they resolve now (the version itself with PinBase, so a later update doesn't move it:
		// pinRootfs). No template asked the image what it has, so this boot does, as a template's would.
		return sandboxOrigin{rootfs: m.cfg.Rootfs, source: "boot", askGuest: true, unhold: m.holdBases()}, nil
	}
	// Until it is restored (release, once started): a background rebuild swaps the template in between creates.
	unuse := m.useTemplate(size.Name)
	tpl, tt, err := m.template(ctx, shape{Size: size})
	if err != nil {
		unuse()
		return sandboxOrigin{}, err
	}
	unhold := m.holdBases()
	origin := sandboxOrigin{rootfs: m.sizeTemplateRootfs(tpl), state: filepath.Join(tpl, "state"), mem: filepath.Join(tpl, "mem"), disk: filepath.Join(tpl, fc.DiskFile), source: "snapshot", timings: tt, release: unuse, unhold: unhold, runtime: sizeTemplateRuntime(tpl)}
	if tt != nil {
		origin.source = "boot"
	}
	return origin, nil
}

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
	if !validID(p.SandboxID) {
		return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrInvalid, Message: "bad sandbox ID"}
	}
	size, err := m.createSize(p)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	if err := m.validateMounts(p.Mounts); err != nil {
		return proto.SandboxInfo{}, err
	}
	if err := validateStickyDisks(p.StickyDisks, p.Mounts); err != nil {
		return proto.SandboxInfo{}, err
	}
	if err := m.validateInheritedSticky(p); err != nil {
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
	s := &sandbox{dir: dir, meta: meta{ID: p.SandboxID, Size: size.Name, State: proto.StateStarting, CreatedAt: time.Now().UnixMilli(), Egress: p.Egress, Env: p.Env, SSHKeys: p.SSHAuthorizedKeys, GitSigning: p.GitSigning, SigningVersion: signingVersionOf(p.GitSigning, p.SigningVersion), Owner: p.Owner, Mounts: p.Mounts}}
	s.seen.Store(&proto.SandboxInfo{ID: s.meta.ID, Tier: Tier, Size: s.meta.Size, State: s.meta.State, CreatedAt: s.meta.CreatedAt, Owner: s.meta.Owner})
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := m.register(s, size); err != nil {
		return proto.SandboxInfo{}, err
	}
	// While the VM starts.
	m.prefetchBundles(s)
	fail := func(err error) (proto.SandboxInfo, error) {
		m.releaseBundles(s, nil)
		if s.machine != nil {
			s.machine.Kill()
		}
		if m.cfg.Mounts != nil {
			m.cfg.Mounts.Forget(p.SandboxID)
		}
		if m.cfg.Signing != nil {
			m.cfg.Signing.Forget(p.SandboxID)
		}
		if s.link != nil {
			m.cfg.Network.Remove(*s.link)
		}
		_ = os.RemoveAll(dir)
		m.unregister(p.SandboxID)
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
	if err := m.cfg.Network.SetEgress(s.link, egressMode(p.Egress)); err != nil {
		return fail(err)
	}
	m.attach(s, s.link.Slot)
	t.step("attach", &start)
	var reshaped chan reshapeResult
	if reshape := origin.reshape; reshape != nil {
		// Beside the identity: the memory is Firecracker's and the guest kernel's to plug, the identity the agent's.
		reshaped = make(chan reshapeResult, 1)
		machine := s.machine
		go func() { reshaped <- m.reshape(ctx, machine, size, *reshape) }()
	}
	m.listenSigning(s)
	steps, err := s.guest.SetIdentitySteps(ctx, m.identity(s, true))
	for k, v := range steps {
		t["identity."+k] = v
	}
	if err != nil {
		if reshaped != nil {
			<-reshaped
		}
		return fail(fmt.Errorf("identity: %w", err))
	}
	t.step("identity", &start)
	if reshaped != nil {
		r := <-reshaped
		for k, v := range r.timings {
			t["reshape."+k] = v
		}
		if r.err != nil {
			return fail(fmt.Errorf("memory: %w", r.err))
		}
		t.step("reshape", &start)
		if size.DiskGiB > origin.reshape.DiskGiB {
			s.meta.GrowDisk = true
		}
	} else if p.From != "" {
		// The snapshot's may be from before its sandbox's disk was grown (or of another size, made without memory).
		s.meta.GrowDisk = true
	} else if origin.templateSnapshot != "" && size.DiskGiB > origin.templateDiskGiB {
		// A template's snapshot built with a smaller disk than the one it was asked for (restorableTemplateSnapshot).
		s.meta.GrowDisk = true
	}
	if setup != "" {
		if err := runSetup(ctx, s.guest, setup, s.meta.Env); err != nil {
			return fail(err)
		}
		t.step("setup", &start)
	}
	// Its mounts, from the one list: bundles on their drives, then the bucket mounts. A mount that fails says so in its
	// status; the sandbox runs without it.
	pending := false
	if len(bundleMounts(s)) > 0 || anyAttached(s.meta.BundleSlots) {
		pending = m.attachBundles(ctx, s, m.bundleWait())
		t.step("bundles", &start)
	}
	// Its sticky disks: those its snapshot had, on the same drives, then those it asks for. One that fails says so in
	// its status; the sandbox runs without it.
	if len(p.StickyDisks) > 0 || len(s.meta.StickyDisks) > 0 {
		m.attachSticky(ctx, s, p.StickyDisks)
		m.mountSticky(ctx, s)
		t.step("sticky", &start)
	}
	if len(s.meta.Mounts) > 0 || p.From != "" {
		m.applyMounts(ctx, s, p.From != "")
		t.step("mounts", &start)
	}
	s.meta.State = proto.StateRunning
	s.meta.Slot = s.link.Slot
	s.meta.Pid = s.machine.Pid()
	s.meta.Runtime = s.starting
	if err := m.writeMeta(s); err != nil {
		return fail(err)
	}
	if s.meta.GrowDisk {
		// Once this answers (it holds the sandbox's lock until then): growing ext4 online takes a while, and
		// nothing fills the template's disk (gigabytes) in that time.
		go m.growDisk(s, size.DiskGiB)
	}
	m.watch(s, s.machine)
	if pending {
		m.finishBundles(s)
	}
	t.step("finish", &start)
	t["total"] = float64(time.Since(began).Microseconds()) / 1000
	ph.TotalMs = t["total"]
	info := m.info(s)
	info.Timings, info.Source, info.Phases = t, source, ph
	m.emit(s)
	m.log.Debug("create", "sandbox", s.meta.ID, "size", size.Name, "source", source, "timings", t)
	return info, nil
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

// sharedPlan is sharedFor when shared templates are on; nothing fits when they're off.
func (m *Manager) sharedPlan(size proto.Size) (sh shape, fits, ready bool) {
	if !m.sharedOn() {
		return shape{}, false, false
	}
	return m.sharedFor(size)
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
	if err == nil || origin.templateSnapshot == "" || ctx.Err() != nil {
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
// new one), a network link, its record (meta.json, starting), and the snapshot restored (or the machine booted). On
// failure it leaves no machine, link or vm directory behind; the record goes with s's directory (Create's fail).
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
		if s.link != nil {
			m.cfg.Network.Remove(*s.link)
			s.link = nil
		}
		_ = os.RemoveAll(vm)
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
	if origin.reshape != nil {
		// The disk, the network and the Firecracker process side by side: none needs another. Its record (meta.json,
		// starting, with its slot) is written once the link is made, before the snapshot is loaded.
		machine, client, link, err := m.restoreParallel(ctx, vm, origin.disk, origin.state, origin.mem, m.drivesOf(s), egressMode(e), t, ph, func(link network.Link) error {
			s.meta.Slot = link.Slot
			return m.writeMeta(s)
		})
		s.link = link
		if err != nil {
			return err
		}
		s.machine, s.guest = machine, client
		return nil
	}
	start := time.Now()
	switch {
	case origin.disk == "":
		ph.Disk, err = proto.DiskNew, newDisk(filepath.Join(vm, fc.DiskFile), size.DiskGiB)
	case origin.takeDisk:
		ph.Disk, err = takeFile(origin.disk, filepath.Join(vm, fc.DiskFile))
	default:
		ph.Disk, err = cloneDisk(origin.disk, filepath.Join(vm, fc.DiskFile))
	}
	if err != nil {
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
	// On disk, starting, with its slot, before its machine starts: a host that restarts before the create ends (a
	// template's setup can run for many minutes) finds the machine and its link and ends them (reapInterruptedCreates).
	s.meta.Slot = link.Slot
	if err := m.writeMeta(s); err != nil {
		return err
	}
	if origin.state == "" {
		if err := m.boot(ctx, s, size, ph); err != nil {
			return err
		}
		t.step("boot", &start)
		return nil
	}
	machine, client, err := m.restore(ctx, vm, origin.state, origin.mem, m.drivesOf(s), link, ph)
	if err != nil {
		return err
	}
	s.machine, s.guest = machine, client
	t.step("restore", &start)
	return nil
}

// Stop snapshots a running sandbox (memory too unless asked not to) and ends its VM. The snapshot is also kept as
// the sandbox's newest automatic snapshot.
func (m *Manager) Stop(ctx context.Context, p proto.StopParams) (proto.SnapshotInfo, error) {
	s, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	keepMemory := p.Memory == nil || *p.Memory
	if p.Export != "" {
		// A running sandbox's move's stop: only while its first copy is here, which its rollback deletes first.
		if !m.exportWhole(p.SandboxID, p.Export) {
			return proto.SnapshotInfo{}, conflict("sandbox %s's move %s was undone here", s.meta.ID, p.Export)
		}
		if s.meta.State == proto.StateStopped && p.SnapshotID == "" {
			// Stopped by it already (a move sent again): done, its memory let go as it asked.
			if !keepMemory && s.meta.Memory {
				_ = os.Remove(filepath.Join(s.vmDir(), "state"))
				_ = os.Remove(filepath.Join(s.vmDir(), "mem"))
				s.meta.Memory = false
				if err := m.writeMeta(s); err != nil {
					return proto.SnapshotInfo{}, err
				}
			}
			return proto.SnapshotInfo{SandboxID: s.meta.ID, Kind: "auto", Tier: Tier}, nil
		}
	}
	if s.meta.State == proto.StateStopped && p.SnapshotID != "" {
		// Stopped already (its VM exited or was reset, or an earlier stop the control plane never heard back from): the
		// stop is done, and answers a snapshot of its disk as it is, so a sandbox the control plane has in error can be
		// stopped rather than refused. One paused with its memory and now stopped without it lets that memory go, so its
		// next start boots from its disk, as the stop said.
		if !keepMemory && s.meta.Memory {
			_ = os.Remove(filepath.Join(s.vmDir(), "state"))
			_ = os.Remove(filepath.Join(s.vmDir(), "mem"))
			s.meta.Memory = false
			if err := m.writeMeta(s); err != nil {
				return proto.SnapshotInfo{}, err
			}
		}
		snap := proto.SnapshotInfo{ID: p.SnapshotID, SandboxID: s.meta.ID, Kind: "auto", CreatedAt: time.Now().UnixMilli(), Memory: keepMemory && s.meta.Memory, Tier: Tier}
		if err := m.saveSnapshot(s, &snap, true); err != nil {
			return snap, err
		}
		m.pruneAuto(s.meta.ID)
		return snap, nil
	}
	if s.meta.State != proto.StateRunning || s.machine == nil {
		return proto.SnapshotInfo{}, conflict("sandbox %s is %s, not running", s.meta.ID, s.meta.State)
	}
	vm := s.vmDir()
	t := timings{}
	start := time.Now()
	defer func() { m.log.Debug("stop", "sandbox", s.meta.ID, "timings", t) }()
	if s.unresponsive == "" {
		// Bounded: a guest that doesn't answer is stopped without its sync, as a crash would leave its disk.
		sctx, cancel := context.WithTimeout(ctx, stopSyncTimeout)
		_ = s.guest.Sync(sctx)
		cancel()
	}
	if s.unresponsive != "" {
		s.setUnresponsive("")
	}
	t.step("sync", &start)
	s.guest.Close()
	// Its balloon given back first, so its memory isn't saved inflated.
	s.endReclaimLocked()
	machine := s.machine
	if err := machine.Pause(ctx); err != nil {
		// Its Firecracker doesn't answer (its API socket refused after a reconnect, say): stopped cold, its disk as a
		// crash would leave it and its memory lost, rather than left running with the stop failed.
		m.log.Warn("couldn't pause a sandbox's VM for its stop; stopping it cold", "sandbox", s.meta.ID, "error", err)
		keepMemory = false
	}
	t.step("pause", &start)
	beside := filepath.Join(vm, "mem.new")
	memWrite, memDone := beside, func(bool) error { return nil }
	if keepMemory {
		memWrite, memDone = m.memFile(s.meta.Size, filepath.Join(vm, "mem"))
		if memWrite == filepath.Join(vm, "mem") {
			// On disk: written beside the old one, renamed over it once the VM is gone.
			memWrite = beside
		}
		if err := machine.Snapshot(ctx, filepath.Join(vm, "state.new"), memWrite); err != nil {
			_ = memDone(false)
			_ = os.Remove(filepath.Join(vm, "state.new"))
			_ = os.Remove(beside)
			// Resumed on a context of its own: the call's may be what ended the snapshot. A VM that won't resume isn't left
			// paused and said to run: it is stopped cold, as one that won't pause is.
			rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), stopResumeTimeout)
			rerr := machine.Resume(rctx)
			cancel()
			if rerr == nil {
				return proto.SnapshotInfo{}, err
			}
			m.log.Warn("a sandbox's VM won't resume after its stop's snapshot failed; stopping it cold", "sandbox", s.meta.ID, "snapshot", err, "error", rerr)
			keepMemory = false
		} else {
			t.step("snapshot", &start)
		}
	}
	s.machine = nil
	machine.Kill()
	if mt := m.mountsOf(s); mt != nil {
		mt.Close()
	}
	m.closeSigning(s)
	t.step("kill", &start)
	_ = os.Remove(filepath.Join(vm, "state"))
	_ = os.Remove(filepath.Join(vm, "mem"))
	if keepMemory {
		_ = os.Rename(filepath.Join(vm, "state.new"), filepath.Join(vm, "state"))
		if memWrite == beside {
			_ = os.Rename(beside, filepath.Join(vm, "mem"))
		} else if err := memDone(true); err != nil {
			keepMemory = false
		}
	}
	if s.link != nil {
		m.cfg.Network.Remove(*s.link)
		m.detach(s.link.Slot)
		s.link = nil
	}
	s.meta.State = proto.StateStopped
	// A bundle it was still waiting for is waited for again by its next start, which reserves it again.
	m.releaseBundles(s, nil)
	s.meta.Memory = keepMemory
	if keepMemory {
		s.suspends++
	}
	s.meta.Pid = 0
	s.meta.Error = ""
	if err := m.writeMeta(s); err != nil {
		return proto.SnapshotInfo{}, err
	}
	m.emit(s)
	snap := proto.SnapshotInfo{ID: p.SnapshotID, SandboxID: s.meta.ID, Kind: "auto", CreatedAt: time.Now().UnixMilli(), Memory: keepMemory, Tier: Tier}
	if p.SnapshotID != "" {
		// An error, not a stop answered without its snapshot: the control plane records the snapshot a stop answers
		// as the sandbox's newest. The sandbox is stopped all the same, its disk and memory kept.
		if err := m.saveSnapshot(s, &snap, true); err != nil {
			return snap, err
		}
		t.step("save", &start)
		m.pruneAuto(s.meta.ID)
		t.step("prune", &start)
	}
	return snap, nil
}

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

// Fork makes a new sandbox from the source's current state: a running source is snapshotted live (paused for the
// snapshot only), a stopped one forks from its newest snapshot.
//
// A live fork's snapshot is the fork's alone: the control plane is never told its ID, so nothing restores it again.
// Unless KeepForkSnapshots is set, the fork takes its disk (a rename, not a second copy of a disk that can be tens of
// gigabytes) and the snapshot is deleted once the fork has started, so it neither takes the source's disk space nor
// counts among its automatic snapshots (pruneAuto would drop the memory of the one before it).
func (m *Manager) Fork(ctx context.Context, p proto.ForkParams) (proto.SandboxInfo, error) {
	src, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	t := timings{}
	start := time.Now()
	began := start
	var snapID, spooled string
	var snapshotMs float64
	live := false
	src.mu.Lock()
	switch src.meta.State {
	case proto.StateRunning:
		if p.SnapshotID == "" {
			src.mu.Unlock()
			return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrInvalid, Message: "forking a running sandbox needs snapshotId"}
		}
		snap := proto.SnapshotInfo{ID: p.SnapshotID, SandboxID: src.meta.ID, Kind: "auto", CreatedAt: time.Now().UnixMilli(), Memory: true, Tier: Tier}
		var err error
		snapAt := time.Now()
		if spooled, err = m.liveSnapshot(ctx, src, &snap, t, !m.cfg.KeepForkSnapshots, nil); err != nil {
			src.mu.Unlock()
			return proto.SandboxInfo{}, err
		}
		snapshotMs = msSince(snapAt)
		snapID, live = snap.ID, true
	case proto.StateStopped:
		latest := m.latestSnapshot(src.meta.ID)
		if latest == "" {
			src.mu.Unlock()
			return proto.SandboxInfo{}, conflict("sandbox %s has no snapshot to fork", src.meta.ID)
		}
		snapID = latest
	default:
		src.mu.Unlock()
		return proto.SandboxInfo{}, conflict("sandbox %s is %s", src.meta.ID, src.meta.State)
	}
	env := src.meta.Env
	if p.Env != nil {
		// The fork's own: its protected placeholders aren't its source's.
		env = p.Env
	}
	params := proto.CreateParams{SandboxID: p.NewID, Size: src.meta.Size, From: snapID, Env: env, SSHAuthorizedKeys: src.meta.SSHKeys, Egress: p.Egress, Owner: src.meta.Owner, Mounts: src.meta.Mounts}
	if params.Egress == nil {
		params.Egress = src.meta.Egress
	}
	params.GitSigning = nextGitSigning(src.meta.GitSigning, p.GitSigning, p.ClearGitSigning)
	if p.ClearGitSigning || p.GitSigning != nil {
		params.SigningVersion = signingVersionOf(params.GitSigning, p.SigningVersion)
	} else {
		params.SigningVersion = src.signingVersion()
	}
	src.mu.Unlock()
	start = time.Now()
	takeDisk := live && !m.cfg.KeepForkSnapshots
	if !takeDisk {
		m.pruneAuto(src.meta.ID)
		t.step("prune", &start)
	}
	info, err := m.create(ctx, params, takeDisk)
	if takeDisk {
		// Started or not, it has no disk now. The fork's machine has the memory file open (and mapped), so it keeps it.
		if derr := m.DeleteSnapshot(snapID); derr != nil {
			m.log.Warn("deleting a live fork's snapshot", "snapshot", snapID, "error", derr)
		}
		// Its memory, in RAM, was never queued for the disk. A fork that started maps it, which keeps the RAM in use until
		// its machine exits, so the spool counts it until then.
		if spooled != "" {
			if err != nil {
				m.spool.cancel(spooled)
			} else {
				m.keepMapped(p.NewID, spooled)
			}
		}
	}
	if err != nil {
		return info, err
	}
	for k, v := range info.Timings {
		t["clone."+k] = v
	}
	t["total"] = float64(time.Since(began).Microseconds()) / 1000
	info.Timings = t
	if info.Phases != nil {
		// The whole fork: its own create, and before it the source's live snapshot.
		ph := *info.Phases
		ph.SnapshotMs, ph.TotalMs = snapshotMs, t["total"]
		info.Phases = &ph
	}
	info.Source = "fork"
	// At info: the control plane keeps no host timings, so a host's log is where a slow fork can be taken apart.
	m.log.Info("fork", "sandbox", p.NewID, "from", p.SandboxID, "size", src.meta.Size, "timings", t)
	return info, nil
}

// HoldingsGeneration advances whenever the host's sticky disks, template root filesystems, template snapshots or saved
// snapshots change on disk.
func (m *Manager) HoldingsGeneration() uint64 { return m.holdingsGen.Load() }

func (m *Manager) noteHoldingsChanged() { m.holdingsGen.Add(1) }

// Delete ends a sandbox and removes its disk and automatic snapshots. Saved snapshots stay, kept ones too
// (KeepSnapshot): their links hold the files. Its exports for a move go too, and an import of it under way here ends
// (sandboxmove.go): a delete of an ID the host has only an import of is done once that is gone.
func (m *Manager) Delete(ctx context.Context, id string) error {
	return m.deleteSandbox(id, false)
}

// DeleteMoved removes a sandbox moved to another host (sandbox.delete with KeepSnapshots): as Delete, but its
// automatic snapshots stay here, as the history Kantel keeps for it.
func (m *Manager) DeleteMoved(id string) error {
	return m.deleteSandbox(id, true)
}

func (m *Manager) deleteSandbox(id string, keepSnapshots bool) error {
	imported := validID(id) && m.dropSandboxImport(id)
	if validID(id) {
		if err := m.DeleteSandboxExport(id, ""); err != nil {
			m.log.Warn("removing a sandbox's exports", "sandbox", id, "error", err)
		}
	}
	s, err := m.get(id)
	if err != nil {
		if imported {
			return nil
		}
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.machine != nil {
		machine := s.machine
		s.machine = nil
		machine.Kill()
	}
	if s.guest != nil {
		s.guest.Close()
	}
	if s.link != nil {
		m.cfg.Network.Remove(*s.link)
		m.detach(s.link.Slot)
		s.link = nil
	}
	m.autoMu.Lock()
	for _, snap := range m.snapshotsOf(id) {
		if snap.Kind == "auto" && !keepSnapshots {
			_ = os.RemoveAll(m.snapshotDir(snap.ID))
		}
	}
	m.autoMu.Unlock()
	if m.cfg.Mounts != nil {
		m.cfg.Mounts.Forget(id)
	}
	if m.cfg.Signing != nil {
		m.cfg.Signing.Forget(id)
	}
	// A bundle it waited for is no longer its to keep.
	m.releaseBundles(s, nil)
	if err := os.RemoveAll(s.dir); err != nil {
		return err
	}
	// Its bundle images may be in use by no one now.
	m.evictBundles()
	m.unregister(id)
	s.meta.State = proto.StateDeleted
	m.emit(s)
	return nil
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

// Close stops the tier taking work. Sandboxes keep running.
func (m *Manager) Close() {
	m.mu.Lock()
	m.closed.Store(true)
	m.mu.Unlock()
	if m.bgStop != nil {
		m.bgStop()
	}
	// Ending their context kills their VMs (buildTemplate's deferred Kill): a moment, unless one is stuck.
	settled := make(chan struct{})
	go func() {
		m.builders.Wait()
		close(settled)
	}()
	select {
	case <-settled:
	case <-time.After(20 * time.Second):
		m.log.Warn("a background template build hasn't stopped; the next start ends its VM")
	}
}

// startBuilder counts a background template build in, with the context it runs under, unless the tier is closing.
// Call it with mu held; the build calls m.builders.Done when it ends.
func (m *Manager) startBuilder() (context.Context, bool) {
	if m.closed.Load() {
		return nil, false
	}
	m.builders.Add(1)
	if m.bg == nil {
		return context.Background(), true // a Manager made without New (tests)
	}
	return m.bg, true
}

var _ = io.EOF

var _ = strconv.Itoa
