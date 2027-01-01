/**
 * Builds the compute store's missing indexes, and drops those they replace, once the stack object is up. Building one
 * reads the whole of the object's table with nothing else answered meanwhile, so one with many records starts without
 * them (`migrateComputeStore`), and they are made from its alarm: one at a time, minutes apart, in a small store, and by
 * copying a large one in small parts (`index-copy.ts`).
 */
import { pendingIndexChanges } from "@kantel/compute/sql";
import type { SqlDriver } from "@kantel/sql";
import { type IndexCopier, RUN_EVERY_MS } from "./index-copy.ts";

/** The largest store an index is built in, in one go: far enough below where one holds calls up for seconds. */
export const BUILD_UP_TO_BYTES = 128 * 1024 ** 2;
/** A build that takes longer than this holds calls up too long: none is begun again in a store nearly as large. */
export const SLOW_BUILD_MS = 10_000;
/** How much smaller a store must be than one a build was slow in. */
const SMALLER = 0.75;
/** Between one index and the next, so what was held up meanwhile is answered first. */
export const BUILD_EVERY_MS = 2 * 60_000;
/** How soon a store no index can be made in now is looked at again. */
export const LOOK_AGAIN_MS = 3_600_000;
/** When each was last begun, by name, among the object's own keys, so an evicted or reset one keeps to the time between. */
const BEGUN_KEY = "kantel:index-builds";
/**
 * How large the store was, in bytes, when a build was slow in it, among the same keys. It is there from before a build
 * begins until it has ended in good time: one the object was reset under counts as slow, whether its index is there
 * afterwards or not.
 */
const SLOW_KEY = "kantel:index-builds-slow";

export interface IndexBuilder {
	/** Does the next of it if it is time, and answers when to call again: undefined once there is nothing to do. */
	pass(): Promise<number | undefined>;
}

export function createIndexBuilder(
	storage: {
		readonly sql: { readonly databaseSize: number };
		readonly kv: {
			get(key: string): unknown;
			put(key: string, value: Readonly<Record<string, number>> | number): void;
			delete(key: string): unknown;
		};
	},
	driver: SqlDriver,
	copier: IndexCopier,
	now: () => number = Date.now,
): IndexBuilder {
	let due: number | undefined = 0;

	async function build(): Promise<number | undefined> {
		if (copier.goOn()) return now() + RUN_EVERY_MS;
		const changes = await pendingIndexChanges(driver);
		const bytes = storage.sql.databaseSize;
		const slowAt = storage.kv.get(SLOW_KEY);
		if (bytes > Math.min(BUILD_UP_TO_BYTES, typeof slowAt === "number" ? slowAt * SMALLER : BUILD_UP_TO_BYTES)) {
			// Dropping one goes through all of it in one go too, and isn't worth a copy: one that is replaced stays, and
			// costs its writes, until a copy made for a missing one leaves it behind.
			if (!changes.some(({ sql }) => sql.startsWith("CREATE"))) return undefined;
			return now() + (copier.begin() && copier.goOn() ? RUN_EVERY_MS : LOOK_AGAIN_MS);
		}
		const [next, ...others] = changes;
		if (next === undefined) return undefined;
		const begun = (storage.kv.get(BEGUN_KEY) ?? {}) as Readonly<Record<string, number>>;
		const from = Math.max(0, ...Object.values(begun).map((at) => at + BUILD_EVERY_MS));
		if (now() < from) return from;
		storage.kv.put(BEGUN_KEY, { ...begun, [next.name]: now() });
		storage.kv.put(SLOW_KEY, bytes);
		// Kept before the build begins, or a reset under it would undo this too, and every start would begin it again.
		await driver.flush?.();
		const started = now();
		await driver.batch([{ sql: next.sql }]);
		await driver.flush?.();
		const took = now() - started;
		if (took <= SLOW_BUILD_MS) {
			if (typeof slowAt === "number") storage.kv.put(SLOW_KEY, slowAt);
			else storage.kv.delete(SLOW_KEY);
		}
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
