/**
 * Brings a large compute store to all its indexes without a long step. `CREATE INDEX` reads the whole table in one go,
 * with nothing else answered meanwhile, and can't be split. On an empty table it costs nothing, so:
 *
 * 1. a second table is made with every index the store should have, and triggers that repeat each write on it;
 * 2. the rows there already are copied in small parts, then compared with the first table's in small parts;
 * 3. the two swap names in one transaction, and the first is emptied in small parts and dropped.
 *
 * Until the swap the first table is the store, whole and in use, so anything unexpected ends the copy and loses nothing.
 * Each part is one transaction with its place, so an object evicted or reset goes on from there.
 *
 * An index can't be renamed, and every version of the gateway looks for the store's by name alone, before this one and
 * after. The second table's have a number after theirs, and the plain names are kept by indexes on a table that is always
 * empty (`NAMES`): no version finds one missing and builds it again on the large table.
 *
 * Once no deployment has a store this large without its indexes, this file can go. `NAMES` has to stay.
 */
import { computeStoreSchema } from "@kantel/compute/sql";
import type { ObjectSqlLike } from "./audit-outbox.ts";
import { OBJECT_STORAGE_LIMIT } from "./storage-report.ts";

const LIVE = "compute_api_records";
/** The second table, until the swap. */
const NEXT = "compute_api_records_next";
/** A table to empty and drop: the first one after the swap, or the second of a copy that was stopped. */
const OLD = "compute_api_records_old";
const NAMES = "compute_api_records_index_names";

/** How long a part is to take, what it wrote being stored included: each is made smaller or larger by the last. */
const PART_MS = 150;
/** Between two parts at least, and never less than the last took, so calls have half the time or more. */
const PAUSE_MS = 50;
/** What a part may come to, in bytes: the records' own, and `ROW_BYTES` for each one's place in the indexes. */
const FIRST_PART = 512 * 1024;
const LARGEST_PART = 8 * 1024 ** 2;
const ROW_BYTES = 4 * 1024;
/** So many parts in a row that took this long, and the copy is stopped. */
export const SLOW_PART_MS = 2_000;
const SLOW_PARTS = 3;
/** So many runs in a row that ended without one part done (an error, or the object reset), and it is stopped. */
const FAILED_RUNS = 3;
/** One run goes on for this long, and the next is begun from the alarm this long after it. */
const RUN_MS = 25_000;
export const RUN_EVERY_MS = 30_000;
/** A copy is stopped once the object is this full, and begun only if this many times the store would be less. */
const FULL = 0.9;
const ROOM_FOR = 2.2;

/** The step it is at, among the object's own keys: absent when there is nothing to do. */
const STATE_KEY = "kantel:index-copy";
/** Why a copy was stopped. None is begun while it is there. */
const STOPPED_KEY = "kantel:index-copy-stopped";

interface State {
	readonly stage: "copy" | "check" | "empty";
	/** The last `rowid` done. */
	readonly after: number;
	/** Runs begun since a part was last done. */
	readonly runs: number;
}

export interface CopyStorage {
	readonly sql: ObjectSqlLike & { readonly databaseSize: number };
	readonly kv: { get(key: string): unknown; put(key: string, value: unknown): void; delete(key: string): unknown };
	transactionSync<T>(work: () => T): T;
	sync(): Promise<void>;
}

export interface IndexCopier {
	/** Begins a copy, if there is room, none was stopped before and nothing is left of one; answers whether it did. */
	begin(): boolean;
	/** Goes on, in the background, with one that was begun; answers whether there is one. */
	goOn(): boolean;
}

/** The statements that make `table` as the store's is, and its indexes, each with `suffix` after its name. */
function statementsFor(
	table: string,
	suffix: string,
): { readonly table: string; readonly indexes: Map<string, string> } {
	const indexes = new Map<string, string>();
	let made = "";
	for (const sql of computeStoreSchema("sqlite")) {
		if (sql.startsWith("CREATE TABLE")) made = sql.replace(LIVE, table);
		const index = /^(CREATE (?:UNIQUE )?INDEX IF NOT EXISTS )(\w+) ON compute_api_records (.*)$/s.exec(sql);
		if (index !== null) indexes.set(String(index[2]), `${index[1]}${index[2]}${suffix} ON ${table} ${index[3]}`);
	}
	return { table: made, indexes };
}

const COLUMNS = ["kind", "id", "seq", "version", "data"];
const TRIGGERS = {
	compute_api_records_copy_insert: `AFTER INSERT ON ${LIVE} BEGIN
		INSERT OR REPLACE INTO ${NEXT} (rowid, ${COLUMNS.join(", ")}) VALUES (new.rowid, ${COLUMNS.map((name) => `new.${name}`).join(", ")});
	END`,
	// One not copied yet isn't there to change, and is copied as it is by then.
	compute_api_records_copy_update: `AFTER UPDATE ON ${LIVE} BEGIN
		UPDATE OR REPLACE ${NEXT} SET ${COLUMNS.map((name) => `${name} = new.${name}`).join(", ")} WHERE rowid = old.rowid;
	END`,
	compute_api_records_copy_delete: `AFTER DELETE ON ${LIVE} BEGIN
		DELETE FROM ${NEXT} WHERE rowid = old.rowid;
	END`,
};

export function createIndexCopier(
	storage: CopyStorage,
	options: {
		/** Keeps the object up for it: `ctx.waitUntil`. */
		readonly background: (work: Promise<void>) => void;
		/** Ends a copy that was begun and begins none (`KANTEL_INDEX_COPY=off`). */
		readonly off?: boolean;
		readonly now?: () => number;
		readonly pause?: (ms: number) => Promise<void>;
	},
): IndexCopier {
	const { sql, kv } = storage;
	const now = options.now ?? Date.now;
	const pause = options.pause ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	let running = false;
	let saidWaiting = false;
	/** What the next part may come to, and how many in a row were slow. */
	let bytes = FIRST_PART;
	let slow = 0;

	const run = (query: string, ...bindings: (string | number)[]) =>
		sql.exec(query, ...bindings).toArray() as { readonly [column: string]: unknown }[];
	const state = () => kv.get(STATE_KEY) as State | undefined;
	/** The indexes there are, and the table each is on. */
	const indexes = () =>
		new Map(
			run("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index'").map((row) => [
				String(row.name),
				String(row.tbl_name),
			]),
		);

	/**
	 * Keeps the plain names of the copies the store has of its indexes, and of no others, on the table that is always
	 * empty. One the copy was begun without, by another version, is still missing, and a later copy makes it.
	 */
	function keepNames(): void {
		const names = statementsFor(NAMES, "");
		const there = indexes();
		const copied = new Set([...there].filter(([, table]) => table === LIVE).map(([name]) => name.replace(/_\d+$/, "")));
		const kept = [...names.indexes].filter(([name]) => copied.has(name) && !there.has(name));
		if (kept.length > 0) for (const statement of [names.table, ...kept.map(([, text]) => text)]) run(statement);
		for (const [name, table] of there)
			if (table === NAMES && name.startsWith(LIVE) && !copied.has(name)) run(`DROP INDEX ${name}`);
	}

	/** The `rowid` a part after `after` ends at, or undefined if there are none: the sizes are read from rows' headers. */
	function partEnd(table: string, after: number, bytes: number): number | undefined {
		const rows = run(
			`SELECT rowid AS at, octet_length(data) AS size FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
			after,
			Math.max(1, Math.floor(bytes / ROW_BYTES)),
		);
		let end: number | undefined;
		let size = 0;
		for (const row of rows) {
			size += Number(row.size) + ROW_BYTES;
			if (end !== undefined && size > bytes) break;
			end = Number(row.at);
		}
		return end;
	}

	/** Ends a copy before its swap: the first table stays the store, and the second is emptied as the first would be. */
	function stop(why: string): void {
		storage.transactionSync(() => {
			for (const name of Object.keys(TRIGGERS)) run(`DROP TRIGGER IF EXISTS ${name}`);
			run(`ALTER TABLE ${NEXT} RENAME TO ${OLD}`);
			kv.put(STATE_KEY, { stage: "empty", after: -1, runs: 0 } satisfies State);
			kv.put(STOPPED_KEY, { why, at: now() });
		});
		console.error(`kantel: stopped copying the compute store to its new indexes, and it is as it was: ${why}`);
	}

	/** How many of the rows after `after` and up to `end` differ between the two tables. */
	function differing(after: number, end: number): number {
		const within = (table: string) => `SELECT count(*) FROM ${table} WHERE rowid > ?1 AND rowid <= ?2`;
		const [row] = run(
			`SELECT (${within(LIVE)}) AS live, (${within(NEXT)}) AS next, (
				SELECT count(*) FROM ${LIVE} AS a CROSS JOIN ${NEXT} AS b ON b.rowid = a.rowid
				WHERE a.rowid > ?1 AND a.rowid <= ?2 AND ${COLUMNS.map((name) => `a.${name} = b.${name}`).join(" AND ")}
			) AS same`,
			after,
			end,
		);
		return Math.max(Number(row?.live), Number(row?.next)) - Number(row?.same);
	}

	function swap(): void {
		for (const name of Object.keys(TRIGGERS)) run(`DROP TRIGGER ${name}`);
		run(`ALTER TABLE ${LIVE} RENAME TO ${OLD}`);
		run(`ALTER TABLE ${NEXT} RENAME TO ${LIVE}`);
		keepNames();
	}

	/** One part, in one transaction with its place: what to say of it, if anything, or why the copy can't go on. */
	function part(): { readonly say?: string; readonly wrong?: string } {
		return storage.transactionSync(() => {
			const { stage, after } = state() as State;
			const to = (next: Omit<State, "runs">) => kv.put(STATE_KEY, { ...next, runs: 0 });
			const table = stage === "empty" ? OLD : LIVE;
			const end = partEnd(table, after, bytes);
			// The part that reaches the newest row ends its stage too, or one that always has new rows would never end it.
			const [newest] = run(`SELECT max(rowid) AS at FROM ${table}`);
			const last = end === undefined || end === Number(newest?.at);
			if (stage !== "empty" && sql.databaseSize > OBJECT_STORAGE_LIMIT * FULL)
				return { wrong: "the object is nearly full" };
			if (stage === "copy") {
				// One written since the copy began is there already, as it is now.
				if (end !== undefined)
					run(
						`INSERT OR REPLACE INTO ${NEXT} (rowid, ${COLUMNS.join(", ")}) SELECT rowid, ${COLUMNS.join(", ")} FROM ${LIVE}
							WHERE rowid > ? AND rowid <= ? ORDER BY rowid`,
						after,
						end,
					);
				to(last ? { stage: "check", after: -1 } : { stage, after: end });
				return last ? { say: "copied the compute store, and is comparing the two" } : {};
			}
			if (stage === "check") {
				const different = differing(after, last ? Number.MAX_SAFE_INTEGER : end);
				if (different > 0) return { wrong: `${different} records differ after rowid ${after}` };
				if (!last) {
					to({ stage, after: end });
					return {};
				}
				swap();
				to({ stage: "empty", after: -1 });
				return { say: "swapped the compute store for its copy, which has every index, and is emptying the old one" };
			}
			if (end !== undefined) {
				run(`DELETE FROM ${OLD} WHERE rowid <= ?`, end);
				to({ stage, after: end });
				return {};
			}
			run(`DROP TABLE ${OLD}`);
			keepNames();
			kv.delete(STATE_KEY);
			return { say: "emptied and dropped the compute store's old table" };
		});
	}

	/** Parts one after another, until there are none left or `RUN_MS` is up. */
	async function parts(): Promise<void> {
		const from = state() as State;
		if (from.runs === FAILED_RUNS) {
			const why = `${FAILED_RUNS} runs in a row did nothing`;
			if (from.stage !== "empty") return stop(why);
			// Nothing waits for that table to go: left as it is, until the switch has been off.
			kv.put(STATE_KEY, { ...from, runs: FAILED_RUNS + 1 } satisfies State);
			return console.error(`kantel: gave up emptying ${OLD}, and the compute store is whole without it: ${why}`);
		}
		// Kept before the first part, so that one the object is reset under is counted.
		kv.put(STATE_KEY, { ...from, runs: from.runs + 1 } satisfies State);
		await storage.sync();
		const until = now() + RUN_MS;
		// Smaller after a run that did nothing, whichever object that was in.
		if (from.runs > 0) bytes = Math.min(bytes, FIRST_PART / 4 ** from.runs);
		while (now() < until) {
			const began = now();
			const { say, wrong } = part();
			if (wrong !== undefined) return stop(wrong);
			await storage.sync();
			const took = now() - began;
			if (say !== undefined) console.log(`kantel: ${say}`, JSON.stringify({ bytes: sql.databaseSize }));
			const left = state();
			if (left === undefined) return;
			slow = took > SLOW_PART_MS ? slow + 1 : 0;
			if (slow === SLOW_PARTS && left.stage !== "empty")
				return stop(`${slow} parts in a row took over ${SLOW_PART_MS} ms`);
			bytes *= Math.min(2, Math.max(0.25, PART_MS / Math.max(1, took)));
			bytes = Math.min(LARGEST_PART, Math.max(ROW_BYTES, bytes));
			await pause(Math.max(PAUSE_MS, took));
		}
		const left = state() as State;
		const [last] = run(`SELECT max(rowid) AS at FROM ${left.stage === "empty" ? OLD : LIVE}`);
		console.log(
			"kantel: the compute store's move to its new indexes goes on",
			JSON.stringify({ stage: left.stage, after: left.after, of: Number(last?.at ?? 0), bytes: sql.databaseSize }),
		);
	}

	return {
		begin() {
			const size = sql.databaseSize;
			const stopped = kv.get(STOPPED_KEY);
			// An old table it gave up emptying is in the way: the next copy's would need its name.
			const left = state() !== undefined;
			if (options.off || stopped !== undefined || left || size * ROOM_FOR > OBJECT_STORAGE_LIMIT * FULL) {
				if (!saidWaiting) {
					const why = options.off
						? "it is switched off"
						: stopped !== undefined
							? "it was stopped"
							: left
								? `${OLD} is still to be emptied`
								: "there is no room";
					console.warn(
						`kantel: the compute store isn't copied to its new indexes: ${why}`,
						JSON.stringify({ bytes: size, stopped }),
					);
				}
				saidWaiting = true;
				return false;
			}
			storage.transactionSync(() => {
				const there = [...indexes().keys()];
				let number = 2;
				while (there.some((name) => name.startsWith(LIVE) && name.endsWith(`_${number}`))) number += 1;
				const next = statementsFor(NEXT, `_${number}`);
				for (const statement of [next.table, ...next.indexes.values()]) run(statement);
				for (const [name, trigger] of Object.entries(TRIGGERS)) run(`CREATE TRIGGER ${name} ${trigger}`);
				kv.put(STATE_KEY, { stage: "copy", after: -1, runs: 0 } satisfies State);
			});
			console.log("kantel: began to copy the compute store to its new indexes", JSON.stringify({ bytes: size }));
			return true;
		},
		goOn() {
			const at = state();
			if (options.off) {
				if (at !== undefined && at.stage !== "empty") stop("it was switched off");
				// Switched on again, it may begin again, or go on with a table it gave up emptying.
				else if (at !== undefined && at.runs > 0) kv.put(STATE_KEY, { ...at, runs: 0 } satisfies State);
				if (kv.get(STOPPED_KEY) !== undefined) kv.delete(STOPPED_KEY);
				return false;
			}
			if (at === undefined || at.runs > FAILED_RUNS) return false;
			if (!running) {
				running = true;
				options.background(
					parts()
						.catch((error: unknown) => console.error("kantel: a part of copying the compute store failed", error))
						.finally(() => {
							running = false;
						}),
				);
			}
			return true;
		},
	};
}
