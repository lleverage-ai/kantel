/** What the memory store's parts share: a table of one kind's records in a `Map`, and reads and deletes over one. */
import {
	type Collection,
	type CursorsStore,
	hasLabels,
	matchAnyFilter,
	matches,
	matchFilter,
	type NewestCursor,
	type NewestPage,
	type PagedKind,
	UniqueViolation,
} from "./collection.ts";

/** A memory collection, its records and its unique-key check: for writes over two collections at once. */
export interface MemoryTable<T extends { readonly id: string }> {
	readonly collection: Collection<T>;
	readonly records: Map<string, T>;
	/** Inserts or replaces `record`, assigning a monotonic `seq` on first insertion and preserving it on replace. */
	set(record: T): void;
	/** Deletes `id` and its `seq`; answers whether there was one. */
	remove(id: string): boolean;
	/** Every record paired with its `seq`, oldest first (`seq` ascending). */
	entries(): { readonly seq: number; readonly record: T }[];
	/** Throws `UniqueViolation` when `record` would share its unique key with another record. */
	check(record: T): void;
}

/**
 * A collection in a `Map`, copying records in and out. With `unique`, no two records may share its key: a write that
 * would make two throws `UniqueViolation`, as the SQL store's unique index does.
 */
export function memoryCollection<T extends { readonly id: string }>(unique?: (record: T) => string): Collection<T> {
	return memoryTable(unique).collection;
}

export function memoryTable<T extends { readonly id: string }>(unique?: (record: T) => string): MemoryTable<T> {
	const records = new Map<string, T>();
	const seqs = new Map<string, number>();
	let nextSeq = 0;
	const set = (record: T) => {
		if (!seqs.has(record.id)) seqs.set(record.id, ++nextSeq);
		records.set(record.id, structuredClone(record));
	};
	const remove = (id: string) => {
		seqs.delete(id);
		return records.delete(id);
	};
	const entries = () =>
		[...records.values()].map((record) => ({ seq: seqs.get(record.id) ?? 0, record })).sort((a, b) => a.seq - b.seq);
	const check = (record: T) => {
		if (unique === undefined) return;
		const key = unique(record);
		for (const other of records.values()) {
			if (other.id !== record.id && unique(other) === key) throw new UniqueViolation("compute");
		}
	};
	const collection: Collection<T> = {
		async get(id) {
			const record = records.get(id);
			return record === undefined ? undefined : structuredClone(record);
		},
		async put(record) {
			check(record);
			set(record);
		},
		async insert(record) {
			if (records.has(record.id)) return false;
			check(record);
			set(record);
			return true;
		},
		async update(id, change) {
			const current = records.get(id);
			if (current === undefined) return undefined;
			const next = change(structuredClone(current));
			if (next === undefined) return undefined;
			check(next);
			set(next);
			return structuredClone(next);
		},
		async delete(id) {
			return remove(id);
		},
		async deleteIf(id, should) {
			const current = records.get(id);
			if (current === undefined || !should(structuredClone(current))) return false;
			return remove(id);
		},
		async list(where, anyOf) {
			const keep = matchFilter(where, anyOf);
			return entries()
				.filter(({ record }) => keep(record))
				.map(({ record }) => structuredClone(record));
		},
		async hasAny(where, options) {
			const keep = matchAnyFilter(where, options);
			for (const record of records.values()) {
				if (keep(record)) return true;
			}
			return false;
		},
		async count(where, options) {
			const keep = matchAnyFilter(where, options);
			let total = 0;
			for (const record of records.values()) {
				if (keep(record)) total += 1;
			}
			return total;
		},
		async listNewest(where, options) {
			const limit = Math.max(1, options.limit);
			const items: T[] = [];
			let lastSeq: number | undefined;
			const ordered = entries();
			const keepBase = matchFilter(where, options.anyOf);
			const keepExtra = matchFilter(options.filter);
			let hitSince = false;
			for (let index = ordered.length - 1; index >= 0; index--) {
				const entry = ordered[index];
				if (entry === undefined) continue;
				const { seq, record } = entry;
				if (options.beforeSeq !== undefined && seq >= options.beforeSeq) continue;
				if (!keepBase(record)) continue;
				if (options.since !== undefined) {
					const value = (record as { readonly [key: string]: unknown })[options.since.field];
					if (typeof value === "number" && value < options.since.at) {
						hitSince = true;
						break;
					}
				}
				if (!keepExtra(record) || !hasLabels(record, options.labels)) continue;
				items.push(structuredClone(record));
				lastSeq = seq;
				if (items.length === limit) break;
			}
			return {
				items,
				...(!hitSince && items.length === limit && lastSeq !== undefined ? { nextBeforeSeq: lastSeq } : {}),
			};
		},
	};
	return { collection, records, set, remove, entries, check };
}

/** A memory table's records, in the order they were first stored. */
export const recordsOf = <T extends { readonly id: string }>(table: MemoryTable<T>): T[] =>
	table.entries().map(({ record }) => record);

/** Copies of up to `limit` of `records` due by `at`, oldest due first. */
export const soonestDue = <T>(records: readonly T[], dueAt: (record: T) => number, at: number, limit: number): T[] =>
	records
		.filter((record) => dueAt(record) <= at)
		.sort((a, b) => dueAt(a) - dueAt(b))
		.slice(0, Math.max(1, limit))
		.map((record) => structuredClone(record));

/** `CursorsStore` over the tables of the kinds that are paged. */
export function memoryCursors(
	tables: {
		readonly [kind in PagedKind]: MemoryTable<{ readonly id: string }>;
	},
): CursorsStore {
	return {
		async seqOf(kind, id, of) {
			const found = tables[kind].entries().find(({ record }) => record.id === id);
			return found !== undefined && matches<object>(found.record, of) ? found.seq : undefined;
		},
	};
}

/**
 * Up to `limit` of the table's records that `asked` picks, newest first (`createdAt`, then `seq`), strictly past `after`,
 * and where the next page starts.
 */
export function newestPage<T extends { readonly id: string; readonly createdAt: number }>(
	table: MemoryTable<T>,
	asked: (record: T) => boolean,
	{ limit, after }: { readonly limit: number; readonly after?: NewestCursor },
): NewestPage<T> {
	const take = Math.max(1, limit);
	const sorted = table
		.entries()
		.filter(
			({ seq, record }) =>
				asked(record) &&
				(after === undefined || record.createdAt < after.at || (record.createdAt === after.at && seq < after.seq)),
		)
		.sort((a, b) => b.record.createdAt - a.record.createdAt || b.seq - a.seq)
		.slice(0, take);
	const last = sorted.at(-1);
	return {
		items: sorted.map(({ record }) => structuredClone(record)),
		...(sorted.length === take && last !== undefined
			? { next: { at: last.record.createdAt, seq: last.seq } satisfies NewestCursor }
			: {}),
	};
}

/** Removes up to `limit` (one at least) of the table's records that `asked` picks, oldest first; answers how many went. */
export function removeSome<T extends { readonly id: string }>(
	table: MemoryTable<T>,
	limit: number,
	asked: (record: T) => boolean,
): number {
	const batch = Math.max(1, limit);
	let removed = 0;
	for (const { record } of table.entries()) {
		if (removed >= batch) break;
		if (asked(record) && table.remove(record.id)) removed++;
	}
	return removed;
}
