// The compute plane's records behave the same in memory and on every SQL driver a target uses: records copied in and
// out, `list` oldest first by first insertion, and `update` atomic, so several gateways can share one database.
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import type { SqlDriver } from "@kantel/sql";
import { pgliteDatabase, testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import type { SandboxBackend } from "../src/backend.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { CLAIM_LAPSED, IDEMPOTENCY_CLAIM_MS } from "../src/service.ts";
import { createSqlComputeStore, migrateComputeStore, sqlCollection } from "../src/sql-store.ts";
import { type Collection, type ComputeStore, createMemoryStore, memoryCollection } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

interface Item {
	readonly id: string;
	readonly group: string;
	readonly done: boolean;
	readonly count: number;
	readonly tags: readonly string[];
}

/** An item as a test may change it behind the store's back. */
type Mutable = { id: string; group: string; done: boolean; count: number; tags: string[] };

const item = (id: string, group = "a", done = false, count = 0): Item => ({ id, group, done, count, tags: [] });

const ids = (records: readonly { readonly id: string }[]) => records.map((record) => record.id);

interface Opened {
	readonly store: ComputeStore;
	readonly items: Collection<Item>;
	/** Runs the migration again; absent in memory. */
	readonly migrate?: () => Promise<void>;
	/** Runs `then` once, just after the next read of one record a versioned write makes, before it writes; SQL only. */
	readonly afterVersionedRead?: (then: () => Promise<void>) => void;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function behaves(open: () => Promise<Opened>, sql: boolean) {
	it("gets, inserts and replaces a record, a replace keeping its place", async () => {
		const { items } = await open();
		await items.put(item("b"));
		await items.put(item("a"));
		await items.put(item("c"));
		expect(await items.get("a")).toEqual(item("a"));
		expect(await items.get("z")).toBeUndefined();
		await items.put({ ...item("a"), count: 5, tags: ["kept"] });
		expect(await items.get("a")).toEqual({ ...item("a"), count: 5, tags: ["kept"] });
		expect(ids(await items.list())).toEqual(["b", "a", "c"]);
	});

	it("lists by string, boolean and number fields, oldest first", async () => {
		const { items } = await open();
		await items.put(item("i1", "a", false));
		await items.put(item("i2", "b", true));
		await items.put(item("i3", "a", true));
		await items.put(item("i4", "a", false, 2));
		expect(ids(await items.list())).toEqual(["i1", "i2", "i3", "i4"]);
		expect(ids(await items.list({ group: "a" }))).toEqual(["i1", "i3", "i4"]);
		expect(ids(await items.list({ done: true }))).toEqual(["i2", "i3"]);
		expect(ids(await items.list({ group: "a", done: false }))).toEqual(["i1", "i4"]);
		expect(ids(await items.list({ count: 2 }))).toEqual(["i4"]);
		expect(ids(await items.list({ group: undefined, done: true }))).toEqual(["i2", "i3"]);
		expect(await items.list({ group: "z" })).toEqual([]);
		// A string never equals a number, though SQL's JSON text of the number is the same.
		expect(await items.list({ count: "2" } as unknown as Partial<Item>)).toEqual([]);
	});

	it("keeps and lists records holding a NUL or a lone surrogate, as a command's output may", async () => {
		const { items } = await open();
		const odd: Item = { ...item("odd"), tags: ["a\u0000b", "\ud800"] };
		await items.put(odd);
		await items.put(item("plain", "b"));
		expect(await items.get("odd")).toEqual(odd);
		expect(await items.list({ group: "a" })).toEqual([odd]);
		expect(ids(await items.list({ group: "b" }))).toEqual(["plain"]);
	});

	it("lists records with any of a field's values in one read, beside equal fields", async () => {
		const { items } = await open();
		const odd: Item = { ...item("odd", "c"), tags: ["a\u0000b", "\ud800"] };
		await items.put(item("i1", "a"));
		await items.put(item("i2", "b", true));
		await items.put(odd);
		await items.put(item("i4", "d", true));
		expect(ids(await items.list({}, { group: ["a", "c"] }))).toEqual(["i1", "odd"]);
		expect(await items.list({}, { group: ["c"] })).toEqual([odd]);
		expect(ids(await items.list({ done: true }, { group: ["b", "c", "d"] }))).toEqual(["i2", "i4"]);
		expect(ids(await items.list({ group: "a" }, { group: ["a", "b"] }))).toEqual(["i1"]);
		expect(ids(await items.list(undefined, { group: undefined }))).toEqual(["i1", "i2", "odd", "i4"]);
		expect(await items.list({}, { group: [] })).toEqual([]);
		expect(ids(await items.list({}, { done: [true] }))).toEqual(["i2", "i4"]);
	});

	it("lists in first-insertion order after replaces, updates and a delete", async () => {
		const { items } = await open();
		for (const id of ["x", "y", "z"]) await items.put(item(id));
		await items.put({ ...item("x"), count: 1 });
		await items.update("y", (current) => ({ ...current, count: 2 }));
		await items.delete("z");
		await items.put(item("w"));
		await items.put(item("z"));
		expect(ids(await items.list())).toEqual(["x", "y", "w", "z"]);
	});

	it("updates the record as it is, and writes nothing for an undefined change or a missing record", async () => {
		const { items } = await open();
		await items.put(item("a", "a", false, 1));
		const seen: Item[] = [];
		const updated = await items.update("a", (current) => {
			seen.push(current);
			return { ...current, count: current.count + 1 };
		});
		expect(seen).toEqual([item("a", "a", false, 1)]);
		expect(updated).toEqual(item("a", "a", false, 2));
		expect(await items.get("a")).toEqual(item("a", "a", false, 2));

		expect(await items.update("a", () => undefined)).toBeUndefined();
		expect(await items.get("a")).toEqual(item("a", "a", false, 2));

		let called = false;
		const missing = await items.update("nope", (current) => {
			called = true;
			return current;
		});
		expect(missing).toBeUndefined();
		expect(called).toBe(false);
		expect(await items.get("nope")).toBeUndefined();
		expect(ids(await items.list())).toEqual(["a"]);
	});

	it("deletes, answering whether there was one", async () => {
		const { items } = await open();
		await items.put(item("a"));
		expect(await items.delete("a")).toBe(true);
		expect(await items.delete("a")).toBe(false);
		expect(await items.delete("never")).toBe(false);
		expect(await items.get("a")).toBeUndefined();
		expect(await items.list()).toEqual([]);
	});

	it("deletes only a record its check approves as it is now", async () => {
		const { items } = await open();
		await items.put(item("a", "a", false, 1));
		expect(await items.deleteIf("a", (current) => current.count === 2)).toBe(false);
		expect(await items.get("a")).toEqual(item("a", "a", false, 1));
		expect(await items.deleteIf("never", () => true)).toBe(false);
		// Written over since the caller looked: the check sees it as it is now.
		await items.update("a", (latest) => ({ ...latest, count: 2 }));
		expect(await items.deleteIf("a", (current) => current.count === 1)).toBe(false);
		expect(await items.deleteIf("a", (current) => current.count === 2)).toBe(true);
		expect(await items.get("a")).toBeUndefined();
		await items.put(item("b"));
		expect(await items.deleteIf("b", (current) => current.group === "a")).toBe(true);
		expect(await items.get("b")).toBeUndefined();
	});

	it("copies records in and out", async () => {
		const { items } = await open();
		const mine: Mutable = { id: "a", group: "a", done: false, count: 0, tags: ["x"] };
		await items.put(mine);
		mine.group = "changed";
		mine.tags.push("y");
		expect(await items.get("a")).toEqual({ ...item("a"), tags: ["x"] });

		const got = (await items.get("a")) as Mutable;
		got.tags.push("z");
		const [listed] = (await items.list()) as Mutable[];
		if (listed !== undefined) listed.count = 99;
		const updated = (await items.update("a", (current) => ({ ...current, done: true }))) as Mutable;
		updated.tags.push("w");
		expect(await items.get("a")).toEqual({ ...item("a"), done: true, tags: ["x"] });
	});

	it("updates from the caller's copy only while the record is still that copy, else as it is now", async () => {
		const { items } = await open();
		const written = item("a", "a", false, 1);
		await items.put(written);
		// The copy is the record: the change applies to it.
		expect(await items.update("a", (current) => ({ ...current, count: current.count + 1 }), written)).toEqual(
			item("a", "a", false, 2),
		);
		// The copy is stale (another writer moved it on): the change applies to the record as it is, not over it.
		await items.put(item("a", "a", true, 10));
		const seen: Item[] = [];
		const moved = await items.update(
			"a",
			(current) => {
				seen.push(current);
				return { ...current, count: current.count + 1 };
			},
			written,
		);
		expect(moved).toEqual(item("a", "a", true, 11));
		expect(seen.at(-1)).toEqual(item("a", "a", true, 10));
		expect(await items.get("a")).toEqual(item("a", "a", true, 11));
		// A change that says no to the copy is asked again about the record as it is.
		const stale = item("a", "a", false, 0);
		expect(await items.update("a", (current) => (current.done ? { ...current, count: 0 } : undefined), stale)).toEqual(
			item("a", "a", true, 0),
		);
		// A missing record is never written, copy or not.
		expect(await items.update("nope", (current) => current, item("nope"))).toBeUndefined();
		expect(await items.get("nope")).toBeUndefined();
	});

	it("applies concurrent updates of one record each over the last", async () => {
		const { items } = await open();
		await items.put(item("counter"));
		const results = await Promise.all(
			Array.from({ length: 20 }, () =>
				items.update("counter", (current) => ({ ...current, count: current.count + 1 })),
			),
		);
		expect((await items.get("counter"))?.count).toBe(20);
		expect(results.map((result) => result?.count).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual(
			Array.from({ length: 20 }, (_, index) => index + 1),
		);
	});

	it("inserts only where no record has the ID, and of concurrent inserts exactly one wins", async () => {
		const { items } = await open();
		expect(await items.insert(item("a", "a", false, 1))).toBe(true);
		expect(await items.insert(item("a", "b", true, 2))).toBe(false);
		expect(await items.get("a")).toEqual(item("a", "a", false, 1));
		await items.put(item("b"));
		expect(await items.insert(item("c"))).toBe(true);
		expect(ids(await items.list())).toEqual(["a", "b", "c"]);

		const won = await Promise.all(
			Array.from({ length: 20 }, (_, index) => items.insert(item("race", "a", false, index))),
		);
		expect(won.filter(Boolean)).toHaveLength(1);
		expect((await items.get("race"))?.count).toBe(won.indexOf(true));

		// A deleted record's ID may be claimed again.
		await items.delete("a");
		expect(await items.insert(item("a", "c"))).toBe(true);
		expect((await items.get("a"))?.group).toBe("c");
	});

	it("keeps each collection's records apart", async () => {
		const { store } = await open();
		await store.users.put({ id: "x", name: "X", superAdmin: false, personalAccountId: "acc_x", createdAt: 1 });
		expect(await store.accounts.get("x")).toBeUndefined();
		expect(await store.accounts.list()).toEqual([]);
		expect(await store.accounts.delete("x")).toBe(false);
		expect(ids(await store.users.list())).toEqual(["x"]);
	});

	if (sql) {
		it("migrates again over the records it has", async () => {
			const { items, migrate } = await open();
			await items.put(item("a"));
			await migrate?.();
			expect(await items.get("a")).toEqual(item("a"));
		});

		it("writes nothing over a record deleted and inserted again since it was read, though its version is the same", async () => {
			const { items, afterVersionedRead } = await open();
			await items.put(item("a", "a", false, 1));
			// Between this update's read and its write, the record is deleted and made again: version 1 both times.
			afterVersionedRead?.(async () => {
				await items.delete("a");
				await items.insert(item("a", "a", false, 5));
			});
			const updated = await items.update("a", (current) => ({ ...current, count: current.count + 1 }));
			// Made from the record there now, not over it from the one read before.
			expect(updated?.count).toBe(6);
			expect((await items.get("a"))?.count).toBe(6);

			await items.put(item("b", "a", false, 1));
			afterVersionedRead?.(async () => {
				await items.delete("b");
				await items.insert(item("b", "a", false, 5));
			});
			// The check approved the record read, which is gone; the one there now it doesn't, so that one stays.
			expect(await items.deleteIf("b", (current) => current.count === 1)).toBe(false);
			expect((await items.get("b"))?.count).toBe(5);
		});

		it("refuses to list by a field that isn't a plain name", async () => {
			const { items } = await open();
			await expect(items.list({ "group') OR ('1": "x" } as unknown as Partial<Item>)).rejects.toThrow(/no field/);
		});

		it("chunks large IN lists below Cloudflare's 100-parameter cap and keeps oldest-first order", async () => {
			const { items } = await open();
			// Seed 250 items whose group order is interleaved with insertion order, so merging chunks must sort by seq.
			const wanted: string[] = [];
			for (let index = 0; index < 250; index++) {
				const group = `g_${(index * 37) % 250}`;
				await items.put(item(`i_${index}`, group, index % 2 === 0, index));
				if (index < 210) wanted.push(group);
			}
			// Include duplicate values to verify deduplication too.
			const queryValues = [...wanted, wanted[0] as string, "g_missing"];
			const listed = await items.list(undefined, { group: queryValues });
			expect(listed.map((record) => record.id)).toEqual(Array.from({ length: 210 }, (_, index) => `i_${index}`));
			// Also with an equality filter alongside the large IN list.
			const filtered = await items.list({ done: true }, { group: queryValues });
			expect(filtered.map((record) => record.id)).toEqual(
				Array.from({ length: 210 }, (_, index) => `i_${index}`).filter((_, index) => index % 2 === 0),
			);
		});
	}
}

describe("memory", () => {
	behaves(async () => ({ store: createMemoryStore(), items: memoryCollection<Item>() }), false);
});

for (const kind of testDatabaseKinds()) {
	describe(kind.name, { ...(kind.testTimeoutMs === undefined ? {} : { timeout: kind.testTimeoutMs }) }, () => {
		behaves(async () => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			await migrateComputeStore(database.driver);
			let pending: (() => Promise<void>) | undefined;
			const driver: SqlDriver = {
				dialect: database.driver.dialect,
				batch: (statements) => database.driver.batch(statements),
				async query(text, params) {
					if ((params?.length ?? 0) > 100) throw new Error(`too many SQL variables (${params?.length ?? 0} > 100)`);
					const rows = await database.driver.query(text, params);
					const then = pending;
					if (then !== undefined && text.startsWith("SELECT data, version ")) {
						pending = undefined;
						await then();
					}
					return rows as never;
				},
			};
			return {
				store: createSqlComputeStore(database.driver),
				items: sqlCollection<Item>(driver, "items"),
				migrate: () => migrateComputeStore(database.driver),
				afterVersionedRead: (then) => {
					pending = then;
				},
			};
		}, true);

		it("propagates database errors instead of silently falling back to a full-kind scan", async () => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			let queries = 0;
			const failing: SqlDriver = {
				dialect: database.driver.dialect,
				async query() {
					queries++;
					throw Object.assign(new Error("query timeout"), { code: "57014" });
				},
				async batch() {
					queries++;
					throw Object.assign(new Error("connection dropped"), { code: "08006" });
				},
			};
			const store = createSqlComputeStore(failing);
			const calls: readonly [string, () => Promise<unknown>][] = [
				["list", () => store.sandboxes.list({ accountId: "acc_a" })],
				["list (anyOf)", () => store.snapshots.list(undefined, { ref: ["r1", "r2"] })],
				[
					"list (chunked anyOf)",
					() => store.snapshots.list(undefined, { ref: Array.from({ length: 120 }, (_, i) => `r_${i}`) }),
				],
				["listNewest", () => store.events.listNewest?.({ accountId: "acc_a" }, { limit: 10 }) ?? Promise.resolve()],
				["listSandboxesForSweep", () => store.listSandboxesForSweep?.() ?? Promise.resolve()],
				["snapshotUses", () => store.snapshotUses?.("acc_a") ?? Promise.resolve()],
				["sandboxRuns", () => store.sandboxRuns?.("acc_a", 0, { limit: 10 }) ?? Promise.resolve()],
				["pruneUsageClaims", () => store.pruneUsageClaims?.(100, 10) ?? Promise.resolve()],
				["listRecentGithubRunnerJobs", () => store.listRecentGithubRunnerJobs?.("ghr_1", 10) ?? Promise.resolve()],
				["pruneGithubRunnerJobs", () => store.pruneGithubRunnerJobs?.("ghr_1", 100, 10) ?? Promise.resolve()],
				["listCommandsPage", () => store.listCommandsPage?.("sbx_1", { offset: 0, limit: 10 }) ?? Promise.resolve()],
				[
					"listSnapshotsPage",
					() => store.listSnapshotsPage?.({ accountId: "acc_a" }, { limit: 10 }) ?? Promise.resolve(),
				],
				[
					"listDeliveriesPage",
					() => store.listDeliveriesPage?.("whk_1", 0, { offset: 0, limit: 10 }) ?? Promise.resolve(),
				],
				["listDueDeliveries", () => store.listDueDeliveries?.(100, 10) ?? Promise.resolve()],
				["pruneFinishedDeliveries", () => store.pruneFinishedDeliveries?.(100, 10) ?? Promise.resolve()],
				["deleteCommandsForSandbox", () => store.deleteCommandsForSandbox?.("sbx_1", 10) ?? Promise.resolve()],
				["deleteDeliveriesForWebhook", () => store.deleteDeliveriesForWebhook?.("whk_1", 10) ?? Promise.resolve()],
				["deleteAccountHistory", () => store.deleteAccountHistory?.("events", "acc_a", 10) ?? Promise.resolve()],
				["pruneExpiredFileUrls", () => store.pruneExpiredFileUrls?.(100, 10) ?? Promise.resolve()],
				["pruneExpiredDeviceLogins", () => store.pruneExpiredDeviceLogins?.(100, 10) ?? Promise.resolve()],
				["countPendingDeviceLogins", () => store.countPendingDeviceLogins?.(100) ?? Promise.resolve()],
				[
					"egressWrites.append",
					() =>
						store.egressWrites?.append(
							"sbx_1",
							[
								{
									id: "e1",
									sandboxId: "sbx_1",
									accountId: "acc_a",
									at: 1,
									method: "CONNECT",
									host: "example.test",
									port: 443,
									decision: "allowed",
									swapped: [],
									inspected: false,
									bytesUp: 0,
									bytesDown: 0,
								},
							],
							10,
						) ?? Promise.resolve(),
				],
				["egressWrites.deleteForSandbox", () => store.egressWrites?.deleteForSandbox("sbx_1") ?? Promise.resolve()],
				["egressWrites.pruneDeleted", () => store.egressWrites?.pruneDeleted(0, 100, 10) ?? Promise.resolve()],
			];
			for (const [label, call] of calls) {
				queries = 0;
				await expect(call(), label).rejects.toThrow(/query timeout|connection dropped/);
				// Must fail immediately after the single failed query, never issuing a second fallback scan.
				expect(queries, label).toBe(1);
			}
		});
	});
}

const TOM: PersonIdentity = { userId: "usr_tom", name: "Tom", email: "tom@example.com" };

describe("two compute APIs over one database", {
	...(pgliteDatabase.testTimeoutMs === undefined ? {} : { timeout: pgliteDatabase.testTimeoutMs }),
}, () => {
	it("share keys and sandboxes, as two gateway replicas do", async () => {
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const replica = (): ComputeApi => {
			const api = createComputeApi({
				store: createSqlComputeStore(database.driver),
				backend: createStubBackend(),
				authenticatePerson: async (request) =>
					request.headers.get("authorization") === "Bearer tom-token" ? TOM : undefined,
				fetch: async () => new Response(null, { status: 204 }),
			});
			cleanups.push(() => api.close());
			return api;
		};
		const client = (api: ComputeApi, token: string) =>
			createKantelClient({
				baseUrl: "http://compute.test/v1",
				token,
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
		const first = replica();
		const second = replica();

		const tom = client(first, "tom-token");
		const sandbox = await tom.createSandbox({ wait: true });
		const issued = await tom.createApiKey({ name: "reader", preset: "read-only" });

		const reader = client(second, issued.secret);
		expect((await reader.getCaller()).apiKey?.id).toBe(issued.key.id);
		const seen = await reader.listSandboxes();
		expect(ids(seen.items)).toEqual([sandbox.id]);
		expect(ids((await tom.listSandboxes()).items)).toEqual([sandbox.id]);
	});

	/** Two compute APIs over one database and one backend, whose `create` waits for `release` while `held`. */
	async function twoReplicas(clock: () => number = () => Date.now()) {
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const stub = createStubBackend();
		const gate = { held: false, creates: 0, open: () => {}, started: () => {} };
		let release = Promise.resolve();
		const backend: SandboxBackend = {
			...stub,
			create: async (spec) => {
				gate.creates++;
				gate.started();
				if (gate.held) await release;
				return stub.create(spec);
			},
		};
		const hold = () => {
			gate.held = true;
			release = new Promise((resolve) => {
				gate.open = () => {
					gate.held = false;
					resolve();
				};
			});
			return new Promise<void>((resolve) => {
				gate.started = resolve;
			});
		};
		const stores: ComputeStore[] = [];
		const replica = () => {
			const store = createSqlComputeStore(database.driver);
			stores.push(store);
			const api = createComputeApi({
				store,
				backend,
				now: clock,
				authenticatePerson: async (request) =>
					request.headers.get("authorization") === "Bearer tom-token" ? TOM : undefined,
				fetch: async () => new Response(null, { status: 204 }),
			});
			cleanups.push(() => api.close());
			return createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tom-token",
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
		};
		const first = replica();
		const second = replica();
		return { first, second, gate, hold, store: stores[0] as ComputeStore };
	}

	const refusal = async (call: Promise<unknown>) => {
		try {
			await call;
		} catch (error) {
			if (error instanceof KantelApiError) return error;
			throw error;
		}
		throw new Error("Expected the call to fail");
	};

	it("creates one sandbox for one idempotency key sent to both at once", async () => {
		const { first, second, gate, hold } = await twoReplicas();
		const started = hold();
		const made = first.createSandbox({ name: "once", wait: true }, { idempotencyKey: "k-1" });
		await started;
		// The first call holds the key while it works: the other replica refuses rather than make a second sandbox.
		const refused = await refusal(second.createSandbox({ name: "once", wait: true }, { idempotencyKey: "k-1" }));
		expect(refused.status).toBe(409);
		expect(refused.code).toBe("conflict");
		gate.open();
		const sandbox = await made;
		expect(sandbox.state).toBe("running");
		const again = await second.createSandbox({ name: "once", wait: true }, { idempotencyKey: "k-1" });
		expect(again.id).toBe(sandbox.id);
		expect(ids((await first.listSandboxes({ all: true })).items)).toEqual([sandbox.id]);
		expect(gate.creates).toBe(1);

		// Sent at the very same moment, still one.
		const both = await Promise.allSettled([
			first.createSandbox({ wait: true }, { idempotencyKey: "k-2" }),
			second.createSandbox({ wait: true }, { idempotencyKey: "k-2" }),
		]);
		const answered = both.flatMap((result) => (result.status === "fulfilled" ? [result.value.id] : []));
		expect(new Set(answered).size).toBe(1);
		expect((await first.listSandboxes({ all: true })).items).toHaveLength(2);
		expect(gate.creates).toBe(2);
	});

	it("never takes over a key whose holder stopped mid-call, even once its claim lapses, and frees a key whose call failed", async () => {
		let clock = 1_000_000;
		const { first, store } = await twoReplicas(() => clock);
		// A replica claimed the key and died before it answered.
		const id = `user:${TOM.userId}:createSandbox:k-dead`;
		await store.idempotency.put({
			id,
			createdAt: clock,
			claim: "claim_dead",
			claimExpiresAt: clock + IDEMPOTENCY_CLAIM_MS,
		});
		expect((await refusal(first.createSandbox({ wait: true }, { idempotencyKey: "k-dead" }))).code).toBe("conflict");
		clock += IDEMPOTENCY_CLAIM_MS + 1;
		// It may only have stalled, and go on to make the sandbox: a retry under the key makes none, and says so.
		const lapsed = await refusal(first.createSandbox({ wait: true }, { idempotencyKey: "k-dead" }));
		expect(lapsed.code).toBe("conflict");
		expect(lapsed.message).toBe(CLAIM_LAPSED);
		expect((await store.idempotency.get(id))?.claim).toBe("claim_dead");
		expect((await first.listSandboxes({ all: true })).items).toEqual([]);
		// A new key makes one.
		expect((await first.createSandbox({ wait: true }, { idempotencyKey: "k-new" })).state).toBe("running");

		// A call that fails keeps nothing: its retry runs again.
		const bad = { size: "small" } as const;
		expect((await refusal(first.createSandbox(bad, { idempotencyKey: "k-bad" }))).code).toBe("invalid");
		expect(await store.idempotency.get(`user:${TOM.userId}:createSandbox:k-bad`)).toBeUndefined();
		expect((await refusal(first.createSandbox(bad, { idempotencyKey: "k-bad" }))).code).toBe("invalid");
	});
});
