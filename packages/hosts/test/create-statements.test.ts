// What one `wait: true` create costs the shared database, as a gateway replica runs it: the compute API over the host
// backend, both stores on one SQL database. Every statement is a round trip to Postgres on a self-hosted gateway, so a
// change that adds one to the create path shows up here. A round is a statement that starts while none is in flight:
// statements run together (`Promise.all`) share one.
import { createKantelClient } from "@kantel/api/sdk";
import { createComputeApi, joinTokenSpender } from "@kantel/compute";
import { createSqlComputeStore, migrateComputeStore } from "@kantel/compute/sql";
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import { HOST_FEATURES } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService } from "../src/service.ts";
import { createSqlHostStore, migrateHosts } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { FakeHost } from "./fake-host.ts";

/** A driver that records each statement, and how many rounds they took. */
function counting(inner: SqlDriver) {
	const statements: string[] = [];
	let inFlight = 0;
	let rounds = 0;
	const begin = (sql: string) => {
		statements.push(sql.replace(/\s+/g, " ").trim());
		if (inFlight === 0) rounds++;
		inFlight++;
	};
	const end = () => {
		inFlight--;
	};
	const driver: SqlDriver = {
		dialect: inner.dialect,
		query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]) {
			begin(sql);
			return inner.query<Row>(sql, params).finally(end);
		},
		batch(batch) {
			begin(batch.map((statement) => statement.sql).join("; "));
			return inner.batch(batch).finally(end);
		},
		async batchQuery(batch) {
			begin(batch.map((statement) => statement.sql).join("; "));
			return (inner.batchQuery?.(batch) ?? Promise.reject(new Error("no batchQuery"))).finally(end);
		},
	};
	return {
		driver,
		reset() {
			statements.length = 0;
			rounds = 0;
		},
		get statements() {
			return [...statements];
		},
		get rounds() {
			return rounds;
		},
	};
}

const ROOT = { userId: "usr_root", name: "Root", superAdmin: true };
/** Someone kept off the shared hosts, with one of their own. */
const ANN = { userId: "usr_ann", name: "Ann" };
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** A gateway over one SQL database whose statements are counted, a host, and an API key's client. */
async function gateway() {
	const database = await nodeSqliteDatabase.open();
	closers.push(async () => {
		// The host's disconnect is recorded after the service closes: let it land first.
		await new Promise((resolve) => setTimeout(resolve, 10));
		await database.close();
	});
	await migrateComputeStore(database.driver);
	await migrateHosts(database.driver);
	const sql = counting(database.driver);
	const startedAt = Date.now();
	const service = createHostsService({ store: createSqlHostStore(sql.driver), publicUrl: "https://kantel.test" });
	const api = createComputeApi({
		store: createSqlComputeStore(sql.driver),
		backend: createHostBackend({
			hosts: service,
			publicUrl: "https://kantel.test",
			tickets: createTunnelTickets(createMemoryRelayStore()),
		}),
		authenticatePerson: async (request) =>
			({ "Bearer root": ROOT, "Bearer ann": ANN })[request.headers.get("authorization") ?? ""],
		sharedHosts: async (userId) => userId === ROOT.userId,
		accountHosts: true,
		limits: { concurrentSandboxes: 50 },
		fetch: async () => new Response(null, { status: 204 }),
		publicUrl: "https://kantel.test",
		// Stopped: a call a second or more after the last sweep sweeps first, and on a busy machine that was the call counted.
		now: () => startedAt,
	});
	service.useJoinTokens(joinTokenSpender(api.store));
	closers.push(
		() => service.close(),
		() => api.close(),
	);
	const client = (token: string) =>
		createKantelClient({
			baseUrl: "https://kantel.test/v1",
			token,
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
	const root = client("root");
	const token = await root.createHostJoinToken({ name: "box" });
	const { hostId } = await service.register({ token: token.token });
	new FakeHost(service, hostId, Object.values(HOST_FEATURES)).connect();
	// A key, as an agent calls with: its lookup is part of every call.
	const agent = client(
		(await root.createApiKey({ name: "agent", scopes: ["sandboxes:write", "snapshots:write", "exec"] })).secret,
	);
	const ann = client("ann");
	const own = await service.register({ token: (await ann.createAccountJoinToken({})).token });
	new FakeHost(service, own.hostId, Object.values(HOST_FEATURES)).connect();
	/** The statements and rounds of a call, all it left in the background too, and its trace for a broken budget. */
	const spent = async (call: () => Promise<unknown>) => {
		await api.service.idle();
		sql.reset();
		await call();
		await api.service.idle();
		const trace = sql.statements.map((statement, index) => `${index + 1}. ${statement.slice(0, 140)}`).join("\n");
		return { took: [sql.statements.length, sql.rounds], trace };
	};
	return { sql, root, agent, ann, service, hostId, spent };
}

describe("a create on a gateway with shared state", () => {
	// 28 statements, each its own round, before TASK-4754 cut them.
	// That nothing can refuse the sandbox any more is written with its `sandbox.created` event, and that it runs with
	// `sandbox.running`, each with its outbox record's insert (LLE-19603), conditional on a webhook that wants the event:
	// one request, a batch here (D1 sends one as one request) and one statement in Postgres (`webhooks.test.ts` counts
	// both). This account has no
	// webhook, so nothing clears a record afterwards. Two rounds are account deletion's fences (#757): the key's person,
	// account and membership, read with the key, and the account and whoever asked's membership of it, once the sandbox is
	// stored (`holdAccount`). Each event's account is checked behind its write (`fenceClosedAccounts`), counted here though
	// the create doesn't wait for it. One statement and one round are placement's read of every candidate host's
	// placements, for the vCPUs booked there: one read for all of them however many hosts, after the hosts' own read, which
	// names them.
	it("answers a wait: true create in 17 statements and 13 rounds", async () => {
		const { sql, agent } = await gateway();
		// The first call with the key, and the first create, write what later ones needn't (the key's first use, the
		// host's record in the compute API).
		await agent.createSandbox({ type: "microvm", wait: true });

		sql.reset();
		const sandbox = await agent.createSandbox({ type: "microvm", wait: true });
		expect(sandbox.state).toBe("running");
		const statements = sql.statements;
		const rounds = sql.rounds;
		// The trace, when the budget is broken.
		const trace = statements.map((statement, index) => `${index + 1}. ${statement.slice(0, 140)}`).join("\n");
		// The hosts' pools are read beside their records (`ensureHosts`), in the same round.
		expect(statements.length, trace).toBeLessThanOrEqual(17);
		expect(rounds, trace).toBeLessThanOrEqual(13);
		// That it stands and its event, then that it runs and that event: each pair in one write.
		const says = statements.filter((statement) => statement.includes("SELECT 'events'"));
		expect(says, trace).toHaveLength(2);
		for (const said of says) expect(said, trace).toContain("UPDATE compute_api_records");
		// Nothing written is read straight back.
		expect(
			statements.filter((statement) => statement.includes("FROM compute_placements WHERE sandbox_id")),
		).toHaveLength(1);
	});

	// Before, a create asked three times whether its snapshot holds memory and again for its caller's place in the account,
	// and a fork read its source, its account's sandboxes' count and its host twice: 25 in 19, 24 in 21 and 58 in 22, and
	// 26 in 23 and 60 in 24 by someone kept off the shared hosts, whose own host was read again with their sandbox. What a
	// fork still costs each is its own: its placement, that it was made and runs, and its read once the last has booted.
	it("reads what a create from a snapshot and a fork are made from once each, whoever asks", async () => {
		const { agent, ann, spent } = await gateway();
		// Whose the source's host is, asked for someone kept off the shared ones: one more, in a round of its own.
		for (const [caller, more] of [
			[agent, 0],
			[ann, 1],
		] as const) {
			const { id } = await caller.createSandbox({ type: "microvm", wait: true });
			const { id: from } = await caller.saveSnapshot({ sandboxId: id, name: "saved" });
			for (const [call, took] of [
				[() => caller.createSandbox({ from, resources: { diskGb: 40 }, wait: true }), [21, 16]],
				[() => caller.forkSandbox(id, { wait: true }), [21 + more, 17 + more]],
				[() => caller.forkSandbox(id, { count: 4, wait: true }), [55 + more, 18 + more]],
			] as const) {
				const counted = await spent(call);
				expect(counted.took, counted.trace).toEqual(took);
			}
		}
	});

	it("reads its host for a command without the other sandboxes on it", async () => {
		const { sql, agent, service, hostId } = await gateway();
		const { id } = await agent.createSandbox({ type: "microvm", wait: true });
		await agent.runCommand(id, { command: "true" });
		sql.reset();
		await agent.runCommand(id, { command: "true" });
		const { statements } = sql;
		expect(statements.filter((statement) => /FROM compute_placements .*host_id/.test(statement))).toEqual([]);
		// Which is read only for what is allocated on it.
		expect((await service.get(hostId)).allocated.sandboxes).toBe(1);
		expect((await service.get(hostId, { allocations: false })).allocated.sandboxes).toBe(0);
	});

	// Before, a cap cost a create two statements and a round more: its placement and its host, read back once written.
	it("places a create under its pool's vCPU cap in as much as one without", async () => {
		const { agent, service, spent } = await gateway();
		let capped = false;
		service.useCompute({
			secrets: async () => undefined,
			recordEgress: async () => undefined,
			poolPlacements: async (poolIds) => new Map(poolIds.map((id) => [id, capped ? { vcpusPerCpu: 2 } : {}])),
		});
		const create = () => agent.createSandbox({ type: "microvm", wait: true });
		await create();
		const plain = await spent(create);
		capped = true;
		const within = await spent(create);
		expect(within.trace).toContain("WITH booked AS");
		expect(within.took, within.trace).toEqual(plain.took);
	});

	// Before, each fork looked them up for itself: 73 statements for four forks of a sandbox with two environments.
	it("looks up its source's environments once for all of a call's forks", async () => {
		const { root, spent } = await gateway();
		const environments: string[] = [];
		for (const name of ["one", "two"]) environments.push((await root.createEnvironment({ name })).id);
		const { id } = await root.createSandbox({ type: "microvm", environments, wait: true });
		for (const [count, took] of [
			[1, 27],
			[4, 67],
		] as const) {
			const counted = await spent(() => root.forkSandbox(id, { count, wait: true }));
			expect(counted.took[0], counted.trace).toBe(took);
		}
	});
});
