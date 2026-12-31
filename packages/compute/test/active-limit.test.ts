// The account's limit on sandboxes running at once, held by every change that takes one of its places: two gateways over
// one store, each taking the last place at the same moment, in every way there is to. Postgres is where two such writes
// can truly run at once: with KANTEL_TEST_POSTGRES_URL set, these run on it too, over a connection each.
import { createKantelClient, KantelApiError, type KantelClient } from "@kantel/api/sdk";
import { testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

const STORES: readonly {
	readonly name: string;
	readonly timeout?: number;
	readonly open: () => Promise<readonly [ComputeStore, ComputeStore]>;
}[] = [
	{
		name: "in memory",
		open: async () => {
			const store = createMemoryStore();
			return [store, store];
		},
	},
	...testDatabaseKinds().map((kind) => ({
		name: `on ${kind.name}`,
		...(kind.testTimeoutMs === undefined ? {} : { timeout: kind.testTimeoutMs }),
		open: async () => {
			const database = await kind.open();
			closers.push(() => database.close());
			await migrateComputeStore(database.driver);
			return [createSqlComputeStore(database.driver), createSqlComputeStore(database.driver)] as const;
		},
	})),
];

describe.each(STORES)("an account's active limit, $name", ({ open, timeout }) => {
	const timed = timeout === undefined ? {} : { timeout };

	/** Two gateways with room for `limit` sandboxes an account, and a client of each. */
	async function gateways(limit: number) {
		const stores = await open();
		const backend = createStubBackend();
		const clients = stores.map((store): KantelClient => {
			const api: ComputeApi = createComputeApi({
				store,
				backend,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.com" }),
				fetch: async () => new Response(null, { status: 204 }),
				publicUrl: "http://compute.test",
				limits: { concurrentSandboxes: limit },
			});
			closers.push(async () => {
				await api.service.idle();
				await api.close();
			});
			return createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tom",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
			});
		});
		const [a, b] = clients;
		if (a === undefined || b === undefined) throw new Error("no gateways");
		return { a, b, store: stores[0] };
	}

	const refusals = (outcomes: readonly PromiseSettledResult<unknown>[]) =>
		outcomes.flatMap((outcome) => {
			if (outcome.status === "fulfilled") return [];
			if (!(outcome.reason instanceof KantelApiError)) throw outcome.reason;
			return [`${outcome.reason.code} ${outcome.reason.reason}`];
		});

	it("lets one of several starts and a create at once take the last place", timed, async () => {
		const { a, b, store } = await gateways(2);
		const ids: string[] = [];
		for (let index = 0; index < 4; index += 1) {
			const made = await a.createSandbox({ type: "microvm", wait: true });
			await a.stopSandbox(made.id, { wait: true });
			ids.push(made.id);
		}
		await a.createSandbox({ type: "microvm", wait: true });
		const accountId = (await a.getCaller()).accountId;
		expect(await store.countActiveSandboxes(accountId)).toBe(1);
		const outcomes = await Promise.allSettled([
			...ids.map((id, index) => (index % 2 === 0 ? a : b).startSandbox(id, { wait: true })),
			b.createSandbox({ type: "microvm", wait: true }),
		]);
		expect(refusals(outcomes)).toEqual(Array(4).fill("exhausted account_limit"));
		expect(await store.countActiveSandboxes(accountId)).toBe(2);
		// Those refused are as they were: started once there is room.
		const states = (await a.listSandboxes({ all: true })).items.map((item) => item.state);
		expect(states.filter((state) => state === "running")).toHaveLength(2);
		expect(states.filter((state) => state !== "running" && state !== "stopped")).toEqual([]);
	});

	it("makes all of a call's forks or none, counted as they are stored", timed, async () => {
		const { a, b, store } = await gateways(4);
		const { id } = await a.createSandbox({ type: "microvm", wait: true });
		const refused = await Promise.allSettled([a.forkSandbox(id, { count: 4, wait: true })]);
		expect(refusals(refused)).toEqual(["exhausted account_limit"]);
		expect(await store.sandboxes.list()).toHaveLength(1);
		const outcomes = await Promise.allSettled([a, b].map((each) => each.forkSandbox(id, { count: 2, wait: true })));
		expect(refusals(outcomes)).toEqual(["exhausted account_limit"]);
		expect(await store.sandboxes.list()).toHaveLength(3);
	});

	it("counts a recovery and a resume as it does a start, and never refuses a stop", timed, async () => {
		const { a, b, store } = await gateways(1);
		const make = async () => (await a.createSandbox({ type: "microvm", wait: true })).id;
		const paused = await make();
		await a.stopSandbox(paused, { keepMemory: true, wait: true });
		const failed = await make();
		await store.sandboxes.update(failed, (current) => ({ ...current, state: "error" }));
		await make();
		const refused = await Promise.allSettled([b.resumeSandbox(paused), b.recoverSandbox(failed)]);
		expect(refusals(refused)).toEqual(Array(2).fill("exhausted account_limit"));
		expect((await store.sandboxes.get(failed))?.state).toBe("error");
		// The account is at its limit: a paused one is still stopped, which lets its memory go.
		await b.stopSandbox(paused, { wait: true });
		expect((await store.sandboxes.get(paused))?.state).toBe("stopped");
	});

	it("starts one sandbox once, however many gateways are asked to at once", timed, async () => {
		const { a, b, store } = await gateways(5);
		const made = await a.createSandbox({ type: "microvm", wait: true });
		await a.stopSandbox(made.id, { wait: true });
		const outcomes = await Promise.allSettled([a, b, a, b].map((each) => each.startSandbox(made.id, { wait: true })));
		// One that finds it starting already says so.
		expect(outcomes[0]?.status === "fulfilled" || outcomes[1]?.status === "fulfilled").toBe(true);
		for (const refusal of refusals(outcomes)) expect(refusal).toMatch(/^conflict/);
		const stored = await store.sandboxes.get(made.id);
		expect(stored?.state).toBe("running");
		// Its create's run and this one: a second start would have begun another.
		expect(stored?.runs).toHaveLength(2);
	});
});
