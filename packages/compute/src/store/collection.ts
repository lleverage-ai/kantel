/**
 * What every kind of record is kept as: a `Collection`, found by ID or by equal fields and paged newest first, and what
 * a list's cursor is.
 */
import { KantelError } from "@kantel/contracts";

/** One kind of record. */
export interface Collection<T extends { readonly id: string }> {
	get(id: string): Promise<T | undefined>;
	/** Inserts or replaces the record with its ID. */
	put(record: T): Promise<void>;
	/**
	 * Inserts the record only when none has its ID, and answers whether it did. Of several writers inserting one ID at
	 * once, on any gateway, exactly one wins: a claim, such as an idempotency key's.
	 */
	insert(record: T): Promise<boolean>;
	/**
	 * Changes the record as it is now, with nothing else written between the read and the write (the SQL store writes
	 * only over the version it read, and reads again when another writer got there first), and answers what was written.
	 * `change` answers `undefined` to write nothing; a missing record is never written. `change` may run more than once.
	 *
	 * `expected` is the record as the caller last wrote or read it, when it has it: a store may try `change` on it first
	 * and write only if the record is still exactly that (the SQL store compares the stored JSON), which saves the read.
	 * When the record is no longer `expected`, or `change` answers `undefined` for it, the store reads it as usual, so
	 * the answer is the same as without it.
	 */
	update(id: string, change: (current: T) => T | undefined, expected?: T): Promise<T | undefined>;
	/** Whether there was one to delete. */
	delete(id: string): Promise<boolean>;
	/**
	 * Deletes the record only when `should` approves it as it is now, with nothing written between the read and the
	 * delete (the SQL store deletes only the version it read, and reads again when another writer got there first), and
	 * answers whether it did. `should` may run more than once.
	 */
	deleteIf(id: string, should: (current: T) => boolean): Promise<boolean>;
	/**
	 * The records whose fields equal each defined field of `where` and are one of each defined field's values in
	 * `anyOf`, oldest first: one read, so a record that changes between two of the values is answered once.
	 */
	list(where?: Partial<T>, anyOf?: AnyOf<T>): Promise<T[]>;
	/**
	 * Whether any record matches `where` (with each field in `options.anyOf` matching one of its listed values, none of
	 * `options.exclude`, and no field in `options.absent` set). SQL stores run `SELECT 1 ... LIMIT 1` without loading
	 * record payloads.
	 */
	hasAny(where?: Partial<T>, options?: HasAnyOptions<T>): Promise<boolean>;
	/**
	 * How many records match `where` (with each field in `options.anyOf` matching one of its listed values, none of
	 * `options.exclude`, and no field in `options.absent` set). SQL stores run `SELECT COUNT(*) ...` without loading
	 * record payloads.
	 */
	count(where?: Partial<T>, options?: HasAnyOptions<T>): Promise<number>;
	/**
	 * At most `limit` matching records, newest first (`seq` descending), starting strictly older than `beforeSeq` when
	 * given, so callers can stream or page large kinds without reading every row into memory.
	 *
	 * `where` (and `anyOf`) name the indexed fields the store seeks by; `filter` names extra equality filters applied in
	 * SQL after the seek so they never displace the index or hide `since`. With `since`, the store stops scanning once
	 * records ordered by `seq` descending fall below `since.at` on `since.field`.
	 *
	 * `without` names large fields the caller has no use for, which SQLite leaves out as it reads. Other stores answer them
	 * all the same: Postgres would have to parse each record to do it, and its JSON can't hold every string one may.
	 */
	listNewest<K extends keyof T & string = never>(
		where: Partial<T> | undefined,
		options: {
			readonly limit: number;
			readonly beforeSeq?: number;
			readonly anyOf?: AnyOf<T>;
			readonly filter?: Partial<T>;
			/** Only records whose `labels` have each of these, applied as `filter` is. */
			readonly labels?: Labels;
			readonly since?: { readonly field: keyof T & string; readonly at: number };
			readonly without?: readonly K[];
		},
	): Promise<{ readonly items: Without<T, K>[]; readonly nextBeforeSeq?: number }>;
}

/** A record without the fields a list was asked to leave out, whether or not its store did. */
export type Without<T, K extends keyof T> = [K] extends [never] ? T : Omit<T, K>;

/**
 * Writes what `make` makes of the record with this ID as it is when it is written, or of none when there is none: so what
 * it keeps of the record is never from an earlier read, which another writer may have changed since. `make` may throw to
 * write nothing, and may run more than once. A record that comes and goes meanwhile, again and again, is a `conflict`.
 */
export async function replaceRecord<T extends { readonly id: string }>(
	collection: Pick<Collection<T>, "insert" | "update">,
	id: string,
	what: string,
	make: (existing: T | undefined) => T,
): Promise<T> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const changed = await collection.update(id, make);
		if (changed !== undefined) return changed;
		const made = make(undefined);
		if (await collection.insert(made)) return made;
	}
	throw new KantelError("conflict", `${what} keep changing; read them again and redo the change`);
}

export type Labels = { readonly [key: string]: string };

/** Whether `record` has each of `labels` among its own. */
export function hasLabels(record: object, labels: Labels | undefined): boolean {
	const own = (record as { readonly labels?: Labels }).labels;
	return Object.entries(labels ?? {}).every(([key, value]) => own?.[key] === value);
}

/** For a list, the values a field may have: a record with any one of them. An empty list matches nothing. */
export type AnyOf<T> = { readonly [K in keyof T]?: readonly T[K][] };

/** Additional filters for `Collection.hasAny`. */
export interface HasAnyOptions<T> {
	/** Match records whose field equals any of the listed values; an empty list matches nothing. */
	readonly anyOf?: AnyOf<T>;
	/** Exclude records whose field equals any of the listed values. */
	readonly exclude?: AnyOf<T>;
	/** Fields that aren't to be set: left out, or null. */
	readonly absent?: readonly (keyof T & string)[];
}

/** A write the store refused because it would give a second record a key another holds (an environment's or template's name). */
export class UniqueViolation extends Error {
	constructor(kind: string) {
		super(`Another ${kind} record has that key`);
		this.name = "UniqueViolation";
	}
}

/** Where a newest-first page ended: the last record's timestamp and its place in the store. */
export interface NewestCursor {
	readonly at: number;
	readonly seq: number;
}

/** The kinds whose lists the API pages by a cursor, and whose each list is. */
export type PagedKind = "sandboxes" | "events" | "snapshots" | "deliveries" | "commands" | "egress";
export type PagedBy = { readonly accountId: string } | { readonly sandboxId: string } | { readonly webhookId: string };

/** One newest-first batch keyed by `NewestCursor`, and where the next batch starts. */
export interface NewestPage<T> {
	readonly items: T[];
	readonly next?: NewestCursor;
}

/** Where records are among their kind's. */
export interface CursorsStore {
	/**
	 * The place among its kind's (`seq`) of the record a list's cursor names, if it is there and is `of`'s. A place in the
	 * whole store: never to be answered, or read from what a caller sent.
	 */
	seqOf(kind: PagedKind, id: string, of: PagedBy): Promise<number | undefined>;
}

/**
 * Compiles `where` and `anyOf` into a predicate reused across every row of a list. Membership filters in `anyOf` are
 * indexed in a `Set` once (same `SameValueZero` comparison as `Array.prototype.includes`) so large batches stay linear
 * rather than quadratic.
 */
export function matchFilter<T>(where: Partial<T> | undefined, anyOf?: AnyOf<T>): (record: T) => boolean {
	const eq = Object.entries(where ?? {}).filter((entry): entry is [string, unknown] => entry[1] !== undefined);
	const sets: [string, ReadonlySet<unknown>][] = [];
	for (const [key, values] of Object.entries(anyOf ?? {}) as [string, readonly unknown[] | undefined][]) {
		if (values === undefined) continue;
		if (values.length === 0) return () => false;
		sets.push([key, new Set(values)]);
	}
	if (eq.length === 0 && sets.length === 0) return () => true;
	return (record: T) => {
		const fields = record as { readonly [key: string]: unknown };
		for (let i = 0; i < eq.length; i++) {
			const [key, value] = eq[i]!;
			if (fields[key] !== value) return false;
		}
		for (let i = 0; i < sets.length; i++) {
			const [key, values] = sets[i]!;
			if (!values.has(fields[key])) return false;
		}
		return true;
	};
}

/**
 * Compiles `where` and `options` (`Collection.hasAny`, `Collection.count`) into a predicate reused across rows, with
 * `exclude` lists indexed in `Set`s once.
 */
export function matchAnyFilter<T>(where: Partial<T> | undefined, options?: HasAnyOptions<T>): (record: T) => boolean {
	const base = matchFilter(where, options?.anyOf);
	const excludes: [string, ReadonlySet<unknown>][] = [];
	for (const [key, values] of Object.entries(options?.exclude ?? {}) as [string, readonly unknown[] | undefined][]) {
		if (values === undefined || values.length === 0) continue;
		excludes.push([key, new Set(values)]);
	}
	const absent = options?.absent ?? [];
	if (excludes.length === 0 && absent.length === 0) return base;
	return (record: T) => {
		if (!base(record)) return false;
		const fields = record as { readonly [key: string]: unknown };
		for (let i = 0; i < excludes.length; i++) {
			const [key, values] = excludes[i]!;
			if (values.has(fields[key])) return false;
		}
		for (let i = 0; i < absent.length; i++) {
			const value = fields[absent[i]!];
			if (value !== undefined && value !== null) return false;
		}
		return true;
	};
}

/**
 * Whether each defined field of `where` is `===` the record's top-level field of that name: what `list` answers by. The
 * SQL store (`sql.ts`) checks every row with it too, so both answer the same.
 */
export function matches<T>(record: T, where: Partial<T> | undefined, anyOf?: AnyOf<T>): boolean {
	const fields = record as { readonly [key: string]: unknown };
	const equal = Object.entries(where ?? {}).every(([key, value]) => value === undefined || fields[key] === value);
	return (
		equal &&
		Object.entries(anyOf ?? {}).every(
			([key, values]) => values === undefined || (values as readonly unknown[]).includes(fields[key]),
		)
	);
}

/** Whether `record` passes `where` and `options` (`Collection.hasAny`). */
export function matchesAny<T>(record: T, where: Partial<T> | undefined, options?: HasAnyOptions<T>): boolean {
	if (!matches(record, where, options?.anyOf)) return false;
	const fields = record as { readonly [key: string]: unknown };
	for (const [key, values] of Object.entries(options?.exclude ?? {}) as [string, readonly unknown[] | undefined][]) {
		if (values?.includes(fields[key])) return false;
	}
	for (const key of options?.absent ?? []) {
		if (fields[key] !== undefined && fields[key] !== null) return false;
	}
	return true;
}
