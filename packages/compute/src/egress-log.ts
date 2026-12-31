/**
 * Several sandboxes' egress logs read as one, newest first. Each is kept, and indexed, on its own, so a page takes from
 * each only as much as it may need, and looks through a bounded number of entries however few of them it wants.
 */
import { KantelError } from "@kantel/contracts";
import type { EgressReads, NewestCursor, StoredEgressEntry } from "./store.ts";

/** The most entries one page looks through for those it wants, or one read of what arrived. */
export const EGRESS_LOOKED_THROUGH = 1000;

/** Where an entry is: whose log, and its place there. */
interface Place extends NewestCursor {
	readonly sandboxId: string;
}

const newestFirst = (a: NewestCursor, b: NewestCursor): number => b.at - a.at || b.seq - a.seq;

/**
 * The next `take` places of these logs as one, past `after`. A little of each is read first, then more, four times as
 * much each time, only of those read no further than what is newest so far: so about `take` and one for each log, not
 * `take` of each.
 */
async function nextPlaces(
	reads: EgressReads,
	sandboxIds: readonly string[],
	take: number,
	after: NewestCursor | undefined,
): Promise<readonly Place[]> {
	let open = sandboxIds.map((sandboxId) => ({ sandboxId, after }));
	let newest: Place[] = [];
	let step = Math.ceil(take / Math.max(1, open.length));
	while (open.length > 0) {
		const found = await reads.places(open, step);
		const read = open.flatMap(({ sandboxId }, index) =>
			(found[index] ?? []).map(({ at, seq }) => ({ at, seq, sandboxId })),
		);
		newest = [...newest, ...read].sort(newestFirst).slice(0, take);
		const oldest = newest.length < take ? undefined : newest.at(-1);
		open = open.flatMap(({ sandboxId }, index) => {
			const last = found[index]?.length === step ? found[index].at(-1) : undefined;
			const mayHaveMore = last !== undefined && (oldest === undefined || newestFirst(last, oldest) < 0);
			return mayHaveMore ? [{ sandboxId, after: last }] : [];
		});
		step = Math.min(take, step * 4);
	}
	return newest;
}

/**
 * A page of these sandboxes' logs as one: up to `size` entries `wanted` has, and, if any may follow, the last entry
 * looked through, which the next begins after.
 */
export async function egressPage(
	reads: EgressReads,
	sandboxIds: readonly string[],
	{
		size,
		after,
		wanted = () => true,
	}: { size: number; after?: NewestCursor | undefined; wanted?: (entry: StoredEgressEntry) => boolean },
): Promise<{ readonly items: StoredEgressEntry[]; readonly next?: StoredEgressEntry }> {
	const items: StoredEgressEntry[] = [];
	let cursor = after;
	let last: StoredEgressEntry | undefined;
	// One more than the page, which says whether more follow. A page still short has a filter that matches little.
	let take = size + 1;
	for (let left = Math.max(EGRESS_LOOKED_THROUGH, take); left > 0; take *= 4) {
		const asked = Math.min(take, left);
		const places = await nextPlaces(reads, sandboxIds, asked, cursor);
		const entries = await reads.at(places.map(({ seq }) => seq));
		for (const { at, seq, sandboxId } of places) {
			const entry = entries.get(seq);
			cursor = { at, seq };
			// Gone since its place was read, and that place perhaps given to another sandbox's.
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

/** The last entry a follower of an account's log has read to (`EgressReads.arrivals`), as the API's opaque `followCursor`. */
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
