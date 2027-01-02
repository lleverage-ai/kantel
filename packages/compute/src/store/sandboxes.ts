/**
 * Sandboxes: the record of one, whole, and the store's reads of them (`SandboxesStore`), in memory here and in SQL in
 * `sandboxes-sql.ts`.
 */
import type { computeSchema } from "@kantel/api";
import type { SandboxTemplateBoot } from "../backend.ts";
import type { Collection } from "./collection.ts";
import type { NewEvent, StoredEvent } from "./events.ts";
import { type MemoryTable, recordsOf } from "./memory.ts";
import type { RunPeriod, StoredPeak, StoredSample, StoredSampleSummary } from "./usage.ts";
import type { StoredWebhook } from "./webhooks.ts";

/**
 * Every sandbox state except `deleted`, for indexed queries (`compute_api_records_by_account_state`,
 * `compute_api_records_sandboxes_by_host_state`) that must never scan deleted sandbox history.
 */
export const UNDELETED_SANDBOX_STATES = Object.keys({
	starting: true,
	running: true,
	stopping: true,
	stopped: true,
	paused: true,
	moving: true,
	error: true,
	lost: true,
	deleting: true,
} satisfies Record<Exclude<computeSchema.SandboxState, "deleted">, true>) as readonly computeSchema.SandboxState[];

/** The states a host's sandbox is in while it still counts as the host's (`listHostSandboxesForUsage`). */
export const PLACED_SANDBOX_STATES = [
	"starting",
	"running",
	"stopping",
	"stopped",
	"paused",
	"moving",
	"error",
] as const satisfies readonly computeSchema.SandboxState[];

/** The states in which a sandbox may hold unfinished loss or recreate recovery (`listSandboxesForLossRecovery`). */
export const LOSS_RECOVERY_SANDBOX_STATES = [
	...PLACED_SANDBOX_STATES,
	"lost",
] as const satisfies readonly computeSchema.SandboxState[];

/** The states that count toward a host's `allocated` totals (`listHostAllocatedSandboxes`). */
export const HOST_ALLOCATED_SANDBOX_STATES = [
	"running",
	"starting",
	"paused",
	"deleting",
	"error",
] as const satisfies readonly computeSchema.SandboxState[];

/**
 * A `sandbox.oom_kill` taken and not yet stored (`StoredSandbox.oomKills`): its event's ID, how many kills it reports,
 * the sandbox's memory then and the reading's time. Never changed once written, so every try stores the same event.
 */
export interface OOMPending {
	readonly eventId: string;
	readonly kills: number;
	readonly memLimitBytes: number;
	readonly at: number;
}

/** What every piece of a sandbox's environment set-up has (`StoredSandbox.pendingProvision`). */
interface PieceOfSetUp {
	/** Its own, and kept by whatever is left of it: the host that has written its files, and the guest its clones, know it. */
	readonly id: string;
	/**
	 * The run (its `startedAt`) in which a set-up left it for the sandbox's next start, having failed at it for now or not
	 * been allowed it. In any other run, or absent, one is at it or about to be.
	 */
	readonly leftIn?: number;
}

/** What secret files still to be written have. */
interface FilesToWrite extends PieceOfSetUp {
	/**
	 * In a running sandbox: when the gateway at them is taken to have gone, and any other writes them, where that is later
	 * than soon after its start (`takenUpDue`). Said as they are given to one that runs, and by the set-up at them before
	 * each step that may outlast it.
	 */
	readonly lateAt?: number;
}

/** An environment's secret files, at the paths it wins. */
export interface FilesWork extends FilesToWrite {
	readonly kind: "files";
	readonly environmentId: string;
}

/** Whatever file wins each of `paths` now: a move changed the winner, or they are all that is left of a `files` piece. */
export interface PathsWork extends FilesToWrite {
	readonly kind: "paths";
	readonly paths: readonly string[];
	/** The environment whose `files` piece it is what is left of. */
	readonly environmentId?: string;
}

/** An environment's repositories, cloned only as a caller who may run commands authorised. */
export interface ReposWork extends PieceOfSetUp {
	readonly kind: "repos";
	readonly environmentId: string;
	/**
	 * Where a running sandbox's may be cloned: by whichever gateway first finds its host to have its rules as of `revision`,
	 * which a private one's credential needs, and only in the run begun at `startedAt`. Written as they are given to one
	 * that runs, and as a start's set-up takes them (`pending-set-up.ts`). `repos`: those the caller who gave them, or
	 * started it, authorised. `claim`: the set-up making them, and until when.
	 */
	readonly waits?: {
		readonly revision: number;
		readonly startedAt?: number;
		readonly repos: readonly computeSchema.EnvironmentRepo[];
		readonly claim?: { readonly by: string; readonly until: number };
	};
}

/** One piece of a sandbox's environment set-up. One of a kind from a later version is left as it is. */
export type ProvisionWork = FilesWork | PathsWork | ReposWork;

/**
 * A sandbox: its wire shape (but its cost and usage, worked out when answered) and what the service keeps besides. Which
 * of its marks of lifecycle work may be there together, and in which state, is `sandbox-rules.ts`'s to say.
 */
export type StoredSandbox = Omit<
	computeSchema.Sandbox,
	"cost" | "usage" | "grants" | "base" | "hostReachable" | "move"
> & {
	/** The person it belongs to: its maker, or the person whose key made it. */
	readonly ownerUserId: string;
	/** What every command sees: its environments' plain variables and placeholders, in order, then the create's own. */
	readonly env: { readonly [name: string]: string };
	/**
	 * Moves on (`Math.max(now, previous + 1)`) with every change to what its egress is made of (its grants, its
	 * environment's, the account's proxy settings) while it runs or starts, and rides each egress sent for it, so its
	 * host ignores one read before a later change. Absent: none sent yet.
	 */
	readonly egressRevision?: number;
	/**
	 * The latest `egressRevision` its backend has taken, its env with it (at its boot, or acknowledging an update). Behind
	 * `egressRevision`, an update didn't get through (its host away, say), and the sweep sends the egress as it is now.
	 */
	readonly egressApplied?: number;
	/**
	 * The `egressRevision` its `env` last changed at. Its host has that env once `egressApplied` is as late, and is sent it
	 * with its egress until then. Absent: not changed since it was made, or by a gateway from before this alone.
	 */
	readonly envRevision?: number;
	/**
	 * The last time the memory its commands ran in went, so they were ended though it may run again: a boot let it go (a
	 * start or a restart on the latest base from paused, a move that restarted it), or its machine ended on its host.
	 * `generation` counts these (absent: 0), and `why` is what each command killed so says
	 * (`StoredCommand.memoryGeneration`). Written as its new machine is published (`boot`), once the host has booted it
	 * fresh, or with the `error` its machine's end puts it in (`reportExit`, `reportGone`).
	 *
	 * `at` is from when the sweep sees that each of those commands has ended: as it went, or `settlesAt`. It is absent once
	 * none is left, and the sweep then reads nothing more of the sandbox for them (`killDroppedOf`).
	 *
	 * `settlesAt`, of a machine that ended: until then its host may still say that a command succeeded before that, and
	 * whoever hasn't been told how one ended leaves it as it is (`endedWithMemory`).
	 */
	readonly memoryDropped?: {
		readonly at?: number;
		readonly generation: number;
		readonly why: string;
		readonly settlesAt?: number;
	};
	/**
	 * A boot from its disk under way that lets go of the memory it was paused with once it has booted fresh: `why`, as
	 * `memoryDropped.why` becomes when it is published. Only while it is `starting`: a boot that fails leaves the memory
	 * where it was, and its commands running.
	 */
	readonly memoryDropping?: string;
	/**
	 * A boot under way (a create, fork, start, resume, recovery or restart on the latest base; it is `starting`): when its
	 * gateway last said it was at it (`heartbeatAt`), so one gone quiet (its publish failed, its host's answer was lost,
	 * or the gateway went) is settled by the sweep from what its host has, or ended where no host has it; the state it was
	 * booted from (`from`; absent from a create's, or an older gateway's); and, started from paused, what it was paused as
	 * (`paused`), which settling it back to `paused` puts back. Written with its move to
	 * `starting`; any change of its state clears it. A record from before these were kept is given one by the sweep.
	 */
	readonly booting?: {
		readonly heartbeatAt: number;
		readonly from?: computeSchema.SandboxState;
		readonly paused?: {
			readonly stoppedAt?: number;
			readonly pausedSnapshotId?: string;
			readonly size?: computeSchema.SandboxSizeName;
			readonly shape?: { readonly vcpus: number; readonly memoryMb: number; readonly diskGb?: number };
			readonly mounts?: StoredSandbox["mounts"];
			readonly mountsAt?: number;
		};
	};
	/**
	 * When its host put it on `base` (`Placement.baseAt`, the host's clock; 0 or absent: not said). A host's later report
	 * of its base replaces `base` only when it says a later time (`ComputeService.recordBases`).
	 */
	readonly baseAt?: number;
	/**
	 * When its host set the `mounts` statuses it has (`Placement.mountsAt`, the host's clock, later with each change; absent:
	 * not said, or set by this plane, as a boot's `pending`). A host's report of them that says an earlier time is older
	 * than what is here, and doesn't replace it (`reportMountStatuses`, `mountsAfter`).
	 */
	readonly mountsAt?: number;
	/**
	 * Moves on by one with every change of its state (`withState`), so a lifecycle step that read it earlier can claim
	 * the next only while nothing else has moved it since, even if it is back in the state it read (a restart in
	 * between). Absent: 0, a record from before it was kept.
	 */
	readonly lifecycle?: number;
	/**
	 * Hosts revoked while its boot was under way there, as far as its placement said (`strandOn`): its boot's move from
	 * `starting` is `error` when the host it ended up on is one of them (`boot`), since only the boot knows for certain
	 * where its attempt went. Cleared by every change of its state.
	 */
	readonly strandedOn?: readonly string[];
	/**
	 * Why it is in `error`, where that decides what can be done about it (`error-causes.ts`), written with the `reason` it
	 * is worded as. Kept while it is stopped from there, as a stop that fails leaves it so still; cleared by any other
	 * change of its state. Absent: any other `error`, or one from before it was kept (`errorCauseOf`).
	 */
	readonly errorCause?: "host_revoked" | "gone_from_host";
	/**
	 * The host's clock (ms) when it set the guest-agent health last taken (`ComputeService.reportHealth`): a report that
	 * says an earlier or the same time is older than what is here, and is dropped.
	 */
	readonly healthAt?: number;
	/**
	 * Its guest's OOM-kill count (since boot) as last taken from a reading here, for `sandbox.oom_kill`: `count` and the
	 * reading's time `at`, written only when the count changes, so every gateway measures a rise from the same place
	 * and a range of kills is reported once. Every newer reading moves the count, and the kills it adds go to
	 * `unreported`; with no event pending, what is unreported becomes `pending`, an event with the ID it is stored
	 * under and all it says, never changed, until it is stored.
	 */
	readonly oomKills?: {
		readonly count: number;
		readonly at: number;
		readonly unreported?: number;
		readonly pending?: OOMPending;
	};
	/**
	 * A delete begun and not finished, written with its move to `deleting`: what the sandbox was before it, and who asked
	 * (absent where a gateway from before that was kept began it). Its gateway gone meanwhile, or its host unreachable
	 * (`error`), it is finished once the host is connected (`reportHostConnection`) or by the sweep, so neither leaves a
	 * running VM stranded.
	 */
	readonly deleteOwed?: {
		readonly at: number;
		readonly previousState: computeSchema.SandboxState;
		readonly actor?: StoredSandbox["createdBy"];
		/** When the gateway at it last said so: past `STOP_LEASE_MS`, another takes it over (`finishOwedDelete`). */
		readonly claimedAt?: number;
		/**
		 * The attempt it was last made at (`lifecycle`, as its host was told), where its record names no host: what tells
		 * its placement from an earlier attempt's, as the delete moves `lifecycle` on.
		 */
		readonly attempt?: number;
	};
	/**
	 * Its `sandbox.created` event isn't stored yet: from when it is until nothing can refuse its create any more, whose
	 * last write says it (`Events.saying`). Where that gateway went first, the next change of its state that says an event
	 * says this one before it. So a create that is refused never has an event to take back.
	 */
	readonly createdOwed?: true;
	/**
	 * Its `sandbox.lost` event, written with its move to `lost` and not yet stored: the ID it is stored under and the
	 * state it was lost from, never changed, so every try (any gateway's, after any restart) stores the same event once.
	 * Cleared once stored. `recreate`: its `onHostLost` was `recreate` as it was lost, so it is made again on another host
	 * first (`recreating`, under the same event ID), and its loss is said only where that can't be done, with `reason`
	 * (the event's and its record's) saying why.
	 */
	readonly lostEvent?: {
		readonly eventId: string;
		readonly previousState: computeSchema.SandboxState;
		readonly recreate?: true;
		readonly reason?: string;
	};
	/**
	 * Its making again on another host after its host was lost (`onHostLost` `recreate`), begun and not finished: the
	 * lost host (`hostId`), the `sandbox.recreated` event's ID (its loss's, so every try stores one event) and the state it
	 * was lost in, the saved snapshot it is made from, and when the gateway at it last said so (`heartbeatAt`). Written
	 * with its move from `lost` to `starting`, never placed; a sweep settles one whose gateway went quiet
	 * (`settleLostCreate`). Once it runs (or its new machine ended), its event is stored, it is stopped again where it was
	 * lost stopped, and the marker cleared; where it can't be made, it goes back to `lost`, saying why. Where the host its
	 * create was admitted on is lost too before it runs, it is lost to that host, as any create is, the marker going with
	 * it, and made again from there or lost, as its `onHostLost` says.
	 */
	readonly recreating?: {
		readonly hostId: string;
		readonly eventId: string;
		readonly previousState: computeSchema.SandboxState;
		readonly snapshotId: string;
		readonly heartbeatAt: number;
	};
	/**
	 * The hosts it ran on before its own, the last first and a few at most (`ranOnBefore`): each is heard still of what it
	 * signed then (`signedBefore`). `until`: when it had moved off, stopped there by then. Absent of one it was lost with,
	 * where it may have run on until that host was back.
	 */
	readonly servedBefore?: readonly { readonly hostId: string; readonly until?: number }[];
	/**
	 * A loss begun and not yet settled (`ComputeServiceOptions.hostLostAfterMs`): the lost host, the create attempt placed
	 * there (for one whose record names no host yet), the `sandbox.lost` event's ID and the state it was lost from, when,
	 * and the host's `lastSeenAt` it was judged lost by (`seenAt`; absent, never seen), the only one its fence lands under
	 * (`BackendScheduler.fence`): once its host is seen again, it is refused for good. Written before its placement is
	 * fenced, from a state it may be lost from, and only where no other intent is, so every fence has one: it is settled
	 * (moved to `lost` under it, or dropped where nothing fenced it) by whatever finds it first, a loss pass, its host's
	 * return or its delete, and a delete never goes `deleting` over one.
	 */
	readonly losing?: {
		readonly hostId: string;
		readonly attempt?: number;
		readonly eventId: string;
		readonly previousState: computeSchema.SandboxState;
		readonly at: number;
		readonly seenAt?: number;
	};
	/**
	 * When its host started the machine this run booted (the host's clock, ms: its first health stamp, `Placement.machineAt`):
	 * a host's report of an exit stamped earlier is an earlier machine's, and is dropped (`ComputeService.reportExit`).
	 * Absent from a backend that doesn't say. Set by every boot.
	 */
	readonly machineAt?: number;
	/**
	 * Why it is due to stop at `stopsAt`, when that isn't its auto-stop: its host can't enforce its egress as stored. The
	 * sweep stops it with this reason, as many times as it takes. One in `error` may owe a stop too, its machine perhaps
	 * running still, until its host has stopped it or says it has none.
	 */
	readonly stopFor?: string;
	/**
	 * When the gateway stopping it last said so. One still `stopping` `STOP_LEASE_MS` on (its gateway gone before the stop
	 * was carried out) is handed back, running and due, for a sweep to stop.
	 */
	readonly stopClaimedAt?: number;
	/** What the stop under way was asked to do, for whoever makes it again: its `reason`, and whether it keeps the memory. */
	readonly stopAsked?: { readonly reason?: string; readonly keepMemory?: boolean };
	/** Its own egress grants. Absent on a sandbox made before there were any: none. */
	readonly grants?: readonly computeSchema.EgressGrant[];
	/**
	 * Each protected variable's placeholder in this sandbox, `kph_…`, by name: minted at create (fresh for a fork) and
	 * never changed. Not a secret: the sandbox sees it. Absent: none.
	 */
	readonly placeholders?: { readonly [name: string]: string };
	/**
	 * What `env` is made of besides its environments, kept so an attach or detach can work it out again: `base` (its
	 * template's variables) under its environments, `own` (its create's `env`) over them. Absent on a sandbox made before
	 * environments could be attached: its `env` as it was, but its placeholders, is then its `base`.
	 */
	readonly envLayers?: {
		readonly base: { readonly [name: string]: string };
		readonly own: { readonly [name: string]: string };
	};
	/**
	 * The least version its protected values are answered at (`protectedTable`), moved on when an environment is detached
	 * from it or deleted, so its host drops what it held of that environment's. Absent: none.
	 */
	readonly secretsFloor?: number;
	/**
	 * The least version its Git signing key is answered at (`signingKey`), moved on when an environment is attached,
	 * detached or deleted, or its signing key changed, so its host drops any older key. Absent: none.
	 */
	readonly signingFloor?: number;
	/**
	 * The latest Git signing version its backend has taken (at its boot, or acknowledging `BackendPolicyUpdates.signing`). Behind
	 * `signingFloor`, a signing update or revocation didn't get through (its host away, say), and the sweep sends the
	 * signing configuration as it is now.
	 */
	readonly signingApplied?: number;
	/**
	 * Canonical token of the committed signing inputs (attached environments' signing versions plus `signingFloor`)
	 * last acknowledged by its backend. Differs from the current token whenever an environment signing change or
	 * deletion committed even if the gateway stopped before updating `signingFloor`.
	 */
	readonly signingAppliedState?: string;
	/**
	 * Environment set-up it still has to do, recorded when the change that needs it is (a create, an attach, a move), and
	 * taken off by its ID once a set-up has done it: never before, so a stopped set-up leaves it for the next, and never
	 * an item another change added. Absent: none.
	 */
	readonly pendingProvision?: readonly ProvisionWork[];
	/**
	 * The fence of its newest set-up, moved on (in the store) by each one as it starts: its file writes carry it, and its
	 * host drops a write with a lower one than it has taken, so an older set-up's write never lands over a newer one's.
	 * A set-up that finds a higher one here than its own leaves its files to that one.
	 */
	readonly provisionFence?: number;
	readonly hostLabels: { readonly [key: string]: string };
	/**
	 * The one host its create asked for (`CreateSandboxBody.host`), which a boot that has to place it again keeps to.
	 * Absent: any host it may use.
	 */
	readonly hostPin?: string;
	readonly runs: readonly RunPeriod[];
	/**
	 * Legacy inline samples kept as `[]` on newly written records (samples live in `store.sandboxSamples` so small
	 * sandbox mutations and list reads never read or rewrite a day of metric history). Older gateways during a rolling
	 * upgrade may still append here; newer gateways merge them on read and clear them on the next rollup write.
	 */
	readonly samples: readonly StoredSample[];
	/** Compact summary of `sandboxSamples` so `sandboxView` renders sparklines and `cpuSeconds` without loading them. */
	readonly sampleSummary?: StoredSampleSummary;
	/**
	 * The highest readings it has had since it was made, kept with each 5-minute mean (`keepRollup`) and so after its
	 * samples are folded or it is deleted: memory in bytes and when, CPU 0 to 1. Absent: no mean kept since peaks were.
	 */
	readonly peak?: StoredPeak;
	readonly ports: readonly computeSchema.ExposedPort[];
	/** The snapshot its memory was paused into, while `paused`. */
	readonly pausedSnapshotId?: string;
	/**
	 * The base image version its root file system is, as its backend reported it (`Placement.base`): a host images
	 * version such as `host-images-20261104.812`, or a container image's `sha256:` digest. Answered, with how far behind
	 * it is, as the API's `base` (image patching on). Absent: not reported.
	 */
	readonly base?: string;
	/**
	 * What it asked for at create: a microVM's vCPUs and memory, and its disk where one was asked for (or, once it runs,
	 * the disk its host gave it); an isolate's memory (`vcpus` 0). Absent: made by a named size, or before shapes. A fork
	 * asks for the same.
	 */
	readonly shape?: { readonly vcpus: number; readonly memoryMb: number; readonly diskGb?: number };
	/**
	 * Made from a template: how a fresh boot of it boots, its base and setup as its create resolved them, so a create
	 * that failed before placing it (`bootAgain`) is made again the same, whatever its template has become since. No
	 * snapshot: a retry boots fresh. A custom image's (`rootfsKey`) names the hosts holding it (`holders`), the only ones
	 * a retry may boot it on, among those the sandbox may use then. Gone once the sandbox is deleted.
	 */
	readonly templateBoot?: Omit<
		SandboxTemplateBoot,
		"snapshot" | "snapshotHosts" | "hostSnapshots" | "hostSnapshotImages"
	> & {
		readonly holders?: readonly string[];
	};
	/**
	 * An upgrade to a microVM under way (it is `starting`): its operation ID, which its backend does at most once and can
	 * settle (`SandboxBackend.settleUpgrade`), when it began and when its gateway last said it was at it (`heartbeatAt`:
	 * one gone quiet is settled by the sweep), what it was before (`from`, `before`: what a rollback puts back), the
	 * microVM asked for and the snapshot it starts from, and the egress revision sent with it.
	 */
	readonly upgrading?: {
		readonly operationId: string;
		readonly at: number;
		readonly heartbeatAt: number;
		readonly from: "running" | "stopped";
		readonly before: {
			readonly runs: readonly RunPeriod[];
			readonly stopsAt?: number;
			readonly startedAt?: number;
			readonly stoppedAt?: number;
			readonly lastActiveAt?: number;
			/** Whether its backend had its egress as it was then (`egressApplied` no earlier than its `egressRevision`). */
			readonly egressInSync?: boolean;
		};
		readonly size?: computeSchema.SandboxSizeName;
		readonly shape?: { readonly vcpus: number; readonly memoryMb: number; readonly diskGb?: number };
		readonly image?: string;
		/** The snapshot its microVM starts from (`upgradeSandbox`'s `from`), which it depends on while it is under way. */
		readonly snapshotId?: string;
		readonly egressRevision?: number;
		readonly signingVersion?: number;
	};
	/**
	 * A move to another host under way (it is `starting`, or `running` while a running sandbox's first copy is made; the
	 * API answers it `moving`): its operation ID, which its backend does at most once and can settle
	 * (`BackendMoves.settle`), when it began and when its gateway last said it was at it (`heartbeatAt`: one gone
	 * quiet is settled by the sweep), how far it got (`phase`), the host asked for, what it was before (`from`, `before`:
	 * what a rollback puts back; a running sandbox stopped for its move is started again), and the egress revision its
	 * start sends.
	 */
	readonly moving?: {
		readonly operationId: string;
		readonly at: number;
		readonly heartbeatAt: number;
		readonly phase: "copying" | "stopping" | "final-copy" | "starting";
		readonly from: "stopped" | "paused" | "running";
		/** The host asked for, or once it starts there, the one it is moving to. */
		readonly to?: string;
		readonly before: {
			readonly stoppedAt?: number;
			readonly reason?: string;
			readonly pausedSnapshotId?: string;
			readonly mounts?: StoredSandbox["mounts"];
			readonly mountsAt?: number;
		};
		readonly egressRevision?: number;
		readonly signingVersion?: number;
		/**
		 * Whether its memory goes with it, once its new host is chosen (said before anything is copied), and why not where
		 * it was asked to and might have: the API's `move.keepMemory` and `restartReason`. Absent before then, and on a move
		 * from before Kantel kept it: it isn't kept.
		 */
		readonly keepMemory?: boolean;
		readonly restartReason?: string;
		/**
		 * A stop owed once the move ends, wherever it runs then (its person left the organisation as it moved): its
		 * reason, which becomes its `stopFor` as it runs again, for the sweep to carry out.
		 */
		readonly stopAfter?: string;
	};
};

/**
 * A sandbox whose create or fork failed: it was never placed on a host, so no backend has it (a backend lets a failed
 * create's placement go), and it has no snapshot of its own. Made from a snapshot or not.
 */
export const neverPlaced = (sandbox: Pick<StoredSandbox, "hostId" | "latestSnapshotId">): boolean =>
	sandbox.hostId === undefined && sandbox.latestSnapshotId === undefined;

/** The large fields of a sandbox no list shows: how its template boots, which can be tens of kilobytes, and its environment. */
export const UNLISTED_SANDBOX_FIELDS = [
	"templateBoot",
	"env",
	"envLayers",
	"placeholders",
] as const satisfies readonly (keyof StoredSandbox)[];

/** A sandbox as a list reads it (`UNLISTED_SANDBOX_FIELDS`), which is all its view is made of. */
export type ListedSandbox = Omit<StoredSandbox, (typeof UNLISTED_SANDBOX_FIELDS)[number]>;

/** What a sandbox's running time and its cost are worked out from. */
export type SandboxRuns = Pick<StoredSandbox, "id" | "type" | "state" | "runs" | "resources" | "shape" | "size">;

/**
 * What of a sandbox its readings are answered from, and who may see them and which host is heard of it (`isHeardOf`,
 * `isHeardOfSigning`, `signedBefore`) decided by (`ComputeStore.sandboxesRead`).
 */
export type ReadSandbox = Pick<
	StoredSandbox,
	| "id"
	| "name"
	| "accountId"
	| "state"
	| "type"
	| "hostId"
	| "ownerUserId"
	| "visibility"
	| "createdBy"
	| "resources"
	| "losing"
	| "deleteOwed"
	| "recreating"
	| "servedBefore"
>;

/** What of a sandbox decides who may see it, and its name (`ComputeStore.sandboxesSeen`). */
export type SeenSandbox = Omit<
	ReadSandbox,
	"resources" | "type" | "losing" | "deleteOwed" | "recreating" | "servedBefore"
>;

/** What `recordBases` needs of each reported sandbox (`ComputeStore.sandboxBases`). */
export type BaseSandbox = Pick<StoredSandbox, "id" | "hostId" | "state" | "base" | "baseAt">;

/** What of a sandbox with set-up still to do says when that may be taken up (`ComputeStore.sandboxesSetUp`). */
export type SetUpSandbox = Pick<
	StoredSandbox,
	"id" | "state" | "startedAt" | "egressRevision" | "egressApplied" | "pendingProvision"
>;

/** What a host view's `allocated` counts need of each placed sandbox (`ComputeStore.listHostAllocatedSandboxes`). */
export type HostAllocatedSandbox = Pick<StoredSandbox, "hostId" | "state" | "type" | "resources"> & {
	readonly hasDeleteOwed?: boolean;
};

/** What `reportHostConnection` needs of each undeleted sandbox on a host (`ComputeStore.listHostConnectionSandboxes`). */
export type HostConnectionSandbox = SeenSandbox & {
	readonly hasDeleteOwed?: boolean;
};

/** What `holdsSandboxes` and `strandOn` need of an unattributed `starting` or `error` sandbox. */
export interface UnattributedSandbox {
	readonly id: string;
	readonly movingTo?: string;
}

/** Where a page of `ComputeStore.sandboxRuns` ended: the last sandbox's last run's end, and its place in the store. */
export interface SandboxRunsCursor {
	readonly endedAt: number;
	readonly seq: number;
}

/**
 * The events a change of a record says, a sandbox's (`SandboxCollection.update`) or a snapshot's (`SnapshotsStore`),
 * written with it, each with its outbox record: the change and its events land together or not at all, so no failure or
 * restart leaves a change whose event nobody will write.
 */
export interface Says<Of = StoredSandbox> {
	/**
	 * The events, from the record as it is written and as it was. Asked again whenever the change is made again; only those
	 * of the change that lands are stored.
	 */
	events(written: Of, was: Of): readonly StoredEvent[];
	/** Told of each event once it has landed, with `wanted` as `NewEvent` has it; the write waits for it. */
	stored(event: StoredEvent, of: Of, wanted: readonly StoredWebhook[] | undefined): Promise<void>;
}

/** The sandboxes, whose changes may say events (`Says`). */
export interface SandboxCollection extends Collection<StoredSandbox> {
	update(
		id: string,
		change: (current: StoredSandbox) => StoredSandbox | undefined,
		expected?: StoredSandbox,
		says?: Says,
	): Promise<StoredSandbox | undefined>;
}

/** The sandboxes, and reads of some of them or some of what they hold. */
export interface SandboxesStore {
	readonly sandboxes: SandboxCollection;
	/**
	 * The running time of `accountId`'s sandboxes since `since`: every undeleted one, then the deleted ones whose last run
	 * ended after it, at most `limit` a page, `after` being the last page's `next`. A sandbox deleted between the two
	 * reads may be answered twice, and none is missed. SQL stores read only these fields, the deleted ones' from an
	 * index, so an account with a long history of deleted sandboxes is never loaded into memory.
	 */
	sandboxRuns(
		accountId: string,
		since: number,
		options: { readonly limit: number; readonly after?: SandboxRunsCursor },
	): Promise<{ readonly items: SandboxRuns[]; readonly next?: SandboxRunsCursor }>;
	/** The sandboxes with these IDs, deleted ones too, in no order. SQL stores read only `ReadSandbox`'s fields. */
	sandboxesRead(ids: readonly string[]): Promise<ReadSandbox[]>;
	/** The base image fields of the sandboxes with these IDs, in no order. SQL stores read only `BaseSandbox`'s fields. */
	sandboxBases(ids: readonly string[]): Promise<BaseSandbox[]>;
	/**
	 * Those of the sandboxes with these IDs that have environment set-up still to do, in no order. SQL stores find them
	 * without parsing the others, and read only `SetUpSandbox`'s fields.
	 */
	sandboxesSetUp(ids: readonly string[]): Promise<SetUpSandbox[]>;
	/**
	 * The ports a sandbox lists; none of one there isn't. Asked on every request to a port: SQL stores read that field
	 * alone, as a sandbox's record is many times as large.
	 */
	sandboxPorts(id: string): Promise<StoredSandbox["ports"]>;
	/** An account's sandboxes but deleted ones, in no order. SQL stores read only `SeenSandbox`'s fields. */
	sandboxesSeen(accountId: string): Promise<SeenSandbox[]>;
	/**
	 * What each of an account's sandboxes but deleted ones has of `field`, for counting what uses a template or a mount's
	 * source, in no order. SQL stores read that field alone: a sandbox's record is many times as large.
	 */
	sandboxesUsing<K extends "template" | "mounts">(accountId: string, field: K): Promise<Pick<StoredSandbox, K>[]>;
	/**
	 * How many undeleted sandboxes of `accountId` have each environment (from `environmentIds`, or `environmentId` on
	 * older records), in one read. SQL stores count them in the database without loading sandbox records.
	 */
	environmentSandboxCounts(accountId: string): Promise<Map<string, number>>;
	/**
	 * IDs of undeleted microVMs whose `capabilities.ports` is not yet true, answered from a sparse partial index
	 * (zero rows in steady state) so cold-start `grantPorts` never loads full sandbox records.
	 */
	listMicrovmsMissingPorts(): Promise<readonly string[]>;
	/**
	 * Sandboxes in `LOSS_RECOVERY_SANDBOX_STATES` holding unfinished loss or recreate recovery (`recreating`, `losing`,
	 * or `lostEvent`), answered from a sparse partial index (zero rows in steady state) so `markLostHosts` never scans
	 * every undeleted sandbox.
	 */
	listSandboxesForLossRecovery(): Promise<StoredSandbox[]>;
	/**
	 * Sandboxes in `HOST_ALLOCATED_SANDBOX_STATES` on `hostIds` (or any host when omitted), projecting only the fields
	 * `hostView`'s `allocated` summary needs so large `env`/`templateBoot` payloads are never read.
	 */
	listHostAllocatedSandboxes(hostIds?: readonly string[]): Promise<HostAllocatedSandbox[]>;
	/**
	 * Undeleted sandboxes on `hostId`, projecting only `SeenSandbox` and whether an owed delete is recorded, so host
	 * connect/disconnect bursts never load full sandbox payloads (`templateBoot`, `env`).
	 */
	listHostConnectionSandboxes(hostId: string): Promise<HostConnectionSandbox[]>;
	/**
	 * Sandboxes in `states` whose `hostId` is absent (or, with `includeMoving`, whose `moving` is set; with `movingTo`,
	 * only those whose `moving.to` equals `movingTo`), projecting only `id` and `moving.to` so host moves and
	 * revocations never load full sandbox JSON across all accounts.
	 */
	listUnattributedSandboxes(options: {
		readonly states: readonly ("starting" | "error")[];
		readonly includeMoving?: boolean;
		readonly movingTo?: string;
	}): Promise<UnattributedSandbox[]>;
}

/**
 * Writes records and what they say to memory tables, in one turn: everything is copied before any of it is written, so
 * a record that can't be leaves nothing behind. Answers what tells `says` they have landed.
 */
export const memorySaid =
	<Of extends { readonly id: string }>(
		records: MemoryTable<Of>,
		putEvent: (event: StoredEvent) => NewEvent | undefined,
	) =>
	(changes: readonly { readonly next: Of; readonly was: Of }[], says: Says<Of> | undefined) => {
		const said = structuredClone(
			changes.flatMap(({ next, was }) => (says?.events(next, was) ?? []).map((event) => ({ event, of: next }))),
		);
		for (const { next } of structuredClone(changes)) records.set(next);
		const landed = said.map((one) => ({ ...one, wanted: putEvent(one.event)?.wanted ?? [] }));
		return async () => {
			for (const { event, of, wanted } of landed) await says?.stored(event, of, wanted);
		};
	};

/** Projects a `StoredSandbox` down to its `SandboxRuns` fields, matching the SQL projection. */
const sandboxRunsOf = (sandbox: StoredSandbox): SandboxRuns => ({
	id: sandbox.id,
	type: sandbox.type,
	state: sandbox.state,
	runs: structuredClone(sandbox.runs),
	...(sandbox.resources === undefined ? {} : { resources: structuredClone(sandbox.resources) }),
	...(sandbox.shape === undefined ? {} : { shape: structuredClone(sandbox.shape) }),
	...(sandbox.size === undefined ? {} : { size: sandbox.size }),
});

/** Projects a `StoredSandbox` down to its `ReadSandbox` fields, matching the SQL projection. */
const readSandboxOf = (sandbox: StoredSandbox): ReadSandbox => ({
	id: sandbox.id,
	name: sandbox.name,
	accountId: sandbox.accountId,
	state: sandbox.state,
	type: sandbox.type,
	...(sandbox.hostId === undefined ? {} : { hostId: sandbox.hostId }),
	ownerUserId: sandbox.ownerUserId,
	visibility: sandbox.visibility,
	createdBy: structuredClone(sandbox.createdBy),
	...(sandbox.resources === undefined ? {} : { resources: structuredClone(sandbox.resources) }),
	...(sandbox.losing === undefined ? {} : { losing: structuredClone(sandbox.losing) }),
	...(sandbox.deleteOwed === undefined ? {} : { deleteOwed: structuredClone(sandbox.deleteOwed) }),
	...(sandbox.recreating === undefined ? {} : { recreating: structuredClone(sandbox.recreating) }),
	...(sandbox.servedBefore === undefined ? {} : { servedBefore: structuredClone(sandbox.servedBefore) }),
});

/** Projects a `StoredSandbox` down to its `BaseSandbox` fields, matching the SQL projection. */
const baseSandboxOf = (sandbox: StoredSandbox): BaseSandbox => ({
	id: sandbox.id,
	...(sandbox.hostId === undefined ? {} : { hostId: sandbox.hostId }),
	state: sandbox.state,
	...(sandbox.base === undefined ? {} : { base: sandbox.base }),
	...(sandbox.baseAt === undefined ? {} : { baseAt: sandbox.baseAt }),
});

/** Projects a `StoredSandbox` down to its `SetUpSandbox` fields, matching the SQL projection. */
const setUpSandboxOf = (sandbox: StoredSandbox): SetUpSandbox => ({
	id: sandbox.id,
	state: sandbox.state,
	...(sandbox.startedAt === undefined ? {} : { startedAt: sandbox.startedAt }),
	...(sandbox.egressRevision === undefined ? {} : { egressRevision: sandbox.egressRevision }),
	...(sandbox.egressApplied === undefined ? {} : { egressApplied: sandbox.egressApplied }),
	pendingProvision: structuredClone(sandbox.pendingProvision),
});

/** Recursively freezes `value` so `sandboxes.update` tests fail loudly if a `change` callback mutates its argument. */
function deepFreeze<T>(value: T): T {
	if (value === null || typeof value !== "object") return value;
	Object.freeze(value);
	for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
	return value;
}

/** `SandboxesStore` over a memory table; the events a change says are written with `putEvent`. */
export function memorySandboxes(
	sandboxes: MemoryTable<StoredSandbox>,
	putEvent: (event: StoredEvent) => NewEvent | undefined,
): SandboxesStore {
	const writeSaid = memorySaid(sandboxes, putEvent);
	return {
		sandboxes: {
			...sandboxes.collection,
			async update(id, change, _expected, says) {
				const was = sandboxes.records.get(id);
				const next = was === undefined ? undefined : change(deepFreeze(structuredClone(was)));
				if (was === undefined || next === undefined) return undefined;
				await writeSaid([{ next, was: structuredClone(was) }], says)();
				return structuredClone(next);
			},
		},
		async sandboxRuns(accountId, since, { limit, after }) {
			const take = Math.max(1, limit);
			const entries = sandboxes.entries().filter(({ record }) => record.accountId === accountId);
			const undeleted =
				after === undefined
					? entries.filter(({ record }) => record.state !== "deleted").map(({ record }) => record)
					: [];
			const from = after ?? { endedAt: since, seq: Number.MAX_SAFE_INTEGER };
			const deleted = entries
				.flatMap(({ seq, record }) => {
					if (record.state !== "deleted") return [];
					const endedAt = record.runs.at(-1)?.to;
					if (endedAt === undefined || endedAt < from.endedAt) return [];
					if (endedAt === from.endedAt && seq <= from.seq) return [];
					return [{ record, endedAt, seq }];
				})
				.sort((a, b) => a.endedAt - b.endedAt || a.seq - b.seq)
				.slice(0, take);
			const last = deleted.at(-1);
			return {
				items: [...undeleted, ...deleted.map(({ record }) => record)].map(sandboxRunsOf),
				...(deleted.length === take && last !== undefined ? { next: { endedAt: last.endedAt, seq: last.seq } } : {}),
			};
		},
		async sandboxesRead(ids) {
			return [...new Set(ids)].flatMap((id) => {
				const sandbox = sandboxes.records.get(id);
				return sandbox === undefined ? [] : [readSandboxOf(sandbox)];
			});
		},
		async sandboxBases(ids) {
			return [...new Set(ids)].flatMap((id) => {
				const sandbox = sandboxes.records.get(id);
				return sandbox === undefined ? [] : [baseSandboxOf(sandbox)];
			});
		},
		async sandboxesSetUp(ids) {
			return [...new Set(ids)].flatMap((id) => {
				const sandbox = sandboxes.records.get(id);
				return sandbox?.pendingProvision === undefined ? [] : [setUpSandboxOf(sandbox)];
			});
		},
		sandboxPorts: async (id) => structuredClone(sandboxes.records.get(id)?.ports ?? []),
		sandboxesSeen: async (accountId) =>
			recordsOf(sandboxes)
				.filter((sandbox) => sandbox.accountId === accountId && sandbox.state !== "deleted")
				.map((sandbox) => structuredClone(sandbox)),
		sandboxesUsing: async (accountId, field) =>
			recordsOf(sandboxes)
				.filter((sandbox) => sandbox.accountId === accountId && sandbox.state !== "deleted")
				.map((sandbox) => structuredClone({ [field]: sandbox[field] }) as Pick<StoredSandbox, typeof field>),
		async environmentSandboxCounts(accountId) {
			const counts = new Map<string, number>();
			for (const { record } of sandboxes.entries()) {
				if (record.accountId !== accountId || record.state === "deleted") continue;
				const ids = record.environmentIds ?? (record.environmentId === undefined ? [] : [record.environmentId]);
				for (const id of new Set(ids)) counts.set(id, (counts.get(id) ?? 0) + 1);
			}
			return counts;
		},
		async listMicrovmsMissingPorts() {
			const missing: string[] = [];
			for (const { record } of sandboxes.entries()) {
				if (record.type === "microvm" && record.state !== "deleted" && !record.capabilities.ports) {
					missing.push(record.id);
				}
			}
			return missing;
		},
		async listSandboxesForLossRecovery() {
			const states = new Set<string>(LOSS_RECOVERY_SANDBOX_STATES);
			const found: StoredSandbox[] = [];
			for (const { record } of sandboxes.entries()) {
				if (
					states.has(record.state) &&
					(record.recreating !== undefined || record.losing !== undefined || record.lostEvent !== undefined)
				) {
					found.push(structuredClone(record));
				}
			}
			return found;
		},
		async listHostAllocatedSandboxes(hostIds) {
			if (hostIds !== undefined && hostIds.length === 0) return [];
			const wantedHosts = hostIds === undefined ? undefined : new Set(hostIds);
			const states = new Set<string>(HOST_ALLOCATED_SANDBOX_STATES);
			const found: HostAllocatedSandbox[] = [];
			for (const { record } of sandboxes.entries()) {
				if (!states.has(record.state)) continue;
				if (wantedHosts !== undefined && (record.hostId === undefined || !wantedHosts.has(record.hostId))) continue;
				found.push({
					...(record.hostId === undefined ? {} : { hostId: record.hostId }),
					state: record.state,
					type: record.type,
					...(record.resources === undefined ? {} : { resources: structuredClone(record.resources) }),
					...(record.deleteOwed === undefined ? {} : { hasDeleteOwed: true }),
				});
			}
			return found;
		},
		async listHostConnectionSandboxes(hostId) {
			const found: HostConnectionSandbox[] = [];
			for (const { record } of sandboxes.entries()) {
				if (record.hostId !== hostId || record.state === "deleted") continue;
				found.push({
					id: record.id,
					name: record.name,
					accountId: record.accountId,
					state: record.state,
					...(record.hostId === undefined ? {} : { hostId: record.hostId }),
					ownerUserId: record.ownerUserId,
					visibility: record.visibility,
					createdBy: structuredClone(record.createdBy),
					...(record.deleteOwed === undefined ? {} : { hasDeleteOwed: true }),
				});
			}
			return found;
		},
		async listUnattributedSandboxes({ states, includeMoving = false, movingTo }) {
			if (states.length === 0) return [];
			const wanted = new Set<string>(states);
			const found: UnattributedSandbox[] = [];
			for (const { record } of sandboxes.entries()) {
				if (!wanted.has(record.state)) continue;
				if (movingTo !== undefined) {
					if (record.moving?.to === movingTo) found.push({ id: record.id, movingTo });
					continue;
				}
				if (record.hostId !== undefined && !(includeMoving && record.moving !== undefined)) continue;
				found.push({
					id: record.id,
					...(record.moving?.to === undefined ? {} : { movingTo: record.moving.to }),
				});
			}
			return found;
		},
	};
}
