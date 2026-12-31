/**
 * Sticky disks, their names and their versions (`StickyDisksStore`), in memory here and in SQL in
 * `sticky-disks-sql.ts`.
 */
import type { Collection } from "./collection.ts";
import type { StoredDiskHolder } from "./disk-holders.ts";
import { type MemoryTable, memoryTable } from "./memory.ts";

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

/** The sticky disks. */
export interface StickyDisksStore {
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

/** A sticky version's holders in a memory table. */
const memoryHoldersOf = (holders: MemoryTable<StoredDiskHolder>, version: StoredStickyDiskVersion) =>
	[...holders.records.values()]
		.filter((holder) => holder.kind === "sticky" && holder.objectId === version.diskId && holder.version === version.id)
		.map((holder) => structuredClone(holder));

/** `StickyDisksStore` over memory tables: its versions', which holders are recorded beside, and their holders'. */
export function memoryStickyDisks(
	stickyDiskVersions: MemoryTable<StoredStickyDiskVersion>,
	diskHolders: MemoryTable<StoredDiskHolder>,
): StickyDisksStore {
	const stickyDisks = memoryTable<StoredStickyDisk>();
	const stickyDiskNames = memoryTable<StoredStickyDiskName>();
	return {
		stickyDisks: stickyDisks.collection,
		stickyDiskVersions: stickyDiskVersions.collection,
		stickyDiskNames: stickyDiskNames.collection,
		stickyDiskWrites: memoryStickyDiskWrites(stickyDisks, stickyDiskNames, stickyDiskVersions, diskHolders),
	};
}
