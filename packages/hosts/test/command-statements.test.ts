// What one short `POST /sandboxes/{id}/commands` costs the shared database, as a gateway replica runs it: the compute
// API over the host backend, both stores on one SQL database. Mirrors `create-statements.test.ts`.
import { createKantelClient } from "@kantel/api/sdk";
import { createComputeApi, createRoutedBackend, createStubBackend, joinTokenSpender } from "@kantel/compute";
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
	let before: ((sql: string) => Promise<void>) | undefined;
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
			const held = before?.(sql) ?? Promise.resolve();
			return held.then(() => inner.query<Row>(sql, params)).finally(end);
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
		/** Awaited before each query: what another gateway does meanwhile. */
		hold(what: ((sql: string) => Promise<void>) | undefined) {
			before = what;
		},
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
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** `routed`: behind the router a deployment with a stand-in beside its accounts' own hosts has (`createRoutedBackend`). */
async function setup(routed = false) {
	const database = await nodeSqliteDatabase.open();
	closers.push(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
		await database.close();
	});
	await migrateComputeStore(database.driver);
	await migrateHosts(database.driver);
	const sql = counting(database.driver);
	const startedAt = Date.now();
	const service = createHostsService({ store: createSqlHostStore(sql.driver), publicUrl: "https://kantel.test" });
	const own = createHostBackend({
		hosts: service,
		publicUrl: "https://kantel.test",
		tickets: createTunnelTickets(createMemoryRelayStore()),
	});
	const backend = routed
		? createRoutedBackend({
				primary: own,
				fallback: createStubBackend(),
				hostOf: async (sandboxId) => (await service.sandboxes.placement(sandboxId))?.hostId,
				holdsSnapshot: () => true,
			})
		: own;
	const api = createComputeApi({
		store: createSqlComputeStore(sql.driver),
		backend,
		authenticatePerson: async (request) => (request.headers.get("authorization") === "Bearer root" ? ROOT : undefined),
		fetch: async () => new Response(null, { status: 204 }),
		publicUrl: "https://kantel.test",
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
	const join = async (name: string) => {
		const token = await root.createHostJoinToken({ name });
		const { hostId } = await service.register({ token: token.token });
		const host = new FakeHost(service, hostId, [HOST_FEATURES.execControl, HOST_FEATURES.execOutput]);
		host.connect();
		while ((await service.get(hostId)).state !== "online") await new Promise((resolve) => setTimeout(resolve, 5));
		return { host, hostId };
	};
	const { host } = await join("box");
	const agent = client((await root.createApiKey({ name: "agent", scopes: ["sandboxes:write", "exec"] })).secret);
	const sandbox = await agent.createSandbox({ type: "microvm", wait: true });
	await agent.runCommand(sandbox.id, { command: "echo warm" });
	return {
		sql,
		host,
		join,
		own,
		backend,
		api,
		root,
		agent,
		sandbox,
		elsewhere: createSqlComputeStore(database.driver),
	};
}

describe("a command on a gateway with shared state", () => {
	// 12 statements in 11 rounds before dropping the command's read before its end and the second placement lookup;
	// 10 statements in 9 rounds before atomic command admission checked the account and sandbox inside the insert.
	it("answers a short foreground command in 7 statements and 7 rounds", async () => {
		const { sql, agent, sandbox } = await setup();
		sql.reset();
		const result = await agent.runCommand(sandbox.id, { command: "echo hi" });
		expect(result.state).toBe("exited");
		const statements = sql.statements;
		const rounds = sql.rounds;
		const trace = statements.map((statement, index) => `${index + 1}. ${statement.slice(0, 140)}`).join("\n");
		expect(statements.length, trace).toBeLessThanOrEqual(7);
		expect(rounds, trace).toBeLessThanOrEqual(7);
		// Placement is looked up once (for `exec-control` + `sandbox.exec`), not twice.
		expect(
			statements.filter((statement) => statement.includes("FROM compute_placements WHERE sandbox_id")),
			trace,
		).toHaveLength(1);
		// No control-plane reads sit between the atomic admit INSERT and the host placement lookup.
		const insertAt = statements.findIndex((statement) => statement.startsWith("INSERT"));
		const placementAt = statements.findIndex((statement) =>
			statement.includes("FROM compute_placements WHERE sandbox_id"),
		);
		expect(insertAt, trace).toBeGreaterThan(-1);
		expect(placementAt, trace).toBe(insertAt + 1);
	});

	// 11 statements in 10 rounds before the router passed on the host it had read;
	// 10 statements in 9 rounds before atomic command admission.
	it("costs no more behind the router, which reads where the sandbox is once for both", async () => {
		const { sql, host, backend, agent, sandbox } = await setup(true);
		const placementReads = () =>
			sql.statements.filter((statement) => statement.includes("FROM compute_placements WHERE sandbox_id"));
		sql.reset();
		expect((await agent.runCommand(sandbox.id, { command: "echo hi" })).state).toBe("exited");
		const trace = sql.statements.map((statement, index) => `${index + 1}. ${statement.slice(0, 140)}`).join("\n");
		expect([sql.statements.length, sql.rounds], trace).toEqual([7, 7]);
		expect(placementReads(), trace).toHaveLength(1);

		host.keepsCommands = true;
		const started = await agent.runCommand(sandbox.id, { command: "sleep 10", detached: true, waitMs: 50 });
		sql.reset();
		await backend.commandResult?.(sandbox.id, started.id);
		expect(placementReads()).toHaveLength(1);
	});

	it("finds a command whose sandbox left the host the router had read", async () => {
		const { host, join, own, agent, sandbox } = await setup();
		host.keepsCommands = true;
		const started = await agent.runCommand(sandbox.id, { command: "sleep 10", detached: true, waitMs: 50 });
		const left = await join("left");
		left.host.keepsCommands = true;
		// Asked of the host it left, which doesn't know it: not taken as lost, but to be asked for again.
		await expect(own.commandResult?.(sandbox.id, started.id, { hostId: left.hostId })).rejects.toMatchObject({
			code: "unavailable",
		});
		expect(await own.commandResult?.(sandbox.id, started.id)).toMatchObject({ running: true });
	});

	// 15 statements in 12 rounds before seeding initial follow state and passing hostId through `callForCommand`;
	// 10 statements in 9 rounds before atomic command admission.
	it("starts and holds a detached command with waitMs without re-reading placement or initial follow state", async () => {
		const { sql, host, backend, agent, sandbox } = await setup();
		host.keepsCommands = true;
		sql.reset();
		const started = await agent.runCommand(sandbox.id, { command: "sleep 10", detached: true, waitMs: 50 });
		expect(started.state).toBe("running");
		const statements = sql.statements;
		const rounds = sql.rounds;
		const trace = statements.map((statement, index) => `${index + 1}. ${statement.slice(0, 140)}`).join("\n");
		expect(statements.length, trace).toBeLessThanOrEqual(7);
		expect(rounds, trace).toBeLessThanOrEqual(7);

		// `commandResult`, `commandOutput`, and `killCommand` each look up placement once (was 3 times).
		for (const call of [
			() => backend.commandResult?.(sandbox.id, started.id),
			() =>
				backend
					.commandOutput?.(sandbox.id, started.id, "stdout", { offset: 0, length: 64 })
					// FakeHost answers unsupported for exec.output, after `callForCommand` has dispatched to the host.
					.catch(() => undefined),
			() => backend.killCommand?.(sandbox.id, started.id),
		]) {
			sql.reset();
			await call();
			const placementReads = sql.statements.filter((statement) =>
				statement.includes("FROM compute_placements WHERE sandbox_id"),
			);
			expect(placementReads).toHaveLength(1);
		}
	});

	it("sends no command another gateway killed during the checks before it is sent", async () => {
		const { sql, host, api, agent, sandbox, elsewhere } = await setup();
		// Exercise the fallback admission path (where post-insert checks still run before sending).
		const realAdmit = api.store.commands.admit;
		api.store.commands.admit = async () => false;
		let recorded = false;
		let killed = 0;
		sql.hold(async (statement) => {
			if (statement.startsWith("INSERT")) recorded = true;
			// The first read once its record is stored: of those checks.
			else if (recorded && killed === 0) {
				killed++;
				for (const { id } of await elsewhere.commands.list({ sandboxId: sandbox.id, state: "running" }))
					await elsewhere.commands.update(id, (latest) => ({ ...latest, state: "killed", exitCode: 137 }));
			}
		});
		try {
			const result = await agent.runCommand(sandbox.id, { command: "echo never" });
			expect(killed).toBe(1);
			expect(result.state).toBe("killed");
			const sent = host.calls.filter((call) => (call.params as { command?: string }).command === "echo never");
			expect(sent).toEqual([]);
		} finally {
			sql.hold(undefined);
			api.store.commands.admit = realAdmit;
		}
	});

	it("preserves a kill that lands while a foreground command runs, without re-reading before endable", async () => {
		const { host, agent, sandbox } = await setup();
		host.keepsCommands = true;
		const running = agent.runCommand(sandbox.id, { command: "sleep 10" });
		// Wait until the foreground command reaches the host.
		let commandId: string | undefined;
		for (let i = 0; i < 50 && commandId === undefined; i++) {
			const call = host.calls.findLast((entry) => entry.method === "sandbox.exec");
			const params = call?.params as { readonly command?: string; readonly commandId?: string } | undefined;
			if (params?.command === "sleep 10") commandId = params.commandId;
			if (commandId === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(commandId).toBeDefined();
		const killed = await agent.killCommand(sandbox.id, commandId!);
		expect(killed.state).toBe("killed");
		// Host returns a late exit after the kill; the killed state must stand.
		FakeHost.endCommand(sandbox.id, commandId!, { exitCode: 0, stdout: "late\n", stderr: "" });
		const settled = await running;
		expect(settled.state).toBe("killed");
	});
});

describe("a start on a gateway with shared state", () => {
	it("reads its sandbox once before it moves it, and its environments only for its egress", async () => {
		const { sql, api, root } = await setup();
		const [one, two] = [await root.createEnvironment({ name: "one" }), await root.createEnvironment({ name: "two" })];
		/** What a call took until it was answered, and until its boot had ended too. */
		const spent = async (call: () => Promise<unknown>) => {
			await api.service.idle();
			sql.reset();
			await call();
			const answered = sql.statements.length;
			await api.service.idle();
			return [answered, sql.statements.length];
		};
		// Before: 24, 17 of 24, 25 and 16 of 23; with two environments 32, 23 of 32, 33 and 22 of 31.
		for (const [environments, expected] of [
			[[], { waited: [21, 21], started: [13, 20], resumed: [22, 22], recovered: [15, 21] }],
			[[one.id, two.id], { waited: [25, 25], started: [15, 24], resumed: [26, 26], recovered: [17, 25] }],
		] as const) {
			const { id } = await root.createSandbox({
				type: "microvm",
				wait: true,
				...(environments.length === 0 ? {} : { environments: [...environments] }),
			});
			await root.stopSandbox(id, { wait: true });
			const waited = await spent(() => root.startSandbox(id, { wait: true }));
			await root.stopSandbox(id, { wait: true });
			const started = await spent(() => root.startSandbox(id, {}));
			await root.stopSandbox(id, { keepMemory: true, wait: true });
			const resumed = await spent(() => root.resumeSandbox(id, { wait: true }));
			const recovered = await spent(() => root.recoverSandbox(id));
			expect({ waited, started, resumed, recovered }).toEqual(expected);
		}
	});
});
