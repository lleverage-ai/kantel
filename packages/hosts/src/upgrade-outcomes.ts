/**
 * Where an upgrade's microVM is made, what its isolate's placement becomes at each of its steps, and what one that
 * failed leaves, from what is known of it. Nothing here reads, writes or asks a host: the rules are in one place for
 * `upgrades.ts` to carry out, and for `test/upgrade-outcomes.test.ts` to go through one by one.
 */
import { upgradeOutcomeUnknown } from "@kantel/compute";
import { isKantelError, KantelError, placementError } from "@kantel/contracts";
import { samePlacement } from "./placement-records.ts";
import { HOST_FEATURES, type HostSize } from "./protocol.ts";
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
	// Its own host was the first tried, where it makes one from its isolates: why that couldn't is said with the others'.
	const own = candidates.filter(({ host }) => host.id === sourceHostId && has(host, HOST_FEATURES.isolateUpgrade));
	if (snapshot === undefined && own.length > 0) {
		const all = place(request, [...own, ...able]);
		throw isRefusal(all)
			? placementError("exhausted", all.code, all.reason)
			: placementError(
					"exhausted",
					"insufficient_capacity",
					"The isolate's host has no room for the microVM after all, and no other host can take it",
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
 * Whether a placement is the microVM an upgrade made on `targetId`, by the name it was made with (`admission`): its
 * handover landed, whatever became of the write's answer. Another upgrade's there isn't.
 */
export const handedOver = (
	read: PlacementRecord | undefined,
	targetId: string,
	admission: string | undefined,
): read is PlacementRecord => read?.tier === "microvm" && read.hostId === targetId && read.admission === admission;

/** An upgrade as its placement keeps it (`PlacementRecord.upgrade`). */
export type Intent = NonNullable<PlacementRecord["upgrade"]>;

/**
 * The name an upgrade's microVM has to its host: a copy's own, or its isolate's (which its own host makes it of, or a
 * gateway from before copies had theirs did). A delete of what an earlier attempt made leaves it either way.
 */
export const nameOf = (intent: Intent, source: PlacementRecord): string | undefined =>
	intent.admission ?? source.admission;

/** `admission` as a call or a placement has it. */
export const named = (admission: string | undefined) => (admission === undefined ? {} : { admission });

/** Whether a placement is still the isolate upgrade `operationId` is under way on. */
export const upgradingBy = (
	placement: PlacementRecord | undefined,
	operationId: string,
): placement is PlacementRecord => placement?.tier === "isolate" && placement.upgrade?.operationId === operationId;

/** Refuses what is to be sent for upgrade `operationId` once it isn't under way, or a rollback of it has begun. */
export function requireUpgrading(latest: PlacementRecord | undefined, operationId: string): void {
	const upgrade = upgradingBy(latest, operationId) ? latest.upgrade : undefined;
	if (upgrade !== undefined && upgrade.rollingBack !== true && upgrade.settling === undefined) return;
	throw new KantelError("conflict", "The upgrade was undone meanwhile");
}

/**
 * How many upgrades that didn't happen a placement remembers (`upgradesOver`): far more than can fail while the gateway
 * of an earlier one is still to begin it, and few enough that a sandbox whose upgrades keep failing stays small.
 */
const UPGRADES_OVER_KEPT = 16;
/** A placement on which upgrade `operationId` never begins from now on. */
const withOver = (placement: PlacementRecord, operationId: string): PlacementRecord => {
	const others = (placement.upgradesOver ?? []).filter((each) => each !== operationId);
	return { ...placement, upgradesOver: [...others, operationId].slice(-UPGRADES_OVER_KEPT) };
};

/**
 * `latest` with upgrade `begun` kept on it, before anything of it is sent. Only on the isolate it was read as, on
 * `sourceHostId`, with no other upgrade on it: never over a newer placement, never on one a lost host's fence holds
 * (`sandboxes.fence`), whose loss the upgrade would otherwise hold up, and never once it has been settled. One sent
 * again goes on with what it kept, which its microVM may have been made by.
 */
export function intending(
	latest: PlacementRecord,
	sourceHostId: string,
	begun: Intent,
	now: number,
): PlacementRecord | undefined {
	const { operationId, target, phase, size } = begun;
	if (latest.tier !== "isolate" || latest.hostId !== sourceHostId) return undefined;
	if (latest.fenced !== undefined || latest.upgradesOver?.includes(operationId) === true) return undefined;
	const kept = latest.upgrade;
	const same = kept?.operationId === operationId && kept.target === target && kept.phase === phase;
	if (kept !== undefined && (!same || kept.rollingBack === true || kept.settling !== undefined)) return undefined;
	return { ...latest, upgrade: kept === undefined ? begun : { ...kept, size }, updatedAt: now };
}

/** A microVM's placement as an upgrade makes it: its isolate's, on `hostId` at `size`. */
const microvmOn = (
	hostId: string,
	size: HostSize,
	source: PlacementRecord,
	owner: string | undefined,
	admission: string | undefined,
	now: number,
): PlacementRecord => ({
	sandboxId: source.sandboxId,
	hostId,
	tier: "microvm",
	size: size.name,
	...(owner === undefined ? (source.owner === undefined ? {} : { owner: source.owner }) : { owner }),
	vcpus: size.vcpus,
	memoryMiB: size.memoryMiB,
	diskGiB: size.diskGiB,
	state: "starting",
	createdAt: source.createdAt,
	updatedAt: now,
	// The same attempt's sandbox, by the name its host knows it by.
	...(source.attempt === undefined ? {} : { attempt: source.attempt }),
	...named(admission),
});

/** `latest` as the microVM its own host, `hostId`, made of it by upgrade `operationId`: only over that upgrade. */
export const madeOnHost = (
	latest: PlacementRecord,
	operationId: string,
	hostId: string,
	size: HostSize,
	now: number,
): PlacementRecord | undefined =>
	upgradingBy(latest, operationId) && latest.hostId === hostId && latest.upgrade?.target === hostId
		? microvmOn(hostId, size, latest, latest.owner, latest.admission, now)
		: undefined;

/**
 * `latest` as the microVM copy `intent` made on its target, owing the isolate's host (`source`, as the upgrade read it)
 * the isolate's removal: only over that copy's own intent, no rollback of it begun.
 */
export function takingOver(
	latest: PlacementRecord,
	source: PlacementRecord,
	intent: Intent,
	size: HostSize,
	owner: string | undefined,
	now: number,
): PlacementRecord | undefined {
	const { operationId, target } = intent;
	if (!upgradingBy(latest, operationId) || !samePlacement(latest, source)) return undefined;
	const { upgrade } = latest;
	if (upgrade?.target !== target || upgrade.admission !== intent.admission) return undefined;
	if (upgrade.rollingBack === true || upgrade.settling !== undefined) return undefined;
	return {
		...microvmOn(target, size, latest, owner, nameOf(intent, source), now),
		cleanup: { hostId: source.hostId, operationId },
	};
}

/**
 * `latest` with upgrade `operationId` off it (one `settling` by `token`, where given): it never begins again, unless it
 * `goesOn` to another host.
 */
export function cleared(
	latest: PlacementRecord,
	operationId: string,
	{ token, goesOn = false }: { readonly token?: string | undefined; readonly goesOn?: boolean | undefined },
	now: number,
): PlacementRecord | undefined {
	if (!upgradingBy(latest, operationId)) return undefined;
	if (token !== undefined && latest.upgrade?.settling?.by !== token) return undefined;
	const { upgrade: _done, ...placed } = latest;
	return { ...(goesOn ? placed : withOver(placed, operationId)), updatedAt: now };
}

/** `latest` with upgrade `operationId`, which isn't on it, never to begin on it either: only while it is an isolate. */
export const neverBegins = (latest: PlacementRecord, operationId: string): PlacementRecord | undefined =>
	latest.tier === "isolate" && latest.upgrade?.operationId !== operationId ? withOver(latest, operationId) : undefined;

/**
 * `latest` with the rollback of upgrade `operationId` claimed by `token` for `leaseMs`, and said for good to have begun:
 * not while another's claim on it lasts.
 */
export function claimedBy(
	latest: PlacementRecord,
	operationId: string,
	token: string,
	now: number,
	leaseMs: number,
): PlacementRecord | undefined {
	if (!upgradingBy(latest, operationId) || latest.upgrade === undefined) return undefined;
	const held = latest.upgrade.settling;
	if (held !== undefined && held.until > now) return undefined;
	return {
		...latest,
		upgrade: { ...latest.upgrade, settling: { by: token, until: now + leaseMs }, rollingBack: true },
	};
}

/** `latest` with `token`'s claim on upgrade `operationId`'s rollback let go: the rollback stays begun. */
export function letGoBy(latest: PlacementRecord, operationId: string, token: string): PlacementRecord | undefined {
	if (!upgradingBy(latest, operationId) || latest.upgrade?.settling?.by !== token) return undefined;
	const { settling: _gone, ...upgrade } = latest.upgrade;
	return { ...latest, upgrade };
}
