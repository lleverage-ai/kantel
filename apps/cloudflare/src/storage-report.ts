/**
 * How full the stack object's own SQLite is, and what fills it. Cloudflare allows one object 10 GB, past which every
 * write fails (`SQLITE_FULL`) while reads and deletes go on, so it is to be known long before.
 *
 * The share of each kind of record is estimated from rows picked at random: a count or a sum over the whole table would
 * read all of it, with the object answering nothing meanwhile.
 */
import type { WaitingSummaries } from "@kantel/compute";
import type { ObjectSqlLike } from "./audit-outbox.ts";

/** The most one SQLite-backed Durable Object holds. */
export const OBJECT_STORAGE_LIMIT = 10 * 1024 ** 3;
/** From this share of it on, the report is a warning. */
const WARN_FROM = 0.7;
export const STORAGE_REPORT_EVERY_MS = 24 * 3_600_000;
/** How long after the first start the first is made, once the calls that waited for the start are answered. */
export const FIRST_STORAGE_REPORT_MS = 60_000;
/** Each is one look-up by `rowid`. */
const PROBES = 3_000;
/** How many probes `createStorageReporter` runs per event-loop turn (and per `IN (...)` query) before yielding. */
export const STORAGE_REPORT_BATCH = 50;
/** How many of a kind's fields and states are named. */
const NAMED = 5;

/** A name and its estimated share of its kind's bytes, in percent. */
export interface Share {
	readonly name: string;
	readonly bytes: number;
}

export interface KindReport {
	readonly kind: string;
	/** Its estimated share of the records and of their bytes, in percent. */
	readonly rows: number;
	readonly bytes: number;
	/** What its bytes are: the largest of its records' own fields, by name, and the states its records are in. */
	readonly fields: readonly Share[];
	readonly states?: readonly Share[];
}

export interface StorageReport {
	readonly bytes: number;
	/** Of `OBJECT_STORAGE_LIMIT`, in percent. */
	readonly percentFull: number;
	/** About how many records there are: the share of the `rowid`s looked up that had one, of all there have been. */
	readonly records: number;
	/** How many records the shares below are estimated from. */
	readonly sampled: number;
	/** Each kind, the largest first. */
	readonly kinds: readonly KindReport[];
	/** Every table's newest `rowid`, at least as many as its rows, the most first; without the empty ones. */
	readonly tables: Readonly<Record<string, number>>;
}

const percent = (part: number, whole: number): number => (whole === 0 ? 0 : Math.round((part / whole) * 1000) / 10);

const add = (to: Map<string, number>, name: string, bytes: number) => to.set(name, (to.get(name) ?? 0) + bytes);
const largest = (of: ReadonlyMap<string, number>, whole: number): Share[] =>
	[...of]
		.sort((a, b) => b[1] - a[1])
		.slice(0, NAMED)
		.map(([name, bytes]) => ({ name, bytes: percent(bytes, whole) }));

/**
 * A batch of records' own fields and their sizes as stored: their names are the code's, and what they hold is never
 * read out. Sized from `json_each`'s `field.value` directly (using `json_quote` for strings to include escapes and
 * quotes) rather than `data -> field.fullkey`, which re-parses the whole record once per field.
 */
const fieldsSql = (count: number) => `SELECT compute_api_records.rowid AS rid,
		field.key AS name,
		CASE field.type
			WHEN 'text' THEN octet_length(json_quote(field.value))
			WHEN 'true' THEN 4
			WHEN 'false' THEN 5
			WHEN 'null' THEN 4
			ELSE octet_length(CAST(field.value AS TEXT))
		END AS size,
		CASE WHEN field.key = 'state' THEN field.value END AS state
	FROM compute_api_records, json_each(compute_api_records.data) AS field
	WHERE compute_api_records.rowid IN (${Array.from({ length: count }, () => "?").join(", ")})`;
/** The longest record read for its fields, in bytes: one longer counts among its kind's bytes alone. */
const READ_WHOLE = 256 * 1024;
interface SampleRow {
	readonly rid: number;
	readonly kind: string;
	readonly size: number;
}
interface Field {
	readonly rid: number;
	readonly name: string;
	readonly size: number | null;
	readonly state: string | null;
}

function startStorageReport(
	sql: ObjectSqlLike & { readonly databaseSize: number },
	random: () => number = Math.random,
) {
	const one = (query: string, ...bindings: number[]) =>
		sql.exec(query, ...bindings).toArray()[0] as { readonly [column: string]: unknown } | undefined;
	const first = Number(one("SELECT rowid AS at FROM compute_api_records ORDER BY rowid LIMIT 1")?.at ?? 0);
	const last = Number(one("SELECT rowid AS at FROM compute_api_records ORDER BY rowid DESC LIMIT 1")?.at ?? -1);
	const found = new Map<
		string,
		{ rows: number; bytes: number; fields: Map<string, number>; states: Map<string, number> }
	>();
	let probed = 0;
	let rows = 0;
	let bytes = 0;
	const range = last - first + 1;
	const totalProbes = range > 0 ? PROBES : 0;

	const runSubBatch = (count: number): void => {
		const counts = new Map<number, number>();
		const end = Math.min(totalProbes, probed + count);
		for (; probed < end; probed += 1) {
			const at = first + Math.floor(random() * range);
			counts.set(at, (counts.get(at) ?? 0) + 1);
		}
		const rowids = [...counts.keys()];
		if (rowids.length === 0) return;
		// Those `rowid`s alone: the next one there is would count for every record deleted before it. `octet_length` reads
		// a row's header, never a long record's pages.
		const marks = rowids.map(() => "?").join(", ");
		const sampledRows = sql
			.exec(
				`SELECT rowid AS rid, kind, octet_length(data) AS size FROM compute_api_records WHERE rowid IN (${marks})`,
				...rowids,
			)
			.toArray() as unknown as SampleRow[];
		if (sampledRows.length === 0) return;
		const byRid = new Map<
			number,
			{
				kind: { rows: number; bytes: number; fields: Map<string, number>; states: Map<string, number> };
				size: number;
				weight: number;
			}
		>();
		const fieldRowids: number[] = [];
		for (const row of sampledRows) {
			const rid = Number(row.rid);
			const weight = counts.get(rid) ?? 1;
			const size = Number(row.size);
			const kindName = String(row.kind);
			const kind = found.get(kindName) ?? { rows: 0, bytes: 0, fields: new Map(), states: new Map() };
			kind.rows += weight;
			kind.bytes += size * weight;
			found.set(kindName, kind);
			rows += weight;
			bytes += size * weight;
			if (size <= READ_WHOLE) {
				fieldRowids.push(rid);
				byRid.set(rid, { kind, size, weight });
			}
		}
		if (fieldRowids.length > 0) {
			for (const { rid, name, size, state } of sql
				.exec(fieldsSql(fieldRowids.length), ...fieldRowids)
				.toArray() as unknown as Field[]) {
				const entry = byRid.get(Number(rid));
				if (entry === undefined) continue;
				add(entry.kind.fields, name, Number(size ?? 0) * entry.weight);
				if (state !== null) add(entry.kind.states, state, entry.size * entry.weight);
			}
		}
	};

	return {
		get done(): boolean {
			return probed >= totalProbes;
		},
		step(count: number): void {
			let remaining = Math.min(count, totalProbes - probed);
			while (remaining > 0) {
				const chunk = Math.min(remaining, STORAGE_REPORT_BATCH);
				runSubBatch(chunk);
				remaining -= chunk;
			}
		},
		finish(): StorageReport {
			const tables: [string, number][] = [];
			for (const { name } of sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray() as {
				name: string;
			}[]) {
				try {
					const newest = Number(one(`SELECT max(rowid) AS at FROM "${name.replaceAll('"', '""')}"`)?.at ?? 0);
					if (newest > 0) tables.push([name, newest]);
				} catch {
					// One without a `rowid`, or one of the runtime's own that SQL may not read.
				}
			}
			return {
				bytes: sql.databaseSize,
				percentFull: percent(sql.databaseSize, OBJECT_STORAGE_LIMIT),
				records: Math.round((rows / PROBES) * range),
				sampled: rows,
				kinds: [...found]
					.map(([kind, of]) => ({
						kind,
						rows: percent(of.rows, rows),
						bytes: percent(of.bytes, bytes),
						fields: largest(of.fields, of.bytes),
						...(of.states.size === 0 ? {} : { states: largest(of.states, of.bytes) }),
					}))
					.sort((a, b) => b.bytes - a.bytes || b.rows - a.rows),
				tables: Object.fromEntries(tables.sort((a, b) => b[1] - a[1])),
			};
		},
	};
}

/** Reads the report synchronously: `sql` is the object's `storage.sql`. `random` answers 0 to 1, for tests. */
export function storageReport(
	sql: ObjectSqlLike & { readonly databaseSize: number },
	random: () => number = Math.random,
): StorageReport {
	const state = startStorageReport(sql, random);
	state.step(PROBES);
	return state.finish();
}

/**
 * Reads the report in bounded batches, yielding to the event loop between batches so requests and WebSocket frames on
 * the Durable Object aren't blocked for the whole sample.
 */
export async function storageReportChunked(
	sql: ObjectSqlLike & { readonly databaseSize: number },
	{
		random = Math.random,
		batchSize = STORAGE_REPORT_BATCH,
		yieldTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
	}: {
		readonly random?: () => number;
		readonly batchSize?: number;
		readonly yieldTurn?: () => Promise<void>;
	} = {},
): Promise<StorageReport> {
	const state = startStorageReport(sql, random);
	const step = Math.max(1, batchSize);
	while (!state.done) {
		state.step(step);
		if (!state.done) await yieldTurn();
	}
	return state.finish();
}

/**
 * Where the time of the next report is kept, among the object's own keys: one that is evicted meanwhile still makes it.
 * Numbered for what the report says, so one that says more is made soon after it is deployed, not up to a day later.
 */
const DUE_KEY = "kantel:storage-report-due:3";

export interface StorageReporter {
	/** When the next report is due: a while after the first start, then a day after each. */
	dueAt(): number;
	/**
	 * Starts the report in the background if it is due, and answers when the next one is. It never throws. `waiting` is
	 * what is still to be written to the storage, said beside how full it is.
	 */
	report(waiting?: WaitingSummaries): number;
}

/**
 * The daily report, for the object's alarm. `kv` is its `storage.kv`. It takes many turns, so it is handed to `background`:
 * what else the alarm has to do doesn't wait for it.
 */
export function createStorageReporter(
	storage: {
		readonly sql: ObjectSqlLike & { readonly databaseSize: number };
		readonly kv: { get(key: string): unknown; put(key: string, value: number): void };
	},
	background: (work: Promise<void>) => void,
	now: () => number = Date.now,
): StorageReporter {
	let due: number | undefined;
	const setDue = (at: number): number => {
		due = at;
		try {
			storage.kv.put(DUE_KEY, at);
		} catch (error) {
			// Full, most likely, which is what the report is to say: this process's own memory keeps the time.
			console.error("kantel: could not keep when the storage report is next due", error);
		}
		return at;
	};
	const dueAt = (): number => {
		if (due !== undefined) return due;
		const kept = storage.kv.get(DUE_KEY);
		if (typeof kept !== "number") return setDue(now() + FIRST_STORAGE_REPORT_MS);
		due = kept;
		return kept;
	};
	const make = async (waiting: WaitingSummaries | undefined): Promise<void> => {
		const waitingSummaries = waiting && {
			count: waiting.count,
			...(waiting.oldestAt === undefined ? {} : { oldestMinutes: Math.round((now() - waiting.oldestAt) / 60_000) }),
		};
		try {
			const report = { ...(await storageReportChunked(storage.sql)), waitingSummaries };
			const say = report.percentFull >= WARN_FROM * 100 ? console.warn : console.log;
			say(`kantel: the stack object's storage is ${report.percentFull}% full`, JSON.stringify(report));
		} catch (error) {
			console.error("kantel: could not read how full the stack object's storage is", error);
		}
	};
	return {
		dueAt,
		report(waiting) {
			if (now() < dueAt()) return dueAt();
			const next = setDue(now() + STORAGE_REPORT_EVERY_MS);
			background(make(waiting));
			return next;
		},
	};
}
