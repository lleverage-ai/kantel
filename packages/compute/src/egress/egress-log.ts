/**
 * Several sandboxes' egress logs read as one, newest first. Each is kept, and indexed, on its own, so a page takes from
 * each only as much as it may need, and looks through a bounded number of entries however few of them it wants.
 */
import { KantelError } from "@kantel/contracts";
import type { EgressEntryFilter, EgressReads, NewestCursor, StoredEgressEntry } from "../store.ts";

/** The most entries one page looks through for those it wants, or one read of what arrived. */
export const EGRESS_LOOKED_THROUGH = 1000;

/** Where an entry is: whose log, and its place there. */
interface Place extends NewestCursor {
	readonly sandboxId: string;
}

/** One sandbox's progress across a page's escalations: its own cursor, unread places already fetched, and exhaustion. */
interface SandboxCursor {
	readonly sandboxId: string;
	after: NewestCursor | undefined;
	buffered: Place[];
	done: boolean;
}

const newestFirst = (a: NewestCursor, b: NewestCursor): number => b.at - a.at || b.seq - a.seq;

/**
 * The next `take` places across `cursors` as one, newest first. Places fetched past the current window stay buffered on
 * each cursor for a later escalation, and exhausted cursors are never probed again.
 */
async function nextPlaces(
	reads: EgressReads,
	cursors: readonly SandboxCursor[],
	take: number,
): Promise<readonly Place[]> {
	const pool = (): Place[] => cursors.flatMap((cursor) => cursor.buffered).sort(newestFirst);
	const oldestOf = (list: readonly Place[]) => (list.length < take ? undefined : list[take - 1]);
	let candidates = pool();
	let oldest = oldestOf(candidates);
	const needMore = () =>
		cursors.filter(
			(cursor) =>
				!cursor.done && (oldest === undefined || cursor.after === undefined || newestFirst(cursor.after, oldest) < 0),
		);
	let open = needMore();
	let step = Math.ceil(take / Math.max(1, open.length));
	while (open.length > 0) {
		const found = await reads.places(
			open.map(({ sandboxId, after }) => ({ sandboxId, ...(after === undefined ? {} : { after }) })),
			step,
		);
		for (let index = 0; index < open.length; index++) {
			const cursor = open[index]!;
			const places = found[index] ?? [];
			for (const { at, seq } of places) cursor.buffered.push({ at, seq, sandboxId: cursor.sandboxId });
			const last = places.at(-1);
			if (last !== undefined) cursor.after = last;
			if (places.length < step) cursor.done = true;
		}
		candidates = pool();
		oldest = oldestOf(candidates);
		open = needMore();
		step = Math.min(take, step * 4);
	}
	const taken = candidates.slice(0, take);
	const cutoff = taken.at(-1);
	if (cutoff === undefined) return taken;
	for (const cursor of cursors) {
		if (cursor.buffered.length === 0) continue;
		const keepFrom = cursor.buffered.findIndex((place) => newestFirst(place, cutoff) > 0);
		cursor.buffered = keepFrom === -1 ? [] : cursor.buffered.slice(keepFrom);
	}
	return taken;
}

/**
 * A page of these sandboxes' logs as one: up to `size` entries `wanted` has, and, if any may follow, the last entry
 * looked through, which the next begins after. `filter`, where given, narrows rows in the store before they are sent
 * back while still keeping the last looked-through place for the cursor.
 */
export async function egressPage(
	reads: EgressReads,
	sandboxIds: readonly string[],
	{
		size,
		after,
		wanted = () => true,
		filter,
	}: {
		size: number;
		after?: NewestCursor | undefined;
		wanted?: (entry: StoredEgressEntry) => boolean;
		filter?: Pick<EgressEntryFilter, "decision" | "swapped"> | undefined;
	},
): Promise<{ readonly items: StoredEgressEntry[]; readonly next?: StoredEgressEntry }> {
	const items: StoredEgressEntry[] = [];
	const cursors: SandboxCursor[] = sandboxIds.map((sandboxId) => ({
		sandboxId,
		after,
		buffered: [],
		done: false,
	}));
	const hasSqlFilter = filter !== undefined && (filter.decision !== undefined || filter.swapped !== undefined);
	let last: StoredEgressEntry | undefined;
	// One more than the page, which says whether more follow. A page still short has a filter that matches little.
	let take = size + 1;
	for (let left = Math.max(EGRESS_LOOKED_THROUGH, take); left > 0; take *= 4) {
		const asked = Math.min(take, left);
		const places = await nextPlaces(reads, cursors, asked);
		if (places.length === 0) return { items };
		const keepSeq = places.at(-1)?.seq;
		const entries = await reads.at(
			places.map(({ seq }) => seq),
			hasSqlFilter ? { ...filter, ...(keepSeq === undefined ? {} : { keepSeq }) } : undefined,
		);
		for (const { seq, sandboxId } of places) {
			const entry = entries.get(seq);
			// Filtered out in the store, or gone since its place was read and perhaps given to another sandbox's.
			if (entry?.sandboxId !== sandboxId) continue;
			if (wanted(entry)) {
				if (items.length === size) return { items, ...(last === undefined ? {} : { next: last }) };
				items.push(entry);
			}
			last = entry;
		}
		if (places.length < asked) return { items };
		left -= asked;
	}
	return { items, ...(last === undefined ? {} : { next: last }) };
}

/** Whether an entry is one a query names. */
export function egressWanted(query: {
	readonly decision?: StoredEgressEntry["decision"] | undefined;
	readonly swapped?: boolean | undefined;
	readonly search?: string | undefined;
}): (entry: StoredEgressEntry) => boolean {
	const text = query.search?.trim().toLowerCase() ?? "";
	// The port is written only where it isn't the scheme's own.
	const written = ({ host, port, path = "" }: StoredEgressEntry) =>
		`${host}${port === 443 || port === 80 ? "" : `:${port}`}${path}`.toLowerCase();
	return (entry) =>
		(query.decision === undefined || entry.decision === query.decision) &&
		(query.swapped === undefined || entry.swapped.length > 0 === query.swapped) &&
		(text === "" || written(entry).includes(text));
}

/** The last entry a follower of a log has read to (`EgressReads.arrivals`), as the API's opaque `followCursor`. */
export const encodeArrivals = (last: string): string => btoa(`f:${last}`);

export function parseArrivals(cursor: string): string {
	let text = "";
	try {
		text = atob(cursor);
	} catch {}
	const [, last] = /^f:([\w-]{0,64})$/.exec(text) ?? [];
	if (last === undefined) throw new KantelError("invalid", "The follow cursor is not valid");
	return last;
}
