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
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/hostinfo"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Tier is the microVM tier's name.
const Tier = "microvm"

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

// HoldingsGeneration advances whenever the host's sticky disks, template root filesystems, template snapshots or saved
// snapshots change on disk.
func (m *Manager) HoldingsGeneration() uint64 { return m.holdingsGen.Load() }

func (m *Manager) noteHoldingsChanged() { m.holdingsGen.Add(1) }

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
