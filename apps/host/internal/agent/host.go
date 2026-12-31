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
	"sync"
	"sync/atomic"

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
	if kvm && cfg.RunsVMs() && fileExists(cfg.Firecracker) {
		if confine, err = confiner(cfg, filepath.Join(cfg.Root, "vmm-trial")); err != nil {
			if cfg.RequireConfinedVMs {
				return nil, fmt.Errorf("VMs can't be confined here, and requireConfinedVMs is set: %w", err)
			}
			log.Warn("VMs aren't confined: each one's Firecracker runs as kantel-host's own user", "error", err)
		}
		confined := err == nil
		h.confined = &confined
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
	if held {
		// Being upgraded: its microVM's create and its isolate's going are told as one, once it is done (upgrade.go).
		return
	}
	if fn != nil {
		fn(proto.Event{Kind: "sandbox", Sandbox: &info})
	}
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
