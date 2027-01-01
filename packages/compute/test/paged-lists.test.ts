import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase, testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import {
	type ComputeStore,
	createMemoryStore,
	type StoredDelivery,
	type StoredEvent,
	type StoredSandbox,
	type StoredSnapshot,
} from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { parsePage } from "../src/util.ts";

const BASE_URL = "http://compute.test/v1";
const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom", email: "tom@example.test", superAdmin: true },
	"ann-token": { userId: "usr_ann", name: "Ann", email: "ann@example.test" },
	"bob-token": { userId: "usr_bob", name: "Bob", email: "bob@example.test" },
};

const opened: ComputeApi[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const api of opened.splice(0)) await api.close();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setup(store: ComputeStore, clock = () => NOW) {
	const api = createComputeApi({
		backend: { ...createStubBackend(), usageReports: undefined },
		store,
		now: clock,
		authenticatePerson: async (request) => {
			const header = request.headers.get("authorization") ?? "";
			const token = header.startsWith("Bearer ") ? header.slice(7) : "";
			return PEOPLE[token];
		},
	});
	opened.push(api);
	const clientFor = (token: string) =>
		createKantelClient({
			baseUrl: BASE_URL,
			token,
			fetch: async (input, init) => {
				const request = new Request(input, init);
				return (await api.fetch(request)) ?? new Response("Not found", { status: 404 });
			},
		});
	return { tom: clientFor("tom-token"), ann: clientFor("ann-token"), bob: clientFor("bob-token"), clientFor };
}

async function failure(promise: Promise<unknown>): Promise<KantelApiError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof KantelApiError) return error;
		throw error;
	}
	throw new Error("Expected request to fail");
}

function countingDriver(inner: SqlDriver) {
	let statements = 0;
	let rowsRead = 0;
	let bytesRead = 0;
	const driver: SqlDriver = {
		dialect: inner.dialect,
		async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
			statements++;
			const rows = await inner.query<Row>(sql, params);
			rowsRead += rows.length;
			for (const row of rows) {
				if (typeof row.data === "string") bytesRead += row.data.length;
			}
			return rows;
		},
		async batch(stmts) {
			statements += stmts.length;
			return inner.batch(stmts);
		},
		...(inner.batchQuery === undefined
			? {}
			: {
					async batchQuery(stmts) {
						statements += stmts.length;
						const results = await inner.batchQuery!(stmts);
						for (const rows of results) rowsRead += rows.length;
						return results;
					},
				}),
	};
	return {
		driver,
		reset() {
			statements = 0;
			rowsRead = 0;
			bytesRead = 0;
		},
		stats: () => ({ statements, rowsRead, bytesRead }),
	};
}

describe("keyset-paged lists", () => {
	it("accepts legacy numeric base64 cursors, rejects bad/mismatched cursors, and rejects new cursors on legacy parsePage", async () => {
		const store = createMemoryStore();
		let t = NOW;
		const { tom } = setup(store, () => (t += 1_000));

		const boxes: string[] = [];
		for (let i = 0; i < 5; i++) {
			const created = await tom.createSandbox({ name: `b-${i}`, wait: true });
			boxes.push(created.id);
		}
		const accountId = (await store.sandboxes.get(boxes[0]!))!.accountId;

		for (let i = 0; i < 5; i++) {
			const snap: StoredSnapshot = {
				id: `snap_${i}`,
				accountId,
				kind: "saved",
				name: `s-${i}`,
				sandboxId: boxes[0]!,
				sandboxType: "isolate",
				state: "ready",
				trigger: "manual",
				memory: false,
				sizeBytes: 100,
				createdAt: NOW + i * 1_000,
				takenAt: NOW + i * 1_000,
				createdBy: { kind: "user", id: "usr_tom", name: "Tom" },
			};
			await store.snapshots.put(snap);
		}
		const { webhook } = await tom.createWebhook({
			name: "h",
			url: "https://example.test/h",
			events: ["sandbox.created"],
		});
		for (let i = 0; i < 5; i++) {
			const dlv: StoredDelivery = {
				id: `dlv_${i}`,
				webhookId: webhook.id,
				accountId,
				eventId: `evt_${i}`,
				eventType: "sandbox.created",
				state: "delivered",
				attempts: 1,
				createdAt: NOW + i * 1_000,
				body: "{}",
				history: [],
			};
			await store.deliveries.put(dlv);
		}

		// 1. Legacy base64 offset cursor (`btoa("2")`) still reads the third and fourth items and returns a new keyset cursor.
		const sbxLegacy = await tom.listSandboxes({ limit: 2, cursor: btoa("2") });
		expect(sbxLegacy.items.map((b) => b.id)).toEqual([boxes[2], boxes[1]]);
		expect(sbxLegacy.nextCursor).toBeDefined();
		const sbxNext = await tom.listSandboxes({ limit: 2, cursor: sbxLegacy.nextCursor });
		expect(sbxNext.items.map((b) => b.id)).toEqual([boxes[0]]);
		expect(sbxNext.nextCursor).toBeUndefined();

		const allEvents = await tom.listEvents({ limit: 50 });
		const evLegacy = await tom.listEvents({ limit: 2, cursor: btoa("2") });
		expect(evLegacy.items.map((e) => e.id)).toEqual(allEvents.items.slice(2, 4).map((e) => e.id));
		expect(evLegacy.nextCursor).toBeDefined();

		const snapLegacy = await tom.listSnapshots({ limit: 2, cursor: btoa("2") });
		expect(snapLegacy.items.map((s) => s.id)).toEqual(["snap_2", "snap_1"]);
		expect(snapLegacy.nextCursor).toBeDefined();
		const snapNext = await tom.listSnapshots({ limit: 2, cursor: snapLegacy.nextCursor });
		expect(snapNext.items.map((s) => s.id)).toEqual(["snap_0"]);
		expect(snapNext.nextCursor).toBeUndefined();

		const dlvLegacy = await tom.listWebhookDeliveries(webhook.id, { limit: 2, cursor: btoa("2") });
		expect(dlvLegacy.items.map((d) => d.id)).toEqual(["dlv_2", "dlv_1"]);
		expect(dlvLegacy.nextCursor).toBeDefined();
		const dlvNext = await tom.listWebhookDeliveries(webhook.id, { limit: 2, cursor: dlvLegacy.nextCursor });
		expect(dlvNext.items.map((d) => d.id)).toEqual(["dlv_0"]);
		expect(dlvNext.nextCursor).toBeUndefined();

		// 2. Rollback compatibility: old `parsePage` refuses every newly emitted cursor with `invalid` rather than answering the wrong page.
		for (const nextCursor of [
			sbxLegacy.nextCursor!,
			evLegacy.nextCursor!,
			snapLegacy.nextCursor!,
			dlvLegacy.nextCursor!,
		]) {
			expect(() => parsePage(2, nextCursor)).toThrowError(KantelError);
			try {
				parsePage(2, nextCursor);
			} catch (error) {
				expect(error).toBeInstanceOf(KantelError);
				expect((error as KantelError).code).toBe("invalid");
			}
		}

		// 3. Malformed and cross-endpoint cursors are refused with `invalid`.
		for (const bad of ["not-base64!!!", "", btoa("nope"), btoa("s:3"), btoa("s:a\0"), snapLegacy.nextCursor!]) {
			expect((await failure(tom.listSandboxes({ cursor: bad }))).code).toBe("invalid");
			expect((await failure(tom.listEvents({ cursor: bad }))).code).toBe("invalid");
		}
		for (const bad of ["not-base64!!!", "", btoa("t:100:"), btoa("t:1e9:a"), sbxLegacy.nextCursor!]) {
			expect((await failure(tom.listSnapshots({ cursor: bad }))).code).toBe("invalid");
			expect((await failure(tom.listWebhookDeliveries(webhook.id, { cursor: bad }))).code).toBe("invalid");
		}

		// 4. A cursor names the page's last item, and holds nothing that counts what other accounts have.
		expect(atob(sbxLegacy.nextCursor!)).toBe(`s:${boxes[1]}`);
		expect(atob(evLegacy.nextCursor!)).toBe(`s:${evLegacy.items[1]?.id}`);
		expect(atob(snapLegacy.nextCursor!)).toBe(`t:${NOW + 1_000}:snap_1`);
		expect(atob(dlvLegacy.nextCursor!)).toBe(`t:${NOW + 1_000}:dlv_1`);
		// One from when it held a place in the whole store goes on by its time, whatever that place.
		for (const place of [0, 3, 9_999]) {
			const older = await tom.listSnapshots({ cursor: btoa(`t:${NOW + 1_500}:${place}`) });
			expect(older.items.map((s) => s.id)).toEqual(["snap_1", "snap_0"]);
		}
	});

	it("goes on from an item deleted between pages, and from no other account's", async () => {
		const store = createMemoryStore();
		const { tom, ann } = setup(store);
		const box = await tom.createSandbox({ wait: true });
		const other = await ann.createSandbox({ wait: true });
		// Three at one time, across the first page's end.
		for (const [index, at] of [5, 4, 4, 4, 3].entries()) {
			await store.snapshots.put({
				id: `snap_${index}`,
				accountId: box.accountId,
				kind: "saved",
				sandboxId: box.id,
				sandboxType: "isolate",
				state: "ready",
				trigger: "manual",
				memory: false,
				sizeBytes: 100,
				createdAt: at,
				takenAt: at,
				createdBy: { kind: "user", id: "usr_tom", name: "Tom" },
			});
		}
		const first = await tom.listSnapshots({ limit: 2 });
		const second = async () =>
			(await tom.listSnapshots({ limit: 5, cursor: first.nextCursor })).items.map((snapshot) => snapshot.id);
		expect(first.items.map((snapshot) => snapshot.id)).toEqual(["snap_0", "snap_3"]);
		expect(await second()).toEqual(["snap_2", "snap_1", "snap_4"]);
		await store.snapshots.delete("snap_3");
		expect(await second()).toEqual(["snap_2", "snap_1", "snap_4"]);
		expect((await failure(tom.listSandboxes({ cursor: btoa(`s:${other.id}`) }))).code).toBe("invalid");
		expect((await failure(tom.listSandboxes({ cursor: btoa("s:sbx_none") }))).code).toBe("invalid");
	});

	it("never repeats or skips unchanged records when sandboxes are created, deleted, or made private between pages", async () => {
		const store = createMemoryStore();
		let t = NOW;
		const { tom, ann, bob, clientFor } = setup(store, () => (t += 1_000));

		const org = await tom.createOrganisation({ name: "Acme" });
		await ann.listAccounts();
		await bob.listAccounts();
		await store.members.put({
			id: `${org.id}:usr_ann`,
			accountId: org.id,
			userId: "usr_ann",
			role: "member",
			joinedAt: NOW,
		});
		await store.members.put({
			id: `${org.id}:usr_bob`,
			accountId: org.id,
			userId: "usr_bob",
			role: "member",
			joinedAt: NOW,
		});

		// Create 6 org-visible sandboxes (oldest s0 .. newest s5) + 1 private Bob sandbox in the middle.
		const s0 = await tom.createSandbox({ account: org.id, name: "s0", visibility: "organisation", wait: true });
		const s1 = await tom.createSandbox({ account: org.id, name: "s1", visibility: "organisation", wait: true });
		const s2 = await tom.createSandbox({ account: org.id, name: "s2", visibility: "organisation", wait: true });
		const bobPriv = await bob.createSandbox({ account: org.id, name: "bob-priv", visibility: "private", wait: true });
		const s3 = await tom.createSandbox({ account: org.id, name: "s3", visibility: "organisation", wait: true });
		const s4 = await tom.createSandbox({ account: org.id, name: "s4", visibility: "organisation", wait: true });
		const s5 = await tom.createSandbox({ account: org.id, name: "s5", visibility: "organisation", wait: true });

		// Ann pages sandboxes (limit=2): page 1 sees [s5, s4].
		const p1 = await ann.listSandboxes({ account: org.id, limit: 2 });
		expect(p1.items.map((b) => b.id)).toEqual([s5.id, s4.id]);
		expect(p1.nextCursor).toBeDefined();

		// Between page 1 and page 2:
		// - Create s6 (must not shift page 2 to repeat s4)
		// - Delete s5 (must not shift page 2 to skip s3)
		// - Make s2 private (Ann must not see s2 on page 2, and page 2 must still be full with [s3, s1])
		const s6 = await tom.createSandbox({ account: org.id, name: "s6", visibility: "organisation", wait: true });
		await tom.deleteSandbox(s5.id);
		await tom.updateSandbox(s2.id, { visibility: "private" });

		const p2 = await ann.listSandboxes({ account: org.id, limit: 2, cursor: p1.nextCursor });
		expect(p2.items.map((b) => b.id)).toEqual([s3.id, s1.id]);
		expect(p2.nextCursor).toBeDefined();

		const p3 = await ann.listSandboxes({ account: org.id, limit: 2, cursor: p2.nextCursor });
		expect(p3.items.map((b) => b.id)).toEqual([s0.id]);
		expect(p3.nextCursor).toBeUndefined();

		// Neither s6 nor bobPriv nor s2 ever leaked into Ann's pages 2..3.
		expect([...p2.items, ...p3.items].map((b) => b.id)).not.toContain(s6.id);
		expect([...p2.items, ...p3.items].map((b) => b.id)).not.toContain(bobPriv.id);
		expect([...p2.items, ...p3.items].map((b) => b.id)).not.toContain(s2.id);

		// Visibility on events:
		// - Deleted org sandbox s5's events remain visible to Ann;
		// - Private sandbox s2's events are hidden from Ann once made private between pages;
		// - A gone sandbox (record removed from store) stays visible ONLY to org owner/admin (Tom), NOT Ann (member) or a limited key.
		await store.events.put({
			id: "evt_gone",
			type: "sandbox.error",
			accountId: org.id,
			sandboxId: "sbx_never_kept",
			createdAt: NOW + 100_000,
			data: {},
		});
		const evP1 = await ann.listEvents({ account: org.id, limit: 2 });
		expect(evP1.items).toHaveLength(2);
		expect(evP1.items.map((e) => e.id)).not.toContain("evt_gone");
		// Make s1 private before Ann reads remaining pages of events.
		await tom.updateSandbox(s1.id, { visibility: "private" });
		const remainingAnnEvents: string[] = [];
		let cursor = evP1.nextCursor;
		while (cursor !== undefined) {
			const page = await ann.listEvents({ account: org.id, limit: 3, cursor });
			for (const ev of page.items) {
				expect(ev.sandboxId).not.toBe(s1.id);
				expect(ev.sandboxId).not.toBe(s2.id);
				expect(ev.sandboxId).not.toBe(bobPriv.id);
				expect(ev.id).not.toBe("evt_gone");
				remainingAnnEvents.push(ev.sandboxId ?? "");
			}
			cursor = page.nextCursor;
		}
		// Deleted org sandbox s5's events WERE seen by Ann.
		expect(remainingAnnEvents).toContain(s5.id);

		// Tom (org owner) DOES see evt_gone.
		const tomEvents = await tom.listEvents({ account: org.id, limit: 5 });
		expect(tomEvents.items.map((e) => e.id)).toContain("evt_gone");

		// Limited API key sees ONLY its allowed sandboxIds (plus sandboxes it created), never evt_gone or other sandboxes.
		const issued = await tom.createApiKey({
			account: org.id,
			name: "limited",
			scopes: ["sandboxes:read", "sandboxes:write"],
			sandboxIds: [s3.id],
		});
		const keyClient = clientFor(issued.secret);
		const keyCreated = await keyClient.createSandbox({ account: org.id, name: "by-key", wait: true });

		const keyBoxes = await keyClient.listSandboxes({ account: org.id, all: true, limit: 2 });
		expect(keyBoxes.items.map((b) => b.id)).toEqual([keyCreated.id, s3.id]);
		expect(keyBoxes.nextCursor).toBeUndefined();

		const keyEvents: string[] = [];
		let keyCursor: string | undefined;
		for (;;) {
			const page = await keyClient.listEvents({ account: org.id, limit: 2, cursor: keyCursor });
			for (const ev of page.items) {
				expect(ev.id).not.toBe("evt_gone");
				if (ev.sandboxId !== undefined) expect([s3.id, keyCreated.id]).toContain(ev.sandboxId);
				keyEvents.push(ev.id);
			}
			if (page.nextCursor === undefined) break;
			keyCursor = page.nextCursor;
		}
		expect(keyEvents.length).toBeGreaterThan(0);
		// Asking directly for another sandbox's events with a limited key returns empty without leaking.
		expect((await keyClient.listEvents({ account: org.id, sandboxId: s4.id })).items).toEqual([]);

		// Making a sandbox private between page 1 and page 2 of listSnapshots hides its automatic snapshots on page 2.
		for (const [index, box] of [s0, s3, s4, s6].entries()) {
			await store.snapshots.put({
				id: `snap_vis_${index}`,
				accountId: org.id,
				kind: "automatic",
				sandboxId: box.id,
				sandboxType: "isolate",
				state: "ready",
				trigger: "manual",
				memory: false,
				sizeBytes: 100,
				createdAt: NOW + 200_000 + index * 1_000,
				takenAt: NOW + 200_000 + index * 1_000,
				createdBy: { kind: "user", id: "usr_tom", name: "Tom" },
			});
		}
		const snapP1 = await ann.listSnapshots({ account: org.id, kind: "automatic", limit: 1 });
		expect(snapP1.items.map((s) => s.id)).toEqual(["snap_vis_3"]);
		await tom.updateSandbox(s4.id, { visibility: "private" });
		const snapP2 = await ann.listSnapshots({
			account: org.id,
			kind: "automatic",
			limit: 2,
			cursor: snapP1.nextCursor,
		});
		// snap_vis_2 belongs to s4 (now private) so Ann gets snap_vis_1 and snap_vis_0 — a full page with no leak.
		expect(snapP2.items.map((s) => s.id)).toEqual(["snap_vis_1", "snap_vis_0"]);
		expect(snapP2.nextCursor).toBeUndefined();
	});

	it("names the sandboxes a page of saved snapshots is of, in one read, to those who may read each", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const counter = countingDriver(database.driver);
		const store = createSqlComputeStore(counter.driver);
		const { tom, ann, clientFor } = setup(store);
		const org = await tom.createOrganisation({ name: "Org", defaultVisibility: "organisation" });
		await ann.getCaller();
		await store.members.put({
			id: `${org.id}:usr_ann`,
			accountId: org.id,
			userId: "usr_ann",
			role: "member",
			joinedAt: NOW,
		});
		const save = async (name: string, visibility: "organisation" | "private") => {
			const box = await tom.createSandbox({ account: org.id, name, visibility, wait: true });
			await tom.saveSnapshot({ name: `${name}-saved`, sandboxId: box.id });
			return box;
		};
		const open = await save("open", "organisation");
		await save("hidden", "private");
		const gone = await save("gone", "organisation");
		await tom.deleteSandbox(gone.id);
		const names = async (client: typeof tom) =>
			Object.fromEntries(
				(await client.listSnapshots({ account: org.id, kind: "saved" })).items.map((each) => [
					each.name,
					each.sandboxName,
				]),
			);
		expect(await names(tom)).toEqual({ "open-saved": "open", "hidden-saved": "hidden", "gone-saved": undefined });
		// Listed to Ann as before, but without the private one's name.
		expect(await names(ann)).toEqual({ "open-saved": "open", "hidden-saved": "", "gone-saved": undefined });
		// Nor is any to a key that may not read sandboxes, or only one of them.
		const key = async (scopes: Parameters<typeof tom.createApiKey>[0]["scopes"], sandboxIds?: string[]) =>
			clientFor((await tom.createApiKey({ account: org.id, name: "key", scopes, sandboxIds })).secret);
		expect(await names(await key(["snapshots:read"]))).toMatchObject({ "open-saved": "", "hidden-saved": "" });
		expect(await names(await key(["snapshots:read", "sandboxes:read"], [open.id]))).toMatchObject({
			"open-saved": "open",
			"hidden-saved": "",
		});

		const spent = async () => {
			counter.reset();
			await names(tom);
			return counter.stats().statements;
		};
		const few = await spent();
		for (let at = 0; at < 20; at++) await save(`more-${at}`, "organisation");
		expect(await spent()).toBe(few);
	});

	for (const kind of testDatabaseKinds()) {
		const timeout = kind.testTimeoutMs === undefined ? {} : { timeout: kind.testTimeoutMs };

		it(
			`pages sandboxes, events, snapshots, and deliveries identically across memory and ${kind.name}`,
			timeout,
			async () => {
				const database = await kind.open();
				cleanups.push(() => database.close());
				await migrateComputeStore(database.driver);
				const sqlStore = createSqlComputeStore(database.driver);
				const wholeSandboxLists: unknown[] = [];
				const watchedSql: ComputeStore = {
					...sqlStore,
					sandboxes: {
						...sqlStore.sandboxes,
						list: (where, anyOf) => {
							wholeSandboxLists.push({ where, anyOf });
							return sqlStore.sandboxes.list(where, anyOf);
						},
					},
				};

				const results: { sandboxes: string[][]; filtered: string[][]; events: string[][]; rareSince: string[] }[] = [];
				for (const store of [createMemoryStore(), watchedSql]) {
					let t = NOW;
					const { tom } = setup(store, () => (t += 1_000));
					const seed = await tom.createSandbox({ wait: true, name: "seed" });
					const proto = (await store.sandboxes.get(seed.id)) as StoredSandbox;
					await store.sandboxes.delete(seed.id);
					for (const ev of await store.events.list({ accountId: proto.accountId })) {
						await store.events.delete(ev.id);
					}

					for (let i = 0; i < 8; i++) {
						await store.sandboxes.put({
							...proto,
							id: `sbx_${i}`,
							name: `box-${i}`,
							state: i === 7 ? "deleted" : i % 2 === 0 ? "running" : "stopped",
							labels: { tier: i % 3 === 0 ? "gold" : "std" },
							createdAt: NOW + i * 1_000,
						});
					}
					for (let i = 0; i < 12; i++) {
						const evt: StoredEvent = {
							id: `evt_${i}`,
							type: i % 4 === 0 ? "sandbox.oom_kill" : "sandbox.running",
							accountId: proto.accountId,
							sandboxId: `sbx_${i % 6}`,
							createdAt: NOW + i * 1_000,
							data: {},
						};
						await store.events.put(evt);
					}

					wholeSandboxLists.splice(0);
					const sandboxes: string[][] = [];
					let cursor: string | undefined;
					for (;;) {
						const page = await tom.listSandboxes({ all: true, limit: 3, cursor });
						sandboxes.push(page.items.map((b) => b.id));
						if (page.nextCursor === undefined) break;
						cursor = page.nextCursor;
					}

					const filtered: string[][] = [];
					cursor = undefined;
					for (;;) {
						const page = await tom.listSandboxes({ all: true, label: { tier: "gold" }, limit: 2, cursor });
						filtered.push(page.items.map((b) => b.id));
						if (page.nextCursor === undefined) break;
						cursor = page.nextCursor;
					}

					const events: string[][] = [];
					cursor = undefined;
					for (;;) {
						const page = await tom.listEvents({ limit: 4, cursor });
						events.push(page.items.map((e) => e.id));
						if (page.nextCursor === undefined) break;
						cursor = page.nextCursor;
					}

					const rareSince = (
						await tom.listEvents({ type: "sandbox.oom_kill", since: NOW + 4_000, limit: 10 })
					).items.map((e) => e.id);

					results.push({ sandboxes, filtered, events, rareSince });
				}

				expect(wholeSandboxLists).toEqual([]);
				expect(results[1]).toEqual(results[0]);
				expect(results[1]?.sandboxes).toEqual([["sbx_6", "sbx_5", "sbx_4"], ["sbx_3", "sbx_2", "sbx_1"], ["sbx_0"]]);
				expect(results[1]?.filtered).toEqual([["sbx_6", "sbx_3"], ["sbx_0"]]);
				expect(results[1]?.rareSince).toEqual(["evt_8", "evt_4"]);
			},
		);
	}

	it("finds every event since a time, those written a little out of order too, and stores one written twice once", async () => {
		for (const kind of ["memory", "sqlite"] as const) {
			const store =
				kind === "memory"
					? createMemoryStore()
					: await (async () => {
							const database = await nodeSqliteDatabase.open();
							cleanups.push(() => database.close());
							await migrateComputeStore(database.driver);
							return createSqlComputeStore(database.driver);
						})();
			const { tom } = setup(store);
			const accountId = (await tom.createSandbox({ wait: true })).accountId;
			const put = (id: string, at: number, type: StoredEvent["type"] = "sandbox.running") =>
				store.eventWrites.put([{ id, type, accountId, createdAt: NOW + at, data: {} }]);
			await put("evt_old", 1_000);
			await put("evt_first", 100_000);
			await put("evt_new", 101_000);
			// Another gateway's, timed before the two above and written after them; and one written again later.
			await put("evt_late", 60_000);
			await put("evt_old", 200_000);
			const since = NOW + 90_000;
			const ids = async (query: { type?: "sandbox.running" }) =>
				(await tom.listEvents({ since, ...query })).items.map((event) => event.id);
			expect(await ids({}), kind).toEqual(["evt_new", "evt_first"]);
			expect(await ids({ type: "sandbox.running" }), kind).toEqual(["evt_new", "evt_first"]);
			const again = (await tom.listEvents({})).items.filter((event) => event.id === "evt_old");
			expect(again.map((event) => event.createdAt - NOW)).toEqual([1_000]);
		}
	});

	it("keeps listSandboxes, listEvents (deep page, rare type, since) and listSnapshots O(page) on SQLite", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const counter = countingDriver(database.driver);
		const store = createSqlComputeStore(counter.driver);
		const { tom } = setup(store);

		const seed = await tom.createSandbox({ wait: true });
		const proto = (await store.sandboxes.get(seed.id)) as StoredSandbox;
		await store.sandboxes.delete(seed.id);

		// Seed 300 undeleted sandboxes + 300 deleted sandboxes, 1000 events across 50 sandboxes, 500 snapshots.
		const sbxStmts: { sql: string; params: SqlValue[] }[] = [];
		for (let i = 0; i < 600; i++) {
			const rec: StoredSandbox = {
				...proto,
				id: `sbx_b_${i}`,
				name: `box-${i}`,
				state: i >= 300 ? "deleted" : i % 2 === 0 ? "running" : "stopped",
				createdAt: NOW - (600 - i) * 1_000,
			};
			sbxStmts.push({
				sql: "INSERT INTO compute_api_records (kind, id, seq, version, data) VALUES ('sandboxes', ?, ?, 1, ?)",
				params: [rec.id, 10 + i, JSON.stringify(rec)],
			});
		}
		await database.driver.batch(sbxStmts);

		const evtStmts: { sql: string; params: SqlValue[] }[] = [];
		for (let i = 0; i < 1_000; i++) {
			const evt: StoredEvent = {
				id: `evt_b_${i}`,
				type: i % 100 === 99 ? "sandbox.oom_kill" : "sandbox.running",
				accountId: proto.accountId,
				sandboxId: `sbx_b_${i % 50}`,
				createdAt: NOW - (1_000 - i) * 1_000,
				data: {},
			};
			evtStmts.push({
				sql: "INSERT INTO compute_api_records (kind, id, seq, version, data) VALUES ('events', ?, ?, 1, ?)",
				params: [evt.id, 100 + i, JSON.stringify(evt)],
			});
		}
		await database.driver.batch(evtStmts);

		const snapStmts: { sql: string; params: SqlValue[] }[] = [];
		for (let i = 0; i < 500; i++) {
			const snap: StoredSnapshot = {
				id: `snp_b_${i}`,
				accountId: proto.accountId,
				kind: "automatic",
				sandboxId: `sbx_b_${i % 50}`,
				sandboxType: "isolate",
				state: "ready",
				trigger: "manual",
				memory: false,
				sizeBytes: 100,
				createdAt: NOW - (500 - i) * 1_000,
				takenAt: NOW - (500 - i) * 1_000,
				createdBy: { kind: "user", id: "usr_tom", name: "Tom" },
			};
			snapStmts.push({
				sql: "INSERT INTO compute_api_records (kind, id, seq, version, data) VALUES ('snapshots', ?, ?, 1, ?)",
				params: [snap.id, 100 + i, JSON.stringify(snap)],
			});
		}
		await database.driver.batch(snapStmts);

		// 1. listSandboxes (all=true, limit=20) reads O(page), never the 300 undeleted or 300 deleted rows.
		counter.reset();
		const sbxPage1 = await tom.listSandboxes({ all: true, limit: 20 });
		expect(sbxPage1.items).toHaveLength(20);
		expect(counter.stats().rowsRead).toBeLessThanOrEqual(30);
		expect(counter.stats().statements).toBeLessThanOrEqual(8);

		// 2. listEvents page 10 (limit=20) uses batched sandboxesRead (not N+1) and O(page) rows.
		let cursor: string | undefined;
		for (let p = 1; p < 10; p++) {
			cursor = (await tom.listEvents({ limit: 20, cursor })).nextCursor;
		}
		counter.reset();
		const evPage10 = await tom.listEvents({ limit: 20, cursor });
		expect(evPage10.items).toHaveLength(20);
		expect(counter.stats().statements).toBeLessThanOrEqual(8);
		expect(counter.stats().rowsRead).toBeLessThanOrEqual(60);

		// 3. listEvents with recent since (and rare type) stops at since instead of reading 1000 rows.
		counter.reset();
		const evSince = await tom.listEvents({ type: "sandbox.oom_kill", since: NOW - 20_000, limit: 20 });
		expect(evSince.items).toHaveLength(1);
		expect(counter.stats().statements).toBeLessThanOrEqual(8);
		expect(counter.stats().rowsRead).toBeLessThanOrEqual(15);

		// 4. listSnapshots page 5 (limit=20) uses batched sandboxesRead and O(page) rows.
		let snapCursor: string | undefined;
		for (let p = 1; p < 5; p++) {
			snapCursor = (await tom.listSnapshots({ limit: 20, cursor: snapCursor })).nextCursor;
		}
		counter.reset();
		const snapPage5 = await tom.listSnapshots({ limit: 20, cursor: snapCursor });
		expect(snapPage5.items).toHaveLength(20);
		expect(counter.stats().statements).toBeLessThanOrEqual(10);
		expect(counter.stats().rowsRead).toBeLessThanOrEqual(60);
	});

	it("reads a long list in a few large batches when a filter matches little", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const counter = countingDriver(database.driver);
		const store = createSqlComputeStore(counter.driver);
		const { tom } = setup(store);
		const seed = await tom.createSandbox({ wait: true });
		const proto = (await store.sandboxes.get(seed.id)) as StoredSandbox;
		await store.sandboxes.delete(seed.id);
		const total = 2_500;
		await database.driver.batch(
			Array.from({ length: total }, (_, i) => {
				const labels: Record<string, string> = i === 0 || i === 1_200 ? { rare: "yes" } : {};
				const record: StoredSandbox = {
					...proto,
					id: `sbx_l_${i}`,
					name: `box-${i}`,
					state: i % 2 === 0 ? "running" : "stopped",
					labels,
					createdAt: NOW - (total - i) * 1_000,
				};
				return {
					sql: "INSERT INTO compute_api_records (kind, id, seq, version, data) VALUES ('sandboxes', ?, ?, 1, ?)",
					params: [record.id, 10 + i, JSON.stringify(record)],
				};
			}),
		);

		counter.reset();
		const page = await tom.listSandboxes({ all: true, label: { rare: "yes" }, limit: 50 });
		expect(page.items.map((sandbox) => sandbox.id)).toEqual(["sbx_l_1200", "sbx_l_0"]);
		expect(page.nextCursor).toBeUndefined();
		// 51, 204, then 501 at a time: 7 batches, 2 statements each on SQLite, and the caller's own few.
		expect(counter.stats().statements).toBeLessThanOrEqual(22);
		expect(counter.stats().rowsRead).toBeLessThanOrEqual(total + 20);
	});
});
