/**
 * Keyset cursors and the shared newest-first paging loop for unbounded compute-plane lists (`listSandboxes`,
 * `listEvents`, `listSnapshots`, `listWebhookDeliveries`).
 *
 * Cursors are opaque base64 strings tagged by shape (`s:<id>` for `seq`-ordered lists, `t:<at>:<id>` for
 * `(createdAt DESC, seq DESC)` lists). They name the last item of the page before by its ID, and the store looks up its place
 * (`ComputeStore.seqOf`): `seq` counts every account's records, so a cursor holding one would say how busy the others
 * are. A cursor from when they did is refused, or for a `t:` one read by its time. Old gateways refuse these with
 * `invalid` rather than answering the wrong page; legacy numeric offset cursors are still read.
 */
import { KantelError } from "@kantel/contracts";
import type { Without } from "./store/collection.ts";
import type { Collection, NewestCursor } from "./store.ts";
import { DEFAULT_PAGE, MAX_PAGE } from "./util.ts";

/** Largest store batch a single paging step asks for: one full max-size page plus its lookahead item. */
const MAX_BATCH = MAX_PAGE + 1;

const INVALID_CURSOR = "The cursor is not valid";

function decodeCursor(cursor: string): string {
	try {
		return atob(cursor);
	} catch {
		throw new KantelError("invalid", INVALID_CURSOR);
	}
}

function clampLimit(limit: number | undefined): number {
	return Math.min(Math.max(limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
}

function safeNonNegativeInt(text: string): number {
	const value = Number(text);
	if (!Number.isSafeInteger(value) || value < 0) throw new KantelError("invalid", INVALID_CURSOR);
	return value;
}

function safeSignedInt(text: string): number {
	const value = Number(text);
	if (!Number.isSafeInteger(value)) throw new KantelError("invalid", INVALID_CURSOR);
	return value;
}

/** Looks up the `seq` of an item of the list being paged: undefined when it is gone, or isn't one of the list's. */
type SeqOf = (id: string) => Promise<number | undefined>;

/** Encodes the last item of a page of `listSandboxes` or `listEvents`. */
export const encodeSeqCursor = (last: { readonly id: string }): string => btoa(`s:${last.id}`);

/** Parses `limit` and an opaque `seq`-ordered (or legacy base64 offset) cursor. */
export async function parseSeqCursor(
	limit: number | undefined,
	cursor: string | undefined,
	seqOf: SeqOf,
): Promise<{ readonly size: number; readonly beforeSeq?: number; readonly offset: number }> {
	const size = clampLimit(limit);
	if (cursor === undefined) return { size, offset: 0 };
	const decoded = decodeCursor(cursor);
	const [, id] = /^s:([!-~]{1,200})$/.exec(decoded) ?? [];
	const beforeSeq = id === undefined ? undefined : await seqOf(id);
	if (beforeSeq !== undefined) return { size, beforeSeq, offset: 0 };
	if (/^\d+$/.test(decoded)) return { size, offset: safeNonNegativeInt(decoded) };
	throw new KantelError("invalid", INVALID_CURSOR);
}

/** Encodes the last item of a page of a list by time, and that time. */
export const encodeNewestCursor = (last: { readonly at: number; readonly id: string }): string =>
	btoa(`t:${last.at}:${last.id}`);

/**
 * Parses `limit` and an opaque by-time (or legacy base64 offset) cursor. One whose item was deleted since goes on from
 * its time, from past every place there is, so any others of that time come again rather than being passed over.
 */
export async function parseNewestCursor(
	limit: number | undefined,
	cursor: string | undefined,
	seqOf: SeqOf,
): Promise<{ readonly size: number; readonly after?: NewestCursor; readonly offset: number }> {
	const size = clampLimit(limit);
	if (cursor === undefined) return { size, offset: 0 };
	const decoded = decodeCursor(cursor);
	const [, at, id] = /^t:(-?\d+):([!-~]{1,200})$/.exec(decoded) ?? [];
	if (at !== undefined && id !== undefined) {
		return { size, after: { at: safeSignedInt(at), seq: (await seqOf(id)) ?? Number.MAX_SAFE_INTEGER }, offset: 0 };
	}
	if (/^\d+$/.test(decoded)) return { size, offset: safeNonNegativeInt(decoded) };
	throw new KantelError("invalid", INVALID_CURSOR);
}

/**
 * Every record of a kind matching `where`, newest first, at most `limit` at a time, so a whole kind is never in memory at
 * once. What is stored meanwhile isn't among them.
 */
export async function* pagesOf<T extends { readonly id: string }, K extends keyof T & string = never>(
	collection: Pick<Collection<T>, "listNewest">,
	where: Partial<T> | undefined,
	options: { readonly limit: number; readonly without?: readonly K[] },
): AsyncGenerator<readonly Without<T, K>[]> {
	let beforeSeq: number | undefined;
	do {
		const page = await collection.listNewest(where, { ...options, ...(beforeSeq === undefined ? {} : { beforeSeq }) });
		yield page.items;
		beforeSeq = page.nextBeforeSeq;
	} while (beforeSeq !== undefined);
}

/** One batch from a newest-first store reader, and where the next batch starts. */
export interface PageBatch<T, C> {
	readonly items: readonly T[];
	readonly next?: C;
}

/**
 * Collects one full page of up to `size` matching items by reading batches from `fetch`, stopping as soon as the
 * `(size + 1)`-th matching item proves more follow or the store is exhausted.
 */
export async function collectPage<T, C>(options: {
	readonly size: number;
	readonly start?: C;
	readonly offset?: number;
	readonly encode: (last: T) => string;
	readonly fetch: (limit: number, cursor: C | undefined) => Promise<PageBatch<T, C>>;
	readonly filterBatch?: (items: readonly T[]) => Promise<readonly boolean[]>;
}): Promise<{ readonly items: T[]; readonly nextCursor?: string }> {
	const items: T[] = [];
	let cursor = options.start;
	let skip = options.offset ?? 0;
	let hasMore = false;
	// The first batch is what the page needs. A page still short after it has a filter that matches little, so each batch
	// after is four times the last: a filter that matches nothing reads a long history in a few large batches.
	let batchLimit = Math.min(MAX_BATCH, skip + options.size + 1);
	for (;;) {
		const batch = await options.fetch(batchLimit, cursor);
		const kept =
			options.filterBatch === undefined || batch.items.length === 0
				? undefined
				: await options.filterBatch(batch.items);
		for (let index = 0; index < batch.items.length; index++) {
			if (kept !== undefined && !kept[index]) continue;
			if (skip > 0) {
				skip--;
				continue;
			}
			const item = batch.items[index];
			if (item === undefined) continue;
			if (items.length === options.size) {
				hasMore = true;
				break;
			}
			items.push(item);
		}
		if (hasMore || batch.next === undefined) break;
		cursor = batch.next;
		batchLimit = Math.min(MAX_BATCH, batchLimit * 4);
	}
	const last = items.at(-1);
	return hasMore && last !== undefined ? { items, nextCursor: options.encode(last) } : { items };
}
