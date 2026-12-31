/**
 * Where an upgrade's microVM is made, and what one that failed leaves, from what is known of it. Nothing here reads,
 * writes or asks a host: the rules are in one place for `upgrades.ts` to carry out, and for
 * `test/upgrade-outcomes.test.ts` to go through one by one.
 */
import { upgradeOutcomeUnknown } from "@kantel/compute";
import { isKantelError, type KantelError, placementError } from "@kantel/contracts";
import { HOST_FEATURES } from "./protocol.ts";
import { type Candidate, isRefusal, type Placement, type PlacementRequest, place } from "./scheduler.ts";
import type { HostRecord, PlacementRecord } from "./store.ts";

/** Where the snapshot a microVM is made from is: on its isolate's own host (`here`), on another, or there is none. */
export type SnapshotAt = "here" | "elsewhere" | undefined;

const has = (host: HostRecord | undefined, feature: string): boolean =>
	host?.facts?.features?.includes(feature) === true;

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The isolate's own host, of those that may take the microVM, where it makes one from its isolates: the files go from
 * its blob store into the microVM there, never through Kantel. From a snapshot there, no other host can make it, so
 * one from before it takes a snapshot in an upgrade is refused.
 */
export function ownHost(
	hosts: readonly HostRecord[],
	sourceHostId: string,
	snapshot: SnapshotAt,
): HostRecord | undefined {
	const own = hosts.find((host) => host.id === sourceHostId && has(host, HOST_FEATURES.isolateUpgrade));
	if (snapshot === "here" && !has(own, HOST_FEATURES.isolateUpgradeFrom)) {
		throw placementError(
			"not_supported",
			"host_unavailable",
			"The isolate's host, where the snapshot is, can't make a microVM from a snapshot in an upgrade; upgrade its kantel-host",
		);
	}
	return own;
}

/**
 * Whether another host may make the microVM its isolate's own refused to: one with no room there after all, as when it
 * had none to begin with. Any other failure stands, as does any from a snapshot only that host holds.
 */
export const mayMoveInstead = (refusal: unknown, snapshot: SnapshotAt): refusal is KantelError =>
	snapshot !== "here" && isKantelError(refusal) && (refusal.code === "exhausted" || refusal.code === "not_supported");

/** The host the isolate's files are to move to, of those that may take the microVM. Refused where none can. */
export function moveTarget(
	request: PlacementRequest,
	candidates: readonly Candidate[],
	sourceHostId: string,
	snapshot: SnapshotAt,
): Placement {
	const others = candidates.filter(({ host }) => host.id !== sourceHostId && has(host, HOST_FEATURES.filesExtract));
	// From a snapshot, only a host that asks the snapshot's guest agent what it can do before the files go in
	// (`guestFeatures`): one from before it would ignore that and `realTarget` both.
	const able = snapshot === undefined ? others : others.filter(({ host }) => has(host, HOST_FEATURES.guestFeatures));
	const chosen = place(request, able);
	if (!isRefusal(chosen)) return chosen;
	if (able.length < others.length && !isRefusal(place(request, others))) {
		throw placementError(
			"not_supported",
			"host_unavailable",
			"The snapshot's host can't check its guest agent before an upgrade's files go in; upgrade its kantel-host",
		);
	}
	if (snapshot === "here") {
		throw placementError(
			"exhausted",
			"host_unavailable",
			"The isolate's host, where the snapshot is, has no room for the microVM",
		);
	}
	// From a snapshot it goes only on the snapshot's host, as a create from it does: that host not being up is why.
	throw placementError(
		"exhausted",
		snapshot !== undefined && chosen.code === "no_host" ? "host_unavailable" : chosen.code,
		able.length === 0 && snapshot === undefined
			? "No host can make a microVM from this isolate: its own host doesn't run microVMs, and no other that may take it does"
			: chosen.reason,
	);
}

/** What became of a rollback (`rollBackCopy`). */
export type RolledBack = "done" | "unreachable" | "busy" | "superseded";

/**
 * What an upgrade that failed with `error` is refused with, once its rollback came to `rolled`. Anything short of done
 * leaves its outcome unknown, for its settling to finish: never a failure, which compute would take as the isolate put
 * back.
 */
export function failedCopy(error: unknown, rolled: RolledBack): unknown {
	if (rolled === "done") return error;
	return upgradeOutcomeUnknown(
		rolled === "unreachable"
			? `The upgrade failed (${messageOf(error)}) and couldn't be rolled back yet: a host didn't answer`
			: `The upgrade failed (${messageOf(error)}), and another gateway is settling it`,
	);
}

/**
 * What the write that makes the sandbox its microVM on `targetId` came to, where it failed, by the placement as `read`
 * back (undefined: it couldn't be). It may have landed all the same, and only an upgrade whose write never did is
 * rolled back: the isolate may be gone otherwise.
 */
export function failedHandover(
	read: PlacementRecord | undefined,
	targetId: string,
	operationId: string,
): "landed" | "never landed" | "unknown" {
	if (read?.tier === "microvm" && read.hostId === targetId) return "landed";
	return read?.tier === "isolate" && read.upgrade?.operationId === operationId ? "never landed" : "unknown";
}
