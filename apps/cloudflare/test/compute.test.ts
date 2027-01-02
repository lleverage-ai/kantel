// The compute API on the Worker's gateway, in Node: an Access sign-in is a compute person (the organisation's admin its
// super-admin), sandboxes run commands on the stub, the records live in the stack object's SQLite and outlast the
// object, and a sandbox whose machine went with the object's memory gets a fresh one.
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { RequestTiming } from "@kantel/compute";
import { createSqlComputeStore, migrateComputeStore, sqlCollection } from "@kantel/compute/sql";
import { type Authenticator, authenticationError } from "@kantel/contracts";
import { createSqlRelayStore } from "@kantel/hosts/relay-store";
import { createSqlHostStore } from "@kantel/hosts/store";
import { createMockAccess } from "@kantel/identity/testing";
import type { SqlValue } from "@kantel/sql";
import { describe, expect, it, vi } from "vitest";
import { createAlarmCoordinator } from "../src/alarms.ts";
import { type ObjectSqlLike, objectSqlDriver } from "../src/audit-outbox.ts";
import { createStackCompute, grantPorts } from "../src/compute.ts";
import { gatewayConfig } from "../src/config.ts";
import { createGateway } from "../src/gateway.ts";
import { onMessages } from "../src/relays.ts";
import { createStack } from "../src/stack.ts";

const TEAM_DOMAIN = "kantel-test.cloudflareaccess.com";
const AUD = "aud-kantel-test";
const ADMIN = "tom@kantel.test";
const BASE = "https://kantel.test";

/** A Durable Object's `ctx.storage.sql` over `node:sqlite`, as audit-outbox.test.ts has it. */
function objectSql(db: DatabaseSync) {
	const sql: ObjectSqlLike = {
		exec(query: string, ...bindings: SqlValue[]) {
			if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(query)) throw new Error(`refused: ${query}`);
			const statement = db.prepare(query);
			const values = bindings as SQLInputValue[];
			let rows: unknown[] = [];
			if (statement.columns().length > 0) rows = statement.all(...values);
			else statement.run(...values);
			return { toArray: () => rows };
		},
	};
	return objectSqlDriver(sql, <T>(work: () => T): T => {
		db.exec("BEGIN");
		try {
			const result = work();
			db.exec("COMMIT");
			return result;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	});
}

/** One stack object's start over `db` (its own SQLite); a second call over the same `db` is the object after eviction. */
async function start(db?: DatabaseSync, vars: { readonly KANTEL_COMPUTE_PORTS_DOMAIN?: string } = {}) {
	const mock = createMockAccess({ teamDomain: TEAM_DOMAIN, audience: AUD });
	const config = gatewayConfig({
		KANTEL_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
		KANTEL_ACCESS_AUD: AUD,
		KANTEL_ADMIN_EMAIL: ADMIN,
		...vars,
	});
	const stack = await createStack({
		config,
		accessFetch: mock.fetch,
		...(db === undefined ? {} : { storage: { compute: objectSql(db) } }),
	});
	const gateway = createGateway(stack);
	const headers = { "cf-access-jwt-assertion": await mock.sign({ sub: "access-subject-1", email: ADMIN }) };
	const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
		const response = await gateway.fetch(
			new Request(`${BASE}${path}`, {
				method,
				headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
		);
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	};
	return { stack, gateway, headers, call, close: () => stack.compute.close() };
}

describe("the compute API on the gateway", () => {
	it("signs the Access person in, the organisation's admin as the super-admin", async () => {
		const { call, close } = await start();
		const whoami = await call("GET", "/v1/whoami");
		expect(whoami.status).toBe(200);
		expect(whoami.body).toMatchObject({ superAdmin: true, mode: "hosted" });
		const hosts = await call("GET", "/v1/admin/hosts");
		expect(hosts.status).toBe(200);
		expect((hosts.body.items as { name: string }[]).map((host) => host.name)).toEqual(["stub"]);
		await close();
	});

	it("refuses an anonymous call and an identity ktk_ key with 401", async () => {
		const { call, stack, close } = await start();
		const service = await stack.identity.createServiceIdentity(stack.admin, { name: "host" });
		const key = await stack.identity.issueApiKey(stack.admin, {
			serviceId: service.id,
			projectIds: [stack.project.id],
			role: "operator",
		});
		expect((await call("GET", "/v1/whoami", undefined, { "cf-access-jwt-assertion": "" })).status).toBe(401);
		const withKey = await call("GET", "/v1/sandboxes", undefined, {
			"cf-access-jwt-assertion": "",
			authorization: `Bearer ${key.secret}`,
		});
		expect(withKey.status).toBe(401);
		// Identity's own routes still take it.
		expect((await call("GET", "/v1/me", undefined, { authorization: `Bearer ${key.secret}` })).status).toBe(200);
		await close();
	});

	it("makes a sandbox that runs commands, and a ksk_ key that works", async () => {
		const { call, close } = await start();
		const made = await call("POST", "/v1/sandboxes", { name: "demo", wait: true });
		expect(made.status).toBe(201);
		expect(made.body.state).toBe("running");
		const ran = await call("POST", `/v1/sandboxes/${made.body.id}/commands`, { command: "echo hello > a && cat a" });
		expect(ran.status).toBe(200);
		expect(ran.body).toMatchObject({ exitCode: 0, stdout: "hello\n" });
		const key = await call("POST", "/v1/api-keys", { name: "cli", scopes: ["sandboxes:read"] });
		expect(key.status).toBe(201);
		const listed = await call("GET", "/v1/sandboxes", undefined, {
			"cf-access-jwt-assertion": "",
			authorization: `Bearer ${key.body.secret}`,
		});
		expect(listed.status).toBe(200);
		expect((listed.body.items as { name: string }[]).map((sandbox) => sandbox.name)).toEqual(["demo"]);
		await close();
	});

	it("names port URLs under kantel.run, or the deployment's own ports domain", async () => {
		for (const [vars, domain] of [
			[{}, "kantel.run"],
			[{ KANTEL_COMPUTE_PORTS_DOMAIN: "ports.example.com" }, "ports.example.com"],
		] as const) {
			const { call, close } = await start(undefined, vars);
			const made = await call("POST", "/v1/sandboxes", { name: "web", wait: true });
			const exposed = await call("POST", `/v1/sandboxes/${made.body.id}/ports`, { port: 3000 });
			expect(exposed.status).toBe(201);
			expect(new URL(String(exposed.body.url)).hostname).toBe(`3000-${made.body.subdomain}.${domain}`);
			// The caller is told the domain, so the console names sandboxes under it rather than its own host (TASK-5220).
			expect((await call("GET", "/v1/whoami")).body.sandboxDomain).toBe(domain);
			await close();
		}
	});

	it("answers 503 while sign-in can't be asked, 401 only for a sign-in that isn't valid", async () => {
		let failure: Error | undefined;
		const compute = await createStackCompute({
			authenticator: {
				authenticate: async () => {
					if (failure !== undefined) throw failure;
					return {
						method: "cloudflare_access",
						actor: { kind: "human", userId: "usr_tom" },
						organisationId: "org_1",
					};
				},
			},
			identity: { authorize: async () => undefined, getUser: () => Promise.reject(new Error("no users here")) },
		});
		const status = async () =>
			(await compute.fetch(new Request(`${BASE}/v1/whoami`, { headers: { authorization: "Bearer person" } })))?.status;
		expect(await status()).toBe(200);
		failure = new Error("D1 is away");
		expect(await status()).toBe(503);
		failure = authenticationError("invalid", "The credentials are not valid");
		expect(await status()).toBe(401);
		failure = authenticationError("organisation", "Name the organisation to act in");
		expect(await status()).toBe(403);
		failure = undefined;
		expect(await status()).toBe(200);
		await compute.close();
	});

	it("keeps the records in the object's SQLite, and gives a sandbox a fresh machine after the object's memory goes", async () => {
		const db = new DatabaseSync(":memory:");
		// The same person on each start (the stack's identity is in memory in these tests; deployed, it is in D1).
		const authenticator: Authenticator = {
			authenticate: async () => ({
				method: "cloudflare_access",
				actor: { kind: "human", userId: "usr_tom" },
				organisationId: "org_1",
			}),
		};
		const open = async () => {
			const compute = await createStackCompute({
				authenticator,
				identity: { authorize: async () => undefined, getUser: () => Promise.reject(new Error("no users here")) },
				sql: objectSql(db),
			});
			const call = async (method: string, path: string, body?: unknown) => {
				const response = await compute.fetch(
					new Request(`${BASE}${path}`, {
						method,
						headers: { authorization: "Bearer person", "content-type": "application/json" },
						...(body === undefined ? {} : { body: JSON.stringify(body) }),
					}),
				);
				expect(response).toBeDefined();
				return { status: response?.status, body: (await response?.json()) as Record<string, unknown> };
			};
			return { compute, call };
		};

		const first = await open();
		const made = await first.call("POST", "/v1/sandboxes", { name: "kept", wait: true });
		expect(made.status).toBe(201);
		const sandboxId = String(made.body.id);
		const wrote = await first.call("POST", `/v1/sandboxes/${sandboxId}/commands`, { command: "echo 1 > here" });
		expect(wrote.body).toMatchObject({ exitCode: 0 });
		await first.compute.close();

		// The object again, over the same SQLite, with none of the first one's memory.
		const again = await open();
		const listed = await again.call("GET", "/v1/sandboxes");
		expect((listed.body.items as { id: string; state: string }[]).map(({ id, state }) => ({ id, state }))).toEqual([
			{ id: sandboxId, state: "running" },
		]);
		// Its machine is new: the file went with the old one's memory, and commands run again.
		const ran = await again.call("POST", `/v1/sandboxes/${sandboxId}/commands`, { command: "ls; echo back" });
		expect(ran.body).toMatchObject({ exitCode: 0, stdout: "back\n" });
		// It stops and starts as any other.
		expect((await again.call("POST", `/v1/sandboxes/${sandboxId}/stop`, { wait: true })).body.state).toBe("stopped");
		expect((await again.call("POST", `/v1/sandboxes/${sandboxId}/start`, { wait: true })).body.state).toBe("running");
		await again.compute.close();
	});

	it("streams the account's sandbox changes live, as server-sent events, through the gateway", async () => {
		// Over the stack object's SQLite, as deployed.
		const { gateway, headers, call, close } = await start(new DatabaseSync(":memory:"));
		const aborter = new AbortController();
		const live = await gateway.fetch(new Request(`${BASE}/v1/events/live`, { headers, signal: aborter.signal }));
		expect(live.status).toBe(200);
		expect(live.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
		const reader = (live.body as ReadableStream<Uint8Array>).getReader();
		const decoder = new TextDecoder();
		let text = "";
		const until = async (done: () => boolean) => {
			while (!done()) {
				const { done: ended, value } = await reader.read();
				if (ended) throw new Error(`The stream ended: ${text}`);
				text += decoder.decode(value, { stream: true });
			}
		};
		await until(() => text.includes("event: hello"));

		const made = await call("POST", "/v1/sandboxes", { wait: true });
		const id = made.body.id as string;
		await call("POST", `/v1/sandboxes/${id}/stop`, {});
		await until(() => text.includes(`"sandboxId":"${id}","accountId":"${made.body.accountId}","state":"stopped"`));
		// Steps that come together may be sent as the last of them.
		const states = [...text.matchAll(/"state":"(\w+)"/g)].map((match) => match[1]);
		const steps = ["starting", "running", "stopping", "stopped"];
		expect(states).toEqual(steps.filter((step) => states.includes(step)));
		aborter.abort();
		await close();
	});

	it("has an endpoint that doesn't answer hold up neither its alarm nor an account's deletion", async () => {
		const wakes: number[] = [];
		const answer = Promise.withResolvers<Response>();
		const compute = await createStackCompute({
			authenticator: {
				authenticate: async () => ({
					method: "cloudflare_access",
					actor: { kind: "human", userId: "usr_tom" },
					organisationId: "org_1",
				}),
			},
			identity: { authorize: async () => undefined, getUser: () => Promise.reject(new Error("no users here")) },
			sql: objectSql(new DatabaseSync(":memory:")),
			wakeAt: (at) => void wakes.push(at),
			fetch: () => answer.promise,
		});
		const post = (path: string, body: unknown) =>
			compute.fetch(
				new Request(`${BASE}${path}`, {
					method: "POST",
					headers: { authorization: "Bearer person", "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
			);
		await post("/v1/webhooks", { name: "hook", url: "https://hooks.example.test/x", events: ["sandbox.running"] });
		await post("/v1/sandboxes", { wait: true });
		const { store } = compute.api;
		const departure = { id: "acc_1:usr_1", accountId: "acc_1", userId: "usr_1", startedAt: 1, dueAt: 1 };
		await store.departures.put(departure);
		const alarm = compute.alarm();
		await expect.poll(() => store.departures.list()).toEqual([]);
		// The alarm ends with the delivery still waiting, and wakes for what is owed next.
		expect(await alarm).toBeGreaterThan(Date.now());
		expect((await store.deliveries.list())[0]).toMatchObject({ state: "pending", attempts: 0 });
		answer.resolve(new Response("ok"));
		await compute.close();
	}, 30_000);

	it("leaves every other API path to identity, audit or a 404", async () => {
		const { call, close } = await start();
		expect((await call("GET", "/v1/me")).status).toBe(200);
		expect((await call("GET", "/v1/sessions")).status).toBe(404);
		expect((await call("GET", "/v1/compute/sandboxes")).status).toBe(404);
		await close();
	});

	it("arms wakeAt and stops an overdue sandbox on alarm across eviction with no account hosts", async () => {
		const db = new DatabaseSync(":memory:");
		let clock = Date.UTC(2026, 0, 1);
		const wakes: number[] = [];
		const delivered: string[] = [];
		const open = async (options: { hostSweepMs?: number; alarm?: boolean } = {}) => {
			const created = await createStackCompute({
				authenticator: {
					authenticate: async () => ({
						method: "cloudflare_access",
						actor: { kind: "human", userId: "usr_tom" },
						organisationId: "org_1",
					}),
				},
				identity: { authorize: async () => undefined, getUser: () => Promise.reject(new Error("no users here")) },
				sql: objectSql(db),
				now: () => clock,
				...(options.alarm === false
					? {}
					: {
							wakeAt: (at) => {
								wakes.push(at);
							},
						}),
				...(options.hostSweepMs === undefined ? {} : { hostSweepMs: options.hostSweepMs }),
				fetch: async (_url, init) => {
					delivered.push(String(init?.body));
					return new Response("ok");
				},
			});
			const call = async (method: string, path: string, body?: unknown) => {
				const response = await created.fetch(
					new Request(`${BASE}${path}`, {
						method,
						headers: { authorization: "Bearer person", "content-type": "application/json" },
						...(body === undefined ? {} : { body: JSON.stringify(body) }),
					}),
				);
				return { status: response?.status ?? 404, body: JSON.parse((await response?.text()) ?? "{}") };
			};
			return { compute: created, call };
		};

		const first = await open();
		const made = await first.call("POST", "/v1/sandboxes", { autoStopMinutes: 1, wait: true });
		expect(made.status).toBe(201);
		const sandboxId = String(made.body.id);
		const stopsAt = Number(made.body.stopsAt);
		await first.call("POST", "/v1/webhooks", {
			name: "stops",
			url: "https://hooks.example.test/x",
			events: ["sandbox.stopped"],
		});
		// Writing the running sandbox armed the Durable Object alarm for its auto-stop time.
		expect(wakes).toContain(stopsAt);
		await first.compute.close();

		// Simulated Durable Object eviction: a fresh instance over the same SQLite, with no incoming requests.
		const second = await open();
		clock = stopsAt;
		await second.compute.alarm();
		await expect
			.poll(() => delivered.some((body) => body.includes('"sandbox.stopped"') && body.includes(sandboxId)))
			.toBe(true);
		expect((await second.call("GET", `/v1/sandboxes/${sandboxId}`)).body).toMatchObject({
			state: "stopped",
			reason: "auto-stop",
		});
		await second.compute.api.service.idle();
		expect(await second.compute.alarm()).toBeUndefined();
		await second.compute.close();

		// In timer mode (no alarm wired), the duty timer stops overdue sandboxes on time without a separate sweep loop.
		const third = await open({ alarm: false, hostSweepMs: 10 });
		const secondBox = await third.call("POST", "/v1/sandboxes", { autoStopMinutes: 1, wait: true });
		const secondId = String(secondBox.body.id);
		clock += 2 * 60_000;
		await expect
			.poll(async () => (await third.call("GET", `/v1/sandboxes/${secondId}`)).body.state, { timeout: 2000 })
			.toBe("stopped");
		await third.compute.close();
	});
});

// The shared state contract's Durable Object terms (packages/compute/STATE-CONTRACT.md, §9): `update` a compare-and-set,
// first-insertion order kept across replaces, over the object's own SQLite.
describe("the compute records in the stack object's SQLite", () => {
	it("ends at 20 after 20 concurrent updates, and lists in first-insertion order after a replace", async () => {
		const driver = objectSql(new DatabaseSync(":memory:"));
		await migrateComputeStore(driver);
		const counters = sqlCollection<{ id: string; n: number }>(driver, "counters");
		await counters.put({ id: "a", n: 0 });
		await counters.put({ id: "b", n: 0 });
		await Promise.all(
			Array.from({ length: 20 }, () => counters.update("a", (record) => ({ ...record, n: record.n + 1 }))),
		);
		expect((await counters.get("a"))?.n).toBe(20);
		await counters.put({ id: "a", n: 0 });
		expect((await counters.list()).map((record) => record.id)).toEqual(["a", "b"]);
	});

	it("reports native cursor.rowsRead from objectSqlDriver and records gateway/compute request timing", async () => {
		const reported: { statements: number; rowsRead: number }[] = [];
		const fakeDriver = objectSqlDriver(
			{
				exec: () => ({ toArray: () => [{ id: "only-one-returned" }], rowsRead: 42 }),
			},
			(work) => work(),
			{ onQuery: (statements, rowsRead) => void reported.push({ statements, rowsRead }) },
		);
		await fakeDriver.query("SELECT 1");
		await fakeDriver.batch([{ sql: "SELECT 1" }, { sql: "SELECT 2" }]);
		expect(reported).toEqual([
			{ statements: 1, rowsRead: 42 },
			{ statements: 2, rowsRead: 84 },
		]);

		const db = new DatabaseSync(":memory:");
		const mock = createMockAccess({ teamDomain: TEAM_DOMAIN, audience: AUD });
		const timings: RequestTiming[] = [];
		const stack = await createStack({
			config: gatewayConfig({
				KANTEL_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
				KANTEL_ACCESS_AUD: AUD,
				KANTEL_ADMIN_EMAIL: ADMIN,
			}),
			accessFetch: mock.fetch,
			storage: { compute: objectSql(db) },
			onRequest: (timing) => timings.push(timing),
		});
		const gateway = createGateway(stack);
		const headers = { "cf-access-jwt-assertion": await mock.sign({ sub: "access-subject-1", email: ADMIN }) };

		const made = await gateway.fetch(
			new Request(`${BASE}/v1/sandboxes?unused=secret`, {
				method: "POST",
				headers: { ...headers, "content-type": "application/json" },
				body: JSON.stringify({ name: "timed", wait: true }),
			}),
		);
		expect(made.status).toBe(201);
		const sandbox = (await made.json()) as { id: string };

		const got = await gateway.fetch(new Request(`${BASE}/v1/sandboxes/${sandbox.id}`, { headers }));
		expect(got.status).toBe(200);
		const me = await gateway.fetch(new Request(`${BASE}/v1/me`, { headers }));
		expect(me.status).toBe(200);
		const missing = await gateway.fetch(new Request(`${BASE}/v1/does-not-exist/${sandbox.id}`, { headers }));
		expect(missing.status).toBe(404);

		expect(timings.map((entry) => [entry.method, entry.route, entry.status])).toEqual([
			["POST", "/v1/sandboxes", 201],
			["GET", "/v1/sandboxes/{sandboxId}", 200],
			["GET", "/v1/me", 200],
			["GET", "/v1/*", 404],
		]);
		expect(timings[1]?.statements).toBeGreaterThan(0);
		expect(timings[1]?.rowsRead).toBeGreaterThan(0);
		expect(JSON.stringify(timings)).not.toContain(sandbox.id);

		await stack.compute.close();
		db.close();
	});

	it("skips microVM reads and rewrites in grantPorts on cold start once microVMs have ports: true, and grants any legacy one missing it", async () => {
		const db = new DatabaseSync(":memory:");
		// Boot once and create a microVM (which already gets capabilities.ports = true).
		const first = await start(db);
		const created = await first.call("POST", "/v1/sandboxes", { name: "vm-ports", type: "microvm", wait: true });
		expect(created.status).toBe(201);
		const vmId = String(created.body.id);
		await first.close();

		// Simulated cold start over the same SQLite DB: observe every statement against compute_api_records.
		const stats = { sandboxReads: 0, sandboxWrites: 0, rowsRead: 0 };
		const baseDriver = objectSql(db);
		const watchedDriver = {
			dialect: baseDriver.dialect,
			async query<Row extends Record<string, unknown>>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
				const rows = await baseDriver.query<Row>(sql, params);
				if (sql.includes("compute_api_records") && (params?.includes("sandboxes") || sql.includes("'sandboxes'"))) {
					if (/^\s*SELECT\b/i.test(sql)) {
						stats.sandboxReads++;
						stats.rowsRead += rows.length;
					} else if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) {
						stats.sandboxWrites++;
					}
				}
				return rows;
			},
			batch: baseDriver.batch.bind(baseDriver),
		};

		const watchedStore = createSqlComputeStore(watchedDriver);
		// All microVMs already have ports: true -> 1 indexed check, 0 rows read, 0 writes.
		await grantPorts(watchedStore, [vmId]);
		expect(stats.sandboxReads).toBe(1);
		expect(stats.sandboxWrites).toBe(0);
		expect(stats.rowsRead).toBe(0);

		// Simulate a legacy microVM record missing capabilities.ports: grantPorts updates it once.
		const sandboxes = sqlCollection<{ id: string; capabilities?: { ports?: boolean } }>(baseDriver, "sandboxes");
		await sandboxes.update(vmId, (current) => ({ ...current, capabilities: {} }));
		stats.sandboxReads = 0;
		stats.sandboxWrites = 0;
		stats.rowsRead = 0;
		await grantPorts(watchedStore, [vmId]);
		expect((await sandboxes.get(vmId))?.capabilities?.ports).toBe(true);
		expect(stats.sandboxWrites).toBe(1);

		// Subsequent cold start is back to 0 rows read and 0 writes.
		stats.sandboxReads = 0;
		stats.sandboxWrites = 0;
		stats.rowsRead = 0;
		await grantPorts(watchedStore, [vmId]);
		expect(stats.sandboxReads).toBe(1);
		expect(stats.sandboxWrites).toBe(0);
		expect(stats.rowsRead).toBe(0);
		db.close();
	});

	it("reads listMicrovmsMissingPorts only once during cold start when granting ports to legacy account-host microVMs", async () => {
		const db = new DatabaseSync(":memory:");
		const baseDriver = objectSql(db);
		const auth = {
			authenticator: {
				authenticate: async () => ({
					method: "cloudflare_access" as const,
					actor: { kind: "human" as const, userId: "usr_tom" },
					organisationId: "org_1",
				}),
			},
			identity: {
				authorize: async () => undefined,
				getUser: async () => ({
					id: "usr_tom",
					organisationId: "org_1",
					email: ADMIN,
					name: "Tom",
					createdAt: 1,
				}),
			},
			adminOrganisationId: "org_1",
			accountHosts: { publicUrl: BASE },
		};
		// First boot runs migrations and seeds a legacy microVM on an account host lacking `capabilities.ports`.
		const first = await createStackCompute({ ...auth, sql: baseDriver });
		const hostStore = createSqlHostStore(baseDriver);
		for (const id of ["hst_legacy", ...Array.from({ length: 11 }, (_, at) => `hst_${at}`)]) {
			await hostStore.insertHost({
				id,
				name: id,
				credentialHash: `hash_${id}`,
				revoked: false,
				draining: false,
				joinedAt: 1,
				labels: {},
				accountId: "acc_1",
			});
		}
		await hostStore.putPlacement({
			sandboxId: "sbx_legacy",
			hostId: "hst_legacy",
			tier: "microvm",
			size: "default",
			vcpus: 1,
			memoryMiB: 1024,
			diskGiB: 10,
			state: "running",
			createdAt: 1,
			updatedAt: 1,
		});
		await first.api.store.sandboxes.put({
			id: "sbx_legacy",
			accountId: "acc_1",
			ownerUserId: "usr_tom",
			visibility: "organisation",
			name: "legacy",
			subdomain: "legacy",
			type: "microvm",
			state: "running",
			image: "kantel/base:1",
			hostId: "hst_legacy",
			capabilities: {
				exec: true,
				files: true,
				javascript: true,
				python: true,
				ssh: true,
				desktop: false,
				browser: false,
				ports: false,
				docker: false,
				kvm: false,
				pause: true,
			},
			env: {},
			labels: {},
			hostLabels: {},
			ports: [],
			runs: [{ from: 1 }],
			samples: [],
			autoStopMinutes: null,
			idleStopMinutes: null,
			createdBy: { kind: "user", id: "usr_tom", name: "Tom" },
			createdAt: 1,
		});
		await first.close();

		// Cold start over the same SQLite DB: count `listMicrovmsMissingPorts` statements, and those for its 12 hosts'
		// placements (before, one for each).
		const missingPortsQueries: string[] = [];
		const placementQueries: string[] = [];
		const watchedDriver = {
			dialect: baseDriver.dialect,
			async query<Row extends Record<string, unknown>>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
				if (sql.includes("capabilities.ports")) missingPortsQueries.push(sql);
				if (/FROM compute_placements WHERE host_id/.test(sql)) placementQueries.push(sql);
				return baseDriver.query<Row>(sql, params);
			},
			batch: baseDriver.batch.bind(baseDriver),
		};
		const second = await createStackCompute({ ...auth, sql: watchedDriver });
		try {
			expect(
				missingPortsQueries.length,
				`listMicrovmsMissingPorts queries on cold start: ${missingPortsQueries.length}`,
			).toBe(1);
			expect(placementQueries).toHaveLength(1);
			expect((await second.api.store.sandboxes.get("sbx_legacy"))?.capabilities.ports).toBe(true);
		} finally {
			await second.close();
			db.close();
		}
	});
});

describe("createAlarmCoordinator", () => {
	function fakeStorage(failSet = false) {
		let current: number | null = null;
		const calls: string[] = [];
		return {
			get current() {
				return current;
			},
			calls,
			storage: {
				async getAlarm() {
					return current;
				},
				async setAlarm(at: number) {
					calls.push(`set:${at}`);
					if (failSet) throw new Error("storage unavailable");
					current = at;
				},
				async deleteAlarm() {
					calls.push("delete");
					current = null;
				},
			},
		};
	}

	it("arms a safety alarm before running duties, deletes it when nothing is due, and replaces it with next", async () => {
		const clock = 1_000_000;
		const fake = fakeStorage();
		const coordinator = createAlarmCoordinator(fake.storage, { now: () => clock, safetyMs: 60_000, log: () => {} });

		let armedDuringWork: number | null = null;
		await coordinator.run(async () => {
			armedDuringWork = fake.current;
			return undefined;
		});
		expect(armedDuringWork).toBe(clock + 60_000);
		expect(fake.current).toBeNull();

		await coordinator.run(async () => clock + 120_000);
		expect(fake.current).toBe(clock + 120_000);
	});

	it("preserves concurrent wakeAt calls (both sooner and later than the safety alarm) and leaves the safety alarm armed on throw", async () => {
		const clock = 1_000_000;
		const fake = fakeStorage();
		const coordinator = createAlarmCoordinator(fake.storage, { now: () => clock, safetyMs: 60_000, log: () => {} });

		// A wakeAt later than safetyAt during work must not be lost when the safety alarm is cleared.
		await coordinator.run(async () => {
			await coordinator.wakeAt(clock + 300_000);
			return undefined;
		});
		expect(fake.current).toBe(clock + 300_000);

		// A wakeAt sooner than safetyAt during work wins immediately and stands after work returns undefined.
		await coordinator.run(async () => {
			await coordinator.wakeAt(clock + 10_000);
			return undefined;
		});
		expect(fake.current).toBe(clock + 10_000);

		// If work throws, the safety alarm stays armed so the object wakes again to retry.
		await fake.storage.deleteAlarm();
		await expect(
			coordinator.run(async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(fake.current).toBe(clock + 60_000);
	});

	it("leaves the soonest of the wakes asked for at once armed, in a run and out of one", async () => {
		const clock = 1_000_000;
		const [soon, later] = [clock + 5_000, clock + 60_000];
		for (const asked of [
			[soon, later],
			[later, soon],
		]) {
			const fake = fakeStorage();
			const coordinator = createAlarmCoordinator(fake.storage, { now: () => clock, safetyMs: 60_000, log: () => {} });
			await Promise.all(asked.map((at) => coordinator.wakeAt(at)));
			expect(fake.current).toBe(soon);

			await fake.storage.deleteAlarm();
			await coordinator.run(async () => {
				await Promise.all(asked.map((at) => coordinator.wakeAt(at)));
				return later;
			});
			expect(fake.current).toBe(soon);

			// One asked for as a run begins, which its safety alarm mustn't replace, nor its end forget.
			await fake.storage.deleteAlarm();
			await Promise.all([coordinator.wakeAt(soon), coordinator.run(async () => undefined)]);
			expect(fake.current).toBe(soon);
		}
	});

	it("logs and rethrows when setAlarm fails in wakeAt", async () => {
		const logged: string[] = [];
		const fake = fakeStorage(true);
		const coordinator = createAlarmCoordinator(fake.storage, {
			now: () => 1_000_000,
			log: (message) => void logged.push(message),
		});
		await expect(coordinator.wakeAt(1_010_000)).rejects.toThrow("storage unavailable");
		expect(logged).toHaveLength(1);
	});
});

describe("onMessages", () => {
	it("delivers string and ArrayBuffer frames synchronously when idle, and preserves order across Blobs", async () => {
		const listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
		const ws = {
			addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
				const list = listeners.get(type) ?? [];
				list.push(listener);
				listeners.set(type, list);
			},
		};
		const emit = (type: string, data?: unknown) => {
			for (const listener of listeners.get(type) ?? []) listener({ data });
		};
		const received: (string | number)[] = [];
		onMessages(
			ws as unknown as Parameters<typeof onMessages>[0],
			(data) => {
				received.push(typeof data === "string" ? data : (data[0] ?? -1));
			},
			() => undefined,
		);

		// Synchronous delivery before any microtask runs.
		emit("message", "one");
		emit("message", new Uint8Array([42]).buffer);
		expect(received).toEqual(["one", 42]);

		// A Blob queues async decoding; frames behind it wait so order is preserved.
		emit("message", new Blob([new Uint8Array([7])]));
		emit("message", "after-blob");
		emit("message", new Uint8Array([9]).buffer);
		expect(received).toEqual(["one", 42]);

		await vi.waitFor(() => expect(received).toEqual(["one", 42, 7, "after-blob", 9]));

		// Once the Blob queue drains, string frames return to synchronous delivery.
		emit("message", "sync-again");
		expect(received).toEqual(["one", 42, 7, "after-blob", 9, "sync-again"]);
	});
});

describe("quiet idle alarm and telemetry", () => {
	it("waits for sweep background work in alarm() within alarmSettleMs", async () => {
		let clock = 1_700_000_000_000;
		const compute = await createStackCompute({
			authenticator: {
				authenticate: async () => ({
					method: "cloudflare_access",
					actor: { kind: "human", userId: "usr_tom" },
					organisationId: "org_1",
				}),
			},
			identity: { authorize: async () => undefined, getUser: () => Promise.reject(new Error("no users")) },
			now: () => clock,
			alarmSettleMs: 50,
		});
		try {
			// Seed a stale `creating` saved snapshot past its admission lease so `expireSnapshots` runs via `keepGoing`
			// inside `sweep()` and must have settled before `alarm()` resolves.
			const staleId = "snp_stale_creating";
			await compute.api.store.snapshots.put({
				id: staleId,
				sandboxId: "sbx_1",
				sandboxType: "microvm",
				accountId: "acc_1",
				kind: "saved",
				memory: false,
				state: "creating",
				createdAt: clock - 30 * 60_000,
			});
			clock += 60 * 60_000;
			await compute.alarm();
			// Because alarm() settled sweep background work, the stale creating snapshot is already withdrawn.
			expect(await compute.api.store.snapshots.get(staleId)).toBeUndefined();
		} finally {
			await compute.close();
		}
	});

	it("does not keep the telemetry exporter alive on host-only usage ticks with no sandboxes", async () => {
		vi.useFakeTimers();
		try {
			const now = () => Date.now();
			const compute = await createStackCompute({
				authenticator: {
					authenticate: async () => ({
						method: "cloudflare_access",
						actor: { kind: "human", userId: "usr_tom" },
						organisationId: "org_1",
					}),
				},
				identity: {
					authorize: async () => undefined,
					getUser: async () => ({
						id: "usr_tom",
						organisationId: "org_1",
						email: ADMIN,
						name: "Tom",
						createdAt: now(),
					}),
				},
				adminOrganisationId: "org_1",
				accountHosts: { publicUrl: BASE },
				now,
			});
			try {
				const starts = vi.spyOn(compute.api.exporter, "start");
				const stops = vi.spyOn(compute.api.exporter, "stop");
				const jtRes = await compute.fetch(
					new Request(`${BASE}/v1/hosts/join-tokens`, {
						method: "POST",
						headers: { authorization: "Bearer person", "content-type": "application/json" },
						body: JSON.stringify({ name: "idle-h" }),
					}),
				);
				const jt = (await jtRes!.json()) as { token: string };
				const regRes = await compute.hosts!.fetch(
					new Request(`${BASE}/v1/hosts/register`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							token: jt.token,
							name: "idle-h",
							facts: {
								version: "0.9.0",
								protocol: 1,
								hostname: "idle-h",
								kernel: "6.8.0",
								os: "linux",
								arch: "x86_64",
								cpus: 4,
								memoryMiB: 8192,
								diskGiB: 50,
								kvm: true,
								nested: false,
								tiers: ["microvm"],
								sizes: [{ name: "default", vcpus: 1, memoryMiB: 1024, diskGiB: 10 }],
								egress: "open",
								features: ["usage-acks"],
							},
						}),
					}),
				);
				const reg = (await regRes!.json()) as { hostId: string; credential: string };
				const told: string[] = [];
				const accepted = await compute.hosts!.connect(reg.credential, {
					sendText: (text) => told.push(text),
					sendBinary: () => undefined,
					close: () => undefined,
				});
				accepted!.receive(
					JSON.stringify({
						type: "hello",
						hello: {
							hostId: reg.hostId,
							facts: {
								version: "0.9.0",
								protocol: 1,
								hostname: "idle-h",
								kernel: "6.8.0",
								os: "linux",
								arch: "x86_64",
								cpus: 4,
								memoryMiB: 8192,
								diskGiB: 50,
								kvm: true,
								nested: false,
								tiers: ["microvm"],
								sizes: [{ name: "default", vcpus: 1, memoryMiB: 1024, diskGiB: 10 }],
								egress: "open",
								features: ["usage-acks"],
							},
							sandboxes: [],
							capacity: { freeMemoryMiB: 7000, freeDiskGiB: 45, running: 0, stopped: 0, load1: 0.1, warm: {} },
						},
					}),
				);
				// Its ticks count only once it is welcomed, which takes real time: keys are made on the way.
				await vi.waitFor(() => expect(told.some((text) => text.includes('"welcome"'))).toBe(true), { timeout: 10_000 });
				await vi.advanceTimersByTimeAsync(100);
				expect(starts).toHaveBeenCalledTimes(1);
				// Send valid empty host-only usage ticks every 5 s past IDLE_MS: exporter must stop once IDLE_MS elapses.
				const sendTick = (seq: number, sandboxes: unknown[] = []) => {
					accepted!.receive(
						JSON.stringify({
							type: "usage",
							usage: {
								run: "r1",
								seq,
								at: now(),
								intervalMs: 5_000,
								host: {
									cpu: 0.05,
									memUsedBytes: 512 * 1024 * 1024,
									memTotalBytes: 8192 * 1024 * 1024,
									diskUsedBytes: 5 * 1024 * 1024 * 1024,
									diskTotalBytes: 50 * 1024 * 1024 * 1024,
								},
								sandboxes,
							},
						}),
					);
				};
				for (let elapsed = 0; elapsed < 7 * 60_000; elapsed += 5_000) {
					sendTick(elapsed / 5_000 + 1);
					await vi.advanceTimersByTimeAsync(5_000);
				}
				expect(stops).toHaveBeenCalledTimes(1);
				const startsAfterIdle = starts.mock.calls.length;
				// More host-only ticks do not restart the exporter.
				for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
					sendTick(1000 + elapsed / 5_000);
					await vi.advanceTimersByTimeAsync(5_000);
				}
				expect(starts).toHaveBeenCalledTimes(startsAfterIdle);
				// A tick carrying sandbox readings DOES restart the telemetry exporter.
				sendTick(2000, [
					{
						id: "sbx_1",
						kind: "microvm",
						cpu: 0.25,
						memUsedBytes: 128 * 1024 * 1024,
						memLimitBytes: 1024 * 1024 * 1024,
					},
				]);
				await vi.advanceTimersByTimeAsync(100);
				expect(starts).toHaveBeenCalledTimes(startsAfterIdle + 1);
			} finally {
				await compute.close();
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("deduplicates repeated person/sandbox and exposure questions within one stillOpen round", async () => {
		const db = new DatabaseSync(":memory:");
		const queries: string[] = [];
		const inner = objectSql(db);
		const sql = {
			dialect: inner.dialect,
			async query<Row extends Record<string, unknown>>(text: string, params?: readonly SqlValue[]) {
				queries.push(text);
				return inner.query<Row>(text, params);
			},
			async batch(statements: readonly { readonly sql: string; readonly params?: readonly SqlValue[] }[]) {
				for (const each of statements) queries.push(each.sql);
				return inner.batch(statements);
			},
			...(inner.batchQuery === undefined
				? {}
				: {
						async batchQuery(statements: readonly { readonly sql: string; readonly params?: readonly SqlValue[] }[]) {
							for (const each of statements) queries.push(each.sql);
							return inner.batchQuery!(statements);
						},
					}),
		};
		const mock = createMockAccess({ teamDomain: TEAM_DOMAIN, audience: AUD });
		const config = gatewayConfig({
			KANTEL_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
			KANTEL_ACCESS_AUD: AUD,
			KANTEL_ADMIN_EMAIL: ADMIN,
			KANTEL_ACCOUNT_HOSTS: "experimental",
			KANTEL_PUBLIC_URL: BASE,
			KANTEL_COMPUTE_PORTS_DOMAIN: "ports.kantel.test",
			KANTEL_HOST_OBJECTS: "on",
		});
		const stack = await createStack({ config, accessFetch: mock.fetch, storage: { compute: sql } });
		try {
			const gateway = createGateway(stack);
			const headers = {
				"cf-access-jwt-assertion": await mock.sign({ sub: "access-subject-1", email: ADMIN }),
				"content-type": "application/json",
			};
			const made = await gateway.fetch(
				new Request(`${BASE}/v1/sandboxes`, { method: "POST", headers, body: JSON.stringify({ wait: true }) }),
			);
			expect(made.status).toBe(201);
			const sandbox = (await made.json()) as { id: string };
			const whoami = (await (await gateway.fetch(new Request(`${BASE}/v1/whoami`, { headers }))).json()) as {
				user: { id: string };
			};
			const grantee = JSON.stringify({ kind: "person", userId: whoami.user.id });
			const objects = stack.compute.hosts?.objects;
			expect(objects).toBeDefined();

			// Ten identical questions for the same person and sandbox cost the same SQL reads as one.
			queries.length = 0;
			const single = await objects!.stillOpen([{ sandboxId: sandbox.id, grantee }]);
			const singleCount = queries.length;
			expect(single).toEqual([true]);
			expect(singleCount).toBeLessThanOrEqual(2);

			queries.length = 0;
			const repeated = await objects!.stillOpen([
				{ sandboxId: sandbox.id, grantee },
				{ sandboxId: sandbox.id, grantee },
				{ sandboxId: sandbox.id, grantee },
				{ sandboxId: sandbox.id, grantee },
				{ sandboxId: sandbox.id },
				{ sandboxId: sandbox.id, grantee: "" },
			]);
			expect(repeated).toEqual([true, true, true, true, true, false]);
			expect(queries.length).toBe(singleCount);

			// Two sessions by one public exposure are one question; one by the exposure it replaced is another, and is ended.
			const relay = createSqlRelayStore(sql);
			const port = { label: "3000-brave-otter", sandboxId: sandbox.id, port: 3000 };
			await relay.putExposure({ ...port, createdAt: 2 });
			await stack.compute.api.store.sandboxes.update(sandbox.id, (latest) => ({
				...latest,
				ports: [{ port: 3000, url: "https://3000-brave-otter.ports.kantel.test/", public: true, createdAt: 2 }],
			}));
			const [now, before] = [2, 1].map((createdAt) => ({ exposure: { label: port.label, createdAt } }));
			queries.length = 0;
			expect(await objects!.stillOpen([now!, now!])).toEqual([true, true]);
			expect(queries).toHaveLength(2);
			expect(await objects!.stillOpen([now!, before!, now!])).toEqual([true, false, true]);
		} finally {
			await stack.compute.close();
		}
	});
});
