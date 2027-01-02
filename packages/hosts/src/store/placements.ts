/** Which host each sandbox is on, in memory here and in SQL in `placements-sql.ts`. */
import type { SandboxTier } from "../protocol.ts";
import { admits, type HostRecord, type SaidOn } from "./hosts.ts";
import { copy } from "./memory.ts";

/** The states in which a microVM takes up its vCPUs on its host. A stopped or paused one doesn't. */
export const BOOKING_STATES: readonly string[] = ["starting", "running", "stopping"];

/**
 * The vCPUs that the live microVMs among `placements` book on `hostId`. `except` is the ID of a sandbox to leave out:
 * one being placed again under its own ID must not be counted twice.
 */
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
 * Which host a sandbox is on. That is always one host, as its disk and memory are there. A move to another host, or an
 * upgrade on one, is kept here while it is under way (`move`, `upgrade`). One write then makes the placement the other
 * host's, and what is left on the first host is still to be deleted (`cleanup`).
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
	 * The create attempt the placement was made for (`CreateSandboxInput.attempt`), which is the one its host's reports
	 * are about. A create that is being settled goes by a placement only where the attempt is its own, as an earlier
	 * attempt's says nothing of it. Absent means the first attempt, as on a fork by a gateway from before forks said
	 * theirs.
	 */
	readonly attempt?: number;
	/**
	 * The ID of the template snapshot (`tsn_…`) sent to the host on this create attempt (`HostTemplateBoot.snapshot`).
	 * A create whose answer was lost, to a disconnect or a gateway's restart, is settled later, and this still says
	 * which snapshot was restored.
	 */
	readonly templateSnapshotId?: string;
	/** The base image that `templateSnapshotId` was made from, kept for the same reason. */
	readonly templateImage?: string;
	/**
	 * Set where this create attempt had a template snapshot, but its host was chosen to boot the template fresh instead
	 * (`bootsFreshInstead`). Without it, a create whose answer was lost would be settled as restored from that
	 * snapshot.
	 */
	readonly templateBootedFresh?: true;
	/**
	 * An isolate's upgrade to a microVM, while it is under way. It is written before anything is sent, so that an
	 * upgrade whose answer is lost, or whose gateway goes, is settled by what this says and never guessed at.
	 *
	 * `target` is the host the microVM is on, or may be, and `size` the microVM's size. `phase` is `host` where the
	 * isolate's own host does the upgrade, and `copy` where Kantel copies the files to another host.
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
		 * The copy's own name to its target, which becomes the placement's `admission`. A delete there names it, and so
		 * never deletes another upgrade's copy. Absent where the isolate's own host does the upgrade, and on one begun
		 * by a gateway from before copies had names.
		 */
		readonly admission?: string;
		/**
		 * Who is rolling the upgrade back: `by` is that one rollback's own token, and the claim lasts until `until`.
		 * Only the gateway that holds it may send the calls that undo the upgrade, so that two never do so at once.
		 * After `until` that gateway is taken to be gone, and another may claim the rollback.
		 */
		readonly settling?: { readonly by: string; readonly until: number };
		/**
		 * Set once a rollback has begun. From then on the microVM is never made the sandbox, as a call to delete it may
		 * have reached its host already. Only a rollback that finishes clears this, along with the upgrade.
		 */
		readonly rollingBack?: true;
	};
	/**
	 * The operation IDs of the last upgrades that were settled as never having happened, newest last
	 * (`UPGRADES_OVER_KEPT` at most). None of these may begin any more. The compute plane has its isolate back by then,
	 * and a gateway that was slow to begin one would otherwise upgrade it all the same.
	 */
	readonly upgradesOver?: readonly string[];
	/**
	 * A microVM's move to another host, while it is under way (docs/design/disk-store.md, "Moving a sandbox to another
	 * host"). It is written before anything is sent, so that a move whose gateway goes can be settled by what this
	 * says. `operationId` is also the version its source exports (`sandbox.export`). `target` is the host the sandbox
	 * is copied to, or may be, and `size` its size there.
	 *
	 * `phase` is how far the move has got. In `copy`, the files are exported and fetched. A running sandbox is then
	 * stopped (`stop`), and its files copied again over the first copy (`final-copy`). In `start`, the sandbox is
	 * started on the target.
	 *
	 * `mapDigest` is the digest of the export's map, once the source has made it, and the target's `disk.locate` is
	 * answered from it. A running sandbox's move (`live`) makes its first export while the sandbox runs, as the version
	 * `moveLiveVersion` names, and `liveDigest` is that one's map digest.
	 *
	 * A move that fails before the placement switches is rolled back: the target's copies are cancelled, the source's
	 * exports are deleted, and the sandbox stays where it was. Where the move had stopped the sandbox, the compute
	 * plane starts it again.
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
		 * Set where the sandbox's memory moves too, which needs hosts with `HOST_FEATURES.sandboxMoveMemory` and
		 * matching fingerprints. A running sandbox is then stopped with its memory kept, and its export makes the same
		 * version of the memory's own object (`sandbox-memory`), whose map digest is `memoryDigest`.
		 */
		readonly memory?: true;
		readonly memoryDigest?: string;
		/** Who is rolling the move back, and until when, as an upgrade's `settling`. */
		readonly settling?: { readonly by: string; readonly until: number };
		/**
		 * Set once a rollback has begun. From then on the move never switches the placement, whatever becomes of that
		 * rollback's claim, as a call that undoes the copy may have reached a host already. Only a rollback that
		 * finishes clears this, along with the move.
		 */
		readonly rollingBack?: true;
	};
	/**
	 * The last move that switched the sandbox to this host: its operation ID, and the host the sandbox came from. It is
	 * kept until another move switches the sandbox. Without it, a move whose gateway went just after the switch would
	 * be taken for one that was rolled back, when it is done.
	 */
	readonly moved?: { readonly operationId: string; readonly from: string };
	/**
	 * A copy of the sandbox that is still to be deleted on another host (`hostId`), once that host can be reached. It
	 * is what an upgrade left there, an isolate, or what a move left there, a microVM (`tier` is `microvm`).
	 *
	 * With `fenced`, it is the copy on a lost host, of a sandbox that has since been made again on another host
	 * (`CreateSandboxInput.replacesLost`). It is deleted as any fenced copy is: when its host connects again, and
	 * before that host is used (`onFence`).
	 */
	readonly cleanup?: {
		readonly hostId: string;
		readonly operationId: string;
		readonly tier?: SandboxTier;
		readonly fenced?: true;
		/**
		 * With `fenced`, the copy's name to that host (its `admission`), so that the delete never takes a sandbox made
		 * there since.
		 */
		readonly admission?: string;
	};
	/**
	 * When the sandbox was fenced, its host being counted as lost with the sandbox on it
	 * (`HostsService.sandboxes.fence`). Its state is `lost` from then on, and nothing the host reports changes that.
	 * When the host connects again it has to delete the sandbox before it is used (`onFence`), and then the placement
	 * goes. Absent where there is no fence.
	 */
	readonly fenced?: number;
	/**
	 * Set on a copy that no sandbox needs, and that is fenced only to have its host delete it. Either its host made it
	 * after the sandbox's placement had gone (a create's or fork's late answer, `fenceOrphan`), or the attempt that
	 * made it was given up on (`LeftCopies.letGo`). No sandbox was lost with it, so the compute plane is never told of
	 * a loss (`ComputeHooks.sandboxLost`), and its loss passes never see it. It names no attempt, and nothing is placed
	 * over it.
	 */
	readonly orphan?: true;
	/**
	 * The sandbox's name to its host. The create or fork that makes the sandbox carries the name, and the host keeps
	 * it. A delete names it too (`HostMethods.delete`), and so removes only what this placement's attempt made, never a
	 * sandbox made since under the same ID.
	 */
	readonly admission?: string;
	/**
	 * Set on an `orphan` whose host has something under the sandbox's ID that this placement didn't make. Whose it is
	 * isn't known yet, and a delete by this placement's own name wouldn't remove it. So the fence first asks the host,
	 * and records the name it answers (`admission`), before it has the copy deleted.
	 */
	readonly unidentified?: true;
	/**
	 * Which run is deleting a fenced copy on its host (`LeftCopies.runFences`): `by` is the run's own token, and by
	 * `until` it is over, whatever became of its gateway. Only one run is at the host at a time, and nothing is placed
	 * over the copy meanwhile. A host from before `admission` deletes by the sandbox's ID alone, so a late delete would
	 * take a sandbox made there since.
	 */
	readonly deleter?: { readonly by: string; readonly until: number };
	/**
	 * When the host had the sandbox again after saying it hadn't (`lost`), for as long as the compute plane is still to
	 * be told. It is written together with the state that says so, and removed once the compute plane has been told of
	 * that very return. So the compute plane is told even if the gateway goes in between.
	 */
	readonly returned?: number;
}

/**
 * What placement needs to know of the sandboxes on a host: the vCPUs its live microVMs book, and who owns its isolates.
 */
export interface HostPlacementSummary {
	readonly bookedVcpus: number;
	readonly owners: ReadonlySet<string>;
}

/** Sandboxes' placements. */
export interface PlacementsStore {
	/** Writes a placement over whatever its sandbox has. */
	putPlacement(placement: PlacementRecord): Promise<void>;
	/** Writes a placement only where its sandbox has none, which the write itself checks. Answers whether it did. */
	insertPlacement(placement: PlacementRecord): Promise<boolean>;
	/**
	 * Writes a placement only over an earlier record of the same one, which the write itself checks: on the same host,
	 * made at the same `createdAt`, under the same `admission`, and not fenced. `on` is as in `updatePlacement`.
	 * With `from`, only while its state is one of those. Answers whether it did.
	 */
	replacePlacement(placement: PlacementRecord, on?: SaidOn, from?: readonly string[]): Promise<boolean>;
	/**
	 * Writes a new sandbox's placement only while its host admits it (`admits`, which says what `poolId` does). The
	 * host is checked in the same write, so a create that read its host before a drain is refused here. A host that was
	 * drained and found empty, and so moved to another pool, never takes a sandbox after that.
	 *
	 * With `maxVcpus`, its pool's cap (`Placement.maxVcpus`), a microVM is placed only while the vCPUs that the host's
	 * live microVMs book (`bookedOn`) and its own come to that at most, or while the host has none booked. That is
	 * checked in the same write too, or two creates at once could both take the last of it.
	 *
	 * `over` is the placement its caller read and may replace, exactly as it was read. Any other placement there is
	 * left alone, so a create that was overtaken never writes over what a later one placed.
	 *
	 * Answers the host's pool as the host admitted the sandbox, absent where it has none yet. Where nothing was
	 * written, it answers `taken` for another placement there, `vcpus` for the cap, and undefined for a host that
	 * doesn't admit it.
	 */
	placeOnTakingHost(
		placement: PlacementRecord,
		poolId?: string,
		maxVcpus?: number,
		over?: PlacementRecord,
	): Promise<{ readonly poolId?: string } | "vcpus" | "taken" | undefined>;
	/**
	 * Every placement that has something on `hostId`: those of its own sandboxes, except the lost ones, and those on
	 * other hosts with an upgrade's microVM, a move's copy or a copy still to be deleted (`cleanup`) there. It is all
	 * one read. A sandbox's handover between hosts is one write, so the read sees it on one side or the other, and
	 * never misses it.
	 */
	occupying(hostId: string): Promise<PlacementRecord[]>;
	/**
	 * Every placement with a fenced copy on `hostId` still to be deleted, in one read: those on that host with `fenced`
	 * set, and those elsewhere whose `cleanup` is fenced and names that host.
	 */
	fencedOn(hostId: string): Promise<PlacementRecord[]>;
	/**
	 * Changes a placement as it is now, in the way `updateHost` changes a host. `change` is given the stored record and
	 * answers the next one, or undefined to leave it, and is run again on the newer record where another write lands
	 * first. A host's reports go through here, so that one read before an upgrade's handover never writes back the
	 * placement it read.
	 *
	 * With `on`, the change is made only while that is still the last connection of its host (`SaidOn`). Resolves to
	 * what was written, or undefined where nothing was. A `change` that answers the very record it was given writes
	 * nothing, and that record is resolved, as long as `on` holds.
	 */
	updatePlacement(
		sandboxId: string,
		change: (placement: PlacementRecord) => PlacementRecord | undefined,
		on?: SaidOn,
	): Promise<PlacementRecord | undefined>;
	/**
	 * Changes a placement as `updatePlacement` does, but only while the record of `hostId` still says that the host was
	 * last seen at `seenAt` (undefined: never). It is for a lost host's fence (`HostsService.sandboxes.fence`), which
	 * must never land once the host has connected again. A hello moves `lastSeenAt` before the host is used, and the
	 * host's record is checked in the same write as the placement. A host with no record never connects again, so it
	 * doesn't stop the change.
	 *
	 * Resolves to what was written, or to `seen`, with nothing written, where the host was seen since `seenAt`.
	 * Resolves to undefined where `change` leaves the placement, whatever its host did since, so that a placement
	 * fenced already can be answered as fenced.
	 */
	updatePlacementUnseen(
		sandboxId: string,
		hostId: string,
		seenAt: number | undefined,
		change: (placement: PlacementRecord) => PlacementRecord | undefined,
	): Promise<PlacementRecord | "seen" | undefined>;
	getPlacement(sandboxId: string): Promise<PlacementRecord | undefined>;
	/** The placements on `hostId`, oldest first. */
	placementsOn(hostId: string): Promise<PlacementRecord[]>;
	/** The placements on each of `hostIds`, oldest first. A host with none is absent. */
	placementsOnHosts(hostIds: readonly string[]): Promise<Map<string, PlacementRecord[]>>;
	/** A summary of the placements on each of `hostIds`. A host with nothing to sum up is absent. */
	placementSummaries(hostIds: readonly string[]): Promise<Map<string, HostPlacementSummary>>;
	removePlacement(sandboxId: string): Promise<void>;
	/**
	 * Removes a placement only where `should` says so of it as it is now, and only while `on` holds, as in
	 * `updatePlacement`. Answers whether it did.
	 */
	removePlacementIf(sandboxId: string, should: (placement: PlacementRecord) => boolean, on?: SaidOn): Promise<boolean>;
}

/**
 * Whether a placement is only what is left of a deleted sandbox: the sandbox is gone, but a copy that an upgrade or a
 * move left on another host is still to be deleted. The placement is then on that host itself, the one its `cleanup`
 * names.
 */
export function isLeftover(placement: PlacementRecord): boolean {
	return placement.cleanup !== undefined && placement.cleanup.hostId === placement.hostId;
}

/**
 * Whether a placement has something on `hostId`. Either its sandbox is there and isn't lost, or the sandbox is
 * elsewhere, with its upgrade's microVM, its move's copy or a copy still to be deleted there.
 */
export function occupies(placement: PlacementRecord, hostId: string): boolean {
	if (placement.hostId === hostId) return placement.state !== "lost";
	return (
		placement.upgrade?.target === hostId || placement.move?.target === hostId || placement.cleanup?.hostId === hostId
	);
}

/** Whether two placements are the same as they are kept, which is as `JSON.stringify` writes them. */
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
		async replacePlacement(placement, on, from) {
			const current = placements.get(placement.sandboxId);
			if (current?.hostId !== placement.hostId || current.createdAt !== placement.createdAt) return false;
			if (current.admission !== placement.admission || current.fenced !== undefined || !isLast(on)) return false;
			if (from !== undefined && !from.includes(current.state)) return false;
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
			// Nothing is awaited between the read and the write, so no other write lands between them.
			const current = placements.get(sandboxId);
			if (current === undefined) return undefined;
			const next = change(copy(current));
			if (next === undefined || !isLast(on)) return undefined;
			placements.set(sandboxId, copy(next));
			return copy(next);
		},
		async updatePlacementUnseen(sandboxId, hostId, seenAt, change) {
			// Nothing is awaited between the read, the check of the host and the write, so no other write lands between
			// them.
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
