/**
 * Removes `templateBoot` (how a template boots) from the records of sandboxes deleted before a delete dropped it
 * itself. Only making a sandbox again reads it, which a deleted one never is, and it is most of what such a record
 * takes. Done once for each object, in the background and a few records at a time; once every deployment's log says it
 * is finished, this file can go.
 */
import type { ObjectSqlLike } from "./audit-outbox.ts";

/** How many records one batch looks at. Those of a template with a long setup are tens of kilobytes each. */
export const TRIM_BATCH = 25;
/** Between two batches, for the calls waiting meanwhile. */
const PAUSE_MS = 50;
/** How long after a batch failed it goes on. */
export const TRIM_AGAIN_MS = 3_600_000;
/** Among the object's own keys: the `seq` to go on from, or `true` once finished. */
const PLACE_KEY = "kantel:deleted-boots";

/** The last `seq` of the next batch, from the index alone. */
const BATCH_SQL = `SELECT max(seq) AS last FROM (
		SELECT seq FROM compute_api_records WHERE kind = 'sandboxes' AND seq > ? ORDER BY seq LIMIT ${TRIM_BATCH}
	)`;
const TRIM_SQL = `UPDATE compute_api_records SET data = json_remove(data, '$.templateBoot')
	WHERE kind = 'sandboxes' AND seq > ? AND seq <= ?
		AND json_extract(data, '$.state') = 'deleted' AND json_type(data, '$.templateBoot') IS NOT NULL
	RETURNING 1`;

export interface BootTrimmer {
	/** Goes on with it unless it is running or finished: the promise is for the object to stay up for. It never fails. */
	trim(): Promise<void> | undefined;
	/** When to call again, once a batch has failed. */
	readonly retryAt: number | undefined;
}

export function createBootTrimmer(
	storage: {
		readonly sql: ObjectSqlLike;
		readonly kv: { get(key: string): unknown; put(key: string, value: number | true): void };
		/** Runs `work` in one transaction. */
		transactionSync(work: () => void): void;
		/** Resolves once what was written is stored, so batches never pile up unwritten. */
		sync(): Promise<void>;
	},
	options: { readonly now?: () => number; readonly pause?: () => Promise<void> } = {},
): BootTrimmer {
	const now = options.now ?? Date.now;
	const pause = options.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, PAUSE_MS)));
	let running = false;
	let finished = false;
	let retryAt: number | undefined;

	/** One batch, kept together with its place: its last `seq` and how many it trimmed, or undefined once none is left. */
	function batch(after: number): { readonly last: number; readonly trimmed: number } | undefined {
		let done: { readonly last: number; readonly trimmed: number } | undefined;
		storage.transactionSync(() => {
			const [{ last }] = storage.sql.exec(BATCH_SQL, after).toArray() as [{ last: number | null }];
			if (last !== null) {
				done = { last, trimmed: storage.sql.exec(TRIM_SQL, after, last).toArray().length };
			}
			storage.kv.put(PLACE_KEY, done?.last ?? true);
		});
		return done;
	}

	async function run(from: number): Promise<void> {
		let trimmed = 0;
		for (let after = from; ; ) {
			const done = batch(after);
			await storage.sync();
			if (done === undefined) break;
			trimmed += done.trimmed;
			after = done.last;
			await pause();
		}
		finished = true;
		console.log(`kantel: trimmed ${trimmed} deleted sandboxes' records since this object started, and finished`);
	}

	return {
		get retryAt() {
			return retryAt;
		},
		trim() {
			if (running || finished || (retryAt !== undefined && now() < retryAt)) return undefined;
			running = true;
			retryAt = undefined;
			const go = async () => {
				const place = storage.kv.get(PLACE_KEY);
				if (place === true) finished = true;
				else await run(typeof place === "number" ? place : -1);
			};
			return go()
				.catch((error: unknown) => {
					retryAt = now() + TRIM_AGAIN_MS;
					console.error("kantel: could not trim the deleted sandboxes' records", error);
				})
				.finally(() => {
					running = false;
				});
		},
	};
}
