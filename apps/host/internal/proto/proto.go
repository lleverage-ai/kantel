// Package proto is the protocol between kantel-host and Kantel's control plane. The TypeScript side is
// packages/hosts/src/protocol.ts; keep the two in step.
//
// A host registers once (POST /v1/hosts/register with a one-time registration token, kth_…) and gets a host
// credential (khc_…), stored hashed by Kantel. It then keeps one WebSocket open to GET /v1/hosts/connect with
// `Authorization: Bearer khc_…`, dialling out, so a host needs no inbound port.
//
// Text frames are JSON messages (Message). Binary frames carry port streams: 4 bytes of stream ID (big-endian), then
// the payload; an empty payload closes that direction.
package proto

import (
	"encoding/json"
	"time"
)

// ProtocolVersion is bumped on any incompatible change; Kantel refuses a host whose version it doesn't speak.
const ProtocolVersion = 1

// Message is any text frame. Type says which fields are set.
type Message struct {
	Type string `json:"type"`

	// hello (host → Kantel), first frame on every connection.
	Hello *Hello `json:"hello,omitempty"`
	// welcome (Kantel → host), the answer to hello.
	Welcome *Welcome `json:"welcome,omitempty"`
	// heartbeat (host → Kantel) every HeartbeatSeconds.
	Heartbeat *Heartbeat `json:"heartbeat,omitempty"`

	// call and result, matched by ID. Calls go both ways: Kantel's to the host, and the host's to Kantel (such as
	// secrets.fetch), whose IDs start with "h" so they never clash with Kantel's.
	ID     string          `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *Error          `json:"error,omitempty"`
	// OperationID, on a call of Kantel's that changes something (FeatureOperations), names it: the host carries it out
	// once, past the connection it came on, and answers the same ID again with what it did. Run, on one asked again, is
	// the run of the host (Hello.Run) it was first sent to.
	OperationID string `json:"operationId,omitempty"`
	Run         string `json:"run,omitempty"`

	// event (host → Kantel): a sandbox changed state, or a call's progress (Call set).
	Event *Event `json:"event,omitempty"`
	// Call, on an event, is the call it is progress of (a streamed command's output).
	Call string `json:"call,omitempty"`

	// stream.close (either way): a port stream ended; Reason says why.
	Stream uint32 `json:"stream,omitempty"`
	Reason string `json:"reason,omitempty"`
	// stream.ack, on a file stream (FeatureFileStreams) or a port's (FeaturePortAcks): the bytes of it its receiver has
	// taken so far. Host → Kantel on a write or what a port is sent, the sandbox's, sent every FileStreamAckBytes or so
	// and once nothing waits for it; Kantel → host on a read or what a port sends (Acks), its reader's. The sender keeps
	// within FileStreamWindowBytes of it.
	Acked int64 `json:"acked,omitempty"`

	// usage (host → Kantel): one tick of the host's and its sandboxes' readings. Its answer, on a connection whose
	// welcome had UsageAcks, is a usage.ack (Kantel → host) whose Acked is the Seq of the newest tick Kantel has taken,
	// covering every earlier one (FeatureUsageAcks).
	Usage *UsageSample `json:"usage,omitempty"`

	// mesh.peers (Kantel → host, FeatureMesh): the whole list of the host's mesh peers, sent whenever a member of its
	// pool joins, leaves, is revoked or reports new endpoints. The host makes its WireGuard peers match it; an empty
	// list is no peers.
	Peers []MeshPeer `json:"peers,omitempty"`
}

// FileStreamAckBytes is about how often a host sends a stream.ack of what a sandbox has taken.
const FileStreamAckBytes = 512 << 10

// FileStreamWindowBytes is how far a file stream's sender may get ahead of its receiver's stream.ack: a read's host of
// what Kantel's reader has taken, so a slow download holds the host back rather than filling the gateway's memory.
const FileStreamWindowBytes = 4 << 20

// FileStreamFrameMaxBytes is the most of a file a read's host sends in one frame (Kantel's FILE_STREAM_FRAME_MAX_BYTES):
// Kantel ends a read whose host sends a larger frame, or any frame once FileStreamWindowBytes are unacked.
const FileStreamFrameMaxBytes = 1 << 20

// Error codes a call can fail with.
const (
	ErrNotFound    = "not_found"
	ErrInvalid     = "invalid"
	ErrConflict    = "conflict"
	ErrCapacity    = "capacity"
	ErrUnavailable = "unavailable"
	ErrInternal    = "internal"
	ErrUnsupported = "unsupported"
	ErrTimeout     = "timeout"
	// ErrSuspended answers a command with an ID whose call broke as its sandbox was stopped keeping its memory (a
	// pause, or a move to another host that keeps it): the command carries on in that memory, and is followed by its ID
	// (sandbox.exec.get) wherever the sandbox runs next.
	ErrSuspended = "suspended"
	// ErrUnknownOperation answers an operation asked again (Message.OperationID) that this run of the host can't speak
	// for: an earlier run was sent it, or its answer is no longer kept. Whether it was carried out isn't known.
	ErrUnknownOperation = "unknown_operation"
)

type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	// MemoryDropped says a sandbox.start failed after the host had let go of the memory the sandbox was stopped with
	// (FeatureStartMemoryDropped): a rebase clears it before it relinks the root filesystem and boots. Absent, the
	// memory is where it was, and a later resume restores it.
	MemoryDropped bool `json:"memoryDropped,omitempty"`
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// MemoryDroppedError is a failed start's error once the host has let go of the sandbox's memory: sent as an Error with
// MemoryDropped.
type MemoryDroppedError struct{ Err error }

func (e *MemoryDroppedError) Error() string { return e.Err.Error() }

func (e *MemoryDroppedError) Unwrap() error { return e.Err }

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

// FeatureStartMemoryDropped: a sandbox.start that fails after the host let go of the memory the sandbox was stopped
// with (a rebase clears it before it relinks the root filesystem and boots) says so in its error (Error.MemoryDropped),
// so Kantel ends the commands that ran in that memory. One that fails without it kept the memory. A host from before
// says neither: Kantel takes its failed start to have kept it. The microVM tier.
const FeatureStartMemoryDropped = "start-memory-dropped"

// FeatureEgressPolicy: the host enforces egress Grants (methods and paths too), swaps Protected placeholders only
// where they are bound, refuses an egress older than its Revision, and gives a fork the Env its ForkParams name.
const FeatureEgressPolicy = "egress-policy"

// FeatureFileStreams: the host serves sandbox.files.open (FileOpenParams), a file's bytes on a port stream, for the
// sandboxes of a tier that streams files (the microVM tier), and acks a write's bytes as the sandbox takes them
// (stream.ack).
const FeatureFileStreams = "file-streams"

// FeatureFilesExtract: the host serves sandbox.files.extract (FileExtractParams) for the sandboxes of a tier that
// extracts archives (the microVM tier), with its own code: never the sandbox's tar, shell or environment.
const FeatureFilesExtract = "files-extract"

// FeatureFileParts: the host serves sandbox.files.part, sandbox.files.complete and sandbox.files.abort (FilePartParams)
// for the sandboxes of a tier that takes files in parts (the microVM tier): a large file written a part at a time at
// its offsets into a staged file beside it, moved into place only once its size and SHA-256 are checked.
const FeatureFileParts = "file-parts"

// FeatureCustomShapes: sandbox.create takes vcpus, memoryMiB and diskGiB for a microVM shape off the named sizes,
// and memoryMiB for an isolate.
const FeatureCustomShapes = "custom-shapes"

// FeatureUsage: the host sends a "usage" message every tick (UsageSample) without being asked, so the control plane
// needn't run a command in a sandbox to read its usage.
const FeatureUsage = "usage"

// FeatureUsageAcks: each usage tick carries Run and Seq, and on a connection whose welcome has UsageAcks the host keeps
// a tick until a usage.ack covers it, sending again on its next connection what none did, so a tick written into a
// connection that then dies isn't lost. Without UsageAcks (an older control plane) a tick is done with once written.
const FeatureUsageAcks = "usage-acks"

// FeatureExecControl: sandbox.exec takes a CommandID, and with Detached runs the command in the background past any
// call's end (sandbox.exec.get answers it), and sandbox.exec.kill stops a command by its ID, its whole process group.
// Without it a control plane can't stop a host's command, and a detached one runs as a foreground one does. A
// foreground command with a CommandID runs on past its connection to the control plane going too, to its own limit,
// and its result is then kept for sandbox.exec.get (a host from before ended it with the connection).
const FeatureExecControl = "exec-control"

// FeatureExecOutput: sandbox.exec.output reads any part of a command's output as its sandbox keeps it (ExecOutput),
// while it runs and after it ends: a microVM's guest agent keeps each stream of a command with a CommandID on the
// sandbox's disk, past the start of each that ExecResult holds. Without it, a command's output is ExecResult's alone.
const FeatureExecOutput = "exec-output"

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

// ImageChannel is the host images Kantel wants hosts on.
type ImageChannel struct {
	// Channel names the channel, such as "stable".
	Channel string `json:"channel"`
	// Version is the release, such as host-images-20261103.
	Version string `json:"version"`
	// URL is the release's download base: it holds manifest.json and manifest.json.sigstore.json (a cosign bundle).
	URL string `json:"url"`
}

// FeatureProcesses (HOST_FEATURES.processes): the host serves sandbox.processes (ProcessesParams) for the sandboxes of
// a tier that lists its processes (the microVM tier, from its guest agent's GET /processes). A sandbox whose guest
// agent is from before it could, and an isolate, answer ErrUnsupported.
const FeatureProcesses = "processes"

// FeatureSnapshotKeep (HOST_FEATURES.snapshotKeep): the host serves snapshot.keep, which makes a saved snapshot of an
// existing one (an automatic one, which the host prunes and removes with its sandbox) without taking it again, so a
// stopped sandbox's state, or a snapshot from its history, can be saved and outlast both.
const FeatureSnapshotKeep = "snapshot-keep"

// FeatureSnapshotSizes (HOST_FEATURES.snapshotSizes): snapshot.list answers each snapshot as it is on the host's disk
// now, not at the time it was made: SizeBytes all its files take (allocated blocks, no memory still spooled to RAM and
// no bundle images), UniqueBytes what of that no other snapshot shares, and beside the list, shared: the bytes of files
// several snapshots hold, by set of holders. The control plane counts each shared group once, for the holder its own
// records say keeps it, and reads the list now and then to keep its snapshots' sizes up to date. snapshot.keep's answer
// carries its UniqueBytes and Shared alike.
const FeatureSnapshotSizes = "snapshot-sizes"

// FeatureGuestHealth (HOST_FEATURES.guestHealth): the host watches each running microVM's guest agent and reports one
// that stops answering (SandboxInfo.Health, in its events and its hello), and again once it answers; a stop doesn't wait
// on a guest that doesn't answer; a start or resume of a sandbox it has running whose agent doesn't answer, and a
// sandbox.start with Reset (a recovery), reset its VM and boot it cold from its disk; a stop of a sandbox it has
// stopped answers a snapshot of its disk.
const FeatureGuestHealth = "guest-health"

// FeatureExitStamps (HOST_FEATURES.exitStamps): every report of a microVM that ended without Kantel asking (stopped or
// error, with its Error) carries HealthAt, its machine's last health stamp, kept across restarts of the host (a VM a
// restart ended is stamped then); a running sandbox's HealthAt, in a call's answer, is its machine's, so Kantel fences
// an exit to the run whose machine ended. Such exits are sent again once a connection can carry events.
const FeatureExitStamps = "exit-stamps"

// FeatureSandboxEnv (HOST_FEATURES.sandboxEnv): the host takes sandbox.env (EnvParams), a sandbox's whole env replaced
// where the host keeps it (what a later start, resume or fork on it boots with), and a running microVM's env file
// (/etc/kantel/env, which its shells and commands read) rewritten at once. Without it a sandbox gets a new env only
// with its next boot.
const FeatureSandboxEnv = "sandbox-env"

// FeatureIsolateUpgrade (HOST_FEATURES.isolateUpgrade): the host takes sandbox.upgrade (CreateParams, Tier "microvm"):
// it makes a microVM with an isolate's sandbox ID, as sandbox.create would make it, puts the isolate's /workspace files
// in it at UpgradeWorkspace (from its own blob store, never through Kantel) with /workspace a link to them, and lets the
// isolate go only once the microVM runs with them. A failure leaves the isolate as it was. Answered with the microVM's
// SandboxInfo and Moved. Reported by a host that runs both tiers.
const FeatureIsolateUpgrade = "isolate-upgrade"

// FeatureIsolateUpgradeFrom (HOST_FEATURES.isolateUpgradeFrom): sandbox.upgrade also takes From, one of the host's
// microVM snapshots, or Template, and starts the microVM from it as sandbox.create would (a snapshot's memory
// restored), the isolate's files laid over what it has at UpgradeWorkspace, only by a guest agent that reports
// GuestFeatureRealTarget. Reported with FeatureIsolateUpgrade.
const FeatureIsolateUpgradeFrom = "isolate-upgrade-from"

// FeatureGuestFeatures (HOST_FEATURES.guestFeatures): sandbox.create takes CreateParams.GuestFeatures, refusing
// (ErrUnsupported, the sandbox deleted) one whose guest agent doesn't report each before anything is written into it,
// so another host's upgrade can ask of the microVM it makes here what this host's own upgrade asks. Reported by a host
// with the microVM tier.
const FeatureGuestFeatures = "guest-features"

// GuestFeatureRealTarget, in a guest agent's health (guest.Health.Features), says it extracts an archive with
// FileExtractParams.RealTarget into a real directory only, refusing a link at the target or above it. An agent from
// before it reports no features, and ignores RealTarget.
const GuestFeatureRealTarget = "extract-real-target"

// GuestFeatureFileParts, in a guest agent's health, says it takes files in parts (PUT /files/part, POST
// /files/complete, DELETE /files/part). One from before it answers those 404 or 405.
const GuestFeatureFileParts = "file-parts"

// FeatureIsolateFreeze (HOST_FEATURES.isolateFreeze): the host takes sandbox.upgrade.freeze and sandbox.upgrade.thaw
// (UpgradeRef) for its isolates, so Kantel can copy one version of an isolate's files to a microVM on another host
// while nothing writes to them. Reported by a host with the isolate tier.
const FeatureIsolateFreeze = "isolate-freeze"

// FeatureOperations (HOST_FEATURES.operations): the host carries out a call with an OperationID once, past the
// connection it came on, and answers the same ID asked again with what it did, on any later connection of the same run
// (Hello.Run). A control plane asks again only a host that reports it.
const FeatureOperations = "operations"

// FeaturePortAcks (HOST_FEATURES.portAcks): the host acks what a port's sandbox has taken of what Kantel sends it
// (stream.ack), as it does a file write's, so Kantel keeps within a window of it and a slow port holds up no call. The
// acks need no asking: a Kantel from before them ignores them.
const FeaturePortAcks = "port-acks"

// FeatureGitSigning (HOST_FEATURES.gitSigning): the host signs a microVM's Git commits and annotated tags with the
// sandbox's signing key, which it fetches from Kantel (signing.fetch) and holds in memory only. It takes
// sandbox.signing (SigningParams) and CreateParams', ResumeParams' and ForkParams' GitSigning, and reports its
// decisions in "signing" events. Reported by a host with the microVM tier.
const FeatureGitSigning = "git-signing"

// GitSigning is the public metadata of a sandbox's host-side Git signing key.
// Never holds private key material or passphrases.
type GitSigning struct {
	Format      string `json:"format"`
	KeyID       string `json:"keyId"`
	Fingerprint string `json:"fingerprint"`
	PublicKey   string `json:"publicKey"`
	Version     int64  `json:"version"`
}

// SigningParams is sandbox.signing (Kantel -> host, FeatureGitSigning): updates or clears a sandbox's Git signing config.
type SigningParams struct {
	SandboxID string      `json:"sandboxId"`
	Signing   *GitSigning `json:"signing"`
	Version   int64       `json:"version"`
}

// SigningKey is signing.fetch's answer (host -> Kantel, params SandboxRef): held in host memory only.
type SigningKey struct {
	Version       int64    `json:"version"`
	Enabled       bool     `json:"enabled"`
	Format        string   `json:"format,omitempty"`
	KeyID         string   `json:"keyId,omitempty"`
	Fingerprint   string   `json:"fingerprint,omitempty"`
	AllowedEmails []string `json:"allowedEmails,omitempty"`
	PrivateKey    string   `json:"privateKey,omitempty"`
	Passphrase    string   `json:"passphrase,omitempty"`
}

// SigningRecord is one host-side Git signing decision, in a "signing" event. Never holds key material or commit bodies.
type SigningRecord struct {
	At          int64  `json:"at"`
	SandboxID   string `json:"sandboxId"`
	Allowed     bool   `json:"allowed"`
	Format      string `json:"format,omitempty"`
	KeyID       string `json:"keyId,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
	ObjectType  string `json:"objectType,omitempty"`
	Committer   string `json:"committer,omitempty"`
	Object      string `json:"object,omitempty"`
	Reason      string `json:"reason,omitempty"`
}

// UpgradeParams is sandbox.upgrade's: the microVM's create params (Tier "microvm"), and Kantel's ID for the upgrade.
// The host does one upgrade per OperationID: sent again (an answer lost), it answers the first's outcome.
type UpgradeParams struct {
	CreateParams
	OperationID string `json:"operationId"`
}

// UpgradeRef is sandbox.upgrade.freeze's, .thaw's and .settle's params: an upgrade of a sandbox by its operation ID.
// WaitMs, for a freeze, is how long it waits for a command or write under way to end (default 2 minutes).
type UpgradeRef struct {
	SandboxID   string `json:"sandboxId"`
	OperationID string `json:"operationId"`
	WaitMs      int64  `json:"waitMs,omitempty"`
}

// UpgradeOutcome is sandbox.upgrade.settle's answer: "done" with the microVM, or "failed" (rolled back: the isolate
// as it was, any microVM made for it deleted), with why. Settling waits for the upgrade if it is under way, and an
// upgrade the host never saw is settled failed, so it can't start after.
type UpgradeOutcome struct {
	State   string       `json:"state"`
	Sandbox *SandboxInfo `json:"sandbox,omitempty"`
	Error   string       `json:"error,omitempty"`
}

// UpgradeWorkspace is where an upgraded isolate's /workspace files are in its microVM.
const UpgradeWorkspace = "/home/user/workspace"

// DiskLimits are the disk a host gives a microVM off its named sizes (a custom shape): at least MinGiB, at most
// MaxGiB, whatever its vCPUs and memory. Whether it has that much free now is admission's to say.
type DiskLimits struct {
	MinGiB int `json:"minGiB"`
	MaxGiB int `json:"maxGiB"`
}

// Size is a sandbox shape.
type Size struct {
	Name      string `json:"name"`
	VCPUs     int    `json:"vcpus"`
	MemoryMiB int    `json:"memoryMiB"`
	DiskGiB   int    `json:"diskGiB"`
}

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
	// HoldingsDelta says Kantel carries forward omitted stickyDisks, holdings and fetches from earlier reports on this
	// connection, so heartbeats may leave them out when unchanged. The connection's first welcome decides it.
	HoldingsDelta bool `json:"holdingsDelta,omitempty"`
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

// Sandbox states.
const (
	StateStarting = "starting"
	StateRunning  = "running"
	StateStopping = "stopping"
	StateStopped  = "stopped"
	StateError    = "error"
	StateDeleted  = "deleted"
)

// SandboxInfo is a sandbox as its host sees it.
type SandboxInfo struct {
	ID    string `json:"id"`
	Tier  string `json:"tier"`
	Size  string `json:"size"`
	State string `json:"state"`
	// Address is the sandbox's private address on the host (for diagnostics; nothing outside the host reaches it).
	Address string `json:"address,omitempty"`
	// Memory says a stopped sandbox kept its memory, so a resume continues its processes.
	Memory    bool   `json:"memory,omitempty"`
	Error     string `json:"error,omitempty"`
	CreatedAt int64  `json:"createdAt"`
	// Timings of the operation that answered with this, in milliseconds, by step.
	Timings map[string]float64 `json:"timings,omitempty"`
	// Phases is how the machine of the create, fork or resume that answered with this started, phase by phase
	// (microVMs only): what Timings says under names that differ by path, in a shape the control plane keeps.
	Phases *StartPhases `json:"phases,omitempty"`
	// Source says how a create was served: "snapshot" (restored from a snapshot), "boot" (a cold boot), or for an
	// isolate "pool" (an isolate its account's VM had pre-loaded) or "account" (its account's VM already ran).
	Source string `json:"source,omitempty"`
	// Owner is the account the sandbox belongs to (its create's Owner).
	Owner string `json:"owner,omitempty"`
	// Moved, in sandbox.upgrade's answer: what of the isolate went into the microVM.
	Moved *Moved `json:"moved,omitempty"`
	// Base is the host images version the sandbox's root filesystem is (empty when unknown: images not versioned).
	// One older than the host's HostImages.Version is outdated until restarted with Rebase.
	Base string `json:"base,omitempty"`
	// BaseAt is when the sandbox was put on Base (unix milliseconds: its root filesystem link's time, set by a create,
	// a rebase or the first pinning); with Base only. Reports of one sandbox's base are ordered by it, so one read
	// before a rebase never replaces what the rebase reported.
	BaseAt int64 `json:"baseAt,omitempty"`
	// Guest is what the microVM's image has, as its guest agent found it (absent from an agent too old to say).
	Guest *GuestCapabilities `json:"guest,omitempty"`
	// Isolate is, for an isolate, what its runtime can do (Facts.Isolate, from the runtime that runs it): absent from a
	// host from before kantel-isolate, or before it has read its runtime.
	Isolate *IsolateRuntime `json:"isolate,omitempty"`
	// Mounts are the sandbox's read-only mounts and how each is doing (FeatureBucketMounts, FeatureBundleMounts).
	Mounts []MountStatus `json:"mounts,omitempty"`
	// MountsAt, with Mounts, is when the host last set them (unix milliseconds, the host's clock, and always later
	// than the sandbox's last MountsAt): reports of a sandbox's mounts, from a call's answer, an EventMounts or the
	// replay after a reconnect, are ordered by it, so one read earlier never replaces a later one.
	MountsAt int64 `json:"mountsAt,omitempty"`
	// Health, from a host with FeatureGuestHealth, is HealthUnresponsive while a running microVM's guest agent doesn't
	// answer, with HealthReason saying why in words (how long, and whether it is out of memory); empty while it does.
	// The host sends the sandbox's info as an event each time it changes, and once more for each running sandbox once a
	// connection can carry events. HealthAt (Unix ms) is when it was last set (from its machine's start on): reports of
	// it are ordered by it, so one sent earlier never replaces a later one. A stopped sandbox keeps its last machine's
	// HealthAt (none after the host restarts), so the report of an exit names the machine that ended.
	Health       string `json:"health,omitempty"`
	HealthReason string `json:"healthReason,omitempty"`
	HealthAt     int64  `json:"healthAt,omitempty"`
	// StickyDisks are the sandbox's sticky disks and how each is doing (FeatureStickyDisks).
	StickyDisks []StickyDiskStatus `json:"stickyDisks,omitempty"`
}

// StartPhases is how long a microVM's start took on its host, in milliseconds, by phase: its disk made, its machine
// booted or its snapshot loaded, and its guest agent answering. A slow phase says what was slow (a full disk copy, a
// busy CPU), where the total alone doesn't.
type StartPhases struct {
	// Disk is how its disk was made: DiskReflink, DiskCopy, DiskMove or DiskNew; empty when it kept its own (a resume).
	Disk   string  `json:"disk,omitempty"`
	DiskMs float64 `json:"diskMs"`
	// SnapshotMs, for a live fork, is the snapshot of its running source it was made from.
	SnapshotMs float64 `json:"snapshotMs,omitempty"`
	// BootMs is its Firecracker process started and the machine booted (a cold boot) or its snapshot loaded (a restore).
	BootMs float64 `json:"bootMs"`
	// AgentMs is from then until its guest agent answered: on a cold boot, the guest's kernel and init too.
	AgentMs float64 `json:"agentMs"`
	// TotalMs is the whole operation on the host: these, and the rest (its network, identity and mounts).
	TotalMs float64 `json:"totalMs"`
}

// How a sandbox's disk was made (StartPhases.Disk).
const (
	// DiskReflink is a clone of the source's disk that shares its blocks until either is written (XFS, btrfs): at once.
	DiskReflink = "reflink"
	// DiskCopy is a copy of the source's data, its holes kept: the host's file system has no reflinks (ext4).
	DiskCopy = "copy"
	// DiskMove is a live fork's own snapshot's disk, moved into the fork.
	DiskMove = "move"
	// DiskNew is a new empty disk.
	DiskNew = "new"
)

// HealthUnresponsive is SandboxInfo.Health for a running sandbox whose guest agent doesn't answer.
const HealthUnresponsive = "unresponsive"

// GuestCapabilities is a guest agent's report on its image: what it is, and whether it has a desktop, a browser and
// Docker that Kantel can open. The compute API passes it on as a sandbox's capabilities.guest.
type GuestCapabilities struct {
	ReportedAt int64 `json:"reportedAt"`
	Agent      struct {
		Version string `json:"version"`
		// Injected: Kantel put the agent in at boot (any Linux image), rather than the image shipping it.
		Injected bool `json:"injected"`
	} `json:"agent"`
	OS struct {
		ID      string `json:"id"`
		Name    string `json:"name"`
		Version string `json:"version,omitempty"`
	} `json:"os"`
	// Arch is uname -m's: x86_64 or aarch64.
	Arch string `json:"arch"`
	// Libc is "glibc", "musl" or "none".
	Libc string `json:"libc"`
	// Shell runs a command's string; empty: argv only.
	Shell string `json:"shell,omitempty"`
	// Init is PID 1: "systemd" (the image's) or "kantel" (the agent's own, for an image without systemd).
	Init    string       `json:"init"`
	Desktop GuestFeature `json:"desktop"`
	Browser GuestFeature `json:"browser"`
	// BrowserSurface: the browser alone, on a display of its own with a stream of just that display, apart from the
	// desktop (absent from an agent too old to say: no such surface).
	BrowserSurface GuestFeature `json:"browserSurface"`
	Docker         GuestDocker  `json:"docker"`
}

// GuestFeature is one thing an image has or lacks: what was found, or why it isn't there.
type GuestFeature struct {
	Available bool   `json:"available"`
	Detail    string `json:"detail,omitempty"`
	Reason    string `json:"reason,omitempty"`
}

// GuestDocker is Docker's GuestFeature, with whether /dev/kvm opens inside (nested virtualisation for containers).
type GuestDocker struct {
	GuestFeature
	KVM bool `json:"kvm"`
}

// SnapshotInfo is one snapshot of a sandbox's disk (and, for a stop that kept it, its memory).
type SnapshotInfo struct {
	ID        string `json:"id"`
	SandboxID string `json:"sandboxId"`
	// Kind is "auto" (taken at a stop; the newest few are kept) or "saved" (kept until deleted).
	Kind      string `json:"kind"`
	Name      string `json:"name,omitempty"`
	CreatedAt int64  `json:"createdAt"`
	SizeBytes int64  `json:"sizeBytes"`
	Memory    bool   `json:"memory"`
	Tier      string `json:"tier"`
	// Base is the host images version the snapshot's root filesystem is (empty when unknown: images not versioned).
	Base string `json:"base,omitempty"`
	// TakenAt is when the state it holds was taken, where that is before CreatedAt: a kept snapshot's (snapshot.keep)
	// is its source's. 0: CreatedAt.
	TakenAt int64 `json:"takenAt,omitempty"`
	// UniqueBytes, from a host with FeatureSnapshotSizes: what of SizeBytes is in files no other snapshot has. The rest
	// is in SharedBytes groups (snapshot.list's shared, or Shared on a keep's answer).
	UniqueBytes int64 `json:"uniqueBytes,omitempty"`
	// Shared, on snapshot.keep's answer only: the groups of files the new snapshot shares with others.
	Shared []SharedBytes `json:"shared,omitempty"`
	// CPU and Runtime are what a microVM snapshot was made on: its host's CPU (Facts.CPU) and the runtime fingerprint
	// of the machine it was taken of, as that booted or was restored (HostRuntime.Runtime; empty when it can't be told,
	// such as a machine started before it was kept, which matches nothing). Its memory restores only onto a host with
	// both. Absent from an isolate's, and from a host from before they were kept.
	CPU     *CPUFingerprint `json:"cpu,omitempty"`
	Runtime string          `json:"runtime,omitempty"`
}

// TakenAtOrCreated is when the state a snapshot holds was taken: TakenAt, or CreatedAt where it has none.
func (s SnapshotInfo) TakenAtOrCreated() int64 {
	if s.TakenAt != 0 {
		return s.TakenAt
	}
	return s.CreatedAt
}

// SharedBytes is the bytes of the files a set of snapshots (Snapshots, their IDs, sorted) all hold and no other does:
// files linked into several snapshots, such as a kept copy and its source. The control plane counts them once.
type SharedBytes struct {
	Snapshots []string `json:"snapshots"`
	Bytes     int64    `json:"bytes"`
}

// Egress is a sandbox's way out, sent with create, resume and fork.
type Egress struct {
	// Mode: "open", "proxy" or "none". Empty is the host's default.
	Mode string `json:"mode,omitempty"`
	// Upstream is the proxy the host's egress proxy chains to (Kantel's vault proxy, or another such as Mehen),
	// such as http://vault-proxy:3128. Empty: the host's proxy goes direct.
	Upstream string `json:"upstream,omitempty"`
	// Token is this sandbox's credential at the upstream, sent as Proxy-Authorization (Basic, user "sbx"). The host
	// holds it; the sandbox never sees it.
	Token string `json:"token,omitempty"`
	// CACert is the upstream's CA when it terminates TLS, installed in the sandbox.
	CACert string `json:"caCert,omitempty"`
	// AttributionKey signs the Kantel-Sandbox and Kantel-Account headers the host adds (Kantel-Signature); empty
	// sends them unsigned.
	AttributionKey string `json:"attributionKey,omitempty"`
	// Headers go on every request the host passes to the upstream (an account's upstream settings, such as a
	// Mehen's key). The host holds them; the sandbox never sees them. Kantel-* names are the host's own and ignored.
	Headers map[string]string `json:"headers,omitempty"`
	// Protected is present when the sandbox has protected variables: the host mints a CA for the sandbox and
	// intercepts these hosts to swap placeholders for values. It holds no value.
	Protected *Protected `json:"protected,omitempty"`
	// Grants are the environment's then the sandbox's grants, applied on top of Allow and Deny (deny wins). A grant
	// with methods or paths makes its host intercepted too.
	Grants []Grant `json:"grants,omitempty"`
	// Revision orders the control plane's egress updates for a sandbox: one older than the egress the host holds is
	// stale (it was read before a later change) and is ignored. 0 is unordered and always taken.
	Revision int64 `json:"revision,omitempty"`
	// Allow and Deny are host patterns (`example.com`, `*.example.com`); deny wins. DefaultDeny refuses a host no
	// rule names. They apply on the host's proxy, so to "proxy" sandboxes (an "open" one has its own way out).
	Allow       []string `json:"allow,omitempty"`
	Deny        []string `json:"deny,omitempty"`
	DefaultDeny bool     `json:"defaultDeny,omitempty"`
	// PublicOnly is the host's own, never sent or kept (a template's build microVM): its proxy connections reach
	// public addresses only, whatever private ranges egressAllowCIDRs opens to ordinary sandboxes.
	PublicOnly bool `json:"-"`
}

// Protected is a sandbox's protected variables as the host's proxy needs to know them up front: no values.
type Protected struct {
	// Version is the control plane's version of the sandbox's table.
	Version int64 `json:"version"`
	// Intercept are the host patterns the variables are bound to (`api.github.com`, `*.example.com`).
	Intercept []string `json:"intercept"`
}

// Grant is one allow or deny rule. Paths are globs: `*` is one segment, `**` the rest.
type Grant struct {
	Action  string   `json:"action"`
	Host    string   `json:"host"`
	Methods []string `json:"methods,omitempty"`
	Paths   []string `json:"paths,omitempty"`
	// Rule is the grant as text, for the log and refusals: `deny DELETE api.github.com /repos/*`.
	Rule string `json:"rule"`
}

// DestinationBinding is one destination a protected variable may be sent to (always port 443).
type DestinationBinding struct {
	Host         string   `json:"host"`
	PathPrefixes []string `json:"pathPrefixes,omitempty"`
	Methods      []string `json:"methods,omitempty"`
}

// SecretEntry is one protected variable in a secrets.fetch answer. Value is the real value: it lives only in the
// host's memory, and never goes into a log, an error, meta.json or anything the sandbox is sent.
type SecretEntry struct {
	Placeholder string               `json:"placeholder"`
	Name        string               `json:"name"`
	Value       string               `json:"value"`
	Bindings    []DestinationBinding `json:"bindings"`
}

// SecretsTable is secrets.fetch's result (host → Kantel call, params SandboxRef).
type SecretsTable struct {
	Version int64         `json:"version"`
	Entries []SecretEntry `json:"entries"`
}

// EnvParams is sandbox.env (Kantel → host, FeatureSandboxEnv): Env is the sandbox's whole environment from now, as an
// identity's Env is (an empty one is none). The result is {"ok": true}.
type EnvParams struct {
	SandboxID string            `json:"sandboxId"`
	Env       map[string]string `json:"env"`
}

// EnvAnswer is env.fetch's answer: a sandbox's whole env.
type EnvAnswer struct {
	Env map[string]string `json:"env"`
}

// SecretsParams is sandbox.secrets (Kantel → host): the sandbox's table changed, so the host drops its copy.
type SecretsParams struct {
	SandboxID string `json:"sandboxId"`
	Version   int64  `json:"version"`
}

// EgressRecord is one decision of the host's egress proxy, in an "egress" event. It never holds a value or a query
// string.
type EgressRecord struct {
	// At is in milliseconds.
	At        int64  `json:"at"`
	SandboxID string `json:"sandboxId"`
	// Method is "CONNECT" for a tunnel.
	Method  string `json:"method"`
	Host    string `json:"host"`
	Port    int    `json:"port"`
	Path    string `json:"path,omitempty"`
	Allowed bool   `json:"allowed"`
	Reason  string `json:"reason,omitempty"`
	Rule    string `json:"rule,omitempty"`
	// Code is the X-Kantel-Proxy-Error code of a refusal.
	Code string `json:"code,omitempty"`
	// Swapped are the names of the variables swapped in.
	Swapped []string `json:"swapped"`
	// Inspected says the proxy read the request (plain HTTP, proxy-form https or an intercepted host).
	Inspected bool  `json:"inspected"`
	Status    int   `json:"status,omitempty"`
	BytesUp   int64 `json:"bytesUp"`
	BytesDown int64 `json:"bytesDown"`
}

// CreateParams is sandbox.create.
type CreateParams struct {
	SandboxID string `json:"sandboxId"`
	Tier      string `json:"tier"`
	Size      string `json:"size"`
	// From is a snapshot (of any sandbox on this host) to start from; empty is the tier's base image.
	From              string            `json:"from,omitempty"`
	Env               map[string]string `json:"env,omitempty"`
	SSHAuthorizedKeys []string          `json:"sshAuthorizedKeys,omitempty"`
	Egress            *Egress           `json:"egress,omitempty"`
	// Owner is the organisation or account the sandbox belongs to; the isolate tier keeps each owner's sandboxes in
	// their own VM.
	Owner string `json:"owner,omitempty"`
	// VCPUs, MemoryMiB and DiskGiB are, for a microVM, a shape off the host's named sizes (all three set, Size
	// empty), which cold-boots: no size template is kept for it (one made from a Template restores that template's
	// snapshot when it was built as this shape). For an isolate, MemoryMiB is the memory asked
	// for, passed to the runtime, which enforces it per isolate where its IsolateRuntime says MemoryEnforced (the
	// account VM's memory, shared by its isolates, is the bound besides).
	VCPUs     int `json:"vcpus,omitempty"`
	MemoryMiB int `json:"memoryMiB,omitempty"`
	DiskGiB   int `json:"diskGiB,omitempty"`
	// Template makes the sandbox from a template (microVMs only): from its template snapshot, or by booting its image
	// fresh and running its setup in the new sandbox.
	Template *TemplateBoot `json:"template,omitempty"`
	// Mounts are read-only mounts (FeatureBucketMounts, FeatureBundleMounts), kept for as long as the sandbox exists:
	// its starts, resumes and forks mount them again. A tier that has none refuses them as unsupported.
	Mounts []Mount `json:"mounts,omitempty"`
	// StickyDisks are the sticky disks attached to the sandbox (FeatureStickyDisks, microVMs only), at most
	// StickyDisksMax. The sandbox keeps them for its life: its stops, starts, resumes and recoveries keep them, a fork
	// gets clones of them, and its delete removes them.
	StickyDisks []StickyDisk `json:"stickyDisks,omitempty"`
	// GuestFeatures are what the new microVM's guest agent must report it can do (guest.Health.Features), asked once it
	// runs and before anything is written into it: one that doesn't report each, as an agent too old to say any, has the
	// create undone and refused as unsupported. An upgrade into a snapshot asks GuestFeatureRealTarget.
	GuestFeatures []string `json:"guestFeatures,omitempty"`
	// GitSigning is the public half of the sandbox's Git signing key (FeatureGitSigning, microVMs only): the guest is
	// set up to sign with it through the host, which fetches the private key itself (signing.fetch). SigningVersion
	// records the initial signing revision even when GitSigning is nil (such as a fork whose key was cleared).
	GitSigning     *GitSigning `json:"gitSigning,omitempty"`
	SigningVersion int64       `json:"signingVersion,omitempty"`
}

type SandboxRef struct {
	SandboxID string `json:"sandboxId"`
}

// DeleteParams is sandbox.delete. KeepSnapshots is for the isolate an upgrade left once its microVM runs on another
// host: it goes as on the upgrade's own host (isolate.Manager.Dispose), its automatic snapshots kept, since the sandbox
// lives on and Kantel keeps them as its. A host from before it deletes them as a delete does. It is also for a
// microVM moved to another host (FeatureSandboxMove): its automatic snapshots stay here, as its history.
type DeleteParams struct {
	SandboxID     string `json:"sandboxId"`
	KeepSnapshots bool   `json:"keepSnapshots,omitempty"`
	// Exported, a move's operation ID (FeatureSandboxMove), deletes the sandbox only while it is the copy that move
	// exported (ErrNotFound otherwise): a late delete of a moved sandbox's source never removes a later move's copy of it
	// back on this host.
	Exported string `json:"exported,omitempty"`
	// Tier, when set, deletes the sandbox only while it is of that tier (ErrNotFound otherwise): an upgrade's late cleanup
	// of its isolate never removes a microVM of the same ID moved back to this host since.
	Tier string `json:"tier,omitempty"`
}

// StopParams is sandbox.stop.
type StopParams struct {
	SandboxID string `json:"sandboxId"`
	// SnapshotID names the automatic snapshot the stop takes.
	SnapshotID string `json:"snapshotId"`
	// Memory keeps the memory too, so a resume continues running processes (default true).
	Memory *bool `json:"memory,omitempty"`
	// Export (FeatureSandboxMoveRunning) is a running sandbox's move's first copy here (SandboxExportParams.Live): the
	// stop is that move's, done only while the export is whole (ErrConflict once its rollback has deleted it, so a late
	// stop never stops the sandbox it started again), and done already when the sandbox is stopped.
	Export string `json:"export,omitempty"`
}

// HostImagesParams is host.images's: with SandboxID, the answer's Version is where a rebase of that sandbox lands.
type HostImagesParams struct {
	SandboxID string `json:"sandboxId,omitempty"`
}

// ResumeParams is sandbox.resume and sandbox.start.
type ResumeParams struct {
	SandboxID string  `json:"sandboxId"`
	Egress    *Egress `json:"egress,omitempty"`
	// Revision orders the call's egress, as Egress.Revision does, null egress too: one older than the sandbox's is
	// ignored. A call with a Revision states the sandbox's egress: on sandbox.start and sandbox.resume, no Egress
	// with a Revision is the host's default (a clear), while no Egress without one keeps the egress it has.
	Revision int64 `json:"revision,omitempty"`
	// Rebase, on sandbox.start (a cold boot), first moves the sandbox onto the host's current images: its own disk
	// stays, its memory snapshot is dropped. sandbox.resume ignores it.
	Rebase bool `json:"rebase,omitempty"`
	// RebaseTo, with Rebase, is the host images version (HostImages.Version) the gateway expects the rebase to land on:
	// a host whose current images are another refuses the start before it changes anything, as it hasn't taken that
	// update. Empty: whatever is current.
	RebaseTo string `json:"rebaseTo,omitempty"`
	// Reset, on sandbox.start, is a recovery: a sandbox the host has running is reset (its VM ended as a power cut
	// would, its disk kept, its memory lost) and booted cold from its disk, rather than answered as running. Without it,
	// a host with FeatureGuestHealth does the same for a running sandbox whose guest agent doesn't answer.
	Reset bool `json:"reset,omitempty"`
	// GitSigning replaces the sandbox's Git signing key (FeatureGitSigning); ClearGitSigning removes it. Neither keeps
	// the one it has. SigningVersion orders the change against concurrent sandbox.signing notifications.
	GitSigning      *GitSigning `json:"gitSigning,omitempty"`
	ClearGitSigning bool        `json:"clearGitSigning,omitempty"`
	SigningVersion  int64       `json:"signingVersion,omitempty"`
}

// ForkParams is sandbox.fork: a new sandbox from the source's current state (running: a live snapshot; stopped: its
// newest snapshot).
type ForkParams struct {
	SandboxID string  `json:"sandboxId"`
	NewID     string  `json:"newId"`
	Egress    *Egress `json:"egress,omitempty"`
	// SnapshotID names the snapshot a running source's fork takes (kept as an automatic snapshot of the source).
	SnapshotID string `json:"snapshotId,omitempty"`
	// Env is the fork's own environment (its own protected placeholders); absent, it has its source's.
	Env map[string]string `json:"env,omitempty"`
	// GitSigning is the fork's own Git signing key (FeatureGitSigning); ClearGitSigning gives it none. Neither, it has
	// its source's. SigningVersion orders the fork's initial signing state against concurrent updates.
	GitSigning      *GitSigning `json:"gitSigning,omitempty"`
	ClearGitSigning bool        `json:"clearGitSigning,omitempty"`
	SigningVersion  int64       `json:"signingVersion,omitempty"`
}

// ExecParams is sandbox.exec. With Stream, output comes as events on the call before its result.
type ExecParams struct {
	SandboxID string            `json:"sandboxId"`
	Command   string            `json:"command,omitempty"`
	Argv      []string          `json:"argv,omitempty"`
	Cwd       string            `json:"cwd,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	User      string            `json:"user,omitempty"`
	TimeoutMs int64             `json:"timeoutMs,omitempty"`
	Stdin     string            `json:"stdin,omitempty"`
	Stream    bool              `json:"stream,omitempty"`
	// Detached, without a CommandID, starts the command in the background and answers its pid and the log its output
	// goes to. With a CommandID (FeatureExecControl), see CommandID.
	Detached bool `json:"detached,omitempty"`
	// Attribution names the command at the egress proxy (such as an agent's tool call ID).
	Attribution string `json:"attribution,omitempty"`
	// CommandID is Kantel's ID for the command (FeatureExecControl): while it runs, sandbox.exec.kill stops it. With
	// Detached the call is answered at once (ExecStatus, running), the command runs with no limit but its TimeoutMs (an
	// isolate's has its default), and its exit code and output, bounded as a foreground answer's, are
	// sandbox.exec.get's once it ends, for as long as the host keeps them (the newest few dozen of a sandbox's).
	CommandID string `json:"commandId,omitempty"`
}

// ExecRef is sandbox.exec.get's and sandbox.exec.kill's params: a command by its CommandID. WaitMs, for a get, holds
// the answer up to that long (at most ExecMaxWaitMs) for a running command to end.
type ExecRef struct {
	SandboxID string `json:"sandboxId"`
	CommandID string `json:"commandId"`
	WaitMs    int64  `json:"waitMs,omitempty"`
	// Tell, on a get that waits, has the call told how much output there is (EventExecMore): at once, and then as more
	// comes, no more often than each ExecMoreEvery. A sandbox that can't say (an isolate, a guest agent from before) has
	// it told nothing, which is how Kantel knows.
	Tell bool `json:"tell,omitempty"`
}

// EventExecMore is the event of a sandbox.exec.get's call (ExecRef.Tell): StdoutBytes and StderrBytes, never the output.
const EventExecMore = "exec.more"

// ExecMoreEvery is how often at most a waiting call is told there is more output: the first at once, and a command that
// writes all the time no more often than Kantel looked at it before it was told.
const ExecMoreEvery = time.Second

// ExecOutputParams is sandbox.exec.output's (FeatureExecOutput): at most Length bytes (at most ExecOutputMaxRead) of a
// command's Stream (ExecStdout or ExecStderr) from Offset, as its sandbox keeps it.
type ExecOutputParams struct {
	SandboxID string `json:"sandboxId"`
	CommandID string `json:"commandId"`
	Stream    string `json:"stream"`
	Offset    int64  `json:"offset,omitempty"`
	Length    int64  `json:"length,omitempty"`
}

// ExecOutputParams.Stream's values.
const (
	ExecStdout = "stdout"
	ExecStderr = "stderr"
)

// ExecOutputMaxRead is the most of a stream one sandbox.exec.output answers.
const ExecOutputMaxRead = 1 << 20

// ExecOutput is sandbox.exec.output's answer: a part of one of a command's streams, as its sandbox keeps it (a
// microVM's guest agent keeps each stream of a command run with an ID on the sandbox's disk, up to Limit bytes). Data
// is base64, from Offset (the offset asked for, or Size when that is past it). Size is how much of the stream is kept
// now, which only grows while the command runs; Ended says it has ended, so Size is the whole of it; Truncated says
// the rest may be missing: the stream went past Limit, or past what the sandbox keeps in all, its disk refused it, or
// the command ended with its machine before its end was recorded. A command whose output the sandbox doesn't keep is not_found;
// a sandbox that keeps none (an isolate, a guest agent from before) is unsupported.
type ExecOutput struct {
	Data      string `json:"data"`
	Offset    int64  `json:"offset"`
	Size      int64  `json:"size"`
	Ended     bool   `json:"ended,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
	Limit     int64  `json:"limit"`
}

// ExecMaxWaitMs is the longest a sandbox.exec.get waits for a command to end.
const ExecMaxWaitMs = 60_000

// ExecStatus is a command by its CommandID: a detached sandbox.exec's answer, and sandbox.exec.get's. State is
// ExecRunning or ExecEnded; an ended command has its Result.
type ExecStatus struct {
	CommandID string      `json:"commandId"`
	State     string      `json:"state"`
	Pid       int         `json:"pid,omitempty"`
	Result    *ExecResult `json:"result,omitempty"`
	// Stdout, Stderr and Truncated, while it runs in a sandbox that keeps it (the guest's commands with an ID, detached
	// or foreground): its output so far, the start of each stream to its cap, only ever more of the same. Left out where
	// the host has none.
	Stdout    string `json:"stdout,omitempty"`
	Stderr    string `json:"stderr,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
	// Unconfirmed, on a detached start: the sandbox didn't answer it, so whether the command started is unknown.
	// Kantel follows it by its ID as any; sandbox.exec.get's not_found then means it never started.
	Unconfirmed bool `json:"unconfirmed,omitempty"`
}

// ExecStatus's states.
const (
	ExecRunning = "running"
	ExecEnded   = "exited"
)

// ExecKilled is sandbox.exec.kill's answer: whether the command was running (it has been killed, with its process
// group). A command that ended, or that the host never ran, is not killed.
type ExecKilled struct {
	Killed bool `json:"killed"`
}

type ExecResult struct {
	ExitCode   int    `json:"exitCode"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	Truncated  bool   `json:"truncated,omitempty"`
	TimedOut   bool   `json:"timedOut,omitempty"`
	DurationMs int64  `json:"durationMs"`
	Pid        int    `json:"pid,omitempty"`
	// NeedsMicrovm, from an isolate: the command failed because it ran something an isolate doesn't have (its runtime's
	// say, or the host's reading of the shell's answer for a runtime that doesn't say).
	NeedsMicrovm *NeedsMicrovm `json:"needsMicrovm,omitempty"`
	// Terminated, from an isolate: its runtime stopped the command, for "cpu", "memory" or "wall" time.
	Terminated string `json:"terminated,omitempty"`
}

// NeedsMicrovm is what an isolate's command needed a microVM for: the program, and why in one sentence.
type NeedsMicrovm struct {
	Command string `json:"command"`
	Reason  string `json:"reason"`
	// Inferred: the host read it from the shell's answer (exit 127 and its message), the runtime didn't say it. A hint
	// only: Kantel's autoUpgrade acts on what a runtime says, never on text a command could print.
	Inferred bool `json:"inferred,omitempty"`
}

// Moved is what an upgrade (sandbox.upgrade) moved into the microVM: its entries (files, links and directories) and
// its files' bytes.
type Moved struct {
	Files int   `json:"files"`
	Bytes int64 `json:"bytes"`
}

// FileParams is sandbox.files.read/write/delete/list. Data is base64. A read with a Length reads at most that many
// bytes from Offset (a ranged read); its answer's fileSize is the whole file's size.
type FileParams struct {
	SandboxID string `json:"sandboxId"`
	Path      string `json:"path"`
	Data      string `json:"data,omitempty"`
	Mode      uint32 `json:"mode,omitempty"`
	Recursive bool   `json:"recursive,omitempty"`
	Offset    int64  `json:"offset,omitempty"`
	Length    int64  `json:"length,omitempty"`
	// Fence orders a write (sandbox.files.write) among those Kantel's environment set-ups make: one with a fence below
	// the highest the host has taken for the sandbox is from an older set-up, delivered late, and is dropped (answered
	// {ok, fenced}), so it never lands over a newer one. 0 is unfenced.
	Fence int64 `json:"fence,omitempty"`
}

// ProcessesParams is sandbox.processes' (FeatureProcesses): a running sandbox's busiest processes, at most Limit
// (DefaultProcesses when 0, at most MaxProcesses).
type ProcessesParams struct {
	SandboxID string `json:"sandboxId"`
	Limit     int    `json:"limit,omitempty"`
}

// DefaultProcesses and MaxProcesses are how many processes sandbox.processes answers without a limit, and at most.
const (
	DefaultProcesses = 10
	MaxProcesses     = 50
)

// Process is one of a sandbox's processes, as its guest measured it over a short sample.
type Process struct {
	PID int `json:"pid"`
	// Command is its command line (at most 1 KiB of it), or "[name]" where it has none (a kernel thread).
	Command string `json:"command"`
	// CPUPercent is its CPU as a share of one vCPU in percent: 150 is one and a half.
	CPUPercent float64 `json:"cpuPercent"`
	// MemoryBytes is its resident memory.
	MemoryBytes int64 `json:"memoryBytes"`
}

// ProcessList is sandbox.processes' answer: the busiest processes by CPU, then memory, most first; Total how many the
// sandbox has, and SampleMs how long the CPU was measured over.
type ProcessList struct {
	Processes []Process `json:"processes"`
	Total     int       `json:"total"`
	SampleMs  int64     `json:"sampleMs"`
}

// FilePartParams is sandbox.files.part's, sandbox.files.complete's and sandbox.files.abort's (FeatureFileParts): the
// upload Upload (8 to 64 of A-Z, a-z, 0-9, - and _, the client's name for it) of the file at Path (absolute).
//
// sandbox.files.part writes Data (base64, at most FilePartMaxBytes decoded) at Offset into the upload's staged file,
// beside Path, making it and Path's directories; answered {"size": n}. Parts may come in any order, at once, and again.
// sandbox.files.complete checks the staged file is Size bytes with SHA256 (hex), then gives it Mode (permissions,
// default 0644) and the sandbox's user, and renames it over Path; answered {"size": n, "mode": "644"}. A failed check
// is invalid and discards the upload; one unknown (none written, discarded, or completed) is conflict unless Path
// already has that size and SHA-256, so a repeat answers as the first. sandbox.files.abort discards the upload;
// answered {}.
type FilePartParams struct {
	SandboxID string `json:"sandboxId"`
	Path      string `json:"path"`
	Upload    string `json:"upload"`
	Offset    int64  `json:"offset,omitempty"`
	Data      string `json:"data,omitempty"`
	Size      int64  `json:"size,omitempty"`
	SHA256    string `json:"sha256,omitempty"`
	Mode      uint32 `json:"mode,omitempty"`
}

// FilePartMaxBytes is the most one sandbox.files.part carries, decoded: its message stays well inside what a gateway
// replica relays to another (4 MiB) and keeps the host's link free for its other sandboxes' calls.
const FilePartMaxBytes = 2 << 20

// FileExtractParams is sandbox.files.extract's: the tar at Archive (absolute, already checked by Kantel) extracted
// into the directory Target (absolute, made if missing), its entries owned by the sandbox's user, then deleted. With
// RealTarget, a link at Target or above it is refused rather than followed (an upgrade's), by guest agents that report
// GuestFeatureRealTarget: an older one ignores it, so whoever needs it requires that feature first (GuestFeatures).
type FileExtractParams struct {
	SandboxID  string `json:"sandboxId"`
	Archive    string `json:"archive"`
	Target     string `json:"target"`
	RealTarget bool   `json:"realTarget,omitempty"`
}

type FileEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	Type    string `json:"type"`
	Size    int64  `json:"size"`
	Mode    uint32 `json:"mode"`
	ModTime int64  `json:"modTimeMs,omitempty"`
	Target  string `json:"target,omitempty"`
}

// SnapshotParams is snapshot.save / snapshot.keep / snapshot.delete / snapshot.tree / snapshot.read.
type SnapshotParams struct {
	SandboxID  string `json:"sandboxId,omitempty"`
	SnapshotID string `json:"snapshotId"`
	Name       string `json:"name,omitempty"`
	Path       string `json:"path,omitempty"`
	// From is the snapshot snapshot.keep keeps: SnapshotID is made a saved snapshot of what it holds.
	From string `json:"from,omitempty"`
	// Memory (snapshot.save) keeps the sandbox's memory beside its disk, so a sandbox made from the snapshot resumes
	// where it was rather than booting, on the same machine size only. Without it a save keeps the disk alone. A host
	// from before it kept memory on every save of a running sandbox.
	Memory bool `json:"memory,omitempty"`
}

// PortParams is port.open: binary frames on Stream carry the bytes both ways.
type PortParams struct {
	SandboxID string `json:"sandboxId"`
	// Port is the sandbox's TCP port, 1 to 65535.
	Port   int    `json:"port"`
	Stream uint32 `json:"stream"`
	// Acks says Kantel's reader acks what it has taken (stream.ack), as a file read's does (FileOpenParams.Acks): the
	// host stays within FileStreamWindowBytes of it, so a slow client holds the sandbox back rather than filling the
	// gateway's memory. Absent, the host sends as fast as it can.
	Acks bool `json:"acks,omitempty"`
}

// FileOpenParams is sandbox.files.open: a file's bytes on Stream, in binary frames as port.open's.
//
// Op "read": the call is answered {"size": n}, the file's bytes follow on the stream, and a stream.close ends it with
// the reason "ok <size>", or "error <code>: <message>". Op "write": the call is answered {} once the host is ready;
// Kantel sends the bytes, then an empty frame for the end; the host writes them beside the file, moves them over it once
// all have arrived, and ends the stream with a stream.close as for a read. A stream.close from Kantel aborts either
// (for a write, nothing is moved into place).
type FileOpenParams struct {
	SandboxID string `json:"sandboxId"`
	Stream    uint32 `json:"stream"`
	Path      string `json:"path"`
	Op        string `json:"op"`
	// Mode is a write's permissions, such as 0o644 (the default).
	Mode uint32 `json:"mode,omitempty"`
	// Acks, on a read, is Kantel acking what its reader takes (stream.ack): the host keeps within FileStreamWindowBytes
	// of it. False (an older Kantel), the host sends as fast as it can.
	Acks bool `json:"acks,omitempty"`
}

// FileOpenParams' ops.
const (
	FileOpRead  = "read"
	FileOpWrite = "write"
)

// UpdateParams is host.update.
type UpdateParams struct {
	Version string `json:"version"`
	URL     string `json:"url"`
	SHA256  string `json:"sha256,omitempty"`
}

// Event is a sandbox's change of state, or a streamed command's output.
type Event struct {
	Kind    string       `json:"kind"`
	Sandbox *SandboxInfo `json:"sandbox,omitempty"`
	// Stdout/Stderr (base64) and Exit, for "exec.output" events.
	Stdout string `json:"stdout,omitempty"`
	Stderr string `json:"stderr,omitempty"`
	// For EventExecMore: how much of each stream there is to read now.
	StdoutBytes int64 `json:"stdoutBytes,omitempty"`
	StderrBytes int64 `json:"stderrBytes,omitempty"`
	At          int64 `json:"at"`
	// Egress, for "egress" events: the proxy's decisions, at most 100 to an event.
	Egress []EgressRecord `json:"egress,omitempty"`
	// Signing, for "signing" events: the host's Git signing decisions (FeatureGitSigning), at most 100 to an event.
	Signing []SigningRecord `json:"signing,omitempty"`
}

// UsageSample is a "usage" message's (host → Kantel, once welcomed, every UsageIntervalSeconds; FeatureUsage): the
// host's and its running sandboxes' CPU and memory over one interval, measured from the host's side, with no command
// run in a sandbox. packages/hosts/src/protocol.ts calls it HostUsageReport. A control plane that predates it ignores
// the message (its hub drops a type it doesn't know).
//
// CPU is utilisation over the interval that ended at At, 0 to 1, as the API's usage.recentCpu: the host's of all its
// CPUs; a microVM's of its vCPUs (its Firecracker process's CPU time over vCPUs × interval); an isolate's of one CPU
// (its JavaScript runs on one thread), as its share of its account's runtime's CPU time.
type UsageSample struct {
	// Seq is the tick's place in Run, from 1 up by one per tick taken (FeatureUsageAcks); one the backlog dropped leaves
	// a gap. Run is chosen when the sampler starts, so a restarted host's Seq starting again isn't taken for ticks Kantel
	// has already had. Kantel takes a tick at most once by them, so one sent again after a reconnect isn't counted twice.
	Seq uint64 `json:"seq,omitempty"`
	Run string `json:"run,omitempty"`
	// At is when it was taken, in milliseconds; IntervalMs is the span its CPU figures cover.
	At         int64          `json:"at"`
	IntervalMs int64          `json:"intervalMs"`
	Host       HostUsage      `json:"host"`
	Sandboxes  []SandboxUsage `json:"sandboxes"`
}

// HostUsage is the whole machine: CPU from /proc/stat, memory from /proc/meminfo (used is MemTotal - MemAvailable)
// and the disk holding the host's data directory.
type HostUsage struct {
	CPU            float64 `json:"cpu"`
	MemUsedBytes   int64   `json:"memUsedBytes"`
	MemTotalBytes  int64   `json:"memTotalBytes"`
	DiskUsedBytes  int64   `json:"diskUsedBytes"`
	DiskTotalBytes int64   `json:"diskTotalBytes"`
}

// SandboxUsage is one running sandbox. A sandbox appears from its second sample on (CPU needs two readings).
type SandboxUsage struct {
	ID string `json:"id"`
	// Kind is the tier: "microvm" or "isolate".
	Kind string  `json:"kind"`
	CPU  float64 `json:"cpu"`
	// MemUsedBytes, for a microVM, is what its guest counts as used, MemTotal - MemAvailable as its virtio_balloon
	// driver reports them to Firecracker (MemSource "guest"): so not its page cache, and it falls when the guest frees
	// memory. A VM without the balloon's statistics (one restored from a snapshot made before them, or a kernel
	// without the driver) gets its Firecracker process's resident memory instead (MemSource "rss"): the guest memory the
	// VM has touched, page cache included, which never falls, and the VMM's own. MemLimitBytes is its size's memory. An
	// isolate gets an even share of its account's runtime's resident memory and memory ("rss"; the runtime reports no
	// isolate's own).
	MemUsedBytes  int64 `json:"memUsedBytes"`
	MemLimitBytes int64 `json:"memLimitBytes"`
	// MemSource is where MemUsedBytes came from, MemSourceGuest or MemSourceRSS. A host that predates it sends none
	// (its figures are all "rss").
	MemSource string `json:"memSource,omitempty"`
	// DiskUsedBytes and DiskTotalBytes are a microVM's own disk as its guest counts it (df's used and size), from its
	// agent; both absent for an isolate, and for a guest whose agent predates them or didn't answer in time.
	DiskUsedBytes  int64 `json:"diskUsedBytes,omitempty"`
	DiskTotalBytes int64 `json:"diskTotalBytes,omitempty"`
	// IOPressure is the share of the interval, 0 to 1, in which at least one of the guest's tasks waited on IO (its
	// kernel's IO pressure, "some"). Absent when the guest has no pressure figures (a kernel booted without psi=1, an
	// agent that predates them) or for its first reading.
	IOPressure *float64 `json:"ioPressure,omitempty"`
	// OOMKills is how many processes a microVM's guest kernel has killed for memory since it booted (its
	// /proc/vmstat oom_kill, its agent's memory watch's kills included): a count that only grows until the VM boots
	// again. MemPressureSome and MemPressureFull are its memory pressure's ten-second averages, 0 to 1: the share of
	// the last ten seconds in which at least one of its tasks (some), or every one that wanted to run (full), was
	// stalled on memory. Each absent where the guest's agent didn't answer in time, predates them, or (pressure) its
	// kernel has no pressure figures.
	OOMKills        *int64   `json:"oomKills,omitempty"`
	MemPressureSome *float64 `json:"memPressureSome,omitempty"`
	MemPressureFull *float64 `json:"memPressureFull,omitempty"`
}

// SandboxUsage.MemSource's values.
const (
	// MemSourceGuest is the guest's own count of its used memory (MemTotal - MemAvailable), read from outside it.
	MemSourceGuest = "guest"
	// MemSourceRSS is the resident memory of the host process that runs the sandbox (or the sandbox's share of it).
	MemSourceRSS = "rss"
)

// Methods.
const (
	MethodCreate = "sandbox.create"
	// MethodUpgrade makes an isolate a microVM with the same ID (FeatureIsolateUpgrade).
	MethodUpgrade = "sandbox.upgrade"
	// MethodUpgradeFreeze, MethodUpgradeThaw (FeatureIsolateFreeze) and MethodUpgradeSettle (FeatureIsolateUpgrade):
	// UpgradeRef.
	MethodUpgradeFreeze = "sandbox.upgrade.freeze"
	MethodUpgradeThaw   = "sandbox.upgrade.thaw"
	MethodUpgradeSettle = "sandbox.upgrade.settle"
	MethodStop          = "sandbox.stop"
	MethodResume        = "sandbox.resume"
	MethodStart         = "sandbox.start"
	MethodFork          = "sandbox.fork"
	MethodDelete        = "sandbox.delete"
	MethodGet           = "sandbox.get"
	MethodList          = "sandbox.list"
	MethodExec          = "sandbox.exec"
	// MethodExecGet (Kantel → host, ExecRef; FeatureExecControl) answers a command's ExecStatus by its CommandID.
	MethodExecGet = "sandbox.exec.get"
	// MethodExecKill (Kantel → host, ExecRef; FeatureExecControl) kills a running command by its CommandID, and its
	// process group; answered ExecKilled.
	MethodExecKill = "sandbox.exec.kill"
	// MethodExecOutput (Kantel → host, ExecOutputParams; FeatureExecOutput) answers a part of a command's kept output,
	// ExecOutput.
	MethodExecOutput = "sandbox.exec.output"
	MethodFileRead   = "sandbox.files.read"
	MethodFileWrite  = "sandbox.files.write"
	MethodFileDelete = "sandbox.files.delete"
	MethodFileList   = "sandbox.files.list"
	// MethodProcesses (Kantel → host, ProcessesParams; FeatureProcesses) answers a running sandbox's ProcessList.
	MethodProcesses    = "sandbox.processes"
	MethodSnapshotList = "snapshot.list"
	MethodSnapshotSave = "snapshot.save"
	// MethodSnapshotKeep (Kantel → host, SnapshotParams: snapshotId, from, name; FeatureSnapshotKeep) makes snapshotId
	// a saved snapshot of what snapshot from holds, which stays as it was; answered with the new SnapshotInfo.
	MethodSnapshotKeep = "snapshot.keep"
	MethodSnapshotDel  = "snapshot.delete"
	MethodSnapshotTree = "snapshot.tree"
	MethodSnapshotRead = "snapshot.read"
	MethodPortOpen     = "port.open"
	MethodHostUpdate   = "host.update"
	// MethodHostImages (Kantel → host, HostImagesParams; FeatureImagePatching) answers the host's HostImages as they
	// are now, which a hello's facts can be behind: a restart on latest asks it before stopping the sandbox.
	MethodHostImages = "host.images"
	// MethodEgress replaces a sandbox's egress (ResumeParams: sandboxId, egress; null egress is the host's default).
	MethodEgress = "sandbox.egress"
	// MethodSecrets (Kantel → host, SecretsParams) says a sandbox's protected variables changed; the result is {}.
	MethodSecrets = "sandbox.secrets"
	// MethodEnv (Kantel → host, EnvParams; FeatureSandboxEnv) replaces a sandbox's env, and a running microVM's env file.
	MethodEnv = "sandbox.env"
	// MethodSecretsFetch (host → Kantel, SandboxRef) answers a SecretsTable.
	MethodSecretsFetch = "secrets.fetch"
	// MethodEnvFetch (host → Kantel, SandboxRef) answers an EnvAnswer: the sandbox's env as Kantel has it now. A
	// sandbox.env is applied from it, not from its own params, so however late a notification lands, the env applied
	// is the newest. A Kantel from before answers ErrUnsupported, and the params' env is applied.
	MethodEnvFetch = "env.fetch"
	// MethodSigning (Kantel -> host, SigningParams; FeatureGitSigning) updates or clears a sandbox's Git signing key;
	// the result is {"ok": true}.
	MethodSigning = "sandbox.signing"
	// MethodSigningFetch (host -> Kantel, SandboxRef; FeatureGitSigning) answers a SigningKey.
	MethodSigningFetch = "signing.fetch"
	// MethodFileOpen (Kantel → host, FileOpenParams) streams a file's bytes on a port stream (FeatureFileStreams).
	MethodFileOpen = "sandbox.files.open"
	// MethodFileExtract (Kantel → host, FileExtractParams) extracts a tar in a sandbox into a directory with the host's
	// own code (FeatureFilesExtract); the result is {}.
	MethodFileExtract = "sandbox.files.extract"
	// MethodFilePart, MethodFileComplete and MethodFileAbort (Kantel → host, FilePartParams; FeatureFileParts) write a
	// file in parts: see FilePartParams.
	MethodFilePart     = "sandbox.files.part"
	MethodFileComplete = "sandbox.files.complete"
	MethodFileAbort    = "sandbox.files.abort"
	// MethodTemplateBuild (TemplateBuildParams) answers a TemplateBuildResult.
	MethodTemplateBuild = "template.build"
	// MethodTemplateDelete (TemplateDeleteParams) deletes a template snapshot; the result is {"ok": true}.
	MethodTemplateDelete = "template.delete"
	// MethodMountsRefresh (Kantel → host, MountsRefreshParams) lists a sandbox's bucket mounts again now.
	MethodMountsRefresh = "sandbox.mounts.refresh"
	// MethodBucketResolve (host → Kantel, BucketResolveParams) answers a BucketSource (HostMethods.bucketFetch).
	MethodBucketResolve = "bucket.fetch"
	// MethodDiskLocate (host → Kantel, DiskLocateParams) answers a DiskLocateResult.
	MethodDiskLocate = "disk.locate"
	// MethodDiskFetch (Kantel → host, DiskFetchParams; FeatureDiskSync) answers {} once the fetch has started.
	MethodDiskFetch = "disk.fetch"
	// MethodStickyCommit (Kantel → host, StickyCommitParams; FeatureStickyDisks) answers a StickyCommitResult.
	MethodStickyCommit = "sticky.commit"
	// MethodStickyDelete (Kantel → host, StickyDeleteParams; FeatureStickyDisks) answers {}.
	MethodStickyDelete = "sticky.delete"
	// MethodSandboxExport (Kantel → host, SandboxExportParams; FeatureSandboxMove) answers a SandboxExportResult.
	MethodSandboxExport = "sandbox.export"
	// MethodSandboxExportDelete (Kantel → host, SandboxExportDeleteParams; FeatureSandboxMove) answers {}.
	MethodSandboxExportDelete = "sandbox.export.delete"
	// MethodSandboxImport (Kantel → host, SandboxImportParams; FeatureSandboxMove) answers the sandbox's SandboxInfo.
	MethodSandboxImport = "sandbox.import"
	// MethodSandboxImportCancel (Kantel → host, SandboxExportParams; FeatureSandboxMove) answers {}.
	MethodSandboxImportCancel = "sandbox.import.cancel"
	// MethodSandboxMemory (Kantel → host, SandboxMemoryParams; FeatureSandboxMoveMemory) answers a SandboxMemoryInfo.
	MethodSandboxMemory = "sandbox.memory"
)
