package agent

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/hostinfo"
	"github.com/lleverage-ai/kantel/apps/host/internal/images"
	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/memplan"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Config is /etc/kantel-host/config.json. `kantel-host join` writes it; everything but the control plane, the host's
// ID and its credential has a default.
type Config struct {
	// ControlPlane is Kantel's origin, such as https://kantel.example.com. Empty: run with no control plane (bench).
	ControlPlane string `json:"controlPlane"`
	HostID       string `json:"hostId,omitempty"`
	// Credential is the host's khc_ credential. Kept in this file, readable by root only.
	Credential string `json:"credential,omitempty"`
	// TokenSHA256 is the SHA-256 of the kth_ token the host registered with, so running the same join command again
	// after an interruption carries on rather than trying to use the token a second time. Never the token itself.
	TokenSHA256 string            `json:"tokenSha256,omitempty"`
	Name        string            `json:"name,omitempty"`
	Labels      map[string]string `json:"labels,omitempty"`

	// Root holds sandboxes, snapshots and templates (default /var/lib/kantel-host).
	Root string `json:"root,omitempty"`
	// Images: the guest kernel and root filesystems (default Root/images/...).
	Kernel       string `json:"kernel,omitempty"`
	SandboxImage string `json:"sandboxImage,omitempty"`
	IsolateImage string `json:"isolateImage,omitempty"`
	Firecracker  string `json:"firecracker,omitempty"`
	// RequireConfinedVMs refuses to start on a machine where each VM's Firecracker can't run as a user of its own,
	// seeing only that VM's files (fc.Confiner). A new install sets it, unless told --allow-unconfined-vms. Off (a host
	// installed before that), such a host says so (its log, doctor, and Facts.VMsConfined) and runs them as itself.
	RequireConfinedVMs bool `json:"requireConfinedVMs,omitempty"`
	// IsolateBinary and IsolateAssets are the native isolate runtime's kantel-isolate and its assets directory
	// (default Root/bin/kantel-isolate and Root/isolate-assets); the VM runtime has both in its image.
	IsolateBinary string `json:"isolateBinary,omitempty"`
	IsolateAssets string `json:"isolateAssets,omitempty"`
	// Workerd and IsolateBundle are the native isolate runtime from before kantel-isolate: workerd and its worker's
	// directory. A native host runs them only while it has no IsolateBinary and IsolateAssets (one updated to this
	// version by the binary alone), until the install is run again.
	Workerd       string `json:"workerd,omitempty"`
	IsolateBundle string `json:"isolateBundle,omitempty"`

	// Tiers to run; default every tier the host can.
	Tiers []string `json:"tiers,omitempty"`
	// IsolateRuntime is "microvm" (default) or "native": kantel-isolate on the host itself, for a host without KVM,
	// and only for code you trust (every isolate of an account is in one process, with no VM around it).
	IsolateRuntime string       `json:"isolateRuntime,omitempty"`
	Sizes          []proto.Size `json:"sizes,omitempty"`
	// ReserveMemoryMiB is kept back for the host itself (default 2048 or a tenth of memory, whichever is more).
	ReserveMemoryMiB int64 `json:"reserveMemoryMiB,omitempty"`
	// OvercommitMemory lets running sandboxes be given more memory than the host has, as a ratio (default 1.5:
	// restored sandboxes share their template's unchanged pages).
	OvercommitMemory float64 `json:"overcommitMemory,omitempty"`
	// MemoryOvercommit, with enabled true (experimental, default off), admits microVMs by the memory they use rather
	// than what they were given, up to maxRatio (default 2.5) times the memory less ReserveMemoryMiB, and guards the host
	// when they all want it at once: free page reporting, reclaim through the balloons, refusing creates, then the
	// out-of-memory step. Package memplan says how. Needs usage sampling (usageIntervalSeconds not below 0).
	MemoryOvercommit memplan.Settings `json:"memoryOvercommit,omitzero"`
	// Subnet sandboxes' addresses come from (default 10.231.0.0/16).
	Subnet string `json:"subnet,omitempty"`
	// DNS is no longer used: sandboxes have no route to a DNS server (the egress proxy resolves names). Kept so old
	// configs load.
	DNS []string `json:"dns,omitempty"`
	// Egress: the default for sandboxes that don't say ("open" unless set). Every mode goes out through the host's
	// egress proxy only; "open" is the proxy with no rules, "none" not even the proxy.
	Egress string `json:"egress,omitempty"`
	// EgressAllowCIDRs are private ranges the egress proxy may connect to anyway, such as a LAN package mirror
	// ("192.168.10.0/24"). The sandbox subnet, the pool's mesh and clouds' metadata addresses stay refused.
	EgressAllowCIDRs []string `json:"egressAllowCIDRs,omitempty"`
	// ProxyPort is the host's egress proxy, on each sandbox's gateway address (default 3129).
	ProxyPort int `json:"proxyPort,omitempty"`
	// ProxyDataPath is the switch for the egress data path: when false (the default), the control plane's egress
	// settings (upstream, token, allow/deny) are ignored and sandboxes get the host's default egress. Experimental.
	ProxyDataPath bool `json:"proxyDataPath,omitempty"`
	// InjectGuestAgent boots microVMs through Kantel's initramfs, which puts the guest agent (GuestAgent, a static
	// kantel-guest) into the image at boot, so SandboxImage can be any Linux root filesystem: Kantel's, debian, alpine,
	// busybox. Off (the default), the image must ship kantel-init and the agent itself, as Kantel's does. Experimental.
	InjectGuestAgent bool `json:"injectGuestAgent,omitempty"`
	// GuestAgent is the static kantel-guest the initramfs is made from (default Root/images/kantel-guest).
	GuestAgent string `json:"guestAgent,omitempty"`
	// SpoolDir is RAM (tmpfs) memory snapshots go to first, so stop and fork don't wait for the disk (default
	// /dev/shm/kantel-host); SpoolMaxMiB caps it (default an eighth of memory, at most 16 GiB; -1 turns it off).
	SpoolDir    string `json:"spoolDir,omitempty"`
	SpoolMaxMiB int64  `json:"spoolMaxMiB,omitempty"`
	// KeepForkSnapshots keeps a live fork's snapshot as an automatic snapshot of its source, its disk copied into the
	// fork, as hosts did before. Off (the default), the fork takes the snapshot's disk, one copy of the disk fewer, and
	// the snapshot, which nothing restores again, is deleted once the fork has started.
	KeepForkSnapshots bool `json:"keepForkSnapshots,omitempty"`
	// MountCacheMiB is the host's read cache for sandboxes' bucket mounts, shared by every sandbox on the host
	// (default 10240; -1 turns bucket mounts off). MountCacheDir is where it is (default Root/mount-cache).
	MountCacheMiB int64  `json:"mountCacheMiB,omitempty"`
	MountCacheDir string `json:"mountCacheDir,omitempty"`
	// BundleCacheMiB bounds the erofs images of bundles kept on the host for sandboxes' bundle mounts, beyond the ones
	// sandboxes use now (default 10240; -1 turns bundle mounts off). BundleCacheDir is where they are (default
	// Root/bundles). Bundle mounts need mkfs.erofs (erofs-utils).
	BundleCacheMiB int64  `json:"bundleCacheMiB,omitempty"`
	BundleCacheDir string `json:"bundleCacheDir,omitempty"`
	// BundleDrives is how many bundles a microVM can mount (default 8, at most 12): every microVM has that many
	// read-only drives, empty until a bundle is attached.
	BundleDrives int `json:"bundleDrives,omitempty"`
	// AutoUpdate lets the control plane move the host to the version it wants (default true).
	AutoUpdate *bool `json:"autoUpdate,omitempty"`
	// AllowUnverifiedUpdates installs an update without checking that Kantel's release workflow built it, for a
	// deployment that serves its hosts binaries it built itself (default false). Only the host's operator can set it:
	// the control plane, which says where an update is, can't.
	AllowUnverifiedUpdates bool `json:"allowUnverifiedUpdates,omitempty"`
	// TemplateRegistry is the operator's registry templates' Kantel base images are pulled from, by digest, such as
	// ghcr.io/lleverage-ai (no default). Unset, the host makes templates only from SandboxImage, and refuses a template
	// whose base is pinned to a digest.
	TemplateRegistry string `json:"templateRegistry,omitempty"`
	// TemplateBuilder switches on templates' custom images (a Dockerfile, or an image reference), built in a build
	// microVM whose only network is the sandbox egress proxy (experimental; needs injectGuestAgent). Unset: off.
	TemplateBuilder *TemplateBuilderConfig `json:"templateBuilder,omitempty"`
	// UsageIntervalSeconds is how often the host samples its own and its sandboxes' CPU and memory and pushes them to
	// the control plane (a "usage" event; default 5, below 0 never).
	UsageIntervalSeconds int `json:"usageIntervalSeconds,omitempty"`
	// MicroVM holds the microVM tier's template settings.
	MicroVM MicroVMConfig `json:"microvm,omitempty"`
	// ControlSocket is the Unix socket the daemon answers `kantel-host sandboxes` and `status` on: read-only, root
	// only (default DefaultControlSocket; "off" serves none).
	ControlSocket string `json:"controlSocket,omitempty"`

	// MeshPort is the UDP port of the host's WireGuard mesh with the other hosts of its pool (default 51820; -1 turns
	// the mesh off, and the host doesn't offer it). The mesh comes up only once the control plane puts the host in one,
	// when its pool has sync on.
	MeshPort int `json:"meshPort,omitempty"`
	// MeshEndpoints are where the host's peers reach it besides its interface addresses: "host:port", or a host with
	// MeshPort, such as a forwarded port or a name. Peers try them first.
	MeshEndpoints []string `json:"meshEndpoints,omitempty"`
	// SyncRateMbit is the most peer sync may move over the mesh, in Mbit/s, each way: what the host serves its peers, and
	// what it fetches from them (default 0: half the link of its default route, or of 1 Gbit/s when that isn't known;
	// -1: no limit).
	SyncRateMbit int `json:"syncRateMbit,omitempty"`
	// SyncFetches is how many disk versions the host fetches from its peers at once (default 2); others wait their turn.
	SyncFetches int `json:"syncFetches,omitempty"`

	// ImagePatching is the switch for versioned host images (experimental, default off): the host keeps each version
	// of the kernel and images side by side under ImagesDir, takes new ones from the control plane's image channel,
	// checks their signatures, and keeps every sandbox on the images it was made on until it is restarted on the
	// latest. Off, the host behaves as before.
	ImagePatching bool `json:"imagePatching,omitempty"`
	// AutoUpdateImages, with image patching on, follows the control plane's image channel (default true).
	AutoUpdateImages *bool `json:"autoUpdateImages,omitempty"`
	// ImageSignatures is "require" (default: unsigned or mis-signed images are refused), "warn" (logged, then used)
	// or "off".
	ImageSignatures string `json:"imageSignatures,omitempty"`
	// ImageIdentity (a regexp) and ImageIssuer are the signing certificate's: Kantel's image workflow by default.
	ImageIdentity string `json:"imageIdentity,omitempty"`
	ImageIssuer   string `json:"imageIssuer,omitempty"`
	// ImageKey is a cosign public key to check signatures with instead of the identity (an install that builds and
	// signs its own images).
	ImageKey string `json:"imageKey,omitempty"`
	// ImageSource, with image patching on, is a private source of host images the host follows instead of the
	// control plane's image channel (experimental; unset: off). See ImageSourceConfig.
	ImageSource *ImageSourceConfig `json:"imageSource,omitempty"`
	// Cosign is the cosign binary signatures are checked with (default Root/bin/cosign, fetched at start).
	Cosign string `json:"cosign,omitempty"`
	// ImagesDir holds the versioned images (default Root/images).
	ImagesDir string `json:"imagesDir,omitempty"`
}

// ImageSourceConfig is a private source of host images (images.Source): images Kantel doesn't publish, such as a
// sandbox image with Chrome for Testing, for the operator's own hosts. Its versions are checked like the channel's:
// the manifest's signature (against ImageKey, for images the operator signs), every file's digest, then one rename
// makes the version current for new sandboxes, and every sandbox stays on the version it was made on.
type ImageSourceConfig struct {
	// Type is "http" (the default: a directory, local or over HTTPS, with channel.json naming the version) or
	// "github-release" (a repository's API URL: its latest release is the version).
	Type string `json:"type,omitempty"`
	URL  string `json:"url"`
	// HeadersFile holds the headers every request to URL's origin carries (`Name: value` lines), such as
	// `Authorization: Bearer …` or a Cloudflare Access service token. Only its owner may read it (mode 600 or 400), and it must belong to the user the
	// host runs as; otherwise the source isn't followed. Its values are never logged.
	HeadersFile string `json:"headersFile,omitempty"`
	// IntervalMinutes is how often the host asks the source for its version (default 60, at least 5).
	IntervalMinutes int `json:"intervalMinutes,omitempty"`
}

// interval is how often the source is checked.
func (c ImageSourceConfig) interval() time.Duration {
	switch {
	case c.IntervalMinutes == 0:
		return time.Hour
	case c.IntervalMinutes < 5:
		return 5 * time.Minute
	}
	return time.Duration(c.IntervalMinutes) * time.Minute
}

// MicroVMConfig is the microVM tier's template settings.
type MicroVMConfig struct {
	// SharedTemplate (default true) makes a template snapshot per vCPU count, on disk, serve every memory and disk
	// size of that count, named or custom: a sandbox restores in well under a second with no warm pool and no
	// template of its own to boot first; its memory is plugged with virtio-mem and its disk is grown. The named
	// sizes' counts are made in the background when the host starts, any other count on its first create (which
	// cold-boots meanwhile). false keeps a template per named size and cold-boots custom shapes, as before. Package
	// microvm (shared.go) says how.
	SharedTemplate *bool `json:"sharedTemplate,omitempty"`
	// The shared templates' shape. TemplateVCPUs is the most vCPUs a shared template has (default the host's CPUs,
	// at most 32); TemplateMemoryMiB the memory one boots with (default the least of the named sizes', at least
	// 1024); TemplateMaxMemoryMiB the most memory one can grow to (default the machine's); TemplateDiskGiB the disk
	// one is made with (default the smallest of the named sizes'). A shape outside them cold-boots.
	TemplateVCPUs        int `json:"templateVCPUs,omitempty"`
	TemplateMemoryMiB    int `json:"templateMemoryMiB,omitempty"`
	TemplateMaxMemoryMiB int `json:"templateMaxMemoryMiB,omitempty"`
	TemplateDiskGiB      int `json:"templateDiskGiB,omitempty"`
	// MinDiskGiB and MaxDiskGiB bound the disk a sandbox may ask for apart from its vCPUs and memory (kantel new
	// --disk). Defaults: the smallest named size's disk, and 1024 GiB. A create also needs that much disk free.
	MinDiskGiB int `json:"minDiskGiB,omitempty"`
	MaxDiskGiB int `json:"maxDiskGiB,omitempty"`
}

// SharedTemplates says whether the microVM tier's shared templates are on (the default).
func (c MicroVMConfig) SharedTemplates() bool {
	return c.SharedTemplate == nil || *c.SharedTemplate
}

const DefaultRoot = "/var/lib/kantel-host"

// DefaultControlSocket is where the daemon's control socket is unless the config says otherwise.
const DefaultControlSocket = "/run/kantel-host/agent.sock"

func LoadConfig(path string) (Config, error) {
	var cfg Config
	raw, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return cfg, err
	}
	if err == nil {
		if err := json.Unmarshal(raw, &cfg); err != nil {
			return cfg, fmt.Errorf("%s: %w", path, err)
		}
	}
	cfg.Defaults()
	return cfg, nil
}

// Defaults fills what isn't set.
func (c *Config) Defaults() {
	if c.Root == "" {
		c.Root = DefaultRoot
	}
	imageDir := filepath.Join(c.Root, "images")
	set := func(p *string, v string) {
		if *p == "" {
			*p = v
		}
	}
	set(&c.Kernel, filepath.Join(imageDir, "vmlinux"))
	set(&c.SandboxImage, filepath.Join(imageDir, "sandbox.ext4"))
	set(&c.IsolateImage, filepath.Join(imageDir, "isolate.ext4"))
	set(&c.GuestAgent, filepath.Join(imageDir, "kantel-guest"))
	set(&c.Firecracker, filepath.Join(c.Root, "bin", "firecracker"))
	set(&c.IsolateBinary, filepath.Join(c.Root, "bin", "kantel-isolate"))
	set(&c.IsolateAssets, filepath.Join(c.Root, "isolate-assets"))
	set(&c.IsolateRuntime, "microvm")
	set(&c.Subnet, "10.231.0.0/16")
	set(&c.Egress, "open")
	if len(c.DNS) == 0 {
		c.DNS = []string{"1.1.1.1", "8.8.8.8"}
	}
	if c.ProxyPort == 0 {
		c.ProxyPort = 3129
	}
	set(&c.SpoolDir, "/dev/shm/kantel-host")
	if c.OvercommitMemory == 0 {
		c.OvercommitMemory = 1.5
	}
	set(&c.ImageSignatures, images.PolicyRequire)
	set(&c.ImageIdentity, images.DefaultIdentity)
	set(&c.ImageIssuer, images.DefaultIssuer)
	set(&c.Cosign, c.OwnCosign())
	set(&c.ImagesDir, imageDir)
	set(&c.ControlSocket, DefaultControlSocket)
}

// spool is where memory snapshots go first, and the most it holds; "" when that is off.
func (c Config) spool() (dir string, maxMiB int64) {
	maxMiB = c.SpoolMaxMiB
	if maxMiB == 0 {
		maxMiB = min(16384, hostinfo.MemoryMiB()/8)
	}
	if maxMiB <= 0 {
		return "", maxMiB
	}
	return c.SpoolDir, maxMiB
}

// RunsVMs is whether the config asks for a tier that runs in VMs: microVMs, or isolates not on the native runtime.
func (c Config) RunsVMs() bool {
	return len(c.Tiers) == 0 || slices.Contains(c.Tiers, microvm.Tier) || (slices.Contains(c.Tiers, isolate.Tier) && c.IsolateRuntime != "native")
}

// OwnCosign is Kantel's own copy of cosign, kept at the version kantel-host pins (images.FetchCosign).
func (c Config) OwnCosign() string { return filepath.Join(c.Root, "bin", "cosign") }

// legacyNativeRuntime is the workerd binary and isolate worker directory a native host installed before
// kantel-isolate has (Workerd and IsolateBundle as its config saved them, else their old defaults), or empty when
// it has none.
func (c *Config) legacyNativeRuntime() (workerd, bundle string) {
	workerd, bundle = c.Workerd, c.IsolateBundle
	if workerd == "" {
		workerd = filepath.Join(c.Root, "bin", "workerd")
	}
	if bundle == "" {
		bundle = filepath.Join(c.Root, "isolate")
	}
	if st, err := os.Stat(workerd); err != nil || st.IsDir() {
		return "", ""
	}
	if _, err := os.Stat(filepath.Join(bundle, "config.capnp")); err != nil {
		return "", ""
	}
	return workerd, bundle
}

func (c *Config) autoUpdate() bool { return c.AutoUpdate == nil || *c.AutoUpdate }

func (c *Config) autoUpdateImages() bool { return c.AutoUpdateImages == nil || *c.AutoUpdateImages }

// Save writes the config, readable by root only (it holds the host's credential).
func (c Config) Save(path string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
