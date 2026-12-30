/**
 * How full the stack object's own SQLite is, and what fills it. Cloudflare allows one object 10 GB, past which every
 * write fails (`SQLITE_FULL`) while reads and deletes go on, so it is to be known long before.
 *
 * The share of each kind of record is estimated from rows picked at random: a count or a sum over the whole table would
 * read all of it, with the object answering nothing meanwhile.
 */
import type { ObjectSqlLike } from "./audit-outbox.ts";

/** The most one SQLite-backed Durable Object holds. */
export const OBJECT_STORAGE_LIMIT = 10 * 1024 ** 3;
/** From this share of it on, the report is a warning. */
const WARN_FROM = 0.7;
export const STORAGE_REPORT_EVERY_MS = 24 * 3_600_000;
/** How long after a start the first is made, once the calls that waited for the start are answered. */
export const FIRST_STORAGE_REPORT_MS = 60_000;
/** Each is one look-up by `rowid`: a few milliseconds for all of them. */
const PROBES = 3_000;

export interface StorageReport {
	readonly bytes: number;
	/** Of `OBJECT_STORAGE_LIMIT`, in percent. */
	readonly percentFull: number;
	/** About how many records there are: the share of the `rowid`s looked up that had one, of all there have been. */
	readonly records: number;
	/** How many records the shares below are estimated from. */
	readonly sampled: number;
	/** Each kind's estimated share of the records and of their bytes, in percent, the largest first. */
	readonly kinds: readonly { readonly kind: string; readonly rows: number; readonly bytes: number }[];
	/** Every table's newest `rowid`, at least as many as its rows, the most first; without the empty ones. */
	readonly tables: Readonly<Record<string, number>>;
}

const percent = (part: number, whole: number): number => (whole === 0 ? 0 : Math.round((part / whole) * 1000) / 10);

/** Reads the report: `sql` is the object's `storage.sql`. `random` answers 0 to 1, for tests. */
export function storageReport(
	sql: ObjectSqlLike & { readonly databaseSize: number },
	random: () => number = Math.random,
): StorageReport {
	const one = (query: string, ...bindings: number[]) =>
		sql.exec(query, ...bindings).toArray()[0] as { readonly [column: string]: unknown } | undefined;
	const first = Number(one("SELECT rowid AS at FROM compute_api_records ORDER BY rowid LIMIT 1")?.at ?? 0);
	const last = Number(one("SELECT rowid AS at FROM compute_api_records ORDER BY rowid DESC LIMIT 1")?.at ?? -1);
	const found = new Map<string, { rows: number; bytes: number }>();
	let rows = 0;
	let bytes = 0;
	const range = last - first + 1;
	for (let probe = 0; probe < PROBES && range > 0; probe += 1) {
		const at = first + Math.floor(random() * range);
		// That `rowid` alone: the next one there is would count for every record deleted before it. `octet_length` reads a
		// row's header, never a long record's pages.
		const row = one("SELECT kind, octet_length(data) AS size FROM compute_api_records WHERE rowid = ?", at);
		if (row === undefined) continue;
		const kind = found.get(String(row.kind)) ?? { rows: 0, bytes: 0 };
		kind.rows += 1;
		kind.bytes += Number(row.size);
		found.set(String(row.kind), kind);
		rows += 1;
		bytes += Number(row.size);
	}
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
			.map(([kind, of]) => ({ kind, rows: percent(of.rows, rows), bytes: percent(of.bytes, bytes) }))
			.sort((a, b) => b.bytes - a.bytes || b.rows - a.rows),
		tables: Object.fromEntries(tables.sort((a, b) => b[1] - a[1])),
	};
}

/**
 * Logs the report when it is due (a while after a start, then once a day) and answers when the next one is, for the
 * object's alarm. It never throws.
 */
export function createStorageReporter(
	sql: ObjectSqlLike & { readonly databaseSize: number },
	now: () => number = Date.now,
): () => number {
	let dueAt = now() + FIRST_STORAGE_REPORT_MS;
	return () => {
		if (now() < dueAt) return dueAt;
		dueAt = now() + STORAGE_REPORT_EVERY_MS;
		try {
			const report = storageReport(sql);
			const say = report.percentFull >= WARN_FROM * 100 ? console.warn : console.log;
			say(`kantel: the stack object's storage is ${report.percentFull}% full`, JSON.stringify(report));
		} catch (error) {
			console.error("kantel: could not read how full the stack object's storage is", error);
		}
		return dueAt;
	};
}
