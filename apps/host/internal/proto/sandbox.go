package proto

// FeatureCustomShapes: sandbox.create takes vcpus, memoryMiB and diskGiB for a microVM shape off the named sizes,
// and memoryMiB for an isolate.
const FeatureCustomShapes = "custom-shapes"

// FeatureStartMemoryDropped: a sandbox.start or sandbox.resume that fails after the host let go of the memory the
// sandbox was stopped with, or ran in (a reset), says so in its error (Error.MemoryDropped), so Kantel ends the commands that ran in that
// memory. One that fails without it kept the memory. A host from before says neither: Kantel takes its failed boot to
// have kept it. The microVM tier.
const FeatureStartMemoryDropped = "start-memory-dropped"

// FeatureSandboxEnv (HOST_FEATURES.sandboxEnv): the host takes sandbox.env (EnvParams), a sandbox's whole env replaced
// where the host keeps it (what a later start, resume or fork on it boots with), and a running microVM's env file
// (/etc/kantel/env, which its shells and commands read) rewritten at once. Without it a sandbox gets a new env only
// with its next boot (ResumeParams.Env).
const FeatureSandboxEnv = "sandbox-env"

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
	ID string `json:"id"`
	// Admission is the placement it was made for (CreateParams.Admission; FeatureAdmissions).
	Admission string `json:"admission,omitempty"`
	Tier      string `json:"tier"`
	Size      string `json:"size"`
	State     string `json:"state"`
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
	// BootedAt is when a start or resume last booted the sandbox's machine from its disk, in place of the memory it had
	// (HealthAt's clock, at most that machine's first HealthAt): a machine restored from its memory since keeps it, and it
	// lasts across restarts of the host and moves. Later than the HealthAt Kantel took of a run, that run's memory is gone,
	// whether or not the boot's own answer arrived.
	BootedAt int64 `json:"bootedAt,omitempty"`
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

type SandboxRef struct {
	SandboxID string `json:"sandboxId"`
}

// CreateParams is sandbox.create.
type CreateParams struct {
	SandboxID string `json:"sandboxId"`
	// Admission is Kantel's name for the placement this is made for. A sandbox given up on is made again under its ID, so
	// a delete of what one attempt made, sent or carried out late, names it too (DeleteParams.Admission), and once it has
	// come nothing more is made for it (ErrConflict).
	Admission string `json:"admission,omitempty"`
	Tier      string `json:"tier"`
	Size      string `json:"size"`
	// From is a snapshot (of any sandbox on this host) to start from; empty is the tier's base image.
	From              string            `json:"from,omitempty"`
	Env               map[string]string `json:"env,omitempty"`
	SSHAuthorizedKeys []string          `json:"sshAuthorizedKeys,omitempty"`
	Egress            *Egress           `json:"egress,omitempty"`
	// Revision orders the create, as Egress.Revision does, where there is no egress to carry it: one made again under its
	// ID, or an upgrade, which a stop of what had that ID before must not end (StopParams.Revision).
	Revision int64 `json:"revision,omitempty"`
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
	// Revision is the sandbox's egress revision as the stop was decided. Every boot has a later one than any before it, so
	// a stop with an older one than the host has taken is for a run that has ended: refused (ErrConflict), however late
	// it comes. Zero, from a control plane from before it, is never refused for that.
	Revision int64 `json:"revision,omitempty"`
}

// ResumeParams is sandbox.resume and sandbox.start.
type ResumeParams struct {
	SandboxID string  `json:"sandboxId"`
	Egress    *Egress `json:"egress,omitempty"`
	// Revision orders the call's egress, as Egress.Revision does, null egress too: one older than the sandbox's is
	// ignored. A call with a Revision states the sandbox's egress: on sandbox.start and sandbox.resume, no Egress
	// with a Revision is the host's default (a clear), while no Egress without one keeps the egress it has. Every boot has
	// a Revision of its own, later than any before it, so a start, resume or recovery (Reset) with an older one than the
	// host has taken, or a recovery with that one, is refused (ErrConflict), however late it comes: its gateway gave up on
	// it, and the sandbox has moved on. Zero, from a control plane from before it, is never refused for that.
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
	// Env is the sandbox's whole environment from this boot on, as sandbox.env's is (an empty one is none), so one that
	// changed while it was stopped, or whose sandbox.env never came, has it. Absent (an older control plane), it keeps the
	// one it has: an empty one is said (omitzero), never left out.
	Env map[string]string `json:"env,omitzero"`
	// GitSigning replaces the sandbox's Git signing key (FeatureGitSigning); ClearGitSigning removes it. Neither keeps
	// the one it has. SigningVersion orders the change against concurrent sandbox.signing notifications.
	GitSigning      *GitSigning `json:"gitSigning,omitempty"`
	ClearGitSigning bool        `json:"clearGitSigning,omitempty"`
	SigningVersion  int64       `json:"signingVersion,omitempty"`
}

// FeatureLiveForks (HOST_FEATURES.liveForks): several sandbox.fork of one running microVM may be under way at once.
// Each one's snapshot is taken in turn, and is its own until it has started.
const FeatureLiveForks = "live-forks"

// ForkParams is sandbox.fork: a new sandbox from the source's current state (running: a live snapshot; stopped: its
// newest snapshot).
type ForkParams struct {
	SandboxID string `json:"sandboxId"`
	NewID     string `json:"newId"`
	// Admission is the fork's own, as CreateParams.Admission.
	Admission string `json:"admission,omitempty"`
	// Egress is the fork's own. None with a Revision is the host's default, as for a boot (ResumeParams.Revision); none
	// without one (an older control plane) is its source's. A tier is given what that comes to, and inherits nothing.
	Egress *Egress `json:"egress,omitempty"`
	// Revision orders the fork, as Egress.Revision does.
	Revision int64 `json:"revision,omitempty"`
	// SnapshotID names the snapshot a running source's fork takes (kept as an automatic snapshot of the source).
	SnapshotID string `json:"snapshotId,omitempty"`
	// Live is a fork of the source as it runs: ErrConflict once a microVM has stopped, rather than a fork of its newest
	// snapshot, which may be older than its disk. An isolate's fork is of its disk as it is, running or not. Absent (an
	// older control plane), either will do.
	Live bool `json:"live,omitempty"`
	// Env is the fork's own environment (its own protected placeholders); absent, it has its source's.
	Env map[string]string `json:"env,omitempty"`
	// GitSigning is the fork's own Git signing key (FeatureGitSigning); ClearGitSigning gives it none. Neither, it has
	// its source's. SigningVersion orders the fork's initial signing state against concurrent updates.
	GitSigning      *GitSigning `json:"gitSigning,omitempty"`
	ClearGitSigning bool        `json:"clearGitSigning,omitempty"`
	SigningVersion  int64       `json:"signingVersion,omitempty"`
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
	// Admission, when set, deletes the sandbox only while it is the one made for that placement
	// (CreateParams.Admission): ErrNotFound for one made for another. One made for none named goes, as it always did.
	Admission string `json:"admission,omitempty"`
	// Unnamed deletes the sandbox only while it names no placement (ErrNotFound otherwise): one made for a placement from
	// before they were named.
	Unnamed bool `json:"unnamed,omitempty"`
	// Revision is the sandbox's egress revision as the delete was made: one from before its last boot is refused
	// (ErrConflict), as a stop's is (StopParams.Revision).
	Revision int64 `json:"revision,omitempty"`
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
