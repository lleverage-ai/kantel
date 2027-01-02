// The compute plane's records behave the same in memory and on every SQL driver a target uses: records copied in and
// out, `list` oldest first by first insertion, and `update` atomic, so several gateways can share one database.
import { readdir, readFile } from "node:fs/promises";
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import type { SqlDriver } from "@kantel/sql";
import { nodeSqliteDatabase, pgliteDatabase, testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import type { SandboxBackend } from "../src/backend.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { CLAIM_LAPSED, IDEMPOTENCY_CLAIM_MS } from "../src/idempotency.ts";
import { createSqlComputeStore, migrateComputeStore, sqlCollection } from "../src/sql-store.ts";
import { matchAnyFilter, matches, matchesAny, matchFilter } from "../src/store/collection.ts";
import {
	type Collection,
	type CommandsPageOptions,
	type ComputeStore,
	createMemoryStore,
	memoryCollection,
	type NewestCursor,
	type SavedForName,
	type StoredAccount,
	type StoredCommand,
	type StoredDelivery,
	type StoredEgressEntry,
	type StoredEnvironment,
	type StoredSandbox,
	type StoredSnapshot,
	sweepSummaryOf,
	UNDELETED_SANDBOX_STATES,
} from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { openAccounts } from "./accounts-fixture.ts";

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

/** The accounts the tests store records of, each open. */
const ACCOUNTS = ["acc_a", "acc_b", "acc_del"];

const ids = (records: readonly { readonly id: string }[]) => records.map((record) => record.id);

/** An open account, as a save is let through in. */
const ACCOUNT_A = {
	id: "acc_a",
	kind: "personal",
	name: "A",
	defaultVisibility: "private",
	createdAt: 1,
} as const satisfies StoredAccount;

/** What a save replaced, where it was let through. */
const replacedBy = (admitted: readonly StoredSnapshot[] | "closed" | undefined): readonly string[] => {
	if (admitted === undefined || admitted === "closed") throw new Error(`The save wasn't let through: ${admitted}`);
	return ids(admitted);
};

/** Picks from lists, the same each run. */
function randomFrom(seed: number) {
	let state = seed;
	return <T>(list: readonly T[]): T => {
		state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fff_ffff;
		return list[(state >> 8) % list.length] as T;
	};
}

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

	it("lists sandboxes by label, state and place as the memory store does, whatever the labels are made of", async () => {
		const { store } = await open();
		const memory = createMemoryStore();
		const random = randomFrom(26);
		const keys = [
			"team",
			"a.b",
			'quo"te',
			"",
			"$",
			"[0]",
			"é",
			"back\\slash",
			"line\nbreak",
			"nul\u0000",
			"\ud800",
			"🧪",
		];
		const values = ["a", "b", "", "true", 'x"y', "\u0000", "\ud800", "é🧪", '"team":"a"'];
		const states = ["running", "stopped", "paused", "error", "deleted"] as const;
		for (let at = 0; at < 150; at++) {
			const sandbox = {
				id: `sbx_${at}`,
				accountId: random(["acc_a", "acc_a", "acc_b"]),
				ownerUserId: random(["usr_1", "usr_2"]),
				// Text that reads as a label, but isn't one.
				name: random(["box", '"team":"a"']),
				state: random(states),
				labels: Object.fromEntries([random(keys), random(keys), "team"].map((key) => [key, random(values)])),
			} as unknown as StoredSandbox;
			await store.sandboxes.put(sandbox);
			await memory.sandboxes.put(sandbox);
		}
		/** Every page there is, as a list walks them. */
		const all = async (from: ComputeStore, labels: Readonly<Record<string, string>>, mine: boolean) => {
			const found: string[] = [];
			let beforeSeq: number | undefined;
			for (;;) {
				const page = await from.sandboxes.listNewest(
					{ accountId: "acc_a" },
					{
						limit: 7,
						labels,
						anyOf: { state: states.filter((state) => state !== "deleted") },
						...(mine ? { filter: { ownerUserId: "usr_1" } } : {}),
						...(beforeSeq === undefined ? {} : { beforeSeq }),
					},
				);
				found.push(...ids(page.items));
				if (page.nextBeforeSeq === undefined) return found;
				beforeSeq = page.nextBeforeSeq;
			}
		};
		for (const key of keys) {
			for (const value of values) {
				const labels = { [key]: value };
				expect(await all(store, labels, false), JSON.stringify(labels)).toEqual(await all(memory, labels, false));
			}
			const both = { team: "a", [key]: random(values) };
			expect(await all(store, both, true), JSON.stringify(both)).toEqual(await all(memory, both, true));
		}
	});

	it("lists sandboxes by more labels than a statement takes values", async () => {
		const { store } = await open();
		const labels = Object.fromEntries(Array.from({ length: 120 }, (_, at) => [`label-${at}`, "yes"]));
		for (const [id, own] of [
			["sbx_all", labels],
			["sbx_but_last", { ...labels, "label-119": "no" }],
		] as const) {
			const sandbox = { id, accountId: "acc_a", state: "running", createdAt: 5, labels: own };
			await store.sandboxes.put(sandbox as unknown as StoredSandbox);
		}
		for (const state of [["running"], ["running", "stopped"]] as const) {
			const page = await store.sandboxes.listNewest({ accountId: "acc_a" }, { limit: 7, labels, anyOf: { state } });
			expect(ids(page.items)).toEqual(["sbx_all"]);
		}
		const since = { field: "createdAt", at: 1 } as const;
		const recent = await store.sandboxes.listNewest({ accountId: "acc_a" }, { limit: 7, labels, since });
		expect(ids(recent.items)).toEqual(["sbx_all"]);
	});

	it("answers the soonest due deliveries, some webhooks left out, as the memory store does", async () => {
		const { store } = await open();
		const memory = await openAccounts(createMemoryStore(), "acc_a");
		const random = randomFrom(27);
		const webhooks = Array.from({ length: 6 }, (_, at) => `whk_${at}`);
		for (let at = 0; at < 200; at++) {
			const due = random([undefined, 1, 2, 3, 4, 5, 6]);
			const delivery = {
				id: `dlv_${at}`,
				accountId: "acc_a",
				webhookId: random([...webhooks, "whk_0", "whk_0", "whk_0"]),
				state: random(["pending", "pending", "delivered", "failed"]),
				createdAt: at,
				...(due === undefined ? {} : { nextAttemptAt: due }),
			} as unknown as StoredDelivery;
			await store.deliveries.put(delivery);
			await memory.deliveries.put(delivery);
		}
		for (const limit of [1, 8, 500]) {
			for (const at of [0, 3, Number.MAX_SAFE_INTEGER]) {
				for (const excludeWebhookIds of [undefined, [], ["whk_0"], ["whk_0", "whk_3", "whk_none"], webhooks]) {
					const options = excludeWebhookIds === undefined ? undefined : { excludeWebhookIds };
					const expected = ids(await memory.listDueDeliveries(at, limit, options));
					expect(ids(await store.listDueDeliveries(at, limit, options))).toEqual(expected);
				}
			}
		}
	});

	it("counts snapshots' uses as the memory store does", async () => {
		const { store } = await open();
		const memory = createMemoryStore();
		const random = randomFrom(28);
		const snapshots = [undefined, "snap_0", "snap_1", "snap_2", "snap_3"];
		for (let at = 0; at < 120; at++) {
			const [from, into] = [random(snapshots), random([undefined, undefined, ...snapshots])];
			const sandbox = {
				id: `sbx_${at}`,
				accountId: random(["acc_a", "acc_b"]),
				state: random(["running", "deleted"]),
				...(from === undefined ? {} : { source: { snapshotId: from } }),
				...(into === undefined ? {} : { upgradedFrom: { snapshotId: into } }),
			} as unknown as StoredSandbox;
			await store.sandboxes.put(sandbox);
			await memory.sandboxes.put(sandbox);
		}
		for (const asked of [["snap_0"], ["snap_1", "snap_3"], ["snap_none"], ["snap_0", "snap_0", "snap_2"]]) {
			expect(await store.snapshotUses("acc_a", asked)).toEqual(await memory.snapshotUses("acc_a", asked));
		}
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
		expect(ids(await store.accounts.list()).sort()).toEqual(ACCOUNTS);
		expect(await store.accounts.delete("x")).toBe(false);
		expect(ids(await store.users.list())).toEqual(["x"]);
	});

	it("pages any collection newest-first via listNewest, keeping insertion order across replaces", async () => {
		const { items } = await open();
		for (let i = 0; i < 6; i++) await items.put(item(`i${i}`, i % 2 === 0 ? "a" : "b", false, i));
		// Replace keeps original seq, so i0 stays oldest.
		await items.put({ ...item("i0", "a", true, 99) });
		const page1 = await items.listNewest({ group: "a" }, { limit: 2 });
		expect(ids(page1.items)).toEqual(["i4", "i2"]);
		const page2 = await items.listNewest({ group: "a" }, { limit: 2, beforeSeq: page1.nextBeforeSeq });
		expect(ids(page2.items)).toEqual(["i0"]);
		expect(page2.nextBeforeSeq).toBeUndefined();
	});

	it("supports anyOf, SQL filter, and since cutoffs identically across memory and SQL listNewest", async () => {
		const { store } = await open();
		for (let i = 0; i < 10; i++) {
			await store.events.put({
				id: `evt_${i}`,
				type: i % 3 === 0 ? "sandbox.oom_kill" : "sandbox.running",
				accountId: "acc_a",
				sandboxId: i % 2 === 0 ? "sbx_even" : "sbx_odd",
				createdAt: 1_000 + i * 100,
				data: {},
			});
		}
		// Plain since cutoff (stops once createdAt < 1500).
		const recent = await store.events.listNewest(
			{ accountId: "acc_a" },
			{ limit: 20, since: { field: "createdAt", at: 1_500 } },
		);
		expect(ids(recent.items)).toEqual(["evt_9", "evt_8", "evt_7", "evt_6", "evt_5"]);
		expect(recent.nextBeforeSeq).toBeUndefined();

		// Filter + since cutoff (uses bounded window CTE on SQL, stops at since).
		const rareRecent = await store.events.listNewest(
			{ accountId: "acc_a" },
			{ limit: 20, filter: { type: "sandbox.oom_kill" }, since: { field: "createdAt", at: 1_500 } },
		);
		expect(ids(rareRecent.items)).toEqual(["evt_9", "evt_6"]);
		expect(rareRecent.nextBeforeSeq).toBeUndefined();

		// Multi-value anyOf + filter + pagination via beforeSeq.
		const multi1 = await store.events.listNewest(
			{ accountId: "acc_a" },
			{ limit: 2, anyOf: { type: ["sandbox.oom_kill", "sandbox.running"] }, filter: { sandboxId: "sbx_even" } },
		);
		expect(ids(multi1.items)).toEqual(["evt_8", "evt_6"]);
		expect(multi1.nextBeforeSeq).toBeDefined();
		const multi2 = await store.events.listNewest(
			{ accountId: "acc_a" },
			{
				limit: 5,
				beforeSeq: multi1.nextBeforeSeq,
				anyOf: { type: ["sandbox.oom_kill", "sandbox.running"] },
				filter: { sandboxId: "sbx_even" },
			},
		);
		expect(ids(multi2.items)).toEqual(["evt_4", "evt_2", "evt_0"]);
		expect(multi2.nextBeforeSeq).toBeUndefined();
		expect(await store.events.listNewest({ accountId: "acc_a" }, { limit: 5, anyOf: { type: [] } })).toEqual({
			items: [],
		});
	});

	it("projects sweep summaries, snapshot uses and sandbox runs identically across stores", async () => {
		const { store } = await open();
		const makeSandbox = (overrides: Partial<StoredSandbox> & { readonly id: string }): StoredSandbox => ({
			accountId: "acc_a",
			ownerUserId: "usr_1",
			name: overrides.id,
			type: "microvm",
			state: "running",
			visibility: "private",
			subdomain: overrides.id,
			labels: {},
			env: {},
			hostLabels: {},
			capabilities: {
				exec: true,
				files: true,
				javascript: true,
				python: true,
				ports: true,
				ssh: true,
				desktop: false,
				browser: false,
				docker: false,
				kvm: false,
				pause: true,
			},
			createdBy: { kind: "user", id: "usr_1", name: "Tom" },
			createdAt: 1000,
			runs: [],
			samples: [{ at: 1000, cpu: 0.5, memoryMb: 256 }],
			ports: [],
			autoStopMinutes: 60,
			idleStopMinutes: null,
			...overrides,
		});
		const sRun = makeSandbox({
			id: "sbx_run",
			state: "running",
			hostId: "host_1",
			stopsAt: 5000,
			idleStopMinutes: 10,
			lastActiveAt: 2000,
			startedAt: 1500,
			environmentIds: ["env_1"],
			source: { snapshotId: "snap_1" },
			upgradedFrom: { type: "isolate", at: 1200, snapshotId: "snap_2" },
			runs: [{ from: 1000 }],
		});
		const sErr = makeSandbox({
			id: "sbx_err",
			state: "error",
			losing: { hostId: "host_1", eventId: "evt_1", previousState: "running", at: 2100 },
			runs: [{ from: 1000, to: 1500 }],
		});
		const sDelOld = makeSandbox({
			id: "sbx_del_old",
			state: "deleted",
			source: { snapshotId: "snap_1" },
			runs: [{ from: 100, to: 500 }],
		});
		const sDelNew1 = makeSandbox({
			id: "sbx_del_1",
			state: "deleted",
			runs: [{ from: 1000, to: 2000 }],
		});
		const sDelNew2 = makeSandbox({
			id: "sbx_del_2",
			state: "deleted",
			runs: [{ from: 1000, to: 2000 }],
		});
		const sDelNew3 = makeSandbox({
			id: "sbx_del_3",
			state: "deleted",
			runs: [{ from: 2000, to: 3000 }],
		});
		const sOther = makeSandbox({
			id: "sbx_other",
			accountId: "acc_b",
			state: "stopped",
			source: { snapshotId: "snap_1" },
		});
		for (const sandbox of [sRun, sErr, sDelOld, sDelNew1, sDelNew2, sDelNew3, sOther]) {
			await store.sandboxes.put(sandbox);
		}

		expect(await store.listSandboxesForSweep()).toEqual([sweepSummaryOf(sRun), sweepSummaryOf(sErr)]);
		// Those asked for, however many, and none of another account's.
		const many = Array.from({ length: 300 }, (_, at) => `snap_none_${at}`);
		expect(await store.snapshotUses("acc_a", ["snap_2", ...many])).toEqual(new Map([["snap_2", 1]]));
		expect(await store.snapshotUses("acc_a", [])).toEqual(new Map());
		expect(await store.snapshotUses("acc_a", ["snap_1", "snap_2"])).toEqual(
			new Map([
				["snap_1", 2],
				["snap_2", 1],
			]),
		);

		const seen: string[] = [];
		let runsPage = await store.sandboxRuns("acc_a", 1000, { limit: 2 });
		for (;;) {
			for (const entry of runsPage.items) {
				expect(entry).not.toHaveProperty("samples");
				seen.push(entry.id);
			}
			if (runsPage.next === undefined) break;
			runsPage = await store.sandboxRuns("acc_a", 1000, { limit: 2, after: runsPage.next });
		}
		expect(seen.slice(0, 2).sort()).toEqual(["sbx_err", "sbx_run"]);
		expect(seen.slice(2)).toEqual(["sbx_del_1", "sbx_del_2", "sbx_del_3"]);

		// By ID, more than one statement binds, whatever their account or state; one there isn't is left out.
		const asked = [sRun, sDelOld, sOther];
		const read = await store.sandboxesRead([
			...asked.map(({ id }) => id),
			...Array.from({ length: 100 }, (_, index) => `sbx_none_${index}`),
			sRun.id,
		]);
		expect(new Map(read.map((sandbox) => [sandbox.id, sandbox])).size).toBe(read.length);
		for (const { id, accountId, state, ownerUserId, visibility, createdBy, ...rest } of asked) {
			const entry = read.find((sandbox) => sandbox.id === id);
			expect(entry).not.toHaveProperty("samples");
			expect(entry).toMatchObject({
				...{ id, accountId, state, ownerUserId, visibility, createdBy },
				...(rest.hostId === undefined ? {} : { hostId: rest.hostId }),
				...(rest.resources === undefined ? {} : { resources: rest.resources }),
			});
		}
		expect(read).toHaveLength(asked.length);
		// What says its host has lost it, and which it ran on before, as it is stored.
		const losing = { hostId: "host_a", eventId: "evt_1", previousState: "running" as const, at: 1 };
		const deleteOwed = { at: 2, previousState: "lost" as const };
		const servedBefore = [{ hostId: "host_b", until: 1 }, { hostId: "host_c" }];
		await store.sandboxes.put({ ...sRun, losing, deleteOwed, servedBefore });
		expect(await store.sandboxesRead([sRun.id])).toEqual([
			expect.objectContaining({ losing, deleteOwed, servedBefore }),
		]);
		// Its ports alone, as they are stored; none of one without any, nor of one there isn't.
		const ports = [
			{ port: 3000, url: "https://3000-a.test/", public: false, createdAt: 1 },
			{ port: 8080, url: "https://8080-a.test/?q=\u00e9", public: true, createdAt: 2 },
		];
		await store.sandboxes.put({ ...sRun, ports });
		expect(await store.sandboxPorts(sRun.id)).toEqual(ports);
		await store.sandboxes.put({ ...sRun, ports: [] });
		expect(await store.sandboxPorts(sRun.id)).toEqual([]);
		expect(await store.sandboxPorts("sbx_none")).toEqual([]);
		await store.sandboxes.put(sRun);
		// What its set-up is taken up by, and nothing else of it.
		const pendingProvision = [{ id: "pw_1", kind: "paths" as const, paths: ["/a"], lateAt: 5 }];
		await store.sandboxes.put({ ...sRun, startedAt: 3, egressRevision: 4, pendingProvision });
		await store.sandboxes.put({ ...sOther, name: '"pendingProvision":[' });
		expect(await store.sandboxesSetUp([sRun.id, sRun.id, sOther.id, "sbx_none"])).toEqual([
			{ id: sRun.id, state: "running", startedAt: 3, egressRevision: 4, pendingProvision },
		]);
		await store.sandboxes.put(sRun);
		await store.sandboxes.put(sOther);

		// environmentSandboxCounts: exact undeleted counts across environmentIds, legacy environmentId, and empty lists.
		const envBoxes = [
			makeSandbox({
				id: "sbx_ec_1",
				accountId: "acc_ec",
				state: "running",
				environmentId: "env_a",
				environmentIds: ["env_a", "env_b"],
			}),
			makeSandbox({ id: "sbx_ec_2", accountId: "acc_ec", state: "stopped", environmentId: "env_a" }),
			makeSandbox({ id: "sbx_ec_3", accountId: "acc_ec", state: "paused", environmentId: "env_a", environmentIds: [] }),
			makeSandbox({
				id: "sbx_ec_4",
				accountId: "acc_ec",
				state: "deleted",
				environmentId: "env_a",
				environmentIds: ["env_a", "env_b"],
			}),
			makeSandbox({
				id: "sbx_ec_5",
				accountId: "acc_ec_other",
				state: "running",
				environmentId: "env_a",
				environmentIds: ["env_a"],
			}),
		];
		for (const sandbox of envBoxes) await store.sandboxes.put(sandbox);
		expect(await store.environmentSandboxCounts("acc_ec")).toEqual(
			new Map([
				["env_a", 2],
				["env_b", 1],
			]),
		);
		expect(await store.environmentSandboxCounts("acc_ec_none")).toEqual(new Map());

		// environmentSigning: its own version, else its key's, else none, past what one statement binds; none for one gone.
		const key = { version: 3 } as NonNullable<StoredEnvironment["gitSigning"]>;
		const signing = Array.from({ length: 90 }, (_, index) => ({
			id: `env_sign_${index}`,
			...(index === 0
				? { signingVersion: 1_900_000_000_000, gitSigning: key }
				: index === 1
					? { gitSigning: key }
					: {}),
		}));
		for (const { id, ...versions } of signing) {
			await store.environments.put({
				...{ id, accountId: "acc_a", name: id, variables: [], files: [], repos: [], grants: [] },
				...{ secretsVersion: 1, createdAt: 1, updatedAt: 1 },
				...versions,
			});
		}
		const versions = await store.environmentSigning([...signing.map(({ id }) => id), "env_sign_gone", "env_sign_0"]);
		expect(versions.size).toBe(90);
		expect(versions.get("env_sign_0")).toEqual({ id: "env_sign_0", signingVersion: 1_900_000_000_000 });
		expect(versions.get("env_sign_1")).toEqual({ id: "env_sign_1", signingVersion: 3 });
		expect(versions.get("env_sign_89")).toEqual({ id: "env_sign_89" });
		expect(await store.environmentSigning([])).toEqual(new Map());

		// existingEnvironmentIds: returns present IDs across >80 items, skipping missing ones and duplicates.
		const existingEnvIds = await store.existingEnvironmentIds([
			...signing.map(({ id }) => id),
			"env_sign_gone",
			"env_sign_0",
		]);
		expect(existingEnvIds.size).toBe(90);
		expect(existingEnvIds.has("env_sign_0")).toBe(true);
		expect(existingEnvIds.has("env_sign_89")).toBe(true);
		expect(existingEnvIds.has("env_sign_gone")).toBe(false);
		expect(await store.existingEnvironmentIds([])).toEqual(new Set());

		// listHostConnectionSandboxes: undeleted sandboxes on one host only, projecting SeenSandbox + hasDeleteOwed.
		const connRun = makeSandbox({
			id: "sbx_conn_run",
			accountId: "acc_conn",
			hostId: "host_conn",
			state: "running",
			env: { BIG: "x".repeat(4_000) },
		});
		const connOwed = makeSandbox({
			id: "sbx_conn_owed",
			accountId: "acc_conn",
			hostId: "host_conn",
			state: "error",
			deleteOwed: { at: 5, previousState: "running" },
		});
		const connDeleted = makeSandbox({
			id: "sbx_conn_del",
			accountId: "acc_conn",
			hostId: "host_conn",
			state: "deleted",
		});
		const connOther = makeSandbox({
			id: "sbx_conn_other",
			accountId: "acc_conn",
			hostId: "host_other",
			state: "running",
		});
		for (const sandbox of [connRun, connOwed, connDeleted, connOther]) await store.sandboxes.put(sandbox);
		const onConn = (await store.listHostConnectionSandboxes("host_conn")).sort((a, b) => a.id.localeCompare(b.id));
		expect(onConn).toEqual([
			{
				id: connOwed.id,
				name: connOwed.name,
				accountId: connOwed.accountId,
				state: "error",
				hostId: "host_conn",
				ownerUserId: connOwed.ownerUserId,
				visibility: connOwed.visibility,
				createdBy: connOwed.createdBy,
				hasDeleteOwed: true,
			},
			{
				id: connRun.id,
				name: connRun.name,
				accountId: connRun.accountId,
				state: "running",
				hostId: "host_conn",
				ownerUserId: connRun.ownerUserId,
				visibility: connRun.visibility,
				createdBy: connRun.createdBy,
			},
		]);

		// listUsageExportSandboxes: projects running sandboxes (all or by account) and sandboxes by ID.
		const exportedByAcc = (await store.listUsageExportSandboxes({ state: "running", accountIds: ["acc_conn"] })).sort(
			(a, b) => a.id.localeCompare(b.id),
		);
		expect(exportedByAcc.map(({ id }) => id)).toEqual([connRun.id, connOther.id].sort());
		expect(exportedByAcc[0]).toEqual({
			id: connOther.id,
			accountId: "acc_conn",
			state: "running",
			type: connOther.type,
			hostId: "host_other",
			runs: connOther.runs,
		});
		expect(await store.listUsageExportSandboxes({ state: "running", accountIds: [] })).toEqual([]);
		const exportedByIds = (
			await store.listUsageExportSandboxes({ ids: [connRun.id, connOwed.id, "sbx_missing"] })
		).sort((a, b) => a.id.localeCompare(b.id));
		expect(exportedByIds.map(({ id, state }) => [id, state])).toEqual([
			[connOwed.id, "error"],
			[connRun.id, "running"],
		]);
		expect(await store.listUsageExportSandboxes({ ids: [] })).toEqual([]);

		// hasAny: matches memory, SQLite and Postgres across equality, exclude, absent and missing fields.
		expect(await store.sandboxes.hasAny({ accountId: "acc_a" })).toBe(true);
		expect(await store.sandboxes.hasAny({ accountId: "acc_missing" })).toBe(false);
		expect(
			await store.sandboxes.hasAny({ accountId: "acc_a" }, { exclude: { state: ["running", "error", "deleted"] } }),
		).toBe(false);
		expect(await store.sandboxes.hasAny({ accountId: "acc_a" }, { exclude: { state: ["deleted"] } })).toBe(true);
		expect(await store.sandboxes.hasAny({ id: sRun.id }, { absent: ["losing"] })).toBe(true);
		expect(await store.sandboxes.hasAny({ id: sErr.id }, { absent: ["losing"] })).toBe(false);
		await store.sandboxes.put(makeSandbox({ id: "sbx_never_idle", accountId: "acc_idle", idleStopMinutes: null }));
		expect(await store.sandboxes.hasAny({ accountId: "acc_idle" }, { absent: ["idleStopMinutes"] })).toBe(true);

		// count: matches memory, SQLite and Postgres across equality, exclude, absent and missing fields.
		expect(await store.sandboxes.count({ accountId: "acc_conn" })).toBe(4);
		expect(await store.sandboxes.count({ accountId: "acc_missing" })).toBe(0);
		expect(
			await store.sandboxes.count({ accountId: "acc_conn" }, { exclude: { state: ["running", "error", "deleted"] } }),
		).toBe(0);
		expect(await store.sandboxes.count({ accountId: "acc_conn" }, { exclude: { state: ["deleted"] } })).toBe(3);
		expect(await store.sandboxes.count({ accountId: "acc_conn" }, { absent: ["deleteOwed"] })).toBe(3);
		expect(await store.sandboxes.count({ accountId: "acc_idle" }, { absent: ["idleStopMinutes"] })).toBe(1);

		// loadRollupBatch: loads both sandboxes and sandboxSamples together, skipping unknown IDs.
		await store.sandboxSamples.put({
			id: sRun.id,
			accountId: sRun.accountId,
			samples: [{ at: 1_000, cpu: 0.5, memoryMb: 128, readings: 12 }],
			revision: 1,
		});
		const rollupBatch = await store.loadRollupBatch([sRun.id, sErr.id, "sbx_absent", sRun.id]);
		expect([...rollupBatch.sandboxes.keys()].sort()).toEqual([sErr.id, sRun.id].sort());
		expect([...rollupBatch.samples.keys()]).toEqual([sRun.id]);
		expect(rollupBatch.samples.get(sRun.id)?.revision).toBe(1);

		// listHostSandboxesForUsage: returns oomKills where present, and ignores the literal string inside other fields.
		const sOom = makeSandbox({
			id: "sbx_oom",
			hostId: "host_u",
			state: "running",
			oomKills: { count: 3, at: 5000 },
		});
		const sMention = makeSandbox({
			id: "sbx_mention",
			hostId: "host_u",
			state: "stopped",
			env: { NOTE: 'mentions "oomKills" in env' },
		});
		const sDeletedOnHost = makeSandbox({
			id: "sbx_del_host",
			hostId: "host_u",
			state: "deleted",
			oomKills: { count: 1, at: 4000 },
		});
		for (const sandbox of [sOom, sMention, sDeletedOnHost]) await store.sandboxes.put(sandbox);
		const hostUsage = await store.listHostSandboxesForUsage("host_u");
		expect([...hostUsage].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
			{ id: "sbx_mention" },
			{ id: "sbx_oom", oomKills: { count: 3, at: 5000 } },
		]);
	});

	it("finds what a sandbox depends on as the memory store does, in every state and with every reference", async () => {
		const { store } = await open();
		const memory = createMemoryStore();
		const asked: { readonly id: string; readonly accountId: string }[] = [];
		const states = [...UNDELETED_SANDBOX_STATES, "deleted"] as const;
		for (const [at, state] of states.entries()) {
			// Which of its host and its references it has, by the bits of `has`, each snapshot its own.
			for (let has = 0; has < 32; has++) {
				const named = (bit: number, kind: string) => {
					if ((has & bit) === 0) return undefined;
					asked.push({ id: `snap_${kind}_${at}_${has}`, accountId: `acc_${has % 3}` });
					return `snap_${kind}_${at}_${has}`;
				};
				const [latest, paused, source, upgrading] = [
					named(2, "latest"),
					named(4, "paused"),
					named(8, "source"),
					named(16, "upgrading"),
				];
				const sandbox = {
					id: `sbx_${at}_${has}`,
					accountId: `acc_${has % 3}`,
					state,
					...((has & 1) === 0 ? {} : { hostId: "host_1" }),
					latestSnapshotId: latest,
					pausedSnapshotId: paused,
					source: source === undefined ? undefined : { snapshotId: source },
					upgrading: upgrading === undefined ? undefined : { operationId: "op_1", snapshotId: upgrading },
				} as unknown as StoredSandbox;
				await store.sandboxes.put(sandbox);
				await memory.sandboxes.put(sandbox);
			}
		}
		const expected = await memory.snapshotDependents(asked);
		expect(expected.size).toBeGreaterThan(200);
		expect(expected.size).toBeLessThan(asked.length);
		expect([...(await store.snapshotDependents(asked))].sort()).toEqual([...expected].sort());
		// Only of those asked for.
		const some = asked.find(({ id }) => expected.has(id));
		if (some === undefined) throw new Error("nothing is depended on");
		const none = { id: "snap_none", accountId: "acc_0" };
		for (const each of [store, memory]) {
			expect(await each.snapshotDependents([some, none])).toEqual(new Set([some.id]));
			// By the sandboxes of their own accounts alone.
			expect(await each.snapshotDependents([{ ...some, accountId: "acc_other" }])).toEqual(new Set());
		}
	});

	it("finds expired automatic snapshots and undeleted sandbox dependents alike in every store", async () => {
		const { store } = await open();
		const putSnap = (id: string, fields: Partial<Parameters<typeof store.snapshots.put>[0]> = {}) =>
			store.snapshots.put({
				id,
				accountId: "acc_a",
				sandboxId: "sbx_1",
				sandboxType: "microvm",
				kind: "automatic",
				state: "ready",
				memory: false,
				sizeBytes: 1024,
				createdAt: 100,
				expiresAt: 1_000,
				ref: `host_1/${id}`,
				...fields,
			});
		await putSnap("snap_due_2", { expiresAt: 1_000 });
		await putSnap("snap_due_1", { expiresAt: 500 });
		await putSnap("snap_due_2b", { expiresAt: 1_000 });
		await putSnap("snap_future", { expiresAt: 1_001 });
		await putSnap("snap_no_expiry", { expiresAt: undefined });
		await putSnap("snap_saved", { kind: "saved", expiresAt: 100 });
		await putSnap("snap_deleting", { state: "deleting", expiresAt: 100 });
		const duePage = await store.listExpiredAutomaticSnapshots(1_000);
		expect(ids(duePage.items)).toEqual(["snap_due_1", "snap_due_2", "snap_due_2b"]);
		expect(duePage.next).toBeUndefined();
		const page1 = await store.listExpiredAutomaticSnapshots(1_000, { limit: 1 });
		expect(ids(page1.items)).toEqual(["snap_due_1"]);
		expect(page1.next).toBeDefined();
		const page2 = await store.listExpiredAutomaticSnapshots(1_000, { limit: 1, after: page1.next });
		expect(ids(page2.items)).toEqual(["snap_due_2"]);
		const page3 = await store.listExpiredAutomaticSnapshots(1_000, { limit: 1, after: page2.next });
		expect(ids(page3.items)).toEqual(["snap_due_2b"]);
		const page4 = await store.listExpiredAutomaticSnapshots(1_000, { limit: 1, after: page3.next });
		expect(page4.items).toEqual([]);
		expect(page4.next).toBeUndefined();
		expect(ids((await store.listExpiredAutomaticSnapshots(499)).items)).toEqual([]);

		// Ref counts: single, shared across automatic and saved, missing, and empty.
		await putSnap("snap_shared_save", { kind: "saved", ref: "host_1/snap_due_1", expiresAt: undefined });
		expect(await store.snapshotRefCounts([])).toEqual(new Map());
		expect(
			await store.snapshotRefCounts(["host_1/snap_due_1", "host_1/snap_due_2", "host_1/missing", "host_1/snap_due_1"]),
		).toEqual(
			new Map([
				["host_1/snap_due_1", 2],
				["host_1/snap_due_2", 1],
			]),
		);

		const baseSandbox = (id: string, fields: Partial<StoredSandbox> = {}): StoredSandbox => ({
			id,
			accountId: "acc_a",
			type: "microvm",
			state: "running",
			name: id,
			subdomain: id,
			ownerUserId: "usr_a",
			visibility: "private",
			createdBy: { kind: "user", id: "usr_a" },
			env: {},
			labels: {},
			hostLabels: {},
			createdAt: 100,
			runs: [],
			samples: [],
			ports: [],
			autoStopMinutes: 60,
			idleStopMinutes: null,
			capabilities: {
				exec: true,
				files: true,
				javascript: true,
				python: true,
				ssh: false,
				desktop: false,
				browser: false,
				ports: true,
				docker: false,
				kvm: false,
				pause: false,
			},
			...fields,
		});
		// Latest snapshot (including deleting sandbox, which may fail back to error).
		await store.sandboxes.put(baseSandbox("sbx_latest", { hostId: "h1", latestSnapshotId: "s_latest" }));
		await store.sandboxes.put(
			baseSandbox("sbx_deleting", { state: "deleting", hostId: "h1", latestSnapshotId: "s_deleting" }),
		);
		// Paused snapshot: counts while paused or starting, not while stopped or running.
		await store.sandboxes.put(
			baseSandbox("sbx_paused", { state: "paused", hostId: "h1", pausedSnapshotId: "s_paused" }),
		);
		await store.sandboxes.put(
			baseSandbox("sbx_starting", { state: "starting", hostId: "h1", pausedSnapshotId: "s_starting" }),
		);
		await store.sandboxes.put(
			baseSandbox("sbx_stopped_paused", { state: "stopped", hostId: "h1", pausedSnapshotId: "s_stopped_paused" }),
		);
		// Source snapshot: counts only when never placed (hostId and latestSnapshotId both absent).
		await store.sandboxes.put(
			baseSandbox("sbx_never_placed", { state: "error", source: { snapshotId: "s_source_new" } }),
		);
		await store.sandboxes.put(
			baseSandbox("sbx_placed_source", { state: "stopped", hostId: "h1", source: { snapshotId: "s_source_placed" } }),
		);
		// Upgrading snapshot, and one sandbox holding two dependencies at once (in another account).
		await store.sandboxes.put(
			baseSandbox("sbx_upgrading", {
				accountId: "acc_b",
				state: "starting",
				hostId: "h1",
				latestSnapshotId: "s_both_a",
				upgrading: {
					operationId: "op_1",
					at: 100,
					heartbeatAt: 100,
					from: "stopped",
					before: { runs: [] },
					snapshotId: "s_both_b",
				},
			}),
		);
		// Deleted sandbox depends on nothing.
		await store.sandboxes.put(
			baseSandbox("sbx_deleted", {
				state: "deleted",
				latestSnapshotId: "s_deleted",
				pausedSnapshotId: "s_deleted_p",
				source: { snapshotId: "s_deleted_s" },
			}),
		);

		expect(await store.snapshotDependents([])).toEqual(new Set());
		const extra = Array.from({ length: 120 }, (_, i) => `s_unused_${i}`);
		const deps = await store.snapshotDependents(
			[
				"s_latest",
				"s_deleting",
				"s_paused",
				"s_starting",
				"s_stopped_paused",
				"s_source_new",
				"s_source_placed",
				"s_both_a",
				"s_both_b",
				"s_deleted",
				"s_deleted_p",
				"s_deleted_s",
				...extra,
			].map((id) => ({ id, accountId: id.startsWith("s_both") ? "acc_b" : "acc_a" })),
		);
		expect([...deps].sort()).toEqual([
			"s_both_a",
			"s_both_b",
			"s_deleting",
			"s_latest",
			"s_paused",
			"s_source_new",
			"s_starting",
		]);
	});

	it("lets a save through with what it replaces, each decided on the last, or writes nothing", async () => {
		const { store } = await open();
		await store.accounts.put(ACCOUNT_A);
		const put = (id: string, fields: Partial<StoredSnapshot> = {}) =>
			store.snapshots.put({
				id,
				accountId: "acc_a",
				sandboxType: "microvm",
				kind: "saved",
				name: "one",
				state: "creating",
				memory: false,
				createdAt: 100,
				...fields,
			});
		const states = async () =>
			Object.fromEntries((await store.snapshots.list()).map((snapshot) => [snapshot.id, snapshot.state]));
		await put("snap_other_account", { accountId: "acc_b", state: "ready" });
		await put("snap_automatic", { kind: "automatic", state: "ready" });
		await put("snap_deleting", { state: "deleting" });
		const names = Array.from({ length: 6 }, (_, index) => `snap_${index}`);
		for (const id of names) await put(id);
		const seen: string[][] = [];
		const onlyOne = ({ named, count }: SavedForName) => {
			seen.push(ids(named));
			if (count > 0) throw new Error("taken");
			return [];
		};
		const landed = await Promise.allSettled(
			names.map((id) => store.admitSavedSnapshot({ id, accountId: "acc_a", name: "one" }, onlyOne)),
		);
		expect(landed.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		const [first] = names.filter((_, index) => landed[index]?.status === "fulfilled");
		const after = await states();
		expect(names.filter((id) => after[id] === "ready")).toEqual([first]);
		// Of its account's ready saved snapshots alone.
		expect(new Set(seen.flat())).toEqual(new Set([first]));

		// Each of several replacing whatever is there: one is left ready, the rest as `admit` wrote them.
		const replacing = names.filter((id) => id !== first);
		await Promise.all(
			replacing.map((id) =>
				store.admitSavedSnapshot({ id, accountId: "acc_a", name: "one" }, ({ named }) =>
					named.map((snapshot) => ({ ...snapshot, state: "deleting" })),
				),
			),
		);
		const left = await states();
		expect(names.filter((id) => left[id] === "ready")).toHaveLength(1);
		expect(names.filter((id) => left[id] === "deleting")).toHaveLength(names.length - 1);
		expect(left).toMatchObject({ snap_other_account: "ready", snap_automatic: "ready", snap_deleting: "deleting" });
		// Not one that is no longer being saved, or is gone.
		for (const id of ["snap_deleting", "snap_none"]) {
			expect(await store.admitSavedSnapshot({ id, accountId: "acc_a", name: "one" }, () => [])).toBeUndefined();
		}
	});

	it("lists only the end of each command's output, in whole characters, and as much as its page may take", async () => {
		const { store } = await open();
		const put = (id: string, startedAt: number, record: Partial<StoredCommand>) =>
			store.commands.put({
				id,
				sandboxId: "sbx_1",
				accountId: "acc_a",
				command: "cat log",
				cwd: "/",
				state: "exited",
				stdout: "",
				stderr: "",
				truncated: false,
				startedAt,
				...record,
			});
		const page = (options: Partial<CommandsPageOptions> = {}) =>
			store.listCommandsPage("sbx_1", { limit: 10, outputBytes: 10, maxBytes: 1e6, ...options });
		const cut = { stdout: { length: 26, cut: true } };
		await put("cmd_1", 1, { stdout: "abcdefghijklmnopqrstuvwxyz", stderr: "short", truncated: true, cut });
		// Ten bytes back is inside a character: 4 bytes of a surrogate pair, 3 of a CJK one.
		await put("cmd_2", 2, { stdout: "start 😀😀😀", stderr: '\\n"\\漢漢漢漢' });
		await put("cmd_3", 3, { stdout: "exactly 10", stderr: "" });
		// A NUL early on, as a binary printed has: the end is still the end.
		await put("cmd_4", 4, { stdout: `ELF\u0000\u0000${"x".repeat(20)}the end` });
		const { items } = await page();
		expect(items.map(({ id, stdout, stderr, outputCut }) => [id, stdout, stderr, outputCut])).toEqual([
			["cmd_4", "xxxthe end", "", true],
			["cmd_3", "exactly 10", "", false],
			["cmd_2", "😀😀", "漢漢漢", true],
			["cmd_1", "qrstuvwxyz", "short", true],
		]);
		expect(items[3]).toMatchObject({ command: "cat log", truncated: true, startedAt: 1 });
		expect(items[3]).not.toHaveProperty("cut");
		expect((await page({ outputBytes: 0 })).items.map(({ stdout, outputCut }) => [stdout, outputCut])).toEqual([
			["", true],
			["", true],
			["", true],
			["", true],
		]);
		// What was cut is still there to read.
		const whole = await store.commands.get("cmd_1");
		expect(whole?.stdout).toHaveLength(26);
		// The rest of a command can be read without it, and says how much of it there is.
		const { stdout: _stdout, stderr: _stderr, ...head } = whole!;
		expect(await store.commandHead("cmd_1")).toEqual(head);
		expect(head.cut).toEqual(cut);
		expect(await store.commandHead("cmd_4")).toMatchObject({ id: "cmd_4", state: "exited" });
		expect(await store.commandHead("cmd_none")).toBeUndefined();

		// Bounded as a whole, its command lines too: the one that takes it past the limit is its last.
		for (let at = 5; at < 9; at++) await put(`cmd_${at}`, at, { command: "y".repeat(1000), stdout: "z".repeat(1000) });
		const seen: string[][] = [];
		for (let after: NewestCursor | undefined; ; ) {
			const { items, next } = await page({ outputBytes: 1000, maxBytes: 3000, after });
			seen.push(ids(items));
			if (next === undefined) break;
			after = next;
		}
		expect(seen).toEqual([
			["cmd_8", "cmd_7"],
			["cmd_6", "cmd_5"],
			["cmd_4", "cmd_3", "cmd_2", "cmd_1"],
		]);
		// One always, however large, or a page would never go on.
		expect(ids((await page({ outputBytes: 1000, maxBytes: 1 })).items)).toEqual(["cmd_8"]);
	});

	it("reads the commands that may run, those killed and not told among them, without their output", async () => {
		const { store } = await open();
		const command = (id: string, record: Partial<StoredCommand>) => ({
			...{ id, sandboxId: "sbx_1", accountId: "acc_a", command: "sleep 9", cwd: "/", stdout: "out", stderr: "err" },
			...{ state: "killed" as const, truncated: false, startedAt: 1 },
			...record,
		});
		await store.commands.put(command("cmd_sent", {}));
		await store.commands.put(command("cmd_owed", { killPending: true }));
		await store.commands.put(command("cmd_ended", { state: "exited" }));
		await store.commands.put(command("cmd_runs", { state: "running" }));
		await store.commands.put(command("cmd_other", { killPending: true, sandboxId: "sbx_2" }));
		const unended = await store.unendedCommands("sbx_1");
		expect(unended.map(({ id, state, killPending }) => [id, state, killPending])).toEqual([
			["cmd_owed", "killed", true],
			["cmd_runs", "running", undefined],
		]);
		for (const each of unended) expect(Object.keys(each)).not.toEqual(expect.arrayContaining(["stdout"]));
	});

	it("pages commands, snapshots and deliveries newest-first, the later recorded of a tie before the other", async () => {
		const { store } = await open();
		for (let i = 0; i < 4; i++) {
			await store.commands.put({
				id: `cmd_${i}`,
				sandboxId: "sbx_1",
				accountId: "acc_a",
				command: `echo ${i}`,
				cwd: "/",
				state: "exited",
				exitCode: 0,
				stdout: `out_${i}`,
				stderr: "",
				truncated: false,
				startedAt: 1000 + Math.floor(i / 2) * 100,
			});
		}
		const whole = { outputBytes: 100, maxBytes: 1e6 };
		// By an older gateway's offset, then past where that page ended, in the middle of a tie.
		const cmdPage = await store.listCommandsPage("sbx_1", { ...whole, offset: 1, limit: 2 });
		expect(ids(cmdPage.items)).toEqual(["cmd_2", "cmd_1"]);
		expect(cmdPage.next?.at).toBe(1000);
		const cmdLast = await store.listCommandsPage("sbx_1", { ...whole, after: cmdPage.next, limit: 2 });
		expect(ids(cmdLast.items)).toEqual(["cmd_0"]);
		expect(cmdLast.next).toBeUndefined();
		// Since a time, that time included.
		const since = await store.listCommandsPage("sbx_1", { ...whole, since: 1100, limit: 5 });
		expect(ids(since.items)).toEqual(["cmd_3", "cmd_2"]);
		expect(since.next).toBeUndefined();
		// And those named, but never another sandbox's.
		const { sandboxId: _, ...other } = cmdLast.items[0]!;
		await store.commands.put({ ...other, id: "cmd_other", sandboxId: "sbx_2" });
		const also = { ...whole, since: 1100, also: ["cmd_1", "cmd_2", "cmd_other", "cmd_none"], limit: 5 };
		expect(ids((await store.listCommandsPage("sbx_1", also)).items)).toEqual(["cmd_3", "cmd_2", "cmd_1"]);
		// But not those the caller has, whichever way they'd come, nor in place of one that is new: as many as were asked for.
		for (const [except, limit, left, more] of [
			[["cmd_3"], 5, ["cmd_2", "cmd_1"], false],
			[["cmd_3", "cmd_2", "cmd_1"], 5, [], false],
			[["cmd_3", "cmd_none"], 1, ["cmd_2"], true],
		] as const) {
			const page = await store.listCommandsPage("sbx_1", { ...also, except, limit });
			expect(ids(page.items)).toEqual(left);
			expect(page.next !== undefined).toBe(more);
		}
		// It goes with `since`.
		const all = await store.listCommandsPage("sbx_1", { ...whole, except: ["cmd_3"], limit: 5 });
		expect(all.items).toHaveLength(4);
		// One list to page through, by number and by size: nothing named comes round again.
		const named = { ...also, also: ["cmd_0", "cmd_1", "cmd_3", "cmd_other"] };
		for (const bound of [{ limit: 1 }, { limit: 3 }, { limit: 10, maxBytes: 1 }]) {
			const seen: string[] = [];
			for (let after: NewestCursor | undefined, turns = 0; turns < 6; turns++) {
				const page = await store.listCommandsPage("sbx_1", { ...named, ...bound, after });
				expect(page.items.length).toBeLessThanOrEqual(bound.limit);
				seen.push(...ids(page.items));
				if (page.next === undefined) break;
				after = page.next;
			}
			expect(seen).toEqual(["cmd_3", "cmd_2", "cmd_1", "cmd_0"]);
		}
		for (const [offset, left] of [
			[1, ["cmd_2", "cmd_1"]],
			[3, ["cmd_0"]],
			[4, []],
		] as const) {
			expect(ids((await store.listCommandsPage("sbx_1", { ...named, offset, limit: 2 })).items)).toEqual(left);
		}

		for (let i = 0; i < 5; i++) {
			await store.snapshots.put({
				id: `snap_${i}`,
				accountId: "acc_a",
				kind: i % 2 === 0 ? "saved" : "automatic",
				sandboxId: i < 3 ? "sbx_1" : "sbx_2",
				sandboxType: "isolate",
				state: i === 4 ? "deleting" : "ready",
				trigger: "manual",
				memory: false,
				sizeBytes: 100,
				createdAt: 2000 + Math.floor(i / 2) * 100,
				takenAt: 2000 + Math.floor(i / 2) * 100,
				createdBy: { kind: "user", id: "usr_1", name: "Tom" },
			});
		}
		const s1 = await store.listSnapshotsPage({ accountId: "acc_a" }, { limit: 2 });
		expect(ids(s1.items)).toEqual(["snap_3", "snap_2"]);
		expect(s1.next).toBeDefined();
		const s2 = await store.listSnapshotsPage({ accountId: "acc_a" }, { limit: 2, after: s1.next });
		expect(ids(s2.items)).toEqual(["snap_1", "snap_0"]);
		const byKind = await store.listSnapshotsPage({ accountId: "acc_a", kind: "saved" }, { limit: 10 });
		expect(ids(byKind.items)).toEqual(["snap_2", "snap_0"]);
		const bySbx = await store.listSnapshotsPage({ accountId: "acc_a", sandboxId: "sbx_2" }, { limit: 10 });
		expect(ids(bySbx.items)).toEqual(["snap_3"]);
		// Both sandboxId and kind are applied before LIMIT, so newer automatic snapshots do not starve a saved page.
		const bySbxAndKind = await store.listSnapshotsPage(
			{ accountId: "acc_a", sandboxId: "sbx_1", kind: "saved" },
			{ limit: 2 },
		);
		expect(ids(bySbxAndKind.items)).toEqual(["snap_2", "snap_0"]);
		// Those being deleted too, for an account's deletion.
		const leaving = await store.listSnapshotsPage({ accountId: "acc_a" }, { limit: 2, deleting: true });
		expect(ids(leaving.items)).toEqual(["snap_4", "snap_3"]);
		const ofSbx = await store.listSnapshotsPage(
			{ accountId: "acc_a", sandboxId: "sbx_2" },
			{ limit: 9, deleting: true },
		);
		expect(ids(ofSbx.items)).toEqual(["snap_4", "snap_3"]);

		for (let i = 0; i < 4; i++) {
			await store.deliveries.put({
				id: `dlv_${i}`,
				webhookId: "whk_1",
				accountId: "acc_a",
				eventId: `evt_${i}`,
				eventType: "sandbox.created",
				state: "delivered",
				attempts: 1,
				createdAt: 3000 + i * 100,
				body: "{}",
				history: [],
			});
		}
		const d1 = await store.listDeliveriesPage("whk_1", 3100, { limit: 2 });
		expect(ids(d1.items)).toEqual(["dlv_3", "dlv_2"]);
		expect(d1.next).toBeDefined();
		const d2 = await store.listDeliveriesPage("whk_1", 3100, { limit: 2, after: d1.next });
		expect(ids(d2.items)).toEqual(["dlv_1"]);
		expect(d2.next).toBeUndefined();

		// The place of a record is looked up among one owner's, and no other's.
		expect(await store.seqOf("deliveries", "dlv_2", { webhookId: "whk_1" })).toBe(d1.next?.seq);
		expect(await store.seqOf("deliveries", "dlv_2", { webhookId: "whk_2" })).toBeUndefined();
		expect(await store.seqOf("snapshots", "snap_2", { accountId: "acc_a" })).toBe(s1.next?.seq);
		expect(await store.seqOf("snapshots", "snap_2", { accountId: "acc_b" })).toBeUndefined();
		expect(await store.seqOf("commands", "cmd_1", { sandboxId: "sbx_1" })).toBe(cmdPage.next?.seq);
		expect(await store.seqOf("commands", "cmd_none", { sandboxId: "sbx_1" })).toBeUndefined();
	});

	it("handles webhook delivery scheduling, atomic completion, pruning and egress writes identically", async () => {
		const { store } = await open();
		await store.webhooks.put({
			id: "whk_1",
			accountId: "acc_a",
			name: "hook",
			url: "https://example.test/hook",
			events: ["sandbox.running"],
			enabled: true,
			createdAt: 100,
			secret: "whsec_dGVzdA==",
			consecutiveFailures: 0,
		});
		const makeDlv = (
			id: string,
			state: "pending" | "delivered" | "failed",
			createdAt: number,
			nextAttemptAt?: number,
		) => ({
			id,
			webhookId: "whk_1",
			accountId: "acc_a",
			eventId: `evt_${id}`,
			eventType: "sandbox.running" as const,
			state,
			attempts: 0,
			createdAt,
			...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
			body: "{}",
			history: [],
		});
		await store.deliveries.put(makeDlv("d_old", "failed", 100));
		await store.deliveries.put(makeDlv("d_later", "pending", 1000, 5000));
		await store.deliveries.put(makeDlv("d_due_2", "pending", 1000, 2000));
		await store.deliveries.put(makeDlv("d_due_1", "pending", 1000, 1500));
		await store.deliveries.put(makeDlv("d_fresh", "delivered", 900));

		expect(ids(await store.listDueDeliveries(2000, 10))).toEqual(["d_due_1", "d_due_2"]);
		expect(ids(await store.listDueDeliveries(2000, 1))).toEqual(["d_due_1"]);

		// Atomic completion commits delivery and webhook together; declining leaves both untouched.
		expect(await store.completeDelivery("d_due_1", "whk_1", () => undefined)).toBeUndefined();
		const completed = await store.completeDelivery("d_due_1", "whk_1", (delivery, webhook) => ({
			delivery: { ...delivery, state: "delivered", attempts: 1, deliveredAt: 2500 },
			...(webhook === undefined
				? {}
				: { webhook: { ...webhook, consecutiveFailures: 0, lastDelivery: { at: 2500, ok: true, status: 200 } } }),
		}));
		expect(completed?.state).toBe("delivered");
		expect((await store.webhooks.get("whk_1"))?.lastDelivery).toEqual({ at: 2500, ok: true, status: 200 });
		expect(await store.expiry.pruneOldest("deliveries", 0, 500)).toMatchObject({ removed: 1 });
		expect(await store.deliveries.get("d_old")).toBeUndefined();
		expect(await store.deliveries.get("d_fresh")).toBeDefined();

		// Egress writes: append + trim by (at DESC, seq DESC), pruneDeleted cursor, deleteForSandbox.
		const makeEgress = (sandboxId: string, i: number, at: number) => ({
			id: `egr_${sandboxId}_${i}`,
			sandboxId,
			accountId: "acc_a",
			at,
			method: "CONNECT",
			host: "example.test",
			port: 443,
			decision: "allowed" as const,
			swapped: [],
			inspected: false,
			bytesUp: 0,
			bytesDown: 0,
		});
		await store.egressWrites.append([
			makeEgress("sbx_live", 1, 200),
			makeEgress("sbx_live", 2, 300),
			makeEgress("sbx_live", 3, 300),
		]);
		await store.egressWrites.trim("sbx_live", 2);
		expect(ids(await store.egress.list({ sandboxId: "sbx_live" }))).toEqual(["egr_sbx_live_2", "egr_sbx_live_3"]);
		await store.egressWrites.append([makeEgress("sbx_dead", 1, 100), makeEgress("sbx_dead", 2, 900)]);
		await store.sandboxes.put({
			id: "sbx_live",
			accountId: "acc_a",
			ownerUserId: "usr_1",
			name: "live",
			type: "isolate",
			state: "running",
			visibility: "private",
			subdomain: "live",
			labels: {},
			env: {},
			hostLabels: {},
			capabilities: {
				exec: true,
				files: true,
				javascript: true,
				python: true,
				ports: true,
				ssh: false,
				desktop: false,
				browser: false,
				docker: false,
				kvm: false,
				pause: false,
			},
			createdBy: { kind: "user", id: "usr_1", name: "Tom" },
			createdAt: 100,
			runs: [],
			samples: [],
			ports: [],
			autoStopMinutes: 60,
			idleStopMinutes: null,
		});
		const p1 = await store.egressWrites.pruneDeleted(0, 500, 2);
		const p2 = await store.egressWrites.pruneDeleted(p1.nextAfterSeq, 500, 10);
		expect(p1.removed + p2.removed).toBe(1);
		expect(p2.done).toBe(true);
		expect(ids(await store.egress.list({ sandboxId: "sbx_dead" }))).toEqual(["egr_sbx_dead_2"]);
		await store.egressWrites.deleteForSandbox("sbx_live");
		expect(await store.egress.list({ sandboxId: "sbx_live" })).toEqual([]);
	});

	it("handles bounded prunes, bulk deletes, runner jobs and device login counts identically", async () => {
		const { store } = await open();
		// Usage claims
		await store.usageClaims.put({ id: "c1", hostId: "h1", owner: "o1", keepUntil: 100 });
		await store.usageClaims.put({ id: "c2", hostId: "h1", owner: "o1", keepUntil: 200 });
		await store.usageClaims.put({ id: "c3", hostId: "h1", owner: "o1", keepUntil: 500 });
		expect(await store.pruneUsageClaims(300, 1)).toBe(1);
		expect(await store.pruneUsageClaims(300, 10)).toBe(1);
		expect(ids(await store.usageClaims.list())).toEqual(["c3"]);

		// Runner jobs
		for (const job of [
			{ jobId: 1, state: "queued" as const, queuedAt: 300, updatedAt: 100 },
			{ jobId: 2, state: "completed" as const, queuedAt: 400, updatedAt: 200 },
			{ jobId: 3, state: "ignored" as const, queuedAt: 400, updatedAt: 300 },
			{ jobId: 4, state: "completed" as const, queuedAt: 100, updatedAt: 500 },
		]) {
			await store.githubRunnerJobs.put({
				id: `ghr_1:${job.jobId}`,
				integrationId: "ghr_1",
				accountId: "acc_a",
				jobId: job.jobId,
				runId: 1,
				repository: "o/r",
				name: `j${job.jobId}`,
				labels: ["self-hosted"],
				state: job.state,
				queuedAt: job.queuedAt,
				updatedAt: job.updatedAt,
			});
		}
		expect((await store.listRecentGithubRunnerJobs("ghr_1", 2)).map((j) => j.jobId)).toEqual([3, 2]);
		expect(await store.pruneGithubRunnerJobs("ghr_1", 400, 10)).toBe(2);
		expect((await store.githubRunnerJobs.list({ integrationId: "ghr_1" })).map((j) => j.jobId)).toEqual([1, 4]);
		expect(await store.deleteGithubRunnerJobs({ integrationId: "ghr_1" }, 1)).toBe(1);
		expect(await store.deleteGithubRunnerJobs({ accountId: "acc_a" }, 10)).toBe(1);
		expect(await store.githubRunnerJobs.list({ integrationId: "ghr_1" })).toEqual([]);

		// Projected unattributed sandboxes (missing hostId or active moving target)
		const baseSandbox = {
			accountId: "acc_a",
			ownerUserId: "u1",
			visibility: "organisation" as const,
			type: "microvm" as const,
			image: "img",
			createdAt: 1,
			createdBy: { kind: "user" as const, id: "u1", name: "U" },
			autoStopMinutes: null,
			idleStopMinutes: null,
			env: {},
			labels: {},
			hostLabels: {},
			runs: [],
			samples: [],
			ports: [],
			capabilities: {
				exec: true,
				files: true,
				javascript: true,
				python: true,
				ssh: true,
				desktop: false,
				browser: false,
				ports: true,
				docker: false,
				kvm: false,
				pause: true,
			},
		};
		await store.sandboxes.put({ ...baseSandbox, id: "sbx_u_start", name: "s1", subdomain: "s1", state: "starting" });
		await store.sandboxes.put({ ...baseSandbox, id: "sbx_u_err", name: "e1", subdomain: "e1", state: "error" });
		await store.sandboxes.put({
			...baseSandbox,
			id: "sbx_u_err_hosted",
			name: "e2",
			subdomain: "e2",
			state: "error",
			hostId: "h1",
		});
		await store.sandboxes.put({
			...baseSandbox,
			id: "sbx_u_moving",
			name: "m1",
			subdomain: "m1",
			state: "starting",
			hostId: "h1",
			moving: { operationId: "op1", at: 1, heartbeatAt: 1, phase: "starting", from: "stopped", to: "h2", before: {} },
		});
		expect((await store.listUnattributedSandboxes({ states: ["starting", "error"] })).map((s) => s.id).sort()).toEqual([
			"sbx_u_err",
			"sbx_u_start",
		]);
		expect(await store.listUnattributedSandboxes({ states: ["starting"], includeMoving: true })).toEqual(
			expect.arrayContaining([{ id: "sbx_u_start" }, { id: "sbx_u_moving", movingTo: "h2" }]),
		);
		expect(await store.listUnattributedSandboxes({ states: ["starting"], movingTo: "h2" })).toEqual([
			{ id: "sbx_u_moving", movingTo: "h2" },
		]);
		for (const id of ["sbx_u_start", "sbx_u_err", "sbx_u_err_hosted", "sbx_u_moving"]) {
			await store.sandboxes.delete(id);
		}

		// Idempotency prefix delete (case-sensitive, wildcard-safe, and surrogate-boundary fallback)
		await store.idempotency.put({ id: "user:uA:op:1", createdAt: 1, body: "{}" });
		await store.idempotency.put({ id: "user:uA:op:2", createdAt: 1, body: "{}" });
		await store.idempotency.put({ id: "user:ua:op:3", createdAt: 1, body: "{}" });
		await store.idempotency.put({ id: "user:u%_!:op:4", createdAt: 1, body: "{}" });
		await store.idempotency.put({ id: "user:uXX!:op:5", createdAt: 1, body: "{}" });
		await store.idempotency.put({ id: "user:\ud7ff:op:6", createdAt: 1, body: "{}" });
		expect(await store.deleteIdempotencyByPrefix("user:uA:", 1)).toBe(1);
		expect(await store.deleteIdempotencyByPrefix("user:uA:", 10)).toBe(1);
		expect(await store.deleteIdempotencyByPrefix("user:u%_!:", 10)).toBe(1);
		expect(await store.deleteIdempotencyByPrefix("user:\ud7ff", 10)).toBe(1);
		expect(ids(await store.idempotency.list())).toEqual(["user:ua:op:3", "user:uXX!:op:5"]);

		// Bulk command, webhook delivery and account history deletes
		for (let i = 0; i < 3; i++) {
			await store.commands.put({
				id: `c_${i}`,
				sandboxId: i < 2 ? "sbx_a" : "sbx_b",
				accountId: "acc_a",
				command: "echo",
				cwd: "/",
				state: "exited",
				stdout: "",
				stderr: "",
				truncated: false,
				startedAt: 100 + i,
			});
		}
		expect(await store.deleteCommandsForSandbox("sbx_a", 1)).toBe(1);
		expect(await store.deleteCommandsForSandbox("sbx_a", 10)).toBe(1);
		expect(ids(await store.commands.list())).toEqual(["c_2"]);

		for (let i = 0; i < 3; i++) {
			await store.deliveries.put({
				id: `d_${i}`,
				webhookId: i < 2 ? "whk_a" : "whk_b",
				accountId: i < 2 ? "acc_a" : "acc_b",
				eventId: `e_${i}`,
				eventType: "sandbox.created",
				state: "delivered",
				attempts: 1,
				createdAt: 100 + i,
				body: "{}",
				history: [],
			});
		}
		expect(await store.deleteDeliveriesForWebhook("whk_a", 1)).toBe(1);
		expect(await store.deleteDeliveriesForWebhook("whk_a", 10)).toBe(1);
		expect(ids(await store.deliveries.list())).toEqual(["d_2"]);

		await store.deliveries.put({
			id: "d_hist",
			webhookId: "whk_x",
			accountId: "acc_del",
			eventId: "e_hist",
			eventType: "sandbox.created",
			state: "delivered",
			attempts: 1,
			createdAt: 100,
			body: "{}",
			history: [],
		});
		await store.events.put({
			id: "e_hist",
			type: "sandbox.created",
			accountId: "acc_del",
			sandboxId: "sbx_x",
			createdAt: 100,
			data: { state: "starting" },
		});
		await store.eventOutbox.put({ id: "e_hist", accountId: "acc_del", createdAt: 100 });
		await store.egress.put({
			id: "g_hist",
			sandboxId: "sbx_x",
			accountId: "acc_del",
			at: 100,
			method: "CONNECT",
			host: "example.test",
			port: 443,
			decision: "allowed",
			swapped: [],
			inspected: false,
			bytesUp: 0,
			bytesDown: 0,
		});
		await store.sandboxSamples.put({ id: "sbx_x", accountId: "acc_del", samples: [] });
		for (const kind of ["deliveries", "events", "eventOutbox", "egress", "sandboxSamples"] as const) {
			expect(await store.deleteAccountHistory(kind, "acc_del", 10), kind).toBe(1);
		}

		// File URLs and device logins
		await store.fileUrls.put({
			id: "fu_1",
			sandboxId: "sbx_a",
			accountId: "acc_a",
			path: "/a",
			method: "GET",
			createdAt: 100,
			expiresAt: 200,
		});
		await store.fileUrls.put({
			id: "fu_2",
			sandboxId: "sbx_a",
			accountId: "acc_a",
			path: "/b",
			method: "GET",
			createdAt: 100,
			expiresAt: 500,
		});
		expect(await store.pruneExpiredFileUrls(300, 10)).toBe(1);
		expect(ids(await store.fileUrls.list())).toEqual(["fu_2"]);

		await store.deviceLogins.put({
			id: "dl_1",
			userCode: "AAAA-0001",
			clientName: "cli",
			state: "pending",
			createdAt: 100,
			expiresAt: 200,
		});
		await store.deviceLogins.put({
			id: "dl_2",
			userCode: "AAAA-0002",
			clientName: "cli",
			state: "pending",
			createdAt: 100,
			expiresAt: 500,
		});
		await store.deviceLogins.put({
			id: "dl_3",
			userCode: "AAAA-0003",
			clientName: "cli",
			state: "approved",
			createdAt: 100,
			expiresAt: 500,
		});
		expect(await store.countPendingDeviceLogins(300)).toBe(1);
		expect(await store.pruneExpiredDeviceLogins(300, 10)).toBe(1);
		expect(ids(await store.deviceLogins.list()).sort()).toEqual(["dl_2", "dl_3"]);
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
	behaves(
		async () => ({ store: await openAccounts(createMemoryStore(), ...ACCOUNTS), items: memoryCollection<Item>() }),
		false,
	);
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
				store: await openAccounts(createSqlComputeStore(database.driver), ...ACCOUNTS),
				items: sqlCollection<Item>(driver, "items"),
				migrate: () => migrateComputeStore(database.driver),
				afterVersionedRead: (then) => {
					pending = then;
				},
			};
		}, true);

		it("replaces a saved snapshot as it is when the save is let through, and none that has just gone", async () => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			// What another gateway does once the save has read its account's saved snapshots, before it writes.
			const meanwhile: (() => Promise<unknown>)[] = [];
			const store = createSqlComputeStore({
				dialect: database.driver.dialect,
				query: (sql, params) => database.driver.query(sql, params),
				batch: (statements) => database.driver.batch(statements),
				async batchQuery(statements) {
					await meanwhile.shift()?.();
					return (await database.driver.batchQuery?.(statements)) ?? [];
				},
			});
			const other = createSqlComputeStore(database.driver);
			const save = (id: string, state: StoredSnapshot["state"]): StoredSnapshot => ({
				id,
				accountId: "acc_a",
				sandboxType: "microvm",
				kind: "saved",
				name: "one",
				state,
				memory: false,
				createdAt: 100,
			});
			const retire = ({ named }: SavedForName) =>
				named.map((snapshot) => ({ ...snapshot, state: "deleting" as const }));
			await store.accounts.put(ACCOUNT_A);
			await store.snapshots.put(save("snap_a", "ready"));
			await store.snapshots.put(save("snap_b", "creating"));
			// Its size measured meanwhile.
			meanwhile.push(() => other.snapshots.update("snap_a", (current) => ({ ...current, sizeBytes: 7 })));
			await store.admitSavedSnapshot({ id: "snap_b", accountId: "acc_a", name: "one" }, retire);
			expect(await store.snapshots.get("snap_a")).toMatchObject({ state: "deleting", sizeBytes: 7 });
			expect((await store.snapshots.get("snap_b"))?.state).toBe("ready");

			await store.snapshots.put(save("snap_c", "creating"));
			meanwhile.push(() => other.snapshots.delete("snap_b"));
			await store.admitSavedSnapshot({ id: "snap_c", accountId: "acc_a", name: "one" }, retire);
			expect(await store.snapshots.get("snap_b")).toBeUndefined();
			expect((await store.snapshots.get("snap_c"))?.state).toBe("ready");

			// Taken back by the sweep: nothing written, and what it was to replace left as it is.
			await store.snapshots.put(save("snap_d", "creating"));
			meanwhile.push(() => other.snapshots.update("snap_d", (current) => ({ ...current, state: "deleting" })));
			expect(await store.admitSavedSnapshot({ id: "snap_d", accountId: "acc_a", name: "one" }, retire)).toBeUndefined();
			expect((await store.snapshots.get("snap_c"))?.state).toBe("ready");
		});

		it("lets no save through once its account is closing, closed or gone, however late", async () => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const meanwhile: (() => Promise<unknown>)[] = [];
			const held = createSqlComputeStore({
				...database.driver,
				async batchQuery(statements) {
					await meanwhile.shift()?.();
					return (await database.driver.batchQuery?.(statements)) ?? [];
				},
			});
			for (const store of [held, createMemoryStore()]) {
				const put = (id: string, state: StoredSnapshot["state"]) =>
					store.snapshots.put({
						id,
						accountId: "acc_a",
						sandboxType: "microvm",
						kind: "saved",
						name: "one",
						state,
						memory: false,
						createdAt: 100,
					});
				const admit = () =>
					store.admitSavedSnapshot({ id: "snap_new", accountId: "acc_a", name: "one" }, ({ named }) =>
						named.map((snapshot) => ({ ...snapshot, state: "deleting" })),
					);
				await put("snap_old", "ready");
				await put("snap_new", "creating");
				for (const over of [{ closingAt: 5 }, { closedAt: 5 }]) {
					await store.accounts.put({ ...ACCOUNT_A, ...(store === held ? {} : over) });
					// In SQL, once the save has read what it is to replace.
					if (store === held) meanwhile.push(() => store.accounts.put({ ...ACCOUNT_A, ...over }));
					expect(await admit()).toBe("closed");
				}
				await store.accounts.delete("acc_a");
				expect(await admit()).toBe("closed");
				// What it was to replace stays.
				expect((await store.snapshots.get("snap_old"))?.state).toBe("ready");
				expect((await store.snapshots.get("snap_new"))?.state).toBe("creating");
				// A name that looks like the field is none.
				await store.accounts.put({ ...ACCOUNT_A, name: '"closingAt":1' });
				expect(replacedBy(await admit())).toEqual(["snap_old"]);
			}
		});

		it("decides a save again where the one it replaces has made way for another, or one more is saved", async () => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const meanwhile: (() => Promise<unknown>)[] = [];
			const store = createSqlComputeStore({
				...database.driver,
				async batchQuery(statements) {
					await meanwhile.shift()?.();
					return (await database.driver.batchQuery?.(statements)) ?? [];
				},
			});
			const other = createSqlComputeStore(database.driver);
			const put = (id: string, name: string, state: StoredSnapshot["state"] = "ready") =>
				other.snapshots.put({
					id,
					accountId: "acc_a",
					sandboxType: "microvm",
					kind: "saved",
					name,
					state,
					memory: false,
					createdAt: 100,
				});
			/** An account that may keep two. */
			const seen: { readonly named: readonly string[]; readonly count: number }[] = [];
			const twoAtMost = ({ named, count }: SavedForName) => {
				seen.push({ named: ids(named), count });
				if (named.length === 0 && count >= 2) throw new Error("full");
				return named.map((snapshot) => ({ ...snapshot, state: "deleting" as const }));
			};
			await other.accounts.put(ACCOUNT_A);
			await put("snap_old", "one");
			await put("snap_x", "x");
			await put("snap_new", "one", "creating");
			// As many saved as it was told, but none of its name any more: it would be a third.
			meanwhile.push(async () => {
				await other.snapshots.delete("snap_old");
				await put("snap_y", "y");
			});
			const saving = { id: "snap_new", accountId: "acc_a", name: "one" };
			await expect(store.admitSavedSnapshot(saving, twoAtMost)).rejects.toThrow("full");
			expect(seen).toEqual([
				{ named: ["snap_old"], count: 2 },
				{ named: [], count: 2 },
			]);

			// As many again, one of them now of its name: it is to replace that.
			seen.length = 0;
			await other.snapshots.delete("snap_y");
			meanwhile.push(async () => {
				await other.snapshots.delete("snap_x");
				await put("snap_first", "one");
			});
			expect(replacedBy(await store.admitSavedSnapshot(saving, twoAtMost))).toEqual(["snap_first"]);
			expect(seen).toEqual([
				{ named: [], count: 1 },
				{ named: ["snap_first"], count: 1 },
			]);

			// One more saved as the last place is taken. One fewer changes nothing of it.
			for (const { id } of await other.snapshots.list()) await other.snapshots.delete(id);
			await put("snap_x", "x");
			await put("snap_new", "one", "creating");
			meanwhile.push(() => put("snap_z", "z"));
			await expect(store.admitSavedSnapshot(saving, twoAtMost)).rejects.toThrow("full");
			await other.snapshots.delete("snap_z");
			seen.length = 0;
			meanwhile.push(() => other.snapshots.delete("snap_x"));
			expect(await store.admitSavedSnapshot(saving, twoAtMost)).toEqual([]);
			expect(seen).toEqual([{ named: [], count: 1 }]);
			expect(await store.savedForName("acc_a", "one")).toEqual({
				named: [await store.snapshots.get("snap_new")],
				count: 1,
			});
		});

		it("answers a save by what it wrote, though another has replaced it before the answer comes", async () => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			// What another gateway does once the save is written, before its answer is here.
			const after: (() => Promise<unknown>)[] = [];
			const store = createSqlComputeStore({
				dialect: database.driver.dialect,
				query: (sql, params) => database.driver.query(sql, params),
				batch: (statements) => database.driver.batch(statements),
				async batchQuery(statements) {
					const answers = (await database.driver.batchQuery?.(statements)) ?? [];
					await after.shift()?.();
					return answers;
				},
			});
			const other = createSqlComputeStore(database.driver);
			const save = (id: string, state: StoredSnapshot["state"]): StoredSnapshot => ({
				id,
				accountId: "acc_a",
				sandboxType: "microvm",
				kind: "saved",
				name: "one",
				state,
				memory: false,
				createdAt: 100,
			});
			const retire = ({ named }: SavedForName) =>
				named.map((snapshot) => ({ ...snapshot, state: "deleting" as const }));
			await store.accounts.put(ACCOUNT_A);
			// Its record marked by the other, or gone altogether.
			for (const gone of [false, true]) {
				const [old, first, second] = [`snap_old_${gone}`, `snap_first_${gone}`, `snap_second_${gone}`];
				await store.snapshots.put(save(old, "ready"));
				await store.snapshots.put(save(first, "creating"));
				await store.snapshots.put(save(second, "creating"));
				let others: readonly string[] = [];
				after.push(async () => {
					others = replacedBy(await other.admitSavedSnapshot({ id: second, accountId: "acc_a", name: "one" }, retire));
					if (gone) await other.snapshots.delete(first);
				});
				const replaced = await store.admitSavedSnapshot({ id: first, accountId: "acc_a", name: "one" }, retire);
				expect(replacedBy(replaced)).toEqual([old]);
				expect(others).toEqual([first]);
				expect(ids(await store.snapshots.list({ state: "ready" }))).toEqual([second]);
				await store.snapshots.delete(second);
			}
		});

		it("stores a sandbox's snapshot and what it makes of the sandbox together, over a write between", async () => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const between: (() => Promise<unknown>)[] = [];
			const store = createSqlComputeStore({
				...database.driver,
				async batchQuery(statements) {
					await between.shift()?.();
					return (await database.driver.batchQuery?.(statements)) ?? [];
				},
			});
			const other = createSqlComputeStore(database.driver);
			await store.sandboxes.put({ id: "sbx_1", accountId: "acc_a", state: "running" } as unknown as StoredSandbox);
			const taken = (id: string) => ({
				id,
				accountId: "acc_a",
				sandboxId: "sbx_1",
				sandboxType: "microvm" as const,
				kind: "automatic" as const,
				state: "ready" as const,
				memory: false,
				createdAt: 100,
			});
			const late = (id: string) => ({ ...taken(id), state: "deleting" as const });
			const name = (id: string) => (current: StoredSandbox) =>
				current.state === "running" ? { ...current, latestSnapshotId: id } : undefined;
			between.push(async () => {
				expect(await other.snapshots.get("snap_1")).toBeUndefined();
				await other.sandboxes.update("sbx_1", (current) => ({ ...current, name: "renamed" }));
			});
			const written = await store.putSnapshotOf(taken("snap_1"), name("snap_1"), late("snap_1"));
			expect(written).toMatchObject({ name: "renamed", latestSnapshotId: "snap_1" });
			expect(await store.sandboxes.get("sbx_1")).toEqual(written);
			expect(await store.snapshots.get("snap_1")).toEqual(taken("snap_1"));

			// Stopped by another meanwhile: kept, and not named.
			between.push(() => other.sandboxes.update("sbx_1", (current) => ({ ...current, state: "stopped" })));
			expect(await store.putSnapshotOf(taken("snap_2"), name("snap_2"), late("snap_2"))).toBeUndefined();
			expect(await store.sandboxes.get("sbx_1")).toMatchObject({ state: "stopped", latestSnapshotId: "snap_1" });
			expect(ids(await store.snapshots.list({ sandboxId: "sbx_1" }))).toEqual(["snap_1", "snap_2"]);
		});

		it("stores a sandbox's snapshot before its delete lists them, or as late, never ready after", async () => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const other = createSqlComputeStore(database.driver);
			// Each held open a while on Postgres, before it ends.
			const store = createSqlComputeStore({
				...database.driver,
				batchQuery(statements) {
					if (database.driver.batchQuery === undefined) throw new Error("no batchQuery");
					if (database.driver.dialect !== "postgres") return database.driver.batchQuery(statements);
					return database.driver.batchQuery([...statements, { sql: "SELECT pg_sleep(0.3)" }]);
				},
			});
			const record = (sandboxId: string, state: StoredSnapshot["state"]) => ({
				id: `snap_${sandboxId}`,
				accountId: "acc_a",
				sandboxId,
				sandboxType: "microvm" as const,
				kind: "automatic" as const,
				state,
				memory: false,
				createdAt: 100,
			});
			const ways = {
				named: (current: StoredSandbox) => ({ ...current, latestSnapshotId: `snap_${current.id}` }),
				unnamed: () => undefined,
			};
			const publish = (id: string, way: keyof typeof ways) =>
				store.putSnapshotOf(record(id, "ready"), ways[way], record(id, "deleting"));
			const soon = <T>(then: () => Promise<T>) => new Promise((resolve) => setTimeout(resolve, 100)).then(then);
			for (const way of ["named", "unnamed"] as const) {
				for (const ended of ["deleting", "deleted", "lost"] as const) {
					const id = `sbx_${way}_${ended}`;
					await store.sandboxes.put({ id, accountId: "acc_a", state: "running" } as unknown as StoredSandbox);
					const [stored, listed] = await Promise.all([
						publish(id, way),
						soon(async () => {
							await other.sandboxes.update(id, (current) => ({
								...current,
								state: ended,
								...(ended === "deleting" ? { deleteOwed: { at: 1, previousState: "running" } } : {}),
							}));
							return other.snapshots.list({ sandboxId: id });
						}),
					]);
					expect(stored, id).not.toBe("late");
					expect(ids(listed), id).toEqual([`snap_${id}`]);

					await store.snapshots.delete(`snap_${id}`);
					expect(await publish(id, way), id).toBe("late");
					expect((await store.snapshots.get(`snap_${id}`))?.state, id).toBe("deleting");
					expect(await store.sandboxes.get(id), id).toMatchObject({ state: ended });
				}
				// Its record gone with its account.
				expect(await publish(`sbx_${way}_gone`, way)).toBe("late");
			}
		});

		it("names a snapshot over its reservation or gives that up, never both, where the two meet", async () => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			// Each held open a while on Postgres, once it holds the snapshot's record.
			const store = createSqlComputeStore({
				...database.driver,
				batchQuery(statements) {
					if (database.driver.batchQuery === undefined) throw new Error("no batchQuery");
					if (database.driver.dialect !== "postgres") return database.driver.batchQuery(statements);
					return database.driver
						.batchQuery(statements.toSpliced(1, 0, { sql: "SELECT pg_sleep(0.3)" }))
						.then((answers) => answers.toSpliced(1, 1));
				},
			});
			const record = (id: string, state: StoredSnapshot["state"]) => ({
				id,
				accountId: "acc_a",
				sandboxId: "sbx_1",
				sandboxType: "microvm" as const,
				kind: "automatic" as const,
				state,
				memory: false,
				createdAt: 100,
			});
			const publish = (id: string, named = true) =>
				store.putSnapshotOf(
					record(id, "ready"),
					(current) => (named ? { ...current, latestSnapshotId: id } : undefined),
					record(id, "deleting"),
					true,
				);
			const giveUp = (id: string) =>
				store.snapshots.update(id, (latest) =>
					latest.state === "creating" ? { ...latest, state: "deleting" } : undefined,
				);
			const soon = <T>(then: () => Promise<T>) => new Promise((resolve) => setTimeout(resolve, 100)).then(then);
			const state = async (id: string) => (await store.snapshots.get(id))?.state;
			const newest = async () => (await store.sandboxes.get("sbx_1"))?.latestSnapshotId;
			await store.sandboxes.put({ id: "sbx_1", accountId: "acc_a", state: "running" } as unknown as StoredSandbox);

			await store.snapshots.put(record("snap_1", "creating"));
			const [published, given] = await Promise.all([publish("snap_1"), soon(() => giveUp("snap_1"))]);
			expect([published, given]).toEqual([expect.objectContaining({ latestSnapshotId: "snap_1" }), undefined]);
			expect([await state("snap_1"), await newest()]).toEqual(["ready", "snap_1"]);

			for (const named of [true, false]) {
				const [gone, missing] = [`snap_gone_${named}`, `snap_missing_${named}`];
				await store.snapshots.put(record(gone, "creating"));
				await giveUp(gone);
				expect(await publish(gone, named)).toBe("late");
				expect(await publish(missing, named)).toBe("late");
				expect([await state(gone), await state(missing), await newest()]).toEqual(["deleting", "deleting", "snap_1"]);
				await store.snapshots.put(record(`snap_kept_${named}`, "creating"));
				await publish(`snap_kept_${named}`, false);
				expect(await state(`snap_kept_${named}`)).toBe("ready");
			}
		});

		it("names a snapshot or deletes it, never both, where the two meet as they write", async () => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			// Each held open a while on Postgres, before it writes.
			const store = createSqlComputeStore({
				...database.driver,
				batchQuery(statements) {
					if (database.driver.batchQuery === undefined) throw new Error("no batchQuery");
					if (database.driver.dialect !== "postgres") return database.driver.batchQuery(statements);
					return database.driver
						.batchQuery(statements.toSpliced(1, 0, { sql: "SELECT pg_sleep(0.3)" }))
						.then((answers) => answers.toSpliced(1, 1));
				},
			});
			const put = (id: string, state: StoredSnapshot["state"] = "ready") =>
				store.snapshots.put({
					id,
					accountId: "acc_a",
					sandboxId: "sbx_1",
					sandboxType: "microvm",
					kind: "automatic",
					state,
					memory: false,
					createdAt: 100,
				});
			const name = (id: string) => store.nameSnapshot("sbx_1", id, (current) => ({ ...current, latestSnapshotId: id }));
			const remove = async (id: string) => {
				const settled = await store.changeUnnamed(id, (current) => ({ ...current, state: "deleting" }));
				return typeof settled === "string" ? settled : settled?.state;
			};
			const soon = <T>(then: () => Promise<T>) => new Promise((resolve) => setTimeout(resolve, 100)).then(then);
			await store.sandboxes.put({ id: "sbx_1", accountId: "acc_a", state: "running" } as unknown as StoredSandbox);

			await put("snap_1");
			const [named, kept] = await Promise.all([name("snap_1"), soon(() => remove("snap_1"))]);
			expect([named?.latestSnapshotId, kept]).toEqual(["snap_1", "named"]);
			expect((await store.snapshots.get("snap_1"))?.state).toBe("ready");

			await put("snap_2");
			const [gone, unnamed] = await Promise.all([remove("snap_2"), soon(() => name("snap_2"))]);
			expect([gone, unnamed]).toEqual(["deleting", undefined]);
			expect(await store.sandboxes.get("sbx_1")).toMatchObject({ latestSnapshotId: "snap_1" });

			// One already gone, and one expiry is deleting.
			await store.snapshots.delete("snap_2");
			expect(await remove("snap_2")).toBeUndefined();
			await put("snap_3", "deleting");
			expect(await name("snap_3")).toBeUndefined();
			// One expiry was at as it was looked at, and puts back before the write, isn't held, so it isn't named either.
			const [marked] = await Promise.all([name("snap_3"), soon(() => put("snap_3"))]);
			expect(marked).toBeUndefined();
			expect(await name("snap_3")).toMatchObject({ latestSnapshotId: "snap_3" });
		});

		it("leaves one saved snapshot ready where saves, and a change of the one replaced, meet as they write", async () => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			// Each held open a while on Postgres between making the save ready and ending what it replaces.
			const store = createSqlComputeStore({
				...database.driver,
				query: (sql, params) => database.driver.query(sql, params),
				batchQuery(statements) {
					const first = statements.findIndex(({ sql }) => sql.startsWith("UPDATE"));
					const slowly =
						database.driver.dialect === "postgres"
							? statements.toSpliced(first + 1, 0, { sql: "SELECT pg_sleep(0.3)" })
							: statements;
					if (database.driver.batchQuery === undefined) throw new Error("no batchQuery");
					// Its answer is told by its place, so the sleep's is left out of them.
					return database.driver
						.batchQuery(slowly)
						.then((answers) => (slowly === statements ? answers : answers.toSpliced(first + 1, 1)));
				},
			});
			const save = (id: string, state: StoredSnapshot["state"]): StoredSnapshot => ({
				id,
				accountId: "acc_a",
				sandboxType: "microvm",
				kind: "saved",
				name: "one",
				state,
				memory: false,
				createdAt: 100,
			});
			const soon = (then: () => Promise<unknown>) => new Promise((resolve) => setTimeout(resolve, 100)).then(then);
			const ready = async () => ids(await store.snapshots.list({ state: "ready" }));
			await store.accounts.put(ACCOUNT_A);
			// Two for a name nobody has: the second finds it taken.
			await store.snapshots.put(save("snap_a", "creating"));
			await store.snapshots.put(save("snap_b", "creating"));
			const onlyOne = ({ named }: SavedForName) => {
				if (named.length > 0) throw new Error("taken");
				return [];
			};
			const landed = await Promise.allSettled([
				store.admitSavedSnapshot({ id: "snap_a", accountId: "acc_a", name: "one" }, onlyOne),
				soon(() => store.admitSavedSnapshot({ id: "snap_b", accountId: "acc_a", name: "one" }, onlyOne)),
			]);
			expect(landed.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
			expect(await ready()).toEqual(["snap_a"]);

			// One replaced as its size is measured.
			await Promise.all([
				store.admitSavedSnapshot({ id: "snap_b", accountId: "acc_a", name: "one" }, ({ named }) =>
					named.map((snapshot) => ({ ...snapshot, state: "deleting" })),
				),
				soon(() => store.snapshots.update("snap_a", (current) => ({ ...current, sizeBytes: 7 }))),
			]);
			expect(await ready()).toEqual(["snap_b"]);
			expect(await store.snapshots.get("snap_a")).toMatchObject({ state: "deleting", sizeBytes: 7 });
		});

		it("lets a save through or has its account's deletion find it, where the two meet as they write", async () => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			// Held open a while on Postgres once the save is made ready, before that is committed.
			const held = createSqlComputeStore({
				...database.driver,
				batchQuery(statements) {
					if (database.driver.batchQuery === undefined) throw new Error("no batchQuery");
					if (database.driver.dialect !== "postgres") return database.driver.batchQuery(statements);
					const slowly = [...statements, { sql: "SELECT pg_sleep(0.3)" }];
					return database.driver.batchQuery(slowly).then((answers) => answers.slice(0, -1));
				},
			});
			const store = createSqlComputeStore(database.driver);
			await store.accounts.put(ACCOUNT_A);
			await store.snapshots.put({
				id: "snap_a",
				accountId: "acc_a",
				sandboxType: "microvm",
				kind: "saved",
				name: "one",
				state: "creating",
				memory: false,
				createdAt: 100,
			});
			const saving = held.admitSavedSnapshot({ id: "snap_a", accountId: "acc_a", name: "one" }, () => []);
			await new Promise((resolve) => setTimeout(resolve, 100));
			await store.accounts.update("acc_a", (account) => ({ ...account, closingAt: 5 }));
			const found = await store.snapshots.hasAny({ accountId: "acc_a", kind: "saved", state: "ready" });
			expect(found).toBe((await saving) !== "closed");
		});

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
				async batchQuery() {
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
				["snapshotUses", () => store.snapshotUses("acc_a", ["snap_1"])],
				["sandboxRuns", () => store.sandboxRuns?.("acc_a", 0, { limit: 10 }) ?? Promise.resolve()],
				["pruneUsageClaims", () => store.pruneUsageClaims?.(100, 10) ?? Promise.resolve()],
				["listRecentGithubRunnerJobs", () => store.listRecentGithubRunnerJobs?.("ghr_1", 10) ?? Promise.resolve()],
				["pruneGithubRunnerJobs", () => store.pruneGithubRunnerJobs?.("ghr_1", 100, 10) ?? Promise.resolve()],
				["listCommandsPage", () => store.listCommandsPage("sbx_1", { limit: 10, outputBytes: 10, maxBytes: 1e6 })],
				["commandHead", () => store.commandHead("cmd_1")],
				["unendedCommands", () => store.unendedCommands("sbx_1")],
				[
					"putSnapshotOf",
					() =>
						store.putSnapshotOf(
							{ ...({ id: "snap_1", accountId: "acc_a" } as StoredSnapshot), sandboxId: "sbx_1" },
							(current) => current,
							{ id: "snap_1", accountId: "acc_a" } as StoredSnapshot,
						),
				],
				["admitSavedSnapshot", () => store.admitSavedSnapshot({ id: "snap_1", accountId: "acc_a" }, () => [])],
				[
					"listSnapshotsPage",
					() => store.listSnapshotsPage?.({ accountId: "acc_a" }, { limit: 10 }) ?? Promise.resolve(),
				],
				["listDeliveriesPage", () => store.listDeliveriesPage?.("whk_1", 0, { limit: 10 }) ?? Promise.resolve()],
				["listDueDeliveries", () => store.listDueDeliveries?.(100, 10) ?? Promise.resolve()],
				["pruneOldest", () => store.expiry?.pruneOldest("deliveries", 0, 100) ?? Promise.resolve()],
				["deleteCommandsForSandbox", () => store.deleteCommandsForSandbox?.("sbx_1", 10) ?? Promise.resolve()],
				["deleteDeliveriesForWebhook", () => store.deleteDeliveriesForWebhook?.("whk_1", 10) ?? Promise.resolve()],
				["deleteAccountHistory", () => store.deleteAccountHistory?.("events", "acc_a", 10) ?? Promise.resolve()],
				["pruneExpiredFileUrls", () => store.pruneExpiredFileUrls?.(100, 10) ?? Promise.resolve()],
				["pruneExpiredDeviceLogins", () => store.pruneExpiredDeviceLogins?.(100, 10) ?? Promise.resolve()],
				["countPendingDeviceLogins", () => store.countPendingDeviceLogins?.(100) ?? Promise.resolve()],
				[
					"egressWrites.append",
					() =>
						store.egressWrites?.append([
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
						]) ?? Promise.resolve(),
				],
				["egressWrites.trim", () => store.egressWrites.trim("sbx_1", 5)],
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

// A record holding an escaped NUL or a lone surrogate, as a name or a command's output may, fails a plain cast, and with
// it every query that makes one over that record.
it("casts a record to jsonb only through compute_api_jsonb", async () => {
	const parts = await readdir(new URL("../src/store/", import.meta.url));
	const sources = await Promise.all(
		["sql-store.ts", ...parts.map((part) => `store/${part}`)].map((file) =>
			readFile(new URL(`../src/${file}`, import.meta.url), "utf8"),
		),
	);
	const cast = sources
		.flatMap((source) => source.split("\n"))
		.filter((line) => /\bdata\b\)*::jsonb|\bdata AS jsonb/i.test(line) && !/^\s*\/?[/*]/.test(line));
	// But to refuse a record that has no name through it, where names are unique.
	expect(cast.map((line) => line.trim())).toEqual([expect.stringMatching(/^const nameOrRefuse = /)]);
});

it("appends a batch of egress entries in one SQL statement on SQLite, preserving order and upsert semantics", async () => {
	const database = await nodeSqliteDatabase.open();
	cleanups.push(() => database.close());
	await migrateComputeStore(database.driver);
	let statements = 0;
	const counted: SqlDriver = {
		dialect: database.driver.dialect,
		query(sql, params = []) {
			statements += 1;
			return database.driver.query(sql, params);
		},
		batch(list) {
			statements += list.length;
			return database.driver.batch(list);
		},
	};
	const store = createSqlComputeStore(counted);
	await openAccounts(store, "acc_1");
	const entry = (id: string, at: number, bytesDown = 0): StoredEgressEntry => ({
		id,
		sandboxId: "sbx_1",
		accountId: "acc_1",
		at,
		method: "GET",
		host: "api.example.com",
		port: 443,
		decision: "allowed",
		swapped: [],
		inspected: true,
		bytesUp: 0,
		bytesDown,
	});
	statements = 0;
	const firstBatch = Array.from({ length: 25 }, (_, i) => entry(`egr_${i}`, 1_000 + i, i));
	await store.egressWrites.append(firstBatch);
	expect(statements).toBe(1);

	const rows = await database.driver.query<{ id: string; seq: number; version: number }>(
		"SELECT id, seq, version FROM compute_api_records WHERE kind = 'egress' ORDER BY seq ASC",
	);
	expect(rows.map((r) => r.id)).toEqual(firstBatch.map((e) => e.id));
	expect(rows.map((r) => Number(r.seq))).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));

	// Second batch with a conflict updates data and bumps version without changing the conflicting row's seq,
	// while assigning strictly greater seqs to new entries in one statement.
	statements = 0;
	await store.egressWrites.append([entry("egr_5", 1_005, 999), entry("egr_25", 2_000, 25), entry("egr_26", 2_001, 26)]);
	expect(statements).toBe(1);
	const updated = await database.driver.query<{ id: string; seq: number; version: number; data: string }>(
		"SELECT id, seq, version, data FROM compute_api_records WHERE kind = 'egress' AND id IN ('egr_5', 'egr_25', 'egr_26') ORDER BY seq ASC",
	);
	expect(updated.map((r) => ({ id: r.id, seq: Number(r.seq), version: Number(r.version) }))).toEqual([
		{ id: "egr_5", seq: 6, version: 2 },
		{ id: "egr_25", seq: 27, version: 1 },
		{ id: "egr_26", seq: 28, version: 1 },
	]);
	expect((JSON.parse(updated[0]!.data) as StoredEgressEntry).bytesDown).toBe(999);
});

it("freezes the record passed to sandboxes.update in memory and parses was once in SQL", async () => {
	const memory = createMemoryStore();
	const sample: StoredSandbox = {
		id: "sbx_freeze",
		accountId: "acc_1",
		ownerUserId: "usr_1",
		name: "freeze",
		type: "isolate",
		state: "starting",
		visibility: "private",
		subdomain: "freeze",
		labels: { env: "test" },
		env: { FOO: "bar" },
		hostLabels: {},
		capabilities: {
			exec: true,
			files: true,
			javascript: true,
			python: true,
			ports: true,
			ssh: false,
			desktop: false,
			browser: false,
			docker: false,
			kvm: false,
			pause: false,
		},
		createdBy: { kind: "user", id: "usr_1", name: "Tom" },
		createdAt: 100,
		runs: [{ from: 100 }],
		samples: [],
		ports: [],
		autoStopMinutes: 60,
		idleStopMinutes: null,
	};
	await memory.sandboxes.put(sample);
	await expect(
		memory.sandboxes.update("sbx_freeze", (current) => {
			(current as { state: string }).state = "running";
			return current;
		}),
	).rejects.toThrow(TypeError);
	await expect(
		memory.sandboxes.update("sbx_freeze", (current) => {
			(current.runs as { from: number }[]).push({ from: 200 });
			return current;
		}),
	).rejects.toThrow(TypeError);

	const database = await nodeSqliteDatabase.open();
	cleanups.push(() => database.close());
	await migrateComputeStore(database.driver);
	const sqlStore = createSqlComputeStore(database.driver);
	await sqlStore.sandboxes.put(sample);

	let seenBefore: StoredSandbox | undefined;
	const origParse = JSON.parse;
	let parseCount = 0;
	JSON.parse = (...args) => {
		parseCount += 1;
		return origParse(...args);
	};
	try {
		await sqlStore.sandboxes.update("sbx_freeze", (current) => ({ ...current, state: "running" }), undefined, {
			events(written, was) {
				seenBefore = was;
				return written.state === was.state
					? []
					: [
							{
								id: "evt_freeze_1",
								type: "sandbox.running",
								accountId: written.accountId,
								createdAt: 200,
								sandboxId: written.id,
								data: { previousState: was.state, state: written.state },
							},
						];
			},
			stored: async () => undefined,
		});
	} finally {
		JSON.parse = origParse;
	}
	// One parse for `was` (shared by `change` and `says.events`) and one for `written`.
	expect(parseCount).toBe(2);
	expect(seenBefore?.state).toBe("starting");
});

it("matchFilter and matchAnyFilter agree with matches and matchesAny across edge values", () => {
	interface Row {
		readonly id: string;
		readonly n?: number | null;
		readonly tag?: string | null;
	}
	const rows: Row[] = [
		{ id: "a", n: 0, tag: "x" },
		{ id: "b", n: -0, tag: "y" },
		{ id: "c", n: Number.NaN, tag: null },
		{ id: "d", n: 1 },
		{ id: "e", n: null, tag: "z" },
	];
	const cases: {
		where?: Partial<Row>;
		anyOf?: { readonly [K in keyof Row]?: readonly Row[K][] };
		options?: {
			readonly exclude?: { readonly [K in keyof Row]?: readonly Row[K][] };
			readonly absent?: readonly (keyof Row & string)[];
		};
	}[] = [
		{ where: undefined, anyOf: undefined },
		{ where: { n: 0 } },
		{ where: { n: Number.NaN } },
		{ where: { tag: undefined }, anyOf: { id: ["a", "d"] } },
		{ anyOf: { id: [] } },
		{ anyOf: { n: [Number.NaN, -0, undefined] } },
		{ where: { id: "a" }, options: { exclude: { tag: ["y", "z"] } } },
		{ options: { exclude: { n: [Number.NaN, 0] }, absent: ["tag"] } },
		{ options: { exclude: { tag: [] }, absent: ["n"] } },
	];
	for (const c of cases) {
		const compiled = matchFilter<Row>(c.where, c.anyOf);
		const compiledAny = matchAnyFilter<Row>(c.where, c.options);
		for (const row of rows) {
			expect(compiled(row)).toBe(matches(row, c.where, c.anyOf));
			expect(compiledAny(row)).toBe(matchesAny(row, c.where, c.options));
		}
	}
});
