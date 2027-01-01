/**
 * What snapshots take on their hosts: each one's size, with the files it shares counted once, and whether a host has
 * room for another of an account's saves.
 */
import { KantelError } from "@kantel/contracts";
import type { SharedSnapshotBytes, TakenSnapshot } from "./backend.ts";
import type { SnapshotBytes, SnapshotBytesOptions } from "./snapshot-bytes.ts";
import { reportsOwn, takenHere } from "./snapshot-refs.ts";
import type { StoredSnapshot } from "./store.ts";

/** A byte count for a message: in GiB to one decimal place, or MiB below 1 GiB. */
function bytesText(bytes: number): string {
	const gib = bytes / 2 ** 30;
	return gib >= 1 ? `${gib.toFixed(1)} GiB` : `${Math.round(bytes / 2 ** 20)} MiB`;
}

/** A snapshot's size as its host measures it (`ComputeService.recordSnapshotSizes`), by its ref. */
export interface SnapshotSizeReport {
	readonly ref: string;
	/** All its files take, shared ones included. */
	readonly sizeBytes: number;
	/** What of that is in files no other snapshot holds; absent from a host that doesn't say. */
	readonly uniqueBytes?: number;
}

/**
 * Each ref's size with every shared file counted once (`ComputeService.recordSnapshotSizes`, and a keep's answer): its
 * own bytes (`unique`), and each group of shared files (`shared`) for one of its holders, chosen by the records: a ref
 * an API-saved record has first (a kept copy keeps its files once its automatic source expires; a manual take, which a
 * host keeps as saved, is automatic here), then the one recorded first, then by ref. A group none of whose holders has
 * a record counts for none of them.
 */
export function attributeSnapshotBytes(
	records: readonly Pick<StoredSnapshot, "ref" | "kind" | "createdAt" | "state">[],
	unique: ReadonlyMap<string, number>,
	shared: readonly SharedSnapshotBytes[],
): Map<string, number> {
	const saved = new Set<string>();
	const first = new Map<string, number>();
	for (const record of records) {
		if (record.ref === undefined || record.state === "deleting") continue;
		if (record.kind === "saved") saved.add(record.ref);
		first.set(record.ref, Math.min(first.get(record.ref) ?? Number.POSITIVE_INFINITY, record.createdAt));
	}
	const sizes = new Map(unique);
	for (const group of shared) {
		const [keeper] = group.refs
			.filter((ref) => first.has(ref))
			.sort(
				(a, b) =>
					Number(saved.has(b)) - Number(saved.has(a)) ||
					(first.get(a) ?? 0) - (first.get(b) ?? 0) ||
					a.localeCompare(b),
			);
		if (keeper !== undefined) sizes.set(keeper, (sizes.get(keeper) ?? 0) + group.bytes);
	}
	return sizes;
}

/** What an account whose saved snapshots on a host leave no room for more is told: `own` is the one refused. */
export const noRoomFor = (on: string, limit: number, total: number, own: number): KantelError =>
	new KantelError(
		"exhausted",
		`The account may keep ${bytesText(limit)} of saved snapshots on ${on}, and has ${bytesText(total)}` +
			(own > 0 ? `; this one is ${bytesText(own)}` : "") +
			". Delete saved snapshots you no longer need, and try again.",
	);

/** A save's full size, its shared files included, which a host's limit counts it at (`fullSizeBytes`). */
export const fullSize = (record: Pick<StoredSnapshot, "fullSizeBytes" | "sizeBytes">): number =>
	record.fullSizeBytes ?? record.sizeBytes ?? 0;

export interface SnapshotSizes {
	keptSize(kept: TakenSnapshot, replacing: StoredSnapshot | undefined): Promise<number>;
	savedRefsOn(
		hostId: string,
		saved: readonly StoredSnapshot[],
		sizeOf?: (record: StoredSnapshot) => number,
	): Promise<Map<string, number>>;
	savedBytesOver(
		accountId: string,
		hostId: string | undefined,
		replacing: StoredSnapshot | undefined,
		adding?: StoredSnapshot,
	): Promise<KantelError | undefined>;
	/** Takes the sizes a host measured (`ComputeService.recordSnapshotSizes`). */
	recordSnapshotSizes(
		hostId: string,
		sizes: readonly SnapshotSizeReport[],
		shared?: readonly SharedSnapshotBytes[],
	): Promise<void>;
}

export function createSnapshotSizes(
	options: Pick<SnapshotBytesOptions, "store" | "backend" | "now"> & Pick<SnapshotBytes, "hostOfSnapshot">,
): SnapshotSizes {
	const { store, backend, now, hostOfSnapshot } = options;

	/**
	 * A save's new bytes' size (a kept copy, `keepSnapshot`, or a live save's `takeSnapshot`) as a refresh will count it
	 * (`attributeSnapshotBytes`): its own bytes, and each group of files it shares for the holder the records choose,
	 * itself included as a saved record made now. A backend that doesn't say how its files are shared answers its size
	 * alone.
	 */
	async function keptSize(kept: TakenSnapshot, replacing: StoredSnapshot | undefined): Promise<number> {
		if (kept.uniqueBytes === undefined) return kept.sizeBytes;
		const shared = kept.shared ?? [];
		const others = [...new Set(shared.flatMap((group) => group.refs))].filter((ref) => ref !== kept.ref);
		const sharing = await store.snapshots.list(undefined, { ref: others });
		const records: Pick<StoredSnapshot, "ref" | "kind" | "createdAt" | "state">[] = [
			{ ref: kept.ref, kind: "saved", createdAt: now(), state: "ready" },
			// Not the save it replaces, which goes once this one is put: its files are this one's to keep. Nor another save
			// still being admitted (`creating`, `admitSave`): refused, it would take its files with it uncounted, so this one
			// counts them too until a refresh says which keeps them.
			...sharing.filter((record) => record.id !== replacing?.id && record.state !== "creating"),
		];
		return attributeSnapshotBytes(records, new Map([[kept.ref, kept.uniqueBytes]]), shared).get(kept.ref) ?? 0;
	}

	/**
	 * The refs of `hostId` that saved records of `saved` hold, each with its size by `sizeOf`; records of the same ref (a
	 * save that shares its source's) count once. A record being deleted holds nothing.
	 */
	async function savedRefsOn(
		hostId: string,
		saved: readonly StoredSnapshot[],
		sizeOf: (record: StoredSnapshot) => number = (record) => record.sizeBytes ?? 0,
	): Promise<Map<string, number>> {
		const held = new Map<string, number>();
		for (const record of saved) {
			if (record.kind !== "saved" || record.state === "deleting" || record.ref === undefined) continue;
			if ((await hostOfSnapshot(record)) !== hostId) continue;
			held.set(record.ref, Math.max(held.get(record.ref) ?? 0, sizeOf(record)));
		}
		return held;
	}

	/**
	 * `saved` with a full size for each live save on `hostId` recorded before full sizes were (`fullSizeBytes`), whose
	 * `sizeBytes` may count files it shares for another holder only: read from the host now (`snapshotSizes`, as the
	 * refresh reads it) and written back. A host that doesn't measure its snapshots never attributed their sizes, which
	 * stand. A host that can't answer refuses the save, `unavailable`, rather than count less than the saves keep.
	 */
	async function withFullSizes(hostId: string, saved: readonly StoredSnapshot[]): Promise<readonly StoredSnapshot[]> {
		const legacy: StoredSnapshot[] = [];
		for (const record of saved) {
			if (record.fullSizeBytes !== undefined || record.state === "deleting" || record.ref === undefined) continue;
			if ((await hostOfSnapshot(record)) === hostId) legacy.push(record);
		}
		if (legacy.length === 0) return saved;
		let sizes: ReadonlyMap<string, number> | undefined;
		try {
			sizes = await backend.snapshotSizes(hostId);
		} catch {
			throw new KantelError(
				"unavailable",
				"The host couldn't say how much its saved snapshots take, which its limit on saved snapshots needs. Try again once it's back.",
			);
		}
		if (sizes === undefined) return saved;
		const filled = new Map<string, StoredSnapshot>();
		for (const record of legacy) {
			const fullSizeBytes = record.ref === undefined ? undefined : sizes.get(record.ref);
			if (fullSizeBytes === undefined) continue;
			filled.set(record.id, { ...record, fullSizeBytes });
			await store.snapshots
				.update(record.id, (current) =>
					current.ref === record.ref && current.fullSizeBytes === undefined ? { ...current, fullSizeBytes } : undefined,
				)
				.catch(() => undefined);
		}
		return saved.map((record) => filled.get(record.id) ?? record);
	}

	/**
	 * The `exhausted` error when an account's saved snapshots on a host are past the host's limit
	 * (`Host.savedSnapshotBytesLimit`), or undefined when they aren't or it sets none. Each saved snapshot counts at its
	 * full size (`fullSizeBytes`), the files it shares with others included: copies that share files count apart, so the
	 * total is never less than what they keep, however they share. Records of the same ref (a save that shares its
	 * source's) count once. A save being deleted counts nothing, nor does `replacing`, the save a new one replaces;
	 * others still `creating` count, as they may yet be let through.
	 *
	 * Copies kept there of snapshots saved on other hosts don't count, so none keeps an account from saving: saves and
	 * copies together may come to twice the limit, as a copy is made only where both fit (`readUsage`). Copies aren't let
	 * go to make room, as a create may be about to read one: a host doesn't hold a snapshot's delete for it.
	 *
	 * `adding`: a save's own record, stored already (`creating`, `admitSave`). Without one (a live save about to take
	 * its bytes), the limit reached already refuses.
	 */
	async function savedBytesOver(
		accountId: string,
		hostId: string | undefined,
		replacing: StoredSnapshot | undefined,
		adding?: StoredSnapshot,
	): Promise<KantelError | undefined> {
		if (hostId === undefined) return undefined;
		const limit = (await store.hosts.get(hostId))?.savedSnapshotBytesLimit;
		if (limit === undefined) return undefined;
		const records = await withFullSizes(
			hostId,
			(await store.snapshots.list({ accountId, kind: "saved" })).filter(
				(saved) => saved.id !== replacing?.id && saved.id !== adding?.id,
			),
		);
		const held = await savedRefsOn(hostId, records, fullSize);
		let total = 0;
		for (const size of held.values()) total += size;
		const own = adding?.ref === undefined || held.has(adding.ref) ? 0 : fullSize(adding);
		if (adding === undefined ? total < limit : total + own <= limit) return undefined;
		return noRoomFor("this host", limit, total, own);
	}

	async function recordSnapshotSizes(
		hostId: string,
		sizes: readonly SnapshotSizeReport[],
		shared: readonly SharedSnapshotBytes[] = [],
	): Promise<void> {
		const own = (ref: unknown): ref is string => typeof ref === "string" && reportsOwn(hostId, ref);
		const whole = (value: unknown): value is number =>
			typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
		const reported = new Map<string, number>();
		const unique = new Map<string, number>();
		for (const { ref, sizeBytes, uniqueBytes } of sizes) {
			if (!own(ref) || !whole(sizeBytes)) continue;
			reported.set(ref, sizeBytes);
			if (whole(uniqueBytes)) unique.set(ref, uniqueBytes);
		}
		if (reported.size === 0) return;
		const full = new Map(reported);
		// Look up only the reported refs via the snapshots_by_ref index in chunks under Cloudflare's 100-param cap.
		const sizeRefs = [...reported.keys()];
		const records: (StoredSnapshot & { readonly ref: string })[] = [];
		for (let from = 0; from < sizeRefs.length; from += 80) {
			const chunk = sizeRefs.slice(from, from + 80);
			for (const snapshot of await store.snapshots.list(undefined, { ref: chunk })) {
				if (takenHere(hostId, snapshot)) records.push(snapshot);
			}
		}
		// Each snapshot whose host says what is its own (a microVM's; an isolate's says nothing): its shared files counted
		// once, by this plane's records. One that doesn't say keeps the size it was reported with.
		if (unique.size > 0) {
			const groups = shared.filter(
				(group) => whole(group.bytes) && group.refs.every((ref) => own(ref) && unique.has(ref)),
			);
			const attributed = attributeSnapshotBytes(records, unique, groups);
			for (const ref of unique.keys()) reported.set(ref, attributed.get(ref) ?? 0);
		}
		for (const snapshot of records) {
			const sizeBytes = reported.get(snapshot.ref);
			// All its files, shared ones included: what a host's limit on saved bytes counts it at.
			const fullSizeBytes = full.get(snapshot.ref);
			if (sizeBytes === undefined || fullSizeBytes === undefined) continue;
			if (snapshot.sizeBytes === sizeBytes && snapshot.fullSizeBytes === fullSizeBytes) continue;
			const { ref } = snapshot;
			await store.snapshots.update(snapshot.id, (current) =>
				current.ref === ref && (current.sizeBytes !== sizeBytes || current.fullSizeBytes !== fullSizeBytes)
					? { ...current, sizeBytes, fullSizeBytes }
					: undefined,
			);
		}
	}

	return { keptSize, savedRefsOn, savedBytesOver, recordSnapshotSizes };
}
