/**
 * The seam between the control plane and the machines: what the API asks of wherever sandboxes really run.
 * `createHostBackend` (`packages/hosts/src/backend.ts`) implements it by placing sandboxes on the hosts that dialled in
 * and relaying each call to the host agent. `createStubBackend` (`stub-backend.ts`) implements it in memory, with a real
 * just-bash shell per sandbox, for tests and local runs.
 *
 * The control plane owns every record (sandboxes, snapshots, commands, ports); the backend owns only machines and the
 * bytes of their disks. A snapshot is named to the backend by an opaque `ref` it answered, so the control plane never
 * sees a host's address or a provider's ID. Every method rejects with a `KantelError`: `not_found` for a path or a
 * machine it doesn't have, `not_supported` for what the sandbox's type can't do (SSH on an isolate), `unavailable` when
 * no host can take the work.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { BackendUsageReport } from "./usage-series.ts";

/**
 * A sandbox's vCPUs (0 for an isolate, which shares its account's VM's CPU) and memory, as asked for, and a microVM's
 * disk where one was asked for (or kept, from its snapshot or source). Absent: its host gives the disk the shape has.
 */
export interface BackendShape {
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb?: number;
}

/** A host feature: it makes microVMs of any shape, not only its named sizes (`@kantel/hosts`'s `custom-shapes`). */
export const CUSTOM_SHAPES_FEATURE = "custom-shapes";
/**
 * A host that keeps a saved snapshot as a copy with a ref of its own (`keepSnapshot`, `HOST_FEATURES.snapshotKeep`), so
 * no two of its snapshot records ever share a ref.
 */
export const SNAPSHOT_KEEP_FEATURE = "snapshot-keep";
/**
 * A host whose `not_found` for a snapshot it is to delete says that none is coming either
 * (`HOST_FEATURES.snapshotMaking`): it refuses one it is still making.
 */
export const SNAPSHOT_MAKING_FEATURE = "snapshot-making";
/**
 * A host that takes a sandbox's new env while it runs (`updateEnv`, `HOST_FEATURES.sandboxEnv`): it keeps it for the
 * sandbox's later boots and forks, and a running microVM's guest rewrites its env file. Without it the sandbox gets the
 * new env when it next boots.
 */
export const SANDBOX_ENV_FEATURE = "sandbox-env";
/**
 * A host that supports host-side Git commit and tag signing (`HOST_FEATURES.gitSigning`): keeps private keys in host
 * memory only and signs validated Git objects over a per-VM vsock endpoint.
 */
export const GIT_SIGNING_FEATURE = "git-signing";
/** A host that makes several live forks of one microVM at once (`HOST_FEATURES.liveForks`). */
export const LIVE_FORKS_FEATURE = "live-forks";

/**
 * A host that makes a microVM from one of its isolates itself (`HOST_FEATURES.isolateUpgrade`, `sandbox.upgrade`): the
 * isolate's files go from its blob store into the new microVM on the host, never through Kantel.
 */
export const ISOLATE_UPGRADE_FEATURE = "isolate-upgrade";
/**
 * A host that holds one of its isolates still for an upgrade (`HOST_FEATURES.isolateFreeze`), so Kantel can copy one
 * version of its files to a microVM on another host while nothing writes to them.
 */
export const ISOLATE_FREEZE_FEATURE = "isolate-freeze";

/** What a backend's upgrade whose outcome isn't known was refused with (`upgradeOutcomeUnknown`). */
const unknownUpgrades = new WeakSet<KantelError>();

/**
 * An upgrade whose outcome isn't known: its host was sent it and didn't answer, and couldn't be asked since. Neither
 * done nor failed: the caller keeps the sandbox as it is (starting) until `settleUpgrade` says which.
 */
export function upgradeOutcomeUnknown(message: string): KantelError {
	const error = new KantelError("unavailable", message);
	unknownUpgrades.add(error);
	return error;
}

/** Whether `error` is `upgradeOutcomeUnknown`'s. */
export function isUpgradeOutcomeUnknown(error: unknown): boolean {
	return error instanceof KantelError && unknownUpgrades.has(error);
}

/** An upgrade's outcome as `settleUpgrade` answers it: done, with the microVM, or failed and rolled back. */
export type UpgradeOutcome =
	| { readonly state: "done"; readonly placement: UpgradedPlacement }
	| { readonly state: "failed"; readonly reason?: string };

/**
 * A move's outcome as `BackendMoves.settle` answers it: done, the sandbox running on its new host, or failed and rolled back
 * (where it was: stopped, once a running sandbox's move has stopped it).
 */
export type MoveOutcome =
	| { readonly state: "done"; readonly placement: Placement }
	| { readonly state: "failed"; readonly reason?: string };

/** What a backend's create whose outcome isn't known was refused with (`createOutcomeUnknown`). */
const unknownCreates = new WeakSet<KantelError>();

/**
 * A create whose outcome isn't known: its host was sent it and never answered (its connection dropped, or the call
 * timed out), so it may have made the machine. Marks `error` and answers it. Neither made nor failed: the caller keeps
 * the sandbox `starting` until `BackendSettling.create` says which, from what the host reports.
 */
export function createOutcomeUnknown(error: KantelError): KantelError {
	unknownCreates.add(error);
	return error;
}

/** Whether `error` is `createOutcomeUnknown`'s. */
export function isCreateOutcomeUnknown(error: unknown): boolean {
	return error instanceof KantelError && unknownCreates.has(error);
}

/** What a backend's boot that failed after letting go of the sandbox's memory was refused with (`bootDroppedMemory`). */
const memoryDroppedBoots = new WeakSet<KantelError>();

/**
 * A start or resume that failed after its backend let go of the memory the sandbox was paused with (a host's rebase
 * clears it before it boots, and a machine that wrote on its disks has left it behind). Marks `error` and answers it. Its
 * commands, which ran in that memory, end with it, as after a boot that published.
 */
export function bootDroppedMemory(error: KantelError): KantelError {
	memoryDroppedBoots.add(error);
	return error;
}

/** Whether `error` is `bootDroppedMemory`'s. */
export function isBootDroppedMemory(error: unknown): boolean {
	return error instanceof KantelError && memoryDroppedBoots.has(error);
}

/** What the stops that failed with their machine down left (`stopLeft`). */
const leftByStops = new WeakMap<KantelError, "stopped" | "paused">();

/**
 * A stop that failed once its machine was down (its snapshot couldn't be saved, say), as its backend says: `stopped`, or
 * `paused` where its memory is kept to resume. Marks `error` and answers it. The sandbox is recorded as what it left, not
 * in `error`, which says nothing of its machine.
 */
export function stopLeft(error: KantelError, left: "stopped" | "paused"): KantelError {
	leftByStops.set(error, left);
	return error;
}

/** What a failed stop left, as `stopLeft` marked it: undefined where its machine may still run. */
export function leftByStop(error: unknown): "stopped" | "paused" | undefined {
	return error instanceof KantelError ? leftByStops.get(error) : undefined;
}

/**
 * A create's outcome as `BackendSettling.create` answers it, from what its host reported since its answer was lost: made and
 * running (its placement); made and ended since (its placement, and the host's word on why); not made (`lost`, why);
 * `pending` while the host hasn't said; `unplaced` where no host was given this attempt, which its gateway may be about to
 * do. `reportedAt` is when its host's report was taken.
 */
export type CreateOutcome =
	| { readonly state: "running"; readonly placement: Placement; readonly reportedAt: number }
	| { readonly state: "ended"; readonly placement: Placement; readonly reason: string; readonly reportedAt: number }
	| { readonly state: "lost"; readonly reason: string; readonly reportedAt: number }
	| { readonly state: "unplaced" }
	| { readonly state: "pending" };

/**
 * What a backend's start, resume or recovery whose outcome isn't known was refused with (`startOutcomeUnknown`), and
 * whether it is known all the same that its machine was booted from its disk.
 */
const unknownStarts = new WeakMap<KantelError, boolean>();

/**
 * A start, resume or recovery whose outcome isn't known: its host was sent it and never answered (its connection
 * dropped, or the call timed out), so it may have booted the machine, and may have let go of the memory it was paused
 * with. Marks `error` and answers it. Neither booted nor failed: the caller keeps the sandbox `starting` until
 * `BackendSettling.start` says which, from what the host has. One its host did answer, whose placement couldn't be read
 * since, is settled so too: `bootedCold` is what that answer said of its memory, as `Placement.bootedCold`.
 */
export function startOutcomeUnknown(error: KantelError, bootedCold = false): KantelError {
	unknownStarts.set(error, bootedCold);
	return error;
}

/** Whether `error` is `startOutcomeUnknown`'s. */
export function isStartOutcomeUnknown(error: unknown): boolean {
	return error instanceof KantelError && unknownStarts.has(error);
}

/** Whether `error` is `startOutcomeUnknown`'s of a machine known to have been booted from its disk. */
export function isStartedCold(error: unknown): boolean {
	return error instanceof KantelError && unknownStarts.get(error) === true;
}

/**
 * What became of a start, resume or recovery whose gateway went quiet (its publish failed, its answer was lost, or the
 * gateway itself went), as `BackendSettling.start` answers it from what its host has now: its machine running (its placement);
 * not running (`stopped`, or `error` there), with whether the host still holds the memory it was paused with (`memory`:
 * `held` where the host has checked its memory image is there to resume, so a stopped one is paused there still;
 * `gone` where it has none; `unknown` where the host can't say, so neither is assumed) and the host's word on why;
 * `pending` while the host is still at it (starting or stopping it).
 */
export type StartOutcome =
	| { readonly state: "running"; readonly placement: Placement }
	| {
			readonly state: "ended";
			readonly hostState: "stopped" | "error";
			readonly memory: "held" | "gone" | "unknown";
			readonly reason: string;
	  }
	| { readonly state: "pending" };

/**
 * A move of a microVM to another host (`BackendMoves.move`): a boot's options on its new host (its egress, revision,
 * mounts, the hosts it may go to), its account, the host asked for, and whether it runs.
 */
export interface MoveSpec extends Omit<BootOptions, "fromSnapshot" | "rebase" | "rebaseTo" | "size" | "shape"> {
	readonly accountId: string;
	/** The one host asked for (`POST /sandboxes/{id}/move`'s `hostId`), among `eligibleHosts`. */
	readonly to?: string;
	/** The pool it is kept to, as a create's: the new host must be in it. */
	readonly poolId?: string;
	/** Told, with its new host, once its files are there and it starts there. */
	readonly onStarting?: (hostId: string) => void;
	/**
	 * It runs: copied as it runs, then stopped without its memory (its processes end), copied again (only what it wrote
	 * since), and started on its new host.
	 */
	readonly running?: boolean;
	/**
	 * Awaited, with its new host, before a running sandbox is stopped: rejects when it may not be (it changed
	 * meanwhile), and the move is rolled back, the sandbox left running where it was.
	 */
	readonly onStopping?: (hostId: string) => Promise<MoveStopping>;
	/**
	 * Keep its memory where its new host's CPU and runtime match its own: a running sandbox is stopped keeping it, and
	 * it carries on there. A host where it can be kept is chosen first; elsewhere it restarts.
	 */
	readonly keepMemory?: boolean;
	/**
	 * Awaited once its new host is chosen, before anything is copied: that host, and whether its memory goes too (and
	 * why not, where it might have; the reason names no host). A rejection gives the move up before anything is sent,
	 * its intent cleared, or, where that can't be done, leaves it to be settled (`BackendMoves.settle`).
	 */
	readonly onPlanned?: (hostId: string, memory: MoveMemory) => Promise<void>;
}

/**
 * What a running sandbox's move is told as it is about to stop it: what it starts with on its new host, all of it in
 * place of `MoveSpec`'s. Its env, egress, signing and ports may each have changed as its first copy was made, and its old
 * host been sent them: its final copy carries its egress, and its new host refuses a boot from before that.
 */
export interface MoveStopping
	extends Pick<
		MoveSpec,
		"clearGitSigning" | "egress" | "egressRevision" | "env" | "gitSigning" | "ports" | "signingVersion"
	> {
	/** Called once it is stopped, as its final copy is made. */
	readonly onStopped: () => void;
}

/** What a move does with a sandbox's memory: keeps it, or restarts it, and why (where it might have been kept). */
export interface MoveMemory {
	readonly kept: boolean;
	readonly reason?: string;
}

/** A move's dry run (`BackendMoves.plan`): the sandbox's account, the hosts it may go to, its pool, and whether it runs. */
export interface MovePlanSpec {
	readonly accountId: string;
	readonly eligibleHosts: readonly string[];
	readonly poolId?: string;
	readonly running?: boolean;
	/** Public metadata for the sandbox's host-side Git signing key, when one applies. */
	readonly gitSigning?: BackendGitSigning;
}

/**
 * One host a move may take a sandbox to now: what a move there that asks to keep its memory does with it, and where it
 * keeps it, the pause it takes (its memory's bytes over the link's rate, measured by the hosts or assumed).
 */
export interface MoveOption {
	readonly hostId: string;
	readonly memory: MoveMemory;
	readonly pauseMs?: number;
	readonly memoryBytes?: number;
	readonly bytesPerSecond?: number;
	readonly rateMeasured?: boolean;
}

/** Where an upgraded isolate's `/workspace` files are in its microVM; `/workspace` there is a link to it. */
export const UPGRADE_WORKSPACE = "/home/user/workspace";

/**
 * How much an upgrade moves between two hosts (`upgrade` when the isolate's own host can't make the microVM): at most
 * this many files and bytes, as the control plane carries them. Its own host moves any amount.
 */
export const UPGRADE_MOVE_LIMITS = { files: 20_000, bytes: 256 * 1024 * 1024 } as const;

/**
 * What takes the space on a host's disk as the host measures it: `Host.diskUsage` with its snapshots in one
 * (`snapshotsBytes`), which the compute plane splits into saved and automatic by its own records, as the host can't tell
 * (a manual take it keeps as saved is automatic here, and a save may share an automatic snapshot's bytes).
 */
export type BackendDiskUsage = Omit<computeSchema.HostDiskUsage, "savedSnapshotsBytes" | "automaticSnapshotsBytes"> & {
	readonly snapshotsBytes: number;
	/**
	 * `snapshotsBytes` by snapshot, counting the same files: each ref's files no other holds, and the files several
	 * hold, by their refs. Absent: the backend doesn't say, and none of it counts as saved.
	 */
	readonly snapshotOwnBytes?: { readonly [ref: string]: number };
	readonly snapshotShared?: readonly SharedSnapshotBytes[];
};

/** A size a deployment offers for microVMs, and the resources it stands for. */
export interface BackendSize {
	readonly name: computeSchema.SandboxSizeName;
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb: number;
}

/** A host as the backend reports it, before the super-admin's name, labels and drain are applied. */
export interface BackendHost {
	readonly id: string;
	readonly name: string;
	readonly version?: string;
	/** The version it should run (`Host.latestVersion`); absent when the backend knows none. */
	readonly latestVersion?: string;
	/** It runs an older version than `latestVersion`, so `BackendJoinedHosts.updateAgent` can move it. */
	readonly updateAvailable?: boolean;
	/** How the last update asked of it failed, once it has said (`Host.updateFailed`). */
	readonly updateFailed?: { readonly version: string; readonly reason: string; readonly at: number };
	readonly os?: string;
	readonly arch?: "x86_64" | "aarch64";
	readonly tiers: readonly computeSchema.SandboxType[];
	readonly kvm: boolean;
	readonly nestedVirtualisation: boolean;
	/**
	 * What it does beyond what every host does; `egress-policy`: it enforces egress grants and protected variables;
	 * `usage`: it sends its own usage ticks, so none is read by running a command in a sandbox. Absent: what the backend's
	 * sandboxes get is enforced however they run (the stub).
	 */
	readonly features?: readonly string[];
	/**
	 * What its isolate runtime can do: whether its isolates' shells run `node` and `python`, and whether an isolate's
	 * memory is a hard limit. Absent: it hasn't said (a host without the isolate tier, or from before its runtime said),
	 * so neither, and not enforced.
	 */
	readonly isolate?: BackendIsolateRuntime;
	/** Its CPU fingerprint as text (`Host.cpuFingerprint`); absent: it hasn't said (an older host, the stub). */
	readonly cpuFingerprint?: string;
	/** Its microVM runtime fingerprints (`Host.runtimeFingerprints`); absent: it hasn't said. */
	readonly runtimeFingerprints?: readonly string[];
	/** Whether the VMs it starts are confined (`Host.vmsConfined`); absent: it runs none, or hasn't said. */
	readonly vmsConfined?: boolean;
	readonly capacity: { readonly vcpus: number; readonly memoryMb: number; readonly diskGb: number };
	/**
	 * The disk it had free when it last reported, which placement admits a create against (`capacity.diskGb` is what it
	 * had free when it started). Absent: it hasn't reported, or the backend doesn't say (the stub).
	 */
	readonly freeDiskGb?: number;
	/** What takes the space on its disk, as it last measured it (`BackendDiskUsage`). Absent: it hasn't said. */
	readonly diskUsage?: BackendDiskUsage;
	/** Its memory, as it last reported it. Absent: it hasn't said (an older host, the stub). */
	readonly memory?: computeSchema.HostMemory;
	/** How it reaches its mesh peers, as it last reported it, while connected. Absent: it has no mesh (or the stub). */
	readonly mesh?: computeSchema.HostMesh;
	/** Its named microVM sizes (the presets). Absent: the deployment's `sizes`. */
	readonly sizes?: readonly BackendSize[];
	/**
	 * The disk it gives a microVM off its presets (`custom-shapes`): at least `minGb`, at most `maxGb`. Absent from a
	 * host from before it said: `machine.ts`'s `diskLimitsOf` stands in.
	 */
	readonly disk?: { readonly minGb: number; readonly maxGb: number };
	readonly labels: { readonly [key: string]: string };
	/** Whether it is connected now; absent, it always is (the stub). A host that isn't is `unreachable`. */
	readonly connected?: boolean;
	/** The account it was added to as one of its own hosts, which alone may use it; absent for a shared host. */
	readonly accountId?: string;
	/** The pool it is in, as its registry has it (from its join token, or a move); absent where it keeps none. */
	readonly poolId?: string;
	/**
	 * Its address on its pool's mesh (docs/design/disk-store.md, 2a), where its peers fetch disk versions from it: the
	 * registry's, for a host that runs the mesh, given in `poolId`. Absent until it has one, and taken only while the pool
	 * has sync on: a host without one there isn't offered to others as a holder (`disk.locate`).
	 */
	readonly meshAddress?: string;
	readonly lastSeenAt?: number;
	readonly drainedAt?: number;
}

/** A host's isolate runtime, as `BackendHost.isolate` says it. */
export interface BackendIsolateRuntime {
	readonly javascript: boolean;
	readonly python: boolean;
	readonly memoryEnforced: boolean;
}

/** What the deployment can run now. */
export interface BackendCapabilities {
	readonly types: readonly computeSchema.SandboxType[];
	readonly sizes: readonly BackendSize[];
	/** The image its microVMs are on, by name. Absent: not known, as hosts don't say which they were given. */
	readonly defaultImage?: string;
	readonly hosts: readonly BackendHost[];
	/**
	 * The hosts that were these and whose credential it has ended for good (`BackendJoinedHosts.revoke`), for a revocation
	 * cut short after that to be finished. Absent: it doesn't say, or has none.
	 */
	readonly revokedHosts?: readonly string[];
}

/** A machine to make. */
export interface SandboxSpec {
	readonly sandboxId: string;
	/**
	 * Which attempt at making it this is (its record's `lifecycle` as the create or fork was sent): kept with its
	 * placement, so that `BackendSettling.create` takes word on this attempt only. Absent: the first.
	 */
	readonly attempt?: number;
	readonly accountId: string;
	readonly type: computeSchema.SandboxType;
	/** Its name under the sandbox domain, which its port URLs start with. */
	readonly subdomain: string;
	readonly size?: computeSchema.SandboxSizeName;
	/**
	 * What it asked for: a microVM's vCPUs and memory (`size` is then the preset it matches, if any), or an isolate's
	 * memory (`vcpus` 0). Absent: `size`, or the default.
	 */
	readonly shape?: BackendShape;
	readonly image?: string;
	/** Environment variables every command sees. */
	readonly env: { readonly [name: string]: string };
	/** The hosts it may be placed on: online, not draining, with the asked-for labels and type. */
	readonly eligibleHosts: readonly string[];
	/**
	 * The pool the sandbox is kept to: the one `eligibleHosts` were chosen in, or a snapshot's or a fork's source's. A
	 * host in another pool by the time it is placed there refuses it (as its spec's `fork`, on its source's host).
	 * Absent: no pool is kept to (one from before pools).
	 */
	readonly poolId?: string;
	/** Start from this snapshot's disk (a `ref` the backend answered); absent, from an empty disk. */
	readonly fromSnapshot?: string;
	/**
	 * With `fromSnapshot`: the hosts holding it, and whether another host may fetch it first. Absent: only the host its
	 * ref names, where it names one.
	 */
	readonly snapshotCopies?: SnapshotCopies;
	/** The account's egress proxy settings when they're on; a backend that can't enforce them ignores them. */
	readonly egress?: BackendEgress;
	/** The sandbox's `egressRevision` as this was read, which orders it even with no `egress` (`BootOptions.egressRevision`). */
	readonly egressRevision?: number;
	/** Public metadata for the sandbox's host-side Git signing key; private material stays on the host via `signing.fetch`. */
	readonly gitSigning?: BackendGitSigning;
	/** On a fork: explicitly clear any signing config inherited from the source when the fork has none. */
	readonly clearGitSigning?: boolean;
	/** Monotonic signing revision for ordering creates, forks and clears on the host. */
	readonly signingVersion?: number;
	/** Made from a template (microVMs only): from its built snapshot, or by booting its base image fresh. */
	readonly template?: SandboxTemplateBoot;
	/**
	 * Read-only mounts (experimental, `KANTEL_MOUNTS`): microVMs only. A backend answers each one's status in
	 * `Placement.mounts`; one it doesn't answer is marked `failed` by the service, so a backend that predates mounts
	 * never leaves one looking mounted.
	 */
	readonly mounts?: readonly BackendMount[];
	/** Sticky disks to attach (`stickyDisks`): it goes only where the backend can attach them. */
	readonly stickyDisks?: readonly BackendStickyDisk[];
	/**
	 * A sandbox made again under its ID after its host was lost (`onHostLost` `recreate`): `hostId`, whose fence
	 * (`BackendScheduler.fence`) holds its placement there. It goes on another host, and the lost host's copy stays fenced, deleted
	 * when that host connects again and before it is used. Refused (`conflict`) where its placement is anything else; a
	 * create that fails leaves the fence as it was. A backend whose hosts are never lost (no `scheduler`) ignores it.
	 */
	readonly replacesLost?: { readonly hostId: string };
}

/**
 * Where a create from a snapshot can start (`SandboxSpec.snapshotCopies`, docs/design/disk-store.md, "Phase 3 notes"):
 * the hosts holding it, the one it was taken on first, then those with a copy (the catalogue's `snapshot` holders),
 * each one of the spec's eligible hosts. A backend places it on a holder with room, those whose copy restores its
 * memory there first; with none, and `fetch`, on another eligible host with room, which fetches it first.
 */
export interface SnapshotCopies {
	/** Each host holding it, and whether its copy there restores the snapshot's memory (its own, or a copy's memory). */
	readonly holders: readonly { readonly hostId: string; readonly memory: boolean }[];
	/** Whether the snapshot holds memory: a create elsewhere, or on a holder without it, boots on its disk. */
	readonly memory: boolean;
	/** Whether a host may fetch it from a holder first: snapshots are synced here, and a holder has reported it. */
	readonly fetch: boolean;
	/**
	 * Without `fetch`, for one just saved: its host is still to report it, which is expected by `until`, and `read` says
	 * where it can start as things are then. A backend that can place it only on a host that fetches it waits for that.
	 */
	readonly due?: { readonly until: number; readonly read: () => Promise<SnapshotCopies> };
	/**
	 * With `fetch`: the architectures of the holders that serve it, of which a host fetching it must be one (a holder
	 * serves only hosts of its own). Absent: none said, any.
	 */
	readonly architectures?: readonly ("x86_64" | "aarch64")[];
	/**
	 * With `fetch`: counts the copy a host is to fetch and keep against the account's allowance there
	 * (`Host.savedSnapshotBytesLimit`), before the host is asked. `exhausted` where there is no room for it: another host
	 * is to fetch it. Absent: nothing limits them.
	 */
	readonly claim?: (hostId: string) => Promise<SnapshotCopyClaim>;
}

/** A copy counted on a host that is to be asked for it (`SnapshotCopies.claim`). */
export interface SnapshotCopyClaim {
	/** Counts it there no more: its host refused it. Never rejects. One that may be fetching it stays counted. */
	withdraw(): Promise<void>;
}

/** What an upgrade makes (`SandboxBackend.upgrade`): a microVM create's spec, and what it starts from. */
export interface UpgradeSpec extends SandboxSpec {
	/**
	 * Start the microVM from this snapshot (a `ref` the backend answered, of a microVM), as a create from it would, its
	 * memory restored where it holds it, and lay the isolate's files over what it has at `UPGRADE_WORKSPACE`. Absent:
	 * its image. Not `fromSnapshot`, which is where a stopped isolate's own files are.
	 */
	readonly intoSnapshot?: string;
}

/** A sticky disk to attach at a create: a copy of the newest version its host holds, or a new disk of `sizeGiB`. */
export interface BackendStickyDisk {
	readonly diskId: string;
	readonly path: string;
	readonly sizeGiB: number;
	/**
	 * The disk's head, where it has one: a host holding it is preferred, and attaches it; another attaches its newest
	 * version (or a new disk) and, where it syncs, fetches the head in the background for the next sandbox.
	 */
	readonly version?: string;
}

/** A sandbox's sticky disk, as the backend answers it. */
export interface BackendStickyDiskStatus {
	readonly diskId: string;
	readonly path: string;
	/** The version its copy came from; absent for a new disk. */
	readonly version?: string;
	readonly state: "mounted" | "failed";
	readonly reason?: string;
}

/** A fetch of a disk store object's version (`BackendDiskSync.fetch`): what `disk.locate` would answer the host. */
export interface BackendDiskFetch {
	readonly kind: string;
	readonly objectId: string;
	readonly version: string;
	readonly mapDigest?: string;
	readonly holders: readonly { readonly hostId: string; readonly address: string }[];
	readonly grant?: string;
}

/** A committed sticky disk version, where it is. */
export interface CommittedStickyDisk {
	readonly hostId: string;
	readonly sizeBytes: number;
	readonly allocatedBytes: number;
	/** Its block map's digest, when its host made the map in time (a later holdings report may give it). */
	readonly mapDigest?: string;
}

/** What a connected host last reported holding of sticky disks (`SandboxBackend.stickyHoldings`). */
export interface BackendStickyHoldings {
	readonly hostId: string;
	/** When the report arrived: the host measured it a moment before, so a version committed since may be missing. */
	readonly reportedAt: number;
	/**
	 * The versions it holds of each disk; a disk it holds none of isn't listed. Absent: it doesn't say (a host without
	 * sticky disks, or from before them), which isn't holding none.
	 */
	readonly disks?: readonly {
		readonly diskId: string;
		readonly versions: readonly string[];
		/** The block map digests of the versions it has made maps of, by version. */
		readonly mapDigests?: Readonly<Record<string, string>>;
	}[];
}

/**
 * A mount as the backend is given it. A bundle's bytes are fetched by digest (`ComputeService.bundleForHost`, or over
 * HTTP at `GET /v1/hosts/bundles/{digest}?sandboxId=` with the host's credential); a bucket source's settings and
 * opened credentials by ID (`ComputeService.bucketSourceForHost`, `bucket.fetch` over the host's link). Neither is
 * sent with the spec, so no credential rides a create.
 */
export interface BackendMount {
	readonly path: string;
	readonly source: computeSchema.MountSource;
}

/** A mount's status after `refreshMounts`, by path. */
export interface BackendMountRefresh {
	readonly path: string;
	readonly status: computeSchema.MountStatus;
	readonly error?: string;
	/** A bucket mount's: how many objects the listing it shows holds. */
	readonly objects?: number;
	/** A bucket mount's: when the listing it shows began (ms since the epoch). */
	readonly listedAt?: number;
}

/** A mount's status as the backend reports it, by path. */
export interface BackendMountStatus {
	readonly path: string;
	readonly status: computeSchema.MountStatus;
	readonly error?: string;
	/**
	 * The backend answered this one itself: its host can't do that kind of mount, so was never sent it and will never
	 * report it. Kept however the host's own statuses are ordered (`mountsAfter`).
	 */
	readonly unsent?: true;
}

/**
 * A template's custom image as a backend builds it (`TemplateBuildSpec.image`) or boots it (`SandboxTemplateBoot.image`):
 * a Dockerfile, or an image reference, built or pulled only in an isolated build microVM whose sole way out is the
 * sandbox egress proxy, never on a host's Docker. `scope` is the template, its version and its rebuild
 * (`<templateId>@<version>#<epoch>`): a rebuild builds or pulls it again.
 */
export type BackendTemplateImage =
	| { readonly kind: "dockerfile"; readonly dockerfile: string; readonly scope: string }
	| { readonly kind: "image"; readonly ref: string; readonly scope: string };

/**
 * How a sandbox made from a template boots, as its spec's `shape` either way: a snapshot is picked only when it was
 * built with those vCPUs and memory, so a restore and a fresh boot get the same machine.
 */
export interface SandboxTemplateBoot {
	/**
	 * Its custom image, which only a host that built it boots: a fresh boot boots the root filesystem `rootfsKey` names on
	 * its host, which a build there made (`BuiltTemplate.rootfsKey`), and never builds one. The spec's eligible hosts are
	 * only hosts holding it.
	 */
	readonly image?: BackendTemplateImage;
	readonly rootfsKey?: string;
	/** The custom image's digest (`BuiltTemplate.imageDigest`): what the sandbox records it boots. */
	readonly imageDigest?: string;
	/** The base image's name, such as `kantel/sandbox`, which a host pulls from its operator's registry by digest. */
	readonly baseImage: string;
	/** Empty while the default base's channel has no published digest: each host's own sandbox image. */
	readonly baseDigest: string;
	readonly setup?: string;
	/**
	 * A template snapshot's `ref` (`BuiltTemplate.ref`) to start from, on the host that built it, which must be one of
	 * the spec's eligible hosts. Absent: a fresh boot, which boots the template's base image and runs its setup in the
	 * new machine. A backend that no longer holds the snapshot boots fresh too, and one whose host has no room for the
	 * machine boots it fresh on another eligible host, either way saying so (`Placement.bootedFresh`): the snapshot only
	 * speeds a create up.
	 */
	readonly snapshot?: string;
	/**
	 * Every host that holds a copy of `snapshot` that restores there (its own build's, or one fetched from a peer: the
	 * catalogue's `template` holders), each one of the spec's eligible hosts; the host in `snapshot`'s ref among them
	 * when it is one. A backend starts the sandbox from the snapshot on whichever of them it places it on. Absent: only
	 * `snapshot`'s host. Never kept for a retry (`StoredSandbox.templateBoot`), which boots fresh.
	 */
	readonly snapshotHosts?: readonly string[];
	/**
	 * Per-host template snapshot refs (`BuiltTemplate.ref`) when a pool spans multiple runtimes (for example during a
	 * rolling kernel or host-image update). Present only when more than one distinct snapshot ref covers `snapshotHosts`;
	 * a backend uses the chosen host's ref instead of `snapshot`. Never kept for a retry (`StoredSandbox.templateBoot`).
	 */
	readonly hostSnapshots?: Readonly<Record<string, string>>;
	/**
	 * Per-host resolved image provenance (`templateBootImage(entry.builtFrom)`) matching `hostSnapshots` for base-image
	 * templates, so restoring a secondary snapshot records that snapshot's own base digest even if the template is retired
	 * before settlement. Never kept for a retry (`StoredSandbox.templateBoot`).
	 */
	readonly hostSnapshotImages?: Readonly<Record<string, string>>;
}

/** A machine's vCPUs, memory and disk, as its host gave them. */
export interface MachineResources {
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb: number;
}

/** A host's runtime, which a template snapshot is only good for: the guest kernel and Firecracker it runs. */
export interface TemplateRuntime {
	readonly hostId: string;
	readonly kernel: string;
	readonly firecracker: string;
	/** It builds templates' custom images, in a build microVM; only such a host is given one to build or boot. */
	readonly customImages?: boolean;
}

/** A template snapshot to build: the template's base image booted once, its setup run, then snapshotted. */
export interface TemplateBuildSpec {
	/** The template snapshot's ID, `tsn_…`, which names its bytes on the host. */
	readonly snapshotId: string;
	readonly accountId: string;
	readonly templateId: string;
	readonly version: number;
	/** As `SandboxTemplateBoot.baseImage`. */
	readonly baseImage: string;
	/** As `SandboxTemplateBoot.baseDigest`. */
	readonly baseDigest: string;
	/**
	 * The template's vCPUs and memory to build it as, which its sandboxes ask for too: its host gives the disk it would
	 * give a create of that shape, so a restore of it is the machine a fresh boot would be.
	 */
	readonly shape: BackendShape;
	readonly env: { readonly [name: string]: string };
	readonly setup?: string;
	/**
	 * Its custom image, built or pulled in a build microVM under `egress` (and the registries the host's operator allows)
	 * before the boot; absent, the base. Only a runtime with `customImages` is given one.
	 */
	readonly image?: BackendTemplateImage;
	/** The template's grants (and the account's proxy settings), for the build's boot, and a custom image's build. */
	readonly egress?: BackendEgress;
	readonly keyHash: string;
	/** The host to build on: the one whose runtime the key names. */
	readonly hostId: string;
	/**
	 * A custom image's build that is a copy of an entry built on another host: over only that entry's image, its root
	 * filesystem (`rootfsKey`, fetched from a host that holds it) and the digest its build named, never built or pulled
	 * again. Only a host that keeps a copy to it (`template-image-copies`) is given one.
	 */
	readonly copy?: { readonly rootfsKey: string; readonly imageDigest: string };
}

/**
 * A template snapshot's bytes to delete: by `ref` once its build answered, else by its ID on the host it was built on,
 * which may have made them although its build's answer never came (it timed out, say).
 */
export interface TemplateSnapshotBytes {
	readonly snapshotId: string;
	readonly hostId: string;
	readonly ref?: string;
}

/** What a CPU is to a guest: its vendor, family, model and a hash of its CPUID features (`HostCpuFingerprint`). */
export interface CpuFingerprint {
	readonly vendor: string;
	readonly family: number;
	readonly model: number;
	readonly featuresHash: string;
}

/**
 * What a microVM snapshot was made on, as its host said: its host's CPU and its runtime fingerprint (one of a host's
 * `runtimeFingerprints`). Its memory restores only onto a host with the same CPU and its runtime among the host's.
 * Absent from a backend or host that doesn't say.
 */
export interface SnapshotMadeOn {
	readonly cpu?: CpuFingerprint;
	readonly runtime?: string;
}

/** A CPU fingerprint as a host's details show it (`Host.cpuFingerprint`): `AuthenticAMD family 25 model 97, features sha256:0123456789abcdef`. */
export const cpuFingerprintText = (cpu: CpuFingerprint): string =>
	`${cpu.vendor} family ${cpu.family} model ${cpu.model}, features ${cpu.featuresHash}`;

/**
 * Whether a snapshot's memory, made on `made`, restores on a host as its details say it is (`Host.cpuFingerprint` and
 * `runtimeFingerprints`): the same CPU, its features known, and the snapshot's runtime among the host's. A snapshot or
 * host that doesn't say either matches nothing.
 */
export function memoryRestoresOn(
	host: { readonly cpuFingerprint?: string; readonly runtimeFingerprints?: readonly string[] } | undefined,
	made: SnapshotMadeOn,
): boolean {
	if (host?.cpuFingerprint === undefined || made.cpu === undefined || made.cpu.featuresHash === "") return false;
	if (made.runtime === undefined || made.runtime === "") return false;
	return (
		cpuFingerprintText(made.cpu) === host.cpuFingerprint && (host.runtimeFingerprints ?? []).includes(made.runtime)
	);
}

/** A template snapshot built: its opaque reference, the host holding it, its size, and what it was made on. */
export interface BuiltTemplate extends SnapshotMadeOn {
	readonly ref: string;
	readonly hostId: string;
	/** The image booted: a pulled base's ID, or a custom image's digest (a reference's resolved one, a build's image ID). */
	readonly imageDigest?: string;
	readonly sizeBytes: number;
	/** A custom image's root filesystem on its host, which a fresh boot there names (`SandboxTemplateBoot.rootfsKey`). */
	readonly rootfsKey?: string;
}

/**
 * Where a sandbox's outbound traffic may go, from its account's proxy settings and its environment's and its own grants,
 * as the backend applies them when it boots the machine (create, start, resume, fork), and on `BackendPolicyUpdates.egress`.
 */
export interface BackendEgress {
	readonly defaultAction: "allow" | "deny";
	readonly allow: readonly string[];
	readonly deny: readonly string[];
	/** Another proxy allowed requests go on to, with the headers (secret values) it's sent. */
	readonly upstream?: { readonly url: string; readonly headers: { readonly [name: string]: string } };
	/** Tell the upstream which sandbox and account each request came from, signed. */
	readonly attribution: boolean;
	/**
	 * Present only when the sandbox has protected variables: the hosts their bindings name (patterns, never a value),
	 * which the host's proxy intercepts with a CA of the sandbox's own, and the version of the sandbox's protected values,
	 * which the host fetches over its link to Kantel (`secrets.fetch`).
	 */
	readonly protected?: { readonly version: number; readonly intercept: readonly string[] };
	/** The environment's grants, then the sandbox's own, on top of `allow` and `deny`; deny wins. */
	readonly grants?: readonly BackendEgressGrant[];
	/**
	 * The sandbox's `egressRevision` when this was read: a backend that orders updates ignores one older than the egress
	 * the sandbox has.
	 */
	readonly revision?: number;
}

/** An egress grant as the host's proxy applies it; one with methods or paths makes its host intercepted too. */
export interface BackendEgressGrant {
	readonly action: "allow" | "deny";
	readonly host: string;
	readonly methods?: readonly string[];
	readonly paths?: readonly string[];
	/** The rule as the egress log names it, such as `deny DELETE api.github.com /repos/*`. */
	readonly rule: string;
}

/** Public metadata for a sandbox's host-side Git signing key (never holds private key material or passphrases). */
export interface BackendGitSigning {
	readonly format: computeSchema.GitSigningFormat;
	readonly keyId: string;
	readonly fingerprint: string;
	readonly publicKey: string;
	readonly version: number;
}

/** What a host's `signing.fetch` answers: held in host memory only. */
export interface ResolvedSigningKey {
	readonly version: number;
	readonly enabled: boolean;
	readonly format?: computeSchema.GitSigningFormat;
	readonly keyId?: string;
	readonly fingerprint?: string;
	readonly allowedEmails?: readonly string[];
	readonly privateKey?: string;
	readonly passphrase?: string;
}

/** One host-side Git signing decision reported by a host (`signing` event). */
export interface ReportedSigning {
	readonly at: number;
	readonly sandboxId: string;
	readonly allowed: boolean;
	readonly format?: string;
	readonly keyId?: string;
	readonly fingerprint?: string;
	readonly objectType?: string;
	readonly committer?: string;
	readonly object?: string;
	readonly reason?: string;
}

/** Where a machine was placed, and what it can do. */
export interface Placement {
	readonly hostId: string;
	/**
	 * The pool its host was in as the backend admitted it there: the one its spec kept it to (`SandboxSpec.poolId`), or
	 * for a spec that kept it to none, the one it landed in. The sandbox is recorded in it. Absent where the backend
	 * doesn't say (the stub, a host whose pool the registry doesn't know yet).
	 */
	readonly poolId?: string;
	readonly resources?: MachineResources;
	readonly capabilities: computeSchema.SandboxCapabilities;
	/**
	 * The base image version its root file system is: a host images version (`host-images-20261104.812`) for a sandbox
	 * on a host with image patching, or a container image's `sha256:` digest. Absent where the backend doesn't know (the
	 * stub, a host whose images aren't versioned), and the sandbox's record keeps what it had.
	 */
	readonly base?: string;
	/**
	 * With `base`: when the machine was put on it, by the backend's own clock (a host's root filesystem link time).
	 * The record keeps it, and a later report of the base replaces it only when it says a later time.
	 */
	readonly baseAt?: number;
	/**
	 * The status of each of the spec's or boot's mounts the backend handled, by path. A mount it doesn't answer for is
	 * `failed` ("this host can't mount …"). A later change (`pending` to `ready`) comes through
	 * `ComputeService.reportMounts`.
	 */
	readonly mounts?: readonly BackendMountStatus[];
	/** Its sticky disks' statuses, from a create that named some. */
	readonly stickyDisks?: readonly BackendStickyDiskStatus[];
	/**
	 * A create from a template snapshot that booted the template fresh instead, running its setup: its host no longer
	 * held the snapshot (or couldn't restore it), or had no room and another host booted it.
	 */
	readonly bootedFresh?: boolean;
	/**
	 * When a multi-runtime template create restored a host-specific snapshot (`SandboxTemplateBoot.hostSnapshots`) whose
	 * snapshot ID differs from the primary `snapshot`, the backend reports the snapshot ID that host actually restored.
	 */
	readonly templateSnapshotId?: string;
	/** Resolved base image provenance of `templateSnapshotId`, when restoring a secondary runtime snapshot. */
	readonly templateImage?: string;
	/**
	 * This boot started its machine from the disk, not from memory (a resume whose host had none of it left, say). Absent:
	 * it was restored, or ran already, or the backend doesn't say.
	 */
	readonly bootedCold?: boolean;
	/**
	 * When its machine was last booted from its disk, whichever boot did it, by `machineAt`'s clock: later than the run its
	 * record has (`machineAt`), what that run had in memory is gone. Absent where the backend doesn't say.
	 */
	readonly bootedAt?: number;
	/**
	 * With `mounts`: when the backend set them (its own clock, later with each change), which orders them against its
	 * later reports (`ComputeService.reportMounts`). Absent where the backend doesn't say.
	 */
	readonly mountsAt?: number;
	/**
	 * When the backend started the machine it answers for, by its own clock (a host's first health stamp for it, which only
	 * moves on): the record keeps it, so a later report of an exit can be told apart from an earlier machine's
	 * (`ComputeService.reportExit`). Absent where the backend doesn't say.
	 */
	readonly machineAt?: number;
	/**
	 * Its guest agent's health as its host reported it, for a machine that ran before this answer (a create settled from
	 * its host's report, `BackendSettling.create`): `unresponsive` with why, and its stamp (`healthAt`), which orders later reports.
	 * Absent: a fresh boot's, which answers.
	 */
	readonly reportedHealth?: {
		readonly unresponsive: boolean;
		readonly reason?: string;
		readonly healthAt?: number;
	};
	/**
	 * How its machine's start took its time on its host, by phase, without `totalMs` (the service measures that around
	 * the call). Absent where the backend doesn't say (the stub, an older host, an isolate).
	 */
	readonly startup?: Omit<computeSchema.SandboxStartup, "totalMs">;
}

/** How to boot a machine for a sandbox that has none. */
export interface BootOptions {
	/** The disk to boot from: the sandbox's newest snapshot. Absent, an empty disk. */
	readonly fromSnapshot?: string;
	readonly size?: computeSchema.SandboxSizeName;
	/**
	 * A microVM's vCPUs and memory as it now is: kept on a restart, absent once a restart names another size (then it is
	 * that size). A backend that can change a stopped machine's shape boots it as this.
	 */
	readonly shape?: BackendShape;
	readonly env: { readonly [name: string]: string };
	readonly eligibleHosts: readonly string[];
	readonly egress?: BackendEgress;
	/** Public metadata for the sandbox's host-side Git signing key. */
	readonly gitSigning?: BackendGitSigning;
	/** Explicitly clear any previous Git signing config on this boot when the sandbox has none. */
	readonly clearGitSigning?: boolean;
	/** Monotonic signing revision for ordering boots and clears on the host. */
	readonly signingVersion?: number;
	/** The sandbox's mounts, mounted again on the new machine. */
	readonly mounts?: readonly BackendMount[];
	/**
	 * The ports the sandbox's record still lists as exposed (kept through its stop): they reach the new machine as they
	 * were, with the same URL and token. Any other exposure of the sandbox ends as it boots. Absent: none is kept.
	 */
	readonly ports?: readonly number[];
	/**
	 * The revision of the sandbox's egress the boot carries, with no egress too: the boot states its egress (none is the
	 * host's default), and an update read before it is refused as older.
	 */
	readonly egressRevision?: number;
	/**
	 * On `start` only (a cold boot): move the sandbox onto its host's current base images first, keeping its own disk
	 * and dropping any memory it kept (image patching, `restartSandboxOnLatest`). A backend with no versioned images (the
	 * stub) ignores it, and so does a host without the `image-patching` feature.
	 */
	readonly rebase?: boolean;
	/**
	 * With `rebase`: the base version the rebase is to land on (the index's `stable`), which the machine refuses to boot
	 * onto any other. Absent, the host's current one.
	 */
	readonly rebaseTo?: string;
}

export interface KeepSnapshotOptions {
	/**
	 * Told what the new snapshot's bytes will be called, and on which host, before that host is asked for them: where it
	 * rejects, the host isn't asked. So whoever asks for them has them on record whatever becomes of the answer.
	 */
	readonly reserve?: (bytes: Pick<TakenSnapshot, "ref" | "hostId">) => Promise<void>;
}

export interface TakeSnapshotOptions extends KeepSnapshotOptions {
	/** Keep the sandbox's memory as well as its disk. Absent: the disk only. */
	readonly memory?: boolean;
}

/** A snapshot the backend took: its opaque reference and how large it is. */
export interface TakenSnapshot extends SnapshotMadeOn {
	readonly ref: string;
	/**
	 * The host it was taken on, which holds it first: where `ref` names no host (a saved snapshot's ID alone), the
	 * compute plane names that host's copy by it. Absent where the backend has no hosts (the stub).
	 */
	readonly hostId?: string;
	readonly sizeBytes: number;
	/** The base image version its root file system is, as `Placement.base`; absent where the backend doesn't know. */
	readonly base?: string;
	/** Whether it holds the sandbox's memory, which restores only into the machine it was taken of. Absent: no. */
	readonly memory?: boolean;
	/** Of a stop's: the sandbox keeps its memory, to resume, though this snapshot couldn't hold it too. */
	readonly memoryKept?: boolean;
	/**
	 * Where the backend says how its files are shared (a host with `snapshot-sizes`): what of `sizeBytes` is its own, and
	 * the files it shares with other snapshots, by the refs that hold them. The compute plane counts the shared files once
	 * (`attributeSnapshotBytes`), as it does on a refresh.
	 */
	readonly uniqueBytes?: number;
	readonly shared?: readonly SharedSnapshotBytes[];
}

/** The bytes of the files a set of snapshots (`refs`) all hold and no other does. */
export interface SharedSnapshotBytes {
	readonly refs: readonly string[];
	readonly bytes: number;
}

export interface ExecRequest {
	readonly command: string;
	/** Absolute. Default the sandbox user's home. */
	readonly cwd?: string;
	readonly env?: { readonly [name: string]: string };
	readonly stdin?: string;
	/** Kill it after this long; absent, no limit. */
	readonly timeoutMs?: number;
	/**
	 * Stops waiting for it when aborted. Whether the command itself stops too is the backend's: `killCommand` is what
	 * stops it, and a backend with one may leave a detached command running.
	 */
	readonly signal?: AbortSignal;
	/** The compute API's ID for it, which `killCommand` and `keptCommands` name it by. */
	readonly commandId?: string;
	/** The host the sandbox is on, where the backend routing the call has just read it: not looked up again. */
	readonly hostId?: string;
	/**
	 * Started to run in the background, so its end, not one call, is what `exec` waits for: it runs with no limit but
	 * `timeoutMs`, and `keptCommands.result` can fetch its result later, from any gateway, where the backend keeps it.
	 */
	readonly detached?: boolean;
	/**
	 * Run as root, not the sandbox's default user (`user` where its image has one): only Kantel's own commands, such as a
	 * GitHub runner pool's `beforeCommit`, never a caller's. A backend whose sandboxes run commands as root already
	 * may ignore it.
	 */
	readonly asRoot?: boolean;
	/**
	 * The run it was admitted to (`Placement.machineAt`). A backend that knows refuses it once the sandbox has been booted
	 * from its disk since: its record ends with the memory that boot replaced, so it must never run in the new one.
	 */
	readonly machineAt?: number;
}

/**
 * What a backend's `exec` of a detached command rejects with when its `signal` ended the wait while the command runs
 * on where `keptCommands.result` can fetch it: the compute API then leaves it `running`, for `getCommand` to fetch its end,
 * rather than recording a failure. Any other rejection is the command's end.
 */
export class DetachedWaitEnded extends Error {
	constructor() {
		super("Kantel stopped waiting for the command; it runs on, and its end can be fetched");
		this.name = "DetachedWaitEnded";
	}
}

export function isDetachedWaitEnded(error: unknown): boolean {
	return error instanceof Error && error.name === "DetachedWaitEnded";
}

export interface ExecResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
	/**
	 * Its backend cut a stream at its own cap, so `stdout` or `stderr` holds only the start of it: said even when what is
	 * left fits the compute API's own cap (a microVM's guest keeps 1 MiB of bytes, which is 1 MiB of characters too).
	 */
	readonly truncated?: boolean;
	/** In an isolate: it failed because it ran something an isolate doesn't have (`Command.needsMicrovm`). */
	readonly needsMicrovm?: {
		readonly command: string;
		readonly reason: string;
		/** Read from the shell's answer, not said by the isolate's runtime: a hint, never acted on (`autoUpgrade`). */
		readonly inferred?: true;
	};
	/** In an isolate: its runtime stopped it for using too much CPU time, memory or wall time. */
	readonly terminated?: "cpu" | "memory" | "wall";
	/**
	 * Made up by the backend, not where the command ran: its sandbox's host no longer knows it (it, or the sandbox,
	 * restarted), so its result is lost, as `stderr` says.
	 */
	readonly unknown?: true;
}

/** What `upgrade` answers: the microVM's placement, and how its files got there. */
export interface UpgradedPlacement extends Placement {
	/** `host`: the isolate's own host made the microVM and moved the files itself; `control-plane`: Kantel moved them. */
	readonly path: "host" | "control-plane";
	/** The files, links and directories moved, and the files' bytes. */
	readonly files: number;
	readonly bytes: number;
}

/**
 * A running command's output so far, as its backend keeps it: `BackendKeptCommands.result`'s answer while it runs, from a backend
 * that keeps it. Only ever more of the same output: what it keeps is the start of each stream, up to its cap.
 */
export interface CommandProgress {
	readonly running: true;
	readonly stdout: string;
	readonly stderr: string;
	/** The backend's cap cut a stream. */
	readonly truncated?: boolean;
}

export function isCommandProgress(answer: ExecResult | CommandProgress): answer is CommandProgress {
	return (answer as CommandProgress).running === true;
}

/**
 * A part of a command's stream as its sandbox keeps it: its bytes from `offset`, how much is kept now (`size`, which only
 * grows while the command runs), whether the command has ended, whether the stream went past `limit` (`truncated`),
 * and the most of a stream the sandbox keeps.
 */
export interface CommandOutputPart {
	readonly bytes: Uint8Array;
	/** Canonical standard base64 of `bytes`, when the backend already has it (e.g. a host RPC). */
	readonly base64?: string;
	readonly offset: number;
	readonly size: number;
	readonly ended: boolean;
	readonly truncated: boolean;
	readonly limit: number;
}

/** A file being read as a stream: its size, when known up front, and its bytes. */
export interface FileStream {
	readonly size?: number;
	readonly body: ReadableStream<Uint8Array>;
}

/** A part of a file: at most `length` bytes from `offset`. */
export interface FileRange {
	readonly offset: number;
	readonly length: number;
}

/** What a read answers: the bytes read, and the whole file's size. */
export interface FileRead {
	readonly bytes: Uint8Array;
	/** Canonical standard base64 of `bytes`, when the backend already has it (e.g. a host RPC). */
	readonly base64?: string;
	readonly size: number;
}

/** One entry of a directory. */
export interface BackendFileEntry {
	readonly name: string;
	/** Absolute. */
	readonly path: string;
	readonly kind: "file" | "directory" | "symlink";
	readonly size: number;
	readonly modifiedAt?: number;
	/**
	 * A fenced write (an environment set-up's) the host dropped, because a newer set-up's write of the same path had
	 * landed: nothing was written, and the path holds the newer content.
	 */
	readonly fenced?: boolean;
}

/**
 * The part of a folder a list is asked for: at most `limit` entries, by name in the order of its bytes, from the first
 * past `after` (a name's bytes in base64, whether or not that file is still there).
 */
export interface FilesPage {
	readonly limit: number;
	readonly after?: string;
}

/**
 * A folder's entries. `paged`: they are the `FilesPage` asked for, and `next` is the `after` of the one that follows,
 * absent from the last. Without it they are the whole folder, for the caller to cut (`filesPage`).
 */
export interface BackendFileList {
	readonly entries: readonly BackendFileEntry[];
	readonly paged?: boolean;
	readonly next?: string;
}

/** One of a running sandbox's processes, as its machine measured it over a short sample. */
export interface BackendProcess {
	readonly pid: number;
	/** Its command line, its arguments joined by spaces, or `[name]` where it has none (a kernel thread). */
	readonly command: string;
	/** Its CPU, as a share of one vCPU in percent: 150 is one and a half. */
	readonly cpuPercent: number;
	/** Its resident memory, in bytes. */
	readonly memoryBytes: number;
}

/** A running sandbox's busiest processes, by CPU, most first, and how many it has. */
export interface BackendProcessList {
	readonly processes: readonly BackendProcess[];
	readonly total: number;
}

export interface SshGrant {
	readonly host: string;
	readonly port: number;
	readonly user: string;
	readonly privateKey?: string;
	readonly hostKeyFingerprint?: string;
	/** The command that connects, when it isn't `ssh -p {port} {user}@{host}` (a ProxyCommand through a tunnel). */
	readonly command?: string;
	/** A WebSocket URL carrying the sandbox's sshd as binary frames, when SSH goes through a tunnel, not a gateway. */
	readonly proxyUrl?: string;
}

export type { BackendUsageReport };

/** A CPU and memory reading of one running sandbox. */
export interface UsageSample {
	/** CPU utilisation, 0 to 1. */
	readonly cpu: number;
	readonly memoryBytes: number;
}

/**
 * Where sandboxes run. `@kantel/hosts` implements it over the hosts that joined; `createStubBackend` implements it in
 * memory. Paths are absolute (the control plane resolves relative ones against the user's home).
 */
/** The `hostNotConnected` refusals made in this process, which are known to come before the call did anything. */
const refusedBeforeMachine = new WeakSet<KantelError>();

/**
 * A call that needs a sandbox's machine while its host isn't connected (`Sandbox.hostReachable` false), refused before it
 * did anything. The host isn't named: a sandbox on a shared host doesn't show its host.
 */
export function hostNotConnected(): KantelError {
	const error = new KantelError(
		"unavailable",
		"The sandbox's host isn't connected to Kantel, so the sandbox can't be reached now; try again once the host reconnects",
	);
	refusedBeforeMachine.add(error);
	return error;
}

/**
 * Whether `error` is a `hostNotConnected` refusal, made before the call did anything, so an Idempotency-Key it held is
 * freed for a retry once the host is back. Any other `unavailable` (a host's own, a call cut off part way) may follow an
 * effect, and keeps the key.
 */
export function refusedBeforeTheMachine(error: unknown): boolean {
	return error instanceof KantelError && refusedBeforeMachine.has(error);
}

/** What is known of the gateway making a create or fork (`BackendSettling.create`). */
export interface CreateGateway {
	/** When it last said it was at it. */
	readonly lastAt: number;
	/** Whether it has gone quiet since, so a host that hasn't said is asked: nothing more is on its way there. */
	readonly gone: boolean;
}

/** What a destroy is told of the sandbox besides its ID. */
export interface DestroyOptions {
	/**
	 * Only the machine this create (or fork) attempt made (`SandboxSpec.attempt`): one of another attempt, which may be
	 * under way now, is left, and so is a sandbox with none.
	 */
	readonly attempt?: number;
	/**
	 * The host its record says it is on. A backend with no placement for it (one its host deleted and forgot, whose
	 * delete's answer was lost) settles it by that host: written off when the host is revoked or gone, deleted there when
	 * the host answers, and refused while the host can't be reached, so a disk that may still be there isn't forgotten.
	 */
	readonly hostId?: string;
	/** The sandbox's as the delete is made: one that comes after a later boot is refused (`conflict`), as a stop is. */
	readonly egressRevision?: number;
}

/**
 * A sandbox placed on a host (`BackendScheduler.sandboxesOn`, `fence`), and the create attempt it was admitted for
 * (`SandboxSpec`'s attempt, its record's `lifecycle`): absent for a placement that names none (a fork, or one from
 * before attempts were kept).
 */
export interface HostSandboxRef {
	readonly sandboxId: string;
	readonly attempt?: number;
}

/** What became of a create or a boot whose answer, or whose gateway, was lost: what its host says, never guessed. */
export interface BackendSettling {
	/**
	 * The outcome of create (or fork) attempt `attempt` (`SandboxSpec.attempt`), from what its host has reported since
	 * about that attempt (its hello's sandboxes once it reconnects, or an event), never from word on another. `lost` only
	 * from what was said after `gateway.lastAt`, and only once nothing the gateway asked before then can still make it.
	 * Rejects while the host it is on can't be asked.
	 */
	create(sandboxId: string, attempt: number, gateway: CreateGateway): Promise<CreateOutcome>;
	/**
	 * What became of a placed sandbox's start, resume or recovery, from what its host says of the machine now
	 * (`sandbox.get`). Rejects while its host can't be asked (away, or not answering).
	 */
	start(sandboxId: string): Promise<StartOutcome>;
}

/** Moving a microVM to another host in its pool. */
export interface BackendMoves {
	/**
	 * Moves a microVM (`POST /sandboxes/{id}/move`), with its ID, disk and sticky disks' copies, and starts it there as
	 * `spec` boots it, cold, on its disk: answers its placement there, running. A running one (`spec.running`) is copied as
	 * it runs, then stopped and copied again. The sandbox is on its old host until it runs on its new one; a failure before
	 * then leaves it where it was (stopped, once it was stopped for the move). `upgradeOutcomeUnknown` when that isn't
	 * known (`settle` says). Sent again with the same `operationId`, it goes on with the first.
	 */
	move(sandboxId: string, spec: MoveSpec, operationId: string): Promise<Placement>;
	/**
	 * The outcome of move `operationId`, for one whose answer was lost: done once it switched, else rolled back so that
	 * it can't land later. Rejects `unavailable` while it can't be told.
	 */
	settle(sandboxId: string, operationId: string): Promise<MoveOutcome>;
	/**
	 * A move's dry run: each host a move of the sandbox may take it to now, with what it does with its memory and the
	 * pause it takes. Undefined where that can't be said.
	 */
	plan(sandboxId: string, spec: MovePlanSpec): Promise<readonly MoveOption[] | undefined>;
}

/** Where the backend's scheduler has placed sandboxes, and the fencing of those on a host that is lost. */
export interface BackendScheduler {
	/**
	 * The host a sandbox is placed on now, even while it is being booted there: what a host's fetch of a starting sandbox's
	 * protected values, signing key, env and mounts' sources is checked against (`isServedBy`).
	 */
	placedOn(sandboxId: string): Promise<string | undefined>;
	/** Whether it has a sandbox placed on the host, one being made there included: what a move to another pool waits for. */
	holds(hostId: string): Promise<boolean>;
	/**
	 * The sandboxes it has placed on a host, what `fence` may cover there: among them one whose create or fork was
	 * admitted there but whose answer was never seen, which its record doesn't place on any host yet. Not one moving, nor
	 * one its host said it no longer had (unless fenced).
	 */
	sandboxesOn(hostId: string): Promise<readonly HostSandboxRef[]>;
	/**
	 * Fences a lost host's sandboxes (`ComputeServiceOptions.hostLostAfterMs`): each of `sandboxIds` it has placed on
	 * `hostId` is kept there as lost, and the host deletes it when it connects again, before it is used. Resolves once that
	 * is recorded, with those fenced (now or before). Only while the host hasn't been seen since `seenAt`, the `lastSeenAt`
	 * it was judged lost by (`BackendHost.lastSeenAt`; absent, never seen), judged in the fence's own write: refused
	 * (`conflict`) once it has, as it does when it connects, so a fence for a loss its host came back from never lands, even
	 * one under way as it did.
	 */
	fence(hostId: string, sandboxIds: readonly string[], seenAt: number | undefined): Promise<readonly HostSandboxRef[]>;
	/**
	 * Where a lost host's fence holds a sandbox's placement: that host and the attempt it was admitted for. Undefined when
	 * none does.
	 */
	fencedOn(sandboxId: string): Promise<(HostSandboxRef & { readonly hostId: string }) | undefined>;
}

/** What hosts that joined are told and asked. */
export interface BackendJoinedHosts {
	/** The super-admin renamed, relabelled, drained or moved a host to another pool. */
	update(
		hostId: string,
		change: {
			readonly name?: string;
			readonly labels?: { readonly [key: string]: string };
			readonly draining?: boolean;
			/** The drain's or undrain's place in order (`StoredHost.drainEpoch`): an older one than the registry's is passed over. */
			readonly drainEpoch?: number;
			readonly poolId?: string;
		},
	): Promise<void>;
	/** The super-admin revoked a host: refuse its credential and drop its connection. */
	revoke(hostId: string): Promise<void>;
	/**
	 * Asks a connected host to update its host agent to `latestVersion`, answering once it has the new one in place,
	 * with the version it's moving to.
	 */
	updateAgent(hostId: string): Promise<{ readonly version: string }>;
	/**
	 * Reads Kantel's latest kantel-host release again now, so hosts behind it show `updateAvailable` at once; at most
	 * once every 30 seconds (`checked` false within it).
	 */
	checkUpdates(): Promise<{ readonly checked: boolean; readonly latestVersion?: string }>;
}

/** Hosts of a pool fetching what each other's disks hold. */
export interface BackendDiskSync {
	/**
	 * Has a host fetch a version of a disk store object from the hosts that hold it (`disk.fetch`), with where it is and a
	 * grant naming the host; resolves once the fetch has started. `not_supported` for a host that doesn't fetch from its
	 * peers.
	 */
	fetch(hostId: string, fetch: BackendDiskFetch): Promise<void>;
	/**
	 * A pool's sync was set, on or off (changed, or set again by a call that retries one whose telling failed). The hosts
	 * in it that run the pool's mesh are brought into it or taken out (`ComputeService.poolSync` says which pools have
	 * sync on).
	 */
	poolChanged(poolId: string, change: { readonly sync: boolean }): Promise<void>;
	/**
	 * The control plane's grant keys changed (`ComputeService.grantKeys`): a rotation, or a key that couldn't be opened
	 * replaced. Connected hosts are sent them.
	 */
	grantKeysChanged(): Promise<void>;
}

/** What a running sandbox may reach and sign with, changed while it runs. */
export interface BackendPolicyUpdates {
	/**
	 * The account's proxy settings, or the sandbox's grants, changed: apply them (undefined when there are none now). It
	 * resolves once the sandbox's guest trusts the certificates they need too. `taken` is called before that, once they are
	 * in force, by a host that can say so, which then sees to the guest itself, though this fails.
	 */
	egress(sandboxId: string, egress: BackendEgress | undefined, revision?: number, taken?: () => void): Promise<void>;
	/**
	 * The sandbox's protected values changed (a rotation, a binding edit, a variable added or removed): the host drops
	 * what it holds of them, and fetches them again on the sandbox's next request.
	 */
	secrets(sandboxId: string, version: number): Promise<void>;
	/**
	 * The sandbox's host-side Git signing key changed (set, rotated, updated, detached or removed): the host drops its
	 * cached private key, enforces the version floor and updates a running microVM's signing config. `taken` is called, by
	 * a host that can say so, once only that last is left.
	 */
	signing(sandboxId: string, signing: BackendGitSigning | null, version: number, taken?: () => void): Promise<void>;
}

/** What sandboxes keep of the commands they ran, whichever gateway started them. */
export interface BackendKeptCommands {
	/**
	 * A detached command's result once it has ended; while it runs, its output so far (`CommandProgress`) where the
	 * backend keeps it, else `undefined`; `not_found` once the backend no longer knows it. `not_supported`: its result is
	 * only what its `exec` answers. With `waitMs`, a running command's answer is held up to that long for it to end, where
	 * the backend can, and `onOutput` is told meanwhile how many bytes of each stream there are to read, at once and as
	 * they grow: not called where the backend can't say. `signal` ends the wait for the answer.
	 */
	result(
		sandboxId: string,
		commandId: string,
		how?: {
			readonly waitMs?: number;
			readonly signal?: AbortSignal;
			readonly onOutput?: (sizes: { readonly stdout: number; readonly stderr: number }) => void;
			/** As `ExecRequest.hostId`. */
			readonly hostId?: string;
		},
	): Promise<ExecResult | CommandProgress | undefined>;
	/**
	 * At most `range.length` bytes of a command's stream from `range.offset`, as its sandbox keeps it, past what its
	 * result holds. `not_supported` where the sandbox keeps none (an isolate, a host or guest agent too old), and
	 * `not_found` for a command whose output it doesn't keep. `signal` ends the wait for the answer.
	 */
	output(
		sandboxId: string,
		commandId: string,
		stream: "stdout" | "stderr",
		range: FileRange,
		signal?: AbortSignal,
	): Promise<CommandOutputPart>;
}

/** Files streamed in and out of sandboxes, whatever their size (signed file URLs, archives). */
export interface BackendFileStreams {
	/** Whether a sandbox's files can be streamed, as it is placed now. */
	available(sandboxId: string): Promise<boolean>;
	/** Streams a file out of a running sandbox. `not_supported` where the sandbox's host can't. */
	read(sandboxId: string, path: string): Promise<FileStream>;
	/** The size of a file `read` would stream now, opening no stream; rejects where that would. */
	size(sandboxId: string, path: string): Promise<number>;
	/**
	 * Streams `body` into a file, making its directories, replacing what was there only once the whole body has arrived.
	 * `not_supported`, with none of `body` read, where the sandbox's host can't. Once `signal` aborts it rejects
	 * (`aborted`), whatever it was waiting for, and what was there stays. One that stops moving is ended the same
	 * (`unavailable`).
	 */
	write(
		sandboxId: string,
		path: string,
		body: ReadableStream<Uint8Array>,
		mode?: number,
		signal?: AbortSignal,
	): Promise<{ readonly size: number }>;
	/**
	 * Extracts the tar at `archive` (written there by `write`, already checked: see `TarCheck`) into the directory
	 * `target`, making it, then deletes the tar. The sandbox's own programs, shell and environment have no part in it, so a
	 * caller with only `files` runs nothing in the sandbox (`PUT /sandboxes/{id}/files/archive`). `not_supported` where the
	 * sandbox's host can't.
	 */
	extractArchive(sandboxId: string, archive: string, target: string): Promise<void>;
}

/** A large file written in parts, each sent again alone should it fail. `not_supported` where the host or image can't. */
export interface BackendFileParts {
	/**
	 * Writes `body` at `offset` into the staged file of upload `upload` of `path`, making its directories; nothing is at
	 * `path` until `complete`. Answers the bytes written. `signal` aborts once its sender has gone.
	 */
	write(
		sandboxId: string,
		path: string,
		upload: string,
		offset: number,
		body: ReadableStream<Uint8Array>,
		signal?: AbortSignal,
	): Promise<{ readonly size: number }>;
	/**
	 * Moves upload `upload`'s staged file over `path` once it is `size` bytes with SHA-256 `sha256` (hex), with `mode`
	 * (default 0o644), owned by the sandbox's user. A failed check is `invalid` and discards the upload; one unknown is
	 * `conflict`, unless `path` already has that size and SHA-256 (a repeat).
	 */
	complete(
		sandboxId: string,
		path: string,
		upload: string,
		size: number,
		sha256: string,
		mode?: number,
	): Promise<BackendFileEntry>;
	/** Discards upload `upload` of `path`; one unknown is fine. */
	abort(sandboxId: string, path: string, upload: string): Promise<void>;
}

/**
 * What every backend does, then what one may: each of those whole, absent where the backend can't do it, so its callers
 * ask once.
 */
export interface SandboxBackend {
	/** The types, sizes and hosts available now. */
	capabilities(): Promise<BackendCapabilities>;
	/**
	 * Whether one of its hosts is connected now (a sandbox's `hostReachable`); undefined for a host it doesn't have. Asked
	 * for the sandboxes of every answer, so a connected host is answered without a read.
	 */
	hostConnected(hostId: string): Promise<boolean | undefined>;
	/**
	 * Whether one of its hosts is connected, waiting a few seconds for one whose connection has just dropped: hosts are
	 * back in moments, and a call that needs one waits rather than fail.
	 */
	hostReached(hostId: string): Promise<boolean>;
	/**
	 * Places and boots a new machine. `createOutcomeUnknown` when its host was sent it and didn't answer
	 * (`settling` says what came of it).
	 */
	create(spec: SandboxSpec): Promise<Placement>;
	/**
	 * Boots a stopped, paused or errored sandbox fresh from a disk snapshot; a paused one's memory is let go. One that
	 * fails after letting go of it rejects with `bootDroppedMemory`'s error; any other failure kept it. One its host was
	 * sent and never answered rejects with `startOutcomeUnknown`'s: `settling` says what came of it. `resume` and
	 * `recover` reject with both as this does.
	 */
	start(sandboxId: string, options: BootOptions): Promise<Placement>;
	/**
	 * Image patching: whether a `start` with `rebase` (and `rebaseTo`) can land now, checked before a running sandbox is
	 * stopped for it. Rejects when it can't: the machine its disk is on isn't among `eligibleHosts`, doesn't patch
	 * images (`not_supported`), or isn't on `rebaseTo` yet (`unavailable`); never where a backend has no versioned images
	 * (a rebase there is a plain start). Answers whether the machine is running there, where its host says: a sandbox
	 * recorded as `error` may still be, and is stopped before the rebase's cold boot.
	 */
	prepareRebase(
		sandboxId: string,
		options: { readonly eligibleHosts: readonly string[]; readonly rebaseTo?: string },
	): Promise<{ readonly running?: boolean } | undefined>;
	/**
	 * Saves the disk as a snapshot and lets the machine go, or with `keepMemory` pauses it, keeping its memory too
	 * (`not_supported` where the type can't pause). Answers the disk snapshot taken. With `waitForHost`, a stop whose
	 * machine's host is away (not connected, or gone while it waited) waits a while for it to be back and is sent again,
	 * rather than failing `unavailable` at once. `egressRevision` is the sandbox's as the stop was begun: each boot has a
	 * later one, so a backend that orders them refuses (`conflict`) a stop that comes after the run it was for. One that
	 * fails with its machine down says so (`stopLeft`).
	 */
	stop(
		sandboxId: string,
		options: { readonly keepMemory: boolean; readonly waitForHost?: boolean; readonly egressRevision?: number },
	): Promise<TakenSnapshot>;
	/** Carries a paused sandbox on from its memory, or boots a stopped one from `fromSnapshot`. */
	resume(sandboxId: string, options: BootOptions): Promise<Placement>;
	/**
	 * Makes one new machine per target, each a copy of the source's snapshot `snapshot`, or of its live disk when absent
	 * (the source must be running then).
	 */
	fork(
		source: { readonly sandboxId: string; readonly snapshot?: string },
		targets: readonly SandboxSpec[],
	): Promise<Placement[]>;
	/** Restarts a sandbox's machine on its disk as it is (or on `fromSnapshot` when the disk is gone); memory is lost. */
	recover(sandboxId: string, options: BootOptions): Promise<Placement>;
	/**
	 * Lets the machine go for good; its snapshots are deleted separately. `options.hostId` is the host its record says
	 * it is on: a backend that no longer has it placed there settles it by that host (`DestroyOptions`).
	 */
	destroy(sandboxId: string, options?: DestroyOptions): Promise<void>;
	/**
	 * Makes an isolate a microVM with the same ID (`POST /sandboxes/{id}/upgrade`): a machine made as a create of `spec`
	 * (type `microvm`) would make it, running, with the isolate's `/workspace` in `UPGRADE_WORKSPACE` and `/workspace` a
	 * link to it; the isolate is let go only once the microVM runs with them. A stopped isolate's files are what it
	 * stopped with (`spec.fromSnapshot`, its stop's snapshot, where the backend keeps them there). Its own host does it
	 * where it can (`ISOLATE_UPGRADE_FEATURE`, in `spec.eligibleHosts`, with room); else the microVM goes on another host
	 * and the files are moved to it, up to `UPGRADE_MOVE_LIMITS`, the isolate held still meanwhile
	 * (`ISOLATE_FREEZE_FEATURE`). Rejects, with the isolate as it was, when the microVM can't be made or the files can't
	 * be moved; `upgradeOutcomeUnknown` when that isn't known (`settleUpgrade` says). Sent again with the same
	 * `operationId`, it answers the first's outcome. From a snapshot (`spec.intoSnapshot`) the microVM goes on the
	 * snapshot's host, as a create from it does: its own host when that holds it, else that host with the files moved
	 * there.
	 */
	upgrade(sandboxId: string, spec: UpgradeSpec, operationId: string): Promise<UpgradedPlacement>;
	/**
	 * The outcome of upgrade `operationId` (`upgrade`'s third argument), for one whose answer was lost: once one under
	 * way has ended, done with its microVM, or failed, rolled back (any microVM made for it deleted, the isolate as it
	 * was) so that it can't land later. Each upgrade is done at most once by its ID. Rejects `unavailable` while it can't
	 * be told (the host away).
	 */
	settleUpgrade(sandboxId: string, operationId: string): Promise<UpgradeOutcome>;
	/** Runs a command line and answers when it ends, or at its timeout. */
	exec(sandboxId: string, request: ExecRequest): Promise<ExecResult>;
	/**
	 * Kills a running command by its `ExecRequest.commandId`, and what it started. It throws `not_supported` where the
	 * sandbox can't stop a command (a host too old).
	 */
	killCommand(sandboxId: string, commandId: string): Promise<void>;
	/** Reads a file, or with a range, at most `range.length` bytes of it from `range.offset`. */
	readFile(sandboxId: string, path: string, range?: FileRange): Promise<FileRead>;
	/** Writes a file, making its directories, replacing what was there. */
	writeFile(
		sandboxId: string,
		path: string,
		content: Uint8Array,
		mode?: number,
		/**
		 * `fence`: an environment set-up's (`StoredSandbox.provisionFence`); a host drops a write below one it has taken.
		 * `base64`: canonical standard base64 of `content` already validated by the caller, so a host backend can pass it
		 * straight through without re-encoding.
		 */
		options?: { readonly fence?: number; readonly base64?: string },
	): Promise<BackendFileEntry>;
	/** Deletes a file, or a directory and everything in it. */
	deleteFile(sandboxId: string, path: string): Promise<void>;
	/** A folder's entries: `page` of them, or all, which a backend may answer whatever it is asked. */
	listFiles(sandboxId: string, path: string, page?: FilesPage): Promise<BackendFileList>;
	/**
	 * Takes a snapshot of a running sandbox's disk without stopping it, and its memory too with `memory` where the
	 * backend can keep it (`TakenSnapshot.memory` says whether it did).
	 */
	takeSnapshot(sandboxId: string, options?: TakeSnapshotOptions): Promise<TakenSnapshot>;
	/**
	 * Keeps what a snapshot holds (`ref`, an automatic one: a stop's or a history entry) as a snapshot of its own, under
	 * a new ref, without taking it again: a saved snapshot of a stopped sandbox. The new ref's bytes outlast whatever the
	 * backend does with automatic snapshots (a host prunes them, and removes them with their sandbox), and deleting
	 * either ref leaves the other. `ref` stays as it was. The answer's `memory` is whether the new ref holds memory (an
	 * older automatic snapshot may have lost its own); absent, as `ref` does. It throws `not_found` once `ref`'s bytes are
	 * gone. Answering `undefined` (a host too old to keep a copy): the saved snapshot shares its source's ref, as before
	 * there were copies, and goes when the host drops the source's bytes; nothing is reserved for it.
	 */
	keepSnapshot(ref: string, options?: KeepSnapshotOptions): Promise<TakenSnapshot | undefined>;
	/**
	 * The full size of each snapshot on a host now (all its files, shared ones included), by ref: what the periodic
	 * refresh reads (`snapshot.list`), asked for when a host's limit on saved bytes must count a save recorded before
	 * full sizes were (`savedBytesOver`). `undefined` when the host doesn't measure its snapshots, whose recorded sizes
	 * then count no file for one holder only. Throws when the host can't answer.
	 */
	snapshotSizes(hostId: string): Promise<ReadonlyMap<string, number> | undefined>;
	/** As `listFiles`, in a snapshot. */
	listSnapshotFiles(ref: string, path: string, page?: FilesPage): Promise<BackendFileList>;
	readSnapshotFile(ref: string, path: string): Promise<Uint8Array>;
	deleteSnapshot(ref: string): Promise<void>;
	/**
	 * Gives a port its URL through the host's tunnel. Unless public, the URL carries a token, shown only in this answer.
	 * `grantee` (in this and the `open*` calls) names who asked, as `encodeGrantee` writes it, so a relay can end the
	 * access once theirs ends (`ComputeService.stillAllowed`). `ifAbsent`: only when the port isn't exposed already; one
	 * that is stays as it is (its access, token and grantee) and the call is refused (`conflict`), as a fork copying its
	 * source's ports asks, so it never replaces one exposed by hand meanwhile.
	 */
	exposePort(
		sandboxId: string,
		port: number,
		options: {
			readonly public: boolean;
			readonly subdomain: string;
			readonly grantee?: string;
			readonly ifAbsent?: boolean;
		},
	): Promise<{ readonly url: string }>;
	hidePort(sandboxId: string, port: number): Promise<void>;
	openSsh(
		sandboxId: string,
		options: { readonly publicKey?: string; readonly ttlMinutes: number; readonly grantee?: string },
	): Promise<SshGrant>;
	openDesktop(
		sandboxId: string,
		options: { readonly viewOnly: boolean; readonly ttlMinutes: number; readonly grantee?: string },
	): Promise<{ readonly url: string; readonly embedUrl: string }>;
	/**
	 * The browser's live view and CDP URLs. `url` shows the browser alone, apart from the desktop, where the sandbox's
	 * machine runs it on a surface of its own, as the backend finds it on that machine now (a report kept from another
	 * boot of its image can be stale); else the desktop it runs on. The answer's `surface` says which (absent: `desktop`).
	 */
	openBrowser(
		sandboxId: string,
		options: { readonly viewOnly: boolean; readonly ttlMinutes: number; readonly grantee?: string },
	): Promise<{ readonly url: string; readonly cdpUrl: string; readonly surface?: "browser" | "desktop" }>;
	/**
	 * A CPU and memory reading of a running sandbox, read when asked: the fallback for a host that doesn't send its
	 * readings (`ComputeService.recordUsage`) yet.
	 */
	usage(sandboxId: string): Promise<UsageSample>;
	/**
	 * The sandbox's env changed (an environment attached or detached): the host keeps the new one, and a running
	 * microVM's guest rewrites its env file so new shells see it. A host too old for it does nothing: the sandbox gets it
	 * when it next boots. `taken` is called, where the host says so before its answer, once only the guest is left.
	 */
	updateEnv(sandboxId: string, env: { readonly [name: string]: string }, taken?: () => void): Promise<void>;
	/** The runtime of each host that can build and boot template snapshots, one entry a host. */
	templateRuntimes(): Promise<TemplateRuntime[]>;
	/**
	 * Builds a template snapshot on `spec.hostId`; rejects with why when the build or its setup fails, and `exhausted`
	 * when the host has no room for the build now (it is tried again later).
	 */
	buildTemplate(spec: TemplateBuildSpec): Promise<BuiltTemplate>;
	/**
	 * Deletes a template snapshot's bytes from its host, resolving once they are gone, or were never there. Never a user
	 * snapshot's (`deleteSnapshot`).
	 */
	deleteTemplateSnapshot(bytes: TemplateSnapshotBytes): Promise<void>;
	/** Makes a running sandbox's copy of a sticky disk the disk's `version`, on its host (`sticky.commit`). */
	commitStickyDisk(sandboxId: string, diskId: string, version: string): Promise<CommittedStickyDisk>;
	/**
	 * Deletes a sticky disk's versions from every connected host that runs sticky disks; idempotent. Answers the hosts
	 * that may hold some still: those away, and those the delete failed on. One revoked is never asked nor named.
	 */
	deleteStickyDisk(diskId: string): Promise<readonly string[]>;
	/** What each connected host last reported holding of sticky disks. The catalogue keeps every version of one not here. */
	stickyHoldings(): Promise<readonly BackendStickyHoldings[]>;
	/** Absent: creates and boots are always answered (the stub), and one left starting stays as it is. */
	readonly settling?: BackendSettling;
	/** Absent: sandboxes don't move here (`not_supported`). */
	readonly moves?: BackendMoves;
	/** Absent: it has one host, always there, which is never lost (the stub). */
	readonly scheduler?: BackendScheduler;
	/** Absent: no host joins it (the stub), so there is nothing to tell one, and none is updated from here. */
	readonly joinedHosts?: BackendJoinedHosts;
	/** Absent: hosts don't sync. */
	readonly diskSync?: BackendDiskSync;
	/** Absent: a sandbox has what it was booted with until it next boots, and nothing holds its protected values. */
	readonly policyUpdates?: BackendPolicyUpdates;
	/** Absent: a command's result and output are what its `exec` answers, and no more. */
	readonly keptCommands?: BackendKeptCommands;
	/** Absent: files aren't streamed, nor archives extracted. */
	readonly fileStreams?: BackendFileStreams;
	/** Absent: files aren't written in parts. */
	readonly fileParts?: BackendFileParts;
	/**
	 * A running sandbox's `limit` busiest processes. It throws `not_supported` where the sandbox can't list them (an
	 * isolate, a host or guest agent too old). Absent: no sandbox of the backend's lists them.
	 */
	processes?(sandboxId: string, limit: number): Promise<BackendProcessList>;
	/**
	 * Brings a running sandbox's bucket mounts up to date with their buckets: it resolves only once each one at `path`
	 * (every bucket mount without it) shows the sandbox a listing that began after the call, with each mount's status
	 * then. A listing that fails, or a sandbox that doesn't take it, throws `unavailable` naming the mount; a bundle at
	 * `path` is `invalid`, and a host that can't promise any of that `not_supported`. Absent: no sandbox of the
	 * backend's can.
	 */
	refreshMounts?(sandboxId: string, path?: string): Promise<BackendMountRefresh[]>;
	/**
	 * The ticks a backend with no host to send them makes itself (the stub): one report per host for each tick after
	 * `since` up to `until`, oldest first, as a host would have sent them. Absent: its hosts send their own.
	 */
	usageReports?(since: number, until: number): Promise<BackendUsageReport[]>;
}
