/**
 * Holders recorded, listed and forgotten one object at a time, apart from what hosts report: a version just committed or
 * about to be fetched, an object deleted, and the sweep of holders whose version or host is gone. A host whose holders
 * change here has its last report forgotten (`disk-holdings.ts`), so its next is reconciled.
 */
import { KantelError } from "@kantel/contracts";
import { pagesOf } from "../paging.ts";
import {
	type ComputeStore,
	type DiskAsk,
	diskHolderId,
	replaceRecord,
	type StoredDiskHolder,
	type StoredHost,
} from "../store.ts";
import { randomId } from "../util.ts";
import { type DiskHoldings, type DiskHoldingsOptions, goneAlready } from "./disk-holdings.ts";
import { versionKey } from "./disk-objects.ts";
import type { DiskKind } from "./grants.ts";

/** How many holders the sweep reads at a time, and the most snapshots it then asks after in one statement. */
const HOLDERS_PAGE = 500;

/** How many asks for one copy its holder keeps apart. */
const ASKS_KEPT = 20;

/** Stands for asks not known apart: those a holder doesn't say, and those before the latest it keeps. None takes it back. */
const EARLIER = "earlier";

const asksOf = (holder: StoredDiskHolder): readonly DiskAsk[] =>
	holder.state === "fetching" ? (holder.asks ?? [{ id: EARLIER, at: holder.since }]) : [];

/** A holder as it is with these asks, of which there is one at least. */
function askedBy({ asks: _, ...holder }: StoredDiskHolder, asks: readonly DiskAsk[]): StoredDiskHolder {
	const before = asks.slice(0, -ASKS_KEPT).at(-1);
	const kept = [...(before === undefined ? [] : [{ id: EARLIER, at: before.at }]), ...asks.slice(-ASKS_KEPT)];
	const told = kept.some(({ id }) => id !== EARLIER);
	return { ...holder, since: kept.at(-1)?.at ?? holder.since, ...(told ? { asks: kept } : {}) };
}

export interface DiskHolderRecordsOptions {
	readonly store: Pick<ComputeStore, "diskHolders" | "snapshotRefCounts" | "stickyDiskVersions">;
	readonly now: () => number;
	/** Every host the compute plane knows, revoked ones too, with its state and pool. */
	readonly hosts: () => Promise<readonly StoredHost[]>;
	/** How long before a report a holder must have been recorded for the report to say the host doesn't hold it. */
	readonly reportGraceMs: number;
	readonly forgetHost: DiskHoldings["forgetHost"];
	readonly deleteSnapshotCopy?: DiskHoldingsOptions["deleteSnapshotCopy"];
}

export interface DiskHolderRecords {
	/** A version just committed on `hostId`: the host it was made on holds it. */
	recordCommit(kind: DiskKind, objectId: string, version: string, hostId: string): Promise<void>;
	/**
	 * `hostId` is to be told to fetch a saved snapshot's version, a copy of `ref`: it is `fetching` there until its
	 * reports say it holds it, or the snapshot is deleted, so deleting the snapshot reaches it at once. A fast path only:
	 * nothing depends on it, as a copy of a snapshot the catalogue has no record of is deleted from whichever host
	 * reports it (`recordHoldings`). Nothing when it holds it already. `conflict` where it owes that copy's deletion: the
	 * snapshot has gone since the fetch was decided.
	 *
	 * Answers how to take that back, should the host not be told after all: this ask alone, and only while it is still to
	 * be fetched (a report may have said the host holds it by then). Any other made before or since stays, as the host may
	 * be fetching it for that, until it is taken back too. That answers whether no holder is left there.
	 */
	recordSnapshotFetch(objectId: string, version: string, hostId: string, ref: string): Promise<() => Promise<boolean>>;
	/** The holders of an object's versions, by version. */
	holdersOf(kind: DiskKind, objectId: string): Promise<Map<string, StoredDiskHolder[]>>;
	/**
	 * Has hosts delete the copies these holders are of saved snapshots that have gone. Each holder goes once its host has
	 * deleted its copy, or has none; one whose host couldn't be told, or couldn't delete it, stays, `deleting`, for the
	 * sweep and its host's reports to try again. A host that fails one is asked for no more of them.
	 */
	deleteSnapshotCopies(copies: readonly StoredDiskHolder[]): Promise<void>;
	/** Forgets every holder of an object, or of one of its versions. */
	forget(kind: DiskKind, objectId: string, version?: string): Promise<void>;
	/**
	 * Forgets holders of sticky versions the catalogue no longer has (a forgotten version, a deleted disk's) and holders,
	 * of any kind, on revoked hosts, and has copies of saved snapshots that have gone deleted (`deleteSnapshotCopies`):
	 * each older than `reportGraceMs` at `at`. `versions` are the sticky versions there are (`versionKey`), from a caller
	 * that has read them since `at`.
	 */
	sweep(at: number, versions?: ReadonlySet<string>): Promise<void>;
}

export function createDiskHolderRecords(options: DiskHolderRecordsOptions): DiskHolderRecords {
	const { store, now, forgetHost } = options;

	async function deleteSnapshotCopies(copies: readonly StoredDiskHolder[]): Promise<void> {
		// One delete for each copy, whatever versions of it its host has.
		const byCopy = new Map(copies.map(({ hostId, objectId }) => [`${hostId}/${objectId}`, { hostId, objectId }]));
		const failing = new Set<string>();
		for (const { hostId, objectId } of byCopy.values()) {
			const holders = copies.filter((holder) => holder.hostId === hostId && holder.objectId === objectId);
			if (!failing.has(hostId)) {
				await options.deleteSnapshotCopy?.(hostId, objectId).catch((error: unknown) => {
					if (!goneAlready(error)) failing.add(hostId);
				});
			}
			for (const { id, ref } of holders) {
				if (!failing.has(hostId)) await store.diskHolders.delete(id);
				else {
					await store.diskHolders.update(id, (latest) =>
						latest.state === "deleting" || latest.ref !== ref
							? undefined
							: { ...latest, state: "deleting", since: now() },
					);
				}
			}
			forgetHost(hostId);
		}
	}

	return {
		deleteSnapshotCopies,

		async recordSnapshotFetch(objectId, version, hostId, ref) {
			const id = diskHolderId("snapshot", objectId, version, hostId);
			const ask: DiskAsk = { id: randomId("ask"), at: now() };
			const recorded = await replaceRecord<StoredDiskHolder>(
				store.diskHolders,
				id,
				"The snapshot's copies",
				(existing) => {
					if (existing?.state === "deleting" && existing.ref !== undefined) {
						throw new KantelError("conflict", "The snapshot was deleted while it was being used");
					}
					if (existing?.state === "held") return existing;
					const asked = {
						id,
						kind: "snapshot",
						objectId,
						version,
						hostId,
						state: "fetching",
						since: ask.at,
						ref,
					} as const;
					return askedBy(asked, [...(existing === undefined ? [] : asksOf(existing)), ask]);
				},
			);
			if (recorded.state === "held") return async () => false;
			forgetHost(hostId);
			const others = (latest: StoredDiskHolder) => asksOf(latest).filter(({ id }) => id !== ask.id);
			const standing = (latest: StoredDiskHolder) => asksOf(latest).some(({ id }) => id === ask.id);
			return async () => {
				// Whether it is the only ask may change between the two, so until one of them has taken it out.
				let left: StoredDiskHolder | undefined;
				do {
					await store.diskHolders.deleteIf(id, (latest) => standing(latest) && others(latest).length === 0);
					await store.diskHolders.update(id, (latest) =>
						standing(latest) && others(latest).length > 0 ? askedBy(latest, others(latest)) : undefined,
					);
					left = await store.diskHolders.get(id);
				} while (left !== undefined && standing(left));
				forgetHost(hostId);
				return left === undefined;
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
				// A saved snapshot's copy must still have its record (by its ref), or its deletion is owed, however that went. One
				// found with no record and no ref (`orphanOutcome`) is its host's reports' to settle: its save may be under way.
				const copied = holders.flatMap((holder) =>
					holder.kind === "snapshot" && holder.state !== "deleting" ? (holder.ref ?? []) : [],
				);
				const records = await store.snapshotRefCounts(copied);
				const owed: StoredDiskHolder[] = [];
				for (const holder of holders) {
					// A sticky holder's version must still be in the catalogue; a root filesystem or template snapshot has no
					// record here to check.
					let recorded =
						holder.kind !== "sticky" || versions?.has(versionKey(holder.objectId, holder.version)) === true;
					if (holder.kind === "snapshot") {
						recorded = holder.state === "deleting" ? holder.ref === undefined : records.has(holder.ref ?? "");
					}
					if (revoked.has(holder.hostId)) recorded = false;
					else if (!recorded && holder.kind === "snapshot" && holder.ref !== undefined) {
						owed.push(holder);
						continue;
					}
					if (recorded) continue;
					await store.diskHolders.delete(holder.id);
					forgetHost(holder.hostId);
				}
				await deleteSnapshotCopies(owed);
			}
		},
	};
}
