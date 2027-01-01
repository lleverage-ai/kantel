/** What a store removes once nothing can read it (`ExpiryWrites`), and that it needs no scan and no index of its own. */
import type { SqlDriver, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase, pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore, type ExpiryWrites } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

const closers: (() => unknown)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

interface Row {
	readonly id: string;
	readonly [field: string]: unknown;
}

/** What a test uses of a store. */
function using(store: ComputeStore) {
	const put = async (kind: keyof ComputeStore, rows: readonly Row[]) => {
		for (const row of rows) await (store[kind] as { put(row: Row): Promise<unknown> }).put(row);
	};
	const ids = async (kind: keyof ComputeStore) =>
		(await (store[kind] as { list(): Promise<Row[]> }).list()).map(({ id }) => id).sort();
	return { expiry: store.expiry, put, ids };
}

async function open(
	kind: typeof nodeSqliteDatabase = nodeSqliteDatabase,
	before: (sql: string) => Promise<void> = async () => {},
) {
	const database = await kind.open();
	closers.push(() => database.close());
	await migrateComputeStore(database.driver);
	const seen: { sql: string; params: readonly SqlValue[] }[] = [];
	let flushes = 0;
	const driver: SqlDriver = {
		...database.driver,
		query: async (sql, params = []) => {
			await before(sql);
			seen.push({ sql, params });
			return database.driver.query(sql, params);
		},
		flush: async () => {
			flushes += 1;
		},
	};
	return { ...using(createSqlComputeStore(driver)), seen, driver: database.driver, flushes: () => flushes };
}

const HOUR = 3_600_000;

it("is removed by the sweep, once an hour, with nothing a caller can still read", async () => {
	const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
	closers.push(() => log.mockRestore());
	const database = await nodeSqliteDatabase.open();
	closers.push(() => database.close());
	await migrateComputeStore(database.driver);
	const store = createSqlComputeStore(database.driver);
	let clock = Date.UTC(2026, 11, 30, 12);
	const api = createComputeApi({ backend: createStubBackend(), store, now: () => clock });
	closers.push(() => api.service.close());
	const at = clock;
	await store.sandboxes.put({ id: "sbx_a", state: "deleted", createdAt: at, runs: [{ from: at, to: at }] } as never);
	await store.commands.put({ id: "cmd_a", sandboxId: "sbx_a", startedAt: at } as never);
	await store.idempotency.put({ id: "key_a", createdAt: at, body: "{}" });
	await store.joinTokens.put({
		id: "hjt_unused",
		tokenHash: "hash_unused",
		labels: {},
		expiresAt: at + HOUR,
		createdAt: at,
	});
	await store.joinTokens.put({
		id: "hjt_spent",
		tokenHash: "hash_spent",
		labels: {},
		expiresAt: at + HOUR,
		createdAt: at,
		usedAt: at + 1_000,
		hostId: "host_1",
	});
	// More than go at a time, and one that lasts.
	for (let n = 0; n <= 250; n += 1) {
		const expiresAt = at + (n === 0 ? 100 * HOUR : HOUR);
		await store.fileUrls.put({ id: `url_${n}`, sandboxId: "sbx_a", path: "/a", method: "GET", expiresAt } as never);
	}
	const left = async () => [
		(await store.commands.list()).length,
		(await store.idempotency.list()).length,
		(await store.joinTokens.list()).length,
		(await store.fileUrls.list()).length,
	];

	clock = at + 24 * HOUR;
	await api.service.sweep();
	await vi.waitFor(async () => expect(await left()).toEqual([1, 1, 1, 1]));
	// Within the hour of that look, nothing is looked at again.
	clock += HOUR / 2;
	await api.service.sweep();
	expect(await left()).toEqual([1, 1, 1, 1]);
	clock += HOUR;
	await vi.waitFor(async () => {
		// The look before may still be ending.
		await api.service.sweep();
		expect(await left()).toEqual([0, 0, 1, 1]);
	});
	expect(await store.sandboxes.get("sbx_a")).toBeDefined();
	expect((await store.joinTokens.get("hjt_spent"))?.hostId).toBe("host_1");
	expect(await store.joinTokens.get("hjt_unused")).toBeUndefined();
});

async function all<At>(first: At, batch: (at: At) => Promise<{ readonly removed: number; readonly next?: At }>) {
	const batches: number[] = [];
	for (let at: At | undefined = first; at !== undefined; ) {
		const done: { readonly removed: number; readonly next?: At } = await batch(at);
		batches.push(done.removed);
		at = done.next;
	}
	return batches;
}
const commandsBefore = (expiry: ExpiryWrites, before: number) =>
	all("", (at) => expiry.pruneCommandsOfDeleted(at, before));

/** Every store there is. */
const STORES = [
	["memory", async () => using(createMemoryStore())],
	["SQLite", () => open()],
	["Postgres", () => open(pgliteDatabase)],
] as const satisfies readonly (readonly [string, () => Promise<ReturnType<typeof using>>])[];

describe("what a store removes past its time", () => {
	it("removes old idempotency keys a batch at a time, and stops at the first that is newer", async () => {
		const { expiry, put, ids, seen, flushes } = await open();
		await put("idempotency", [
			...Array.from({ length: 60 }, (_, at) => ({ id: `old_${at}`, createdAt: at, body: "{}" })),
			...Array.from({ length: 60 }, (_, at) => ({ id: `new_${at}`, createdAt: 1_000 + at, body: "{}" })),
		]);
		seen.length = 0;
		expect(await all(0, (at) => expiry.pruneOldest("idempotency", at, 1_000))).toEqual([25, 25, 10]);
		expect((await ids("idempotency")).filter((id) => id.startsWith("old"))).toEqual([]);
		expect(await ids("idempotency")).toHaveLength(60);
		expect(flushes()).toBe(3);
		// With nothing old left, one look at the oldest says so.
		seen.length = 0;
		expect(await all(0, (at) => expiry.pruneOldest("idempotency", at, 1_000))).toEqual([0]);
		expect(seen).toHaveLength(1);
	});

	it.each(STORES)("keeps the key of a call still at work, however old (%s)", async (_name, make) => {
		const { expiry, put, ids } = await make();
		await put("idempotency", [
			{ id: "failed", createdAt: 1, claim: "a", claimExpiresAt: 0 },
			{ id: "at_work", createdAt: 2, claim: "b", claimExpiresAt: 150 },
			{ id: "answered", createdAt: 3, body: "{}" },
		]);
		expect(await all(0, (at) => expiry.pruneOldest("idempotency", at, 100))).toEqual([2]);
		expect(await ids("idempotency")).toEqual(["at_work"]);
	});

	it.each([
		["SQLite", nodeSqliteDatabase],
		["Postgres", pgliteDatabase],
	] as const)("leaves what took an old one's place as it was being removed (%s)", async (_name, kind) => {
		let meanwhile: (() => Promise<void>) | undefined;
		const { expiry, put, ids } = await open(kind, async (sql) => {
			if (!sql.startsWith("DELETE")) return;
			const now = meanwhile;
			meanwhile = undefined;
			await now?.();
		});
		await put("idempotency", [
			{ id: "old", createdAt: 1, body: "{}" },
			{ id: "again", createdAt: 2, body: "{}" },
		]);
		meanwhile = () => put("idempotency", [{ id: "again", createdAt: 150, claim: "a", claimExpiresAt: 160 }]);
		expect(await all(0, (at) => expiry.pruneOldest("idempotency", at, 100))).toEqual([1]);
		expect(await ids("idempotency")).toEqual(["again"]);
		await put("deliveries", [{ id: "dlv_a", createdAt: 1, state: "failed" }]);
		meanwhile = () => put("deliveries", [{ id: "dlv_a", createdAt: 1, state: "pending" }]);
		expect(await all(0, (at) => expiry.pruneOldest("deliveries", at, 100))).toEqual([0]);
		expect(await ids("deliveries")).toEqual(["dlv_a"]);
	});

	it.each(STORES)("keeps a delivery still pending, however old, and goes on past it (%s)", async (_name, make) => {
		const { expiry, put, ids } = await make();
		await put(
			"deliveries",
			Array.from({ length: 80 }, (_, at) => ({
				id: `dlv_${String(at).padStart(2, "0")}`,
				createdAt: at,
				state: at < 30 ? "pending" : at % 2 === 0 ? "delivered" : "failed",
			})),
		);
		const removed = await all(0, (at) => expiry.pruneOldest("deliveries", at, 70));
		expect(removed.reduce((sum, count) => sum + count, 0)).toBe(40);
		const kept = await ids("deliveries");
		expect(kept).toHaveLength(40);
		expect(kept.slice(0, 30).every((id) => Number(id.slice(4)) < 30)).toBe(true);
	});

	it.each(STORES)(
		"removes the commands of sandboxes deleted a while ago or gone, and no other's (%s)",
		async (_name, make) => {
			const { expiry, put, ids } = await make();
			await put("sandboxes", [
				{
					id: "sbx_long",
					state: "deleted",
					createdAt: 1,
					runs: [
						{ from: 2, to: 5 },
						{ from: 6, to: 90 },
					],
				},
				{
					id: "sbx_lately",
					state: "deleted",
					createdAt: 1,
					runs: [
						{ from: 2, to: 5 },
						{ from: 6, to: 150 },
					],
				},
				{ id: "sbx_never_ran", state: "deleted", createdAt: 1, runs: [] },
				{ id: "sbx_stopped", state: "stopped", createdAt: 1, runs: [{ from: 2, to: 5 }] },
				{ id: "sbx_running", state: "running", createdAt: 1, runs: [{ from: 2 }] },
			]);
			const of = (sandboxId: string, count: number) =>
				Array.from({ length: count }, (_, at) => ({ id: `${sandboxId}_${at}`, sandboxId, startedAt: 3, stdout: "x" }));
			await put("commands", [
				...of("sbx_long", 60),
				...of("sbx_lately", 2),
				...of("sbx_never_ran", 1),
				...of("sbx_stopped", 3),
				...of("sbx_running", 3),
				...of("sbx_gone", 2),
			]);
			const removed = await commandsBefore(expiry, 100);
			expect(removed.reduce((sum, count) => sum + count, 0)).toBe(63);
			expect(new Set((await ids("commands")).map((id) => id.replace(/_\d+$/, "")))).toEqual(
				new Set(["sbx_lately", "sbx_stopped", "sbx_running"]),
			);
		},
	);

	it("bounds a batch by its bytes too", async () => {
		const { expiry, put, ids } = await open();
		await put("sandboxes", [{ id: "sbx_a", state: "deleted", createdAt: 1, runs: [] }]);
		await put(
			"commands",
			Array.from({ length: 6 }, (_, at) => ({ id: `cmd_${at}`, sandboxId: "sbx_a", stdout: "x".repeat(1_500_000) })),
		);
		expect(await commandsBefore(expiry, 100)).toEqual([2, 2, 2, 0]);
		expect(await ids("commands")).toEqual([]);
		await put(
			"idempotency",
			Array.from({ length: 3 }, (_, at) => ({ id: `key_${at}`, createdAt: at, body: "x".repeat(3_000_000) })),
		);
		expect(await all(0, (at) => expiry.pruneOldest("idempotency", at, 100))).toEqual([1, 1, 1]);
	});

	it.each(STORES)(
		"removes expired unused join tokens in batches, keeping spent and unexpired ones (%s)",
		async (name, make) => {
			const { expiry, put, ids } = await make();
			await put("joinTokens", [
				// Unexpired long-TTL token inserted first: must not stop later expired tokens from being pruned.
				{ id: "hjt_long", tokenHash: "h_long", labels: {}, createdAt: 1, expiresAt: 5_000 },
				// Spent token (needed by host enrolment lookups): kept forever even after expiresAt.
				{
					id: "hjt_spent",
					tokenHash: "h_spent",
					labels: {},
					createdAt: 2,
					expiresAt: 100,
					usedAt: 50,
					hostId: "host_1",
				},
				// 60 expired unused tokens to span multiple 25-row SQL batches.
				...Array.from({ length: 60 }, (_, at) => ({
					id: `hjt_exp_${String(at).padStart(2, "0")}`,
					tokenHash: `h_exp_${at}`,
					labels: {},
					createdAt: 10 + at,
					expiresAt: 500 + at,
				})),
				// Unexpired token inserted last.
				{ id: "hjt_fresh", tokenHash: "h_fresh", labels: {}, createdAt: 900, expiresAt: 2_000 },
			]);
			const removed = await all(0, (at) => expiry.pruneExpiredJoinTokens(at, 1_000));
			expect(removed.reduce((sum, count) => sum + count, 0)).toBe(60);
			if (name !== "memory") expect(removed.length).toBeGreaterThanOrEqual(3);
			expect(await ids("joinTokens")).toEqual(["hjt_fresh", "hjt_long", "hjt_spent"]);
		},
	);

	it("never deletes a join token spent concurrently between reading and deleting", async () => {
		const database = await nodeSqliteDatabase.open();
		closers.push(() => database.close());
		await migrateComputeStore(database.driver);
		const rawStore = createSqlComputeStore(database.driver);
		await rawStore.joinTokens.put({
			id: "hjt_race",
			tokenHash: "h_race",
			labels: {},
			createdAt: 1,
			expiresAt: 100,
		});
		let spentDuringDelete = false;
		const racingDriver: SqlDriver = {
			...database.driver,
			query: async (sql, params = []) => {
				if (sql.startsWith("DELETE FROM compute_api_records") && sql.includes("joinTokens") && !spentDuringDelete) {
					spentDuringDelete = true;
					await rawStore.joinTokens.update("hjt_race", (current) => ({
						...current,
						usedAt: 99,
						hostId: "host_race",
					}));
				}
				return database.driver.query(sql, params);
			},
		};
		const racingStore = createSqlComputeStore(racingDriver);
		const done = await racingStore.expiry.pruneExpiredJoinTokens(0, 1_000);
		expect(done.removed).toBe(0);
		expect((await rawStore.joinTokens.get("hjt_race"))?.hostId).toBe("host_race");
	});

	it("finds them all by indexes the store has, never by reading its commands' output", async () => {
		const { expiry, put, seen, driver } = await open();
		await put("sandboxes", [{ id: "sbx_a", state: "deleted", createdAt: 1, runs: [] }]);
		await put("commands", [{ id: "cmd_a", sandboxId: "sbx_a" }]);
		await put("joinTokens", [{ id: "hjt_a", tokenHash: "h_a", labels: {}, createdAt: 1, expiresAt: 50 }]);
		seen.length = 0;
		await commandsBefore(expiry, 100);
		await all(0, (at) => expiry.pruneOldest("idempotency", at, 100));
		await all(0, (at) => expiry.pruneOldest("deliveries", at, 100));
		await all(0, (at) => expiry.pruneExpiredJoinTokens(at, 100));
		const plans = await Promise.all(
			seen.map(async ({ sql, params }) =>
				(await driver.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params))
					.map(({ detail }) => detail)
					.join("; "),
			),
		);
		expect(plans.filter((plan) => /SCAN (?!CONSTANT ROW)/.test(plan))).toEqual([]);
		expect(plans[0]).toContain("USING COVERING INDEX compute_api_records_commands_by_sandbox_");
		// Prune commands batch uses the sandbox+startedAt index order directly without sorting remaining commands.
		const cmdPlan = plans.find(
			(_, index) => seen[index]?.sql.includes("octet_length") && seen[index]?.sql.includes("sandboxId"),
		);
		expect(cmdPlan).toContain("USING INDEX compute_api_records_commands_by_sandbox_started");
		expect(cmdPlan).not.toContain("TEMP B-TREE FOR ORDER BY");
	});

	it("prunes deleted sandbox commands in index order on Postgres without sorting", {
		timeout: pgliteDatabase.testTimeoutMs,
	}, async () => {
		const { expiry, put, seen, driver } = await open(pgliteDatabase);
		await put("sandboxes", [{ id: "sbx_a", state: "deleted", createdAt: 1, runs: [] }]);
		await put(
			"commands",
			Array.from({ length: 100 }, (_, i) => ({
				id: `cmd_${String(i).padStart(3, "0")}`,
				sandboxId: "sbx_a",
				startedAt: 1000 + i,
			})),
		);
		await driver.query("ANALYZE compute_api_records");
		seen.length = 0;
		const batch = await expiry.pruneCommandsOfDeleted("", 100);
		expect(batch.removed).toBe(25);
		const cmdQuery = seen.find((q) => q.sql.includes("octet_length") && q.sql.includes("sandboxId"));
		expect(cmdQuery).toBeDefined();
		const plan = (await driver.query(`EXPLAIN (ANALYZE, FORMAT TEXT) ${cmdQuery?.sql}`, cmdQuery?.params))
			.map((row) => String(row["QUERY PLAN"] ?? Object.values(row)[0]))
			.join("\n");
		expect(plan).toContain("compute_api_records_commands_by_sandbox_started");
		expect(plan).not.toMatch(/\bSort\b/);
	});
});
