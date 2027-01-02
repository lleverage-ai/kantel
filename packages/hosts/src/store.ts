/**
 * Where the host registry keeps its records: hosts, their one-time join tokens, and which host each sandbox is on.
 * In SQL (SQLite on D1 or a Durable Object, Postgres self-hosted) or in memory, behaving the same.
 *
 * Secrets are never stored: a join token's row and a host's row hold the SHA-256 of the token or credential. A join
 * token is spent by one conditional update, so two hosts racing with the same token can't both join.
 */
import { KantelError } from "@kantel/contracts";
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { isIndexStatement, migratePostgresIndexes } from "@kantel/sql/postgres-indexes";
import type { HostCapacity, HostFacts, SandboxTier } from "./protocol.ts";
import { hostReleasesSchema } from "./releases.ts";

export interface HostRecord {
	readonly id: string;
	readonly name: string;
	readonly labels: { readonly [key: string]: string };
	/** The credential's SHA-256, hex. */
	readonly credentialHash: string;
	readonly revoked: boolean;
	readonly draining: boolean;
	/** When the host entered draining state; absent when not draining. */
	readonly drainedAt?: number;
	readonly joinedAt: number;
	readonly lastSeenAt?: number;
	/** As it last said in its hello. */
	readonly facts?: HostFacts;
	/** As it last said in a hello or heartbeat. */
	readonly capacity?: HostCapacity;
	/** When Kantel received `capacity`. Absent from a record kept before it was written. */
	readonly capacityAt?: number;
	/**
	 * The account whose own host it is: only that account's sandboxes go on it. Absent for a host
	 * the operator joined, which every account shares.
	 */
	readonly accountId?: string;
	/**
	 * The pool it is in, as the compute plane keeps pools: from the join token it spent, or a move. Absent for a host
	 * joined before pools, or with the registry's own join token, until the compute plane says.
	 */
	readonly poolId?: string;
	/**
	 * Its address in its pool's mesh (`HOST_FEATURES.mesh`), and the pool it was given in: one /128 in the pool's /48
	 * (`mesh.ts`), kept so it stays the same across reconnects, and given again once the host is in another pool. Its
	 * public key and endpoints are its facts' (`HostFacts.mesh`), as its last hello said. Absent until a host with the
	 * feature is in a pool.
	 */
	readonly mesh?: { readonly poolId: string; readonly address: string };
	/**
	 * The latest drain or undrain the compute plane ordered (`StoredHost.drainEpoch`): one older than it isn't taken, so
	 * one held up can't undo a later one. Absent until one is ordered.
	 */
	readonly drainEpoch?: number;
	/**
	 * The connection it last said hello on, by a name of its own, written with what the hello says of it: what it said on
	 * one before changes no placement from then on (`SaidOn`). Absent until it says hello to a gateway that writes it.
	 */
	readonly connection?: string;
}

/**
 * The connection a host said something on, as its record had it then (`HostRecord.connection`). A placement write given
 * it is made only while that is still the host's last, judged in the same write. As a hello names its own before it reads
 * the host's placements, an earlier connection's word is either there for it to read, or never written.
 */
export interface SaidOn {
	readonly hostId: string;
	readonly connection: string | undefined;
}

/** States in which a placement's microVM books its host's CPUs. */
export const BOOKING_STATES: readonly string[] = ["starting", "running", "stopping"];

/** `BOOKING_STATES` as SQL string literals so partial-index predicates and query `WHERE` clauses stay identical. */
const BOOKING_STATES_SQL = BOOKING_STATES.map((state) => `'${state}'`).join(", ");

/** The vCPUs `placements`' live microVMs book on `hostId`, but `except`'s (a create placed again under its ID). */
export function bookedOn(placements: readonly PlacementRecord[], hostId: string, except?: string): number {
	return placements
		.filter(
			(placement) =>
				placement.hostId === hostId &&
				placement.sandboxId !== except &&
				placement.tier === "microvm" &&
				BOOKING_STATES.includes(placement.state),
		)
		.reduce((sum, placement) => sum + placement.vcpus, 0);
}

/**
 * Whether `host` admits a new placement (a create, a snapshot's restore, a fork) or an upgrade's microVM: there, neither
 * draining nor revoked, and, kept to `poolId`, in that pool where its pool is known here (a host the compute plane hasn't
 * told its pool yet admits). The one rule for every admission: `placeOnTakingHost` writes under it in one statement
 * (the SQL stores as its own predicate, kept the same), and an upgrade checks its target by it once its intent is written.
 */
export function admits(host: HostRecord | undefined, poolId: string | undefined): host is HostRecord {
	if (host === undefined || host.draining === true || host.revoked === true) return false;
	return poolId === undefined || host.poolId === undefined || host.poolId === poolId;
}

export interface JoinTokenRecord {
	readonly id: string;
	/** The token's SHA-256, hex. */
	readonly hash: string;
	readonly name?: string;
	readonly labels: { readonly [key: string]: string };
	readonly createdAt: number;
	readonly expiresAt: number;
	readonly usedAt?: number;
	readonly hostId?: string;
}

/**
 * Which host a sandbox is on: one, as its disk and memory are there. A move, or an upgrade on another host, is kept here
 * until the one write that makes it the other host's (`move`, `upgrade`, `cleanup`).
 */
export interface PlacementRecord {
	readonly sandboxId: string;
	readonly hostId: string;
	readonly tier: SandboxTier;
	readonly size: string;
	readonly owner?: string;
	readonly vcpus: number;
	readonly memoryMiB: number;
	readonly diskGiB: number;
	readonly state: string;
	readonly createdAt: number;
	readonly updatedAt: number;
	/**
	 * The create attempt it was admitted for (`CreateSandboxInput.attempt`), which the host's reports of it are about: a
	 * create's settlement takes only these as word on its own attempt. Absent: a first attempt's (a fork by a gateway from
	 * before they said theirs).
	 */
	readonly attempt?: number;
	/**
	 * The template snapshot ID (`tsn_…`) sent to the host on this create attempt (`HostTemplateBoot.snapshot`), so a
	 * lost create settled after a disconnect or gateway restart still knows which runtime's snapshot was restored.
	 */
	readonly templateSnapshotId?: string;
	/** Resolved base image provenance of `templateSnapshotId`, persisted alongside it for lost-create settlement. */
	readonly templateImage?: string;
	/**
	 * True when this create attempt had a template snapshot but placement chose a fresh host instead (`bootsFreshInstead`),
	 * so a lost create settles as a fresh boot rather than claiming the primary snapshot.
	 */
	readonly templateBootedFresh?: true;
	/**
	 * An isolate's upgrade to a microVM under way, kept before anything is sent: its operation ID, the host its microVM
	 * is (or may be) on and at what size, and whether that host does it itself (`host`) or Kantel copies the files to it
	 * (`copy`), so one whose answer or gateway is lost is settled, not guessed.
	 */
	readonly upgrade?: {
		readonly operationId: string;
		readonly target: string;
		readonly phase: "host" | "copy";
		readonly size?: {
			readonly name: string;
			readonly vcpus: number;
			readonly memoryMiB: number;
			readonly diskGiB: number;
		};
		/**
		 * The copy's own name to its target (as `PlacementRecord.admission`, which it becomes), so what deletes it there
		 * deletes no other upgrade's. Absent on one its own host does, and on one a gateway from before it began.
		 */
		readonly admission?: string;
		/**
		 * Who is rolling it back (`by`, one rollback's own token) until when: the gateway that may send its compensating
		 * calls, so two never roll back the same upgrade at once. Lapsed, its gateway is taken to be gone.
		 */
		readonly settling?: { readonly by: string; readonly until: number };
		/**
		 * A rollback has begun, as a move's `rollingBack`: the microVM is never made the sandbox from then on, since its
		 * delete may have landed already. Only a rollback that finishes clears it, with the upgrade.
		 */
		readonly rollingBack?: true;
	};
	/**
	 * The last upgrades settled as ones that didn't happen (their operation IDs, newest last, `UPGRADES_OVER_KEPT` at
	 * most): none begins after that, however late its gateway gets to it, as the compute plane has the isolate back.
	 */
	readonly upgradesOver?: readonly string[];
	/**
	 * A microVM's move to another host under way (docs/design/disk-store.md, "Moving a sandbox to another host"), kept
	 * before anything is sent: its operation ID (the version its source exports, `sandbox.export`), the host it is (or
	 * may be) copied to and at what size, how far it got (`copy`: its files being exported and fetched; for a running
	 * sandbox's, `stop`: being stopped, then `final-copy`: copied again over the first copy; `start`: started on the
	 * target), and the export's map digest once its source has made it, which the target's `disk.locate` is answered
	 * from. A running sandbox's move (`live`) first exports it as it runs, as the version `moveLiveVersion` names, whose
	 * map digest is `liveDigest`. Until the placement switches, a failure rolls it back (`settling`, as an upgrade's):
	 * the target's copies cancelled, the source's exports deleted, the sandbox left where it was (stopped, once its move
	 * has stopped it: the compute plane starts it again).
	 */
	readonly move?: {
		readonly operationId: string;
		readonly target: string;
		readonly phase: "copy" | "stop" | "final-copy" | "start";
		readonly live?: true;
		readonly liveDigest?: string;
		readonly size: {
			readonly name: string;
			readonly vcpus: number;
			readonly memoryMiB: number;
			readonly diskGiB: number;
		};
		readonly mapDigest?: string;
		/**
		 * Its memory moves too (`HOST_FEATURES.sandboxMoveMemory`, the hosts' fingerprints matching): a running sandbox is
		 * stopped keeping it, and its export makes the same version of its memory's object (`sandbox-memory`), whose map
		 * digest is `memoryDigest`.
		 */
		readonly memory?: true;
		readonly memoryDigest?: string;
		readonly settling?: { readonly by: string; readonly until: number };
		/**
		 * A rollback has begun (its first claim): the move never switches from then on, whatever becomes of that claim,
		 * since a compensating call may have landed already. Only a rollback that finishes clears it, with the move.
		 */
		readonly rollingBack?: true;
	};
	/**
	 * The last move that switched the sandbox here (its operation ID) and the host it came from: kept until another move
	 * switches it, so a move whose gateway went after the switch (its source's copy deleted or not) is settled as done,
	 * never taken for one rolled back.
	 */
	readonly moved?: { readonly operationId: string; readonly from: string };
	/**
	 * What is still to be deleted from another host (`hostId`), once that host can be reached: an upgraded microVM's
	 * isolate, or a moved microVM's source copy (`tier` `microvm`; absent, an isolate). `fenced`: the copy a lost host's
	 * fence held there, of a sandbox made again on another host since (`CreateSandboxInput.replacesLost`): deleted as a
	 * fence's is, when that host connects again and before it is used (`onFence`).
	 */
	readonly cleanup?: {
		readonly hostId: string;
		readonly operationId: string;
		readonly tier?: SandboxTier;
		readonly fenced?: true;
		/** With `fenced`: the copy's name to that host (`admission`), so what is made there since is never taken for it. */
		readonly admission?: string;
	};
	/**
	 * When its host was counted as lost with it there (`HostsService.sandboxes.fence`): its state is `lost`, nothing its
	 * host reports changes it, and the host deletes it when it connects again, before it is used (`onFence`); then the
	 * placement goes. Absent: not fenced.
	 */
	readonly fenced?: number;
	/**
	 * A copy its host made after the sandbox's placement went (a create's or fork's late answer, `fenceOrphan`), fenced
	 * only so it is deleted there as a lost host's copy is: never a loss of the sandbox, so it is never reported to the
	 * compute plane (`ComputeHooks.sandboxLost`) nor offered to its loss passes. So too for the copy of an attempt at
	 * making the sandbox that was given up on (`LeftCopies.letGo`). It names no attempt, and nothing is placed over it.
	 */
	readonly orphan?: true;
	/**
	 * Its name to its host: its create or fork carries it, and the host keeps it with the sandbox. So a delete of what
	 * this placement's attempt made names that and nothing made since under the same ID (`HostMethods.delete`).
	 */
	readonly admission?: string;
	/**
	 * On a late copy (`orphan`): what its host has under its ID isn't this placement's own, and isn't known yet. Its fence
	 * asks the host, and records whose it is (`admission`), before it has it deleted.
	 */
	readonly unidentified?: true;
	/**
	 * The gateway's run that is deleting a fenced copy on its host (`LeftCopies.runFences`), and when that is over
	 * whatever became of the run. One is at its host at a time, and nothing is placed over it until that has ended: a host
	 * from before `admission` deletes by the sandbox's ID alone.
	 */
	readonly deleter?: { readonly by: string; readonly until: number };
	/**
	 * When its host had it again, after saying it hadn't (`lost`), while the compute plane is still to be told so: written
	 * with the state that says it has, and gone once it has been told of that very return. So it is told whatever becomes of
	 * the gateway meanwhile.
	 */
	readonly returned?: number;
}

/** What placement needs from each host's placements: its booked microVM vCPUs and isolate owners. */
export interface HostPlacementSummary {
	readonly bookedVcpus: number;
	readonly owners: ReadonlySet<string>;
}

export interface HostStore {
	insertJoinToken(token: JoinTokenRecord): Promise<void>;
	/**
	 * Spends a token, once: resolves it when it was unspent and unexpired at `now`, marking it used by `hostId`, and
	 * undefined otherwise.
	 */
	spendJoinToken(hash: string, hostId: string, now: number): Promise<JoinTokenRecord | undefined>;
	insertHost(host: HostRecord): Promise<void>;
	getHost(id: string): Promise<HostRecord | undefined>;
	hostByCredential(hash: string): Promise<HostRecord | undefined>;
	/** Every host, revoked ones too, oldest first. */
	listHosts(): Promise<HostRecord[]>;
	putHost(host: HostRecord): Promise<void>;
	/**
	 * Changes a host as it is now, atomically: `change` is given the stored record and answers the next (undefined
	 * leaves it). A write that raced another is redone on the newer record, so a report never undoes an operator's
	 * change (its name, labels, drain) or a revocation. Resolves what was written, or undefined.
	 */
	updateHost(id: string, change: (host: HostRecord) => HostRecord | undefined): Promise<HostRecord | undefined>;
	putPlacement(placement: PlacementRecord): Promise<void>;
	/** Puts a placement only while its sandbox has none, judged in the same write: whether it did. */
	insertPlacement(placement: PlacementRecord): Promise<boolean>;
	/**
	 * Puts a placement only over its own, judged in the same write: its sandbox's placement on the same host, written at
	 * the same `createdAt`, by the same name (`admission`), no fence holding it, and `on` as `updatePlacement`
	 * has it. Whether it did.
	 */
	replacePlacement(placement: PlacementRecord, on?: SaidOn): Promise<boolean>;
	/**
	 * Puts a new sandbox's placement only while its host admits it (`admits`: neither draining nor revoked, and in
	 * `poolId` where that is given and the host's pool is known), as one write. A create that read its host before a
	 * drain is refused here, so a host drained, found empty and moved to another pool never takes one after (the compute
	 * plane's move). Answers the pool its host was in as it admitted it (absent where it has none yet), or undefined,
	 * writing nothing, when it didn't. With `maxVcpus` (its pool's vCPU cap, `Placement.maxVcpus`), a microVM is put only
	 * while the host's live microVMs' vCPUs (`bookedOn`) and its own are at most that, or the host has none booked, checked
	 * in the same write: else it answers "vcpus", writing nothing, so creates at once can't both take the last of it.
	 * Only over the placement its caller read and may replace (`over`, exactly as it was), or none, judged in the same
	 * write: with any other there it answers "taken", writing nothing. So a create that was overtaken since it looked
	 * never writes over what a later one placed.
	 */
	placeOnTakingHost(
		placement: PlacementRecord,
		poolId?: string,
		maxVcpus?: number,
		over?: PlacementRecord,
	): Promise<{ readonly poolId?: string } | "vcpus" | "taken" | undefined>;
	/**
	 * Everything that has something on `hostId`, in one read: its own placements (a lost one not), and placements on
	 * other hosts with an upgrade under way whose microVM is (or may be) there, or an upgraded isolate there still to be
	 * deleted (`cleanup`). One read, so a handover between hosts (one write) is seen on one side of it or the other.
	 */
	occupying(hostId: string): Promise<PlacementRecord[]>;
	/**
	 * Every placement with a pending fence on `hostId`, in one read: placements on `hostId` with `fenced` set, and
	 * placements elsewhere with a fenced cleanup owed to `hostId` (`cleanup.hostId === hostId && cleanup.fenced`).
	 */
	fencedOn(hostId: string): Promise<PlacementRecord[]>;
	/**
	 * Changes a placement as it is now, atomically, as `updateHost` does a host: `change` is given the stored record and
	 * answers the next (undefined leaves it), and a write that raced another is redone on the newer record. A host's
	 * report goes through it, so one read before an upgrade's handover never writes back the placement it read. With `on`,
	 * only while that is still its host's last connection (`SaidOn`). Resolves what was written, or undefined. A `change`
	 * that answers the record it was given writes nothing, and that is resolved, as long as `on` holds.
	 */
	updatePlacement(
		sandboxId: string,
		change: (placement: PlacementRecord) => PlacementRecord | undefined,
		on?: SaidOn,
	): Promise<PlacementRecord | undefined>;
	/**
	 * Changes a placement as `updatePlacement` does, only while the record of `hostId` still says it was last seen at
	 * `seenAt` (absent: never), judged in the same write: a lost host's fence (`HostsService.sandboxes.fence`), which must
	 * never land once the host has connected again, as its hello moves `lastSeenAt` before the host is used. A host with
	 * no record never connects again, and doesn't stop it. On Postgres the host's row is locked in the same statement, so
	 * a hello writing it waits for this write, and this one waits for a hello under way and then reads it. Resolves what
	 * was written; undefined when `change` left it (so a placement fenced already is answered whatever its host did
	 * since); `seen` when the host was seen since `seenAt`, writing nothing.
	 */
	updatePlacementUnseen(
		sandboxId: string,
		hostId: string,
		seenAt: number | undefined,
		change: (placement: PlacementRecord) => PlacementRecord | undefined,
	): Promise<PlacementRecord | "seen" | undefined>;
	getPlacement(sandboxId: string): Promise<PlacementRecord | undefined>;
	placementsOn(hostId: string): Promise<PlacementRecord[]>;
	/** The placements on each of `hostIds`, in one read: a host with none is absent. */
	placementsOnHosts(hostIds: readonly string[]): Promise<Map<string, PlacementRecord[]>>;
	/** Each host's booked microVM vCPUs (`BOOKING_STATES`) and isolate owners, in one read: a host with neither is absent. */
	placementSummaries(hostIds: readonly string[]): Promise<Map<string, HostPlacementSummary>>;
	removePlacement(sandboxId: string): Promise<void>;
	/** Removes a placement only if, as it is now, `should` says so, and `on` as `updatePlacement` has it: whether it did. */
	removePlacementIf(sandboxId: string, should: (placement: PlacementRecord) => boolean, on?: SaidOn): Promise<boolean>;
}

/**
 * Whether a placement is what is left of a sandbox deleted while its upgrade still owed its old host the isolate's
 * removal: on that host, with its `cleanup` naming it.
 */
export function isLeftover(placement: PlacementRecord): boolean {
	return placement.cleanup !== undefined && placement.cleanup.hostId === placement.hostId;
}

/**
 * Whether a placement has something on `hostId`: it is there (and not lost), or it is elsewhere with its upgrade's
 * microVM, its move's copy, or what is left of it to delete there.
 */
function occupies(placement: PlacementRecord, hostId: string): boolean {
	if (placement.hostId === hostId) return placement.state !== "lost";
	return (
		placement.upgrade?.target === hostId || placement.move?.target === hostId || placement.cleanup?.hostId === hostId
	);
}

/** Whether a placement is as `other` was read, as it is kept (`JSON.stringify`). */
function sameRecord(placement: PlacementRecord, other: PlacementRecord | undefined): boolean {
	return other !== undefined && JSON.stringify(placement) === JSON.stringify(other);
}

/** Placements grouped by their host, in the order given. */
function byHost(placements: readonly PlacementRecord[]): Map<string, PlacementRecord[]> {
	const grouped = new Map<string, PlacementRecord[]>();
	for (const placement of placements) {
		const list = grouped.get(placement.hostId);
		if (list === undefined) grouped.set(placement.hostId, [placement]);
		else list.push(placement);
	}
	return grouped;
}

/** Records in memory, for tests and a deployment with no database. */
export function createMemoryHostStore(): HostStore {
	const tokens = new Map<string, JoinTokenRecord>();
	const hosts = new Map<string, HostRecord>();
	const placements = new Map<string, PlacementRecord>();
	const copy = <T>(value: T): T => structuredClone(value);
	const isLast = (on: SaidOn | undefined) =>
		on === undefined || (hosts.has(on.hostId) && hosts.get(on.hostId)?.connection === on.connection);
	return {
		async insertJoinToken(token) {
			tokens.set(token.hash, copy(token));
		},
		async spendJoinToken(hash, hostId, now) {
			const token = tokens.get(hash);
			if (token === undefined || token.usedAt !== undefined || token.expiresAt <= now) return undefined;
			const spent = { ...token, usedAt: now, hostId };
			tokens.set(hash, spent);
			return copy(spent);
		},
		async insertHost(host) {
			hosts.set(host.id, copy(host));
		},
		async getHost(id) {
			const host = hosts.get(id);
			return host === undefined ? undefined : copy(host);
		},
		async hostByCredential(hash) {
			const host = [...hosts.values()].find((candidate) => candidate.credentialHash === hash);
			return host === undefined ? undefined : copy(host);
		},
		async listHosts() {
			return [...hosts.values()].sort((a, b) => a.joinedAt - b.joinedAt).map(copy);
		},
		async putHost(host) {
			// Revocation sticks: a write that read the host before it was revoked doesn't bring its credential back.
			const revoked = hosts.get(host.id)?.revoked === true;
			hosts.set(host.id, copy(revoked ? { ...host, revoked: true } : host));
		},
		async updateHost(id, change) {
			// Read, change and write with no await between them: nothing else runs in between.
			const current = hosts.get(id);
			if (current === undefined) return undefined;
			const next = change(copy(current));
			if (next === undefined) return undefined;
			const written = current.revoked ? { ...next, revoked: true } : next;
			hosts.set(id, copy(written));
			return copy(written);
		},
		async putPlacement(placement) {
			placements.set(placement.sandboxId, copy(placement));
		},
		async insertPlacement(placement) {
			if (placements.has(placement.sandboxId)) return false;
			placements.set(placement.sandboxId, copy(placement));
			return true;
		},
		async replacePlacement(placement, on) {
			const current = placements.get(placement.sandboxId);
			if (current?.hostId !== placement.hostId || current.createdAt !== placement.createdAt) return false;
			if (current.admission !== placement.admission || current.fenced !== undefined || !isLast(on)) return false;
			placements.set(placement.sandboxId, copy(placement));
			return true;
		},
		async occupying(hostId) {
			return [...placements.values()].filter((placement) => occupies(placement, hostId)).map(copy);
		},
		async fencedOn(hostId) {
			return [...placements.values()]
				.filter(
					(placement) =>
						(placement.hostId === hostId && placement.fenced !== undefined) ||
						(placement.cleanup?.hostId === hostId && placement.cleanup.fenced === true),
				)
				.sort((a, b) => a.createdAt - b.createdAt || a.sandboxId.localeCompare(b.sandboxId))
				.map(copy);
		},
		async placeOnTakingHost(placement, poolId, maxVcpus, over) {
			const host = hosts.get(placement.hostId);
			const there = placements.get(placement.sandboxId);
			if (there !== undefined && !sameRecord(there, over)) return "taken";
			if (!admits(host, poolId)) return undefined;
			if (maxVcpus !== undefined && placement.tier === "microvm") {
				const booked = bookedOn([...placements.values()], placement.hostId, placement.sandboxId);
				if (booked > 0 && booked + placement.vcpus > maxVcpus) return "vcpus";
			}
			placements.set(placement.sandboxId, copy(placement));
			return host.poolId === undefined ? {} : { poolId: host.poolId };
		},
		async updatePlacement(sandboxId, change, on) {
			// Read, change and write with no await between them: nothing else runs in between.
			const current = placements.get(sandboxId);
			if (current === undefined) return undefined;
			const next = change(copy(current));
			if (next === undefined || !isLast(on)) return undefined;
			placements.set(sandboxId, copy(next));
			return copy(next);
		},
		async updatePlacementUnseen(sandboxId, hostId, seenAt, change) {
			// Read, change, check its host and write with no await between them: nothing else runs in between.
			const current = placements.get(sandboxId);
			if (current === undefined) return undefined;
			const next = change(copy(current));
			if (next === undefined) return undefined;
			const host = hosts.get(hostId);
			if (host !== undefined && host.lastSeenAt !== seenAt) return "seen";
			placements.set(sandboxId, copy(next));
			return copy(next);
		},
		async getPlacement(sandboxId) {
			const placement = placements.get(sandboxId);
			return placement === undefined ? undefined : copy(placement);
		},
		async placementsOn(hostId) {
			return [...placements.values()]
				.filter((placement) => placement.hostId === hostId)
				.sort((a, b) => a.createdAt - b.createdAt)
				.map(copy);
		},
		async placementsOnHosts(hostIds) {
			const wanted = new Set(hostIds);
			return byHost(
				[...placements.values()]
					.filter((placement) => wanted.has(placement.hostId))
					.sort((a, b) => a.createdAt - b.createdAt)
					.map(copy),
			);
		},
		async placementSummaries(hostIds) {
			const wanted = new Set(hostIds);
			const totals = new Map<string, { bookedVcpus: number; owners: Set<string> }>();
			for (const placement of placements.values()) {
				if (!wanted.has(placement.hostId)) continue;
				const liveMicrovm = placement.tier === "microvm" && BOOKING_STATES.includes(placement.state);
				const isolateOwner =
					placement.tier === "isolate" && placement.owner !== undefined ? placement.owner : undefined;
				if (!liveMicrovm && isolateOwner === undefined) continue;
				let entry = totals.get(placement.hostId);
				if (entry === undefined) {
					entry = { bookedVcpus: 0, owners: new Set() };
					totals.set(placement.hostId, entry);
				}
				if (liveMicrovm) entry.bookedVcpus += placement.vcpus;
				if (isolateOwner !== undefined) entry.owners.add(isolateOwner);
			}
			return totals;
		},
		async removePlacement(sandboxId) {
			placements.delete(sandboxId);
		},
		async removePlacementIf(sandboxId, should, on) {
			const current = placements.get(sandboxId);
			if (current === undefined || !should(copy(current)) || !isLast(on)) return false;
			return placements.delete(sandboxId);
		},
	};
}

/** The registry's tables and indexes, for SQLite and Postgres alike. */
export function hostsSchema(dialect: SqlDriver["dialect"]): string[] {
	const pg = dialect === "postgres";
	const real = pg ? "DOUBLE PRECISION" : "REAL";
	const upgradeTarget = pg ? "(data::jsonb -> 'upgrade' ->> 'target')" : "json_extract(data, '$.upgrade.target')";
	const moveTarget = pg ? "(data::jsonb -> 'move' ->> 'target')" : "json_extract(data, '$.move.target')";
	const cleanupHost = pg ? "(data::jsonb -> 'cleanup' ->> 'hostId')" : "json_extract(data, '$.cleanup.hostId')";
	const fencedField = pg ? "(data::jsonb -> 'fenced')" : "json_extract(data, '$.fenced')";
	return [
		`CREATE TABLE IF NOT EXISTS compute_host_join_tokens (
			hash TEXT PRIMARY KEY,
			id TEXT NOT NULL UNIQUE,
			expires_at ${real} NOT NULL,
			used_at ${real},
			data TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS compute_hosts (
			id TEXT PRIMARY KEY,
			credential_hash TEXT NOT NULL UNIQUE,
			joined_at ${real} NOT NULL,
			data TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS compute_placements (
			sandbox_id TEXT PRIMARY KEY,
			host_id TEXT NOT NULL,
			created_at ${real} NOT NULL,
			data TEXT NOT NULL
		)`,
		"CREATE INDEX IF NOT EXISTS compute_placements_host ON compute_placements (host_id, created_at)",
		// Partial indexes for `placementSummaries` and `placeWithinVcpus`: stopped and paused microVMs stay in
		// `compute_placements` for disk accounting, so a create reads only live microVMs and isolates with an owner.
		// SQLite includes the predicate expressions and `vcpus`/`owner` so both reads stay covering index scans.
		pg
			? `CREATE INDEX IF NOT EXISTS compute_placements_live_microvms ON compute_placements (host_id, sandbox_id) WHERE (data::jsonb ->> 'tier') = 'microvm' AND (data::jsonb ->> 'state') IN (${BOOKING_STATES_SQL})`
			: `CREATE INDEX IF NOT EXISTS compute_placements_live_microvms ON compute_placements (host_id, json_extract(data, '$.tier'), json_extract(data, '$.state'), sandbox_id, json_extract(data, '$.vcpus')) WHERE json_extract(data, '$.tier') = 'microvm' AND json_extract(data, '$.state') IN (${BOOKING_STATES_SQL})`,
		pg
			? "CREATE INDEX IF NOT EXISTS compute_placements_isolate_owners ON compute_placements (host_id) WHERE (data::jsonb ->> 'tier') = 'isolate' AND (data::jsonb ->> 'owner') IS NOT NULL"
			: "CREATE INDEX IF NOT EXISTS compute_placements_isolate_owners ON compute_placements (host_id, json_extract(data, '$.tier'), json_extract(data, '$.owner')) WHERE json_extract(data, '$.tier') = 'isolate' AND json_extract(data, '$.owner') IS NOT NULL",
		// Partial indexes for `occupying(hostId)` and `fencedOn(hostId)`: almost no placements are mid-upgrade, mid-move,
		// awaiting cleanup, or fenced, so each stays tiny and avoids scanning `compute_placements`.
		`CREATE INDEX IF NOT EXISTS compute_placements_upgrade_target ON compute_placements (${upgradeTarget}) WHERE ${upgradeTarget} IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS compute_placements_move_target ON compute_placements (${moveTarget}) WHERE ${moveTarget} IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS compute_placements_cleanup_host ON compute_placements (${cleanupHost}) WHERE ${cleanupHost} IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS compute_placements_fenced_host ON compute_placements (host_id, created_at) WHERE ${fencedField} IS NOT NULL`,
		// When the latest kantel-host release was last checked, for every replica (`createSqlHostReleasesStore`).
		...hostReleasesSchema(dialect),
	];
}

/**
 * Creates the registry's tables and indexes if they are missing. On Postgres the tables are made in one batch under a
 * lock, then the indexes without locking out writes, one gateway at a time (`migratePostgresIndexes`, which says what it
 * asks of `driver`).
 */
export async function migrateHosts(driver: SqlDriver): Promise<void> {
	const statements = hostsSchema(driver.dialect);
	if (driver.dialect !== "postgres") return driver.batch(statements.map((sql) => ({ sql })));
	const tables = statements.filter((sql) => !isIndexStatement(sql));
	await driver.batch([{ sql: "SELECT pg_advisory_xact_lock(7316102024)" }, ...tables.map((sql) => ({ sql }))]);
	await migratePostgresIndexes(driver, ["compute_placements"], statements.filter(isIndexStatement));
}

const parse = <T>(row: Record<string, unknown>): T => JSON.parse(String(row.data)) as T;

/** Maximum bound values in a generated `IN (...)` list: stays safely below Cloudflare SQLite/D1's 100-parameter cap. */
const SQL_IN_CHUNK = 80;

/** How many times `updateHost` reads again after losing a write to another, before it gives up. */
const UPDATE_ATTEMPTS = 8;

type HostFlag = "draining" | "revoked";

/** Whether `table`'s host is none of `flags`, by the record's own fields, read once. */
export const hostIsntSql = (dialect: SqlDriver["dialect"], table: string, ...flags: HostFlag[]): string =>
	dialect === "postgres"
		? `(${table}.data::jsonb @@ '${flags.map((flag) => `$.${flag} == true`).join(" || ")}') IS NOT TRUE`
		: flags.map((flag) => `json_extract(${table}.data, '$.${flag}') IS NOT 1`).join(" AND ");

/** Records in SQL. Run `migrateHosts` first. */
export function createSqlHostStore(driver: SqlDriver): HostStore {
	const upsert = (table: string, key: string, columns: string[], values: SqlValue[]) => {
		const set = columns.filter((column) => column !== key).map((column) => `${column} = excluded.${column}`);
		return driver.query(
			`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ON CONFLICT (${key}) DO UPDATE SET ${set.join(", ")}`,
			values,
		);
	};
	const admission =
		driver.dialect === "postgres" ? "(data::jsonb ->> 'admission')" : "json_extract(data, '$.admission')";
	/** What an admission does where its sandbox is placed already: writes over `over` as it was read, or nothing. */
	const overOnly = (over: PlacementRecord | undefined) =>
		over === undefined
			? { sql: "ON CONFLICT (sandbox_id) DO NOTHING", params: [] }
			: {
					sql: `ON CONFLICT (sandbox_id) DO UPDATE SET host_id = excluded.host_id, created_at = excluded.created_at,
					data = excluded.data
				WHERE compute_placements.data = ?`,
					params: [JSON.stringify(over)],
				};
	const hostIsnt = (table: string, ...flags: HostFlag[]) => hostIsntSql(driver.dialect, table, ...flags);
	const pg = driver.dialect === "postgres";
	const fenced = pg ? "(data::jsonb -> 'fenced')" : "json_extract(data, '$.fenced')";
	/**
	 * What has a placement's write made only while `on` is its host's last connection: `first` goes before the statement,
	 * and `and` ends its conditions. On Postgres the host's row is locked against a hello writing it (`FOR SHARE`, so two
	 * reports don't wait for each other), and read as it then is: a hello's write waits for this one, and the placements it
	 * reads after have it. SQLite (D1 too) has one writer at a time.
	 */
	const whileLast = (on: SaidOn | undefined) => {
		if (on === undefined) return { first: { sql: "", params: [] }, and: { sql: "", params: [] } };
		const connection = pg ? "(host.data::jsonb ->> 'connection')" : "json_extract(host.data, '$.connection')";
		return {
			first: {
				sql: `WITH host AS (SELECT data FROM compute_hosts WHERE id = ?${pg ? " FOR SHARE" : ""}) `,
				params: [on.hostId],
			},
			and: {
				sql: ` AND EXISTS (SELECT 1 FROM host WHERE COALESCE(${connection}, '') = ?)`,
				params: [on.connection ?? ""],
			},
		};
	};
	/** Whether `on` is its host's last connection: why a write of `whileLast` didn't land, or not. */
	const isLast = async (on: SaidOn | undefined): Promise<boolean> => {
		if (on === undefined) return true;
		const [row] = await driver.query("SELECT data FROM compute_hosts WHERE id = ?", [on.hostId]);
		return row !== undefined && parse<HostRecord>(row).connection === on.connection;
	};
	const SELECT_HOST = "SELECT data FROM compute_hosts WHERE id = ?";
	const SELECT_PLACEMENT = "SELECT data FROM compute_placements WHERE sandbox_id = ?";
	const RETRY = Symbol("retry");
	/** Compare-and-set read/transform/write loop shared by host and placement conditional updates and deletes. */
	async function compareAndSet<Record, Result>(
		what: {
			readonly select: string;
			readonly id: string;
			readonly missing: Result;
			readonly label: string;
		},
		step: (current: Record, read: string) => Promise<Result | typeof RETRY>,
	): Promise<Result> {
		for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt += 1) {
			const [row] = await driver.query(what.select, [what.id]);
			if (row === undefined) return what.missing;
			const read = String(row.data);
			const result = await step(JSON.parse(read) as Record, read);
			if (result !== RETRY) return result;
		}
		throw new KantelError("unavailable", `${what.label} kept changing; try again`);
	}
	/**
	 * A capped microVM's admission (`placeOnTakingHost` with `maxVcpus`): the placement is inserted only while its host
	 * admits it and the vCPUs its live microVMs book (`bookedOn`, but its own ID's), with its own, are at most `maxVcpus`,
	 * or it has none booked. On Postgres the host's row is locked first, in the same transaction, so the insert's own read
	 * (a new snapshot under read committed) sees every placement admitted before it there; SQLite (D1 too) has one writer
	 * at a time. That it went in, and its host's pool, the write itself answers; why it didn't is read after.
	 */
	const placeWithinVcpus = async (
		placement: PlacementRecord,
		poolId: string | undefined,
		maxVcpus: number,
		over: PlacementRecord | undefined,
	): Promise<{ readonly poolId?: string } | "vcpus" | "taken" | undefined> => {
		const replaces = overOnly(over);
		const postgres = driver.dialect === "postgres";
		const field = (name: string, table: string) =>
			postgres ? `(${table}.data::jsonb ->> '${name}')` : `json_extract(${table}.data, '$.${name}')`;
		const vcpus = postgres ? `(${field("vcpus", "p")})::integer` : field("vcpus", "p");
		const pooled = poolId === undefined ? "" : ` AND (${field("poolId", "h")} IS NULL OR ${field("poolId", "h")} = ?)`;
		const insert = {
			sql: `WITH booked AS (
					SELECT COALESCE(SUM(${vcpus}), 0) AS total
					FROM compute_placements p
					WHERE p.host_id = ? AND p.sandbox_id <> ? AND ${field("tier", "p")} = 'microvm' AND ${field("state", "p")} IN (${BOOKING_STATES_SQL})
				), taking AS (
					SELECT h.id, ${field("poolId", "h")} AS pool
					FROM compute_hosts h, booked b
					WHERE h.id = ? AND ${hostIsnt("h", "draining", "revoked")}${pooled}
						AND (b.total = 0 OR b.total + ? <= ?)
				)
				INSERT INTO compute_placements (sandbox_id, host_id, created_at, data)
				SELECT ?, ?, ?, ? FROM taking WHERE true
				${replaces.sql}
				RETURNING sandbox_id, (SELECT pool FROM taking) AS pool`,
			params: [
				placement.hostId,
				placement.sandboxId,
				placement.hostId,
				...(poolId === undefined ? [] : [poolId]),
				placement.vcpus,
				maxVcpus,
				placement.sandboxId,
				placement.hostId,
				placement.createdAt,
				JSON.stringify(placement),
				...replaces.params,
			] satisfies SqlValue[],
		};
		const write = async (): Promise<readonly SqlRow[]> => {
			if (!postgres) return driver.query(insert.sql, insert.params);
			if (driver.batchQuery === undefined) throw new Error("The host store needs a Postgres driver with batchQuery");
			const lock = { sql: "SELECT id FROM compute_hosts WHERE id = ? FOR UPDATE", params: [placement.hostId] };
			const [, rows = []] = await driver.batchQuery([lock, insert]);
			return rows;
		};
		const [written] = await write();
		if (written !== undefined) return typeof written.pool === "string" ? { poolId: written.pool } : {};
		const [[row], [hostRow]] = await Promise.all([
			driver.query("SELECT data FROM compute_placements WHERE sandbox_id = ?", [placement.sandboxId]),
			driver.query("SELECT data FROM compute_hosts WHERE id = ?", [placement.hostId]),
		]);
		if (row !== undefined && !sameRecord(parse<PlacementRecord>(row), over)) return "taken";
		return admits(hostRow === undefined ? undefined : parse<HostRecord>(hostRow), poolId) ? "vcpus" : undefined;
	};

	return {
		async insertJoinToken(token) {
			await driver.query(
				"INSERT INTO compute_host_join_tokens (hash, id, expires_at, used_at, data) VALUES (?, ?, ?, NULL, ?)",
				[token.hash, token.id, token.expiresAt, JSON.stringify(token)],
			);
		},
		async spendJoinToken(hash, hostId, now) {
			const [row] = await driver.query("SELECT data FROM compute_host_join_tokens WHERE hash = ?", [hash]);
			if (row === undefined) return undefined;
			// A token changes only as it is spent, so who used it goes in with its use.
			const spent: JoinTokenRecord = { ...parse<JoinTokenRecord>(row), usedAt: now, hostId };
			const rows = await driver.query(
				"UPDATE compute_host_join_tokens SET used_at = ?, data = ? WHERE hash = ? AND used_at IS NULL AND expires_at > ? RETURNING id",
				[now, JSON.stringify(spent), hash, now],
			);
			return rows.length > 0 ? spent : undefined;
		},
		async insertHost(host) {
			await driver.query("INSERT INTO compute_hosts (id, credential_hash, joined_at, data) VALUES (?, ?, ?, ?)", [
				host.id,
				host.credentialHash,
				host.joinedAt,
				JSON.stringify(host),
			]);
		},
		async getHost(id) {
			const rows = await driver.query("SELECT data FROM compute_hosts WHERE id = ?", [id]);
			return rows[0] === undefined ? undefined : parse<HostRecord>(rows[0]);
		},
		async hostByCredential(hash) {
			const rows = await driver.query("SELECT data FROM compute_hosts WHERE credential_hash = ?", [hash]);
			return rows[0] === undefined ? undefined : parse<HostRecord>(rows[0]);
		},
		async listHosts() {
			const rows = await driver.query("SELECT data FROM compute_hosts ORDER BY joined_at, id");
			return rows.map((row) => parse<HostRecord>(row));
		},
		async putHost(host) {
			// Revocation sticks: a change that read the host before it was revoked (on any replica) can't write
			// `revoked: false` back. Revoking it reads nothing of the row, so nothing in the row can refuse it.
			const written = await driver.query(
				`INSERT INTO compute_hosts (id, credential_hash, joined_at, data) VALUES (?, ?, ?, ?)
				ON CONFLICT (id) DO UPDATE SET credential_hash = excluded.credential_hash, joined_at = excluded.joined_at,
					data = excluded.data
				WHERE ${host.revoked ? "true" : hostIsnt("compute_hosts", "revoked")}
				RETURNING id`,
				[host.id, host.credentialHash, host.joinedAt, JSON.stringify(host)],
			);
			if (written.length === 0) await this.updateHost(host.id, () => host);
		},
		async updateHost(id, change) {
			// Compare and set on the row's data as read: a write that lost to another reads again and redoes its change.
			return compareAndSet<HostRecord, HostRecord | undefined>(
				{ select: SELECT_HOST, id, missing: undefined, label: `The host ${id}` },
				async (current, read) => {
					const next = change(current);
					if (next === undefined) return undefined;
					const written = current.revoked ? { ...next, revoked: true } : next;
					const won = await driver.query("UPDATE compute_hosts SET data = ? WHERE id = ? AND data = ? RETURNING id", [
						JSON.stringify(written),
						id,
						read,
					]);
					return won.length > 0 ? written : RETRY;
				},
			);
		},
		async putPlacement(placement) {
			await upsert(
				"compute_placements",
				"sandbox_id",
				["sandbox_id", "host_id", "created_at", "data"],
				[placement.sandboxId, placement.hostId, placement.createdAt, JSON.stringify(placement)],
			);
		},
		async insertPlacement(placement) {
			const rows = await driver.query(
				"INSERT INTO compute_placements (sandbox_id, host_id, created_at, data) VALUES (?, ?, ?, ?) ON CONFLICT (sandbox_id) DO NOTHING RETURNING sandbox_id",
				[placement.sandboxId, placement.hostId, placement.createdAt, JSON.stringify(placement)],
			);
			return rows.length > 0;
		},
		async replacePlacement(placement, on) {
			const { first, and } = whileLast(on);
			const rows = await driver.query(
				`${first.sql}UPDATE compute_placements SET data = ?
				WHERE sandbox_id = ? AND host_id = ? AND created_at = ? AND COALESCE(${admission}, '') = ? AND ${fenced} IS NULL${and.sql}
				RETURNING sandbox_id`,
				[
					...first.params,
					JSON.stringify(placement),
					placement.sandboxId,
					placement.hostId,
					placement.createdAt,
					placement.admission ?? "",
					...and.params,
				],
			);
			return rows.length > 0;
		},
		async placeOnTakingHost(placement, poolId, maxVcpus, over) {
			if (maxVcpus !== undefined && placement.tier === "microvm") {
				return placeWithinVcpus(placement, poolId, maxVcpus, over);
			}
			const replaces = overOnly(over);
			// The host's row is read locked on Postgres (`FOR UPDATE`), so a drain writing it waits for this placement, and
			// one already writing it is waited for and read as it then is (draining, and refused): a move's check, made after
			// its drain, sees every placement that got in. SQLite (D1 too) has one writer at a time, so needs no lock.
			const lock = driver.dialect === "postgres" ? " FOR UPDATE" : "";
			// In the pool it was chosen in, where the host's row says one: its own top-level `poolId` (not a label's).
			const field = driver.dialect === "postgres" ? "(data::jsonb ->> 'poolId')" : "json_extract(data, '$.poolId')";
			const pooled = poolId === undefined ? "" : ` AND (${field} IS NULL OR ${field} = ?)`;
			// The host's pool comes back with the placement, from the row as it admitted it: the same statement.
			const rows = await driver.query(
				`WITH taking AS (
					SELECT id, ${field} AS pool FROM compute_hosts
					WHERE id = ? AND ${hostIsnt("compute_hosts", "draining", "revoked")}${pooled}${lock}
				)
				INSERT INTO compute_placements (sandbox_id, host_id, created_at, data)
				SELECT ?, ?, ?, ? FROM taking WHERE true
				${replaces.sql}
				RETURNING sandbox_id, (SELECT pool FROM taking) AS pool`,
				[
					placement.hostId,
					...(poolId === undefined ? [] : [poolId]),
					placement.sandboxId,
					placement.hostId,
					placement.createdAt,
					JSON.stringify(placement),
					...replaces.params,
				],
			);
			const [row] = rows;
			if (row === undefined) {
				const [held] = await driver.query("SELECT data FROM compute_placements WHERE sandbox_id = ?", [
					placement.sandboxId,
				]);
				return held !== undefined && !sameRecord(parse<PlacementRecord>(held), over) ? "taken" : undefined;
			}
			return typeof row.pool === "string" ? { poolId: row.pool } : {};
		},
		async occupying(hostId) {
			// One statement, so one snapshot: a handover between hosts (one write) is seen on one side or the other.
			// Each branch seeks its own index (`compute_placements_host` and the three tiny partial indexes for in-flight
			// upgrades, moves, and pending cleanups), avoiding a full-table scan over `compute_placements`.
			const pg = driver.dialect === "postgres";
			const upgradeTarget = pg ? "(data::jsonb -> 'upgrade' ->> 'target')" : "json_extract(data, '$.upgrade.target')";
			const moveTarget = pg ? "(data::jsonb -> 'move' ->> 'target')" : "json_extract(data, '$.move.target')";
			const cleanupHost = pg ? "(data::jsonb -> 'cleanup' ->> 'hostId')" : "json_extract(data, '$.cleanup.hostId')";
			const rows = await driver.query(
				`SELECT sandbox_id, data FROM compute_placements WHERE host_id = ?
				UNION
				SELECT sandbox_id, data FROM compute_placements WHERE ${upgradeTarget} IS NOT NULL AND ${upgradeTarget} = ?
				UNION
				SELECT sandbox_id, data FROM compute_placements WHERE ${moveTarget} IS NOT NULL AND ${moveTarget} = ?
				UNION
				SELECT sandbox_id, data FROM compute_placements WHERE ${cleanupHost} IS NOT NULL AND ${cleanupHost} = ?`,
				[hostId, hostId, hostId, hostId],
			);
			return rows.map((row) => parse<PlacementRecord>(row)).filter((placement) => occupies(placement, hostId));
		},
		async fencedOn(hostId) {
			const pg = driver.dialect === "postgres";
			const fencedField = pg ? "(data::jsonb -> 'fenced')" : "json_extract(data, '$.fenced')";
			const cleanupHost = pg ? "(data::jsonb -> 'cleanup' ->> 'hostId')" : "json_extract(data, '$.cleanup.hostId')";
			const cleanupFenced = pg
				? "(data::jsonb -> 'cleanup' ->> 'fenced') = 'true'"
				: "json_extract(data, '$.cleanup.fenced') = 1";
			const rows = await driver.query(
				`SELECT sandbox_id, data FROM compute_placements WHERE host_id = ? AND ${fencedField} IS NOT NULL
				UNION
				SELECT sandbox_id, data FROM compute_placements WHERE ${cleanupHost} IS NOT NULL AND ${cleanupHost} = ? AND ${cleanupFenced}`,
				[hostId, hostId],
			);
			return rows
				.map((row) => parse<PlacementRecord>(row))
				.filter(
					(placement) =>
						(placement.hostId === hostId && placement.fenced !== undefined) ||
						(placement.cleanup?.hostId === hostId && placement.cleanup.fenced === true),
				)
				.sort((a, b) => a.createdAt - b.createdAt || a.sandboxId.localeCompare(b.sandboxId));
		},
		async updatePlacement(sandboxId, change, on) {
			const { first, and } = whileLast(on);
			return compareAndSet<PlacementRecord, PlacementRecord | undefined>(
				{ select: SELECT_PLACEMENT, id: sandboxId, missing: undefined, label: `The placement of ${sandboxId}` },
				async (current, read) => {
					const next = change(current);
					if (next === undefined) return undefined;
					if (next === current) return (await isLast(on)) ? current : undefined;
					// Its host and when it was written kept in their columns too (a late copy's fence has its own, `fenceOrphan`).
					const won = await driver.query(
						`${first.sql}UPDATE compute_placements SET host_id = ?, created_at = ?, data = ? WHERE sandbox_id = ? AND data = ?${and.sql} RETURNING sandbox_id`,
						[...first.params, next.hostId, next.createdAt, JSON.stringify(next), sandboxId, read, ...and.params],
					);
					if (won.length > 0) return next;
					return (await isLast(on)) ? RETRY : undefined;
				},
			);
		},
		async updatePlacementUnseen(sandboxId, hostId, seenAt, change) {
			// One statement: the placement's compare and set, and its host's `lastSeenAt` as it is then. On Postgres the host's
			// row is locked whatever it says (`FOR UPDATE`, which waits for a hello writing it and reads it as written), so a
			// hello's write waits for this one, and the fences it reads after see it (`placeOnTakingHost` locks it the same
			// way). SQLite (D1 too) has one writer at a time.
			const postgres = driver.dialect === "postgres";
			const seen = postgres
				? "(host.data::jsonb ->> 'lastSeenAt')::double precision"
				: "json_extract(host.data, '$.lastSeenAt')";
			const since = seenAt === undefined ? `${seen} IS NOT NULL` : `(${seen} IS NULL OR ${seen} <> ?)`;
			return compareAndSet<PlacementRecord, PlacementRecord | "seen" | undefined>(
				{ select: SELECT_PLACEMENT, id: sandboxId, missing: undefined, label: `The placement of ${sandboxId}` },
				async (current, read) => {
					const next = change(current);
					if (next === undefined) return undefined;
					const won = await driver.query(
						`WITH host AS (
							SELECT id, data FROM compute_hosts WHERE id = ?${postgres ? " FOR UPDATE" : ""}
						)
						UPDATE compute_placements SET host_id = ?, data = ?
						WHERE sandbox_id = ? AND data = ? AND NOT EXISTS (SELECT 1 FROM host WHERE ${since})
						RETURNING sandbox_id`,
						[hostId, next.hostId, JSON.stringify(next), sandboxId, read, ...(seenAt === undefined ? [] : [seenAt])],
					);
					if (won.length > 0) return next;
					// Not written: the placement as it is now first. One changed since it was read (another caller's fence, landed
					// before its host was seen) is changed again as it now is, and so answered as fenced, never refused.
					const [now] = await driver.query(SELECT_PLACEMENT, [sandboxId]);
					if (now === undefined || String(now.data) !== read) return RETRY;
					const [hostRow] = await driver.query(SELECT_HOST, [hostId]);
					const host = hostRow === undefined ? undefined : parse<HostRecord>(hostRow);
					if (host !== undefined && host.lastSeenAt !== seenAt) return "seen";
					return RETRY;
				},
			);
		},
		async getPlacement(sandboxId) {
			const rows = await driver.query("SELECT data FROM compute_placements WHERE sandbox_id = ?", [sandboxId]);
			return rows[0] === undefined ? undefined : parse<PlacementRecord>(rows[0]);
		},
		async placementsOn(hostId) {
			const rows = await driver.query(
				"SELECT data FROM compute_placements WHERE host_id = ? ORDER BY created_at, sandbox_id",
				[hostId],
			);
			return rows.map((row) => parse<PlacementRecord>(row));
		},
		async placementsOnHosts(hostIds) {
			const unique = [...new Set(hostIds)];
			if (unique.length === 0) return new Map();
			const all: PlacementRecord[] = [];
			for (let from = 0; from < unique.length; from += SQL_IN_CHUNK) {
				const chunk = unique.slice(from, from + SQL_IN_CHUNK);
				const rows = await driver.query(
					`SELECT data FROM compute_placements WHERE host_id IN (${chunk.map(() => "?").join(", ")}) ORDER BY created_at, sandbox_id`,
					chunk,
				);
				for (const row of rows) all.push(parse<PlacementRecord>(row));
			}
			return byHost(all);
		},
		async placementSummaries(hostIds) {
			const unique = [...new Set(hostIds)];
			if (unique.length === 0) return new Map();
			const pg = driver.dialect === "postgres";
			const tier = pg ? "(data::jsonb ->> 'tier')" : "json_extract(data, '$.tier')";
			const state = pg ? "(data::jsonb ->> 'state')" : "json_extract(data, '$.state')";
			const vcpus = pg ? "(data::jsonb ->> 'vcpus')::integer" : "json_extract(data, '$.vcpus')";
			const owner = pg ? "(data::jsonb ->> 'owner')" : "json_extract(data, '$.owner')";
			// Each branch binds every host ID in the chunk, so halve `SQL_IN_CHUNK` to stay below the 100-parameter cap.
			const step = Math.max(1, Math.floor(SQL_IN_CHUNK / 2));
			const chunks: string[][] = [];
			for (let from = 0; from < unique.length; from += step) chunks.push(unique.slice(from, from + step));
			const batches = await Promise.all(
				chunks.map((chunk) => {
					const placeholders = chunk.map(() => "?").join(", ");
					// Two branches so each seeks its own partial index without touching stopped or paused microVM rows.
					const sql = `SELECT host_id, COALESCE(SUM(${vcpus}), 0) AS booked_vcpus, NULL AS owner
						FROM compute_placements
						WHERE host_id IN (${placeholders}) AND ${tier} = 'microvm' AND ${state} IN (${BOOKING_STATES_SQL})
						GROUP BY host_id
						UNION ALL
						SELECT DISTINCT host_id, 0 AS booked_vcpus, ${owner} AS owner
						FROM compute_placements
						WHERE host_id IN (${placeholders}) AND ${tier} = 'isolate' AND ${owner} IS NOT NULL`;
					return driver.query(sql, [...chunk, ...chunk]);
				}),
			);
			const summaries = new Map<string, { bookedVcpus: number; owners: Set<string> }>();
			for (const rows of batches) {
				for (const row of rows) {
					const hostId = String(row.host_id);
					let entry = summaries.get(hostId);
					if (entry === undefined) {
						entry = { bookedVcpus: 0, owners: new Set() };
						summaries.set(hostId, entry);
					}
					entry.bookedVcpus += Number(row.booked_vcpus ?? 0);
					if (typeof row.owner === "string") entry.owners.add(row.owner);
				}
			}
			return summaries;
		},
		async removePlacement(sandboxId) {
			await driver.query("DELETE FROM compute_placements WHERE sandbox_id = ?", [sandboxId]);
		},
		async removePlacementIf(sandboxId, should, on) {
			const { first, and } = whileLast(on);
			return compareAndSet<PlacementRecord, boolean>(
				{ select: SELECT_PLACEMENT, id: sandboxId, missing: false, label: `The placement of ${sandboxId}` },
				async (current, read) => {
					if (!should(current)) return false;
					const won = await driver.query(
						`${first.sql}DELETE FROM compute_placements WHERE sandbox_id = ? AND data = ?${and.sql} RETURNING sandbox_id`,
						[...first.params, sandboxId, read, ...and.params],
					);
					if (won.length > 0) return true;
					return (await isLast(on)) ? RETRY : false;
				},
			);
		},
	};
}
