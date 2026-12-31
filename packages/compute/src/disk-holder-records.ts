/**
 * Holders recorded, listed and forgotten one object at a time, apart from what hosts report: a version just committed or
 * about to be fetched, an object deleted, and the sweep of holders whose version or host is gone. A host whose holders
 * change here has its last report forgotten (`disk-holdings.ts`), so its next is reconciled.
 */
import type { DiskHoldings } from "./disk-holdings.ts";
import { versionKey } from "./disk-objects.ts";
import type { DiskKind } from "./grants.ts";
import { type ComputeStore, diskHolderId, type StoredDiskHolder, type StoredHost } from "./store.ts";

export interface DiskHolderRecordsOptions {
	readonly store: Pick<ComputeStore, "diskHolders" | "snapshots" | "stickyDiskVersions">;
	readonly now: () => number;
	/** Every host the compute plane knows, revoked ones too, with its state and pool. */
	readonly hosts: () => Promise<readonly StoredHost[]>;
	/** How long before a report a holder must have been recorded for the report to say the host doesn't hold it. */
	readonly reportGraceMs: number;
	readonly forgetHost: DiskHoldings["forgetHost"];
}

export interface DiskHolderRecords {
	/** A version just committed on `hostId`: the host it was made on holds it. */
	recordCommit(kind: DiskKind, objectId: string, version: string, hostId: string): Promise<void>;
	/**
	 * `hostId` is to be told to fetch a saved snapshot's version, a copy of `ref`: it is `fetching` there until its
	 * reports say it holds it, or the snapshot is deleted, so deleting the snapshot reaches it at once. A fast path only:
	 * nothing depends on it, as a copy of a snapshot the catalogue has no record of is deleted from whichever host
	 * reports it (`recordHoldings`). Nothing when it holds it already. Answers the holder's ID when it wrote one.
	 */
	recordSnapshotFetch(objectId: string, version: string, hostId: string, ref: string): Promise<string | undefined>;
	/** The holders of an object's versions, by version. */
	holdersOf(kind: DiskKind, objectId: string): Promise<Map<string, StoredDiskHolder[]>>;
	/** Forgets every holder of an object, or of one of its versions. */
	forget(kind: DiskKind, objectId: string, version?: string): Promise<void>;
	/**
	 * Forgets holders of sticky versions the catalogue no longer has (a forgotten version, a deleted disk's) and holders,
	 * of any kind, on revoked hosts, each older than `reportGraceMs` at `at`.
	 */
	sweep(at: number): Promise<void>;
}

export function createDiskHolderRecords(options: DiskHolderRecordsOptions): DiskHolderRecords {
	const { store, now, forgetHost } = options;

	return {
		async recordSnapshotFetch(objectId, version, hostId, ref) {
			const id = diskHolderId("snapshot", objectId, version, hostId);
			if ((await store.diskHolders.get(id))?.state === "held") return undefined;
			await store.diskHolders.put({
				id,
				kind: "snapshot",
				objectId,
				version,
				hostId,
				state: "fetching",
				since: now(),
				ref,
			});
			forgetHost(hostId);
			return id;
		},
		async recordCommit(kind, objectId, version, hostId) {
			const holder: StoredDiskHolder = {
				id: diskHolderId(kind, objectId, version, hostId),
				kind,
				objectId,
				version,
				hostId,
				state: "held",
				since: now(),
			};
			await store.diskHolders.put(holder);
			forgetHost(hostId);
		},

		async holdersOf(kind, objectId) {
			const byVersion = new Map<string, StoredDiskHolder[]>();
			for (const holder of await store.diskHolders.list({ objectId })) {
				if (holder.kind !== kind) continue;
				byVersion.set(holder.version, [...(byVersion.get(holder.version) ?? []), holder]);
			}
			return byVersion;
		},

		async forget(kind, objectId, version) {
			for (const holder of await store.diskHolders.list({ objectId })) {
				if (holder.kind !== kind || (version !== undefined && holder.version !== version)) continue;
				await store.diskHolders.delete(holder.id);
				forgetHost(holder.hostId);
			}
		},

		async sweep(at) {
			const holders = (await store.diskHolders.list()).filter((holder) => holder.since <= at - options.reportGraceMs);
			if (holders.length === 0) return;
			const revoked = new Set(
				(await options.hosts()).filter((host) => host.state === "revoked").map((host) => host.id),
			);
			const versions = holders.some((holder) => holder.kind === "sticky")
				? new Set((await store.stickyDiskVersions.list()).map((version) => versionKey(version.diskId, version.id)))
				: new Set<string>();
			// A saved snapshot's holder must still have its record (by its ref): forgotten, the host's next report finds the
			// copy unknown and has it deleted. However its record went, its copies go.
			const refs = new Map<string, boolean>();
			const hasRecord = async (ref: string | undefined) => {
				if (ref === undefined) return false;
				let has = refs.get(ref);
				if (has === undefined) {
					has = (await store.snapshots.list({ ref })).length > 0;
					refs.set(ref, has);
				}
				return has;
			};
			for (const holder of holders) {
				// A sticky holder's version must still be in the catalogue; a root filesystem or template snapshot has no
				// record here to check.
				let recorded = holder.kind !== "sticky" || versions.has(versionKey(holder.objectId, holder.version));
				if (holder.kind === "snapshot" && holder.state !== "deleting") recorded = await hasRecord(holder.ref);
				if (recorded && !revoked.has(holder.hostId)) continue;
				await store.diskHolders.delete(holder.id);
				forgetHost(holder.hostId);
			}
		},
	};
}
