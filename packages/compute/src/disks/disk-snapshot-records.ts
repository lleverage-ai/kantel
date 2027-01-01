/**
 * The catalogue's record of a saved snapshot a host names by its own ID, found by the refs it may be recorded by. Only
 * reads the store.
 */
import type { ComputeStore, StoredDiskHolder, StoredSnapshot } from "../store.ts";

export interface DiskSnapshotRecords {
	/**
	 * The saved snapshot a host's snapshot ID is: the one whose ref is the ID alone (a saved snapshot's, unique across
	 * hosts), else one with a ref naming `hostId` (the host reporting it, which saved it) and the ID, else the ref its
	 * holders were recorded with, else a ref naming one of them. With the host it was taken on (its ref's, or its record's
	 * for a ref naming none), whose pool it is in when it records none (taken before pools). Undefined when the catalogue
	 * has none ready. An older host's snapshot ID is its own choice, so two refs may share one: each copy is held as the
	 * ref it was recorded with. `beingSaved` has one still being let through found too: its host may say it holds it, and
	 * nothing more of it, before its record is ready.
	 */
	savedSnapshot(
		objectId: string,
		holders: readonly StoredDiskHolder[],
		hostId: string,
		beingSaved?: "being saved",
	): Promise<{ readonly record: StoredSnapshot; readonly hostId?: string; readonly ref: string } | undefined>;
	/**
	 * Whether the catalogue has any record, of any kind or state, of a host's snapshot ID, by the refs `savedSnapshot`
	 * looks for: an automatic snapshot's bytes are a saved snapshot on its host too, and one being deleted is the
	 * delete's to remove.
	 */
	anyRecord(objectId: string, holders: readonly StoredDiskHolder[], hostId: string): Promise<boolean>;
}

export function createDiskSnapshotRecords(options: {
	readonly store: Pick<ComputeStore, "snapshots">;
}): DiskSnapshotRecords {
	const { store } = options;

	async function savedSnapshot(
		objectId: string,
		holders: readonly StoredDiskHolder[],
		hostId: string,
		beingSaved?: "being saved",
	): Promise<{ readonly record: StoredSnapshot; readonly hostId?: string; readonly ref: string } | undefined> {
		const states = beingSaved === undefined ? ["ready"] : ["ready", "creating"];
		for (const ref of recordRefs(objectId, holders, hostId)) {
			const [refHost, refId] = ref.includes("/") ? ref.split("/") : [undefined, ref];
			if (refId !== objectId) continue;
			for (const record of await store.snapshots.list({ ref })) {
				if (record.kind === "saved" && states.includes(record.state)) {
					const taken = refHost ?? record.hostId;
					return { record, ...(taken === undefined ? {} : { hostId: taken }), ref };
				}
			}
		}
		return undefined;
	}

	/** The refs a host's snapshot ID may be recorded by (`savedSnapshot`): the ID alone first, then those naming a host. */
	function recordRefs(objectId: string, holders: readonly StoredDiskHolder[], hostId: string): Set<string> {
		const refs = new Set<string>([objectId, `${hostId}/${objectId}`]);
		for (const holder of holders) if (holder.ref !== undefined) refs.add(holder.ref);
		for (const holder of holders) refs.add(`${holder.hostId}/${objectId}`);
		return refs;
	}

	async function anyRecord(objectId: string, holders: readonly StoredDiskHolder[], hostId: string): Promise<boolean> {
		for (const ref of recordRefs(objectId, holders, hostId)) {
			if ((await store.snapshots.list({ ref })).length > 0) return true;
		}
		return false;
	}

	return { savedSnapshot, anyRecord };
}
