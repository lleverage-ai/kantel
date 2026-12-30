// Package agent is kantel-host's daemon: the tiers behind one sandbox interface, the egress proxy, and the
// connection to the control plane.
package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/disksync"
	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
	"github.com/lleverage-ai/kantel/apps/host/internal/egress/protect"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/guestinit"
	"github.com/lleverage-ai/kantel/apps/host/internal/hostinfo"
	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/memplan"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
	"github.com/lleverage-ai/kantel/apps/host/internal/signing"
)

// Tier is what each sandbox tier offers the host.
type Tier interface {
	Create(ctx context.Context, p proto.CreateParams) (proto.SandboxInfo, error)
	Stop(ctx context.Context, p proto.StopParams) (proto.SnapshotInfo, error)
	Resume(ctx context.Context, p proto.ResumeParams, coldBoot bool) (proto.SandboxInfo, error)
	Fork(ctx context.Context, p proto.ForkParams) (proto.SandboxInfo, error)
	Delete(ctx context.Context, id string) error
	Get(id string) (proto.SandboxInfo, error)
	List() []proto.SandboxInfo
	Exec(ctx context.Context, p proto.ExecParams, onOutput func(stdout, stderr string)) (proto.ExecResult, error)
	// ReadFile answers the file (or with p.Length, at most that many bytes from p.Offset), its mode and its whole size.
	ReadFile(ctx context.Context, p proto.FileParams) ([]byte, uint32, int64, error)
	WriteFile(ctx context.Context, p proto.FileParams, data []byte) error
	DeleteFile(ctx context.Context, p proto.FileParams) error
	ListFiles(ctx context.Context, p proto.FileParams) ([]proto.FileEntry, error)
	DialPort(ctx context.Context, id string, port int) (net.Conn, error)
	Snapshots(sandboxID string) []proto.SnapshotInfo
	SaveSnapshot(ctx context.Context, p proto.SnapshotParams) (proto.SnapshotInfo, error)
	// KeepSnapshot makes p.SnapshotID a saved snapshot of what p.From holds (snapshot.keep), leaving p.From as it was.
	KeepSnapshot(ctx context.Context, p proto.SnapshotParams) (proto.SnapshotInfo, error)
	DeleteSnapshot(id string) error
	HasSnapshot(id string) bool
	SnapshotFiles(id, path string) ([]proto.FileEntry, error)
	SnapshotRead(id, path string) ([]byte, error)
	ResetTemplates()
	SetEgress(id string, e *proto.Egress) error
	Usage() (memoryMiB int64, running int, stopped int)
	Close()
}

// Host is the daemon's core: the tiers and the egress proxy, without the control plane connection.
type Host struct {
	cfg     Config
	version string
	log     *slog.Logger
	tiers   map[string]Tier
	order   []string
	net     *network.Manager
	proxy   *egress.Proxy
	facts   proto.Facts
	// callKantel stands in for the link to Kantel in tests (nil: the link).
	callKantel func(ctx context.Context, method string, params any) (json.RawMessage, error)
	// secrets holds sandboxes' protected values, in memory only, fetched from Kantel (secrets.fetch) on first use.
	secrets *protect.Store
	// fenceMu guards fences: each sandbox path's environment set-up fence (fencedWrite).
	fenceMu sync.Mutex
	fences  map[string]*fence
	// envFetch replaces env.fetch to Kantel (tests); nil asks Kantel.
	envFetch func(ctx context.Context, sandboxID string) (map[string]string, error)
	// cas are the sandboxes' interception CAs (keys in Root/egress-ca/<sandbox>, never in a guest).
	cas *egress.CAStore
	// egressLog batches the proxy's records to Kantel.
	egressLog *egressBatcher
	// signing signs microVMs' Git commits and tags with keys fetched from Kantel (signing.fetch) and held in memory
	// only; signingLog batches its decisions to Kantel.
	signing    *signing.Manager
	signingLog *signingBatcher
	// lifecycle is one CA-changing lifecycle call at a time per sandbox.
	lifecycle sandboxLocks
	// runs are the commands with a control plane's ID running, and the detached ones the host ran (commands.go).
	runs commandRuns
	// operations are the control plane's calls named by an operation ID, running and lately ended (operations.go).
	operations operations
	// floors are the latest egress revisions the host has taken (by sandbox ID), a null egress's too, so a stale update
	// or boot arriving late is ignored; kept on disk too (floorDir), across restarts.
	floorMu sync.Mutex
	floors  map[string]int64
	// durable is what of floors is on disk, so a retry of the same revision writes a floor an earlier write failed to.
	durable map[string]int64
	// patching is versioned host images, with Config.ImagePatching (images.go).
	patching imagePatching
	// guestKernelCache caches the hashed guest kernel by resolved path, size and mtime so Facts() reflects image
	// activations without re-hashing unchanged kernel images.
	guestKernelCache atomic.Pointer[cachedGuestKernel]
	// updating is one binary update at a time (gatewayUpdate): they all stage the same kantel-host.new.
	updating sync.Mutex
	// updateFailed is how the last of them failed, until the next begins; nil when none has.
	updateFailed atomic.Pointer[proto.UpdateFailure]
	// templateBuilds counts the template.build calls being answered, from their arrival until their answer is sent:
	// a reconnect to report new runtimes waits for them (reconnectOnRuntimes).
	templateBuilds atomic.Int64

	mu sync.Mutex
	// bySlot is each running microVM's egress, by its network slot.
	bySlot map[int]egress.Rules
	// held are the sandboxes being upgraded, whose events wait for the upgrade's end (holdEvents).
	held map[string]int
	// events go to the control plane while connected.
	events func(proto.Event)
	// link makes calls to the control plane while connected.
	link *caller
	// usageAcks says the link's welcome had UsageAcks: usage ticks wait for Kantel's usage.ack (usage.go).
	usageAcks bool
	// usage samples the host and its sandboxes while RunUsage runs (usage.go).
	usage *usageSampler
	// disk is what takes the space on the host's disk, measured now and then for the heartbeat (diskusage.go).
	disk diskMeasure
	// plan is the host's account of its memory (memory.go), from once its facts are known.
	plan *memplan.Plan
	// guard acts when memory runs short, with memory over-commit on (memory.go).
	guard memoryGuard
	// mesh is the host's side of its pool's WireGuard mesh (mesh.go), nil when the host doesn't offer it.
	mesh hostMesh
	// peers serves the versions the host holds to its mesh peers (peersync.go), and fetcher fetches versions from them;
	// nil without the mesh. syncStop ends the fetches.
	peers    *disksync.Server
	fetcher  *disksync.Fetcher
	syncStop context.CancelFunc
	// grantKeys are the control plane's grant keys from its last welcome that had any, and welcomeID the host ID it named.
	grantKeys atomic.Pointer[[]proto.GrantKey]
	welcomeID atomic.Pointer[string]
	// welcomePool is the pool the last welcome named the host in ("" for none), which templates' root filesystems it
	// makes are stamped with (microvm.Config.Pool).
	welcomePool atomic.Pointer[string]
	// meshChanges applies the mesh and peer sync server the welcomes say.
	meshChanges meshChanges
}

// New starts the tiers the host can run.
func New(cfg Config, version string, log *slog.Logger) (*Host, error) {
	h := &Host{cfg: cfg, version: version, log: log, tiers: map[string]Tier{}, bySlot: map[int]egress.Rules{}}
	if err := os.MkdirAll(cfg.Root, 0o700); err != nil {
		return nil, err
	}
	h.proxy = egress.New(log.With("part", "egress"))
	h.secrets = protect.NewStore(h.fetchSecrets)
	h.cas = egress.NewCAStore(filepath.Join(cfg.Root, "egress-ca"))
	h.proxy.Secrets = h.secrets
	h.proxy.CAs = h.cas
	h.egressLog = newEgressBatcher(h.sendEgress, h.connected)
	h.proxy.OnRecord = h.egressLog.add
	h.signingLog = newSigningBatcher(h.sendSigning, h.connected)
	h.signing = signing.NewManager(signing.NewStore(h.fetchSigning))
	h.signing.OnRecord = h.signingLog.add
	dest, err := destinations(cfg)
	if err != nil {
		return nil, err
	}
	// The pool mesh's prefix is no sandbox's to reach through the proxy, whatever the operator allows.
	dest.Denied = h.meshDenied
	h.proxy.Destinations = dest
	h.startMesh()
	h.startPeerSync()
	want := map[string]bool{}
	for _, t := range cfg.Tiers {
		want[t] = true
	}
	all := len(cfg.Tiers) == 0
	kvm, _ := hostinfo.KVM()
	var confine *fc.Confiner
	if kvm && fileExists(cfg.Firecracker) {
		if confine, err = confiner(cfg, filepath.Join(cfg.Root, "vmm-trial")); err != nil {
			if cfg.RequireConfinedVMs {
				return nil, fmt.Errorf("VMs can't be confined here, and requireConfinedVMs is set: %w", err)
			}
			log.Warn("VMs aren't confined: each one's Firecracker runs as kantel-host's own user", "error", err)
		}
	}
	if (all || want[microvm.Tier]) && kvm && fileExists(cfg.Firecracker) && fileExists(cfg.Kernel) && fileExists(cfg.SandboxImage) {
		netm, err := network.New(cfg.Subnet, cfg.ProxyPort, false)
		if err != nil {
			return nil, fmt.Errorf("sandbox network: %w", err)
		}
		h.net = netm
		h.proxy.Resolve = h.resolveAddr
		if err := h.proxy.Listen(fmt.Sprintf("0.0.0.0:%d", cfg.ProxyPort)); err != nil {
			return nil, fmt.Errorf("egress proxy: %w", err)
		}
		sizes := cfg.Sizes
		if len(sizes) == 0 {
			sizes = microvm.DefaultSizes
		}
		spoolDir, spoolMax := cfg.spool()
		initrd := ""
		if cfg.InjectGuestAgent {
			// Experimental: any Linux image, with the agent put in at boot.
			if initrd, err = guestinit.Build(filepath.Join(cfg.Root, "microvm", "initramfs"), cfg.GuestAgent); err != nil {
				return nil, fmt.Errorf("injectGuestAgent: %w", err)
			}
			log.Info("microVMs boot through Kantel's initramfs (injected guest agent)", "agent", cfg.GuestAgent, "initramfs", initrd)
		}
		mnt, err := h.newMounts(dest)
		if err != nil {
			return nil, err
		}
		bundleCache, bundleDrives, err := h.newBundles()
		if err != nil {
			return nil, err
		}
		mv, err := microvm.New(microvm.Config{
			SpoolDir: spoolDir, SpoolMaxMiB: spoolMax, Initrd: initrd, TemplateRegistry: cfg.TemplateRegistry, Mounts: mnt,
			Signing:         h.signing,
			TemplateBuilder: templateBuilder(cfg.TemplateBuilder),
			Bundles:         bundleCache, BundleDrives: bundleDrives, FetchBundle: h.fetchBundle, MountEvents: h.mountsEvent,
			FetchSticky: h.fetchStickyLater, FetchRootfs: h.fetchRootfs, FetchTemplate: h.fetchTemplate,
			Pool: h.pool, HostImage: h.hostImage,
			Root: cfg.Root + "/microvm", Firecracker: cfg.Firecracker, Confine: confine, Kernel: cfg.Kernel, Rootfs: cfg.SandboxImage,
			Sizes: sizes, Network: netm, ProxyPort: cfg.ProxyPort, DNS: cfg.DNS, Log: log, KeepForkSnapshots: cfg.KeepForkSnapshots,
			PinBase: cfg.ImagePatching, BackgroundTemplates: cfg.ImagePatching,
			Events:         h.sandboxEvent,
			Attach:         h.attachSlot,
			Detach:         h.detachSlot,
			SharedTemplate: cfg.MicroVM.SharedTemplates(), TemplateVCPUs: cfg.MicroVM.TemplateVCPUs,
			TemplateMemoryMiB: cfg.MicroVM.TemplateMemoryMiB, TemplateMaxMemoryMiB: cfg.MicroVM.TemplateMaxMemoryMiB,
			TemplateDiskGiB: cfg.MicroVM.TemplateDiskGiB,
			MinDiskGiB:      cfg.MicroVM.MinDiskGiB, MaxDiskGiB: cfg.MicroVM.MaxDiskGiB,
			// Creates, starts, resumes and template builds are admitted against the host's budget, as Capacity reports it.
			Budget: h.budgetBeside(microvm.Tier),
			// With memory over-commit on (experimental), their memory by what the VMs use, and every balloon reports the
			// memory its guest frees.
			AdmitMemory:       admitMemoryIf(cfg.overcommitOn(), h.admitMemory),
			FreePageReporting: cfg.overcommitOn(),
			ExitCause:         exitCauseIf(cfg.overcommitOn()),
			// Discard on the disks where Firecracker can (v1.17 on): space the guest frees is freed on the host.
			Discard: fc.DiscardSupported(hostinfo.FirecrackerVersion(cfg.Firecracker)),
		})
		if err != nil {
			return nil, err
		}
		h.add(microvm.Tier, mv)
	} else if want[microvm.Tier] {
		log.Warn("microVM tier off: needs /dev/kvm, firecracker, a kernel and the sandbox image", "kvm", kvm, "firecracker", cfg.Firecracker, "kernel", cfg.Kernel, "image", cfg.SandboxImage)
	}
	isolateReady := false
	binary, assets, legacyWorkerd, legacyBundle := cfg.IsolateBinary, cfg.IsolateAssets, "", ""
	if cfg.IsolateRuntime == "native" {
		isolateReady = fileExists(binary) && fileExists(assets)
		if workerd, bundle := cfg.legacyNativeRuntime(); !isolateReady && workerd != "" {
			// A native host installed with workerd and updated to this binary alone (an update fetches kantel-host only):
			// it keeps running workerd, rather than losing its isolates, until kantel-isolate is installed.
			log.Warn("isolate tier on workerd, from before kantel-isolate: run the install command again to install kantel-isolate and its assets",
				"workerd", workerd, "isolateBinary", binary, "isolateAssets", assets)
			isolateReady, binary, assets, legacyWorkerd, legacyBundle = true, "", "", workerd, bundle
		}
	} else {
		isolateReady = kvm && fileExists(cfg.Firecracker) && fileExists(cfg.Kernel) && fileExists(cfg.IsolateImage)
	}
	if (all || want[isolate.Tier]) && isolateReady {
		// A VM runtime's images, held on one version for the daemon's lifetime (isolateImages); native uses none.
		isoKernel, isoRootfs := cfg.Kernel, cfg.IsolateImage
		if cfg.IsolateRuntime != "native" {
			isoKernel, isoRootfs = h.isolateImages(cfg)
		}
		iso, err := isolate.New(isolate.Config{
			Root: cfg.Root + "/isolate", Runtime: cfg.IsolateRuntime, Firecracker: cfg.Firecracker, Confine: confine, Kernel: isoKernel,
			Rootfs: isoRootfs, Binary: binary, Assets: assets, LegacyWorkerd: legacyWorkerd, LegacyBundle: legacyBundle, Egress: h.proxy,
			Rules: h.liveRules, Log: log, Events: h.sandboxEvent,
		})
		if err != nil {
			return nil, err
		}
		h.add(isolate.Tier, iso)
		// Its template (or, native, a first start), so the facts say what its runtime can do (Facts.Isolate).
		go iso.Prepare(context.Background())
	} else if want[isolate.Tier] {
		log.Warn("isolate tier off: its runtime isn't installed", "runtime", cfg.IsolateRuntime)
	}
	if len(h.tiers) == 0 {
		return nil, errors.New("this host can run no sandbox tier: run `kantel-host doctor`")
	}
	if cfg.ImagePatching {
		h.startImagePatching(kvm)
	} else if cfg.ImageSource != nil {
		log.Warn("imageSource is ignored: it needs imagePatching on")
	}
	h.facts = h.withRuntime(h.makeFacts())
	h.startMemoryPlan()
	if mv, ok := h.tiers[microvm.Tier].(*microvm.Manager); ok {
		// Its shared templates, now the budget their builds are admitted against knows the host's memory.
		mv.PrepareTemplates()
	}
	go h.egressLog.run()
	go h.signingLog.run()
	return h, nil
}

// confiner is what starts the host's VMs' Firecrackers confined, tried out in the directory trial.
func confiner(cfg Config, trial string) (*fc.Confiner, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	spool, _ := cfg.spool()
	return fc.NewConfiner(ctx, cfg.Firecracker, trial, spool)
}

// CheckConfinement adds doctor's check that this machine can run each VM's Firecracker confined, once there is one to
// try: advice, unless the config requires it.
func CheckConfinement(cfg Config, checks []hostinfo.Check) []hostinfo.Check {
	if kvm, _ := hostinfo.KVM(); !kvm || !fileExists(cfg.Firecracker) {
		return checks
	}
	return append(checks, checkConfinement(cfg))
}

func checkConfinement(cfg Config) hostinfo.Check {
	c := hostinfo.Check{Name: "confined VMs", State: hostinfo.StateUnknown, Required: cfg.RequireConfinedVMs}
	if os.Geteuid() != 0 {
		c.Detail = "needs root to try"
		return c
	}
	trial, err := os.MkdirTemp(cfg.Root, "vmm-doctor-")
	if err == nil {
		defer os.RemoveAll(trial)
		// Without the spool, which is the running host's.
		cfg.SpoolMaxMiB = -1
		_, err = confiner(cfg, trial)
	}
	if err != nil {
		c.State, c.Detail = hostinfo.StateFail, "each VM's Firecracker runs as kantel-host's own user: "+err.Error()
		return c
	}
	c.State, c.OK, c.Detail = hostinfo.StateOK, true, "each VM's Firecracker runs as a user of its own, seeing only its VM's files"
	return c
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func (h *Host) add(name string, t Tier) {
	h.tiers[name] = t
	h.order = append(h.order, name)
}

// Tiers are the tiers the host runs.
func (h *Host) Tiers() []string { return append([]string{}, h.order...) }

func (h *Host) makeFacts() proto.Facts {
	kvm, _ := hostinfo.KVM()
	nested, _ := hostinfo.Nested()
	name, _ := os.Hostname()
	if h.cfg.Name != "" {
		name = h.cfg.Name
	}
	sizes := h.cfg.Sizes
	if len(sizes) == 0 {
		sizes = microvm.DefaultSizes
	}
	var disk *proto.DiskLimits
	if _, ok := h.tiers[microvm.Tier]; !ok {
		sizes = nil
	} else {
		limits := microvm.DiskLimits(sizes, h.cfg.MicroVM.MinDiskGiB, h.cfg.MicroVM.MaxDiskGiB)
		disk = &limits
	}
	total := hostinfo.MemoryMiB()
	reserve := h.cfg.reserveMemoryMiB(total)
	features := []string{proto.FeatureEgressPolicy, proto.FeatureCustomShapes, proto.FeatureExecControl, proto.FeatureExecOutput, proto.FeatureSnapshotKeep, proto.FeatureSandboxEnv, proto.FeatureOperations}
	// File streams are served for a tier's sandboxes only when it streams files (the microVM tier); a call for another's
	// is refused as unsupported.
	for _, name := range h.order {
		if _, ok := h.tiers[name].(FileStreamer); ok {
			features = append(features, proto.FeatureFileStreams)
			break
		}
	}
	for _, name := range h.order {
		if _, ok := h.tiers[name].(ArchiveExtractor); ok {
			features = append(features, proto.FeatureFilesExtract)
			break
		}
	}
	for _, name := range h.order {
		if _, ok := h.tiers[name].(FilePartWriter); ok {
			features = append(features, proto.FeatureFileParts)
			break
		}
	}
	if h.listsProcesses() {
		features = append(features, proto.FeatureProcesses)
	}
	if _, ok := h.tiers[microvm.Tier]; ok {
		features = append(features, proto.FeatureGuestHealth, proto.FeatureExitStamps, proto.FeatureStartMemoryDropped)
	}
	for _, name := range h.order {
		if _, ok := h.tiers[name].(GuestReporter); ok {
			features = append(features, proto.FeatureGuestFeatures)
			break
		}
	}
	if h.upgradesIsolates() {
		features = append(features, proto.FeatureIsolateUpgrade, proto.FeatureIsolateUpgradeFrom)
	}
	if _, ok := h.tiers[isolate.Tier].(upgradeSource); ok {
		features = append(features, proto.FeatureIsolateFreeze)
	}
	for _, name := range h.order {
		if _, ok := h.tiers[name].(SnapshotMeasurer); ok {
			features = append(features, proto.FeatureSnapshotSizes)
			break
		}
	}
	if h.cfg.usageInterval() > 0 {
		features = append(features, proto.FeatureUsage, proto.FeatureUsageAcks)
	}
	if h.cfg.ImagePatching {
		features = append(features, proto.FeatureImagePatching)
	}
	if t, ok := h.tiers[microvm.Tier]; ok && supportsMounts(t, proto.Mount{Kind: proto.MountBucket}) {
		features = append(features, proto.FeatureBucketMounts, proto.FeatureMountsSync)
	}
	if t, ok := h.tiers[microvm.Tier]; ok && supportsMounts(t, proto.Mount{Kind: proto.MountManifest}) {
		features = append(features, proto.FeatureManifestMounts)
	}
	if t, ok := h.tiers[microvm.Tier]; ok && supportsMounts(t, proto.Mount{Kind: proto.MountBundle}) {
		features = append(features, proto.FeatureBundleMounts)
	}
	if _, ok := h.tiers[microvm.Tier].(StickyDisks); ok {
		features = append(features, proto.FeatureStickyDisks)
	}
	if _, ok := h.tiers[microvm.Tier].(signingSetter); ok && h.signing != nil {
		features = append(features, proto.FeatureGitSigning)
	}
	if h.mesh != nil {
		features = append(features, proto.FeatureMesh)
	}
	if h.fetchesSticky() {
		features = append(features, proto.FeatureDiskSync)
	}
	if h.fetches(proto.DiskKindRootfs) {
		features = append(features, proto.FeatureRootfsSync)
	}
	if h.fetches(proto.DiskKindTemplate) {
		features = append(features, proto.FeatureTemplateSync, proto.FeatureTemplateImageCopies)
	}
	if h.fetches(proto.DiskKindSnapshot) {
		features = append(features, proto.FeatureSnapshotSync)
	}
	if h.movesSandboxes() {
		features = append(features, proto.FeatureSandboxMove, proto.FeatureSandboxMoveRunning, proto.FeatureFetchBytes)
	}
	if h.movesMemory() {
		features = append(features, proto.FeatureSandboxMoveMemory)
	}
	return proto.Facts{
		Version: h.version, Protocol: proto.ProtocolVersion, OS: runtime.GOOS, Arch: hostinfo.Arch(), Kernel: hostinfo.Kernel(),
		Hostname: name, CPUs: runtime.NumCPU(), MemoryMiB: max(0, total-reserve), DiskGiB: hostinfo.FreeDiskGiB(h.cfg.Root),
		KVM: kvm, Nested: nested && kvm, Tiers: h.Tiers(), Sizes: sizes, Disk: disk, Labels: h.cfg.Labels, Egress: h.cfg.Egress,
		Features: features,
	}
}

// Facts are what the host tells the control plane it is, with FeatureTemplateBuild while it can build templates, what
// its isolate runtime said it can do once it has (Isolate), and its microVM runtimes for the images it has now.
func (h *Host) Facts() proto.Facts {
	f := h.facts
	if held := h.patching.facts.Load(); held != nil {
		copied := *held
		f.Images = &copied
	}
	if iso, ok := h.tiers[isolate.Tier].(*isolate.Manager); ok {
		f.Isolate = iso.RuntimeInfo()
	}
	if _, ok := h.tiers[microvm.Tier]; ok {
		if k := h.guestKernel(); k != "" {
			f.GuestKernel = k
		}
	}
	f.Runtimes = h.runtimes()
	if h.mesh != nil {
		// Its endpoints as its interfaces are now.
		f.Mesh = h.mesh.Facts()
	}
	if h.canBuildTemplates(context.Background()) == nil {
		f.Features = append(append([]string{}, f.Features...), proto.FeatureTemplateBuild)
		// Custom images only beside template builds: the control plane sends them to a host with both.
		if h.canBuildTemplateImages() == nil {
			f.Features = append(f.Features, proto.FeatureTemplateImageBuild)
		}
	}
	return f
}

// Capacity is what is free now: the memory budget less what its sandboxes and its template builds use, and the free
// disk less what its builds hold; with the builds named, as they are counted.
func (h *Host) Capacity() proto.Capacity {
	c := proto.Capacity{Warm: map[string]int{}, Load1: hostinfo.Load1(), FreeDiskGiB: hostinfo.FreeDiskGiB(h.cfg.Root)}
	var used int64
	for _, t := range h.tiers {
		mem, running, stopped := t.Usage()
		used += mem
		c.Running += running
		c.Stopped += stopped
	}
	if t, err := h.templateTier(); err == nil {
		ids, memoryMiB, diskGiB := t.TemplateBuilds()
		used += memoryMiB
		c.FreeDiskGiB = max(0, c.FreeDiskGiB-diskGiB)
		c.Builds = ids
	}
	c.FreeMemoryMiB = max(0, h.memoryBudgetMiB()-used)
	if report, free, byUse := h.memoryReport(); report != nil {
		c.Memory = report
		if byUse {
			// Over-commit on: the largest microVM it would admit now, as the control plane places against.
			c.FreeMemoryMiB = free
		}
	}
	c.Disk = h.diskUsage()
	c.UpdateFailed = h.updateFailed.Load()
	if t, ok := h.tiers[microvm.Tier].(StickyDisks); ok {
		c.StickyDisks = t.StickyHoldings()
	}
	// Templates' root filesystems, with FeatureRootfsSync, and template snapshots, with FeatureTemplateSync: what the
	// host holds of other kinds is reported only while it serves them.
	if t, ok := h.tiers[microvm.Tier].(RootfsFetcher); ok && h.fetches(proto.DiskKindRootfs) {
		if held := t.RootfsHoldings(); held != nil {
			c.Holdings = map[string][]proto.ObjectHolding{proto.DiskKindRootfs: held}
		}
	}
	if t, ok := h.tiers[microvm.Tier].(TemplateFetcher); ok && h.fetches(proto.DiskKindTemplate) {
		if held := t.TemplateHoldings(); held != nil {
			if c.Holdings == nil {
				c.Holdings = map[string][]proto.ObjectHolding{}
			}
			c.Holdings[proto.DiskKindTemplate] = held
		}
	}
	// Saved snapshots, with FeatureSnapshotSync.
	if t, ok := h.tiers[microvm.Tier].(SnapshotFetcher); ok && h.fetches(proto.DiskKindSnapshot) {
		if held := t.SnapshotHoldings(); held != nil {
			if c.Holdings == nil {
				c.Holdings = map[string][]proto.ObjectHolding{}
			}
			c.Holdings[proto.DiskKindSnapshot] = held
		}
	}
	// The fetches under way, waiting or failed (FeatureDiskSync), of the kinds the host fetches: [] for none, so the
	// control plane lets go of those it no longer lists.
	if kinds := h.syncKinds(); h.fetcher != nil && len(kinds) > 0 {
		c.Fetches = []proto.FetchProgress{}
		for _, p := range h.fetcher.Progress() {
			if _, ok := kinds[p.Kind]; ok {
				c.Fetches = append(c.Fetches, p)
			}
		}
	}
	if h.mesh != nil {
		c.Mesh = h.mesh.Health()
		h.notePeerRates(c.Mesh)
	}
	return c
}

// notePeerRates puts on each peer of the mesh's health the rate the host's last fetch from it ran at
// (disksync.Fetcher.Rates), for the control plane's estimate of a move's pause.
func (h *Host) notePeerRates(health *proto.MeshHealth) {
	if health == nil || h.fetcher == nil {
		return
	}
	byHost := map[string]disksync.Rate{}
	for addr, r := range h.fetcher.Rates() {
		if id, ok := h.mesh.PeerAt(addr); ok {
			byHost[id] = r
		}
	}
	for i, p := range health.Peers {
		if r, ok := byHost[p.HostID]; ok {
			health.Peers[i].FetchBytesPerSecond, health.Peers[i].FetchRateAt = r.BytesPerSecond, r.At.UnixMilli()
		}
	}
}

// budgetBeside is what the tier named may use now (microvm.Config.Budget): the memory budget less what the other
// tiers use, and the free disk. It never calls that tier, whose lock is held when it is called.
func (h *Host) budgetBeside(tier string) func() (memoryMiB, diskGiB int64) {
	return func() (int64, int64) {
		memory := h.memoryBudgetMiB()
		for name, t := range h.tiers {
			if name != tier {
				used, _, _ := t.Usage()
				memory -= used
			}
		}
		return memory, hostinfo.FreeDiskGiB(h.cfg.Root)
	}
}

// memoryBudgetMiB is the memory the host gives its sandboxes and template builds: what it has for them, overcommitted.
func (h *Host) memoryBudgetMiB() int64 {
	return int64(float64(h.facts.MemoryMiB) * h.cfg.OvercommitMemory)
}

// ResetTemplates drops a tier's templates (a benchmark's cold start).
func (h *Host) ResetTemplates(tier string) {
	if t, ok := h.tiers[tier]; ok {
		t.ResetTemplates()
	}
}

// WaitTemplate waits until the template a create of the params would restore is made, where the tier keeps templates
// (a benchmark measuring creates after a host's templates are ready).
func (h *Host) WaitTemplate(ctx context.Context, tier string, p proto.CreateParams) error {
	t, ok := h.tiers[tier].(interface {
		WaitTemplate(context.Context, proto.CreateParams) error
	})
	if !ok {
		return nil
	}
	return t.WaitTemplate(ctx, p)
}

func (h *Host) Close() {
	h.stopImagePatching()
	h.meshChanges.close()
	if h.peers != nil {
		h.peers.Close()
		h.syncStop()
	}
	if h.mesh != nil {
		h.mesh.Close()
	}
	for _, t := range h.tiers {
		t.Close()
	}
	h.proxy.Close()
	if h.egressLog != nil {
		h.egressLog.close()
	}
	if h.signing != nil {
		h.signing.CloseAll()
	}
	if h.signingLog != nil {
		h.signingLog.close()
	}
}

func (h *Host) sandboxEvent(info proto.SandboxInfo) {
	h.mu.Lock()
	fn := h.events
	held := h.held[info.ID] > 0
	h.mu.Unlock()
	if held {
		// Being upgraded: its microVM's create and its isolate's going are told as one, once it is done (upgrade.go).
		return
	}
	if fn != nil {
		fn(proto.Event{Kind: "sandbox", Sandbox: &info})
	}
}

// --- egress ---------------------------------------------------------------------------------------------------------

// egressRules turns the control plane's egress for a sandbox into the proxy's rules. Allow and deny always apply (a
// restriction is never dropped); with the data path switched off, the sandbox's traffic goes direct rather than
// through the upstream the control plane named.
func (h *Host) egressRules(sandboxID, account string, e *proto.Egress) egress.Rules {
	r := egress.Rules{SandboxID: sandboxID, Account: account, Mode: h.cfg.Egress}
	if e == nil {
		return r
	}
	if e.Mode != "" {
		r.Mode = e.Mode
	}
	r.Allow, r.Deny, r.DefaultDeny = e.Allow, e.Deny, e.DefaultDeny
	r.PublicOnly = e.PublicOnly
	// Protected variables and grants apply whatever the data path: a placeholder is worthless unless swapped, and a
	// grant restricts.
	if e.Protected != nil {
		r.Protected = true
		r.Intercept = slices.Clone(e.Protected.Intercept)
	}
	for _, g := range e.Grants {
		r.Grants = append(r.Grants, egress.Grant{Action: g.Action, Host: g.Host, Methods: slices.Clone(g.Methods), Paths: slices.Clone(g.Paths), Rule: g.Rule})
	}
	if !h.cfg.ProxyDataPath {
		return r
	}
	r.Upstream, r.Token, r.AttributionKey, r.Headers = e.Upstream, e.Token, e.AttributionKey, e.Headers
	r.UpstreamCACert = e.CACert
	return r
}

// destinations is where the egress proxy may connect: public addresses, and the private ranges the operator allows;
// never the sandbox subnet.
func destinations(cfg Config) (egress.Destinations, error) {
	var d egress.Destinations
	subnet, err := netip.ParsePrefix(cfg.Subnet)
	if err != nil {
		return d, fmt.Errorf("sandbox subnet: %w", err)
	}
	d.Deny = []netip.Prefix{subnet.Masked()}
	for _, raw := range cfg.EgressAllowCIDRs {
		p, err := netip.ParsePrefix(strings.TrimSpace(raw))
		if err != nil {
			return d, fmt.Errorf("egressAllowCIDRs: %w", err)
		}
		d.Allow = append(d.Allow, p.Masked())
	}
	return d, nil
}

// liveRules are the rules a sandbox's traffic is judged by now, with the protected-table version its egress
// advertises required first: whichever way the egress came (sent, kept in meta.json, adopted at a restart, inherited
// by a fork), a table older than it is never used for that traffic.
func (h *Host) liveRules(sandboxID, owner string, e *proto.Egress) egress.Rules {
	h.requireProtected(sandboxID, e)
	return h.egressRules(sandboxID, owner, e)
}

func (h *Host) attachSlot(slot int, sandboxID, owner string, e *proto.Egress) {
	r := h.liveRules(sandboxID, owner, e)
	h.mu.Lock()
	h.bySlot[slot] = r
	h.mu.Unlock()
}

func (h *Host) detachSlot(slot int) {
	h.mu.Lock()
	delete(h.bySlot, slot)
	h.mu.Unlock()
}

func (h *Host) resolveAddr(addr netip.Addr) (egress.Rules, bool) {
	if h.net == nil {
		return egress.Rules{}, false
	}
	slot := h.net.SlotOf(addr)
	h.mu.Lock()
	defer h.mu.Unlock()
	r, ok := h.bySlot[slot]
	return r, ok
}

// --- calls ----------------------------------------------------------------------------------------------------------

func invalid(format string, args ...any) error {
	return &proto.Error{Code: proto.ErrInvalid, Message: fmt.Sprintf(format, args...)}
}

func (h *Host) tier(name string) (Tier, error) {
	if name == "" {
		name = h.order[0]
	}
	t, ok := h.tiers[name]
	if !ok {
		return nil, &proto.Error{Code: proto.ErrUnsupported, Message: fmt.Sprintf("this host doesn't run %s sandboxes", name)}
	}
	return t, nil
}

// tierName is the name of the tier a create asks for.
func (h *Host) tierName(name string) string {
	if name == "" && len(h.order) > 0 {
		return h.order[0]
	}
	return name
}

// tierOf finds the tier holding a sandbox.
func (h *Host) tierOf(id string) (Tier, error) {
	t, _, err := h.tierOfNamed(id)
	return t, err
}

// tierOfNamed finds the tier holding a sandbox, and its name.
func (h *Host) tierOfNamed(id string) (Tier, string, error) {
	for _, name := range h.order {
		t := h.tiers[name]
		if _, err := t.Get(id); err == nil {
			return t, name, nil
		}
	}
	return nil, "", &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no sandbox %s on this host", id)}
}

func (h *Host) tierOfSnapshot(id string) (Tier, error) {
	for _, name := range h.order {
		if h.tiers[name].HasSnapshot(id) {
			return h.tiers[name], nil
		}
	}
	return nil, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no snapshot %s on this host", id)}
}

func decode[T any](raw json.RawMessage) (T, error) {
	var v T
	if err := json.Unmarshal(raw, &v); err != nil {
		return v, invalid("bad params: %v", err)
	}
	return v, nil
}

// Call runs one control-plane call. onEvent receives a streamed command's output.
func (h *Host) Call(ctx context.Context, method string, params json.RawMessage, onEvent func(proto.Event)) (any, error) {
	switch method {
	case proto.MethodCreate:
		p, err := decode[proto.CreateParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tier(p.Tier)
		if err != nil {
			return nil, err
		}
		if p.Template != nil && h.tierName(p.Tier) != microvm.Tier {
			return nil, invalid("a sandbox made from a template is a microVM")
		}
		if len(p.Mounts) > 0 && !supportsMounts(t, p.Mounts...) {
			return nil, &proto.Error{Code: proto.ErrUnsupported, Message: fmt.Sprintf("the %s tier on this host doesn't take these mounts", h.tierName(p.Tier))}
		}
		if _, ok := t.(StickyDisks); len(p.StickyDisks) > 0 && !ok {
			return nil, &proto.Error{Code: proto.ErrUnsupported, Message: fmt.Sprintf("the %s tier on this host has no sticky disks", h.tierName(p.Tier))}
		}
		defer h.lifecycle.lock(p.SandboxID)()
		if _, err := h.tierOf(p.SandboxID); err == nil {
			// Before any CA is made: a new one would replace the CA the running sandbox of that ID trusts.
			return nil, &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("sandbox %s already exists on this host", p.SandboxID)}
		}
		if p.Egress != nil {
			if err := h.orderNew(t, p.SandboxID, p.Egress.Revision); err != nil {
				return nil, err
			}
		}
		h.requireProtected(p.SandboxID, p.Egress)
		h.requireSigningVersion(p.SandboxID, p.GitSigning, p.SigningVersion)
		e, fresh, err := h.prepareEgress(h.tierName(p.Tier), p.SandboxID, p.Egress)
		if err != nil {
			return nil, err
		}
		p.Egress = e
		info, err := t.Create(ctx, p)
		if err != nil {
			if fresh {
				_ = h.cas.Forget(p.SandboxID)
			}
			return nil, err
		}
		if err := requireGuest(ctx, t, p); err != nil {
			// Its own context: the call's may be what ended.
			cleanup, cancel := context.WithTimeout(context.Background(), time.Minute)
			defer cancel()
			if derr := t.Delete(cleanup, p.SandboxID); derr != nil {
				h.log.Warn("create: the sandbox its guest agent can't serve couldn't be deleted", "sandbox", p.SandboxID, "err", derr)
			}
			if fresh {
				_ = h.cas.Forget(p.SandboxID)
			}
			return nil, err
		}
		return info, nil
	case proto.MethodUpgrade:
		p, err := decode[proto.UpgradeParams](params)
		if err != nil {
			return nil, err
		}
		return h.upgrade(ctx, p)
	case proto.MethodUpgradeSettle:
		p, err := decode[proto.UpgradeRef](params)
		if err != nil {
			return nil, err
		}
		return h.settleUpgrade(ctx, p)
	case proto.MethodUpgradeFreeze, proto.MethodUpgradeThaw:
		p, err := decode[proto.UpgradeRef](params)
		if err != nil {
			return nil, err
		}
		// Both under the lifecycle lock, so a thaw (a rollback, perhaps on a new connection) can't answer before a
		// freeze still waiting for a command or file write has frozen the isolate after it. The freeze can wait under
		// it: commands and file writes take none.
		defer h.lifecycle.lock(p.SandboxID)()
		if method == proto.MethodUpgradeFreeze {
			return map[string]bool{"ok": true}, h.freezeIsolate(p)
		}
		return map[string]bool{"ok": true}, h.thawIsolate(p)
	case proto.MethodStop:
		p, err := decode[proto.StopParams](params)
		if err != nil {
			return nil, err
		}
		// With the other lifecycle calls, so a start or resume's look at whether the sandbox runs holds while it acts.
		defer h.lifecycle.lock(p.SandboxID)()
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		snap, err := t.Stop(ctx, p)
		if err == nil {
			// Its values and signing key aren't needed until it runs again; its CA is, as the guest trusts that one.
			h.forgetSecrets(p.SandboxID)
			h.forgetSigning(p.SandboxID)
		}
		return snap, err
	case proto.MethodEgress:
		p, err := decode[proto.ResumeParams](params)
		if err != nil {
			return nil, err
		}
		defer h.lifecycle.lock(p.SandboxID)()
		t, name, err := h.tierOfNamed(p.SandboxID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, h.setEgress(ctx, t, name, p)
	case proto.MethodEnv:
		p, err := decode[proto.EnvParams](params)
		if err != nil {
			return nil, err
		}
		if p.SandboxID == "" {
			return nil, invalid("sandbox.env needs sandboxId")
		}
		// With the lifecycle calls, so a boot's identity and this rewrite of the guest's file can't cross.
		defer h.lifecycle.lock(p.SandboxID)()
		t, name, err := h.tierOfNamed(p.SandboxID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, h.setEnv(ctx, t, name, p)
	case proto.MethodSecrets:
		p, err := decode[proto.SecretsParams](params)
		if err != nil {
			return nil, err
		}
		if p.SandboxID == "" {
			return nil, invalid("sandbox.secrets needs sandboxId")
		}
		// The placeholders stay the same, so nothing in the sandbox changes: the next request fetches the new values.
		if h.secrets != nil {
			h.secrets.Invalidate(p.SandboxID)
			h.secrets.Require(p.SandboxID, p.Version)
		}
		return struct{}{}, nil
	case proto.MethodSigning:
		p, err := decode[proto.SigningParams](params)
		if err != nil {
			return nil, err
		}
		if p.SandboxID == "" {
			return nil, invalid("sandbox.signing needs sandboxId")
		}
		// With the lifecycle calls, so a boot's identity and this change to the guest's Git configuration can't cross.
		defer h.lifecycle.lock(p.SandboxID)()
		t, name, err := h.tierOfNamed(p.SandboxID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, h.setSigning(ctx, t, name, p)
	case proto.MethodResume, proto.MethodStart:
		p, err := decode[proto.ResumeParams](params)
		if err != nil {
			return nil, err
		}
		defer h.lifecycle.lock(p.SandboxID)()
		t, name, err := h.tierOfNamed(p.SandboxID)
		if err != nil {
			return nil, err
		}
		// A rebase onto images this host hasn't taken is refused before anything changes (the tier checks again as it
		// relinks).
		if method == proto.MethodStart && p.Rebase && p.RebaseTo != "" {
			if err := h.rebaseTarget(p.SandboxID, p.RebaseTo); err != nil {
				return nil, err
			}
		}
		revision := revisionOf(p)
		// A boot with a revision states the sandbox's egress, none being the host's default; one without an egress
		// and without a revision keeps the egress it has, CA certificate included.
		states := p.Egress != nil || revision > 0
		if info, err := t.Get(p.SandboxID); err == nil && info.State == proto.StateRunning {
			// Running already, the tier changes nothing, so neither does the host: not its CA, nor what it holds. A reset
			// (a recovery, or a guest that doesn't answer) boots it again with the egress it has.
			states = false
		}
		if states {
			ok, err := h.orderEgress(t, p.SandboxID, revision)
			if err != nil {
				return nil, err
			}
			// Stale (read before an egress the host has taken since: a sandbox.egress while it was stopped, a clear):
			// it boots with that one.
			states = ok
		}
		p.Egress = withRevision(p.Egress, revision)
		if !states {
			p.Egress = nil
		} else if p.Egress == nil {
			// The host's default from now: the egress it had goes, as a sandbox.egress clear does, before it boots.
			if h.cas != nil {
				_ = h.cas.Forget(p.SandboxID)
			}
			if err := t.SetEgress(p.SandboxID, nil); err != nil {
				return nil, err
			}
		} else {
			h.requireProtected(p.SandboxID, p.Egress)
			if p.Egress, _, err = h.prepareEgress(name, p.SandboxID, p.Egress); err != nil {
				return nil, err
			}
		}
		if p.ClearGitSigning || p.GitSigning != nil {
			ver := signingVersionOf(p.GitSigning, p.SigningVersion)
			if ver > 0 && ver < h.acceptedSigningVersion(t, p.SandboxID) {
				p.GitSigning = nil
				p.ClearGitSigning = false
				p.SigningVersion = 0
			} else {
				if p.ClearGitSigning && h.signing != nil {
					h.signing.Store().Invalidate(p.SandboxID)
				}
				h.requireSigningVersion(p.SandboxID, p.GitSigning, ver)
			}
		}
		return t.Resume(ctx, p, method == proto.MethodStart)
	case proto.MethodFork:
		p, err := decode[proto.ForkParams](params)
		if err != nil {
			return nil, err
		}
		defer h.lifecycle.lock(p.SandboxID, p.NewID)()
		t, name, err := h.tierOfNamed(p.SandboxID)
		if err != nil {
			return nil, err
		}
		if _, err := h.tierOf(p.NewID); err == nil {
			return nil, &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("sandbox %s already exists on this host", p.NewID)}
		}
		if p.Egress == nil {
			// Inherited, as the tier would, but resolved here, in every tier, so the fork's CA is made for what it
			// inherits and its revision is ordered like a given one.
			if p.Egress, err = h.inheritedEgress(t, p.SandboxID); err != nil {
				return nil, err
			}
		}
		if p.Egress != nil {
			if err := h.orderNew(t, p.NewID, p.Egress.Revision); err != nil {
				return nil, err
			}
		}
		h.requireProtected(p.NewID, p.Egress)
		h.requireSigningVersion(p.NewID, p.GitSigning, p.SigningVersion)
		// The fork gets its own CA: its parent's would let one sandbox's key be used for another's traffic.
		e, fresh, err := h.prepareEgress(name, p.NewID, p.Egress)
		if err != nil {
			return nil, err
		}
		p.Egress = e
		info, err := t.Fork(ctx, p)
		if err != nil {
			if fresh {
				_ = h.cas.Forget(p.NewID)
			}
			return nil, err
		}
		return info, nil
	case proto.MethodDelete:
		p, err := decode[proto.DeleteParams](params)
		if err != nil {
			return nil, err
		}
		defer h.lifecycle.lock(p.SandboxID)()
		t, name, err := h.tierOfNamed(p.SandboxID)
		if err == nil && p.Tier != "" && name != p.Tier {
			return nil, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no %s sandbox %s on this host", p.Tier, p.SandboxID)}
		}
		if err != nil {
			// A source's cleanup (exported, or of a tier) finds nothing of its own: an import under way here is a later
			// move's, left as it is.
			if p.Exported != "" || p.Tier != "" {
				return nil, err
			}
			// Only an import of it from another host under way here (a move rolled back): that ends, and the delete is done.
			if mover, ok := h.tiers[microvm.Tier].(SandboxMover); ok {
				if mover.(Tier).Delete(ctx, p.SandboxID) == nil {
					return map[string]bool{"ok": true}, nil
				}
			}
			return nil, err
		}
		// The isolate an upgrade to another host left goes as one upgraded here does, its snapshots kept; so does a
		// microVM moved to another host.
		if source, ok := t.(upgradeSource); ok && p.KeepSnapshots {
			err = source.Dispose(p.SandboxID)
		} else if moved, ok := t.(SandboxMover); ok && p.Exported != "" {
			err = moved.DeleteExported(p.SandboxID, p.Exported)
		} else if moved, ok := t.(SandboxMover); ok && p.KeepSnapshots {
			err = moved.DeleteMoved(p.SandboxID)
		} else {
			err = t.Delete(ctx, p.SandboxID)
		}
		if err != nil {
			return nil, err
		}
		h.forgetSandbox(p.SandboxID)
		return map[string]bool{"ok": true}, nil
	case proto.MethodGet:
		p, err := decode[proto.SandboxRef](params)
		if err != nil {
			return nil, err
		}
		return h.Sandbox(p.SandboxID)
	case proto.MethodList:
		return h.List(), nil
	case proto.MethodMountsRefresh:
		p, err := decode[proto.MountsRefreshParams](params)
		if err != nil {
			return nil, err
		}
		return h.refreshMounts(ctx, p)
	case proto.MethodExec:
		p, err := decode[proto.ExecParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		var onOutput func(string, string)
		if p.Stream && onEvent != nil {
			onOutput = func(stdout, stderr string) {
				onEvent(proto.Event{Kind: "exec.output", Stdout: stdout, Stderr: stderr})
			}
		}
		if p.CommandID != "" {
			return h.runCommand(ctx, t, p, onOutput)
		}
		return t.Exec(ctx, p, onOutput)
	case proto.MethodExecGet:
		p, err := decode[proto.ExecRef](params)
		if err != nil {
			return nil, err
		}
		return h.commandStatus(ctx, p)
	case proto.MethodExecKill:
		p, err := decode[proto.ExecRef](params)
		if err != nil {
			return nil, err
		}
		return h.killCommand(ctx, p)
	case proto.MethodExecOutput:
		p, err := decode[proto.ExecOutputParams](params)
		if err != nil {
			return nil, err
		}
		return h.commandOutput(ctx, p)
	case proto.MethodFileRead:
		p, err := decode[proto.FileParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		if p.Offset < 0 || p.Length < 0 {
			return nil, invalid("offset and length can't be negative")
		}
		data, mode, size, err := t.ReadFile(ctx, p)
		if err != nil {
			return nil, err
		}
		// fileSize, the whole file's, also tells the control plane this host reads ranges: one from before them answers
		// the whole file whatever it was asked.
		return map[string]any{
			"data": base64.StdEncoding.EncodeToString(data), "mode": mode, "size": len(data), "fileSize": size,
		}, nil
	case proto.MethodFileWrite:
		p, err := decode[proto.FileParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		data, err := base64.StdEncoding.DecodeString(p.Data)
		if err != nil {
			return nil, invalid("data isn't base64")
		}
		if p.Fence > 0 {
			return h.fencedWrite(ctx, t, p, data)
		}
		return map[string]bool{"ok": true}, t.WriteFile(ctx, p, data)
	case proto.MethodFilePart, proto.MethodFileComplete, proto.MethodFileAbort:
		p, err := decode[proto.FilePartParams](params)
		if err != nil {
			return nil, err
		}
		return h.fileParts(ctx, method, p)
	case proto.MethodFileExtract:
		p, err := decode[proto.FileExtractParams](params)
		if err != nil {
			return nil, err
		}
		if !filepath.IsAbs(p.Archive) || !filepath.IsAbs(p.Target) {
			return nil, invalid("sandbox.files.extract needs an absolute archive and target")
		}
		extractor, err := h.archiveExtractor(p.SandboxID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, extractor.ExtractArchive(ctx, p)
	case proto.MethodFileDelete:
		p, err := decode[proto.FileParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, t.DeleteFile(ctx, p)
	case proto.MethodFileList:
		p, err := decode[proto.FileParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		entries, err := t.ListFiles(ctx, p)
		return map[string]any{"entries": entries}, err
	case proto.MethodProcesses:
		p, err := decode[proto.ProcessesParams](params)
		if err != nil {
			return nil, err
		}
		return h.listProcesses(ctx, p)
	case proto.MethodSnapshotList:
		p, err := decode[proto.SnapshotParams](params)
		if err != nil {
			return nil, err
		}
		var out []proto.SnapshotInfo
		shared := []proto.SharedBytes{}
		for _, name := range h.order {
			// Each snapshot as it is on the disk now, where the tier measures it (FeatureSnapshotSizes).
			if measured, ok := h.tiers[name].(SnapshotMeasurer); ok {
				snaps, groups := measured.MeasuredSnapshots(p.SandboxID)
				out = append(out, snaps...)
				shared = append(shared, groups...)
			} else {
				out = append(out, h.tiers[name].Snapshots(p.SandboxID)...)
			}
		}
		return map[string]any{"snapshots": out, "shared": shared}, nil
	case proto.MethodSnapshotSave:
		p, err := decode[proto.SnapshotParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		return t.SaveSnapshot(ctx, p)
	case proto.MethodSnapshotKeep:
		p, err := decode[proto.SnapshotParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOfSnapshot(p.From)
		if err != nil {
			return nil, err
		}
		return t.KeepSnapshot(ctx, p)
	case proto.MethodSnapshotDel:
		p, err := decode[proto.SnapshotParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOfSnapshot(p.SnapshotID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, t.DeleteSnapshot(p.SnapshotID)
	case proto.MethodSnapshotTree:
		p, err := decode[proto.SnapshotParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOfSnapshot(p.SnapshotID)
		if err != nil {
			return nil, err
		}
		entries, err := t.SnapshotFiles(p.SnapshotID, p.Path)
		return map[string]any{"entries": entries}, err
	case proto.MethodSnapshotRead:
		p, err := decode[proto.SnapshotParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOfSnapshot(p.SnapshotID)
		if err != nil {
			return nil, err
		}
		data, err := t.SnapshotRead(p.SnapshotID, p.Path)
		if err != nil {
			return nil, err
		}
		return map[string]any{"data": base64.StdEncoding.EncodeToString(data), "size": len(data)}, nil
	case proto.MethodStickyCommit:
		p, err := decode[proto.StickyCommitParams](params)
		if err != nil {
			return nil, err
		}
		// The whole call, queued behind another commit of the sandbox's or not, within the control plane's time for
		// it: its trim takes only what leaves the freeze its lease, and its map's wait what is left.
		ctx, cancel := context.WithTimeout(ctx, stickyCommitAnswerWait)
		defer cancel()
		var sticky StickyDisks
		res, err := func() (proto.StickyCommitResult, error) {
			// With the lifecycle calls: a stop waits for the commit's freeze, clone and thaw.
			defer h.lifecycle.lock(p.SandboxID)()
			t, err := h.tierOf(p.SandboxID)
			if err != nil {
				return proto.StickyCommitResult{}, err
			}
			var ok bool
			if sticky, ok = t.(StickyDisks); !ok {
				return proto.StickyCommitResult{}, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("sandbox %s has no sticky disk %s", p.SandboxID, p.DiskID)}
			}
			return sticky.CommitSticky(ctx, p)
		}()
		if err != nil {
			return nil, err
		}
		// Its map, after the lock: the sandbox's other calls don't wait for it.
		res.MapDigest = sticky.StickyMapDigest(ctx, p.DiskID, p.Version)
		return res, nil
	case proto.MethodStickyDelete:
		p, err := decode[proto.StickyDeleteParams](params)
		if err != nil {
			return nil, err
		}
		sticky, ok := h.tiers[microvm.Tier].(StickyDisks)
		if !ok {
			return nil, &proto.Error{Code: proto.ErrUnsupported, Message: "this host has no sticky disks"}
		}
		return map[string]any{}, sticky.DeleteSticky(p)
	case proto.MethodDiskFetch:
		return h.diskFetch(params)
	case proto.MethodSandboxExport:
		return h.sandboxExport(ctx, params)
	case proto.MethodSandboxExportDelete:
		return h.sandboxExportDelete(params)
	case proto.MethodSandboxImport:
		return h.sandboxImport(ctx, params)
	case proto.MethodSandboxImportCancel:
		return h.sandboxImportCancel(params)
	case proto.MethodSandboxMemory:
		return h.sandboxMemory(params)
	case proto.MethodHostImages:
		return h.hostImages(params)
	case proto.MethodTemplateBuild, proto.MethodTemplateDelete:
		return h.templateCall(ctx, method, params)
	}
	return nil, &proto.Error{Code: proto.ErrUnsupported, Message: "unknown method " + method}
}

// forgetSandbox lets go of what the host keeps of a sandbox it has deleted: its protected values, its signing key, its
// egress CA, its egress revision floor and its commands.
func (h *Host) forgetSandbox(id string) {
	h.forgetSecrets(id)
	h.forgetSigning(id)
	if h.cas != nil {
		_ = h.cas.Forget(id)
	}
	h.forgetFloor(id)
	h.runs.forget(id)
}

// List is every sandbox on the host.
func (h *Host) List() []proto.SandboxInfo {
	out := []proto.SandboxInfo{} // [], not null, on a host with none
	for _, name := range h.order {
		out = append(out, h.tiers[name].List()...)
	}
	return out
}

// DialPort opens a stream to a port of a running sandbox.
func (h *Host) DialPort(ctx context.Context, id string, port int) (net.Conn, error) {
	t, err := h.tierOf(id)
	if err != nil {
		return nil, err
	}
	return t.DialPort(ctx, id, port)
}

var _ = exec.Command

// StickyDisks is a tier with sticky disks (FeatureStickyDisks): the microVM tier.
type StickyDisks interface {
	CommitSticky(ctx context.Context, p proto.StickyCommitParams) (proto.StickyCommitResult, error)
	// StickyMapDigest waits a while for the block map of a version just committed, and answers its digest ("" if not).
	StickyMapDigest(ctx context.Context, diskID, version string) string
	DeleteSticky(p proto.StickyDeleteParams) error
	StickyHoldings() []proto.StickyDiskHolding
}

// The microVM tier has sticky disks: without this, the host would stop reporting FeatureStickyDisks unnoticed.
var _ StickyDisks = (*microvm.Manager)(nil)

// SnapshotMeasurer is a tier that measures its snapshots as they are on the disk now (FeatureSnapshotSizes): the
// host's snapshot.list answers its snapshots with those sizes, not the ones they had when they were made.
type SnapshotMeasurer interface {
	MeasuredSnapshots(sandboxID string) ([]proto.SnapshotInfo, []proto.SharedBytes)
}

// stickyCommitAnswerWait is how long a sticky.commit has, from its arrival to its answer: within the control plane's
// 120 seconds for a call, with room for the answer to reach it. A commit queued behind another of its sandbox's (the
// lifecycle lock) spends its wait there too.
const stickyCommitAnswerWait = 110 * time.Second
