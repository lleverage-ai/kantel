/** Which host each sandbox is on, in memory here and in SQL in `placements-sql.ts`. */
import type { SandboxTier } from "../protocol.ts";
import { admits, type HostRecord, type SaidOn } from "./hosts.ts";
import { copy } from "./memory.ts";

/** States in which a placement's microVM books its host's CPUs. */
export const BOOKING_STATES: readonly string[] = ["starting", "running", "stopping"];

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

/** Sandboxes' placements. */
export interface PlacementsStore {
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
export function occupies(placement: PlacementRecord, hostId: string): boolean {
	if (placement.hostId === hostId) return placement.state !== "lost";
	return (
		placement.upgrade?.target === hostId || placement.move?.target === hostId || placement.cleanup?.hostId === hostId
	);
}

/** Whether a placement is as `other` was read, as it is kept (`JSON.stringify`). */
export function sameRecord(placement: PlacementRecord, other: PlacementRecord | undefined): boolean {
	return other !== undefined && JSON.stringify(placement) === JSON.stringify(other);
}

/** Placements grouped by their host, in the order given. */
export function byHost(placements: readonly PlacementRecord[]): Map<string, PlacementRecord[]> {
	const grouped = new Map<string, PlacementRecord[]>();
	for (const placement of placements) {
		const list = grouped.get(placement.hostId);
		if (list === undefined) grouped.set(placement.hostId, [placement]);
		else list.push(placement);
	}
	return grouped;
}

/** `PlacementsStore` in memory, over the `hosts` that `memoryHosts` writes. */
export function memoryPlacements(hosts: ReadonlyMap<string, HostRecord>): PlacementsStore {
	const placements = new Map<string, PlacementRecord>();
	const isLast = (on: SaidOn | undefined) =>
		on === undefined || (hosts.has(on.hostId) && hosts.get(on.hostId)?.connection === on.connection);
	return {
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
