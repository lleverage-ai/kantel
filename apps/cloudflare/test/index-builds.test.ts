import { migrateComputeStore, missingComputeIndexes } from "@kantel/compute/sql";
import type { SqlDriver } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BUILD_EVERY_MS,
	BUILD_UP_TO_BYTES,
	createIndexBuilder,
	LOOK_AGAIN_MS,
	SLOW_BUILD_MS,
	TRY_AGAIN_MS,
} from "../src/index-builds.ts";

describe("the compute store's missing indexes", () => {
	const closing: (() => Promise<void>)[] = [];
	let at = 0;
	beforeEach(() => {
		at = 1_800_000_000_000;
		vi.spyOn(console, "log").mockImplementation(() => undefined);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		vi.spyOn(console, "error").mockImplementation(() => undefined);
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const close of closing.splice(0)) await close();
	});

	/** A store without some of its indexes, and the object's storage around it. */
	async function store(without: readonly string[], databaseSize = 1_000) {
		const database = await nodeSqliteDatabase.open();
		closing.push(() => database.close());
		await migrateComputeStore(database.driver);
		for (const name of without) await database.driver.batch([{ sql: `DROP INDEX ${name}` }]);
		const kept = new Map<string, unknown>();
		const storage = {
			sql: { databaseSize },
			kv: { get: (key: string) => kept.get(key), put: (key: string, value: unknown) => void kept.set(key, value) },
		};
		const missing = async () => (await missingComputeIndexes(database.driver)).map(({ name }) => name);
		return {
			driver: database.driver,
			storage,
			missing,
			builder: (driver: SqlDriver = database.driver) => createIndexBuilder(storage, driver, () => at),
		};
	}
	const TWO = ["compute_api_records_sandboxes_by_state", "compute_api_records_events_by_account_seq"];

	it("has nothing to do in a store that has them all", async () => {
		const { builder } = await store([]);
		expect(await builder().pass()).toBeUndefined();
	});

	it("builds them one at a time, minutes apart, whichever object it is by then", async () => {
		const { builder, missing } = await store(TWO);
		expect(await builder().pass()).toBe(at + BUILD_EVERY_MS);
		expect(await missing()).toEqual([TWO[1]]);
		// An object evicted since keeps to the same time.
		at += 1_000;
		const woken = builder();
		expect(await woken.pass()).toBe(at - 1_000 + BUILD_EVERY_MS);
		expect(await missing()).toEqual([TWO[1]]);
		at += BUILD_EVERY_MS;
		expect(await woken.pass()).toBeUndefined();
		expect(await missing()).toEqual([]);
	});

	it("waits for a store that is too large to shrink", async () => {
		const { builder, missing, storage } = await store(TWO, BUILD_UP_TO_BYTES + 1);
		const waiting = builder();
		expect(await waiting.pass()).toBe(at + LOOK_AGAIN_MS);
		expect(await missing()).toEqual(TWO);
		storage.sql.databaseSize = BUILD_UP_TO_BYTES;
		expect(await waiting.pass()).toBe(at + LOOK_AGAIN_MS);
		at += LOOK_AGAIN_MS;
		await waiting.pass();
		expect(await missing()).toEqual([TWO[1]]);
	});

	it("builds no more in a store as large as one a build was slow in, whichever object it is by then", async () => {
		const { builder, driver, missing, storage } = await store(TWO, 1_000_000);
		const slow: SqlDriver = {
			...driver,
			batch: async (statements) => {
				at += SLOW_BUILD_MS + 1;
				return driver.batch(statements);
			},
		};
		await builder(slow).pass();
		expect(await missing()).toEqual([TWO[1]]);
		at += BUILD_EVERY_MS;
		storage.sql.databaseSize = 900_000;
		expect(await builder().pass()).toBe(at + LOOK_AGAIN_MS);
		expect(await missing()).toEqual([TWO[1]]);
		storage.sql.databaseSize = 700_000;
		await builder().pass();
		expect(await missing()).toEqual([]);
	});

	it("builds none for a day after one that didn't end, which it had kept the start of", async () => {
		const { builder, driver, missing } = await store(TWO);
		const steps: string[] = [];
		const reset: SqlDriver = {
			...driver,
			flush: async () => void steps.push("kept"),
			batch: async () => {
				steps.push("build");
				throw new Error("storage operation exceeded timeout which caused object to be reset");
			},
		};
		await builder(reset).pass();
		expect(steps).toEqual(["kept", "build"]);
		const until = at + TRY_AGAIN_MS;
		at += BUILD_EVERY_MS;
		expect(await builder().pass()).toBe(until);
		expect(await missing()).toEqual(TWO);
		at = until;
		await builder().pass();
		expect(await missing()).toEqual([TWO[1]]);
	});
});
