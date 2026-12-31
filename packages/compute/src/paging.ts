/**
 * Keyset cursors and the shared newest-first paging loop for unbounded compute-plane lists (`listSandboxes`,
 * `listEvents`, `listSnapshots`, `listWebhookDeliveries`).
 *
 * Cursors are opaque base64 strings tagged by shape (`s:<seq>` for `seq`-ordered lists, `t:<at>:<seq>` for
 * `(createdAt DESC, seq DESC)` lists). Old gateways validate `/^\d+$/`, so a rollback refuses new cursors with
 * `invalid` rather than answering the wrong page; new gateways still read legacy numeric offset cursors during a
 * deploy and emit keyset cursors for the pages that follow.
 */
import { KantelError } from "@kantel/contracts";
import type { NewestCursor } from "./store.ts";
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

function safePositiveInt(text: string): number {
	const value = Number(text);
	if (!Number.isSafeInteger(value) || value < 1) throw new KantelError("invalid", INVALID_CURSOR);
	return value;
}

function safeSignedInt(text: string): number {
	const value = Number(text);
	if (!Number.isSafeInteger(value)) throw new KantelError("invalid", INVALID_CURSOR);
	return value;
}

/** Encodes a `seq` position for `listSandboxes` and `listEvents`. */
export const encodeSeqCursor = (seq: number): string => btoa(`s:${seq}`);

/** Parses `limit` and an opaque `seq` (or legacy base64 offset) cursor. */
export function parseSeqCursor(
	limit: number | undefined,
	cursor: string | undefined,
): { readonly size: number; readonly beforeSeq?: number; readonly offset: number } {
	const size = clampLimit(limit);
	if (cursor === undefined) return { size, offset: 0 };
	const decoded = decodeCursor(cursor);
	const tagged = /^s:(\d+)$/.exec(decoded);
	if (tagged !== null) return { size, beforeSeq: safePositiveInt(tagged[1]!), offset: 0 };
	if (/^\d+$/.test(decoded)) return { size, offset: safeNonNegativeInt(decoded) };
	throw new KantelError("invalid", INVALID_CURSOR);
}

/** Encodes a `(createdAt, seq)` position for `listSnapshots` and `listWebhookDeliveries`. */
export const encodeNewestCursor = (cursor: NewestCursor): string => btoa(`t:${cursor.at}:${cursor.seq}`);

/** Parses `limit` and an opaque `(createdAt, seq)` (or legacy base64 offset) cursor. */
export function parseNewestCursor(
	limit: number | undefined,
	cursor: string | undefined,
): { readonly size: number; readonly after?: NewestCursor; readonly offset: number } {
	const size = clampLimit(limit);
	if (cursor === undefined) return { size, offset: 0 };
	const decoded = decodeCursor(cursor);
	const tagged = /^t:(-?\d+):(\d+)$/.exec(decoded);
	if (tagged !== null) {
		return {
			size,
			after: { at: safeSignedInt(tagged[1]!), seq: safePositiveInt(tagged[2]!) },
			offset: 0,
		};
	}
	if (/^\d+$/.test(decoded)) return { size, offset: safeNonNegativeInt(decoded) };
	throw new KantelError("invalid", INVALID_CURSOR);
}

/** One batch from a newest-first store reader, with each item's cursor and where the next batch starts. */
export interface PageBatch<T, C> {
	readonly items: readonly T[];
	readonly cursors: readonly C[];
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
	readonly encode: (cursor: C) => string;
	readonly fetch: (limit: number, cursor: C | undefined) => Promise<PageBatch<T, C>>;
	readonly filterBatch?: (items: readonly T[]) => Promise<readonly boolean[]>;
}): Promise<{ readonly items: T[]; readonly nextCursor?: string }> {
	const items: T[] = [];
	let cursor = options.start;
	let skip = options.offset ?? 0;
	let lastCursor: C | undefined;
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
			if (items.length < options.size) {
				items.push(item);
				lastCursor = batch.cursors[index];
			} else {
				hasMore = true;
				break;
			}
		}
		if (hasMore || batch.next === undefined) break;
		cursor = batch.next;
		batchLimit = Math.min(MAX_BATCH, batchLimit * 4);
	}
	return hasMore && lastCursor !== undefined ? { items, nextCursor: options.encode(lastCursor) } : { items };
}
