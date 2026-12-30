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
/** Each is one look-up by `rowid`: a few milliseconds for all of them. */
const SAMPLES = 1_000;

export interface StorageReport {
	readonly bytes: number;
	/** Of `OBJECT_STORAGE_LIMIT`, in percent. */
	readonly percentFull: number;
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
	for (let sample = 0; sample < SAMPLES && last >= first; sample += 1) {
		const at = first + Math.floor(random() * (last - first + 1));
		// `octet_length` reads a row's header alone, never a long record's pages.
		const row = one(
			"SELECT kind, octet_length(data) AS size FROM compute_api_records WHERE rowid >= ? ORDER BY rowid LIMIT 1",
			at,
		);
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
		kinds: [...found]
			.map(([kind, of]) => ({ kind, rows: percent(of.rows, rows), bytes: percent(of.bytes, bytes) }))
			.sort((a, b) => b.bytes - a.bytes || b.rows - a.rows),
		tables: Object.fromEntries(tables.sort((a, b) => b[1] - a[1])),
	};
}

/** Logs the report at most once a day (and once after each start), and never throws: called from the object's alarm. */
export function createStorageReporter(
	sql: ObjectSqlLike & { readonly databaseSize: number },
	now: () => number = Date.now,
): () => void {
	let reportedAt = Number.NEGATIVE_INFINITY;
	return () => {
		if (now() - reportedAt < STORAGE_REPORT_EVERY_MS) return;
		reportedAt = now();
		try {
			const report = storageReport(sql);
			const say = report.percentFull >= WARN_FROM * 100 ? console.warn : console.log;
			say(`kantel: the stack object's storage is ${report.percentFull}% full`, JSON.stringify(report));
		} catch (error) {
			console.error("kantel: could not read how full the stack object's storage is", error);
		}
	};
}
