/**
 * What becomes of the catalogue's record of a host's copies, from what the host's report says of them, kind by kind.
 * Nothing here reads or writes: the rules are in one place for `disk-holdings.ts` to carry out, and for
 * `test/holdings-outcomes.test.ts` to go through one by one.
 */

import type { StoredDiskHolder, StoredHost } from "../store.ts";
import {
	MAP_DIGEST,
	ROOTFS_KEY,
	ROOTFS_VERSION,
	SNAPSHOT_ID,
	snapshotVersion,
	TEMPLATE_SNAPSHOT_ID,
	TEMPLATE_VERSION,
	versionKey,
} from "./disk-objects.ts";
import type { ObjectHoldingsReport, StickyHoldingsReport } from "./holdings-report.ts";

/**
 * How long a saved snapshot a host reports holding, and saved itself, may have no record in the catalogue before it is
 * deleted from the host: a save's record has its ref once the host answers, and a save or keep is given 30 minutes
 * (`DISK_COPY_TIMEOUT_MS`), so 2 hours spares any under way. A copy fetched from a peer has no such wait.
 */
export const SNAPSHOT_ORPHAN_GRACE_MS = 2 * 60 * 60_000;

/** How long after a host was last told to delete a copy its reports have it told again. */
export const COPY_DELETE_AGAIN_MS = 5 * 60_000;

/** A version of an object a host reports holding: all a sticky disk's says, as its version's record has its digest. */
export type ReportedCopy = Pick<StoredDiskHolder, "objectId" | "version">;

/** One of another kind, which says its digest, its pool and what it was made on. */
export type ReportedObject = ReportedCopy & ObjectHoldingsReport[number]["versions"][number];

/** The sticky disk versions a report says its host holds, each once, by `versionKey`. */
export function stickyCopies(report: StickyHoldingsReport): Map<string, ReportedCopy> {
	const copies = new Map<string, ReportedCopy>();
	for (const { diskId, versions } of report) {
		for (const { version } of versions) copies.set(versionKey(diskId, version), { objectId: diskId, version });
	}
	return copies;
}

/** The IDs and versions of each kind that has a shape to its own. */
const SHAPED = {
	rootfs: (objectId: string, version: string) => ROOTFS_KEY.test(objectId) && version === ROOTFS_VERSION,
	template: (objectId: string, version: string) => TEMPLATE_SNAPSHOT_ID.test(objectId) && version === TEMPLATE_VERSION,
	snapshot: (objectId: string, version: string) => SNAPSHOT_ID.test(objectId) && snapshotVersion(version),
};

/**
 * The copies of another kind a report says its host holds, each once (the last it says of it), by `versionKey`: only
 * what is shaped as its kind, with a map digest. Anything else isn't held.
 */
export function objectCopies(kind: keyof typeof SHAPED, report: ObjectHoldingsReport): Map<string, ReportedObject> {
	const copies = new Map<string, ReportedObject>();
	for (const { objectId, versions } of report) {
		for (const held of versions) {
			if (!SHAPED[kind](objectId, held.version) || !MAP_DIGEST.test(held.mapDigest)) continue;
			copies.set(versionKey(objectId, held.version), { ...held, objectId });
		}
	}
	return copies;
}

/** What becomes of a copy a host reports holding. Nothing said: its holder, or its having none, is left as it is. */
export interface CopyOutcome {
	/** What its holder is recorded as from now, in place of any it has. */
	readonly record?: Pick<StoredDiskHolder, "state" | "mapDigest" | "poolId" | "cpu" | "runtime" | "ref">;
	/** The host is told to delete it. */
	readonly deleted?: true;
	/** The ref of the saved snapshot whose disk the host holds now and didn't. */
	readonly nowHeld?: string;
	/** The host's next report is looked at even if it says the same: the catalogue may change before the host does. */
	readonly unsettled?: true;
}

/** An outcome, or where it depends on the catalogue's record of the copy, what it is once that is read. */
export type OutcomeOnceRead<Read> = CopyOutcome | ((read: Read) => CopyOutcome);

const LEFT: CopyOutcome = {};

type Holder = StoredDiskHolder | undefined;
type Host = Pick<StoredHost, "state" | "accountId" | "poolId" | "poolSince"> | undefined;
type OfAccount = { readonly accountId: string };

/** Whether a host may hold an account's data: a shared host any account's, an account's own host only its own. */
export const mayHold = (host: Host, accountId: string): boolean =>
	host !== undefined && host.state !== "revoked" && (host.accountId === undefined || host.accountId === accountId);

/**
 * A sticky disk's version: held only where the catalogue has it (one it never recorded, or forgot, isn't a copy of
 * anything), of an account whose data the host may have. The host is read only for one the catalogue has.
 */
export function stickyOutcome(
	holder: Holder,
): OutcomeOnceRead<{ readonly recorded: OfAccount | undefined; readonly host: Host }> {
	if (holder !== undefined && holder.state !== "fetching") return LEFT;
	return ({ recorded, host }) =>
		recorded !== undefined && mayHold(host, recorded.accountId) ? { record: { state: "held" } } : LEFT;
}

/**
 * The pool a template's copy was made in, as its host stamped it when it built it or began fetching it, whenever it
 * reports it (its map may be made long after). One with no stamp (made before stamps) is its host's pool's only while
 * the host has never moved pools; else it is no pool's, and not recorded.
 */
function poolOfCopy({ pool }: ReportedObject, host: Host): string | undefined {
	if (pool !== undefined) return pool;
	return host === undefined || host.state === "revoked" || host.poolSince !== undefined ? undefined : host.poolId;
}

/**
 * A template's root filesystem. It is no account's record, so a host can't claim another pool's: holders are offered only
 * to their own pool's hosts. A copy made again, or in another pool, even with the same bytes, replaces its holder.
 */
export function rootfsOutcome(copy: ReportedObject, holder: Holder, host: Host): CopyOutcome {
	const { mapDigest } = copy;
	const poolId = poolOfCopy(copy, host);
	if (poolId === undefined) return LEFT;
	if (holder?.state === "held" && holder.mapDigest === mapDigest && holder.poolId === poolId) return LEFT;
	return { record: { state: "held", mapDigest, poolId } };
}

/**
 * A template snapshot. A copy of one the catalogue no longer has, or has thrown away, is recorded too, so its bytes are
 * deleted from its host (`TemplateService`); one of an account whose data the host may not have isn't.
 */
export function templateOutcome(
	copy: ReportedObject,
	holder: Holder,
	host: Host,
): OutcomeOnceRead<OfAccount | undefined> {
	const { mapDigest, cpu } = copy;
	const poolId = poolOfCopy(copy, host);
	if (poolId === undefined || host === undefined || host.state === "revoked") return LEFT;
	const runtime = copy.runtime === "" ? undefined : copy.runtime;
	if (
		holder?.state === "held" &&
		holder.mapDigest === mapDigest &&
		holder.poolId === poolId &&
		holder.runtime === runtime &&
		JSON.stringify(holder.cpu) === JSON.stringify(cpu)
	) {
		return LEFT;
	}
	const record = {
		state: "held",
		mapDigest,
		poolId,
		...(cpu === undefined ? {} : { cpu: { ...cpu } }),
		...(runtime === undefined ? {} : { runtime }),
	} as const;
	return (entry) => (entry === undefined || mayHold(host, entry.accountId) ? { record } : LEFT);
}

/**
 * The catalogue's record of a saved snapshot, ready or still being let through, with the ref it was found by; else
 * whether it has any other of its ID.
 */
export type SnapshotRead = { readonly record: OfAccount; readonly ref: string } | "another record" | "no record";

/**
 * A version of a saved snapshot: held only where the catalogue has it, of an account whose data the host may have. One
 * still being let through is held too, as its host won't say so again until something changes there; nothing is made or
 * fetched from it before its record is ready, and its holder goes with its bytes should it be refused.
 */
export function snapshotOutcome(
	copy: ReportedObject,
	holder: Holder,
	host: Host,
	at: number,
): OutcomeOnceRead<SnapshotRead> {
	const { version, mapDigest } = copy;
	if (holder?.state === "held" && holder.mapDigest === mapDigest) return LEFT;
	if (host === undefined || host.state === "revoked") return LEFT;
	return (found) => {
		if (found === "another record") return { unsettled: true };
		if (found === "no record") return orphanOutcome(copy, holder, at);
		if (!mayHold(host, found.record.accountId)) return LEFT;
		return {
			record: { state: "held", mapDigest, ref: found.ref },
			...(version === "disk" && holder?.state !== "held" ? { nowHeld: found.ref } : {}),
		};
	};
}

/**
 * A copy of a snapshot the catalogue has no record of at all, by any ref it could be found by: deleted from the host, at
 * once for a copy, after `SNAPSHOT_ORPHAN_GRACE_MS` for one the host saved, as its save may be under way (its record has
 * its ref once the save is answered). Its holder, `deleting`, keeps when it was found so, and when the host was last
 * told, so it is told again while it reports it. A ref on it says its deletion is owed, for the sweep to see to as well:
 * a copy's, or what the catalogue had a record of.
 */
function orphanOutcome({ copy, objectId }: ReportedObject, holder: Holder, at: number): CopyOutcome {
	const marked = holder?.state === "deleting" ? holder : undefined;
	const ref = marked?.ref ?? (copy === true ? (holder?.ref ?? objectId) : undefined);
	const again = ref === undefined ? SNAPSHOT_ORPHAN_GRACE_MS : COPY_DELETE_AGAIN_MS;
	const due = marked === undefined ? copy === true : marked.since <= at - again;
	if (marked !== undefined && !due) return { unsettled: true };
	return {
		record: { state: "deleting", ...(ref === undefined ? {} : { ref }) },
		...(due ? { deleted: true } : {}),
		unsettled: true,
	};
}

/**
 * What becomes of the holder of a version a report at `at` no longer says its host holds: let go, unless the host is
 * still fetching it, or it may be newer than the report. That one falls due at the time answered.
 */
export function unreportedOutcome(
	{ state, since }: Pick<StoredDiskHolder, "state" | "since">,
	at: number,
	reportGraceMs: number,
): "let go" | "left" | { readonly dueAt: number } {
	if (state === "fetching") return "left";
	return since > at - reportGraceMs ? { dueAt: since + reportGraceMs } : "let go";
}
