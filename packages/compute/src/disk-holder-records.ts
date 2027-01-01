/**
 * Holders recorded, listed and forgotten one object at a time, apart from what hosts report: a version just committed or
 * about to be fetched, an object deleted, and the sweep of holders whose version or host is gone. A host whose holders
 * change here has its last report forgotten (`disk-holdings.ts`), so its next is reconciled.
 */
import type { DiskHoldings } from "./disk-holdings.ts";
import { versionKey } from "./disk-objects.ts";
import type { DiskKind } from "./grants.ts";
import { pagesOf } from "./paging.ts";
import { type ComputeStore, diskHolderId, replaceRecord, type StoredDiskHolder, type StoredHost } from "./store.ts";

/** How many holders the sweep reads at a time, and the most snapshots it then asks after in one statement. */
const HOLDERS_PAGE = 500;

export interface DiskHolderRecordsOptions {
	readonly store: Pick<ComputeStore, "diskHolders" | "snapshotRefCounts" | "stickyDiskVersions">;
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
	 * reports it (`recordHoldings`). Nothing when it holds it already.
	 *
	 * Answers how to take that back, should the host not be told after all: what this wrote alone, and only while nothing
	 * was written over it (a report may have said the host holds it by then). A fetch recorded there before is so again, as
	 * the host may still be making it. That answers whether no holder is left there.
	 */
	recordSnapshotFetch(objectId: string, version: string, hostId: string, ref: string): Promise<() => Promise<boolean>>;
	/** The holders of an object's versions, by version. */
	holdersOf(kind: DiskKind, objectId: string): Promise<Map<string, StoredDiskHolder[]>>;
	/** Forgets every holder of an object, or of one of its versions. */
	forget(kind: DiskKind, objectId: string, version?: string): Promise<void>;
	/**
	 * Forgets holders of sticky versions the catalogue no longer has (a forgotten version, a deleted disk's) and holders,
	 * of any kind, on revoked hosts, each older than `reportGraceMs` at `at`. `versions` are the sticky versions there are
	 * (`versionKey`), from a caller that has read them since `at`.
	 */
	sweep(at: number, versions?: ReadonlySet<string>): Promise<void>;
}

export function createDiskHolderRecords(options: DiskHolderRecordsOptions): DiskHolderRecords {
	const { store, now, forgetHost } = options;

	return {
		async recordSnapshotFetch(objectId, version, hostId, ref) {
			const id = diskHolderId("snapshot", objectId, version, hostId);
			let since = now();
			let before: StoredDiskHolder | undefined;
			const recorded = await replaceRecord<StoredDiskHolder>(
				store.diskHolders,
				id,
				"The snapshot's copies",
				(existing) => {
					before = existing;
					// Never as another's record of the same moment: taken back, each is told from the other by it.
					since = Math.max(now(), (existing?.since ?? 0) + 1);
					return existing?.state === "held"
						? existing
						: { id, kind: "snapshot", objectId, version, hostId, state: "fetching", since, ref };
				},
			);
			if (recorded.state === "held") return async () => false;
			forgetHost(hostId);
			const asWritten = (latest: StoredDiskHolder) => latest.state === "fetching" && latest.since === since;
			return async () => {
				if (before === undefined) await store.diskHolders.deleteIf(id, asWritten);
				else await store.diskHolders.update(id, (latest) => (asWritten(latest) ? before : undefined));
				forgetHost(hostId);
				return (await store.diskHolders.get(id)) === undefined;
			};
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

		async sweep(at, known) {
			let revoked: ReadonlySet<string> | undefined;
			let versions = known;
			for await (const page of pagesOf(store.diskHolders, undefined, { limit: HOLDERS_PAGE })) {
				const holders = page.filter((holder) => holder.since <= at - options.reportGraceMs);
				if (holders.length === 0) continue;
				revoked ??= new Set((await options.hosts()).filter((host) => host.state === "revoked").map((host) => host.id));
				if (versions === undefined && holders.some((holder) => holder.kind === "sticky")) {
					const recorded = new Set<string>();
					for await (const some of pagesOf(store.stickyDiskVersions, undefined, { limit: HOLDERS_PAGE })) {
						for (const { diskId, id } of some) recorded.add(versionKey(diskId, id));
					}
					versions = recorded;
				}
				// A saved snapshot's holder must still have its record (by its ref): forgotten, the host's next report finds the
				// copy unknown and has it deleted. However its record went, its copies go.
				const copied = holders.flatMap((holder) =>
					holder.kind === "snapshot" && holder.state !== "deleting" ? (holder.ref ?? []) : [],
				);
				const records = await store.snapshotRefCounts(copied);
				for (const holder of holders) {
					// A sticky holder's version must still be in the catalogue; a root filesystem or template snapshot has no
					// record here to check.
					let recorded =
						holder.kind !== "sticky" || versions?.has(versionKey(holder.objectId, holder.version)) === true;
					if (holder.kind === "snapshot" && holder.state !== "deleting") recorded = records.has(holder.ref ?? "");
					if (recorded && !revoked.has(holder.hostId)) continue;
					await store.diskHolders.delete(holder.id);
					forgetHost(holder.hostId);
				}
			}
		},
	};
}
