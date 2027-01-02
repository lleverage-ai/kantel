// Package agent is kantel-host's daemon: the tiers behind one sandbox interface, the egress proxy, and the
// connection to the control plane.
package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"slices"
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
	// confined is whether the VMs it starts are confined (Facts.VMsConfined); nil when it starts none.
	confined *bool
	// callKantel stands in for the link to Kantel in tests (nil: the link).
	callKantel func(ctx context.Context, method string, params any) (json.RawMessage, error)
	// welcomeWithin replaces welcomeWait in tests.
	welcomeWithin time.Duration
	// secrets holds sandboxes' protected values, in memory only, fetched from Kantel (secrets.fetch) on first use.
	secrets *protect.Store
	// secretsEnd is when those, and the signing keys, may no longer be used unless the host hears from Kantel before (heard),
	// and secretsEnding drops them then.
	secretsEnd    time.Time
	secretsEnding *time.Timer
	// fences are each sandbox path's environment set-up fence (fencedWrite).
	fences writeFences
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
	// guests is one piece of the host's own work in a guest at a time per sandbox, taken without lifecycle held, and cuts
	// what ends the one under way, by sandbox (inguest.go).
	guests sandboxLocks
	cuts   sync.Map
	// trustWaits are the calls answered once a guest's programs trust the certificates in force.
	trustWaits trustWaits
	// finishing are the guests that are to be told something later (finishInGuest).
	finishing guestTimers
	// undropped are the sandboxes whose upstream credentials are off their egress but maybe not off its disk
	// (dropCredentialsOf).
	undropped sync.Map
	// making are the sandboxes being made here, which no tier may have yet (making.go).
	making making
	// makingSnapshots are the snapshots a save or keep under way is to make, which no tier has yet.
	makingSnapshots making
	// ended are the placements whose sandbox was deleted (proto.DeleteParams.Admission): nothing more is made for them.
	ended endedAdmissions
	// runs are the commands with a control plane's ID running, and the detached ones the host ran (commands.go).
	runs commandRuns
	// operations are the control plane's calls named by an operation ID, running and lately ended (operations.go).
	operations operations
	// floors are the latest egress revisions the host has taken (by sandbox ID), a null egress's too, so a stale update
	// or boot arriving late is ignored; kept on disk too (floorDir), across restarts.
	floors egressFloors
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
	// signingAcks says the link's welcome had SigningAcks: signing decisions wait for Kantel's signing.ack (signing.go).
	signingAcks bool
	// usage samples the host and its sandboxes while RunUsage runs (usage.go).
	usage *usageSampler
	// disk is what takes the space on the host's disk, measured now and then for the heartbeat (diskusage.go).
	disk diskMeasure
	// holdings caches the microVM tier's on-disk holdings between mutations and periodic refreshes (holdings.go).
	holdings holdingsCache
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
	h.signingLog = newSigningBatcher(h.operations.run(), h.signingLink, h.sendSigning, h.log)
	h.signing = signing.NewManager(signing.NewStore(h.fetchSigning))
	h.signing.OnRecord = h.signingLog.record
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
	if kvm && cfg.RunsVMs() && fileExists(cfg.Firecracker) {
		if confine, err = h.confineVMs(); err != nil {
			return nil, err
		}
	}
	if (all || want[microvm.Tier]) && kvm && fileExists(cfg.Firecracker) && fileExists(cfg.Kernel) && fileExists(cfg.SandboxImage) {
		if err := h.startMicroVMs(dest, confine); err != nil {
			return nil, err
		}
	} else if want[microvm.Tier] {
		log.Warn("microVM tier off: needs /dev/kvm, firecracker, a kernel and the sandbox image", "kvm", kvm, "firecracker", cfg.Firecracker, "kernel", cfg.Kernel, "image", cfg.SandboxImage)
	}
	runtime, isolateReady := h.isolateRuntime(kvm)
	if (all || want[isolate.Tier]) && isolateReady {
		if err := h.startIsolates(runtime, confine); err != nil {
			return nil, err
		}
	} else if want[isolate.Tier] {
		log.Warn("isolate tier off: its runtime isn't installed", "runtime", cfg.IsolateRuntime)
	}
	if len(h.tiers) == 0 {
		return nil, errors.New("this host can run no sandbox tier: run `kantel-host doctor`")
	}
	h.endUpgrades()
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
	if mv, ok := h.tiers[microvm.Tier]; ok {
		for _, info := range mv.List() {
			h.finishInGuest(info.ID, 0)
		}
	}
	go h.egressLog.run()
	go h.signingLog.run()
	return h, nil
}

// confineVMs makes what starts the host's VMs' Firecrackers confined, and notes whether they are (Facts.VMsConfined):
// nil when this machine can't, which is an error only with requireConfinedVMs.
func (h *Host) confineVMs() (*fc.Confiner, error) {
	if spool, _ := h.cfg.spool(); spool != "" {
		if made, err := mountSpool(spool); !made {
			h.log.Info("memory snapshots go to a spool without huge pages, so stops and forks that keep memory take longer", "dir", spool, "why", err)
		}
	}
	confine, err := confiner(h.cfg, filepath.Join(h.cfg.Root, "vmm-trial"))
	if err != nil {
		if h.cfg.RequireConfinedVMs {
			return nil, fmt.Errorf("VMs can't be confined here, and requireConfinedVMs is set: %w", err)
		}
		h.log.Warn("VMs aren't confined: each one's Firecracker runs as kantel-host's own user", "error", err)
	}
	confined := err == nil
	h.confined = &confined
	return confine, nil
}

// startMicroVMs starts the microVM tier, with the network and the egress proxy its sandboxes reach the internet through.
func (h *Host) startMicroVMs(dest egress.Destinations, confine *fc.Confiner) error {
	cfg := h.cfg
	netm, err := network.New(cfg.Subnet, cfg.ProxyPort, false)
	if err != nil {
		return fmt.Errorf("sandbox network: %w", err)
	}
	h.net = netm
	h.proxy.Resolve = h.resolveAddr
	if err := h.proxy.Listen(fmt.Sprintf("0.0.0.0:%d", cfg.ProxyPort)); err != nil {
		return fmt.Errorf("egress proxy: %w", err)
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
			return fmt.Errorf("injectGuestAgent: %w", err)
		}
		h.log.Info("microVMs boot through Kantel's initramfs (injected guest agent)", "agent", cfg.GuestAgent, "initramfs", initrd)
	}
	mnt, err := h.newMounts(dest)
	if err != nil {
		return err
	}
	bundleCache, bundleDrives, err := h.newBundles()
	if err != nil {
		return err
	}
	mv, err := microvm.New(microvm.Config{
		SpoolDir: spoolDir, SpoolMaxMiB: spoolMax, Initrd: initrd, TemplateRegistry: cfg.TemplateRegistry, Mounts: mnt,
		Signing:         h.signing,
		TemplateBuilder: templateBuilder(cfg.TemplateBuilder),
		Bundles:         bundleCache, BundleDrives: bundleDrives, FetchBundle: h.fetchBundle, MountEvents: h.mountsEvent,
		FetchSticky: h.fetchStickyLater, FetchRootfs: h.fetchRootfs, FetchTemplate: h.fetchTemplate,
		Pool: h.pool, HostImage: h.hostImage,
		Root: cfg.Root + "/microvm", Firecracker: cfg.Firecracker, Confine: confine, Kernel: cfg.Kernel, Rootfs: cfg.SandboxImage,
		Sizes: sizes, Network: netm, ProxyPort: cfg.ProxyPort, DNS: cfg.DNS, Log: h.log, KeepForkSnapshots: cfg.KeepForkSnapshots,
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
		return err
	}
	h.add(microvm.Tier, mv)
	return nil
}

// isolateRuntime is what the isolate tier runs on this host, and whether it is installed: isolate VMs, or kantel-isolate
// on the host itself (or, on a host updated by its binary alone, workerd).
func (h *Host) isolateRuntime(kvm bool) (isolate.Config, bool) {
	cfg := h.cfg
	run := isolate.Config{Runtime: cfg.IsolateRuntime, Firecracker: cfg.Firecracker, Binary: cfg.IsolateBinary, Assets: cfg.IsolateAssets}
	if cfg.IsolateRuntime != "native" {
		return run, kvm && fileExists(cfg.Firecracker) && fileExists(cfg.Kernel) && fileExists(cfg.IsolateImage)
	}
	if fileExists(cfg.IsolateBinary) && fileExists(cfg.IsolateAssets) {
		return run, true
	}
	workerd, bundle := cfg.legacyNativeRuntime()
	if workerd == "" {
		return run, false
	}
	// A native host installed with workerd and updated to this binary alone (an update fetches kantel-host only):
	// it keeps running workerd, rather than losing its isolates, until kantel-isolate is installed.
	h.log.Warn("isolate tier on workerd, from before kantel-isolate: run the install command again to install kantel-isolate and its assets",
		"workerd", workerd, "isolateBinary", cfg.IsolateBinary, "isolateAssets", cfg.IsolateAssets)
	run.Binary, run.Assets, run.LegacyWorkerd, run.LegacyBundle = "", "", workerd, bundle
	return run, true
}

// startIsolates starts the isolate tier on run (isolateRuntime).
func (h *Host) startIsolates(run isolate.Config, confine *fc.Confiner) error {
	run.Root, run.Confine, run.Egress, run.Rules = h.cfg.Root+"/isolate", confine, h.proxy, h.liveRules
	run.Log, run.Events = h.log, h.sandboxEvent
	// A VM runtime's images, held on one version for the daemon's lifetime (isolateImages); native uses none.
	run.Kernel, run.Rootfs = h.cfg.Kernel, h.cfg.IsolateImage
	if run.Runtime != "native" {
		run.Kernel, run.Rootfs = h.isolateImages(h.cfg)
	}
	iso, err := isolate.New(run)
	if err != nil {
		return err
	}
	h.add(isolate.Tier, iso)
	// Its template (or, native, a first start), so the facts say what its runtime can do (Facts.Isolate).
	go iso.Prepare(context.Background())
	return nil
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
	if fn == nil {
		// Nobody to tell, as while the host is still being made.
		return
	}
	if held || info.Tier == microvm.Tier && h.staged(info.ID) {
		// Being upgraded: its microVM's create and its isolate's going are told as one, once it is done (upgrade.go). Nor is
		// what becomes of a microVM that one left told, as its VM goes at last.
		return
	}
	fn(proto.Event{Kind: "sandbox", Sandbox: &info})
}

// List is every sandbox on the host, those still being made among them (starting).
func (h *Host) List() []proto.SandboxInfo {
	making := h.making.list()
	out := []proto.SandboxInfo{} // [], not null, on a host with none
	at := map[string]int{}
	// The isolates looked at first: one that becomes a microVM meanwhile is then seen as the one, the other or both, never as
	// neither.
	has := map[string][]proto.SandboxInfo{}
	for _, name := range slices.Backward(h.order) {
		has[name] = h.tiers[name].List()
	}
	for _, name := range h.order {
		for _, info := range has[name] {
			i, twice := at[info.ID]
			if !twice {
				at[info.ID] = len(out)
				out = append(out, info)
			} else if h.staged(info.ID) || !h.tiers[out[i].Tier].Has(info.ID) {
				// An upgrade's two, its microVM first: the isolate, while that is being made, or was undone since.
				out[i] = info
			}
		}
	}
	for _, info := range making {
		if _, listed := at[info.ID]; !listed {
			out = append(out, info)
		}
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
