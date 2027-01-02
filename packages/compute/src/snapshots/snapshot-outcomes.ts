/**
 * What becomes of a snapshot as it is taken, saved, used or deleted, from the records as read. Nothing here reads or
 * writes: the rules are in one place for `snapshots/snapshots.ts` to carry out, and for
 * `test/snapshot-outcomes.test.ts` to go through one by one.
 */
import { KantelError } from "@kantel/contracts";
import type { SavedForName, StoredSandbox, StoredSnapshot } from "../store.ts";
import { newestFirst } from "../util.ts";

/**
 * Whether a snapshot of a running sandbox (`asked`, as read when it was asked for) becomes its newest, what it resumes
 * from: only if nothing newer was published since. A stop, a move, an upgrade, a loss and a delete each say what its
 * newest is, or that it has none, in a write that moves its `lifecycle` on, so any of those is newer. Of others taken
 * as it ran, one asked for later is, by the clocks of the gateways that took them (either is of the same run, so near
 * enough does); the one it had when asked is older, whatever they say.
 */
export function becomesNewest(
	snapshot: Pick<StoredSnapshot, "createdAt">,
	asked: Pick<StoredSandbox, "lifecycle" | "latestSnapshotId">,
	latest: Pick<StoredSandbox, "lifecycle" | "latestSnapshotId" | "latestSnapshotAt">,
): boolean {
	return (
		latest.lifecycle === asked.lifecycle &&
		(latest.latestSnapshotId === asked.latestSnapshotId || (latest.latestSnapshotAt ?? 0) <= snapshot.createdAt)
	);
}

/**
 * Whether bytes taken of `read` (a running sandbox, as read before they were taken) are of what it was then: not where
 * it began or ended an upgrade meanwhile, so they may be the isolate's or the microVM's.
 */
export function sameTier(
	read: Pick<StoredSandbox, "type" | "upgradedFrom">,
	latest: Pick<StoredSandbox, "type" | "upgrading" | "upgradedFrom"> | undefined,
): boolean {
	return (
		latest === undefined ||
		(latest.type === read.type && latest.upgrading === undefined && latest.upgradedFrom?.at === read.upgradedFrom?.at)
	);
}

/** Why nothing is made from a snapshot where it was asked for, and the pools its refusal names. */
export type PoolRefused =
	| { readonly refused: "its host moved"; readonly pool: string; readonly holderPool: string }
	| { readonly refused: "pool unknown" }
	| { readonly refused: "another pool"; readonly pool: string };

/**
 * The pool a sandbox made or forked from a snapshot goes in: the snapshot's own (`recorded`), else (one from before
 * pools, or whose pool has since been deleted) the pool of the host holding it (`holderPool`). Refused when that host is
 * in another pool than the snapshot's now: a snapshot stays in its pool, and nothing is made from it in another. Not so
 * for a ref naming no host (`namesHost`: a saved snapshot's ID alone), which is its pool's, on any of its holders there:
 * the host it was taken on moving to another pool leaves the copies in its own. Undefined where neither can be told.
 *
 * One that must go in a pool (`kept`) is refused when the snapshot is in another, or when its pool can't be told, which
 * isn't guessed.
 */
export function poolToMakeIn(
	snapshot: {
		readonly recorded: string | undefined;
		readonly holderPool: string | undefined;
		readonly namesHost: boolean;
	},
	kept: string | undefined,
): { readonly pool: string | undefined } | PoolRefused {
	const { recorded, holderPool, namesHost } = snapshot;
	if (recorded !== undefined && holderPool !== undefined && holderPool !== recorded && namesHost) {
		return { refused: "its host moved", pool: recorded, holderPool };
	}
	const pool = recorded ?? holderPool;
	if (kept === undefined || pool === kept) return { pool };
	return pool === undefined ? { refused: "pool unknown" } : { refused: "another pool", pool };
}

/** The states a sandbox runs again from by its newest snapshot, is doing so from, or may yet come to. */
const NEEDS_NEWEST: readonly StoredSandbox["state"][] = ["stopped", "paused", "error", "starting", "stopping"];

/** Whether a sandbox names `snapshotId` as its newest and could do without: it runs, and never needs it to resume. */
export const maySpareNewest = (
	sandbox: Pick<StoredSandbox, "state" | "latestSnapshotId">,
	snapshotId: string,
): boolean => sandbox.latestSnapshotId === snapshotId && !NEEDS_NEWEST.includes(sandbox.state);

/**
 * Whether a snapshot of `sandbox` (as read after it was) is its newest, to be moved back before the snapshot is
 * deleted. Refused, `conflict`, while the sandbox resumes from it, or is stopping and about to name it.
 */
export function newestMovesBack(
	snapshot: Pick<StoredSnapshot, "id" | "kind">,
	sandbox: Pick<StoredSandbox, "state" | "latestSnapshotId">,
): boolean {
	if (sandbox.state === "stopping" && snapshot.kind === "automatic") {
		throw new KantelError("conflict", "The sandbox is stopping: delete its snapshots once it has stopped");
	}
	if (sandbox.latestSnapshotId !== snapshot.id) return false;
	if (!maySpareNewest(sandbox, snapshot.id)) {
		throw new KantelError("conflict", "A stopped sandbox's newest snapshot is what it resumes from");
	}
	return true;
}

/**
 * The snapshots a running sandbox's newest may move back to from `from`, about to be deleted, newest first: those of its
 * `history` before it, never a later one, which may be being deleted too. Only those ready, and of what the sandbox is
 * now: an upgraded sandbox's from before are an isolate's, which its microVM never starts from.
 */
export function olderThan(
	from: Pick<StoredSnapshot, "id" | "createdAt">,
	sandbox: Pick<StoredSandbox, "type">,
	history: readonly StoredSnapshot[],
): readonly StoredSnapshot[] {
	const ordered = newestFirst(history);
	const at = ordered.findIndex(({ id }) => id === from.id);
	// Its record gone already, its place among those of its millisecond has too: none of them is taken for older.
	const before = at < 0 ? ordered.filter(({ createdAt }) => createdAt < from.createdAt) : ordered.slice(at + 1);
	return before.filter((entry) => entry.state === "ready" && entry.sandboxType === sandbox.type);
}

/**
 * Those of an account's saved snapshots a save under `name` replaces. Refused where the name is taken and it isn't to
 * `replace`, or there are too many (`limit`).
 */
export function replacedBy(
	{ name, replace }: { readonly name: string; readonly replace?: boolean | undefined },
	{ named, count }: SavedForName,
	limit: number | undefined,
): readonly StoredSnapshot[] {
	if (named.length > 0 && replace !== true) {
		throw new KantelError("conflict", `A saved snapshot is already named ${name}`);
	}
	if (named.length === 0 && limit !== undefined && count >= limit) {
		throw new KantelError("exhausted", `The account may keep ${limit} saved snapshots`);
	}
	return named;
}

/**
 * The least memory a sandbox made from a saved snapshot, of a `type`, may have: as `asked`, 0 for none, else the one it
 * replaces keeps its own. Only a microVM's takes one.
 */
export function leastMemory(
	asked: number | undefined,
	type: StoredSandbox["type"],
	replacing: Pick<StoredSnapshot, "minMemoryMb"> | undefined,
): number | undefined {
	if (asked === undefined) return replacing?.minMemoryMb;
	if (asked > 0 && type !== "microvm") {
		throw new KantelError("invalid", "Only a microVM's snapshot takes minMemoryMb");
	}
	return asked > 0 ? asked : undefined;
}
