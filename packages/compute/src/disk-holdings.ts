/**
 * Holders reconciled from each capacity report a host sends: what it holds now recorded, what it no longer does let go,
 * and copies of saved snapshots the catalogue has no record of deleted from it. It keeps the last report it applied of
 * each host, so one that says nothing new asks nothing of the store.
 */
import type { DiskFetches } from "./disk-fetches.ts";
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
import type { DiskSnapshotRecords } from "./disk-snapshot-records.ts";
import type { DiskKind } from "./grants.ts";
import { type HoldingsReport, type ObjectHoldingsReport, reportFingerprint } from "./holdings-report.ts";
import {
	type ComputeStore,
	diskHolderId,
	type StoredDiskHolder,
	type StoredHost,
	type StoredSnapshot,
} from "./store.ts";

/**
 * How long a saved snapshot a host reports holding, and saved itself, may have no record in the catalogue before it is
 * deleted from the host: a save's record has its ref once the host answers, and a save or keep is given 30 minutes
 * (`DISK_COPY_TIMEOUT_MS`), so 2 hours spares any under way. A copy fetched from a peer has no such wait.
 */
export const SNAPSHOT_ORPHAN_GRACE_MS = 2 * 60 * 60_000;

/**
 * How often an unchanged holdings report is reconciled against the store anyway, so holders written or removed by
 * another gateway are caught up even while a host's own report stays equal.
 */
export const HOLDINGS_RECONCILE_MS = 5 * 60_000;

export interface DiskHoldingsOptions {
	readonly store: Pick<ComputeStore, "diskHolders" | "diskHolderWrites" | "stickyDiskVersions" | "templateSnapshots">;
	/** Sticky disks are on: their versions are synced. */
	readonly stickyDisks: boolean;
	/** Templates are on: their root filesystems and snapshots are synced. */
	readonly templates: boolean;
	/** Every host the compute plane knows, revoked ones too, with its state and pool. */
	readonly hosts: () => Promise<readonly StoredHost[]>;
	/** How long before a report a holder must have been recorded for the report to say the host doesn't hold it. */
	readonly reportGraceMs: number;
	/**
	 * Deletes a host's copy of a saved snapshot the catalogue has no record of (`snapshot.delete`), best effort: a report
	 * that still lists it asks again a grace later.
	 */
	readonly deleteSnapshotCopy?: (hostId: string, objectId: string) => Promise<void>;
	/** Saved snapshots are synced: sticky disks or templates on. */
	readonly snapshots: boolean;
	/** Whether a kind's copies are synced here. */
	readonly synced: (kind: string) => kind is DiskKind;
	readonly snapshotRecords: DiskSnapshotRecords;
	readonly fetching: DiskFetches["fetching"];
}

export interface DiskHoldings {
	/**
	 * Reconciles `hostId`'s holders with what it reported holding at `at`, kind by kind, for each kind the report speaks
	 * of: a version it holds becomes `held` there (a sticky disk's only when the catalogue has it; a root filesystem's
	 * with the map digest reported, replacing one with another; a saved snapshot's only when the catalogue has the
	 * snapshot, with its digest), and one it no longer reports is let go, unless it is being fetched or its holder is
	 * newer than the report could know (`reportGraceMs`). With the report's fetches, a version it is fetching and neither
	 * holds nor has a holder for becomes `fetching` there (by the same rules as one held), and a `fetching` holder it
	 * neither reports fetching nor holding is let go. Nothing of sticky disks with them off, nor of root filesystems or
	 * template snapshots with templates off, nor of saved snapshots with both off. Answers whether any holder changed.
	 *
	 * `snapshotHeld` is told of each saved snapshot's disk the report has the host hold that it didn't (its save mapped, or a
	 * copy fetched), by the ref the holder was recorded with, once the report is recorded, so its copies can be counted
	 * (`snapshot-copies.ts`).
	 */
	recordHoldings(
		hostId: string,
		at: number,
		report: HoldingsReport,
		snapshotHeld: (ref: string) => void,
	): Promise<boolean>;
	/** Forgets this gateway's cached last-applied holdings report for `hostId` (on reconnect or disconnect). */
	forgetHost(hostId: string): void;
}

export function createDiskHoldings(options: DiskHoldingsOptions): DiskHoldings {
	const { store, snapshots, synced, fetching } = options;
	const { savedSnapshot, anyRecord } = options.snapshotRecords;

	/**
	 * Last holdings report applied per host on this gateway, and when an identical report must be reconciled again
	 * (at most `HOLDINGS_RECONCILE_MS`, or sooner if a holder is waiting out `reportGraceMs` or `SNAPSHOT_ORPHAN_GRACE_MS`).
	 */
	const lastApplied = new Map<string, { readonly fingerprint: string; readonly retryAt: number }>();

	return {
		forgetHost(hostId) {
			lastApplied.delete(hostId);
		},
		async recordHoldings(hostId, at, report, snapshotHeld) {
			const sticky = options.stickyDisks ? report.stickyDisks : undefined;
			const rootfs = options.templates ? report.objects?.rootfs : undefined;
			const template = options.templates ? report.objects?.template : undefined;
			const snapshot = snapshots ? report.objects?.snapshot : undefined;
			const fetches = report.fetches?.filter((fetch) => synced(fetch.kind));
			if (
				sticky === undefined &&
				rootfs === undefined &&
				template === undefined &&
				snapshot === undefined &&
				fetches === undefined
			)
				return false;
			const fingerprint = reportFingerprint({ sticky, rootfs, template, snapshot, fetches });
			const prior = lastApplied.get(hostId);
			if (prior !== undefined && prior.fingerprint === fingerprint && at < prior.retryAt) return false;
			// The newest report wins: one older than a report already taken, here or on another gateway, changes nothing.
			if (!(await store.diskHolderWrites.claim(hostId, at))) return false;
			const current = await store.diskHolders.list({ hostId });
			const hold: StoredDiskHolder[] = [];
			const release: StoredDiskHolder[] = [];
			/** Saved snapshots the host holds that the catalogue has no record of, to delete from it. */
			const orphans = new Set<string>();
			/** The refs of saved snapshots whose disk the host holds now and didn't. */
			const nowHeld = new Set<string>();
			/** Soonest time a holder spared by a grace period will fall due for release or deletion. */
			let earliestDeferred = Number.POSITIVE_INFINITY;
			/**
			 * Set when a reported object has no matching catalogue record yet (e.g., an in-flight save or orphan in
			 * `deleting`): don't suppress the next report, since the catalogue record may land before the host changes.
			 */
			let unstable = false;
			/** Shared lazy lookup of the reporting host across all kinds in this report. */
			let reporterPromise: Promise<StoredHost | undefined> | undefined;
			const reporterHost = () => {
				reporterPromise ??= options.hosts().then((hosts) => hosts.find((host) => host.id === hostId));
				return reporterPromise;
			};
			// Let go: what it no longer reports, unless it is still fetching it, or its holder may be newer than the report.
			const letGo = (holders: readonly StoredDiskHolder[], reported: ReadonlySet<string>) => {
				for (const holder of holders) {
					if (reported.has(versionKey(holder.objectId, holder.version))) continue;
					if (holder.state === "fetching") continue;
					if (holder.since > at - options.reportGraceMs) {
						earliestDeferred = Math.min(earliestDeferred, holder.since + options.reportGraceMs);
						continue;
					}
					release.push(holder);
				}
			};
			if (sticky !== undefined) {
				const reported = new Map<string, { readonly diskId: string; readonly version: string }>();
				for (const disk of sticky) {
					for (const held of disk.versions) {
						reported.set(versionKey(disk.diskId, held.version), { diskId: disk.diskId, version: held.version });
					}
				}
				const mine = current.filter((holder) => holder.kind === "sticky");
				const known = new Map(mine.map((holder) => [versionKey(holder.objectId, holder.version), holder]));
				// Whether the host may hold an account's data: a shared host any account's, an account's own host only its own.
				const mayHold = async (accountId: string) => {
					const host = await reporterHost();
					return (
						host !== undefined &&
						host.state !== "revoked" &&
						(host.accountId === undefined || host.accountId === accountId)
					);
				};
				for (const [key, { diskId, version }] of reported) {
					const holder = known.get(key);
					if (holder !== undefined && holder.state !== "fetching") continue;
					// Only a version the catalogue has (one it never recorded, or forgot, isn't a copy of anything), of an
					// account whose data the host may have.
					const recorded = await store.stickyDiskVersions.get(version);
					if (recorded === undefined || recorded.diskId !== diskId || !(await mayHold(recorded.accountId))) continue;
					if (holder !== undefined) release.push(holder);
					hold.push({
						id: diskHolderId("sticky", diskId, version, hostId),
						kind: "sticky",
						objectId: diskId,
						version,
						hostId,
						state: "held",
						since: at,
					});
				}
				letGo(mine, new Set(reported.keys()));
			}
			if (rootfs !== undefined) {
				// Only what is shaped as a root filesystem: its key, its one version and a map digest. It is no account's
				// record, so a host can't claim another pool's: holders are offered only to their own pool's hosts.
				const reported = new Map<
					string,
					{ readonly objectId: string; readonly mapDigest: string; readonly pool?: string }
				>();
				for (const object of rootfs) {
					if (!ROOTFS_KEY.test(object.objectId)) continue;
					for (const held of object.versions) {
						if (held.version !== ROOTFS_VERSION || !MAP_DIGEST.test(held.mapDigest)) continue;
						reported.set(versionKey(object.objectId, held.version), {
							objectId: object.objectId,
							mapDigest: held.mapDigest,
							...(held.pool === undefined ? {} : { pool: held.pool }),
						});
					}
				}
				const mine = current.filter((holder) => holder.kind === "rootfs");
				const known = new Map(mine.map((holder) => [versionKey(holder.objectId, holder.version), holder]));
				const reporter = reported.size === 0 ? undefined : await reporterHost();
				const hostPool = reporter?.state === "revoked" ? undefined : reporter?.poolId;
				for (const [key, { objectId, mapDigest, pool }] of reported) {
					const holder = known.get(key);
					// The pool the copy was made in, as its host stamped it when it built it or began fetching it, whenever
					// it reports it (its map may be made long after). One with no stamp (made before stamps) is its host's
					// pool's only while the host has never moved pools; else it is no pool's, and not recorded.
					const poolId = pool ?? (reporter?.poolSince === undefined ? hostPool : undefined);
					if (poolId === undefined) continue;
					// Unchanged. A copy made again, or in another pool, even with the same bytes, replaces it.
					if (holder?.state === "held" && holder.mapDigest === mapDigest && holder.poolId === poolId) continue;
					if (holder !== undefined) release.push(holder);
					hold.push({
						id: diskHolderId("rootfs", objectId, ROOTFS_VERSION, hostId),
						kind: "rootfs",
						objectId,
						version: ROOTFS_VERSION,
						hostId,
						state: "held",
						since: at,
						mapDigest,
						poolId,
					});
				}
				letGo(mine, new Set(reported.keys()));
			}
			if (template !== undefined) {
				// Only what is shaped as a template snapshot: its ID, its one version and a map digest. A copy of a snapshot
				// the catalogue no longer has, or has thrown away, is recorded too, so its bytes are deleted from its host
				// (`TemplateService`); one of an account whose data the host may not have isn't.
				const reported = new Map<
					string,
					{ readonly objectId: string; readonly version: ObjectHoldingsReport[number]["versions"][number] }
				>();
				for (const object of template) {
					if (!TEMPLATE_SNAPSHOT_ID.test(object.objectId)) continue;
					for (const held of object.versions) {
						if (held.version !== TEMPLATE_VERSION || !MAP_DIGEST.test(held.mapDigest)) continue;
						reported.set(versionKey(object.objectId, held.version), { objectId: object.objectId, version: held });
					}
				}
				const mine = current.filter((holder) => holder.kind === "template");
				const known = new Map(mine.map((holder) => [versionKey(holder.objectId, holder.version), holder]));
				const reporter = reported.size === 0 ? undefined : await reporterHost();
				const hostPool = reporter?.state === "revoked" ? undefined : reporter?.poolId;
				for (const [key, { objectId, version: held }] of reported) {
					const holder = known.get(key);
					// The pool the copy was made in, as for a root filesystem.
					const poolId = held.pool ?? (reporter?.poolSince === undefined ? hostPool : undefined);
					if (poolId === undefined || reporter === undefined || reporter.state === "revoked") continue;
					const runtime = held.runtime === undefined || held.runtime === "" ? undefined : held.runtime;
					if (
						holder?.state === "held" &&
						holder.mapDigest === held.mapDigest &&
						holder.poolId === poolId &&
						holder.runtime === runtime &&
						JSON.stringify(holder.cpu) === JSON.stringify(held.cpu)
					) {
						continue;
					}
					const entry = await store.templateSnapshots.get(objectId);
					if (entry !== undefined && reporter.accountId !== undefined && reporter.accountId !== entry.accountId)
						continue;
					if (holder !== undefined) release.push(holder);
					hold.push({
						id: diskHolderId("template", objectId, TEMPLATE_VERSION, hostId),
						kind: "template",
						objectId,
						version: TEMPLATE_VERSION,
						hostId,
						state: "held",
						since: at,
						mapDigest: held.mapDigest,
						poolId,
						...(held.cpu === undefined ? {} : { cpu: { ...held.cpu } }),
						...(runtime === undefined ? {} : { runtime }),
					});
				}
				letGo(mine, new Set(reported.keys()));
			}
			if (snapshot !== undefined) {
				// Only a version of a saved snapshot the catalogue has, of an account whose data the host may have.
				const reported = new Map<
					string,
					{
						readonly objectId: string;
						readonly version: string;
						readonly mapDigest: string;
						readonly copy: boolean;
					}
				>();
				for (const object of snapshot) {
					if (!SNAPSHOT_ID.test(object.objectId)) continue;
					for (const held of object.versions) {
						if (!snapshotVersion(held.version) || !MAP_DIGEST.test(held.mapDigest)) continue;
						reported.set(versionKey(object.objectId, held.version), {
							objectId: object.objectId,
							version: held.version,
							mapDigest: held.mapDigest,
							copy: held.copy === true,
						});
					}
				}
				const mine = current.filter((holder) => holder.kind === "snapshot");
				const known = new Map(mine.map((holder) => [versionKey(holder.objectId, holder.version), holder]));
				const reporter = reported.size === 0 ? undefined : await reporterHost();
				const records = new Map<string, { readonly record: StoredSnapshot; readonly ref: string } | undefined>();
				const others = new Map<string, readonly StoredDiskHolder[]>();
				const holdersOf = async (objectId: string) => {
					let list = others.get(objectId);
					if (list === undefined) {
						list = (await store.diskHolders.list({ objectId })).filter((each) => each.kind === "snapshot");
						others.set(objectId, list);
					}
					return list;
				};
				for (const [key, { objectId, version, mapDigest, copy }] of reported) {
					const holder = known.get(key);
					if (holder?.state === "held" && holder.mapDigest === mapDigest) continue;
					if (reporter === undefined || reporter.state === "revoked") continue;
					// By a ref naming this host (it saved it) or another of its holders (this is a copy).
					if (!records.has(objectId)) {
						records.set(objectId, await savedSnapshot(objectId, await holdersOf(objectId), hostId));
					}
					const found = records.get(objectId);
					if (found === undefined) {
						unstable = true;
						// A snapshot the catalogue has no record of at all, by any ref it could be found by, is deleted from the
						// host: at once for a copy, after SNAPSHOT_ORPHAN_GRACE_MS for one the host saved, as its save may be under
						// way (its record has its ref once the save is answered). A row in `deleting` keeps when it was found so,
						// and when it was last told, so it is told again a grace later while it reports it.
						if (await anyRecord(objectId, await holdersOf(objectId), hostId)) continue;
						const marked = holder?.state === "deleting" ? holder : undefined;
						const due = marked === undefined ? copy : marked.since <= at - SNAPSHOT_ORPHAN_GRACE_MS;
						if (marked !== undefined && !due) {
							earliestDeferred = Math.min(earliestDeferred, marked.since + SNAPSHOT_ORPHAN_GRACE_MS);
							continue;
						}
						if (holder !== undefined) release.push(holder);
						hold.push({
							id: diskHolderId("snapshot", objectId, version, hostId),
							kind: "snapshot",
							objectId,
							version,
							hostId,
							state: "deleting",
							since: at,
						});
						earliestDeferred = Math.min(earliestDeferred, at + SNAPSHOT_ORPHAN_GRACE_MS);
						if (due) orphans.add(objectId);
						continue;
					}
					if (reporter.accountId !== undefined && reporter.accountId !== found.record.accountId) continue;
					if (version === "disk" && holder?.state !== "held") nowHeld.add(found.ref);
					if (holder !== undefined) release.push(holder);
					hold.push({
						id: diskHolderId("snapshot", objectId, version, hostId),
						kind: "snapshot",
						objectId,
						version,
						hostId,
						state: "held",
						since: at,
						mapDigest,
						ref: found.ref,
					});
				}
				letGo(mine, new Set(reported.keys()));
			}
			if (fetches !== undefined) {
				earliestDeferred = Math.min(
					earliestDeferred,
					await fetching(hostId, at, fetches, current, { hold, release }, reporterHost),
				);
			}
			const changed = hold.length > 0 || release.length > 0;
			if (changed) await store.diskHolderWrites.reconcile(hostId, at, { hold, release });
			for (const objectId of orphans) await options.deleteSnapshotCopy?.(hostId, objectId).catch(() => undefined);
			for (const ref of nowHeld) snapshotHeld(ref);
			if (unstable || orphans.size > 0) lastApplied.delete(hostId);
			else lastApplied.set(hostId, { fingerprint, retryAt: Math.min(at + HOLDINGS_RECONCILE_MS, earliestDeferred) });
			return changed;
		},
	};
}
