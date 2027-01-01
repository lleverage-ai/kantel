package proto

type Hello struct {
	HostID string `json:"hostId"`
	Facts  Facts  `json:"facts"`
	// Sandboxes the host holds, so Kantel can reconcile after a reconnect.
	Sandboxes []SandboxInfo `json:"sandboxes"`
	Capacity  Capacity      `json:"capacity"`
	// Run names this run of kantel-host, with FeatureOperations: what a call asked again says it was first sent to.
	Run string `json:"run,omitempty"`
}

type Welcome struct {
	HostID           string `json:"hostId"`
	HeartbeatSeconds int    `json:"heartbeatSeconds"`
	// PoolID is the pool the host is in, as the control plane has it: the host stamps the templates' root filesystems it
	// makes or fetches with it (ObjectVersionHolding.Pool). Absent from a control plane from before it said, or for a
	// host in no pool yet.
	PoolID string `json:"poolId,omitempty"`
	// DesiredVersion, when set and different from the host's, is the version Kantel wants it on; a host with
	// automatic updates on fetches it from UpdateURL (with {version}, {os} and {arch} filled in).
	DesiredVersion string `json:"desiredVersion,omitempty"`
	UpdateURL      string `json:"updateUrl,omitempty"`
	// Draining hosts take no new sandboxes.
	Draining bool `json:"draining,omitempty"`
	// Images are the host images Kantel wants hosts on: a host with image patching and automatic image updates on
	// fetches them, checks their signature, and starts new sandboxes on them. Running and stopped sandboxes stay on
	// theirs until a sandbox.start with Rebase.
	Images *ImageChannel `json:"images,omitempty"`
	// UsageAcks says Kantel acknowledges usage ticks on this connection (usage.ack, FeatureUsageAcks). The connection's
	// first welcome decides it; a later one doesn't change it.
	UsageAcks bool `json:"usageAcks,omitempty"`
	// SigningAcks says Kantel acknowledges the batches of Git signing decisions it has stored (signing.ack,
	// Event.SigningBatch). The connection's first welcome decides it.
	SigningAcks bool `json:"signingAcks,omitempty"`
	// HoldingsDelta says Kantel carries forward omitted stickyDisks, holdings and fetches from earlier reports on this
	// connection, so heartbeats may leave them out when unchanged. The connection's first welcome decides it.
	HoldingsDelta bool `json:"holdingsDelta,omitempty"`
	// UpstreamFetch says Kantel answers secrets.fetch with an upstream's credentials (FeatureUpstreamFetch), so the host
	// needs none of those an earlier Kantel sent it, and takes them off its disk.
	UpstreamFetch bool `json:"upstreamFetch,omitempty"`
	// GrantKey is the control plane's Ed25519 public key for fetch grants, its 32 raw bytes in base64url: a host serves
	// a peer's fetch only with a grant it signed (DiskLocateResult.Grant). Empty while the control plane has none. It is
	// the first of GrantKeys, for hosts from before rotation.
	GrantKey string `json:"grantKey,omitempty"`
	// GrantKeys are every grant key a host accepts grants from now: the one that signs first, then one a rotation
	// published (signing from its From), then those rotated out, each until its Until. A host serves a grant any of them
	// signed (by the key its kid names) and keeps the list until a welcome brings another. Empty from a control plane
	// from before rotation, which sends GrantKey alone.
	GrantKeys []GrantKey `json:"grantKeys,omitempty"`
	// Mesh is the host's place in its pool's mesh (FeatureMesh), sent only to a host in a pool with sync on. A welcome
	// without it takes the host's mesh device down.
	Mesh *WelcomeMesh `json:"mesh,omitempty"`
}

type Heartbeat struct {
	Capacity Capacity `json:"capacity"`
}

// Facts are what a host is: they change only with its hardware or software.
type Facts struct {
	Version  string `json:"version"`
	Protocol int    `json:"protocol"`
	OS       string `json:"os"`
	Arch     string `json:"arch"`
	Kernel   string `json:"kernel"`
	Hostname string `json:"hostname"`
	CPUs     int    `json:"cpus"`
	// MemoryMiB and DiskGiB are what the host offers sandboxes, not the whole machine.
	MemoryMiB int64 `json:"memoryMiB"`
	DiskGiB   int64 `json:"diskGiB"`
	KVM       bool  `json:"kvm"`
	// Nested says whether sandboxes get /dev/kvm (the host CPU's nested virtualisation is on).
	Nested bool `json:"nested"`
	// Tiers it runs: "microvm", "isolate".
	Tiers []string `json:"tiers"`
	// Sizes it can make, by name.
	Sizes []Size `json:"sizes"`
	// Disk is the disk a custom shape may have, with the microVM tier (FeatureCustomShapes); absent from a host from
	// before it said, which took 1 to 4096 GiB.
	Disk   *DiskLimits       `json:"disk,omitempty"`
	Labels map[string]string `json:"labels,omitempty"`
	// Egress is how sandboxes reach the internet: "open" (NAT), "proxy" (only through the egress proxy) or "none".
	Egress string `json:"egress"`
	// Features are what the host does beyond protocol 1 as first released (FeatureEgressPolicy). The control plane
	// sends a sandbox a policy it must enforce only when its host reports the feature that enforces it.
	Features []string `json:"features,omitempty"`
	// Images is what the host boots new sandboxes on, and its image settings; present with FeatureImagePatching.
	Images *HostImages `json:"images,omitempty"`
	// Firecracker is the version of Firecracker the microVM tier runs (`v1.17.0`), and GuestKernel the guest kernel's
	// (its version and a SHA-256 prefix of the file, `6.1.102+0123456789ab`). A template snapshot restores only onto
	// the same two, so they are part of its cache key. Empty on a host without the microVM tier.
	Firecracker string `json:"firecracker,omitempty"`
	GuestKernel string `json:"guestKernel,omitempty"`
	// Isolate is what the isolate tier's runtime says it can do, as the host last read it from the runtime; absent on
	// a host without the tier, one that hasn't started its runtime yet, or one from before kantel-isolate.
	Isolate *IsolateRuntime `json:"isolate,omitempty"`
	// CPU is the host's CPU as a microVM sees it: a snapshot's memory restores only onto a host whose CPU fingerprint is
	// the same, since Kantel sets no Firecracker CPU template. Absent on a host without the microVM tier, or from before
	// it said.
	CPU *CPUFingerprint `json:"cpu,omitempty"`
	// Runtimes are the microVM runtime fingerprints the host restores snapshots with, one for each host image version
	// it has (one for its image, without versioned images): a snapshot's memory restores only onto a host with its
	// Runtime among them and the same CPU. Absent on a host without the microVM tier, or from before it said.
	Runtimes []HostRuntime `json:"runtimes,omitempty"`
	// Mesh is the host's WireGuard side of its pool's mesh (FeatureMesh): absent from a host without the feature.
	Mesh *MeshFacts `json:"mesh,omitempty"`
	// VMsConfined is whether each VM the host starts has its Firecracker run as a user of its own, seeing only that VM's
	// files (fc.Confiner), or as the host agent's own. Absent on a host that runs no VMs, or from before it said.
	VMsConfined *bool `json:"vmsConfined,omitempty"`
}

// CPUFingerprint is what a CPU is to a guest: its vendor (`AuthenticAMD`), family and model as /proc/cpuinfo has them,
// and FeaturesHash, a hash of the CPUID feature bits KVM offers a guest (`sha256:` and 16 hex digits; on a CPU without
// CPUID, of the kernel's feature flags). Two fingerprints match when all four are equal (Same).
type CPUFingerprint struct {
	Vendor       string `json:"vendor"`
	Family       int    `json:"family"`
	Model        int    `json:"model"`
	FeaturesHash string `json:"featuresHash"`
}

// Same says two CPUs restore each other's snapshots: both known, and every field equal.
func (c *CPUFingerprint) Same(o *CPUFingerprint) bool {
	return c != nil && o != nil && c.FeaturesHash != "" && *c == *o
}

// HostRuntime is the runtime fingerprint (SnapshotInfo.Runtime) of a sandbox booted on one host image: Image is its
// version, `sha256:` and a digest prefix for a host image that isn't versioned, or empty for templates' own root
// filesystems (images/templates), which aren't host images.
type HostRuntime struct {
	Image   string `json:"image"`
	Runtime string `json:"runtime"`
}

// IsolateRuntime is what the isolate tier's runtime (kantel-isolate) says it is in its /healthz: which runtime and
// version, whether its shell has `node` (JavaScript) and `python` (Pyodide), and whether an isolate's memoryMiB is a
// hard limit (its heap, ArrayBuffers and wasm memory together) rather than recorded only.
type IsolateRuntime struct {
	Runtime        string `json:"runtime,omitempty"`
	Version        string `json:"version,omitempty"`
	JavaScript     bool   `json:"javascript"`
	Python         bool   `json:"python"`
	MemoryEnforced bool   `json:"memoryEnforced"`
}

// FeatureImagePatching (experimental): the host keeps its host images by version, follows Welcome.Images, reports
// each sandbox's and snapshot's Base, and restarts a sandbox on its current images when sandbox.start has Rebase.
const FeatureImagePatching = "image-patching"

// HostImages is a host's images: the version new sandboxes start on, and how it takes new ones.
type HostImages struct {
	// Version is the host images version new sandboxes boot on (empty when the images aren't versioned yet).
	Version string `json:"version"`
	// Firecracker is the Firecracker version the host runs, such as v1.17.0.
	Firecracker string `json:"firecracker"`
	// AutoUpdate says the host follows Welcome.Images.
	AutoUpdate bool `json:"autoUpdate"`
	// Signatures is the host's signature policy: "require", "warn" or "off".
	Signatures string `json:"signatures"`
	// State, when host.images is asked about a sandbox, is its state on this host (running, stopped, ...): a gateway
	// whose record of it is `error` learns whether its machine is still running before it restarts it on new images.
	State string `json:"state,omitempty"`
}

// HostImagesParams is host.images's: with SandboxID, the answer's Version is where a rebase of that sandbox lands.
type HostImagesParams struct {
	SandboxID string `json:"sandboxId,omitempty"`
}

// ImageChannel is the host images Kantel wants hosts on.
type ImageChannel struct {
	// Channel names the channel, such as "stable".
	Channel string `json:"channel"`
	// Version is the release, such as host-images-20261103.
	Version string `json:"version"`
	// URL is the release's download base: it holds manifest.json and manifest.json.sigstore.json (a cosign bundle).
	URL string `json:"url"`
}

// UpdateParams is host.update.
type UpdateParams struct {
	Version string `json:"version"`
	URL     string `json:"url"`
	SHA256  string `json:"sha256,omitempty"`
}
