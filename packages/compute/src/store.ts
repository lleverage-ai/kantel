/**
 * The compute plane's records behind one interface, `ComputeStore`: a collection per kind, each found by ID or by equal
 * fields. `createMemoryStore` keeps them in memory, for tests and local runs; `createSqlComputeStore` (`./sql`,
 * `sql-store.ts`) keeps them in SQL, so a gateway keeps them across restarts and its replicas share them, and the
 * service doesn't change. Records are copied in and out, so a caller changes one only by putting it back.
 *
 * API keys, invite codes, device codes and host join tokens are kept as the SHA-256 hex of the secret. What has to be
 * read again is kept sealed (AES-256-GCM, `secrets.ts`) and opened only to use it: an environment's protected variable
 * values and secret files, to send them to a sandbox's host; and webhooks' signing secrets and the header values of
 * telemetry exports and proxies' upstreams, to send with them (`stored-secrets.ts`). Those last three are in the clear
 * on a deployment without a secrets key, and until it turns their sealing on (`KANTEL_SEAL_STORED_SECRETS`).
 *
 * Kept in the clear besides: an approved device sign-in's key secret, until the device collects it (at most 15 minutes).
 * No secret kept is ever answered again, but that one.
 */

import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { BackendDiskUsage, CpuFingerprint, SandboxTemplateBoot, SnapshotMadeOn } from "./backend.ts";
import { type ListedCommand, listed, type SizedCommand } from "./command-output.ts";
import type { StoredGithubRunnerJob, StoredGithubRunnerMachine, StoredGithubRunners } from "./github-runners.ts";
import type { DiskKind } from "./grants.ts";
import type { SealedValue } from "./secrets.ts";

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

/** One kind of record. */
export interface Collection<T extends { readonly id: string }> {
	get(id: string): Promise<T | undefined>;
	/** Inserts or replaces the record with its ID. */
	put(record: T): Promise<void>;
	/**
	 * Inserts the record only when none has its ID, and answers whether it did. Of several writers inserting one ID at
	 * once, on any gateway, exactly one wins: a claim, such as an idempotency key's.
	 */
	insert(record: T): Promise<boolean>;
	/**
	 * Changes the record as it is now, with nothing else written between the read and the write (the SQL store writes
	 * only over the version it read, and reads again when another writer got there first), and answers what was written.
	 * `change` answers `undefined` to write nothing; a missing record is never written. `change` may run more than once.
	 *
	 * `expected` is the record as the caller last wrote or read it, when it has it: a store may try `change` on it first
	 * and write only if the record is still exactly that (the SQL store compares the stored JSON), which saves the read.
	 * When the record is no longer `expected`, or `change` answers `undefined` for it, the store reads it as usual, so
	 * the answer is the same as without it.
	 */
	update(id: string, change: (current: T) => T | undefined, expected?: T): Promise<T | undefined>;
	/** Whether there was one to delete. */
	delete(id: string): Promise<boolean>;
	/**
	 * Deletes the record only when `should` approves it as it is now, with nothing written between the read and the
	 * delete (the SQL store deletes only the version it read, and reads again when another writer got there first), and
	 * answers whether it did. `should` may run more than once.
	 */
	deleteIf(id: string, should: (current: T) => boolean): Promise<boolean>;
	/**
	 * The records whose fields equal each defined field of `where` and are one of each defined field's values in
	 * `anyOf`, oldest first: one read, so a record that changes between two of the values is answered once.
	 */
	list(where?: Partial<T>, anyOf?: AnyOf<T>): Promise<T[]>;
	/**
	 * At most `limit` matching records, newest first (`seq` descending), starting strictly older than `beforeSeq` when
	 * given, so callers can stream or page large kinds without reading every row into memory.
	 *
	 * `where` (and `anyOf`) name the indexed fields the store seeks by; `filter` names extra equality filters applied in
	 * SQL after the seek so they never displace the index or hide `since`. With `since`, the store stops scanning once
	 * records ordered by `seq` descending fall below `since.at` on `since.field`.
	 */
	listNewest(
		where: Partial<T> | undefined,
		options: {
			readonly limit: number;
			readonly beforeSeq?: number;
			readonly anyOf?: AnyOf<T>;
			readonly filter?: Partial<T>;
			/** Only records whose `labels` have each of these, applied as `filter` is. */
			readonly labels?: Labels;
			readonly since?: { readonly field: keyof T & string; readonly at: number };
		},
	): Promise<{ readonly items: T[]; readonly nextBeforeSeq?: number }>;
}

/**
 * Writes what `make` makes of the record with this ID as it is when it is written, or of none when there is none: so what
 * it keeps of the record is never from an earlier read, which another writer may have changed since. `make` may throw to
 * write nothing, and may run more than once. A record that comes and goes meanwhile, again and again, is a `conflict`.
 */
export async function replaceRecord<T extends { readonly id: string }>(
	collection: Pick<Collection<T>, "insert" | "update">,
	id: string,
	what: string,
	make: (existing: T | undefined) => T,
): Promise<T> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const changed = await collection.update(id, make);
		if (changed !== undefined) return changed;
		const made = make(undefined);
		if (await collection.insert(made)) return made;
	}
	throw new KantelError("conflict", `${what} keep changing; read them again and redo the change`);
}

export type Labels = { readonly [key: string]: string };

/** Whether `record` has each of `labels` among its own. */
export function hasLabels(record: object, labels: Labels | undefined): boolean {
	const own = (record as { readonly labels?: Labels }).labels;
	return Object.entries(labels ?? {}).every(([key, value]) => own?.[key] === value);
}

/** For a list, the values a field may have: a record with any one of them. An empty list matches nothing. */
export type AnyOf<T> = { readonly [K in keyof T]?: readonly T[K][] };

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

/** The sandbox states the control-plane sweep inspects (`ComputeService.sweep`, `listSandboxesForSweep`). */
export const SWEEP_SANDBOX_STATES = [
	"starting",
	"stopping",
	"error",
	"deleting",
	"running",
] as const satisfies readonly computeSchema.SandboxState[];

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

/** The states a sandbox counts against an account's concurrent sandboxes limit (`countActiveSandboxes`). */
export const ACTIVE_SANDBOX_STATES = [
	"starting",
	"running",
	"stopping",
] as const satisfies readonly computeSchema.SandboxState[];

/** Whether a sandbox in `state` holds one of its account's places. */
export const holdsPlace = (state: computeSchema.SandboxState): boolean =>
	(ACTIVE_SANDBOX_STATES as readonly computeSchema.SandboxState[]).includes(state);

/** Whether a sandbox's change takes one of its account's places: it begins to boot, having held none. A stop never does. */
export const takesPlace = (from: Pick<StoredSandbox, "state">, to: Pick<StoredSandbox, "state">): boolean =>
	to.state === "starting" && !holdsPlace(from.state);

/** Compact per-sandbox summary kept on `StoredSandbox` so list/get views render sparklines without loading full samples. */
export interface StoredSampleSummary {
	readonly cpuWeighted: number;
	readonly weightMs: number;
	readonly recent: readonly { readonly at: number; readonly cpu: number; readonly memoryMb: number }[];
	readonly lastAt: number;
	/** The `revision` of the samples it is of (`StoredSandboxSamples`). */
	readonly revision?: number;
}

/** A sandbox's full kept metric samples, stored in its own record (`kind = 'sandboxSamples'`, keyed by sandbox ID). */
export interface StoredSandboxSamples {
	readonly id: string;
	readonly accountId: string;
	readonly samples: readonly StoredSample[];
	/** One more each time `samples` is written, so summaries of them are kept in order. Absent from an older record. */
	readonly revision?: number;
}

/** Lightweight projection of a host's placed sandbox for 5 s usage tick ingestion (`listHostSandboxesForUsage`). */
export interface HostSandboxUsageInfo {
	readonly id: string;
	readonly oomKills?: StoredSandbox["oomKills"];
}

/**
 * The small fields of a sandbox the sweep inspects before deciding whether to act on it: SQL stores project these from
 * a covering partial index without reading or parsing the full record (which carries a day of metric samples).
 */
export interface SweepSandboxSummary {
	readonly id: string;
	readonly state: computeSchema.SandboxState;
	readonly type: computeSchema.SandboxType;
	readonly hostId?: string;
	readonly latestSnapshotId?: string;
	readonly stopsAt?: number;
	readonly stopFor?: string;
	readonly stopClaimedAt?: number;
	readonly idleStopMinutes?: number | null;
	readonly lastActiveAt?: number;
	readonly startedAt?: number;
	readonly egressRevision?: number;
	readonly egressApplied?: number;
	readonly signingFloor?: number;
	readonly signingApplied?: number;
	readonly signingAppliedState?: string;
	readonly environmentId?: string;
	readonly environmentIds?: string[];
	readonly memoryDroppedAt?: number;
	readonly movingHeartbeatAt?: number;
	readonly upgradingHeartbeatAt?: number;
	readonly bootingHeartbeatAt?: number;
	readonly recreatingHeartbeatAt?: number;
	readonly deleteOwedAt?: number;
	readonly deleteOwedClaimedAt?: number;
	readonly hasLosing?: boolean;
	readonly hasLostEvent?: boolean;
}

/** Projects a full `StoredSandbox` down to its `SweepSandboxSummary`. */
export function sweepSummaryOf(sandbox: StoredSandbox): SweepSandboxSummary {
	return {
		id: sandbox.id,
		state: sandbox.state,
		type: sandbox.type,
		...(sandbox.hostId === undefined ? {} : { hostId: sandbox.hostId }),
		...(sandbox.latestSnapshotId === undefined ? {} : { latestSnapshotId: sandbox.latestSnapshotId }),
		...(sandbox.stopsAt === undefined ? {} : { stopsAt: sandbox.stopsAt }),
		...(sandbox.stopFor === undefined ? {} : { stopFor: sandbox.stopFor }),
		...(sandbox.stopClaimedAt === undefined ? {} : { stopClaimedAt: sandbox.stopClaimedAt }),
		...(sandbox.idleStopMinutes === undefined || sandbox.idleStopMinutes === null
			? {}
			: { idleStopMinutes: sandbox.idleStopMinutes }),
		...(sandbox.lastActiveAt === undefined ? {} : { lastActiveAt: sandbox.lastActiveAt }),
		...(sandbox.startedAt === undefined ? {} : { startedAt: sandbox.startedAt }),
		...(sandbox.egressRevision === undefined ? {} : { egressRevision: sandbox.egressRevision }),
		...(sandbox.egressApplied === undefined ? {} : { egressApplied: sandbox.egressApplied }),
		...(sandbox.signingFloor === undefined ? {} : { signingFloor: sandbox.signingFloor }),
		...(sandbox.signingApplied === undefined ? {} : { signingApplied: sandbox.signingApplied }),
		...(sandbox.signingAppliedState === undefined ? {} : { signingAppliedState: sandbox.signingAppliedState }),
		...(sandbox.environmentId === undefined ? {} : { environmentId: sandbox.environmentId }),
		...(sandbox.environmentIds === undefined ? {} : { environmentIds: sandbox.environmentIds }),
		...(sandbox.memoryDropped === undefined ? {} : { memoryDroppedAt: sandbox.memoryDropped.at }),
		...(sandbox.moving === undefined ? {} : { movingHeartbeatAt: sandbox.moving.heartbeatAt }),
		...(sandbox.upgrading === undefined ? {} : { upgradingHeartbeatAt: sandbox.upgrading.heartbeatAt }),
		...(sandbox.booting === undefined ? {} : { bootingHeartbeatAt: sandbox.booting.heartbeatAt }),
		...(sandbox.recreating === undefined ? {} : { recreatingHeartbeatAt: sandbox.recreating.heartbeatAt }),
		...(sandbox.deleteOwed === undefined ? {} : { deleteOwedAt: sandbox.deleteOwed.at }),
		...(sandbox.deleteOwed?.claimedAt === undefined ? {} : { deleteOwedClaimedAt: sandbox.deleteOwed.claimedAt }),
		...(sandbox.losing === undefined ? {} : { hasLosing: true }),
		...(sandbox.lostEvent === undefined ? {} : { hasLostEvent: true }),
	};
}

export interface StoredUser {
	readonly id: string;
	readonly email?: string;
	readonly name: string;
	readonly superAdmin: boolean;
	readonly personalAccountId: string;
	readonly createdAt: number;
	/**
	 * When their account deletion retired them: kept for good, with nothing else of theirs, so nothing is made for them
	 * again (`PersonWrites`) and they are never let back in.
	 */
	readonly retiredAt?: number;
	/**
	 * Set once the person's personal account and owner membership have been provisioned (`ensurePerson`), so warm
	 * signed-in calls skip checking `accounts` and `members` on every request while still repairing half-provisioned
	 * first sign-ins.
	 */
	readonly provisioned?: true;
}

/**
 * A person's first records, written only while they are active: their user record exists and isn't retired. Checked in
 * the same write, so a retirement and one of these never pass each other: the write lands first (and the deletion that
 * retired them finds it), or it doesn't land. (SQL: one conditional insert, which on Postgres holds the user's row.)
 */
export interface PersonWrites {
	/** Inserts a personal account of `userId`'s; whether it did (not when it is there already, or they aren't active). */
	insertAccount(account: StoredAccount, userId: string): Promise<boolean>;
	/** Inserts a membership; whether it did (not when it is there already, or its person isn't active). */
	insertMember(member: StoredMember): Promise<boolean>;
	/**
	 * Inserts a membership by an invite, used up in the same write: both land or neither does. Whether they did: not when
	 * the invite is no longer as it was read (used or revoked since), its organisation has closed or gone, or
	 * `insertMember` wouldn't.
	 */
	join(invite: StoredInvite, member: StoredMember, usedAt: number): Promise<boolean>;
}

/** What a write of `OwnerWrites` did: the membership written (or removed), or why nothing was. */
export type MemberWritten =
	| { readonly member: StoredMember }
	/** `refused`: the caller's own check of the membership as it is now (`change`, `should`) said no. */
	| { readonly kept: "missing" | "last_owner" | "refused" };

/**
 * The writes that can take an owner from an organisation. Each checks that another stays and writes in one step, so of
 * several at once, on any gateway, the one that would leave none is refused. Whoever is deleting their account (a
 * `StoredDeletion` is recorded) doesn't count as staying, though their membership goes a little later, and taking them
 * needs no check: recording it made theirs. Every write that may take an owner goes through here. (SQL: one conditional
 * statement; on Postgres they also take turns, as two there would each still see the owner the other is removing.)
 */
export interface OwnerWrites {
	/** Changes a membership as it is now; `change` answers undefined to refuse it, and may run more than once. */
	update(id: string, change: (current: StoredMember) => StoredMember | undefined): Promise<MemberWritten>;
	/**
	 * Removes the membership `departure` is of (its ID) as it is now, if `should` (given) approves it; it may run more
	 * than once. The departure is written in the same step, over any there is, so there is one exactly when someone has
	 * been taken out, and a removal that isn't made leaves whatever another wrote.
	 */
	remove(departure: StoredDeparture, should?: (current: StoredMember) => boolean): Promise<MemberWritten>;
	/**
	 * Records a person's account deletion, unless they are the last owner of an organisation (any account that exists
	 * and isn't closing, but their personal one): then answers that account's ID and records nothing. One recorded
	 * already stays as it is.
	 */
	recordDeletion(deletion: StoredDeletion): Promise<{ readonly lastOwnerOf: string } | undefined>;
	/**
	 * Inserts a new organisation and its first owner's membership, both or neither, only while that person is there and
	 * isn't deleting their account. Whether it did.
	 */
	found(account: StoredAccount, owner: StoredMember): Promise<boolean>;
}

export interface StoredAccount {
	readonly id: string;
	readonly kind: computeSchema.AccountKind;
	readonly name: string;
	readonly defaultVisibility: computeSchema.SandboxVisibility;
	/** An organisation's members' personal tokens may act in it unless `blocked`; absent is `allowed`. */
	readonly personalTokens?: computeSchema.PersonalTokenPolicy;
	/** Each saved snapshot is kept on two hosts of its pool (`snapshot-copies.ts`) unless this is false; absent is on. */
	readonly snapshotCopies?: boolean;
	readonly createdAt: number;
	/**
	 * When its deletion closed it, for good: its person's account deletion (`deleteCaller`), or an organisation's own
	 * (`deleteOrganisation`). From then on nothing new is stored in it, and the deletion, made again if it fails, clears
	 * it and removes it.
	 */
	readonly closedAt?: number;
	/**
	 * Since when an organisation's deletion is being decided: while it is, nothing its people must delete themselves is
	 * newly made in it (a sandbox, a saved snapshot, a bundle), so that none lands as it is checked for them. Everything
	 * else goes on as before, as the deletion may be refused: then this goes, and else it closes (`closedAt`).
	 */
	readonly closingAt?: number;
}

/** A person's role in an account; its ID is `<accountId>:<userId>`. */
export interface StoredMember {
	readonly id: string;
	readonly accountId: string;
	readonly userId: string;
	readonly role: computeSchema.MemberRole;
	readonly joinedAt: number;
	/**
	 * Tells this membership from any other the person has had or will have here, made at random as they join. Absent from
	 * one an older gateway wrote, which its `joinedAt` tells apart (`membershipOf`).
	 */
	readonly joinId?: string;
}

export interface StoredInvite {
	readonly id: string;
	readonly accountId: string;
	readonly role: computeSchema.MemberRole;
	readonly email?: string;
	/** The SHA-256 hex of the join code. */
	readonly codeHash: string;
	readonly expiresAt: number;
	readonly createdAt: number;
	readonly usedAt?: number;
	readonly usedBy?: string;
	readonly revokedAt?: number;
}

/** A period a sandbox ran: from a start or resume to a stop, pause, error or delete. */
export interface RunPeriod {
	readonly from: number;
	readonly to?: number;
	/**
	 * What an hour of it cost, where that isn't the sandbox's rate now: an upgraded sandbox's isolate run, priced as the
	 * isolate it was. Absent: the sandbox's rate.
	 */
	readonly ratePerHour?: number;
}

/** A CPU and memory reading of a running sandbox. */
export interface StoredSample {
	readonly at: number;
	readonly cpu: number;
	readonly memoryMb: number;
	/**
	 * The highest reading of its span, where it is a mean: CPU 0 to 1, memory in MiB. Absent on a single reading and on a
	 * mean kept before peaks were, whose highest is taken as its mean.
	 */
	readonly cpuMax?: number;
	readonly memoryMbMax?: number;
	/**
	 * A 5-minute mean's (what hosts' ticks are kept as, `at` its start): how many readings it is the mean of. Absent on a
	 * single reading, as samples were kept before hosts sent ticks.
	 */
	readonly readings?: number;
	/**
	 * A mean of 5-minute means folded together once they are a day old (`keptSamples`): the time from `at` it covers,
	 * up to an hour. Absent on a 5-minute mean (it covers `ROLLUP_MS`) and a single reading.
	 */
	readonly spanMs?: number;
	/** The sandbox's own disk in use, in MiB, from a host that sends it; absent from one that doesn't. */
	readonly diskMb?: number;
	/** IO pressure, 0 to 1, from a guest with the figures. */
	readonly io?: number;
	/**
	 * Of `readings`, how many had a disk figure and how many IO pressure, where not all of them did (a guest that
	 * didn't answer in time, one restored from an older snapshot): `diskMb` and `io` are the means of those alone.
	 */
	readonly diskReadings?: number;
	readonly ioReadings?: number;
}

/** A sandbox's highest readings (`StoredSandbox.peak`). */
export interface StoredPeak {
	readonly memoryBytes: number;
	readonly memoryAt: number;
	readonly cpu: number;
}

/** One piece of a sandbox's environment set-up (`StoredSandbox.pendingProvision`). */
export interface ProvisionWork {
	readonly id: string;
	/**
	 * `files`: the environment's secret files at the paths it wins. `repos`: its repositories, cloned (only by a set-up a
	 * caller who may run commands started). `paths`: whatever file wins each of `paths` now (a move changed the winner).
	 */
	readonly kind: "files" | "repos" | "paths";
	readonly environmentId?: string;
	readonly paths?: readonly string[];
}

/** A sandbox: its wire shape (but its cost and usage, worked out when answered) and what the service keeps besides. */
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
	 * The latest `egressRevision` its backend has taken (at its boot, or acknowledging an update). Behind
	 * `egressRevision`, an update didn't get through (its host away, say), and the sweep sends the egress as it is now.
	 */
	readonly egressApplied?: number;
	/**
	 * The last time a boot let go of the memory its commands ran in, so they were ended though it runs again (a start or
	 * a restart on the latest base from paused, a move that restarted it): `generation` counts these (absent: 0), and
	 * `why` is what each command killed so says (`StoredCommand.memoryGeneration`). Written as its new machine is
	 * published (`boot`), once the host has booted it fresh.
	 */
	readonly memoryDropped?: { readonly at: number; readonly generation: number; readonly why: string };
	/**
	 * A boot from its disk under way that lets go of the memory it was paused with once it has booted fresh: `why`, as
	 * `memoryDropped.why` becomes when it is published. Only while it is `starting`: a boot that fails leaves the memory
	 * where it was, and its commands running.
	 */
	readonly memoryDropping?: string;
	/** The write that last took it a place within its account's limit (`updateSandboxWithinLimit`), by its own ID. */
	readonly placeId?: string;
	/**
	 * An ordinary boot of a placed sandbox under way (a start, resume, recovery or restart on the latest base; it is
	 * `starting`): when its gateway last said it was at it (`heartbeatAt`), so one gone quiet (its publish failed, its
	 * host's answer was lost, or the gateway went) is settled by the sweep from what its host has; and, started from
	 * paused, what it was paused as (`paused`), which settling it back to `paused` puts back. Written with its move to
	 * `starting`; any change of its state clears it. A record from before these were kept is given one by the sweep.
	 */
	readonly booting?: {
		readonly heartbeatAt: number;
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
	 * A loss begun and not yet settled (`ComputeServiceOptions.hostLostAfterMs`): the lost host, the create attempt placed
	 * there (for one whose record names no host yet), the `sandbox.lost` event's ID and the state it was lost from, when,
	 * and the host's `lastSeenAt` it was judged lost by (`seenAt`; absent, never seen), the only one its fence lands under
	 * (`SandboxBackend.fenceHost`): once its host is seen again, it is refused for good. Written before its placement is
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
	 * sweep stops it with this reason, as many times as it takes.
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
	 * The latest Git signing version its backend has taken (at its boot, or acknowledging `updateSigning`). Behind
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
	 * (`SandboxBackend.settleMove`), when it began and when its gateway last said it was at it (`heartbeatAt`: one gone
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

export type StoredCommand = computeSchema.Command & {
	readonly accountId: string;
	/** Run detached: its result can be fetched from the backend (`commandResult`) by any gateway. */
	readonly detached?: boolean;
	/** Killed, and its kill not yet taken by its backend: a later kill sends it again. */
	readonly killPending?: boolean;
	/**
	 * Its sandbox's `memoryDropped.generation` (absent: 0) as it started: the memory it runs in. One still running once
	 * its sandbox's generation is past it ran in a memory let go, and is killed, saying why, never taken as lost.
	 */
	readonly memoryGeneration?: number;
	/** Its sandbox was an isolate with `autoUpgrade` when it started: a needsMicrovm end may be run again. */
	readonly autoUpgrade?: true;
	/**
	 * When its end, needing a microVM, was first seen while its sandbox upgrades and it runs again: until its owner records
	 * that end with its run again (`rerunAs`), or `RERUN_CLAIM_MS` passes, no other reader records it ended.
	 */
	readonly rerunPending?: number;
	/**
	 * The ID its run again takes, written while it still runs once its sandbox is upgraded and before its run again is
	 * recorded: only a command still running gets one, so one killed first is never run again, and a kill landing after
	 * it reaches its run again (`killCommand`), which itself starts only while this one still runs.
	 */
	readonly rerunStarting?: string;
	/**
	 * Whether some of each stream was left out as it was recorded (`command-output.ts`), and how long what is kept was
	 * then: `truncated` says only that one was. A gateway from before this leaves it as it is while the stream grows.
	 */
	readonly cut?: {
		readonly [stream in "stdout" | "stderr"]?: { readonly length: number; readonly cut: boolean };
	};
};

/**
 * A snapshot and the backend's reference to its bytes (absent until it is ready), the base image version its root
 * file system is (`TakenSnapshot.base`), answered as the API's `base`, and what a microVM's was made on where its host
 * said (`SnapshotMadeOn`), which the API doesn't answer.
 */
export type StoredSnapshot = Omit<computeSchema.Snapshot, "base" | "hosts"> & {
	readonly ref?: string;
	/**
	 * The host it was taken on, as its backend said (`TakenSnapshot.hostId`): its first holder where `ref` names none (a
	 * saved snapshot's ID alone), its copy there named `<hostId>/<ref>`. Absent for one taken before this was kept, whose
	 * ref names its host, and for a backend with no hosts.
	 */
	readonly hostId?: string;
	readonly base?: string;
	/**
	 * All its files take on its host's disk, those it shares with other snapshots included, as the host last said (a
	 * keep, a live save, a refresh), where `sizeBytes` counts shared files for one holder only. A host's limit on saved
	 * bytes counts each save at this, its full size (`savedBytesOver`). Absent: `sizeBytes`.
	 */
	readonly fullSizeBytes?: number;
	/**
	 * While expiry deletes it (`deleting`): the process whose mark it is, the mark's token, since when; `settling` once its
	 * bytes are being deleted, after which it is never put back.
	 */
	readonly retiring?: {
		readonly by: string;
		readonly token?: string;
		readonly at: number;
		readonly settling?: boolean;
	};
	/**
	 * A saved snapshot's last ask of a host to keep a copy of it (`snapshot-copies.ts`): the host told to fetch it, and
	 * when. Written over the record as it was read, so of the gateways that find a copy missing at once, one asks.
	 */
	readonly copying?: { readonly hostId: string; readonly at: number };
} & SnapshotMadeOn;

export type StoredApiKey = computeSchema.ApiKey & {
	/**
	 * The membership of its person's in its organisation that it was made under (`membershipOf`): it ends with that one,
	 * and works under no later one. Absent for a personal account's key, and for one an older gateway made, which is
	 * taken as made under theirs now unless it is older than that (`madeUnder`).
	 */
	readonly membership?: string;
	/** The SHA-256 hex of the secret. */
	readonly secretHash: string;
	/** The person the key acts for: its maker, or its maker key's person. */
	readonly ownerUserId: string;
};

export type StoredPersonalToken = computeSchema.PersonalToken & {
	/** The SHA-256 hex of the secret. */
	readonly secretHash: string;
	/** The person it acts as. */
	readonly userId: string;
};

export type StoredWebhook = computeSchema.Webhook & {
	/**
	 * `whsec_…`, in the clear: as versions before sealing wrote it, and as a deployment that doesn't seal it does. Read and
	 * written through `StoredSecrets.webhook`; never answered after it is made.
	 */
	readonly secret?: string;
	/** The same, sealed at `sealedAt("webhooks", id, "secret")`. `secret` wins where a record has both. */
	readonly sealedSecret?: SealedValue;
	/** Deliveries in a row that failed every attempt; the webhook is disabled at `DISABLE_AFTER_FAILURES`. */
	readonly consecutiveFailures: number;
};

/** One attempt at a delivery. */
export interface DeliveryAttempt {
	readonly at: number;
	readonly status?: number;
	readonly error?: string;
}

export type StoredDelivery = computeSchema.WebhookDelivery & {
	readonly accountId: string;
	/** The JSON body, sent the same on every attempt. */
	readonly body: string;
	readonly history: readonly DeliveryAttempt[];
	/**
	 * The claim currently sending this delivery, cleared when its attempt finishes: a slow attempt whose claim lapsed
	 * checks this before writing so it never overwrites a newer claim or completion.
	 */
	readonly claimId?: string;
};

/** An account's telemetry export; its ID is the account's. */
export type StoredTelemetry = computeSchema.TelemetryExport & {
	readonly id: string;
	/** In the clear, or empty when they are sealed. Read and written through `StoredSecrets.telemetry`; never answered. */
	readonly headers: { readonly [name: string]: string };
	/** The headers' JSON, sealed at `sealedAt("telemetry", id, "headers")`; their names are in `headerNames`. */
	readonly sealedHeaders?: SealedValue;
};

/** An account's proxy settings; its ID is the account's. */
export type StoredProxy = computeSchema.ProxySettings & {
	readonly id: string;
	/** The upstream's headers, as `StoredTelemetry.headers`. Through `StoredSecrets.upstream`; never answered. */
	readonly upstreamHeaders?: { readonly [name: string]: string };
	/** The same, sealed at `sealedAt("proxies", id, "upstreamHeaders")`; their names are in `upstream.headerNames`. */
	readonly sealedUpstreamHeaders?: SealedValue;
};

/** An environment's variable: a plain one's value, or a protected one's sealed. */
export interface StoredEnvironmentVariable {
	readonly name: string;
	readonly protected: boolean;
	/** A plain variable's value. */
	readonly value?: string;
	/** A protected variable's value, sealed with `environmentAad(id, "variables", name)`. Never answered. */
	readonly sealed?: SealedValue;
	readonly bindings: readonly computeSchema.DestinationBinding[];
	readonly updatedAt: number;
}

/** An environment's secret file; its contents sealed with `environmentAad(id, "files", path)`. */
export interface StoredEnvironmentFile {
	readonly path: string;
	readonly mode: number;
	readonly sizeBytes: number;
	readonly sealed: SealedValue;
	readonly updatedAt: number;
}

/** An environment's host-side Git signing key; its private key and optional passphrase stay sealed at rest. */
export interface StoredEnvironmentGitSigning {
	readonly format: computeSchema.GitSigningFormat;
	readonly keyId: string;
	readonly fingerprint: string;
	readonly publicKey: string;
	readonly allowedEmails: readonly string[];
	/** Sealed with `gitSigningAad(envId, "privateKey")`. Never answered. */
	readonly sealedKey: SealedValue;
	/** Sealed with `gitSigningAad(envId, "passphrase")`. Never answered. */
	readonly sealedPassphrase?: SealedValue;
	readonly version: number;
	readonly updatedAt: number;
}

export interface StoredEnvironment {
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly description?: string;
	readonly variables: readonly StoredEnvironmentVariable[];
	readonly files: readonly StoredEnvironmentFile[];
	readonly repos: readonly computeSchema.EnvironmentRepo[];
	readonly grants: readonly computeSchema.EgressGrant[];
	readonly gitSigning?: StoredEnvironmentGitSigning;
	/** Moves on with every change to its protected variables, so a host knows its copy of them is stale. */
	readonly secretsVersion: number;
	/** Moves on with every change to its Git signing key (set, rotate, update or remove). */
	readonly signingVersion?: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

/**
 * The key no two environments may share, an account's and a name: the store refuses a write that would give a second
 * environment one (`UniqueViolation`), in the write itself, so a create or rename on any gateway, however delayed,
 * never commits a name another environment holds.
 */
export const environmentNameKey = (environment: { readonly accountId: string; readonly name: string }) =>
	JSON.stringify([environment.accountId, environment.name]);

/** A write the store refused because it would give a second record a key another holds (an environment's or template's name). */
export class UniqueViolation extends Error {
	constructor(kind: string) {
		super(`Another ${kind} record has that key`);
		this.name = "UniqueViolation";
	}
}

/** A template: its current version and spec (every default filled in), and its versions beside it. */
export interface StoredTemplate {
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly description?: string;
	readonly version: number;
	readonly spec: computeSchema.TemplateSpec;
	/**
	 * Moves on with each rebuild: part of its snapshots' IDs (`templateSnapshotId`), so a rebuild's builds never meet the
	 * ones it threw away.
	 */
	readonly cacheEpoch: number;
	/** The person it belongs to: its maker, or the person whose key made it. Its builds use the shared hosts they may. */
	readonly ownerUserId: string;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly createdBy: computeSchema.Sandbox["createdBy"];
	/**
	 * When its retirement (its deletion, or its account's) began: from then it is gone to every caller and every build,
	 * and its record is kept, last, until its versions and cache entries have gone, so a retirement cut short is
	 * finished by a sweep.
	 */
	readonly retiredAt?: number;
}

/**
 * The key no two templates may share, an account's and a name, kept as an environment's is (`environmentNameKey`): the
 * store refuses a write that would give a second template of the account the name (`UniqueViolation`).
 */
export const templateNameKey = (template: { readonly accountId: string; readonly name: string }) =>
	JSON.stringify([template.accountId, template.name]);

/** One version of a template, never changed; its ID is `<templateId>@<version>`. */
export interface StoredTemplateVersion {
	readonly id: string;
	readonly templateId: string;
	readonly version: number;
	readonly spec: computeSchema.TemplateSpec;
	readonly createdAt: number;
	readonly createdBy: computeSchema.Sandbox["createdBy"];
	/** The SQL store's mark of the one write attempt that recorded it, which tells that attempt it was its own. */
	readonly writeId?: string;
}

/**
 * A template snapshot (a cache entry, never a user snapshot): its wire shape, its account, the backend's reference
 * to its bytes once it is built, and what it was made on where its host said (`SnapshotMadeOn`), which the API doesn't
 * answer.
 */
export type StoredTemplateSnapshot = Omit<computeSchema.TemplateSnapshot, "state"> & {
	/**
	 * Its wire states, and `deleting`: thrown away (`discarded` on the wire) with its bytes, at `ref` (or, its build
	 * never having answered, under its ID on its host), not yet deleted from its host; every sweep tries again until they
	 * are, whether its template is still there or not.
	 */
	readonly state: computeSchema.TemplateSnapshotState | "deleting";
	readonly accountId: string;
	readonly ref?: string;
	/**
	 * When its host had no room for its build (`exhausted`), which left it `queued` with no gateway working on it: the
	 * first reconcile `TEMPLATE_BUILD_RETRY_MS` after claims it and tries again.
	 */
	readonly deferred?: number;
	/**
	 * Thrown away (`deleting`) while it built: when its build's lease ends (`TEMPLATE_BUILD_LEASE_MS` from `startedAt`).
	 * Until then its bytes are left to its build, which holds them on its host and deletes them when it ends; after, its
	 * gateway is taken to have died with it, and a sweep deletes them by its ID.
	 */
	readonly buildLeaseEnds?: number;
	/**
	 * A custom image's: the key's hash it was claimed under, before its build named the image's digest. Its `keyHash`
	 * covers the digest once its build has answered (`key.imageDigest`); a reconcile wants it by this one. Absent, its
	 * `keyHash`.
	 */
	readonly claimHash?: string;
	/** A custom image's root filesystem on its host, which a fresh boot there boots (`SandboxTemplateBoot.rootfsKey`). */
	readonly rootfsKey?: string;
} & SnapshotMadeOn;

/** A template as `TemplateWrites.update` changes it, and the version the change makes when it makes one. */
export interface TemplateChange {
	readonly template: StoredTemplate;
	/** The template's new version (`<templateId>@<version>`), present only when the change moves its version on. */
	readonly version?: StoredTemplateVersion;
}

/**
 * Writes of a template that record a version of it: the template and its version are written together or not at all,
 * so no template is at a version its history lacks, and no version is recorded that its template never reached. Each
 * throws `UniqueViolation` for a write that would give the template a name another of its account holds
 * (`templateNameKey`).
 */
export interface TemplateWrites {
	/** Inserts a new template and its first version; false, writing neither, when a template has its ID. */
	insert(template: StoredTemplate, version: StoredTemplateVersion): Promise<boolean>;
	/**
	 * Changes a template as `Collection.update` does, and records the change's version in the same write when it gives
	 * one. A version already recorded under that ID is kept as it is.
	 */
	update(
		id: string,
		change: (current: StoredTemplate) => TemplateChange | undefined,
	): Promise<StoredTemplate | undefined>;
}

/** A base image's channel; its ID is `<image>:<channel>`. */
export type StoredTemplateBase = computeSchema.TemplateBaseChannel & { readonly id: string };

/** One entry of a sandbox's egress log, as its host reported it; the newest `MAX_EGRESS_ENTRIES` are kept per sandbox. */
export type StoredEgressEntry = computeSchema.EgressEntry & {
	readonly sandboxId: string;
	readonly accountId: string;
};

/** A host, its disk as it measured it (`BackendDiskUsage`), answered split by the snapshot records (`hostView`). */
export type StoredHost = Omit<computeSchema.Host, "diskUsage"> & {
	readonly diskUsage?: BackendDiskUsage;
	/**
	 * Counts its drains and undrains, each taking the next here before its registry is told, with it: the registry takes
	 * a drain or undrain only over an older one's, so one held up can't undo a later one there. A move to another pool
	 * lands only under the count its check of the host's sandboxes was made under, still draining, so admission stayed
	 * shut from the check to the move.
	 */
	readonly drainEpoch?: number;
	/**
	 * When it was last moved to another pool (`moveHost`); absent for a host never moved. A template's root filesystem it
	 * reports with no pool stamp (made before hosts stamped them) is its pool's only while this is absent
	 * (`DiskHolders.recordHoldings`).
	 */
	readonly poolSince?: number;
	/**
	 * When a gateway that had only just started found it away past its deadline: it has a while from then to come back
	 * (`HOST_RETURN_MS`), whichever gateway looks next. Of no account once it has been seen since.
	 */
	readonly overdueAt?: number;
	/** When its sandboxes were all counted as lost with it (`markLostHosts`). Of no account once it has been seen since. */
	readonly lostMarkedAt?: number;
};

export interface StoredJoinToken {
	readonly id: string;
	/** The SHA-256 hex of the token. */
	readonly tokenHash: string;
	readonly name?: string;
	readonly labels: { readonly [key: string]: string };
	readonly expiresAt: number;
	readonly createdAt: number;
	readonly usedAt?: number;
	/**
	 * The account an account's join token joins the host to: only its sandboxes run there. Absent for a super-admin's
	 * join token, whose host is shared by every account.
	 */
	readonly accountId?: string;
	/** Who made it, for an account's join token. */
	readonly createdBy?: string;
	/** The membership it was made under, in an organisation (`membershipOf`): absent on one an older gateway made. */
	readonly membership?: string;
	/** The host that spent it. */
	readonly hostId?: string;
	/** The pool the host joins (`StoredPool`); absent, its owner's default pool. */
	readonly poolId?: string;
}

/** What decides whether an account's join token is still good: its account, and its maker's place there. */
export interface JoinTokenMaker {
	readonly account?: StoredAccount;
	readonly member?: StoredMember;
	/** Their account's deletion, once begun. */
	readonly deletion?: StoredDeletion;
}

/** Whose pools the deployment's own are: its shared hosts'. No account's ID is this. */
export const OPERATOR_POOLS = "operator";

/**
 * A pool: a set of an account's hosts, or of the deployment's shared hosts, each host in exactly one
 * (`StoredHost.poolId`). docs/design/disk-store.md, "Pools".
 */
export interface StoredPool {
	readonly id: string;
	/** The account whose pool it is, or `OPERATOR_POOLS` for the deployment's. */
	readonly owner: string;
	/** Unique among its owner's pools (`poolNameKey`). */
	readonly name: string;
	readonly createdAt: number;
	/**
	 * When it was made its owner's default pool: of an owner's pools, the one made so latest is the default. Absent from
	 * a pool that never was.
	 */
	readonly defaultAt?: number;
	/**
	 * Whether its hosts sync with each other: those that run the mesh peer over WireGuard (docs/design/disk-store.md,
	 * "2a. The mesh"). Off (absent) by default.
	 */
	readonly sync?: boolean;
	/**
	 * The most vCPUs each of its hosts may book for each of its CPUs: placement counts a host past it as full
	 * (`Pool.vcpusPerCpu`). Absent: no cap.
	 */
	readonly vcpusPerCpu?: number;
	/**
	 * How placement chooses among its hosts (`Pool.placement`): `balanced` spreads its sandboxes evenly, a sticky disk's
	 * head or a template's snapshot only deciding between hosts as full. Absent: `warm`, the default.
	 */
	readonly placement?: "balanced";
}

/** The key no two pools may share: an owner's and a name, so the store refuses a second pool of a name in an owner. */
export const poolNameKey = (pool: { readonly owner: string; readonly name: string }) => `${pool.owner}\n${pool.name}`;

export type StoredEvent = computeSchema.Event;

/**
 * How long an event's outbox record is left to the gateway that stored it before a dispatcher queues its deliveries, and
 * how long a dispatcher that does holds it. Queueing normally takes milliseconds; a slower one queued twice adds nothing.
 */
export const OUTBOX_GRACE_MS = 30_000;

/**
 * An event whose webhook deliveries may not be queued yet: its outbox record, whose ID is the event's. It is written with
 * the event (`EventWrites.put`) and deleted once the event's deliveries are queued, so one still there after a while is
 * an event a gateway stored and then died (or failed to queue) before queueing them. A dispatcher's `drain()` queues
 * those (`webhooks.ts`).
 */
export interface StoredEventOutbox {
	readonly id: string;
	readonly accountId: string;
	/** The event's `createdAt`. */
	readonly createdAt: number;
	/**
	 * Until when it is left to whoever holds it: the gateway that stored the event, for `OUTBOX_GRACE_MS`, then a dispatcher
	 * queueing its deliveries. Absent on one an older gateway wrote: nobody does.
	 */
	readonly claimedUntil?: number;
}

/** When an outbox record is due to have its deliveries queued by any dispatcher. */
export const outboxDue = (record: StoredEventOutbox): number => record.claimedUntil ?? record.createdAt;

/** The outbox record written with `event`. */
export const eventOutboxOf = (event: StoredEvent): StoredEventOutbox => ({
	id: event.id,
	accountId: event.accountId,
	createdAt: event.createdAt,
	claimedUntil: event.createdAt + OUTBOX_GRACE_MS,
});

/**
 * Whether `webhook` takes `event`: its account's, enabled, and subscribed to its type. What a dispatcher queues a
 * delivery for, and what `EventWrites.put` writes an outbox record for.
 */
export const webhookWants = (webhook: StoredWebhook, event: StoredEvent): boolean =>
	webhook.accountId === event.accountId && webhook.enabled && webhook.events.includes(event.type);

/**
 * An event's write: the event and its outbox record (`StoredEventOutbox`) together or not at all, so no event is stored
 * that nothing will queue the deliveries of.
 */
export interface EventWrites {
	/**
	 * Stores the event, replacing one with its ID, and in the same write its outbox record (unclaimed), when a webhook
	 * wants it then (`webhookWants`): an event no webhook wants has no delivery to queue, and costs no record. Answers
	 * the enabled webhooks subscribed to the event when the write already read them (or `[]` when none wants it), or
	 * `undefined` when the caller should look them up. Storing an event again under its ID adds no delivery: deliveries'
	 * IDs come from the event's and the webhook's.
	 */
	put(event: StoredEvent): Promise<readonly StoredWebhook[] | undefined>;
}

/**
 * The events a change of a sandbox's record says, written with it (`SandboxCollection.update`), each with its outbox
 * record: the change and its events land together or not at all, so no failure or restart leaves a change whose event
 * nobody will write.
 */
export interface Says {
	/**
	 * The events, from the record as it is written and as it was. Asked again whenever the change is made again; only those
	 * of the change that lands are stored.
	 */
	events(written: StoredSandbox, was: StoredSandbox): readonly StoredEvent[];
	/** Told of each event once it has landed, with `wanted` as `EventWrites.put` answers it; the write waits for it. */
	stored(event: StoredEvent, sandbox: StoredSandbox, wanted: readonly StoredWebhook[] | undefined): Promise<void>;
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

/**
 * A delete's claim on a record (mounts): while it is fresh, a create mounting the source refuses, so the delete's count
 * of sandboxes mounting it can't miss one. A claim older than a minute is a delete that never finished, and ignored.
 */
export interface DeleteClaim {
	readonly token: string;
	readonly at: number;
}

/**
 * A bundle an account uploaded (mounts): its ID is `<accountId>/<digest>`, so an account has a digest once. Its bytes
 * are the bundle store's, kept as `generation` of the digest, which this record alone owns: they are kept before it is
 * published and removed only once it is gone, so they are there for as long as it is.
 */
export interface StoredBundle {
	readonly id: string;
	readonly accountId: string;
	/** `sha256:<hex>`. */
	readonly digest: string;
	readonly sizeBytes: number;
	readonly createdAt: number;
	readonly createdBy?: string;
	/** The generation of the digest its bytes are kept as (`BundleBlobStore`). Absent: 0, from before generations. */
	readonly generation?: number;
	readonly deleting?: DeleteClaim;
}

/** A bucket an account's sandboxes may mount prefixes of (mounts). Its credentials are sealed, and never answered. */
export interface StoredBucketSource {
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly provider: computeSchema.BucketProvider;
	readonly bucket: string;
	readonly endpoint?: string;
	readonly region?: string;
	/** The credentials' JSON, sealed at `bucketSources:<id>:credentials`. */
	readonly credentials?: SealedValue;
	readonly createdAt: number;
	readonly deleting?: DeleteClaim;
}

/**
 * A signed file URL (mounts): its ID is the SHA-256 hex of its token, which only its answer shows. It is for one file
 * of one sandbox, one way, until `expiresAt`.
 */
export interface StoredFileUrl {
	readonly id: string;
	readonly sandboxId: string;
	readonly accountId: string;
	/** Absolute. */
	readonly path: string;
	/** `GET` downloads the file, `PUT` uploads it. */
	readonly method: "GET" | "PUT";
	readonly expiresAt: number;
	readonly createdAt: number;
	/**
	 * Who made it (`encodeGrantee`): checked again each time it is used. Such a URL's ID is `boundFileUrlId`'s, so a
	 * gateway from before it never finds it. Absent from one made before it was kept, whose ID is its token's SHA-256.
	 */
	readonly grantee?: string;
}

/**
 * A deployment-wide setting, by name: `publicUrl`, where hosts reach the control plane, ahead of the deployment's own,
 * as a super-admin changed it in the console; `bundleStore`, the mark the first gateway to keep a bundle left in its
 * bundle store, which any gateway's must hold for it to keep, serve or remove bundles' bytes (`BundleBlobStore.mark`);
 * `sealKeys`, the IDs of the secrets keys that may have sealed a stored value (`resealing.ts`).
 */
export interface StoredSetting {
	/**
	 * `grantKey`: the control plane's Ed25519 key for fetch grants (`grants.ts`), made by the first gateway that needs it
	 * and claimed (`insert`), so every gateway over one database signs with the same key. `value` is its public key, and
	 * `sealed` its private key, sealed with the deployment's secrets key. A rotation writes `next` in one conditional
	 * write (`update`); once `next.from` has passed it is the key that signs and the one before it is retired, whether or
	 * not a later write has moved them into `value` and `retired` yet (`disk-holders.ts`).
	 */
	readonly id: "publicUrl" | "bundleStore" | "grantKey" | "sealKeys";
	readonly value: string;
	/** A value kept sealed beside `value`: the grant key's private key. */
	readonly sealed?: SealedValue;
	/** When the grant key in `value` began signing (absent: `updatedAt`). Only `grantKey` has it. */
	readonly since?: number;
	/**
	 * The grant key a rotation published, which signs from `from` (milliseconds since the epoch): its public key and its
	 * private key, sealed as `sealed` is. Only `grantKey` has it.
	 */
	readonly next?: { readonly publicKey: string; readonly sealed: SealedValue; readonly from: number };
	/**
	 * The grant keys rotated out, by their public keys, each still accepted until `until` (milliseconds since the epoch)
	 * so grants signed with it just before stay good for their lifetime. Only `grantKey` has them.
	 */
	readonly retired?: readonly { readonly publicKey: string; readonly until: number }[];
	readonly updatedAt: number;
	readonly updatedBy: string;
}

/**
 * A person's account deletion, from when it is accepted until everything of theirs has gone: its ID is their user ID.
 * The deletion is carried on from here, by the call that started it and then by the sweep, never by the person (who
 * can't sign in once it exists), so one that fails partway is finished all the same.
 */
export interface StoredDeletion extends DeletionJob {
	/**
	 * `running` until its last pass is done; then `done`, kept for good, with nothing of the person's but their user ID,
	 * so that ID is never let in, made afresh or honoured on a key again (`authenticate`, `ownerRemains`).
	 */
	readonly stage: "running" | "done";
	readonly personalAccountId: string;
	readonly name: string;
	readonly email?: string;
}

/**
 * An organisation's deletion, from when its owner asks for it until everything it had has gone: its ID is the account's.
 * It is carried on as a person's is, and removed once done: an account's ID is random, and never made again.
 */
export interface StoredOrganisationDeletion extends DeletionJob {
	readonly stage: "running";
}

/** What carrying on a deletion, pass by pass, keeps of how far it is and who has it. */
export interface DeletionJob {
	readonly id: string;
	readonly startedAt: number;
	/** When its first pass finished; its last pass, which clears what writes already under way left, comes after. */
	readonly clearedAt?: number;
	/** When it is due to be carried on (`sweep`). */
	readonly dueAt: number;
	readonly attempts: number;
	readonly lastError?: string;
	/** Who is carrying it on, until when: one gateway at a time. */
	readonly lease?: { readonly token: string; readonly until: number };
}

/**
 * What is still to do for someone who is out of an organisation, removed, having left it or having deleted their
 * account: their keys there revoked and their private sandboxes stopped. Its ID is the membership's, which it takes the
 * place of in one write (`OwnerWrites.remove`), and it stays until all of it is done. The call that removes them
 * finishes it, and the sweep does should that gateway stop first. Nothing waits on it for safety: a key without its
 * person's membership is refused already (`ownerRemains`).
 */
export interface StoredDeparture {
	readonly id: string;
	readonly accountId: string;
	readonly userId: string;
	readonly startedAt: number;
	/** When the sweep takes it up, moved on by each pass that takes it: one gateway at a time. */
	readonly dueAt: number;
}

/** One sandbox of a host's evacuation (`StoredEvacuation`), as the API's `HostEvacuationSandbox` and what it was. */
export interface StoredEvacuationSandbox {
	readonly sandboxId: string;
	readonly accountId: string;
	readonly name?: string;
	readonly type: computeSchema.SandboxType;
	/** Who may see it, as its record said when taken: the view names it only to them. */
	readonly visibility?: StoredSandbox["visibility"];
	readonly ownerUserId?: string;
	readonly state: computeSchema.HostEvacuationSandbox["state"];
	readonly reason?: string;
	readonly hostId?: string;
	readonly keptMemory?: boolean;
	/** The moves of it begun and ended without an answer (a gateway gone): it is tried again up to a few times. */
	readonly attempts?: number;
	/** Its claim while `moving`, this evacuation's: a move's outcome lands only on the claim that began it. */
	readonly claim?: string;
}

/**
 * Moving every sandbox off a draining host (`POST /hosts/{hostId}/evacuation`): its ID is the host's, one at a time,
 * the last kept once it ends. Carried on by one gateway at a time (`lease`), by the call that began it and then by the
 * sweep, so it outlives a control plane restart: each move is the sandbox's own (`StoredSandbox.moving`), settled as
 * any is, and read back from the sandbox's record.
 */
export interface StoredEvacuation {
	readonly id: string;
	/** This evacuation, of those the host has had: a later one's writes never land on an earlier one's record. */
	readonly run: string;
	readonly state: computeSchema.HostEvacuationState;
	readonly reason?: string;
	readonly startedAt: number;
	readonly endedAt?: number;
	/**
	 * Who began it, whose moves it makes: a super-admin (the deployment's hosts) or the account's admin, and the scopes
	 * their key or personal access token was held to (`scopes`), which its moves are held to as well.
	 */
	readonly by: {
		readonly userId: string;
		readonly superAdmin: boolean;
		readonly scopes?: readonly computeSchema.ApiKeyScope[];
	};
	readonly sandboxes: readonly StoredEvacuationSandbox[];
	/** Who is carrying it on, until when: one gateway at a time. */
	readonly lease?: { readonly token: string; readonly until: number };
}

/**
 * A gateway replica's claim to export one numbered usage tick: its ID is `usageClaimId` of the host, the tick's `run`
 * and its `seq`. A replica taking a tick straight from its host claims it (`insert`) once nothing can stop the tick
 * going into its series, and exports it only if the claim is its own (`owner`, that process's): a tick the host sends
 * again to another replica after a reconnect, which the first claimed, is only drawn there. So each tick is exported
 * once however the replicas pass ticks on to each other, and a claim whose answer was lost is still known as its own.
 * Removed once `keepUntil` has passed, when the host can no longer send it again.
 */
export interface StoredUsageClaim {
	readonly id: string;
	readonly hostId: string;
	readonly owner: string;
	readonly keepUntil: number;
}

/** The ID of the claim to tick `seq` of `run` from `hostId` (`StoredUsageClaim`). */
export const usageClaimId = (hostId: string, run: string, seq: number): string => `${hostId}:${run}:${seq}`;

/** A device sign-in (`kantel login` in a browser); its ID is the SHA-256 hex of its device code. */
export interface StoredDeviceLogin {
	readonly id: string;
	/**
	 * `ABCD-EFGH`, as the device shows it: an API key's sign-in's. A personal token's keeps it in `personalUserCode`
	 * instead, which a gateway from before personal tokens never looks up, so it can't approve one as an API key.
	 */
	readonly userCode?: string;
	readonly personalUserCode?: string;
	readonly clientName: string;
	readonly state: computeSchema.DeviceLoginState;
	readonly createdAt: number;
	readonly expiresAt: number;
	/** It asked for a personal access token rather than an API key. */
	readonly personal?: boolean;
	/** The key, or personal token, made when it was approved, and its secret until the device collects it. */
	readonly apiKeyId?: string;
	readonly personalTokenId?: string;
	readonly secret?: string;
	readonly decidedBy?: string;
	readonly collectedAt?: number;
}

/**
 * An idempotent call's key, claimed (`insert`) before the call does its work, and then its first answer; its ID is
 * `<caller>:<operation>:<key>`.
 */
export interface StoredIdempotency {
	readonly id: string;
	/**
	 * The answer's JSON, once the first call has answered; absent while it is still working. For an answer that holds a
	 * secret, the JSON of the answer sealed (`secret: "sealed"`), or `null` when it wasn't kept (`"withheld"`).
	 */
	readonly body?: string;
	/** The answer held a secret: kept sealed with the deployment's secrets key, or, with none, not kept. */
	readonly secret?: "sealed" | "withheld";
	/** The SHA-256 of the request it was for (path parameters, query and body); absent on keys kept before. */
	readonly fingerprint?: string;
	readonly createdAt: number;
	/** While it is working: who holds the claim (a random ID), so only the holder renews it. */
	readonly claim?: string;
	/**
	 * While it is working: when the claim lapses unless the holder renews it, so a gateway that died mid-call doesn't
	 * hold the key for ever; another call may then take the claim over.
	 */
	readonly claimExpiresAt?: number;
}

/** Where a newest-first page ended: the last record's timestamp and its place in the store. */
export interface NewestCursor {
	readonly at: number;
	readonly seq: number;
}

export interface CommandsPageOptions {
	readonly limit: number;
	/** Strictly past this, or past the first `offset` (an older gateway's cursor). */
	readonly after?: NewestCursor;
	readonly offset?: number;
	/** Only those started at or after this, and those of these IDs. */
	readonly since?: number;
	readonly also?: readonly string[];
	readonly outputBytes: number;
	/** Stops after the command that takes the page to this many bytes of JSON: one at least is answered. */
	readonly maxBytes: number;
}

export interface CommandsPage {
	readonly items: ListedCommand[];
	/** Where the next page starts; absent when nothing follows. */
	readonly next?: NewestCursor;
}

/** The kinds whose lists the API pages by a cursor, and whose each list is. */
export type PagedKind = "sandboxes" | "events" | "snapshots" | "deliveries" | "commands" | "egress";
export type PagedBy = { readonly accountId: string } | { readonly sandboxId: string } | { readonly webhookId: string };

/** One newest-first batch keyed by `NewestCursor`, and where the next batch starts. */
export interface NewestPage<T> {
	readonly items: T[];
	readonly next?: NewestCursor;
}

/**
 * Fast-path egress log writes on SQL stores: batch-inserts and trims in SQL without loading a sandbox's whole log into
 * memory, deletes one sandbox's log in one statement, and prunes expired egress of deleted
 * sandboxes in bounded cursor batches.
 */
export interface EgressWrites {
	/** Adds these entries, all of one account, to their sandboxes' logs. */
	append(entries: readonly StoredEgressEntry[]): Promise<void>;
	/** Leaves the sandbox's log its newest `maxEntries`. It reads that many places however few go, so not at every append. */
	trim(sandboxId: string, maxEntries: number): Promise<void>;
	deleteForSandbox(sandboxId: string): Promise<void>;
	pruneDeleted(
		afterSeq: number,
		before: number,
		limit: number,
	): Promise<{ readonly removed: number; readonly nextAfterSeq: number; readonly done: boolean }>;
}

/** Reads of the egress log, by the indexes it has: `egress-log.ts` makes one log of several sandboxes' with them. */
export interface EgressReads {
	/** The next `take` places in each sandbox's log, newest first, strictly past `after`; one list for each asked for. */
	places(
		logs: readonly { readonly sandboxId: string; readonly after?: NewestCursor }[],
		take: number,
	): Promise<readonly (readonly NewestCursor[])[]>;
	/** The entries at these places in the store, by place. One trimmed since is missing. */
	at(seqs: readonly number[]): Promise<ReadonlyMap<number, StoredEgressEntry>>;
	/** The ID of the account's last entry to arrive, where a reader of what arrives from now on begins; `""` for none. */
	arrivals(accountId: string): Promise<string>;
	/**
	 * The account's entries that arrived after its entry `last`, in the order they did, and the last of them, where the
	 * next read begins. None where more than `limit` did, or `last` is gone, or isn't the account's: the log is to be read
	 * again.
	 */
	arrived(
		accountId: string,
		last: string,
		limit: number,
	): Promise<{ readonly entries: readonly StoredEgressEntry[]; readonly last: string } | undefined>;
}

/**
 * Removes records nothing can read any more, a small batch at a time, by the indexes the store has for its reads: it has
 * none of its own, as each would cost every write of these busy kinds. Each answers where the next batch begins, or no
 * `next` once there is nothing more to remove for now.
 */
export interface ExpiryWrites {
	/**
	 * Of the oldest records after `afterSeq`, those made before `before`: idempotency keys, or deliveries no longer
	 * `pending`. Records go in as they are made, so it ends at the first one that is newer.
	 */
	pruneOldest(
		kind: "idempotency" | "deliveries",
		afterSeq: number,
		before: number,
	): Promise<{ readonly removed: number; readonly next?: number }>;
	/**
	 * The commands, with their output, of the next sandbox after `afterSandboxId` (`""`: the first) that has any, if it
	 * was deleted and last ran before `before`, or its record is gone. A deleted sandbox's commands can't be read.
	 */
	pruneCommandsOfDeleted(
		afterSandboxId: string,
		before: number,
	): Promise<{ readonly removed: number; readonly next?: string }>;
}

/** What a sandbox's running time and its cost are worked out from. */
export type SandboxRuns = Pick<StoredSandbox, "id" | "type" | "state" | "runs" | "resources" | "shape" | "size">;

/** What of a sandbox its readings are answered from, and who may see them decided by (`ComputeStore.sandboxesRead`). */
export type ReadSandbox = Pick<
	StoredSandbox,
	| "id"
	| "name"
	| "accountId"
	| "state"
	| "hostId"
	| "ownerUserId"
	| "visibility"
	| "createdBy"
	| "resources"
	| "samples"
>;

/** What of a sandbox decides who may see it, and its name (`ComputeStore.sandboxesSeen`). */
export type SeenSandbox = Omit<ReadSandbox, "resources" | "samples">;

/** Where a page of `ComputeStore.sandboxRuns` ended: the last sandbox's last run's end, and its place in the store. */
export interface SandboxRunsCursor {
	readonly endedAt: number;
	readonly seq: number;
}

/** Every record the compute plane keeps. */
export interface ComputeStore {
	/**
	 * The records outlast the process (SQL). Sealed values then need the deployment's own key: a key made at random for
	 * one process would leave them unreadable after a restart.
	 */
	readonly persistent?: boolean;
	readonly users: Collection<StoredUser>;
	/**
	 * Reads a user's `users` and `deletions` records together in one store lookup (`authenticate`, `liveToken`), and
	 * optionally their `accounts` and `members` records for `accountId` (`watchEvents`), cutting multiple point reads
	 * down to one without caching.
	 */
	loadPerson(
		userId: string,
		accountId?: string,
	): Promise<{
		readonly user?: StoredUser;
		readonly deletion?: StoredDeletion;
		readonly account?: StoredAccount;
		readonly member?: StoredMember;
	}>;
	/**
	 * Reads an API key (by `secretHash` or `id`) together with its owner's deletion, account and membership in one store
	 * lookup (`authenticate`, `liveKeyPrincipal`), cutting four reads down to one without caching.
	 */
	loadApiKey(by: { readonly secretHash: string } | { readonly id: string }): Promise<{
		readonly key?: StoredApiKey;
		readonly deletion?: StoredDeletion;
		readonly account?: StoredAccount;
		readonly member?: StoredMember;
	}>;
	readonly accounts: Collection<StoredAccount>;
	readonly members: Collection<StoredMember>;
	readonly invites: Collection<StoredInvite>;
	readonly sandboxes: SandboxCollection;
	readonly commands: Collection<StoredCommand>;
	readonly snapshots: Collection<StoredSnapshot>;
	readonly apiKeys: Collection<StoredApiKey>;
	readonly personalTokens: Collection<StoredPersonalToken>;
	readonly webhooks: Collection<StoredWebhook>;
	readonly deliveries: Collection<StoredDelivery>;
	readonly telemetry: Collection<StoredTelemetry>;
	readonly proxies: Collection<StoredProxy>;
	readonly hosts: Collection<StoredHost>;
	readonly joinTokens: Collection<StoredJoinToken>;
	/**
	 * Changes a join token as `joinTokens.update` does, by `change`, which is given what its maker's place in its account
	 * is then too, and only while that stays so: a removal, a demotion or a deletion that lands first refuses it.
	 */
	updateJoinToken(
		id: string,
		change: (token: StoredJoinToken, maker: JoinTokenMaker) => StoredJoinToken | undefined,
	): Promise<StoredJoinToken | undefined>;
	/** No two with one owner and name (`poolNameKey`): a write that would make two throws. */
	readonly pools: Collection<StoredPool>;
	readonly events: Collection<StoredEvent>;
	/** Events whose webhook deliveries may not be queued yet. An event is written with its record through `eventWrites`. */
	readonly eventOutbox: Collection<StoredEventOutbox>;
	/** An event and its outbox record, written together. */
	readonly eventWrites: EventWrites;
	readonly idempotency: Collection<StoredIdempotency>;
	readonly deviceLogins: Collection<StoredDeviceLogin>;
	/** No two with one account and name (`environmentNameKey`): a write that would make two throws. */
	readonly environments: Collection<StoredEnvironment>;
	readonly egress: Collection<StoredEgressEntry>;
	/** Batched egress writes, per-sandbox trims and dead-sandbox pruning. */
	readonly egressWrites: EgressWrites;
	readonly egressReads: EgressReads;
	/**
	 * The place among its kind's (`seq`) of the record a list's cursor names, if it is there and is `of`'s. A place in the
	 * whole store: never to be answered, or read from what a caller sent.
	 */
	seqOf(kind: PagedKind, id: string, of: PagedBy): Promise<number | undefined>;
	/** Removes what would otherwise be kept for ever (`expiry.ts`). */
	readonly expiry: ExpiryWrites;
	/** Mounts' bundles, bucket sources and signed file URLs (experimental). */
	readonly bundles: Collection<StoredBundle>;
	readonly bucketSources: Collection<StoredBucketSource>;
	readonly fileUrls: Collection<StoredFileUrl>;
	readonly settings: Collection<StoredSetting>;
	/**
	 * No two with one account and name (`templateNameKey`): a write that would make two throws. A write that makes a
	 * version goes through `templateWrites`.
	 */
	readonly templates: Collection<StoredTemplate>;
	readonly templateVersions: Collection<StoredTemplateVersion>;
	/** A template and its version, written together. */
	readonly templateWrites: TemplateWrites;
	/** Template snapshots: a cache, apart from `snapshots`, which the template code never reads or writes. */
	readonly templateSnapshots: Collection<StoredTemplateSnapshot>;
	readonly templateBases: Collection<StoredTemplateBase>;
	/** Which replica exports each numbered usage tick (`StoredUsageClaim`). */
	readonly usageClaims: Collection<StoredUsageClaim>;
	/**
	 * Projects the fields the sweep inspects for every sandbox in `SWEEP_SANDBOX_STATES`, oldest first (`seq` ascending),
	 * in one indexed read without parsing full records or their metric samples.
	 */
	listSandboxesForSweep(): Promise<SweepSandboxSummary[]>;
	/**
	 * Counts how many of `accountId`'s sandboxes (deleted included) name each snapshot in `source.snapshotId` or
	 * `upgradedFrom.snapshotId`, of `snapshotIds`.
	 */
	snapshotUses(accountId: string, snapshotIds: readonly string[]): Promise<Map<string, number>>;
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
	/**
	 * Deletes up to `limit` expired `usageClaims` (`keepUntil < before`) in the database without loading them into
	 * memory; answers how many rows were removed.
	 */
	pruneUsageClaims(before: number, limit: number): Promise<number>;
	/** Account deletions under way (`StoredDeletion`). */
	readonly deletions: Collection<StoredDeletion>;
	/** Members' removals not finished yet (`StoredDeparture`). */
	readonly departures: Collection<StoredDeparture>;
	/** Organisations' deletions under way (`StoredOrganisationDeletion`). */
	readonly organisationDeletions: Collection<StoredOrganisationDeletion>;
	/** Each host's last evacuation (`StoredEvacuation`), by the host's ID. */
	readonly evacuations: Collection<StoredEvacuation>;
	/** GitHub Actions runners (`github-runners.ts`): the integrations, the jobs their webhooks told of, and their runners. */
	readonly githubRunners: Collection<StoredGithubRunners>;
	/** Stores a new integration and the key its runners act through: both, or neither. */
	connectGithubRunners(record: StoredGithubRunners, key: StoredApiKey): Promise<void>;
	readonly githubRunnerJobs: Collection<StoredGithubRunnerJob>;
	/**
	 * Returns up to `limit` newest `githubRunnerJobs` of `integrationId`, ordered by `queuedAt DESC, jobId DESC`
	 * directly in the database without loading older jobs into memory.
	 */
	listRecentGithubRunnerJobs(integrationId: string, limit: number): Promise<StoredGithubRunnerJob[]>;
	/**
	 * Deletes up to `limit` ended (`completed` or `ignored`) `githubRunnerJobs` of `integrationId` whose `updatedAt < before`
	 * directly in the database without loading them into memory; answers how many rows were removed.
	 */
	pruneGithubRunnerJobs(integrationId: string, before: number, limit: number): Promise<number>;
	readonly githubRunnerMachines: Collection<StoredGithubRunnerMachine>;
	/**
	 * Sticky disks and their versions (docs/design/disk-store.md). A write that makes a disk, tombstones one or records a
	 * version goes through `stickyDiskWrites`, with the disk's name claim or its version.
	 */
	readonly stickyDisks: Collection<StoredStickyDisk>;
	readonly stickyDiskVersions: Collection<StoredStickyDiskVersion>;
	/** Each live sticky disk's name in its account (`stickyDiskNameId`), claimed and released with its disk. */
	readonly stickyDiskNames: Collection<StoredStickyDiskName>;
	/** A sticky disk with its name's claim or its version, written together. */
	readonly stickyDiskWrites: StickyDiskWrites;
	/** Which hosts hold which versions of the disk store's objects (`StoredDiskHolder`). */
	readonly diskHolders: Collection<StoredDiskHolder>;
	/** Each host's newest holdings report, and holders reconciled from reports, written together. */
	readonly diskReports: Collection<StoredDiskReport>;
	readonly diskHolderWrites: DiskHolderWrites;
	/** A person's first records, only while they are active. */
	readonly personWrites: PersonWrites;
	/** Writes that may take an owner from an organisation, which never leave it without one. */
	readonly ownerWrites: OwnerWrites;
	/**
	 * Up to `limit` of `sandboxId`'s commands, newest first (`startedAt` descending, then `seq` descending, as
	 * `newestFirst`), each with at most the last `outputBytes` of its stdout and stderr. SQL stores pick the page's IDs
	 * from a covering index and cut the output in the database, so the rest of it is never read out; there a NUL or a lone
	 * surrogate may come as U+FFFD.
	 */
	listCommandsPage(sandboxId: string, options: CommandsPageOptions): Promise<CommandsPage>;
	/** A command without its output, which stays unread; as in a page, a NUL or a lone surrogate may come as U+FFFD. */
	commandHead(commandId: string): Promise<SizedCommand | undefined>;
	/** The IDs of `sandboxId`'s killed commands whose kill its backend hasn't taken yet (`killPending`). */
	pendingKills(sandboxId: string): Promise<string[]>;
	/**
	 * Up to `limit` non-deleting snapshots matching `where`, newest first (`createdAt` descending, then `seq` descending,
	 * as `newestFirst`), strictly past `after` when given. SQL stores walk an index on the narrowed key without
	 * reading the rest of the account's snapshot history.
	 */
	listSnapshotsPage(
		where: { readonly accountId: string; readonly sandboxId?: string; readonly kind?: computeSchema.SnapshotKind },
		options: { readonly limit: number; readonly after?: NewestCursor },
	): Promise<NewestPage<StoredSnapshot>>;
	/**
	 * Up to `limit` deliveries of `webhookId` with `createdAt >= since`, newest first (`createdAt` descending, then `seq`
	 * descending, as `newestFirst`), strictly past `after` when given.
	 */
	listDeliveriesPage(
		webhookId: string,
		since: number,
		options: { readonly limit: number; readonly after?: NewestCursor },
	): Promise<NewestPage<StoredDelivery>>;
	/**
	 * Deletes up to `limit` idempotency records whose ID starts with `prefix` directly in the database without loading
	 * the deployment's idempotency records into memory; answers how many rows were removed.
	 */
	deleteIdempotencyByPrefix(prefix: string, limit: number): Promise<number>;
	/**
	 * Up to `limit` pending webhook deliveries due by `at` (`nextAttemptAt <= at`, or absent), oldest due first,
	 * without loading pending deliveries due later into memory. `excludeWebhookIds` skips webhooks whose in-flight
	 * slots are already full so one slow backlog cannot starve other endpoints.
	 */
	listDueDeliveries(
		at: number,
		limit: number,
		options?: { readonly excludeWebhookIds?: readonly string[] },
	): Promise<StoredDelivery[]>;
	/** Up to `limit` outbox records due by `at` (`outboxDue`), oldest due first, without loading the rest. */
	listDueOutbox(at: number, limit: number): Promise<StoredEventOutbox[]>;
	/**
	 * Atomically commits a delivery's completion together with its webhook's bookkeeping (`lastDelivery`,
	 * `consecutiveFailures`, `enabled`), retrying if either record changed meanwhile. Returns the updated delivery, or
	 * `undefined` without writing either record when `apply` declines (for example, a stale `claimId`).
	 */
	completeDelivery(
		deliveryId: string,
		webhookId: string,
		apply: (
			delivery: StoredDelivery,
			webhook: StoredWebhook | undefined,
		) => { readonly delivery: StoredDelivery; readonly webhook?: StoredWebhook } | undefined,
	): Promise<StoredDelivery | undefined>;
	/**
	 * Deletes up to `limit` stored commands of `sandboxId` directly in the database without loading command output
	 * into memory; answers how many rows were removed.
	 */
	deleteCommandsForSandbox(sandboxId: string, limit: number): Promise<number>;
	/**
	 * Deletes up to `limit` webhook deliveries of `webhookId` directly in the database without loading delivery
	 * records into memory; answers how many rows were removed.
	 */
	deleteDeliveriesForWebhook(webhookId: string, limit: number): Promise<number>;
	/**
	 * Deletes up to `limit` records of an account's history collection (`deliveries`, `events`, `eventOutbox`,
	 * `egress` or `sandboxSamples`) directly in the database without loading them into memory; answers how many rows were removed.
	 */
	deleteAccountHistory(
		kind: "deliveries" | "events" | "eventOutbox" | "egress" | "sandboxSamples",
		accountId: string,
		limit: number,
	): Promise<number>;
	/**
	 * Deletes up to `limit` expired signed file URLs (`expiresAt <= before`) directly in the database without loading
	 * the collection into memory; answers how many rows were removed.
	 */
	pruneExpiredFileUrls(before: number, limit: number): Promise<number>;
	/**
	 * Deletes up to `limit` expired device sign-ins (`expiresAt <= before`) directly in the database without loading
	 * the collection into memory; answers how many rows were removed.
	 */
	pruneExpiredDeviceLogins(before: number, limit: number): Promise<number>;
	/**
	 * Counts active pending device sign-ins (`state === "pending" && expiresAt > at`) directly in the database
	 * without loading device login records into memory.
	 */
	countPendingDeviceLogins(at: number): Promise<number>;
	/** Each sandbox's full kept metric samples (`StoredSandboxSamples`), keyed by sandbox ID. */
	readonly sandboxSamples: Collection<StoredSandboxSamples>;
	/**
	 * Projects `(id, oomKills)` for every sandbox placed on `hostId` in `PLACED_SANDBOX_STATES`, without reading or
	 * parsing full sandbox records.
	 */
	listHostSandboxesForUsage(hostId: string): Promise<readonly HostSandboxUsageInfo[]>;
	/** The sandboxes with these IDs, deleted ones too, in no order. SQL stores read only `ReadSandbox`'s fields. */
	sandboxesRead(ids: readonly string[]): Promise<ReadSandbox[]>;
	/** An account's sandboxes but deleted ones, in no order. SQL stores read only `SeenSandbox`'s fields. */
	sandboxesSeen(accountId: string): Promise<SeenSandbox[]>;
	/** Counts `accountId`'s sandboxes in `ACTIVE_SANDBOX_STATES` directly in the database via index. */
	countActiveSandboxes(accountId: string): Promise<number>;
	/**
	 * Inserts new `sandboxes` of `accountId`, all of them or none, only while its active count
	 * plus `sandboxes.length` is at most `limit` (unbounded when `limit` is undefined). Answers true if inserted, false if
	 * the limit would be exceeded.
	 */
	insertSandboxesWithinLimit(
		sandboxes: readonly StoredSandbox[],
		accountId: string,
		limit: number | undefined,
	): Promise<boolean>;
	/**
	 * Deletes these new sandboxes, those whose `sandbox.created` nobody has said yet (`createdOwed`), in one write. Answers
	 * those it deleted, as they were.
	 */
	withdrawSandboxes(ids: readonly string[]): Promise<readonly StoredSandbox[]>;
	/**
	 * As `sandboxes.update`, but a change that takes one of its account's places (`takesPlace`) is written only while the
	 * account's active count leaves one within `limit`, checked in the write as `insertSandboxesWithinLimit` checks a
	 * create's. Answers `full` when it doesn't, with nothing written.
	 */
	updateSandboxWithinLimit(
		id: string,
		change: (current: StoredSandbox) => StoredSandbox | undefined,
		limit: number,
	): Promise<StoredSandbox | "full" | undefined>;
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
}

/**
 * Whether each defined field of `where` is `===` the record's top-level field of that name: what `list` answers by. The
 * SQL store (`sql-store.ts`) checks every row with it too, so both answer the same.
 */
export function matches<T>(record: T, where: Partial<T> | undefined, anyOf?: AnyOf<T>): boolean {
	const fields = record as { readonly [key: string]: unknown };
	const equal = Object.entries(where ?? {}).every(([key, value]) => value === undefined || fields[key] === value);
	return (
		equal &&
		Object.entries(anyOf ?? {}).every(
			([key, values]) => values === undefined || (values as readonly unknown[]).includes(fields[key]),
		)
	);
}

/** A sticky disk: an account's named, versioned disk (docs/design/disk-store.md). */
export interface StoredStickyDisk {
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly description?: string;
	readonly sizeGb: number;
	/** The newest committed version. */
	readonly head?: string;
	/** How many versions have been committed: the next one's `seq` is one more. */
	readonly commits?: number;
	/**
	 * The pool it belongs to (`StoredPool`): the one its create named, else the first sandbox's it was attached to, set
	 * once and never changed. It is attached only to sandboxes in that pool. Absent until then.
	 */
	readonly poolId?: string;
	/**
	 * The hosts a sandbox with it started on lately, each with when one last did (to within `STICKY_RAN_EVERY_MS`): those
	 * within `STICKY_PREFETCH_MS` are sent each new head (docs/design/disk-store.md, 2d). Older entries go as one is written.
	 */
	readonly ranOn?: { readonly [hostId: string]: number };
	/**
	 * When it was deleted: from then it is gone to every caller and its name is free, and the record is kept so passes
	 * delete its versions from hosts that were away (`STICKY_TOMBSTONE_MS`).
	 */
	readonly deletedAt?: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

/** A sticky disk's claim on its name in its account. */
export interface StoredStickyDiskName {
	/** `stickyDiskNameId(accountId, name)`. */
	readonly id: string;
	readonly accountId: string;
	readonly diskId: string;
}

export const stickyDiskNameId = (accountId: string, name: string): string => `${accountId}:${name}`;

/**
 * One committed version of a sticky disk: where it was made, from what. Never changed, but for its `mapDigest` given
 * after its commit.
 */
export interface StoredStickyDiskVersion {
	readonly id: string;
	readonly diskId: string;
	readonly accountId: string;
	readonly parent?: string;
	readonly hostId: string;
	readonly sandboxId: string;
	readonly sizeBytes: number;
	readonly allocatedBytes: number;
	/**
	 * Its block map's digest (`sha256:` and hex; docs/design/disk-store.md, 2b): from the commit's answer, or, when the
	 * map took longer, from its host's next report of what it holds. Absent until then, and for a host from before maps.
	 */
	readonly mapDigest?: string;
	/** Its place among its disk's commits, from 1: what orders them, as two may share a millisecond. */
	readonly seq: number;
	readonly createdAt: number;
	/** The write that recorded it, in SQL: how that write tells it landed (`StickyDiskWrites.commit`). */
	readonly writeId?: string;
}

/**
 * A host's copy of one version of a disk store object (docs/design/disk-store.md, 2c): what the host reports it holds,
 * reconciled from each of its capacity reports, so these are the copies there are rather than the ones asked for. A
 * version's own `hostId` stays the host it was made on; this is every host that has it. Its ID is `diskHolderId`.
 */
export interface StoredDiskHolder {
	readonly id: string;
	readonly kind: DiskKind;
	/**
	 * The object: a sticky disk's ID, a template root filesystem's key, a template snapshot's ID, or a saved snapshot's ID
	 * on its host.
	 */
	readonly objectId: string;
	readonly version: string;
	readonly hostId: string;
	/**
	 * `held`: the host has it in full. `fetching`: it is fetching it from others (its reports' `fetches`: under way,
	 * waiting its turn, or failed with what it fetched left to go on), and reports it held once it has it; it is never
	 * offered to fetch from, and isn't a copy anything can count on. `deleting`: it has been told to let it go.
	 */
	readonly state: "fetching" | "held" | "deleting";
	/** When it reached `state`. */
	readonly since: number;
	/**
	 * The digest of its block map as its host reported it, for a kind whose copies may differ or whose versions have no
	 * record with one (a template's root filesystem, a template snapshot: a host that built its own holds other bytes
	 * than one that fetched it; a saved snapshot's disk or memory); absent for a sticky disk's, whose version has it.
	 */
	readonly mapDigest?: string;
	/**
	 * The pool the copy was made in, as its host stamped it, for a template's root filesystem or snapshot: it is offered
	 * only there, so a host moved to another pool doesn't take the old pool's copies with it.
	 */
	readonly poolId?: string;
	/**
	 * What a template snapshot's copy was made on, as its host reported it: its CPU and its runtime fingerprint. Its
	 * memory restores, and it is offered to fetch, only on a host they match (`memoryRestoresOn`).
	 */
	readonly cpu?: CpuFingerprint;
	readonly runtime?: string;
	/**
	 * For a saved snapshot's holder, the ref of the snapshot it is a copy of (`{hostId}/{id}`, the host that saved it):
	 * the snapshot is found by it once that host holds it no longer.
	 */
	readonly ref?: string;
}

export const diskHolderId = (kind: DiskKind, objectId: string, version: string, hostId: string): string =>
	`${kind}:${objectId}:${version}:${hostId}`;

/** The newest holdings report a host's holders were reconciled from (`DiskHolderWrites`); its ID is the host's. */
export interface StoredDiskReport {
	readonly id: string;
	readonly at: number;
}

/**
 * Reconciling a host's holders from its reports, fenced so the newest report wins on every gateway:
 *
 * - `claim` makes a report the host's newest (`StoredDiskReport`), unless one as new or newer has been claimed.
 * - `reconcile` deletes the holders `release` names, each only as it was read, and inserts those `hold` names, a sticky
 *   disk's each only while its version's record is there; all of it only while `at` is still the host's newest report. So a report
 *   held up behind a newer one, here or on another gateway, changes nothing. Recording a holder changes its version's
 *   record (in SQL, its row's version), so a `StickyDiskWrites.forget` that read the holders before it reads them again.
 */
export interface DiskHolderWrites {
	/** Whether the report received at `at` is now the host's newest. */
	claim(hostId: string, at: number): Promise<boolean>;
	reconcile(
		hostId: string,
		at: number,
		changes: { readonly hold: readonly StoredDiskHolder[]; readonly release: readonly StoredDiskHolder[] },
	): Promise<void>;
}

/**
 * Writes of a sticky disk that must land with another record or not at all, so no interruption leaves a name claimed
 * without its live disk, or a disk's head without its version:
 *
 * - `create` inserts a disk and its name's claim together.
 * - `tombstone` marks a disk deleted and releases its name's claim together, only a claim that names that disk, so a
 *   delayed delete never frees a newer disk's name.
 * - `commit` records a version and makes it the disk's head, numbered after its other commits, together, and only while
 *   the disk is there and not tombstoned: once a tombstone lands, no version of the disk is recorded again.
 * - `forget` deletes a version's record only while it isn't its disk's head, so the head always has its version, and,
 *   given `keep`, only while `keep` passes over its holders as they are when it lands: a holder recorded meanwhile
 *   (`DiskHolderWrites.reconcile` changes the version's record as it records one) means it reads them again.
 * - `pool` gives a sandbox's disks its pool, all of them or none: those with none get it only while every one of them
 *   still has none or that pool, so a set refused for one disk in another pool leaves no other with its pool.
 */
export interface StickyDiskWrites {
	/** Inserts `disk` and claims its name in its account; false, writing neither, when the name or the ID is taken. */
	create(disk: StoredStickyDisk): Promise<boolean>;
	/**
	 * Tombstones the disk (`deletedAt`) and releases its name's claim; one tombstoned already keeps its time and has its
	 * claim released again. Answers the tombstoned disk, or undefined when there is none.
	 */
	tombstone(id: string, at: number): Promise<StoredStickyDisk | undefined>;
	/**
	 * Records `version` (its `seq` set to the disk's next) as its live disk's head. Answers the version recorded, or
	 * undefined, writing nothing, when the disk is gone or tombstoned.
	 */
	commit(version: StoredStickyDiskVersion, at: number): Promise<StoredStickyDiskVersion | undefined>;
	/**
	 * Deletes the version `id`'s record (its host no longer holds it) unless it is its disk's head, or `keep` says to keep
	 * it given its holders (`StoredDiskHolder`). Answers whether it is gone, false leaving it as it was.
	 */
	forget(id: string, keep?: (holders: readonly StoredDiskHolder[]) => boolean): Promise<boolean>;
	/**
	 * Gives each of the disks `ids` with no pool yet `poolId`, in one write, only while none is in another pool (a
	 * missing or tombstoned one is passed over). Answers a disk in another pool and that pool, writing nothing, or
	 * undefined once every one is in `poolId`.
	 */
	pool(
		ids: readonly string[],
		poolId: string,
	): Promise<{ readonly diskId: string; readonly poolId: string } | undefined>;
	/**
	 * Notes that a sandbox with the live disk `id` started on `hostId` at `at` (`stickyRunNoted`), over the disk as it is
	 * now, so a commit or tombstone meanwhile is kept. Never fenced by its account: a note neither adds a disk nor takes
	 * one out, so it can't remove a disk or tombstone while the account closes.
	 */
	noteRun(id: string, hostId: string, at: number): Promise<void>;
}

/** How lately a host must have started a sandbox with a sticky disk to be sent each new head of it. */
export const STICKY_PREFETCH_MS = 7 * 24 * 3_600_000;
/**
 * How often a host's start of a sandbox with a sticky disk is written down (`StoredStickyDisk.ranOn`): at most once an
 * hour for each host and disk, so a burst of jobs costs a read each, not a write.
 */
export const STICKY_RAN_EVERY_MS = 3_600_000;

/**
 * `disk` with `hostId`'s start at `at` in its `ranOn`, entries past `STICKY_PREFETCH_MS` dropped; undefined, to write
 * nothing, for a tombstoned disk or a host noted within `STICKY_RAN_EVERY_MS`.
 */
export function stickyRunNoted(disk: StoredStickyDisk, hostId: string, at: number): StoredStickyDisk | undefined {
	if (disk.deletedAt !== undefined || (disk.ranOn?.[hostId] ?? Number.NEGATIVE_INFINITY) > at - STICKY_RAN_EVERY_MS) {
		return undefined;
	}
	const recent = Object.entries(disk.ranOn ?? {}).filter(([, when]) => when > at - STICKY_PREFETCH_MS);
	return { ...disk, ranOn: { ...Object.fromEntries(recent), [hostId]: at } };
}

/** A memory collection, its records and its unique-key check: for writes over two collections at once. */
interface MemoryTable<T extends { readonly id: string }> {
	readonly collection: Collection<T>;
	readonly records: Map<string, T>;
	/** Inserts or replaces `record`, assigning a monotonic `seq` on first insertion and preserving it on replace. */
	set(record: T): void;
	/** Deletes `id` and its `seq`; answers whether there was one. */
	remove(id: string): boolean;
	/** Every record paired with its `seq`, oldest first (`seq` ascending). */
	entries(): { readonly seq: number; readonly record: T }[];
	/** Throws `UniqueViolation` when `record` would share its unique key with another record. */
	check(record: T): void;
}

/**
 * A collection in a `Map`, copying records in and out. With `unique`, no two records may share its key: a write that
 * would make two throws `UniqueViolation`, as the SQL store's unique index does.
 */
export function memoryCollection<T extends { readonly id: string }>(unique?: (record: T) => string): Collection<T> {
	return memoryTable(unique).collection;
}

function memoryTable<T extends { readonly id: string }>(unique?: (record: T) => string): MemoryTable<T> {
	const records = new Map<string, T>();
	const seqs = new Map<string, number>();
	let nextSeq = 0;
	const set = (record: T) => {
		if (!seqs.has(record.id)) seqs.set(record.id, ++nextSeq);
		records.set(record.id, structuredClone(record));
	};
	const remove = (id: string) => {
		seqs.delete(id);
		return records.delete(id);
	};
	const entries = () =>
		[...records.values()].map((record) => ({ seq: seqs.get(record.id) ?? 0, record })).sort((a, b) => a.seq - b.seq);
	const check = (record: T) => {
		if (unique === undefined) return;
		const key = unique(record);
		for (const other of records.values()) {
			if (other.id !== record.id && unique(other) === key) throw new UniqueViolation("compute");
		}
	};
	const collection: Collection<T> = {
		async get(id) {
			const record = records.get(id);
			return record === undefined ? undefined : structuredClone(record);
		},
		async put(record) {
			check(record);
			set(record);
		},
		async insert(record) {
			if (records.has(record.id)) return false;
			check(record);
			set(record);
			return true;
		},
		async update(id, change) {
			const current = records.get(id);
			if (current === undefined) return undefined;
			const next = change(structuredClone(current));
			if (next === undefined) return undefined;
			check(next);
			set(next);
			return structuredClone(next);
		},
		async delete(id) {
			return remove(id);
		},
		async deleteIf(id, should) {
			const current = records.get(id);
			if (current === undefined || !should(structuredClone(current))) return false;
			return remove(id);
		},
		async list(where, anyOf) {
			return entries()
				.filter(({ record }) => matches(record, where, anyOf))
				.map(({ record }) => structuredClone(record));
		},
		async listNewest(where, options) {
			const limit = Math.max(1, options.limit);
			const items: T[] = [];
			let lastSeq: number | undefined;
			const ordered = entries();
			let hitSince = false;
			for (let index = ordered.length - 1; index >= 0; index--) {
				const entry = ordered[index];
				if (entry === undefined) continue;
				const { seq, record } = entry;
				if (options.beforeSeq !== undefined && seq >= options.beforeSeq) continue;
				if (!matches(record, where, options.anyOf)) continue;
				if (options.since !== undefined) {
					const value = (record as { readonly [key: string]: unknown })[options.since.field];
					if (typeof value === "number" && value < options.since.at) {
						hitSince = true;
						break;
					}
				}
				if (!matches(record, options.filter) || !hasLabels(record, options.labels)) continue;
				items.push(structuredClone(record));
				lastSeq = seq;
				if (items.length === limit) break;
			}
			return {
				items,
				...(!hitSince && items.length === limit && lastSeq !== undefined ? { nextBeforeSeq: lastSeq } : {}),
			};
		},
	};
	return { collection, records, set, remove, entries, check };
}

/** `TemplateWrites` over memory tables: each write is made in one turn, so nothing reads half of it. */
function memoryTemplateWrites(
	templates: MemoryTable<StoredTemplate>,
	versions: MemoryTable<StoredTemplateVersion>,
): TemplateWrites {
	const record = (version: StoredTemplateVersion | undefined) => {
		if (version !== undefined && !versions.records.has(version.id)) {
			versions.set(version);
		}
	};
	return {
		async insert(template, version) {
			if (templates.records.has(template.id)) return false;
			templates.check(template);
			templates.set(template);
			record(version);
			return true;
		},
		async update(id, change) {
			const current = templates.records.get(id);
			if (current === undefined) return undefined;
			const next = change(structuredClone(current));
			if (next === undefined) return undefined;
			templates.check(next.template);
			templates.set(next.template);
			record(next.version);
			return structuredClone(next.template);
		},
	};
}

/** `StickyDiskWrites` over memory tables: each write is made in one turn, so nothing reads half of it. */
function memoryStickyDiskWrites(
	disks: MemoryTable<StoredStickyDisk>,
	names: MemoryTable<StoredStickyDiskName>,
	versions: MemoryTable<StoredStickyDiskVersion>,
	holders: MemoryTable<StoredDiskHolder>,
): StickyDiskWrites {
	return {
		async create(disk) {
			const claim = stickyDiskNameId(disk.accountId, disk.name);
			if (disks.records.has(disk.id) || names.records.has(claim)) return false;
			disks.set(disk);
			names.set({ id: claim, accountId: disk.accountId, diskId: disk.id });
			return true;
		},
		async tombstone(id, at) {
			const current = disks.records.get(id);
			if (current === undefined) return undefined;
			const tombstoned = current.deletedAt === undefined ? { ...current, deletedAt: at, updatedAt: at } : current;
			disks.set(tombstoned);
			const claim = stickyDiskNameId(current.accountId, current.name);
			if (names.records.get(claim)?.diskId === id) names.remove(claim);
			return structuredClone(tombstoned);
		},
		async commit(version, at) {
			const current = disks.records.get(version.diskId);
			if (current === undefined || current.deletedAt !== undefined || versions.records.has(version.id)) {
				return undefined;
			}
			const commits = (current.commits ?? 0) + 1;
			const recorded = { ...version, seq: commits };
			disks.set({ ...current, head: version.id, commits, updatedAt: at });
			versions.set(recorded);
			return structuredClone(recorded);
		},
		async forget(id, keep) {
			const version = versions.records.get(id);
			if (version === undefined) return true;
			if (disks.records.get(version.diskId)?.head === id) return false;
			if (keep?.(memoryHoldersOf(holders, version)) === true) return false;
			versions.remove(id);
			return true;
		},
		async pool(ids, poolId) {
			const live = ids.flatMap((id) => {
				const disk = disks.records.get(id);
				return disk === undefined || disk.deletedAt !== undefined ? [] : [disk];
			});
			const other = live.find((disk) => disk.poolId !== undefined && disk.poolId !== poolId);
			if (other?.poolId !== undefined) return { diskId: other.id, poolId: other.poolId };
			for (const disk of live) {
				if (disk.poolId === undefined) disks.set({ ...structuredClone(disk), poolId });
			}
			return undefined;
		},
		async noteRun(id, hostId, at) {
			await disks.collection.update(id, (disk) => stickyRunNoted(disk, hostId, at));
		},
	};
}

/** `EventWrites.put` over memory tables: the event and its outbox record in one turn, so nothing reads one without the other. */
const memoryPutEvent =
	(events: MemoryTable<StoredEvent>, outbox: MemoryTable<StoredEventOutbox>, webhooks: MemoryTable<StoredWebhook>) =>
	(event: StoredEvent): readonly StoredWebhook[] => {
		// As it first was, when stored again.
		if (!events.records.has(event.id)) events.set(event);
		const wanted = [...webhooks.records.values()]
			.filter((webhook) => webhookWants(webhook, event))
			.map((webhook) => structuredClone(webhook));
		if (wanted.length > 0) outbox.set(eventOutboxOf(event));
		return wanted;
	};

/**
 * Writes sandboxes' records and what they say to memory tables, in one turn: everything is copied before any of it is
 * written, so a record that can't be leaves nothing behind. Answers what tells `says` they have landed.
 */
const memorySaid =
	(sandboxes: MemoryTable<StoredSandbox>, putEvent: (event: StoredEvent) => readonly StoredWebhook[]) =>
	(changes: readonly { readonly next: StoredSandbox; readonly was: StoredSandbox }[], says: Says | undefined) => {
		const said = structuredClone(
			changes.flatMap(({ next, was }) => (says?.events(next, was) ?? []).map((event) => ({ event, sandbox: next }))),
		);
		for (const { next } of structuredClone(changes)) sandboxes.set(next);
		const landed = said.map((one) => ({ ...one, wanted: putEvent(one.event) }));
		return async () => {
			for (const { event, sandbox, wanted } of landed) await says?.stored(event, sandbox, wanted);
		};
	};

/** A sticky version's holders in a memory table. */
const memoryHoldersOf = (holders: MemoryTable<StoredDiskHolder>, version: StoredStickyDiskVersion) =>
	[...holders.records.values()]
		.filter((holder) => holder.kind === "sticky" && holder.objectId === version.diskId && holder.version === version.id)
		.map((holder) => structuredClone(holder));

/** `DiskHolderWrites` over memory tables: each write is made in one turn, so nothing reads half of it. */
function memoryDiskHolderWrites(
	reports: MemoryTable<StoredDiskReport>,
	holders: MemoryTable<StoredDiskHolder>,
	versions: MemoryTable<StoredStickyDiskVersion>,
): DiskHolderWrites {
	return {
		async claim(hostId, at) {
			const newest = reports.records.get(hostId);
			if (newest !== undefined && newest.at >= at) return false;
			reports.set({ id: hostId, at });
			return true;
		},
		async reconcile(hostId, at, { hold, release }) {
			if (reports.records.get(hostId)?.at !== at) return;
			for (const holder of release) {
				if (JSON.stringify(holders.records.get(holder.id)) === JSON.stringify(holder)) holders.remove(holder.id);
			}
			for (const holder of hold) {
				if (holders.records.has(holder.id)) continue;
				if (holder.kind === "sticky" && !versions.records.has(holder.version)) continue;
				holders.set(holder);
			}
		},
	};
}

/** `OwnerWrites` over memory tables: each is made in one turn, so nothing changes between its check and its write. */
function memoryOwnerWrites(
	members: MemoryTable<StoredMember>,
	accounts: MemoryTable<StoredAccount>,
	deletions: MemoryTable<StoredDeletion>,
	departures: MemoryTable<StoredDeparture>,
	active: (userId: string) => boolean,
): OwnerWrites {
	const lastOwner = (member: StoredMember) =>
		member.role === "owner" &&
		!deletions.records.has(member.userId) &&
		![...members.records.values()].some(
			(other) =>
				other.accountId === member.accountId &&
				other.id !== member.id &&
				other.role === "owner" &&
				!deletions.records.has(other.userId),
		);
	return {
		async update(id, change) {
			const current = members.records.get(id);
			if (current === undefined) return { kept: "missing" };
			const next = change(structuredClone(current));
			if (next === undefined) return { kept: "refused" };
			if (next.role !== "owner" && lastOwner(current)) return { kept: "last_owner" };
			members.set(next);
			return { member: structuredClone(next) };
		},
		async remove(departure, should) {
			const current = members.records.get(departure.id);
			if (current === undefined) return { kept: "missing" };
			if (should !== undefined && !should(structuredClone(current))) return { kept: "refused" };
			if (lastOwner(current)) return { kept: "last_owner" };
			members.remove(departure.id);
			departures.set(departure);
			return { member: structuredClone(current) };
		},
		async recordDeletion(deletion) {
			if (deletions.records.has(deletion.id)) return undefined;
			for (const member of members.records.values()) {
				if (member.userId !== deletion.id || member.accountId === deletion.personalAccountId) continue;
				const account = accounts.records.get(member.accountId);
				if (account === undefined || account.closedAt !== undefined || !lastOwner(member)) continue;
				return { lastOwnerOf: member.accountId };
			}
			deletions.set(deletion);
			return undefined;
		},
		async found(account, owner) {
			if (!active(owner.userId) || deletions.records.has(owner.userId)) return false;
			// Both copied before either is written.
			const made = structuredClone({ account, owner });
			accounts.set(made.account);
			members.set(made.owner);
			return true;
		},
	};
}

/** `ExpiryWrites` in memory: all there is to remove in one batch. */
function memoryExpiryWrites(
	oldest: { readonly idempotency: MemoryTable<StoredIdempotency>; readonly deliveries: MemoryTable<StoredDelivery> },
	commands: MemoryTable<StoredCommand>,
	sandboxes: MemoryTable<StoredSandbox>,
): ExpiryWrites {
	return {
		async pruneOldest(kind, afterSeq, before) {
			let removed = 0;
			for (const { seq, record } of oldest[kind].entries()) {
				if (seq <= afterSeq) continue;
				if (record.createdAt >= before) break;
				if ("state" in record && record.state === "pending") continue;
				if (oldest[kind].remove(record.id)) removed++;
			}
			return { removed };
		},
		async pruneCommandsOfDeleted(afterSandboxId, before) {
			let removed = 0;
			for (const { record } of commands.entries()) {
				if (record.sandboxId <= afterSandboxId) continue;
				const sandbox = sandboxes.records.get(record.sandboxId);
				const kept =
					sandbox !== undefined &&
					(sandbox.state !== "deleted" || (sandbox.runs.at(-1)?.to ?? sandbox.createdAt) >= before);
				if (!kept && commands.remove(record.id)) removed++;
			}
			return { removed };
		},
	};
}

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

/** `EgressWrites` over memory tables, matching the SQL store's ordering, trimming and cursor pruning. */
function memoryEgressWrites(
	egress: MemoryTable<StoredEgressEntry>,
	sandboxes: MemoryTable<StoredSandbox>,
): EgressWrites {
	return {
		async append(entries) {
			for (const entry of entries) egress.set(entry);
		},
		async trim(sandboxId, maxEntries) {
			const ordered = egress
				.entries()
				.filter(({ record }) => record.sandboxId === sandboxId)
				.sort((a, b) => b.record.at - a.record.at || b.seq - a.seq);
			for (const stale of ordered.slice(Math.max(0, maxEntries))) egress.remove(stale.record.id);
		},
		async deleteForSandbox(sandboxId) {
			for (const { record } of egress.entries()) {
				if (record.sandboxId === sandboxId) egress.remove(record.id);
			}
		},
		async pruneDeleted(afterSeq, before, limit) {
			const batch = Math.max(1, Math.min(limit, 500));
			const rows = egress
				.entries()
				.filter(({ seq }) => seq > afterSeq)
				.slice(0, batch);
			if (rows.length === 0) return { removed: 0, nextAfterSeq: afterSeq, done: true };
			let removed = 0;
			for (const { record } of rows) {
				if (record.at >= before) continue;
				const sandbox = sandboxes.records.get(record.sandboxId);
				if (sandbox === undefined || sandbox.state === "deleted") {
					if (egress.remove(record.id)) removed++;
				}
			}
			const last = rows.at(-1);
			return {
				removed,
				nextAfterSeq: last === undefined ? afterSeq : last.seq,
				done: rows.length < batch,
			};
		},
	};
}

/** `EgressReads` over a memory table. */
function memoryEgressReads(egress: MemoryTable<StoredEgressEntry>): EgressReads {
	const ofAccount = (accountId: string) => recordsOf(egress).filter((entry) => entry.accountId === accountId);
	return {
		places: async (logs, take) =>
			logs.map(({ sandboxId, after }) =>
				egress
					.entries()
					.filter(({ record }) => record.sandboxId === sandboxId)
					.map(({ record, seq }) => ({ at: record.at, seq }))
					.filter(({ at, seq }) => after === undefined || at < after.at || (at === after.at && seq < after.seq))
					.sort((a, b) => b.at - a.at || b.seq - a.seq)
					.slice(0, take),
			),
		async at(seqs) {
			const wanted = new Set(seqs);
			return new Map(
				egress.entries().flatMap(({ record, seq }) => (wanted.has(seq) ? [[seq, structuredClone(record)]] : [])),
			);
		},
		arrivals: async (accountId) => ofAccount(accountId).at(-1)?.id ?? "",
		async arrived(accountId, last, limit) {
			const all = ofAccount(accountId);
			const from = last === "" ? 0 : all.findIndex(({ id }) => id === last) + 1;
			const entries = structuredClone(all.slice(from));
			if ((last !== "" && from === 0) || entries.length > limit) return undefined;
			return { entries, last: entries.at(-1)?.id ?? last };
		},
	};
}

/** A memory table's records, in the order they were first stored. */
const recordsOf = <T extends { readonly id: string }>(table: MemoryTable<T>): T[] =>
	table.entries().map(({ record }) => record);

/** Copies of up to `limit` of `records` due by `at`, oldest due first. */
const soonestDue = <T>(records: readonly T[], dueAt: (record: T) => number, at: number, limit: number): T[] =>
	records
		.filter((record) => dueAt(record) <= at)
		.sort((a, b) => dueAt(a) - dueAt(b))
		.slice(0, Math.max(1, limit))
		.map((record) => structuredClone(record));

/** A `ComputeStore` in memory. */
export function createMemoryStore(): ComputeStore {
	const templates = memoryTable<StoredTemplate>(templateNameKey);
	const templateVersions = memoryTable<StoredTemplateVersion>();
	const users = memoryTable<StoredUser>();
	const accounts = memoryTable<StoredAccount>();
	const members = memoryTable<StoredMember>();
	const invites = memoryTable<StoredInvite>();
	const sandboxes = memoryTable<StoredSandbox>();
	const commands = memoryTable<StoredCommand>();
	const snapshots = memoryTable<StoredSnapshot>();
	const apiKeys = memoryTable<StoredApiKey>();
	const deletions = memoryTable<StoredDeletion>();
	const departures = memoryTable<StoredDeparture>();
	const stickyDisks = memoryTable<StoredStickyDisk>();
	const stickyDiskNames = memoryTable<StoredStickyDiskName>();
	const stickyDiskVersions = memoryTable<StoredStickyDiskVersion>();
	const diskHolders = memoryTable<StoredDiskHolder>();
	const diskReports = memoryTable<StoredDiskReport>();
	const events = memoryTable<StoredEvent>();
	const eventOutbox = memoryTable<StoredEventOutbox>();
	const webhooks = memoryTable<StoredWebhook>();
	const deliveries = memoryTable<StoredDelivery>();
	const idempotency = memoryTable<StoredIdempotency>();
	const deviceLogins = memoryTable<StoredDeviceLogin>();
	const egress = memoryTable<StoredEgressEntry>();
	const fileUrls = memoryTable<StoredFileUrl>();
	const usageClaims = memoryTable<StoredUsageClaim>();
	const githubRunners = memoryTable<StoredGithubRunners>();
	const githubRunnerJobs = memoryTable<StoredGithubRunnerJob>();
	const sandboxSamples = memoryTable<StoredSandboxSamples>();
	// Read and written with no await between, so nothing else runs in the middle.
	const active = (userId: string) => {
		const user = users.records.get(userId);
		return user !== undefined && user.retiredAt === undefined;
	};
	const activeOf = (accountId: string) => {
		let count = 0;
		for (const sandbox of sandboxes.records.values()) {
			if (sandbox.accountId === accountId && holdsPlace(sandbox.state)) count++;
		}
		return count;
	};
	const joinTokens = memoryTable<StoredJoinToken>();
	const putEvent = memoryPutEvent(events, eventOutbox, webhooks);
	const writeSaid = memorySaid(sandboxes, putEvent);
	const historyTables = { deliveries, events, eventOutbox, egress, sandboxSamples } as const;
	return {
		users: users.collection,
		async loadPerson(userId, accountId) {
			const [user, deletion, account, member] = await Promise.all([
				users.collection.get(userId),
				deletions.collection.get(userId),
				accountId === undefined ? Promise.resolve(undefined) : accounts.collection.get(accountId),
				accountId === undefined ? Promise.resolve(undefined) : members.collection.get(`${accountId}:${userId}`),
			]);
			return {
				...(user === undefined ? {} : { user }),
				...(deletion === undefined ? {} : { deletion }),
				...(account === undefined ? {} : { account }),
				...(member === undefined ? {} : { member }),
			};
		},
		async loadApiKey(by) {
			const key =
				"id" in by
					? await apiKeys.collection.get(by.id)
					: (await apiKeys.collection.list({ secretHash: by.secretHash }))[0];
			if (key === undefined) return {};
			const [deletion, account, member] = await Promise.all([
				deletions.collection.get(key.ownerUserId),
				accounts.collection.get(key.accountId),
				members.collection.get(`${key.accountId}:${key.ownerUserId}`),
			]);
			return {
				key,
				...(deletion === undefined ? {} : { deletion }),
				...(account === undefined ? {} : { account }),
				...(member === undefined ? {} : { member }),
			};
		},
		accounts: accounts.collection,
		members: members.collection,
		personWrites: {
			async insertAccount(account, userId) {
				if (!active(userId) || accounts.records.has(account.id)) return false;
				accounts.set(account);
				return true;
			},
			async insertMember(member) {
				if (!active(member.userId) || members.records.has(member.id)) return false;
				members.set(member);
				return true;
			},
			async join(invite, member, usedAt) {
				const account = accounts.records.get(member.accountId);
				if (account === undefined || account.closedAt !== undefined) return false;
				if (JSON.stringify(invites.records.get(invite.id)) !== JSON.stringify(invite)) return false;
				if (!active(member.userId) || members.records.has(member.id)) return false;
				members.set(member);
				invites.set({ ...invite, usedAt, usedBy: member.userId });
				return true;
			},
		},
		invites: invites.collection,
		sandboxes: {
			...sandboxes.collection,
			async update(id, change, _expected, says) {
				const was = sandboxes.records.get(id);
				const next = was === undefined ? undefined : change(structuredClone(was));
				if (was === undefined || next === undefined) return undefined;
				await writeSaid([{ next, was: structuredClone(was) }], says)();
				return structuredClone(next);
			},
		},
		commands: commands.collection,
		snapshots: snapshots.collection,
		apiKeys: apiKeys.collection,
		personalTokens: memoryCollection(),
		webhooks: webhooks.collection,
		deliveries: deliveries.collection,
		telemetry: memoryCollection(),
		proxies: memoryCollection(),
		hosts: memoryCollection(),
		joinTokens: joinTokens.collection,
		updateJoinToken: (id, change) =>
			joinTokens.collection.update(id, (token) => {
				const account = accounts.records.get(token.accountId ?? "");
				const member = members.records.get(`${token.accountId}:${token.createdBy}`);
				const deletion = deletions.records.get(token.createdBy ?? "");
				return change(token, {
					...(account === undefined ? {} : { account: structuredClone(account) }),
					...(member === undefined ? {} : { member: structuredClone(member) }),
					...(deletion === undefined ? {} : { deletion: structuredClone(deletion) }),
				});
			}),
		pools: memoryCollection<StoredPool>(poolNameKey),
		events: events.collection,
		eventOutbox: eventOutbox.collection,
		eventWrites: { put: async (event) => putEvent(event) },
		idempotency: idempotency.collection,
		deviceLogins: deviceLogins.collection,
		environments: memoryCollection<StoredEnvironment>(environmentNameKey),
		egress: egress.collection,
		egressWrites: memoryEgressWrites(egress, sandboxes),
		egressReads: memoryEgressReads(egress),
		async seqOf(kind, id, of) {
			const found = { sandboxes, events, snapshots, deliveries, commands, egress }[kind]
				.entries()
				.find(({ record }) => record.id === id);
			return found !== undefined && matches(found.record, of) ? found.seq : undefined;
		},
		expiry: memoryExpiryWrites({ idempotency, deliveries }, commands, sandboxes),
		bundles: memoryCollection(),
		bucketSources: memoryCollection(),
		fileUrls: fileUrls.collection,
		settings: memoryCollection(),
		usageClaims: usageClaims.collection,
		async listSandboxesForSweep() {
			const wanted = new Set<string>(SWEEP_SANDBOX_STATES);
			return sandboxes
				.entries()
				.filter(({ record }) => wanted.has(record.state))
				.map(({ record }) => sweepSummaryOf(structuredClone(record)));
		},
		async snapshotUses(accountId, snapshotIds) {
			const uses = new Map<string, number>();
			const wanted = new Set(snapshotIds);
			for (const sandbox of sandboxes.records.values()) {
				if (sandbox.accountId !== accountId) continue;
				const from = sandbox.source?.snapshotId;
				if (from !== undefined && wanted.has(from)) {
					uses.set(from, (uses.get(from) ?? 0) + 1);
				}
				const into = sandbox.upgradedFrom?.snapshotId;
				if (into !== undefined && wanted.has(into)) {
					uses.set(into, (uses.get(into) ?? 0) + 1);
				}
			}
			return uses;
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
		async pruneUsageClaims(before, limit) {
			const batch = Math.max(1, limit);
			let removed = 0;
			for (const { record } of usageClaims.entries()) {
				if (removed >= batch) break;
				if (record.keepUntil < before && usageClaims.remove(record.id)) removed++;
			}
			return removed;
		},
		deletions: deletions.collection,
		ownerWrites: memoryOwnerWrites(members, accounts, deletions, departures, active),
		departures: departures.collection,
		organisationDeletions: memoryCollection(),
		evacuations: memoryCollection(),
		templates: templates.collection,
		templateVersions: templateVersions.collection,
		templateWrites: memoryTemplateWrites(templates, templateVersions),
		templateSnapshots: memoryCollection(),
		templateBases: memoryCollection(),
		githubRunners: githubRunners.collection,
		async connectGithubRunners(record, key) {
			// Both copied before either is written.
			const made = structuredClone({ record, key });
			apiKeys.set(made.key);
			githubRunners.set(made.record);
		},
		githubRunnerJobs: githubRunnerJobs.collection,
		async listRecentGithubRunnerJobs(integrationId, limit) {
			const batch = Math.max(1, limit);
			return githubRunnerJobs
				.entries()
				.filter(({ record }) => record.integrationId === integrationId)
				.sort((a, b) => b.record.queuedAt - a.record.queuedAt || b.record.jobId - a.record.jobId)
				.slice(0, batch)
				.map(({ record }) => structuredClone(record));
		},
		async pruneGithubRunnerJobs(integrationId, before, limit) {
			const batch = Math.max(1, limit);
			let removed = 0;
			for (const { record } of githubRunnerJobs.entries()) {
				if (removed >= batch) break;
				if (
					record.integrationId === integrationId &&
					(record.state === "completed" || record.state === "ignored") &&
					record.updatedAt < before &&
					githubRunnerJobs.remove(record.id)
				) {
					removed++;
				}
			}
			return removed;
		},
		githubRunnerMachines: memoryCollection(),
		stickyDisks: stickyDisks.collection,
		stickyDiskVersions: stickyDiskVersions.collection,
		stickyDiskNames: stickyDiskNames.collection,
		stickyDiskWrites: memoryStickyDiskWrites(stickyDisks, stickyDiskNames, stickyDiskVersions, diskHolders),
		diskHolders: diskHolders.collection,
		diskReports: diskReports.collection,
		diskHolderWrites: memoryDiskHolderWrites(diskReports, diskHolders, stickyDiskVersions),
		async listCommandsPage(sandboxId, { limit, after, offset = 0, since, also = [], outputBytes, maxBytes }) {
			const sorted = commands
				.entries()
				.filter(
					({ seq, record }) =>
						record.sandboxId === sandboxId &&
						(since === undefined || record.startedAt >= since || also.includes(record.id)) &&
						(after === undefined || record.startedAt < after.at || (record.startedAt === after.at && seq < after.seq)),
				)
				.sort((a, b) => b.record.startedAt - a.record.startedAt || b.seq - a.seq)
				.slice(offset);
			const items: ListedCommand[] = [];
			let bytes = 0;
			for (const { record } of sorted.slice(0, Math.max(1, limit))) {
				if (bytes >= maxBytes) break;
				const item = listed(structuredClone(record), outputBytes);
				bytes += new TextEncoder().encode(JSON.stringify(item)).byteLength;
				items.push(item);
			}
			const last = sorted[items.length - 1];
			return {
				items,
				...(last !== undefined && items.length < sorted.length
					? { next: { at: last.record.startedAt, seq: last.seq } }
					: {}),
			};
		},
		async commandHead(commandId) {
			const command = await commands.collection.get(commandId);
			if (command === undefined) return undefined;
			const { stdout: _stdout, stderr: _stderr, ...head } = command;
			return head;
		},
		async pendingKills(sandboxId) {
			return commands
				.entries()
				.filter(({ record }) => record.sandboxId === sandboxId && record.state === "killed" && record.killPending)
				.map(({ record }) => record.id);
		},
		async listSnapshotsPage(where, { limit, after }) {
			const take = Math.max(1, limit);
			const sorted = snapshots
				.entries()
				.filter(
					({ seq, record }) =>
						record.accountId === where.accountId &&
						(where.sandboxId === undefined || record.sandboxId === where.sandboxId) &&
						(where.kind === undefined || record.kind === where.kind) &&
						record.state !== "deleting" &&
						(after === undefined || record.createdAt < after.at || (record.createdAt === after.at && seq < after.seq)),
				)
				.sort((a, b) => b.record.createdAt - a.record.createdAt || b.seq - a.seq)
				.slice(0, take);
			const last = sorted.at(-1);
			return {
				items: sorted.map(({ record }) => structuredClone(record)),
				...(sorted.length === take && last !== undefined
					? { next: { at: last.record.createdAt, seq: last.seq } satisfies NewestCursor }
					: {}),
			};
		},
		async listDeliveriesPage(webhookId, since, { limit, after }) {
			const take = Math.max(1, limit);
			const sorted = deliveries
				.entries()
				.filter(
					({ seq, record }) =>
						record.webhookId === webhookId &&
						record.createdAt >= since &&
						(after === undefined || record.createdAt < after.at || (record.createdAt === after.at && seq < after.seq)),
				)
				.sort((a, b) => b.record.createdAt - a.record.createdAt || b.seq - a.seq)
				.slice(0, take);
			const last = sorted.at(-1);
			return {
				items: sorted.map(({ record }) => structuredClone(record)),
				...(sorted.length === take && last !== undefined
					? { next: { at: last.record.createdAt, seq: last.seq } satisfies NewestCursor }
					: {}),
			};
		},
		async deleteIdempotencyByPrefix(prefix, limit) {
			const batch = Math.max(1, limit);
			let removed = 0;
			for (const { record } of idempotency.entries()) {
				if (removed >= batch) break;
				if (record.id.startsWith(prefix) && idempotency.remove(record.id)) removed++;
			}
			return removed;
		},
		listDueDeliveries: async (at, limit, options) => {
			const excluded =
				options?.excludeWebhookIds !== undefined && options.excludeWebhookIds.length > 0
					? new Set(options.excludeWebhookIds)
					: undefined;
			return soonestDue(
				recordsOf(deliveries).filter(
					(delivery) => delivery.state === "pending" && (excluded === undefined || !excluded.has(delivery.webhookId)),
				),
				(delivery) => delivery.nextAttemptAt ?? 0,
				at,
				limit,
			);
		},
		listDueOutbox: async (at, limit) => soonestDue(recordsOf(eventOutbox), outboxDue, at, limit),
		async completeDelivery(deliveryId, webhookId, apply) {
			const currentDelivery = deliveries.records.get(deliveryId);
			if (currentDelivery === undefined) return undefined;
			const currentWebhook = webhooks.records.get(webhookId);
			const next = apply(
				structuredClone(currentDelivery),
				currentWebhook === undefined ? undefined : structuredClone(currentWebhook),
			);
			if (next === undefined) return undefined;
			deliveries.set(next.delivery);
			if (currentWebhook !== undefined && next.webhook !== undefined) {
				webhooks.set(next.webhook);
			}
			return structuredClone(next.delivery);
		},
		async deleteCommandsForSandbox(sandboxId, limit) {
			const batch = Math.max(1, limit);
			let removed = 0;
			for (const { record } of commands.entries()) {
				if (removed >= batch) break;
				if (record.sandboxId === sandboxId && commands.remove(record.id)) removed++;
			}
			return removed;
		},
		async deleteDeliveriesForWebhook(webhookId, limit) {
			const batch = Math.max(1, limit);
			let removed = 0;
			for (const { record } of deliveries.entries()) {
				if (removed >= batch) break;
				if (record.webhookId === webhookId && deliveries.remove(record.id)) removed++;
			}
			return removed;
		},
		async deleteAccountHistory(kind, accountId, limit) {
			const batch = Math.max(1, limit);
			const table = historyTables[kind];
			let removed = 0;
			for (const { record } of table.entries()) {
				if (removed >= batch) break;
				if (record.accountId === accountId && table.remove(record.id)) removed++;
			}
			return removed;
		},
		async pruneExpiredFileUrls(before, limit) {
			const batch = Math.max(1, limit);
			let removed = 0;
			for (const { record } of fileUrls.entries()) {
				if (removed >= batch) break;
				if (record.expiresAt <= before && fileUrls.remove(record.id)) removed++;
			}
			return removed;
		},
		async pruneExpiredDeviceLogins(before, limit) {
			const batch = Math.max(1, limit);
			let removed = 0;
			for (const { record } of deviceLogins.entries()) {
				if (removed >= batch) break;
				if (record.expiresAt <= before && deviceLogins.remove(record.id)) removed++;
			}
			return removed;
		},
		async countPendingDeviceLogins(at) {
			let count = 0;
			for (const login of deviceLogins.records.values()) {
				if (login.state === "pending" && login.expiresAt > at) count++;
			}
			return count;
		},
		sandboxSamples: sandboxSamples.collection,
		async listHostSandboxesForUsage(hostId) {
			const placed = new Set<string>(PLACED_SANDBOX_STATES);
			return sandboxes
				.entries()
				.filter(({ record }) => record.hostId === hostId && placed.has(record.state))
				.map(({ record }) => ({
					id: record.id,
					...(record.oomKills === undefined ? {} : { oomKills: structuredClone(record.oomKills) }),
				}));
		},
		async sandboxesRead(ids) {
			return [...new Set(ids)].flatMap((id) => {
				const sandbox = sandboxes.records.get(id);
				return sandbox === undefined ? [] : [structuredClone(sandbox)];
			});
		},
		sandboxesSeen: async (accountId) =>
			recordsOf(sandboxes)
				.filter((sandbox) => sandbox.accountId === accountId && sandbox.state !== "deleted")
				.map((sandbox) => structuredClone(sandbox)),
		countActiveSandboxes: async (accountId) => activeOf(accountId),
		async insertSandboxesWithinLimit(records, accountId, limit) {
			if (limit !== undefined && activeOf(accountId) + records.length > limit) return false;
			// All copied before any is written.
			for (const record of structuredClone(records)) sandboxes.set(record);
			return true;
		},
		async withdrawSandboxes(ids) {
			const owing = ids.flatMap((id) => {
				const record = sandboxes.records.get(id);
				return record?.createdOwed === true ? [structuredClone(record)] : [];
			});
			for (const { id } of owing) sandboxes.remove(id);
			return owing;
		},
		async updateSandboxWithinLimit(id, change, limit) {
			let full = false;
			const written = await sandboxes.collection.update(id, (current) => {
				const next = change(current);
				full = next !== undefined && takesPlace(current, next) && activeOf(current.accountId) >= limit;
				return full ? undefined : next;
			});
			return full ? "full" : written;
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
	};
}

/** Personal accounts made for a person get this, then their user ID (`personalAccountIdOf` in auth.ts). */
export const PERSONAL_ACCOUNT_PREFIX = "acc_p_";

/** Refused: the account a write is for has closed (its person deleted their account) or gone. */
export const ACCOUNT_CLOSED_MESSAGE = "This account is being deleted";

/**
 * The store, with the records an account keeps beside its sandboxes (environments, bucket sources, webhooks and their
 * deliveries, telemetry, proxy settings, join tokens, pools, events and their outbox, GitHub runner integrations and their jobs, new sticky disks, sandboxes' samples) fenced against its deletion: a write is checked once it
 * has landed, and one that landed in an account that has closed or gone is taken out again and refused. So a write
 * already under way when the account closed, however late it lands, never leaves a record behind, and an update never
 * brings a deleted record back (`update` writes only a record that is there). Sandboxes, snapshots and commands have
 * fences of their own, which know their lifecycles. Events, written on every sandbox's change, are checked behind the
 * write, so the caller waits no longer; one that landed in a closed account is still taken out again.
 */
export function fenceClosedAccounts(store: ComputeStore): ComputeStore {
	const open = async (accountId: string) => {
		const account = await store.accounts.get(accountId);
		return account !== undefined && account.closedAt === undefined;
	};
	function fenced<T extends { readonly id: string }>(
		collection: Collection<T>,
		accountOf: (record: T) => string | undefined,
		/**
		 * Check the account after the write without making the caller wait for it: no round trip added, for writes on a hot
		 * path. A record that landed in a closed account is still taken out again, a moment later.
		 */
		behind = false,
		/**
		 * Fence changes to records that exist, not only new ones. Off for records whose own cleanup must outlive the
		 * account's closing (GitHub runners: their leases and ending runners), which a closed account's writes can't add to.
		 */
		updates = true,
	): Collection<T> {
		const refuse = async (record: T): Promise<never> => {
			await collection.delete(record.id).catch(() => false);
			throw new KantelError("conflict", ACCOUNT_CLOSED_MESSAGE);
		};
		const check = async (record: T | undefined): Promise<void> => {
			const accountId = record === undefined ? undefined : accountOf(record);
			if (record === undefined || accountId === undefined || (await open(accountId))) return;
			await refuse(record);
		};
		return {
			get: (id) => collection.get(id),
			list: (where, anyOf) => collection.list(where, anyOf),
			listNewest: (where, options) => collection.listNewest(where, options),
			delete: (id) => collection.delete(id),
			deleteIf: (id, should) => collection.deleteIf(id, should),
			async put(record) {
				await collection.put(record);
				if (behind) {
					check(record).catch(() => undefined);
					return;
				}
				await check(record);
			},
			async insert(record) {
				const inserted = await collection.insert(record);
				if (inserted) await check(record);
				return inserted;
			},
			async update(id, change, expected) {
				const updated = await collection.update(id, change, expected);
				if (updates) await check(updated);
				return updated;
			},
		};
	}
	// An event that landed in a closed account is taken out again, its outbox record first. Behind the write: one is
	// written on every sandbox's change, so a read more, but no round trip more for the caller.
	const holdEvent = (event: StoredEvent): void => {
		open(event.accountId)
			.then(async (yes) => {
				if (yes) return;
				await store.eventOutbox.delete(event.id);
				await store.events.delete(event.id);
			})
			.catch(() => undefined);
	};
	const heldSays = (says: Says | undefined): Says | undefined =>
		says && {
			events: (written, was) => says.events(written, was),
			stored(event, sandbox, wanted) {
				holdEvent(event);
				return says.stored(event, sandbox, wanted);
			},
		};
	const byAccount = <T extends { readonly accountId?: string }>(record: T) => record.accountId;
	const isAccount = <T extends { readonly id: string }>(record: T) => record.id;
	return {
		...store,
		environments: fenced(store.environments, byAccount),
		bucketSources: fenced(store.bucketSources, byAccount),
		webhooks: fenced(store.webhooks, byAccount),
		deliveries: fenced(store.deliveries, byAccount),
		completeDelivery: async (deliveryId, webhookId, apply) => {
			const updated = await store.completeDelivery(deliveryId, webhookId, apply);
			if (updated !== undefined && !(await open(updated.accountId))) {
				await store.deliveries.delete(updated.id).catch(() => false);
				await store.webhooks.delete(webhookId).catch(() => false);
				throw new KantelError("conflict", ACCOUNT_CLOSED_MESSAGE);
			}
			return updated;
		},
		joinTokens: fenced(store.joinTokens, byAccount),
		pools: fenced(store.pools, (pool) => (pool.owner === OPERATOR_POOLS ? undefined : pool.owner)),
		// Written on every sandbox's change, so checked behind the write: one read more, no round trip more for the caller.
		events: fenced(store.events, byAccount, true),
		eventOutbox: fenced(store.eventOutbox, byAccount),
		eventWrites: {
			async put(event) {
				const wanted = await store.eventWrites.put(event);
				holdEvent(event);
				return wanted;
			},
		},
		sandboxes: {
			get: (id) => store.sandboxes.get(id),
			list: (where, anyOf) => store.sandboxes.list(where, anyOf),
			listNewest: (where, options) => store.sandboxes.listNewest(where, options),
			put: (record) => store.sandboxes.put(record),
			insert: (record) => store.sandboxes.insert(record),
			update: (id, change, expected, says) => store.sandboxes.update(id, change, expected, heldSays(says)),
			delete: (id) => store.sandboxes.delete(id),
			deleteIf: (id, should) => store.sandboxes.deleteIf(id, should),
		},
		sandboxSamples: fenced(store.sandboxSamples, byAccount),
		// Keyed by their account.
		telemetry: fenced(store.telemetry, isAccount),
		proxies: fenced(store.proxies, isAccount),
		// New ones only: their cleanup (leases, ending runners) runs on while their account closes, and consumes them.
		githubRunners: fenced(store.githubRunners, byAccount, false, false),
		async connectGithubRunners(record, key) {
			await store.connectGithubRunners(record, key);
			if (await open(record.accountId)) return;
			await store.githubRunners.delete(record.id).catch(() => false);
			await store.apiKeys.delete(key.id).catch(() => false);
			throw new KantelError("conflict", ACCOUNT_CLOSED_MESSAGE);
		},
		githubRunnerJobs: fenced(store.githubRunnerJobs, byAccount, true),
		githubRunnerMachines: fenced(store.githubRunnerMachines, byAccount, false, false),
		stickyDisks: fenced(store.stickyDisks, byAccount),
		stickyDiskVersions: fenced(store.stickyDiskVersions, byAccount),
		stickyDiskNames: fenced(store.stickyDiskNames, byAccount),
		// A new disk only. Tombstones aren't fenced: an account's teardown writes them after it has closed, and they
		// outlive it, so hosts that were away still have the disk's versions deleted (`STICKY_TOMBSTONE_MS`). A commit
		// needs a live disk, and the teardown tombstones every disk before it reads their versions.
		stickyDiskWrites: {
			...store.stickyDiskWrites,
			async create(disk) {
				const created = await store.stickyDiskWrites.create(disk);
				if (created && !(await open(disk.accountId))) {
					await store.stickyDiskNames
						.deleteIf(stickyDiskNameId(disk.accountId, disk.name), (claim) => claim.diskId === disk.id)
						.catch(() => false);
					await store.stickyDisks.delete(disk.id).catch(() => false);
					throw new KantelError("conflict", ACCOUNT_CLOSED_MESSAGE);
				}
				return created;
			},
		},
	};
}
