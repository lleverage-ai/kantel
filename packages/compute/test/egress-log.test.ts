// An account's egress log (`GET /egress`): that it is what reading its sandboxes one by one gives, to whoever asks and
// on every store; that a page reads a bounded number of entries however long the logs and however little a filter
// matches, by the indexes there are; and that following it gives what arrived since, all of it and once. With
// KANTEL_TEST_POSTGRES_URL set, that on Postgres too, where batches are truly written at once.
import { createKantelClient, KantelApiError, type KantelClient } from "@kantel/api/sdk";
import type { SqlDriver, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase, pgliteDatabase, type TestDatabaseKind, testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import { EGRESS_LOOKED_THROUGH, egressPage, encodeArrivals } from "../src/egress/egress-log.ts";
import type { ReportedEgress } from "../src/egress/egress-reports.ts";
import { createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore, type StoredEgressEntry } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { openAccounts } from "./accounts-fixture.ts";

const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom" },
	"ann-token": { userId: "usr_ann", name: "Ann" },
	"bob-token": { userId: "usr_bob", name: "Bob" },
	"eve-token": { userId: "usr_eve", name: "Eve" },
	"zed-token": { userId: "usr_zed", name: "Zed" },
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

type Statement = { readonly sql: string; readonly params: readonly SqlValue[] };

/** An empty store of a kind, and the statements it is asked. */
async function sqlStore(kind: TestDatabaseKind) {
	const { driver, close } = await kind.open();
	closers.push(close);
	await migrateComputeStore(driver);
	const asked: Statement[] = [];
	const traced: SqlDriver = {
		...driver,
		query: (sql, params = []) => {
			asked.push({ sql, params });
			return driver.query(sql, params);
		},
	};
	return { store: createSqlComputeStore(traced), driver, asked };
}

const STORES: readonly { readonly name: string; readonly make: () => Promise<ComputeStore> }[] = [
	{ name: "in memory", make: async () => createMemoryStore() },
	...[nodeSqliteDatabase, pgliteDatabase].map((kind) => ({
		name: `on ${kind.name}`,
		make: async () => (await sqlStore(kind)).store,
	})),
];
const sqlTimeout = pgliteDatabase.testTimeoutMs === undefined ? {} : { timeout: pgliteDatabase.testTimeoutMs };

const entry = (
	sandboxId: string,
	n: number | string,
	at: number,
	over: Partial<StoredEgressEntry> = {},
): StoredEgressEntry => ({
	id: `egr_${sandboxId}_${n}`,
	sandboxId,
	accountId: "acc_a",
	at,
	method: "GET",
	host: "registry.npmjs.org",
	port: 443,
	path: `/p/${n}`,
	decision: "allowed",
	swapped: [],
	inspected: true,
	bytesUp: 0,
	bytesDown: 0,
	...over,
});

const reported = (sandboxId: string, at: number, over: Partial<ReportedEgress> = {}): ReportedEgress => ({
	at,
	sandboxId,
	method: "GET",
	host: "api.github.com",
	port: 443,
	path: `/at/${at}`,
	allowed: true,
	swapped: [],
	inspected: true,
	bytesUp: 1,
	bytesDown: 2,
	...over,
});

/** Where the page after one that ended at `last` begins. */
const placeOf = async (store: ComputeStore, last: StoredEgressEntry | undefined) => {
	const seq = last && (await store.seqOf("egress", last.id, { accountId: last.accountId }));
	return last === undefined || seq === undefined ? undefined : { at: last.at, seq };
};

/** Every page of a log, `limit` at a time. */
async function wholeLog(client: KantelClient, query: Parameters<KantelClient["listEgress"]>[0]) {
	const items: Awaited<ReturnType<KantelClient["listEgress"]>>["items"][number][] = [];
	let cursor: string | undefined;
	do {
		const page = await client.listEgress({ ...query, ...(cursor === undefined ? {} : { cursor }) });
		items.push(...page.items);
		cursor = page.nextCursor;
	} while (cursor !== undefined);
	return items;
}

async function codeOf(call: Promise<unknown>): Promise<string> {
	try {
		await call;
		return "answered";
	} catch (error) {
		if (error instanceof KantelApiError) return error.code;
		throw error;
	}
}

describe.each(STORES)("an account's egress log, $name", sqlTimeout, ({ make }) => {
	it("pages through several logs as one, in order, whatever their lengths, ties and the page's size", async () => {
		const store = await openAccounts(await make(), "acc_a");
		// One busy, one with a single old entry, one with none, and two whose entries fall at the busy one's times.
		const logs = {
			sbx_busy: Array.from({ length: 120 }, (_, n) => entry("sbx_busy", n, 1000 + n * 10)),
			sbx_old: [entry("sbx_old", 0, 5)],
			sbx_tied: Array.from({ length: 40 }, (_, n) => entry("sbx_tied", n, 1500 + Math.floor(n / 4) * 10)),
			sbx_late: Array.from({ length: 30 }, (_, n) => entry("sbx_late", n, 2300 - n)),
		};
		const arrived: StoredEgressEntry[] = [];
		for (const entries of Object.values(logs)) {
			await store.egressWrites.append(entries);
			arrived.push(...entries);
		}
		await store.egressWrites.append([entry("sbx_else", 0, 9999)]);
		const expected = arrived
			.map((each, index) => ({ each, index }))
			.sort((a, b) => b.each.at - a.each.at || b.index - a.index)
			.map(({ each }) => each.id);
		for (const size of [1, 7, 50, 191, 400]) {
			const read: string[] = [];
			let after: Awaited<ReturnType<typeof placeOf>>;
			do {
				const page = await egressPage(store.egressReads, [...Object.keys(logs), "sbx_none"], { size, after });
				read.push(...page.items.map(({ id }) => id));
				after = await placeOf(store, page.next);
			} while (after !== undefined);
			expect(read, `${size} at a time`).toEqual(expected);
		}
	});

	it("answers each caller what they could read one by one, and follows no more", async () => {
		const store = await make();
		const api = createComputeApi({
			store,
			backend: createStubBackend(),
			// Eve may not use the shared host every sandbox here is on.
			sharedHosts: async (userId) => userId !== "usr_eve",
			authenticatePerson: async (request) => PEOPLE[request.headers.get("authorization")?.slice(7) ?? ""],
			fetch: async () => new Response(null, { status: 204 }),
		});
		closers.push(() => api.close());
		const client = (token: string) =>
			createKantelClient({
				baseUrl: "http://compute.test/v1",
				token,
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
		const [tom, ann, bob, eve] = ["tom-token", "ann-token", "bob-token", "eve-token"].map(client) as [
			KantelClient,
			KantelClient,
			KantelClient,
			KantelClient,
		];
		const org = await tom.createOrganisation({ name: "Acme" });
		for (const [who, role] of [
			[ann, "admin"],
			[bob, "member"],
			[eve, "member"],
		] as const) {
			await who.joinOrganisation({ code: (await tom.createInvite(org.id, { role })).code ?? "" });
		}
		const account = org.id;
		const make1 = (who: KantelClient, name: string, visibility: "private" | "organisation") =>
			who.createSandbox({ account, name, visibility, wait: true });
		const shared = await make1(tom, "shared", "organisation");
		const toms = await make1(tom, "toms", "private");
		const bobs = await make1(bob, "bobs", "private");
		const gone = await make1(tom, "gone", "organisation");
		const elsewhere = await ann.createSandbox({ name: "elsewhere", wait: true });

		const scopes = ["account:read", "sandboxes:read", "sandboxes:write"] as const;
		const limited = await tom.createApiKey({ name: "one", account, scopes: [...scopes], sandboxIds: [shared.id] });
		const limitedMade = await client(limited.secret).createSandbox({ account, name: "by-key", wait: true });
		const callers: [string, KantelClient][] = [
			["the owner", tom],
			["an admin", ann],
			["a member", bob],
			["a member kept off the shared hosts", eve],
			["a key for one sandbox", client(limited.secret)],
			["an admin's key", client((await ann.createApiKey({ name: "b", account, scopes: ["account:read"] })).secret)],
			[
				"a key that can't read the account",
				client((await tom.createApiKey({ name: "s", account, scopes: ["sandboxes:read"] })).secret),
			],
			[
				"a token that can't read the account",
				client((await tom.createPersonalToken({ name: "t", scopes: ["sandboxes:read"] })).secret),
			],
			["a member's token", client((await bob.createPersonalToken({ name: "u", scopes: ["account:read"] })).secret)],
		];
		const all = [shared, toms, bobs, gone, elsewhere, limitedMade];
		const start = new Map(
			await Promise.all(
				callers.map(async ([who, caller]) => {
					const page = await caller.listEgress({ account }).catch(() => undefined);
					return [who, page?.followCursor ?? encodeArrivals("")] as const;
				}),
			),
		);
		for (const [index, sandbox] of all.entries())
			await api.service.recordEgress(
				STUB_HOST_ID,
				Array.from({ length: 5 }, (_, n) => reported(sandbox.id, 100 * n + index)),
			);
		await tom.deleteSandbox(gone.id);
		await api.service.idle();

		const seen: Record<string, readonly string[]> = {};
		for (const [who, caller] of callers) {
			const now = all.filter((sandbox) => sandbox !== gone && sandbox !== elsewhere);
			const oneByOne: string[] = [];
			for (const sandbox of [...now, gone]) {
				const read = await caller.getSandboxEgress(sandbox.id).catch(() => undefined);
				// Its own log, asked of the account's route, is the same read.
				const own = await caller.listEgress({ sandboxId: sandbox.id }).catch(() => undefined);
				expect(
					own?.items.map(({ id }) => id),
					`${who}, ${sandbox.name}`,
				).toEqual(read?.entries.map(({ id }) => id));
				if (sandbox !== gone) oneByOne.push(...(read?.entries.map(({ id }) => id) ?? []));
			}
			if (who.includes("can't read the account")) {
				expect(await codeOf(caller.listEgress({ account }))).toBe("forbidden");
				expect(await codeOf(caller.listEgress({ account, follow: start.get(who) ?? "" }))).toBe("forbidden");
				expect(oneByOne).toEqual([]);
				continue;
			}
			const log = await wholeLog(caller, { account, limit: 4 });
			expect(log.map(({ id }) => id).sort(), who).toEqual([...oneByOne].sort());
			expect(
				log.map(({ at }) => at),
				who,
			).toEqual(log.map(({ at }) => at).sort((a, b) => b - a));
			expect(
				log.every(({ sandboxId, sandboxName }) => now.find(({ id }) => id === sandboxId)?.name === sandboxName),
			).toBe(true);
			const followed = await caller.listEgress({ account, follow: start.get(who) ?? "" });
			expect(followed.items.map(({ id }) => id).sort(), `${who}, following`).toEqual([...oneByOne].sort());
			seen[who] = [...new Set(log.map(({ sandboxName }) => sandboxName))].sort();
		}
		// And the reads were of something: each kind of caller sees their own set.
		expect(seen).toEqual({
			"the owner": ["by-key", "shared", "toms"],
			"an admin": ["by-key", "shared"],
			"a member": ["bobs", "by-key", "shared"],
			"a member kept off the shared hosts": [],
			"a key for one sandbox": ["by-key", "shared"],
			"an admin's key": ["by-key", "shared"],
			"a member's token": ["bobs", "by-key", "shared"],
		});
		// Someone outside it, an account that isn't the sandbox's, and the default account, which is their own.
		const outsider = client("zed-token");
		expect(await codeOf(outsider.listEgress({ account }))).toBe(await codeOf(outsider.listSandboxes({ account })));
		expect(await codeOf(outsider.listEgress({ account }))).not.toBe("answered");
		expect(await codeOf(ann.listEgress({ account, sandboxId: elsewhere.id }))).toBe("not_found");
		expect((await ann.listEgress()).items.map(({ sandboxName }) => sandboxName)).toEqual(Array(5).fill("elsewhere"));
	});

	it("follows one sandbox by its own entries, however busy the account's others are", async () => {
		const store = await make();
		const api = createComputeApi({
			store,
			backend: createStubBackend(),
			authenticatePerson: async () => PEOPLE["tom-token"],
			fetch: async () => new Response(null, { status: 204 }),
		});
		closers.push(() => api.close());
		const tom = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tom-token",
			fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
		});
		const quiet = await tom.createSandbox({ name: "quiet", wait: true });
		const busy = await tom.createSandbox({ name: "busy", wait: true });
		const report = (sandboxId: string, from: number, count: number) =>
			api.service.recordEgress(
				STUB_HOST_ID,
				Array.from({ length: count }, (_, n) => reported(sandboxId, from + n)),
			);
		const follow = (cursor: string | undefined) => tom.listEgress({ sandboxId: quiet.id, follow: cursor ?? "" });
		await report(quiet.id, 1000, 2);
		await report(busy.id, 1, 1);
		const own = (await tom.listEgress({ sandboxId: quiet.id })).followCursor;
		expect((await tom.getSandboxEgress(quiet.id)).followCursor).toBe(own);
		// As a gateway from before this gave it: the account's last entry, which is the other sandbox's.
		const accounts = (await tom.listEgress()).followCursor;
		expect(accounts).not.toBe(own);
		// One of its own, made earlier than all it has.
		await report(busy.id, 10, 50);
		await report(quiet.id, 500, 1);
		for (const cursor of [own, accounts]) {
			const read = await follow(cursor);
			expect(read.items.map(({ at }) => at)).toEqual([500]);
			expect(await follow(read.followCursor)).toEqual({ items: [], followCursor: read.followCursor });
		}

		// More than one read looks through, and the other's log trimmed past its first entries: this one's place is still there.
		await report(busy.id, 5000, EGRESS_LOOKED_THROUGH);
		await report(busy.id, 7000, 1);
		await api.service.idle();
		expect((await follow(own)).items.map(({ at }) => at)).toEqual([500]);
		// The account's, followed as before, says to start over.
		expect(await tom.listEgress({ follow: accounts ?? "" })).toEqual({ items: [] });
	});

	it("narrows by decision, what was swapped and a search, as pages of what matches", async () => {
		const store = await openAccounts(await make(), "acc_a");
		const entries = Array.from({ length: 60 }, (_, n) =>
			entry("sbx_1", n, n, {
				...(n % 3 === 0 ? { decision: "denied" as const } : {}),
				...(n % 4 === 0 ? { swapped: ["GH_TOKEN"] } : {}),
				...(n % 5 === 0 ? { host: "Example.com", port: 8443 } : {}),
			}),
		);
		await store.sandboxes.put({ id: "sbx_1", accountId: "acc_a", state: "running" } as never);
		await store.egressWrites.append(entries);
		const { egressWanted } = await import("../src/egress/egress-log.ts");
		const ids = async (query: Parameters<typeof egressWanted>[0], size = 100) => {
			const filter =
				query.decision !== undefined || query.swapped !== undefined
					? { decision: query.decision, swapped: query.swapped }
					: undefined;
			const found: number[] = [];
			let after: Awaited<ReturnType<typeof placeOf>>;
			do {
				const page = await egressPage(store.egressReads, ["sbx_1"], {
					size,
					after,
					wanted: egressWanted(query),
					filter,
				});
				found.push(...page.items.map(({ at }) => at));
				after = await placeOf(store, page.next);
			} while (after !== undefined);
			return found;
		};
		const newest = (keep: (n: number) => boolean) => entries.flatMap((_, n) => (keep(n) ? [n] : [])).reverse();
		expect(await ids({ decision: "denied" })).toEqual(newest((n) => n % 3 === 0));
		expect(await ids({ decision: "denied" }, 5)).toEqual(newest((n) => n % 3 === 0));
		expect(await ids({ swapped: true, decision: "allowed" })).toEqual(newest((n) => n % 4 === 0 && n % 3 !== 0));
		expect(await ids({ swapped: false, decision: "denied" }, 4)).toEqual(newest((n) => n % 4 !== 0 && n % 3 === 0));
		expect(await ids({ search: " EXAMPLE.com:8443/p " })).toEqual(newest((n) => n % 5 === 0));
		// The scheme's own port isn't written.
		expect(await ids({ search: "npmjs.org/p/1" })).toEqual(newest((n) => /^1/.test(String(n)) && n % 5 !== 0));
	});

	it("follows what arrived, late entries too, and says to start over when too much did", async () => {
		const store = await openAccounts(await make(), "acc_a", "acc_b");
		const reads = store.egressReads;
		await store.egressWrites.append([entry("sbx_1", 1, 1000)]);
		const start = await reads.arrivals({ accountId: "acc_a" });
		const quiet = await reads.arrived({ accountId: "acc_a" }, start, 100);
		expect(quiet).toEqual({ entries: [], last: start });
		// Made before the newest there is, as a long request is by the time it ends.
		await store.egressWrites.append([entry("sbx_2", 1, 5)]);
		await store.egressWrites.append([entry("sbx_3", 1, 2000, { accountId: "acc_b" })]);
		const first = await reads.arrived({ accountId: "acc_a" }, quiet?.last ?? "", 100);
		expect(first?.entries.map(({ id }) => id)).toEqual(["egr_sbx_2_1"]);
		const second = await reads.arrived({ accountId: "acc_a" }, first?.last ?? "", 100);
		expect(second?.entries).toEqual([]);
		await store.egressWrites.append(Array.from({ length: 6 }, (_, n) => entry("sbx_1", `more${n}`, n)));
		expect(await reads.arrived({ accountId: "acc_a" }, second?.last ?? "", 5)).toBeUndefined();
		expect((await reads.arrived({ accountId: "acc_a" }, second?.last ?? "", 100))?.entries).toHaveLength(6);
	});

	it("follows an account by its own entries, whatever another does", async () => {
		const store = await openAccounts(await make(), "acc_busy", "acc_quiet");
		const reads = store.egressReads;
		const append = (sandboxId: string, accountId: string, from: number, count: number) =>
			store.egressWrites.append(
				Array.from({ length: count }, (_, n) => entry(sandboxId, from + n, from + n, { accountId })),
			);
		await append("sbx_busy", "acc_busy", 0, 50);
		// With none of its own yet, it is told nothing of the other's, and misses none of its first.
		const none = await reads.arrivals({ accountId: "acc_quiet" });
		expect(none).toBe("");
		await append("sbx_quiet", "acc_quiet", 0, 2);
		await append("sbx_busy", "acc_busy", 50, 50);
		const first = await reads.arrived({ accountId: "acc_quiet" }, none, 10);
		expect(first?.entries.map(({ id }) => id)).toEqual(["egr_sbx_quiet_0", "egr_sbx_quiet_1"]);
		expect(first?.last).toBe("egr_sbx_quiet_1");
		expect(await reads.arrivals({ accountId: "acc_quiet" })).toBe("egr_sbx_quiet_1");
		await append("sbx_quiet", "acc_quiet", 2, 1);
		await append("sbx_busy", "acc_busy", 100, 50);
		expect(
			(await reads.arrived({ accountId: "acc_quiet" }, "egr_sbx_quiet_1", 10))?.entries.map(({ id }) => id),
		).toEqual(["egr_sbx_quiet_2"]);
		// Another account's entry says no more than one that is gone.
		expect(await reads.arrived({ accountId: "acc_quiet" }, "egr_sbx_busy_0", 1000)).toBeUndefined();
		expect(await reads.arrived({ accountId: "acc_quiet" }, "egr_none", 1000)).toBeUndefined();
	});
});

describe.each(testDatabaseKinds())("following on $name", sqlTimeout, (kind) => {
	it("passes no entry, however many batches are written at once as it reads", async () => {
		const { store } = await sqlStore(kind);
		await openAccounts(store, "acc_0", "acc_1", "acc_2");
		const batches = Array.from({ length: 80 }, (_, batch) =>
			Array.from({ length: 1 + (batch % 4) }, (_, n) =>
				entry(`sbx_${batch % 9}`, `${batch}_${n}`, batch, { accountId: `acc_${batch % 3}` }),
			),
		);
		const waiting = [...batches];
		const seen: string[] = [];
		const read = new Map(["acc_0", "acc_1", "acc_2"].map((accountId) => [accountId, ""]));
		let writing = true;
		const written = Promise.all(
			Array.from({ length: 6 }, async () => {
				for (let batch = waiting.shift(); batch !== undefined; batch = waiting.shift())
					await store.egressWrites.append(batch);
			}),
		).finally(() => {
			writing = false;
		});
		for (let last = false; !last; ) {
			last = !writing;
			for (const [accountId, from] of read) {
				const arrived = await store.egressReads.arrived({ accountId }, from, 1000);
				seen.push(...(arrived?.entries ?? []).map(({ id }) => id));
				read.set(accountId, arrived?.last ?? from);
			}
		}
		await written;
		expect(seen.toSorted()).toEqual(
			batches
				.flat()
				.map(({ id }) => id)
				.toSorted(),
		);
	});

	it("reads what a host's report needs once, however many sandboxes it is about", async () => {
		const { store, asked } = await sqlStore(kind);
		const api = createComputeApi({
			store,
			backend: createStubBackend(),
			authenticatePerson: async () => PEOPLE["tom-token"],
			fetch: async () => new Response(null, { status: 204 }),
		});
		closers.push(() => api.close());
		const client = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tom-token",
			fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
		});
		const made: { readonly id: string }[] = [];
		for (let n = 0; n < 6; n++) made.push(await client.createSandbox({ name: `s${n}`, wait: true }));
		await api.service.idle();
		const report = async (sandboxes: readonly { readonly id: string }[]) => {
			asked.length = 0;
			await api.service.recordEgress(
				STUB_HOST_ID,
				sandboxes.map(({ id }, n) => reported(id, n)),
			);
			return asked.length;
		};
		const one = await report(made.slice(0, 1));
		expect(await report(made)).toBe(one);
		// Open-account check is folded into the insert statement itself rather than querying `accounts` separately.
		expect(asked.filter(({ sql }) => sql.includes("kind = 'accounts'") && !sql.includes("INSERT INTO"))).toEqual([]);
		expect((await client.listEgress()).items).toHaveLength(7);
	});

	it("asks once who is still in the account, however many private sandboxes are whose", async () => {
		const { store, asked } = await sqlStore(kind);
		const api = createComputeApi({
			store,
			backend: createStubBackend(),
			authenticatePerson: async (request) => PEOPLE[request.headers.get("authorization")?.slice(7) ?? ""],
			fetch: async () => new Response(null, { status: 204 }),
		});
		closers.push(() => api.close());
		const [tom, ann, bob] = ["tom-token", "ann-token", "bob-token"].map((token) =>
			createKantelClient({
				baseUrl: "http://compute.test/v1",
				token,
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
			}),
		) as [KantelClient, KantelClient, KantelClient];
		const { id: account } = await tom.createOrganisation({ name: "Acme" });
		for (const who of [ann, bob])
			await who.joinOrganisation({ code: (await tom.createInvite(account, { role: "member" })).code ?? "" });
		const made: { readonly id: string; readonly name: string }[] = [];
		for (const [who, name] of [
			[ann, "ann-1"],
			[bob, "bob-1"],
			[bob, "bob-2"],
			[bob, "bob-3"],
		] as const)
			made.push(await who.createSandbox({ account, name, visibility: "private", wait: true }));
		await api.service.recordEgress(
			STUB_HOST_ID,
			made.map(({ id }, n) => reported(id, 1000 + n)),
		);
		await api.service.idle();
		/** What the owner reads of the log, page and follow, and what it asks about others' memberships. */
		const read = async () => {
			asked.length = 0;
			const names = [
				await tom.listEgress({ account }),
				await tom.listEgress({ account, follow: encodeArrivals("") }),
			].map(({ items }) => items.map(({ sandboxName }) => sandboxName));
			const others = asked.filter(({ params }) =>
				params.some((param) => param === `${account}:usr_ann` || param === `${account}:usr_bob`),
			);
			return { names, asked: others.length };
		};
		expect(await read()).toEqual({ names: [[], []], asked: 2 });
		await store.members.delete(`${account}:usr_bob`);
		const bobs = ["bob-3", "bob-2", "bob-1"];
		expect(await read()).toEqual({ names: [bobs, bobs], asked: 2 });
	});

	it("writes entries while an index is being built, on Postgres", async () => {
		const { store, driver } = await sqlStore(kind);
		if (driver.dialect !== "postgres" || kind.testTimeoutMs !== undefined) return;
		await openAccounts(store, "acc_a");
		// As one gateway holds it for as long as a build takes (`migratePostgresIndexes`).
		let built = false;
		const building = driver
			.batch([{ sql: "SELECT pg_advisory_xact_lock(7316102027)" }, { sql: "SELECT pg_sleep(2)" }])
			.then(() => {
				built = true;
			});
		await new Promise((resolve) => setTimeout(resolve, 200));
		await store.egressWrites.append([entry("sbx_1", 1, 1)]);
		expect(built).toBe(false);
		await building;
	});

	it("keeps an account's entries in order while a write waits, and another's not waiting, on Postgres", async () => {
		const { store, driver } = await sqlStore(kind);
		if (driver.dialect !== "postgres" || kind.testTimeoutMs !== undefined) return;
		await openAccounts(store, "acc_a", "acc_b");
		const { egressReads, egressWrites } = store;
		const pause = () => new Promise((resolve) => setTimeout(resolve, 200));
		await egressWrites.append([entry("sbx_1", "old", 1)]);
		const start = await egressReads.arrivals({ accountId: "acc_a" });
		const held = driver.batch([
			{
				sql: "UPDATE compute_api_records SET version = version WHERE kind = 'egress' AND id = ?",
				params: ["egr_sbx_1_old"],
			},
			{ sql: "SELECT pg_sleep(2)" },
		]);
		await pause();
		// Its first entry has its place, and the second, reported again, waits for the row.
		let written = false;
		const first = egressWrites.append([entry("sbx_1", "first", 2), entry("sbx_1", "old", 1)]).then(() => {
			written = true;
		});
		await pause();
		let secondWritten = false;
		const second = egressWrites.append([entry("sbx_2", "second", 3)]).then(() => {
			secondWritten = true;
		});
		await egressWrites.append([entry("sbx_3", "other", 4, { accountId: "acc_b" })]);
		await pause();
		const during = await egressReads.arrived({ accountId: "acc_a" }, start, 100);
		expect(written).toBe(false);
		expect(secondWritten).toBe(false);
		await Promise.all([held, first, second]);
		const after = await egressReads.arrived({ accountId: "acc_a" }, during?.last ?? "", 100);
		expect([...(during?.entries ?? []), ...(after?.entries ?? [])].map(({ id }) => id)).toEqual([
			"egr_sbx_1_first",
			"egr_sbx_2_second",
		]);
		// Second writer must draw its `seq` strictly after the first writer's, proving `nextval` waited for the CTE lock.
		const firstSeq = await store.seqOf("egress", "egr_sbx_1_first", { accountId: "acc_a" });
		const secondSeq = await store.seqOf("egress", "egr_sbx_2_second", { accountId: "acc_a" });
		expect(firstSeq).toBeDefined();
		expect(secondSeq).toBeDefined();
		expect(secondSeq!).toBeGreaterThan(firstSeq!);
	});

	it("appends in one query statement without batchQuery, and seeks compute_api_records_order for SQLite seq", async () => {
		const { driver, close } = await kind.open();
		closers.push(close);
		await migrateComputeStore(driver);
		let queries = 0;
		let batchQueries = 0;
		let lastSql = "";
		let lastParams: readonly SqlValue[] = [];
		const traced: SqlDriver = {
			...driver,
			query: (sql, params = []) => {
				queries += 1;
				lastSql = sql;
				lastParams = params;
				return driver.query(sql, params);
			},
			...(driver.batchQuery === undefined
				? {}
				: {
						batchQuery: (statements) => {
							batchQueries += 1;
							return driver.batchQuery!(statements);
						},
					}),
		};
		const store = createSqlComputeStore(traced);
		await openAccounts(store, "acc_a");
		queries = 0;
		batchQueries = 0;
		expect(await store.egressWrites.append([entry("sbx_1", 1, 100), entry("sbx_1", 2, 200)])).toBe(true);
		expect(queries).toBe(1);
		expect(batchQueries).toBe(0);
		if (driver.dialect === "sqlite") {
			const planRows = await driver.query(`EXPLAIN QUERY PLAN ${lastSql}`, lastParams);
			const plan = planRows.map((row) => String(row.detail)).join("\n");
			expect(plan).toContain("compute_api_records_order");
			expect(plan).not.toContain("compute_api_records_egress_by_account");
		}
	});

	it("shows what arrives in the places of entries that are gone, or says to start over", async () => {
		const { store } = await sqlStore(kind);
		await openAccounts(store, "acc_a", "acc_b");
		const reads = store.egressReads;
		await store.egressWrites.append([entry("sbx_1", 1, 1)]);
		const append = (sandboxId: string, id: number, accountId = "acc_a") =>
			store.egressWrites.append([entry(sandboxId, id, id, { accountId })]);
		// The newest there is then goes, another account's or its own; what comes next is as far along as it was, or further.
		for (const [gone, more] of [
			["acc_b", 1],
			["acc_b", 2],
			["acc_a", 3],
			["acc_a", 4],
		] as const) {
			await append("sbx_gone", more, gone);
			const start = await reads.arrivals({ accountId: "acc_a" });
			await store.egressWrites.deleteForSandbox("sbx_gone");
			for (let n = 0; n < more; n++) await append("sbx_1", 10 * more + n);
			const read = await reads.arrived({ accountId: "acc_a" }, start, 100);
			if (gone === "acc_b") expect(read?.entries).toHaveLength(more);
			else expect(read).toBeUndefined();
			// Started over, it goes on from there.
			const again = await reads.arrivals({ accountId: "acc_a" });
			await append("sbx_1", 100 * more);
			expect((await reads.arrived({ accountId: "acc_a" }, again, 100))?.entries).toHaveLength(1);
		}
	});
});

describe.each([nodeSqliteDatabase, pgliteDatabase])("what a page of the log reads on $name", sqlTimeout, (kind) => {
	const SANDBOXES = 60;

	/** Many logs of `length` entries, at times that overlap, and the reads counted: places asked of the index, entries read. */
	async function filled(length: number) {
		const { store, driver, asked } = await sqlStore(kind);
		const ids = Array.from({ length: SANDBOXES }, (_, n) => `sbx_${n}`);
		const rows = ids.flatMap((id, s) => Array.from({ length }, (_, n) => entry(id, n, 1_000_000 - n * 1000 - s)));
		// Written as rows, as a host's batches would take too long here.
		for (let from = 0; from < rows.length; from += 2000) {
			const part = JSON.stringify(
				rows.slice(from, from + 2000).map((row, n) => [row.id, from + n + 1, JSON.stringify(row)]),
			);
			await driver.query(
				driver.dialect === "postgres"
					? "INSERT INTO compute_api_records (kind, id, seq, version, data) SELECT 'egress', r ->> 0, (r ->> 1)::bigint, 1, r ->> 2 FROM jsonb_array_elements(CAST(? AS jsonb)) AS r"
					: "INSERT INTO compute_api_records (kind, id, seq, version, data) SELECT 'egress', json_extract(value, '$[0]'), json_extract(value, '$[1]'), 1, json_extract(value, '$[2]') FROM json_each(?)",
				[part],
			);
		}
		if (driver.dialect === "postgres") await driver.query("ANALYZE compute_api_records");
		const counted = { places: 0, entries: 0, reads: 0, probes: 0 };
		const reads: ComputeStore["egressReads"] = {
			...store.egressReads,
			places: async (logs, take) => {
				const found = await store.egressReads.places(logs, take);
				counted.reads += 1;
				counted.probes += logs.length;
				counted.places += found.reduce((sum, each) => sum + each.length, 0);
				return found;
			},
			at: async (seqs, filter) => {
				const found = await store.egressReads.at(seqs, filter);
				counted.entries += found.size;
				return found;
			},
		};
		return { ids, reads, counted, driver, asked, store };
	}

	it("doesn't grow with the logs, nor when a filter matches nothing", async () => {
		for (const length of [25, 100]) {
			const { ids, reads, counted } = await filled(length);
			const page = await egressPage(reads, ids, { size: 100 });
			expect(page.items).toHaveLength(100);
			const plain = { ...counted };
			Object.assign(counted, { places: 0, entries: 0, reads: 0, probes: 0 });
			const none = await egressPage(reads, ids, { size: 100, wanted: () => false });
			expect(none.items).toEqual([]);
			expect(none.next).toBeDefined();
			expect(plain.entries).toBe(101);
			expect(plain.places).toBeLessThanOrEqual(SANDBOXES + 101 * 5);
			expect(counted.entries).toBe(EGRESS_LOOKED_THROUGH);
			expect(counted.places).toBeLessThanOrEqual(SANDBOXES + EGRESS_LOOKED_THROUGH * 2);
			expect(counted.reads).toBeLessThanOrEqual(6);
		}
	});

	it("skips exhausted sandboxes across escalations and narrows decision/swapped in SQL", async () => {
		const { ids, reads, counted, asked, driver, store } = await filled(100);
		// Keep only the first 10 sandboxes populated; the other 50 have no entries at all.
		const sparseIds = [...ids.slice(0, 10), ...Array.from({ length: 50 }, (_, n) => `sbx_empty_${n}`)];
		const { egressWanted } = await import("../src/egress/egress-log.ts");
		// Place one denied, swapped match past the first 1,000 entries so page 2 finds it via the SQL-kept cursor.
		const deep = entry("sbx_0", "deep", 1, { decision: "denied", swapped: ["GH_TOKEN"] });
		await driver.query("INSERT INTO compute_api_records (kind, id, seq, version, data) VALUES ('egress', ?, ?, 1, ?)", [
			deep.id,
			SANDBOXES * 100 + 1,
			JSON.stringify(deep),
		]);
		asked.length = 0;
		const filter = { decision: "denied" as const, swapped: true };
		const first = await egressPage(reads, sparseIds, { size: 100, wanted: egressWanted(filter), filter });
		expect(first.items).toEqual([]);
		expect(first.next).toBeDefined();
		// Each empty sandbox is probed once, never again in later escalations.
		expect(counted.probes).toBeLessThanOrEqual(sparseIds.length + 50);
		// Only the one cursor row per escalation comes back from SQL (3 escalations: 101, 404, 495), not 1,000 full rows.
		expect(counted.entries).toBe(3);
		// The filtered `at` query still seeks by `compute_api_records_order`, with no table scan or sort.
		const atStatements = asked.filter(({ sql }) => sql.includes("decision"));
		expect(atStatements.length).toBeGreaterThan(0);
		for (const { sql, params } of atStatements) {
			const rows = await driver.query(
				driver.dialect === "postgres" ? `EXPLAIN (ANALYZE, FORMAT TEXT) ${sql}` : `EXPLAIN QUERY PLAN ${sql}`,
				params,
			);
			const plan = rows.map((row) => String(row.detail ?? row["QUERY PLAN"])).join("\n");
			expect(plan).toContain("compute_api_records_order");
			expect(plan).not.toContain("Seq Scan on compute_api_records");
			expect(plan).not.toContain("SCAN compute_api_records\n");
			expect(plan).not.toContain("TEMP B-TREE");
		}
		// Continuing from page 1's cursor finds the deep match on page 2.
		const after = await placeOf(store, first.next);
		const second = await egressPage(reads, sparseIds, { size: 100, after, wanted: egressWanted(filter), filter });
		expect(second.items.map(({ id }) => id)).toEqual([deep.id]);
		expect(second.next).toBeUndefined();
	});

	it("goes by the indexes there are: each log's places, the entries at them, and what arrived", async () => {
		const { ids, reads, asked, driver, store } = await filled(100);
		// The log of an account among others'.
		await store.sandboxes.put({ id: "sbx_0", accountId: "acc_a", name: "a", state: "running" } as never);
		asked.length = 0;
		const page = await egressPage(reads, ids, { size: 50 });
		const after = await placeOf(store, page.next);
		asked.pop();
		await egressPage(reads, ids, { size: 50, after });
		// The first of these is the last but 50 to be stored.
		await reads.arrived({ accountId: "acc_a" }, "egr_sbx_59_50", 100);
		await reads.arrivals({ accountId: "acc_a" });
		// One sandbox's, from the account's first entry but 50, with 5,900 of the others' since.
		const own = await reads.arrived({ accountId: "acc_a", sandboxId: "sbx_7" }, "egr_sbx_0_50", 1000);
		expect(own?.entries.map(({ id }) => id)).toEqual(Array.from({ length: 100 }, (_, n) => `egr_sbx_7_${n}`));
		expect(await reads.arrivals({ accountId: "acc_a", sandboxId: "sbx_7" })).toBe("egr_sbx_7_99");
		const plans = await Promise.all(
			[...new Map(asked.map((each) => [each.sql, each])).values()].map(async ({ sql, params }) => {
				const rows = await driver.query(
					driver.dialect === "postgres" ? `EXPLAIN (ANALYZE, FORMAT TEXT) ${sql}` : `EXPLAIN QUERY PLAN ${sql}`,
					params,
				);
				return rows.map((row) => String(row.detail ?? row["QUERY PLAN"])).join("\n");
			}),
		);
		const using = (index: string) => plans.filter((plan) => plan.includes(index));
		// Each log's places, and the two of one sandbox's, of which the last then finds that entry's ID.
		expect(using("compute_api_records_egress_by_sandbox_at")).toHaveLength(3);
		expect(using("compute_api_records_egress_by_account")).toHaveLength(2);
		expect(using("compute_api_records_order")).toHaveLength(plans.length - 4);
		for (const plan of plans) {
			expect(plan).not.toContain("Seq Scan on compute_api_records");
			expect(plan).not.toContain("SCAN compute_api_records\n");
			expect(plan).not.toContain("TEMP B-TREE");
			// Postgres's own count: no row read only to be thrown away, but the first of each log at the page's edge.
			for (const [, removed] of plan.matchAll(/Rows Removed by Filter: (\d+)/g))
				expect(Number(removed)).toBeLessThan(5);
		}
		if (driver.dialect === "sqlite")
			expect(using("compute_api_records_egress_by_sandbox_at")[0]).toContain("USING COVERING INDEX");

		// Account-wide newest-first pages (first page, cursor page, and SQL-filtered page) seek by `egress_by_account_at`.
		asked.length = 0;
		const firstAccount = await reads.accountEntries("acc_a", { limit: 50 });
		expect(firstAccount).toHaveLength(50);
		const lastAccount = firstAccount.at(-1)!;
		await reads.accountEntries("acc_a", { after: { at: lastAccount.at, seq: lastAccount.seq }, limit: 50 });
		await reads.accountEntries("acc_a", {
			after: { at: lastAccount.at, seq: lastAccount.seq },
			limit: 50,
			filter: { decision: "denied", swapped: true },
		});
		const accountPlans = await Promise.all(
			[...new Map(asked.map((each) => [each.sql, each])).values()].map(async ({ sql, params }) => {
				const rows = await driver.query(
					driver.dialect === "postgres" ? `EXPLAIN (ANALYZE, FORMAT TEXT) ${sql}` : `EXPLAIN QUERY PLAN ${sql}`,
					params,
				);
				return rows.map((row) => String(row.detail ?? row["QUERY PLAN"])).join("\n");
			}),
		);
		expect(accountPlans).toHaveLength(3);
		for (const plan of accountPlans) {
			expect(plan).toContain("compute_api_records_egress_by_account_at");
			expect(plan).not.toContain("Seq Scan on compute_api_records");
			expect(plan).not.toContain("SCAN compute_api_records\n");
			expect(plan).not.toContain("TEMP B-TREE");
			expect(plan).not.toContain("Sort  ");
		}
	});
});

it("takes a prune of deleted sandboxes' egress that closing kept from beginning for none", async () => {
	const base = createMemoryStore();
	let asked: () => void = () => undefined;
	const reading = new Promise<void>((resolve) => {
		asked = resolve;
	});
	let answer: () => void = () => undefined;
	const held = new Promise<void>((resolve) => {
		answer = resolve;
	});
	const store: ComputeStore = {
		...base,
		settings: {
			...base.settings,
			async get(id) {
				if (id === "egressPrune") {
					asked();
					await held;
				}
				return base.settings.get(id);
			},
		},
	};
	const api = createComputeApi({
		backend: createStubBackend(),
		store,
		authenticatePerson: async () => undefined,
	});
	await api.service.sweep();
	await reading;
	const closed = api.close();
	answer();
	await closed;
	expect(await base.settings.get("egressPrune")).toBeUndefined();
	const next = createComputeApi({
		backend: createStubBackend(),
		store: base,
		authenticatePerson: async () => undefined,
	});
	await next.service.sweep();
	await next.service.idle();
	expect(await base.settings.get("egressPrune")).toMatchObject({ value: "0" });
	await next.close();
});

it("trims the logs of a write that failed too, as it may have landed with its answer lost", async () => {
	const base = createMemoryStore();
	const trimmed: string[] = [];
	let failAccount: string | undefined;
	const store: ComputeStore = {
		...base,
		egressWrites: {
			...base.egressWrites,
			async append(entries) {
				const landed = await base.egressWrites.append(entries);
				if (entries[0]?.accountId === failAccount) throw new Error("write failed");
				return landed;
			},
			async trim(sandboxId, maxEntries) {
				trimmed.push(sandboxId);
				return base.egressWrites.trim(sandboxId, maxEntries);
			},
		},
	};
	const api = createComputeApi({
		store,
		backend: createStubBackend(),
		authenticatePerson: async (request) => PEOPLE[request.headers.get("authorization")?.slice(7) ?? ""],
	});
	const client = (token: string) =>
		createKantelClient({
			baseUrl: "http://compute.test/v1",
			token,
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
	const sbxAnn = await client("ann-token").createSandbox({ name: "ann", wait: true });
	const sbxBob = await client("bob-token").createSandbox({ name: "bob", wait: true });
	failAccount = (await client("bob-token").getCaller()).accountId;
	await expect(
		api.service.recordEgress(STUB_HOST_ID, [reported(sbxAnn.id, 1), reported(sbxBob.id, 2)]),
	).rejects.toThrow("write failed");
	await api.close();
	expect(trimmed).toEqual([sbxAnn.id, sbxBob.id]);
});

it("captures arrivals before reading the account page, skips sandboxesSeen when entries are readable, and checks caller standing once", async () => {
	const { store, asked } = await sqlStore(nodeSqliteDatabase);
	const order: string[] = [];
	let sandboxesSeenCalls = 0;
	const wrapped: ComputeStore = {
		...store,
		egressReads: {
			...store.egressReads,
			async arrivals(log) {
				order.push("arrivals:start");
				const result = await store.egressReads.arrivals(log);
				order.push("arrivals:end");
				return result;
			},
			async accountEntries(accountId, options) {
				order.push("accountEntries");
				return store.egressReads.accountEntries(accountId, options);
			},
		},
		async sandboxesSeen(accountId) {
			sandboxesSeenCalls += 1;
			return store.sandboxesSeen(accountId);
		},
	};
	const api = createComputeApi({
		store: wrapped,
		backend: createStubBackend(),
		authenticatePerson: async () => PEOPLE["tom-token"],
		fetch: async () => new Response(null, { status: 204 }),
	});
	closers.push(() => api.close());
	const tom = createKantelClient({
		baseUrl: "http://compute.test/v1",
		token: "tom-token",
		fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
	});
	const org = await tom.createOrganisation({ name: "ParallelOrg" });
	const box = await tom.createSandbox({ account: org.id, name: "one", wait: true });
	await api.service.recordEgress(STUB_HOST_ID, [reported(box.id, 100), reported(box.id, 200)]);
	await api.service.idle();
	asked.length = 0;
	order.length = 0;
	const first = await tom.listEgress({ account: org.id, limit: 1 });
	// Follow boundary is captured before the account page is read, without discovering all account sandboxes.
	expect(order).toEqual(["arrivals:start", "arrivals:end", "accountEntries"]);
	expect(sandboxesSeenCalls).toBe(0);
	// Caller's own standing is checked once by `actingAccount`, not repeated inside `readableOf`.
	const memberReads = asked.filter(({ params }) => params.includes(`${org.id}:usr_tom`));
	expect(memberReads).toHaveLength(1);
	// Cursor-based pages also avoid `sandboxesSeen`.
	expect(first.nextCursor).toBeDefined();
	const second = await tom.listEgress({ account: org.id, limit: 1, cursor: first.nextCursor });
	expect(second.items).toHaveLength(1);
	expect(sandboxesSeenCalls).toBe(0);
});

it("falls back when a member sees few entries, without leaking other members' entries in cursors", async () => {
	const { store } = await sqlStore(nodeSqliteDatabase);
	let sandboxesSeenCalls = 0;
	const readBatches: number[] = [];
	const wrapped: ComputeStore = {
		...store,
		async sandboxesSeen(accountId) {
			sandboxesSeenCalls += 1;
			return store.sandboxesSeen(accountId);
		},
		async sandboxesRead(ids) {
			readBatches.push(ids.length);
			return store.sandboxesRead(ids);
		},
	};
	const api = createComputeApi({
		store: wrapped,
		backend: createStubBackend(),
		authenticatePerson: async (request) => PEOPLE[request.headers.get("authorization")?.slice(7) ?? ""],
		fetch: async () => new Response(null, { status: 204 }),
	});
	closers.push(() => api.close());
	const client = (token: string) =>
		createKantelClient({
			baseUrl: "http://compute.test/v1",
			token,
			fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
		});
	const tom = client("tom-token");
	const bob = client("bob-token");
	const org = await tom.createOrganisation({ name: "SparseOrg" });
	await bob.joinOrganisation({ code: (await tom.createInvite(org.id, { role: "member" })).code ?? "" });

	const tomsPrivate = await tom.createSandbox({ account: org.id, name: "tom-priv", visibility: "private", wait: true });
	const bobsPrivate = await bob.createSandbox({ account: org.id, name: "bob-priv", visibility: "private", wait: true });
	// Idle org sandboxes that should never be loaded on a normal page.
	for (let i = 0; i < 15; i++) {
		await tom.createSandbox({ account: org.id, name: `idle-${i}`, visibility: "organisation", wait: true });
	}
	// Bob's entries are older than 150 of Tom's private entries.
	await api.service.recordEgress(
		STUB_HOST_ID,
		Array.from({ length: 12 }, (_, n) => reported(bobsPrivate.id, 100 + n)),
	);
	await api.service.recordEgress(
		STUB_HOST_ID,
		Array.from({ length: 150 }, (_, n) => reported(tomsPrivate.id, 10_000 + n)),
	);
	await api.service.idle();

	// Tom sees all 150 recent entries -> no `sandboxesSeen`, `sandboxesRead` receives only the 1 sandbox on the page.
	sandboxesSeenCalls = 0;
	readBatches.length = 0;
	const tomPage = await tom.listEgress({ account: org.id, limit: 20 });
	expect(tomPage.items).toHaveLength(20);
	expect(sandboxesSeenCalls).toBe(0);
	expect(readBatches).toEqual([1]);

	// Bob sees none of the 150 newest entries -> falls back cleanly, returns Bob's own entries and cursor.
	sandboxesSeenCalls = 0;
	const bobFirst = await bob.listEgress({ account: org.id, limit: 5 });
	expect(sandboxesSeenCalls).toBe(1);
	expect(bobFirst.items).toHaveLength(5);
	expect(bobFirst.items.every((item) => item.sandboxId === bobsPrivate.id)).toBe(true);
	expect(bobFirst.nextCursor).toBeDefined();
	expect(atob(bobFirst.nextCursor!)).toContain(bobFirst.items.at(-1)!.id);
	const bobAll = await wholeLog(bob, { account: org.id, limit: 5 });
	expect(bobAll).toHaveLength(12);
	expect(bobAll.every((item) => item.sandboxId === bobsPrivate.id)).toBe(true);
});

describe.each([nodeSqliteDatabase, pgliteDatabase])(
	"account egress paging stays correct with either or neither index on $name",
	sqlTimeout,
	(kind) => {
		it("returns the same pages with both, either, or neither egress-at index present", async () => {
			const { store, driver } = await sqlStore(kind);
			const api = createComputeApi({
				store,
				backend: createStubBackend(),
				authenticatePerson: async (request) => PEOPLE[request.headers.get("authorization")?.slice(7) ?? ""],
				fetch: async () => new Response(null, { status: 204 }),
			});
			closers.push(() => api.close());
			const client = (token: string) =>
				createKantelClient({
					baseUrl: "http://compute.test/v1",
					token,
					fetch: async (input, init) =>
						(await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
				});
			const tom = client("tom-token");
			const bob = client("bob-token");
			const org = await tom.createOrganisation({ name: "IndexStates" });
			await bob.joinOrganisation({ code: (await tom.createInvite(org.id, { role: "member" })).code ?? "" });
			const shared = await tom.createSandbox({
				account: org.id,
				name: "shared",
				visibility: "organisation",
				wait: true,
			});
			const toms = await tom.createSandbox({ account: org.id, name: "toms", visibility: "private", wait: true });
			const bobs = await bob.createSandbox({ account: org.id, name: "bobs", visibility: "private", wait: true });

			await api.service.recordEgress(STUB_HOST_ID, [
				...Array.from({ length: 10 }, (_, n) => reported(bobs.id, 100 + n, { allowed: n % 2 === 0 })),
				...Array.from({ length: 20 }, (_, n) => reported(toms.id, 500 + n, { allowed: n % 3 !== 0 })),
				...Array.from({ length: 15 }, (_, n) =>
					reported(shared.id, 505 + n * 2, { swapped: n % 4 === 0 ? ["K"] : [] }),
				),
			]);
			await api.service.idle();

			const snapshot = async () => ({
				tomAll: (await wholeLog(tom, { account: org.id, limit: 7 })).map(({ id }) => id),
				tomDenied: (await wholeLog(tom, { account: org.id, limit: 4, decision: "denied" })).map(({ id }) => id),
				tomSwapped: (await wholeLog(tom, { account: org.id, limit: 4, swapped: true })).map(({ id }) => id),
				bobAll: (await wholeLog(bob, { account: org.id, limit: 6 })).map(({ id }) => id),
			});

			const both = await snapshot();
			expect(both.tomAll).toHaveLength(35);
			expect(both.bobAll).toHaveLength(25);
			expect(both.tomDenied.length).toBeGreaterThan(0);
			expect(both.tomSwapped.length).toBeGreaterThan(0);

			// Only `egress_by_sandbox_at` present
			await driver.query("DROP INDEX compute_api_records_egress_by_account_at");
			expect(await snapshot()).toEqual(both);

			// Neither index present
			await driver.query("DROP INDEX compute_api_records_egress_by_sandbox_at");
			expect(await snapshot()).toEqual(both);

			// Only `egress_by_account_at` present
			const accountIdx =
				driver.dialect === "postgres"
					? "CREATE INDEX compute_api_records_egress_by_account_at ON compute_api_records ((compute_api_jsonb(data) ->> 'accountId'), ((compute_api_jsonb(data) ->> 'at')::double precision) DESC, seq DESC) WHERE kind = 'egress'"
					: "CREATE INDEX compute_api_records_egress_by_account_at ON compute_api_records (kind, json_extract(data, '$.accountId'), json_extract(data, '$.at') DESC, seq DESC) WHERE kind = 'egress'";
			await driver.query(accountIdx);
			expect(await snapshot()).toEqual(both);
		});
	},
);
