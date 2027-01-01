/** Snapshots, but templates' (`SnapshotsStore`), in memory here and in SQL in `snapshots-sql.ts`. */
import type { computeSchema } from "@kantel/api";
import type { SnapshotMadeOn } from "../backend.ts";
import type { StoredAccount } from "./accounts.ts";
import type { Collection, NewestCursor, NewestPage } from "./collection.ts";
import type { StoredDiskHolder } from "./disk-holders.ts";
import type { StoredEvent } from "./events.ts";
import { type MemoryTable, newestPage, recordsOf } from "./memory.ts";
import { memorySaid, neverPlaced, type Says, type StoredSandbox } from "./sandboxes.ts";
import type { StoredWebhook } from "./webhooks.ts";

/**
 * A snapshot and the backend's reference to its bytes (absent until it is ready), the base image version its root
 * file system is (`TakenSnapshot.base`), answered as the API's `base`, and what a microVM's was made on where its host
 * said (`SnapshotMadeOn`), which the API doesn't answer.
 */
export type StoredSnapshot = Omit<computeSchema.Snapshot, "base" | "hosts" | "sandboxName"> & {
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
	 * While it is being deleted (`deleting`): the process whose mark it is, the mark's token, since when; `settling` once its
	 * bytes are being deleted, after which it is never put back.
	 */
	readonly retiring?: {
		readonly by: string;
		readonly token?: string;
		readonly at: number;
		readonly settling?: boolean;
	};
	/**
	 * Its host was asked for its bytes, and hasn't been seen to answer: it may be making them still, whatever it says of
	 * them now. So its record outlasts a `not_found` from a host that can't say otherwise (`SNAPSHOT_MAKING_FEATURE`).
	 */
	readonly taking?: true;
	/**
	 * A saved snapshot's last ask of a host to keep a copy of it (`snapshot-copies.ts`): the host told to fetch it, and
	 * when. Written over the record as it was read, so of the gateways that find a copy missing at once, one asks.
	 */
	readonly copying?: { readonly hostId: string; readonly at: number };
} & SnapshotMadeOn;

/** What of a saved snapshot, and of each host with its disk, its copies are counted by (`snapshot-copies.ts`). */
export const COUNTED_SNAPSHOT_FIELDS = [
	"id",
	"ref",
	"accountId",
	"sandboxId",
	"hostId",
	"poolId",
	"sizeBytes",
	"fullSizeBytes",
] as const satisfies readonly (keyof StoredSnapshot)[];
export const COUNTED_HOLDER_FIELDS = [
	"hostId",
	"state",
	"since",
] as const satisfies readonly (keyof StoredDiskHolder)[];
export type CountedHolder = Pick<StoredDiskHolder, (typeof COUNTED_HOLDER_FIELDS)[number]>;
export type CountedSnapshot = Pick<StoredSnapshot, (typeof COUNTED_SNAPSHOT_FIELDS)[number]> & {
	readonly ref: string;
	readonly holders: readonly CountedHolder[];
};

/** What of its account's ready saved snapshots a save under a name turns on. */
export interface SavedForName {
	/** Those of that name, oldest first: one, but for two an older gateway let have it. */
	readonly named: readonly StoredSnapshot[];
	/** How many there are in all. */
	readonly count: number;
}

/** The snapshots, and how many sandboxes use each. */
export interface SnapshotsStore {
	readonly snapshots: Collection<StoredSnapshot>;
	/**
	 * Counts how many of `accountId`'s sandboxes (deleted included) name each snapshot in `source.snapshotId` or
	 * `upgradedFrom.snapshotId`, of `snapshotIds`.
	 */
	snapshotUses(accountId: string, snapshotIds: readonly string[]): Promise<Map<string, number>>;
	/**
	 * Stores a new snapshot of a sandbox, and what `change` makes of the sandbox's record (its newest is now this one)
	 * with it, both or neither: so no other gateway finds it there before the sandbox names it, and none deletes it in
	 * between. Where `change` answers undefined, only the snapshot is stored. `change` may run more than once. Answers the
	 * sandbox as written.
	 *
	 * Only while the sandbox takes history (`takesHistory`), which a delete ends before it lists what there is to delete:
	 * of the two, on any gateways, the delete finds the snapshot or this finds the delete. Then `late` is stored in its
	 * place, and `"late"` answered.
	 *
	 * `reserved`: written over the record stored before its bytes were asked for, and only while that is `creating`:
	 * given up on meanwhile, it is as late.
	 */
	putSnapshotOf(
		snapshot: StoredSnapshot & { readonly sandboxId: string },
		change: (current: StoredSandbox) => StoredSandbox | undefined,
		late: StoredSnapshot,
		reserved?: boolean,
	): Promise<StoredSandbox | "late" | undefined>;
	/**
	 * Changes a sandbox's record to name a snapshot there already, only while that is `ready`: of this and
	 * `changeUnnamed`, on any gateways, the second sees the first. Answers the sandbox as written, undefined where the
	 * snapshot has gone or is being deleted, or `change` answers undefined. `change` may run more than once.
	 */
	nameSnapshot(
		sandboxId: string,
		snapshotId: string,
		change: (current: StoredSandbox) => StoredSandbox | undefined,
	): Promise<StoredSandbox | undefined>;
	/**
	 * Changes a snapshot's record unless its sandbox names it as its newest, which is then answered (`named`). Answers it
	 * as written, undefined where it has gone. `change` may run more than once. What `says` has of the change is written
	 * with it.
	 */
	changeUnnamed(
		snapshotId: string,
		change: (current: StoredSnapshot) => StoredSnapshot,
		says?: Says<StoredSnapshot>,
	): Promise<StoredSnapshot | "named" | undefined>;
	/**
	 * Up to `limit` snapshots matching `where`, newest first (`createdAt` descending, then `seq` descending, as
	 * `newestFirst`), strictly past `after` when given; those being deleted only with `deleting`. SQL stores walk an
	 * index on the narrowed key without reading the rest of the account's snapshot history.
	 */
	listSnapshotsPage(
		where: { readonly accountId: string; readonly sandboxId?: string; readonly kind?: computeSchema.SnapshotKind },
		options: { readonly limit: number; readonly after?: NewestCursor; readonly deleting?: boolean },
	): Promise<NewestPage<StoredSnapshot>>;
	/** The refs saved snapshots have, but those being deleted; of `refs` alone, where given. */
	savedRefs(refs?: readonly string[]): Promise<Set<string>>;
	/** A page of the ready saved snapshots with their disks' holders, oldest first from `after`, and where the next begins. */
	countedSnapshotsPage(page: {
		readonly limit: number;
		readonly after?: number;
	}): Promise<{ readonly items: readonly CountedSnapshot[]; readonly next?: number }>;
	/** The same of all an account's saved snapshots with a `ref`, but those being deleted. */
	countedSnapshotsOf(accountId: string): Promise<readonly CountedSnapshot[]>;
	/**
	 * Up to `limit` ready automatic snapshots whose `expiresAt` is at or before `at`, earliest expiry first
	 * (`(expiresAt, seq)` after `after`), with `next` set to the last returned `(expiresAt, seq)` when the page is full
	 * so the caller can move past snapshots that cannot be expired yet. Filtered and sought in SQL so an expiry pass
	 * touches only rows whose `expiresAt` is already due.
	 */
	listExpiredAutomaticSnapshots(
		at: number,
		page?: { readonly limit: number; readonly after?: NewestCursor },
	): Promise<{ readonly items: StoredSnapshot[]; readonly next?: NewestCursor }>;
	/** An account's ready saved snapshots, as a save under `name` needs them. SQL stores read none of another name out. */
	savedForName(accountId: string, name: string): Promise<SavedForName>;
	/**
	 * Makes a save's record `ready`, and writes what `admit` answers of those saved under its name (those it replaces, as
	 * they are to be), all or none, and only while they are still as `admit` was given them and no more are saved than it
	 * was told: so of saves at once, on any gateway, each is decided on what the last came to. Nor once its account is
	 * closing (`closed`): of this and a deletion that then looks for what is saved there, one sees the other. `admit` may
	 * throw to write nothing, and may run more than once. Answers what `admit` did; undefined, with nothing written, once
	 * the save is no longer `creating`. What `says` has of each record written is written with them, the replaced first.
	 */
	admitSavedSnapshot(
		saving: Pick<StoredSnapshot, "id" | "accountId" | "name">,
		admit: (saved: SavedForName) => readonly StoredSnapshot[],
		says?: Says<StoredSnapshot>,
	): Promise<readonly StoredSnapshot[] | "closed" | undefined>;
	/**
	 * Of `snapshots`, the IDs of those an undeleted sandbox of their accounts depends on: its `latestSnapshotId`, its
	 * `pausedSnapshotId` while `paused` or `starting`, its `source.snapshotId` while never placed (`hostId` and
	 * `latestSnapshotId` both absent), or its `upgrading.snapshotId`. Only a `deleted` sandbox depends on nothing. Read
	 * afresh, in one statement; SQL stores read no other account's sandboxes.
	 */
	snapshotDependents(snapshots: readonly Pick<StoredSnapshot, "id" | "accountId">[]): Promise<Set<string>>;
	/**
	 * Counts how many snapshot records name each of `refs`, regardless of state or account, so expiry never deletes
	 * bytes another record still references and never falls back to scanning every snapshot in the store.
	 */
	snapshotRefCounts(refs: readonly string[]): Promise<Map<string, number>>;
}

/** Whether an account takes a new saved snapshot: open, and its deletion not being decided. */
const takesSaves = (account: StoredAccount | undefined): boolean =>
	account !== undefined && account.closedAt === undefined && account.closingAt === undefined;

/** The states in which a sandbox's history is ended: whoever moved it there deletes what it lists of it after. */
export const HISTORY_ENDED = ["deleting", "deleted", "lost"] as const satisfies readonly StoredSandbox["state"][];

/** Whether a sandbox, as stored now, takes another snapshot in its history. */
export const takesHistory = (sandbox: Pick<StoredSandbox, "state"> | undefined): sandbox is StoredSandbox =>
	sandbox !== undefined && !(HISTORY_ENDED as readonly string[]).includes(sandbox.state);

/** The fields of a sandbox that say which snapshots it still depends on (`sandboxSnapshotDependencies`). */
export const SNAPSHOT_DEPENDENT_FIELDS = [
	"state",
	"hostId",
	"latestSnapshotId",
	"pausedSnapshotId",
	"source",
	"upgrading",
] as const satisfies readonly (keyof StoredSandbox)[];

/**
 * The snapshot IDs an undeleted sandbox depends on: what it resumes from, its pause while paused or starting, what a
 * never-placed one is to be made from, and what an upgrade under way starts from. Only a deleted sandbox depends on
 * nothing. Every store answers by this alone: SQL finds the sandboxes that name a snapshot at all, whatever their state.
 */
export function sandboxSnapshotDependencies(
	sandbox: Pick<StoredSandbox, (typeof SNAPSHOT_DEPENDENT_FIELDS)[number]>,
): readonly string[] {
	if (sandbox.state === "deleted") return [];
	return [
		sandbox.latestSnapshotId,
		sandbox.state === "paused" || sandbox.state === "starting" ? sandbox.pausedSnapshotId : undefined,
		neverPlaced(sandbox) ? sandbox.source?.snapshotId : undefined,
		sandbox.upgrading?.snapshotId,
	].filter((id) => id !== undefined);
}

/** `record` with no more than `fields`, those it has. */
const only = <T extends object, K extends keyof T>(record: T, fields: readonly K[]): Pick<T, K> =>
	Object.fromEntries(fields.flatMap((name) => (record[name] === undefined ? [] : [[name, record[name]]]))) as Pick<
		T,
		K
	>;

/** `SnapshotsStore` over memory tables; the events a change says are written with `putEvent`. */
export function memorySnapshots(
	snapshots: MemoryTable<StoredSnapshot>,
	sandboxes: MemoryTable<StoredSandbox>,
	diskHolders: MemoryTable<StoredDiskHolder>,
	accounts: MemoryTable<StoredAccount>,
	putEvent: (event: StoredEvent) => readonly StoredWebhook[],
): SnapshotsStore {
	const writeSaid = memorySaid(snapshots, putEvent);
	const counted = (asked: (record: StoredSnapshot, seq: number) => boolean) =>
		snapshots.entries().flatMap(({ record, seq }) => {
			const { ref } = record;
			if (record.kind !== "saved" || ref === undefined || !asked(record, seq)) return [];
			const holders = recordsOf(diskHolders)
				.filter((holder) => holder.kind === "snapshot" && holder.version === "disk" && holder.ref === ref)
				.map((holder) => only(holder, COUNTED_HOLDER_FIELDS));
			return [{ seq, record: structuredClone({ ...only(record, COUNTED_SNAPSHOT_FIELDS), ref, holders }) }];
		});
	const savedForName = (accountId: string, name: string | undefined): SavedForName => {
		const saved = recordsOf(snapshots).filter(
			(record) => record.accountId === accountId && record.kind === "saved" && record.state === "ready",
		);
		return structuredClone({ named: saved.filter((record) => record.name === name), count: saved.length });
	};
	return {
		snapshots: snapshots.collection,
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
		// Read and written with no await between, as `admitSavedSnapshot`.
		async putSnapshotOf(snapshot, change, late, reserved = false) {
			const current = sandboxes.records.get(snapshot.sandboxId);
			const givenUp = reserved && snapshots.records.get(snapshot.id)?.state !== "creating";
			if (!takesHistory(current) || givenUp) {
				snapshots.set(late);
				return "late";
			}
			const next = change(structuredClone(current));
			snapshots.set(snapshot);
			if (next !== undefined) sandboxes.set(next);
			return structuredClone(next);
		},
		async nameSnapshot(sandboxId, snapshotId, change) {
			if (snapshots.records.get(snapshotId)?.state !== "ready") return undefined;
			return sandboxes.collection.update(sandboxId, change);
		},
		async changeUnnamed(id, change, says) {
			const was = structuredClone(snapshots.records.get(id));
			if (was === undefined) return undefined;
			if (was.sandboxId !== undefined && sandboxes.records.get(was.sandboxId)?.latestSnapshotId === id) return "named";
			const next = change(structuredClone(was));
			await writeSaid([{ next, was }], says)();
			return structuredClone(next);
		},
		listSnapshotsPage: async (where, page) =>
			newestPage(
				snapshots,
				(record) =>
					record.accountId === where.accountId &&
					(where.sandboxId === undefined || record.sandboxId === where.sandboxId) &&
					(where.kind === undefined || record.kind === where.kind) &&
					(page.deleting === true || record.state !== "deleting"),
				page,
			),
		async savedRefs(refs) {
			const wanted = refs && new Set(refs);
			return new Set(
				recordsOf(snapshots).flatMap(({ kind, state, ref }) =>
					kind === "saved" && state !== "deleting" && ref !== undefined && wanted?.has(ref) !== false ? [ref] : [],
				),
			);
		},
		async countedSnapshotsPage({ limit, after = 0 }) {
			const page = counted((record, seq) => record.state === "ready" && seq > after).slice(0, limit);
			const next = page.length === limit ? page.at(-1)?.seq : undefined;
			return { items: page.map(({ record }) => record), ...(next === undefined ? {} : { next }) };
		},
		countedSnapshotsOf: async (accountId) =>
			counted((record) => record.accountId === accountId && record.state !== "deleting").map(({ record }) => record),
		async listExpiredAutomaticSnapshots(at, page) {
			const limit = Math.max(1, page?.limit ?? 200);
			const after = page?.after;
			const due: { readonly seq: number; readonly expiresAt: number; readonly record: StoredSnapshot }[] = [];
			for (const { seq, record } of snapshots.entries()) {
				const expiresAt = record.expiresAt;
				if (
					record.kind === "automatic" &&
					record.state === "ready" &&
					expiresAt !== undefined &&
					expiresAt <= at &&
					(after === undefined || expiresAt > after.at || (expiresAt === after.at && seq > after.seq))
				) {
					due.push({ seq, expiresAt, record });
				}
			}
			due.sort((a, b) => a.expiresAt - b.expiresAt || a.seq - b.seq);
			const matched = due.slice(0, limit);
			const last = matched.at(-1);
			return {
				items: matched.map(({ record }) => structuredClone(record)),
				...(matched.length === limit && last !== undefined ? { next: { at: last.expiresAt, seq: last.seq } } : {}),
			};
		},
		savedForName: async (accountId, name) => savedForName(accountId, name),
		// Read and written with no await between, so nothing else runs in the middle.
		async admitSavedSnapshot({ id, accountId }, admit, says) {
			const saving = structuredClone(snapshots.records.get(id));
			if (saving?.state !== "creating") return undefined;
			if (!takesSaves(accounts.records.get(accountId))) return "closed";
			const replaced = admit(savedForName(accountId, saving.name));
			const changes = [...replaced, { ...saving, state: "ready" as const }].map((next) => ({
				next,
				was: structuredClone(snapshots.records.get(next.id)) ?? next,
			}));
			await writeSaid(changes, says)();
			return replaced;
		},
		async snapshotDependents(asked) {
			const wanted = new Set(asked.map(({ id }) => id));
			const accounts = new Set(asked.map(({ accountId }) => accountId));
			return new Set(
				[...sandboxes.records.values()]
					.filter(({ accountId }) => accounts.has(accountId))
					.flatMap(sandboxSnapshotDependencies)
					.filter((id) => wanted.has(id)),
			);
		},
		async snapshotRefCounts(refs) {
			const counts = new Map<string, number>();
			const wanted = new Set(refs);
			if (wanted.size === 0) return counts;
			for (const snapshot of snapshots.records.values()) {
				if (snapshot.ref !== undefined && wanted.has(snapshot.ref)) {
					counts.set(snapshot.ref, (counts.get(snapshot.ref) ?? 0) + 1);
				}
			}
			return counts;
		},
	};
}
