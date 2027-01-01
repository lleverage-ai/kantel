/**
 * Which hosts hold which copies of the disk store's objects (`DiskHoldersStore`), in memory here and in SQL in
 * `disk-holders-sql.ts`.
 */
import type { CpuFingerprint } from "../backend.ts";
import type { DiskKind } from "../disks/grants.ts";
import type { Collection } from "./collection.ts";
import { type MemoryTable, memoryTable } from "./memory.ts";
import type { StoredStickyDiskVersion } from "./sticky-disks.ts";

/** An ask for a host to fetch a copy: by its ID it can be taken back, and no other with it. */
export interface DiskAsk {
	readonly id: string;
	readonly at: number;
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
	 * offered to fetch from, and isn't a copy anything can count on. `deleting`: it is to let it go. With a `ref`
	 * that is owed: the holder stays until the host has deleted it, or is revoked.
	 */
	readonly state: "fetching" | "held" | "deleting";
	/** When it reached `state`; `fetching`, when it was last asked to. */
	readonly since: number;
	/**
	 * For a saved snapshot's copy while `fetching`, what it was asked for by, oldest first, but the asks taken back
	 * (`DiskHolderRecords.recordSnapshotFetch`). Absent where its host's report or an older gateway recorded it.
	 */
	readonly asks?: readonly DiskAsk[];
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

/** The holders, as hosts' reports have them. */
export interface DiskHoldersStore {
	/** Which hosts hold which versions of the disk store's objects (`StoredDiskHolder`). */
	readonly diskHolders: Collection<StoredDiskHolder>;
	/** Each host's newest holdings report, and holders reconciled from reports, written together. */
	readonly diskReports: Collection<StoredDiskReport>;
	readonly diskHolderWrites: DiskHolderWrites;
}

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

/** `DiskHoldersStore` over memory tables: its holders', and sticky disks' versions', which a holder is recorded beside. */
export function memoryDiskHolders(
	diskHolders: MemoryTable<StoredDiskHolder>,
	stickyDiskVersions: MemoryTable<StoredStickyDiskVersion>,
): DiskHoldersStore {
	const diskReports = memoryTable<StoredDiskReport>();
	return {
		diskHolders: diskHolders.collection,
		diskReports: diskReports.collection,
		diskHolderWrites: memoryDiskHolderWrites(diskReports, diskHolders, stickyDiskVersions),
	};
}
