/**
 * The hosts: what each is and can do, the shapes it gives, which sandboxes are placed on it, and what it is told.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { SharedSnapshotBytes } from "./snapshots.ts";

/**
 * A sandbox's vCPUs (0 for an isolate, which shares its account's VM's CPU) and memory, as asked for, and a microVM's
 * disk where one was asked for (or kept, from its snapshot or source). Absent: its host gives the disk the shape has.
 */
export interface BackendShape {
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb?: number;
}

/** A size a deployment offers for microVMs, and the resources it stands for. */
export interface BackendSize {
	readonly name: computeSchema.SandboxSizeName;
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb: number;
}

/** A machine's vCPUs, memory and disk, as its host gave them. */
export interface MachineResources {
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb: number;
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

/**
 * A sandbox placed on a host (`BackendScheduler.sandboxesOn`, `fence`), and the create attempt it was admitted for
 * (`SandboxSpec`'s attempt, its record's `lifecycle`): absent for a placement that names none (a fork, or one from
 * before attempts were kept).
 */
export interface HostSandboxRef {
	readonly sandboxId: string;
	readonly attempt?: number;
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
	 * The IDs of sandboxes currently placed on, moving to, or upgrading to `hostId` (excluding lost, deleted, and
	 * post-move cleanup leftovers): what `strandOn` uses to avoid scanning every starting sandbox across accounts, and
	 * whose presence tells `holdsSandboxes` that `holds(hostId)` already checked every active placement on `hostId`.
	 */
	placedIdsOn?(hostId: string): Promise<readonly string[]>;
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
