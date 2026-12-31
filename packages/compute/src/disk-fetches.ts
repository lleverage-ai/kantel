/**
 * What the fetches a host reports make of its holders: a version it is fetching is recorded so, and one it no longer
 * fetches is let go. It only reads the store: the changes are the caller's to write (`disk-holdings.ts`).
 */
import {
	ROOTFS_KEY,
	ROOTFS_VERSION,
	SNAPSHOT_ID,
	snapshotVersion,
	TEMPLATE_SNAPSHOT_ID,
	TEMPLATE_VERSION,
} from "./disk-objects.ts";
import type { DiskSnapshotRecords } from "./disk-snapshot-records.ts";
import type { DiskKind } from "./grants.ts";
import type { FetchesReport } from "./holdings-report.ts";
import { type ComputeStore, diskHolderId, type StoredDiskHolder, type StoredHost } from "./store.ts";

export interface DiskFetchesOptions {
	readonly store: Pick<ComputeStore, "diskHolders" | "stickyDiskVersions" | "templateSnapshots">;
	/** How long before a report a holder must have been recorded for the report to say the host doesn't hold it. */
	readonly reportGraceMs: number;
	/** Whether a kind's copies are synced here. */
	readonly synced: (kind: string) => kind is DiskKind;
	readonly savedSnapshot: DiskSnapshotRecords["savedSnapshot"];
}

export interface DiskFetches {
	/**
	 * Adds to `changes` what a report's fetches make of `hostId`'s holders (`current`, as read before `changes` were
	 * made): a version it is fetching, of a kind synced here, that it has no holder for (or one `changes` let go) and that
	 * `changes` don't make it hold, is recorded `fetching` from `at`, if it is one the host could hold: a sticky disk's
	 * version the catalogue has, of an account whose data the host may have; a root filesystem's key; a template
	 * snapshot the catalogue has, of an account whose data the host may have; a saved snapshot's version the catalogue
	 * has ready (`savedSnapshot`), of an account whose data the host may have, as a copy of its ref. A `fetching` holder
	 * it no longer reports fetching is let go, unless `changes` already release it (it holds it now) or it is newer than
	 * the report could know (`reportGraceMs`: one `recordSnapshotFetch` wrote as the host was told). Its digest, pool and
	 * what it was made on come once it is held: a `fetching` holder is never offered to fetch from.
	 *
	 * Answers the soonest a holder it spared for being that new falls due to be let go.
	 */
	fetching(
		hostId: string,
		at: number,
		fetches: FetchesReport,
		current: readonly StoredDiskHolder[],
		changes: { readonly hold: StoredDiskHolder[]; readonly release: StoredDiskHolder[] },
		host: () => Promise<StoredHost | undefined>,
	): Promise<number>;
}

export function createDiskFetches(options: DiskFetchesOptions): DiskFetches {
	const { store, synced, savedSnapshot } = options;

	async function fetching(
		hostId: string,
		at: number,
		fetches: FetchesReport,
		current: readonly StoredDiskHolder[],
		changes: { readonly hold: StoredDiskHolder[]; readonly release: StoredDiskHolder[] },
		host: () => Promise<StoredHost | undefined>,
	): Promise<number> {
		const known = new Map(current.map((holder) => [holder.id, holder]));
		const holding = new Set(changes.hold.map((holder) => holder.id));
		const released = new Set(changes.release.map((holder) => holder.id));
		const reported = new Set<string>();
		const mayHold = async (accountId: string) => {
			const found = await host();
			return (
				found !== undefined &&
				found.state !== "revoked" &&
				(found.accountId === undefined || found.accountId === accountId)
			);
		};
		for (const fetch of fetches) {
			if (!synced(fetch.kind)) continue;
			const id = diskHolderId(fetch.kind, fetch.objectId, fetch.version, hostId);
			reported.add(id);
			// One with a holder already stays as it is, unless `changes` let it go (it no longer holds it): it is fetching it
			// again.
			if (holding.has(id) || (known.has(id) && !released.has(id))) continue;
			let ref: string | undefined;
			if (fetch.kind === "sticky") {
				const recorded = await store.stickyDiskVersions.get(fetch.version);
				if (recorded === undefined || recorded.diskId !== fetch.objectId || !(await mayHold(recorded.accountId)))
					continue;
			} else if (fetch.kind === "rootfs") {
				if (!ROOTFS_KEY.test(fetch.objectId) || fetch.version !== ROOTFS_VERSION) continue;
				const found = await host();
				if (found === undefined || found.state === "revoked") continue;
			} else if (fetch.kind === "template") {
				if (!TEMPLATE_SNAPSHOT_ID.test(fetch.objectId) || fetch.version !== TEMPLATE_VERSION) continue;
				const entry = await store.templateSnapshots.get(fetch.objectId);
				if (entry === undefined || !(await mayHold(entry.accountId))) continue;
			} else {
				if (!SNAPSHOT_ID.test(fetch.objectId) || !snapshotVersion(fetch.version)) continue;
				const others = (await store.diskHolders.list({ objectId: fetch.objectId })).filter(
					(each) => each.kind === "snapshot",
				);
				const found = await savedSnapshot(fetch.objectId, others, hostId);
				if (found === undefined || !(await mayHold(found.record.accountId))) continue;
				ref = found.ref;
			}
			holding.add(id);
			changes.hold.push({
				id,
				kind: fetch.kind,
				objectId: fetch.objectId,
				version: fetch.version,
				hostId,
				state: "fetching",
				since: at,
				...(ref === undefined ? {} : { ref }),
			});
		}
		let earliestDeferred = Number.POSITIVE_INFINITY;
		for (const holder of current) {
			if (holder.state !== "fetching" || !synced(holder.kind)) continue;
			if (reported.has(holder.id) || released.has(holder.id)) continue;
			if (holder.since > at - options.reportGraceMs) {
				earliestDeferred = Math.min(earliestDeferred, holder.since + options.reportGraceMs);
				continue;
			}
			changes.release.push(holder);
		}
		return earliestDeferred;
	}

	return { fetching };
}
