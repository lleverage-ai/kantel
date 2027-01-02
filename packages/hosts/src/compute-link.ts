/**
 * What hosts and placement ask of the compute plane, which owns the sandboxes' records: the link it gives the hosts
 * service once it is made (`HostsService.useCompute`).
 */
import type {
	HostBucketSource,
	HostCapacity,
	HostDiskLocateParams,
	HostDiskLocateResult,
	HostEgressRecord,
	HostEnvAnswer,
	HostGrantKey,
	HostImageChannel,
	HostMountStatus,
	HostSandboxUsage,
	HostSecrets,
	HostSigningKey,
	HostSigningRecord,
	HostStickyHolding,
	HostUsageReport,
	SANDBOX_MEMORY_KIND,
} from "./protocol.ts";

/** The compute plane, once linked: it is made after the hosts service, so each use reads `link` afresh. */
export interface LinkedCompute {
	readonly link?: HostComputeLink;
}

/**
 * What hosts ask of the compute plane over their link, which owns the sandboxes' records: their protected values, and
 * keeping their egress logs. Each is given the host the connection was checked against.
 */
export interface HostComputeLink {
	/**
	 * A sandbox's protected values, with its upstream's credentials where `upstream` asks for them, or `undefined` unless
	 * the sandbox is on `hostId`.
	 */
	secrets(hostId: string, sandboxId: string, options: { readonly upstream: boolean }): Promise<HostSecrets | undefined>;
	/** A sandbox's env as the compute plane has it now, or `undefined` unless the sandbox is on `hostId`. */
	env?(hostId: string, sandboxId: string): Promise<HostEnvAnswer | undefined>;
	/** A sandbox's Git signing key for host memory only, or `undefined` unless the sandbox is on `hostId`. */
	signing?(hostId: string, sandboxId: string): Promise<HostSigningKey | undefined>;
	recordEgress(hostId: string, records: readonly HostEgressRecord[]): Promise<void>;
	recordSigning?(hostId: string, records: readonly HostSigningRecord[]): Promise<void>;
	/**
	 * Fills in the bases a host reports for its own sandboxes (`HostSandbox.base`, image patching: its hello and events)
	 * and snapshots (its snapshot list, read once a connection), so what was made before it versioned its images shows
	 * its base without another boot (`ComputeService.recordBases`). A snapshot is named by its ref (`snapshotRef`:
	 * `<hostId>/<id>`, or a saved snapshot's ID alone).
	 */
	recordBases?(
		hostId: string,
		reports: {
			readonly sandboxes?: readonly { readonly sandboxId: string; readonly base: string; readonly baseAt?: number }[];
			readonly snapshots?: readonly { readonly ref: string; readonly base: string }[];
		},
	): Promise<void>;
	/**
	 * Updates the sizes of a host's snapshots to what they take on its disk now (`HOST_FEATURES.snapshotSizes`), from its
	 * snapshot list, read once a connection and every `SNAPSHOT_SIZES_REFRESH_MS`: each snapshot's bytes and what of them
	 * are its own, and the files several share, by their refs. A snapshot is named by its ref (`snapshotRef`:
	 * `<hostId>/<id>`, or a saved snapshot's ID alone) (`ComputeService.recordSnapshotSizes`).
	 */
	recordSnapshotSizes?(
		hostId: string,
		sizes: readonly { readonly ref: string; readonly sizeBytes: number; readonly uniqueBytes?: number }[],
		shared?: readonly { readonly refs: readonly string[]; readonly bytes: number }[],
	): Promise<void>;
	/**
	 * A host's `bucket.fetch`: the bucket source with its credentials opened, or `undefined` unless the sandbox is on
	 * `hostId` and mounts it (`ComputeService.bucketSourceForHost`).
	 */
	bucketSource?(hostId: string, sandboxId: string, bucketSourceId: string): Promise<HostBucketSource | undefined>;
	/**
	 * A host's holdings, from each hello and heartbeat that says what it holds, received at `at`: the catalogue's copies
	 * on that host are made what it reports (`ComputeService.recordHoldings`). Called by the gateway holding the
	 * connection alone.
	 */
	recordHoldings?(hostId: string, at: number, holdings: HostHoldingsReport): Promise<void>;
	/** A host's `disk.locate` (`ComputeService.locateDisk`). */
	locateDisk?(hostId: string, params: HostDiskLocateParams): Promise<HostDiskLocateResult>;
	/**
	 * A grant for host `to` to fetch a version of an object of `accountId`'s from the hosts `from`
	 * (`ComputeService.grantFetch`), signed with the control plane's grant key: a move's (kind `sandbox`), whose holders
	 * the registry knows. `not_supported` while there is no grant key.
	 */
	grantFetch?(grant: {
		readonly kind: "sandbox" | typeof SANDBOX_MEMORY_KIND;
		readonly objectId: string;
		readonly version: string;
		readonly accountId: string;
		readonly from: readonly string[];
		readonly to: string;
	}): Promise<string>;
	/**
	 * The grant keys hosts accept fetch grants from, for their welcomes (`ComputeService.grantKeys`): the one that signs
	 * first, then those rotated out. Undefined while there are none. A failure is logged and the welcome goes without, so
	 * a host still connects (and keeps the keys it has).
	 */
	grantKeys?(): Promise<readonly HostGrantKey[] | undefined>;
	/**
	 * A host's later word on a sandbox's mounts, a `sandbox.mounts` event (`ComputeService.reportMounts`): only for a
	 * sandbox whose placement is on that host. `mountsAt` is when the host set them (absent from an older host).
	 */
	reportMounts?(
		hostId: string,
		sandboxId: string,
		mounts: readonly HostMountStatus[],
		mountsAt?: number,
	): Promise<void>;
	/**
	 * A host's word on whether a running microVM's guest agent answers (`HOST_FEATURES.guestHealth`): `health`
	 * `unresponsive` with its `reason` while it doesn't, absent once it does (`ComputeService.reportHealth`), `healthAt`
	 * ordering them. Only for a sandbox whose placement is on that host.
	 */
	reportHealth?(
		hostId: string,
		sandboxId: string,
		health: string | undefined,
		reason: string | undefined,
		healthAt?: number,
	): Promise<void>;
	/**
	 * A host's word that a sandbox's machine there ended without Kantel asking: it reports the sandbox `stopped` (or
	 * `error`) with an `error` saying why, in an event when the VM exits (its memory guard, the kernel's OOM killer at
	 * its limit, a crash) or in its hello after a restart (`ComputeService.reportExit`). A stop Kantel asks for leaves
	 * no error, so it is never sent for one; the compute plane takes it only for a sandbox it has `running` there, and
	 * only for the machine its run booted: `healthAt` is the host's last health stamp for the machine that ended
	 * (absent from a host that predates sending it with a stopped sandbox). `said`, where it is told late, as an earlier
	 * try failed or it waited for another: when the host said so and whether it has said nothing since, for a run that
	 * names no machine, and whether that stands yet.
	 */
	reportExit?(
		hostId: string,
		sandboxId: string,
		error: string,
		healthAt?: number,
		said?: { readonly at: number; readonly isNewest?: () => boolean; readonly still: () => Promise<boolean> },
	): Promise<void>;
	/**
	 * A host connects without a sandbox placed there (`ComputeService.reportGone`): `at` is when it said so, `isNewest`
	 * whether it has said nothing of it since, and `still` whether its placement and connection say so yet. Called before
	 * the host is welcomed there, so a run it is said of began before then, unless another connection has taken over.
	 */
	reportGone?(
		hostId: string,
		sandboxId: string,
		said: { readonly at: number; readonly isNewest?: () => boolean; readonly still: () => Promise<boolean> },
	): Promise<void>;
	/** A host connects with a sandbox it had last said it hasn't (`ComputeService.reportBack`). */
	reportBack?(hostId: string, sandboxId: string, said: { readonly still: () => Promise<boolean> }): Promise<void>;
	/**
	 * A host connected here (its hello welcomed) or its connection here ended: whether its sandboxes can be reached
	 * changed (`ComputeService.reportHostConnection`). Called by the gateway holding the connection alone.
	 */
	hostConnection?(hostId: string, connected: boolean): Promise<void>;
	/**
	 * A lost host's fenced sandbox is about to be deleted on it (`sandboxes.fence`): the compute plane records it as lost,
	 * with its event, if a loss pass hadn't yet (`ComputeService.reportSandboxLost`), and answers whether the host may
	 * delete it now: false while a move or upgrade under way defers its loss, when it stays fenced, to be asked again. A
	 * failure leaves it fenced, and the host unused, to be tried again.
	 */
	sandboxLost?(hostId: string, sandboxId: string, attempt?: number): Promise<boolean>;
	/**
	 * Whether a pool has sync on (`ComputeService.poolSync`): only its hosts that run the mesh get their place in it
	 * (`HostWelcome.mesh`) and their peers (`mesh.peers`). Absent, no pool has.
	 */
	poolSync?(poolId: string): Promise<boolean>;
	/**
	 * Placement settings for `poolIds` (`ComputeService.poolPlacements`), in one read: the most vCPUs each pool lets
	 * its hosts book per CPU, and whether it balances sandboxes evenly over its hosts. Absent pools have neither.
	 */
	poolPlacements?(poolIds: readonly string[]): Promise<ReadonlyMap<string, PoolPlacement>>;
	/**
	 * A bundle's tar for a host, or `undefined` unless the sandbox is on `hostId` and mounts it
	 * (`ComputeService.bundleForHost`).
	 */
	bundle?(hostId: string, sandboxId: string, digest: string): Promise<HostBundle | undefined>;
	/**
	 * A use of a sandbox through the relay (`ComputeService.noteActivity`, for its idle stop): a port stream opened to it
	 * (`sandboxes.openPort`: SSH, the desktop or browser, a hosted port's request or WebSocket), and each frame either
	 * way. Called for every frame, so it must be cheap. Absent: nothing counts.
	 */
	activity?(sandboxId: string): void;
	/**
	 * Keeps a host's usage tick, checked (`parseHostUsage`). `shared`: it came from the replica holding the host's
	 * connection, not from the host (`recordSharedUsage`); `checked`: which took only the host's own sandboxes from it.
	 * Answers those it took, by ID; none where it had the tick already. Absent: ticks are dropped.
	 */
	recordUsage?(
		hostId: string,
		usage: HostUsageReport & { readonly sandboxes: readonly HostSandboxUsage[] },
		options?: { readonly shared?: boolean; readonly checked?: boolean },
	): Promise<ReadonlySet<string> | undefined>;
	/**
	 * The host images Kantel wants hosts on, for their welcome (image patching, experimental): from the base image index's
	 * `host` entry, its `stable` version. Absent (the feature off), or undefined (no such version), the welcome has none
	 * and hosts keep the images they have. A failure is logged and the welcome goes without, so a host still connects.
	 */
	images?(): Promise<HostImageChannel | undefined>;
}

/** A bundle's tar as the compute plane answers it for a host. */
export interface HostBundle {
	readonly sizeBytes: number;
	readonly body: ReadableStream<Uint8Array>;
}

/** A pool's placement settings, as the compute plane keeps them (`Pool.vcpusPerCpu`, `Pool.placement` balanced). */
export interface PoolPlacement {
	readonly vcpusPerCpu?: number;
	readonly balanced?: boolean;
}

/**
 * What a capacity report says a host holds: its sticky disks' versions (`HostCapacity.stickyDisks`), its objects of
 * other kinds (`HostCapacity.holdings`), and the versions it is fetching (`HostCapacity.fetches`). Each absent says
 * nothing.
 */
export interface HostHoldingsReport {
	readonly stickyDisks?: readonly HostStickyHolding[];
	readonly objects?: HostCapacity["holdings"];
	readonly fetches?: HostCapacity["fetches"];
}
