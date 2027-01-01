/**
 * Builds the compute store's missing indexes, and drops those they replace, once the stack object is up. Building one reads the whole of the object's
 * table with nothing else answered meanwhile, so a large store starts without them (`migrateComputeStore`), and they are
 * built from its alarm: one at a time, minutes apart, and only in a store small enough that each takes seconds.
 */
import { pendingIndexChanges } from "@kantel/compute/sql";
import type { SqlDriver } from "@kantel/sql";

/**
 * The largest store an index is built in. In one of 10 GB it takes over a minute, which is when the object is reset; with
 * nearly 2 million records, 2.7 GB on a local disk read afresh each time, 2.7 s and 3.9 s at most.
 */
export const BUILD_UP_TO_BYTES = 4 * 1024 ** 3;
/** A build that takes longer than this holds calls up too long: none is begun again in a store nearly as large. */
export const SLOW_BUILD_MS = 10_000;
/** How much smaller a store must be than one a build was slow in. */
const SMALLER = 0.75;
/** Between one index and the next, so what was held up meanwhile is answered first. */
export const BUILD_EVERY_MS = 2 * 60_000;
/** How soon a store no index can be built in now is looked at again. */
export const LOOK_AGAIN_MS = 3_600_000;
/** How long none is built after a build that didn't end: it failed, or the object was reset under it. */
export const TRY_AGAIN_MS = 24 * 3_600_000;
/** When each was last begun, by name, among the object's own keys, so an evicted or reset one goes on from there. */
const BEGUN_KEY = "kantel:index-builds";
/** How large the store was, in bytes, when a build was slow in it, among the same keys. */
const SLOW_KEY = "kantel:index-builds-slow";

export interface IndexBuilder {
	/** Makes one change if it is time (`pendingIndexChanges`), and answers when to call again: undefined once none is left. */
	pass(): Promise<number | undefined>;
}

export function createIndexBuilder(
	storage: {
		readonly sql: { readonly databaseSize: number };
		readonly kv: {
			get(key: string): unknown;
			put(key: string, value: Readonly<Record<string, number>> | number): void;
		};
	},
	driver: SqlDriver,
	now: () => number = Date.now,
): IndexBuilder {
	let due: number | undefined = 0;
	let saidTooLarge = false;

	async function build(): Promise<number | undefined> {
		const [next, ...others] = await pendingIndexChanges(driver);
		if (next === undefined) return undefined;
		const bytes = storage.sql.databaseSize;
		const slowAt = storage.kv.get(SLOW_KEY);
		if (bytes > Math.min(BUILD_UP_TO_BYTES, typeof slowAt === "number" ? slowAt * SMALLER : BUILD_UP_TO_BYTES)) {
			if (!saidTooLarge) {
				console.warn(
					`kantel: ${others.length + 1} index changes wait for the store to shrink`,
					JSON.stringify({ bytes }),
				);
				saidTooLarge = true;
			}
			return now() + LOOK_AGAIN_MS;
		}
		const begun = (storage.kv.get(BEGUN_KEY) ?? {}) as Readonly<Record<string, number>>;
		// One begun and still to do didn't end, and the next may not either: each could cost the object another reset.
		const unfinished = [next, ...others].map(({ name }) => (begun[name] ?? 0) + TRY_AGAIN_MS);
		const from = Math.max(...unfinished, ...Object.values(begun).map((at) => at + BUILD_EVERY_MS));
		if (now() < from) return from;
		storage.kv.put(BEGUN_KEY, { ...begun, [next.name]: now() });
		// Kept before the build begins, or a reset under it would undo this too, and every start would begin it again.
		await driver.flush?.();
		const started = now();
		await driver.batch([{ sql: next.sql }]);
		await driver.flush?.();
		const took = now() - started;
		if (took > SLOW_BUILD_MS) storage.kv.put(SLOW_KEY, bytes);
		console.log(
			`kantel: ${next.sql.startsWith("DROP") ? "dropped" : "built"} the index ${next.name} in ${took} ms`,
			JSON.stringify({ bytes, left: others.length }),
		);
		return others.length === 0 ? undefined : now() + BUILD_EVERY_MS;
	}

	return {
		async pass() {
			if (due === undefined || now() < due) return due;
			try {
				due = await build();
			} catch (error) {
				console.error("kantel: could not change an index", error);
				due = now() + LOOK_AGAIN_MS;
			}
			return due;
		},
	};
}
