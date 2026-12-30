// Per-request handler timing, store/host wait attribution and sampling: route templates never carry IDs, query strings,
// tokens or bodies, concurrent requests isolate their counters via AsyncLocalStorage, and sampling always keeps slow
// requests and errors while keeping unsampled fast paths cheap.
import { DatabaseSync } from "node:sqlite";
import { syncSqliteDriver } from "@kantel/sql/sqlite";
import { describe, expect, it } from "vitest";
import { createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import {
	createRequestTimingLogger,
	gatewayHostRouteTemplate,
	gatewayRouteTemplate,
	instrumentSqlDriver,
	markSqlDriverInstrumented,
	type RequestTiming,
	recordHostWait,
	recordStoreQuery,
	timeOptionalRequest,
	timeRequest,
} from "../src/timing.ts";

describe("per-request handler timing", () => {
	it("emits route templates without IDs, query strings, tokens or bodies, and counts SQL reads", async () => {
		const db = new DatabaseSync(":memory:");
		const driver = instrumentSqlDriver(syncSqliteDriver(db));
		await migrateComputeStore(driver);
		const store = createSqlComputeStore(driver);

		const recorded: RequestTiming[] = [];
		const api = createComputeApi({
			store,
			backend: createStubBackend(),
			authenticatePerson: async () => ({ userId: "user_secret_1", name: "Alice", superAdmin: true }),
			onRequest: (timing) => recorded.push(timing),
		});

		const call = async (method: string, path: string, body?: unknown) => {
			const response = await api.fetch(
				new Request(`https://api.kantel.test${path}`, {
					method,
					headers: {
						authorization: "Bearer super_secret_token_xyz",
						...(body === undefined ? {} : { "content-type": "application/json" }),
					},
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				}),
			);
			expect(response).toBeDefined();
			return response as Response;
		};

		const created = await call("POST", "/v1/sandboxes?secretQuery=top_secret", {
			name: "sbx-secret-body",
			wait: true,
		});
		expect(created.status).toBe(201);
		const sandbox = (await created.json()) as { id: string };

		const ran = await call("POST", `/v1/sandboxes/${sandbox.id}/commands?cursor=secret_cursor`, {
			command: "echo secret_cmd_body",
		});
		expect(ran.status).toBe(200);
		const command = (await ran.json()) as { id: string };

		const polled = await call("GET", `/v1/sandboxes/${sandbox.id}/commands/${command.id}?after=0`);
		expect(polled.status).toBe(200);

		const fileUrl = await call("GET", "/v1/file-urls/tok_very_secret_grant_123?download=1");
		expect(fileUrl.status).toBe(501);

		const webhook = await call("POST", "/v1/github-runners/ghr_abc123def456/webhook?delivery=secret_delivery", {
			action: "queued",
		});
		expect(webhook.status).toBe(501);

		const wrongMethod = await call("PATCH", `/v1/sandboxes/${sandbox.id}/commands/${command.id}`);
		expect(wrongMethod.status).toBe(405);

		expect(recorded.map((entry) => [entry.method, entry.route, entry.status])).toEqual([
			["POST", "/v1/sandboxes", 201],
			["POST", "/v1/sandboxes/{sandboxId}/commands", 200],
			["GET", "/v1/sandboxes/{sandboxId}/commands/{commandId}", 200],
			["GET", "/v1/file-urls/{token}", 501],
			["POST", "/v1/github-runners/{integrationId}/webhook", 501],
			["PATCH", "/v1/sandboxes/{sandboxId}/commands/{commandId}", 405],
		]);

		const pollTiming = recorded[2] as RequestTiming;
		expect(pollTiming.handlerMs).toBeGreaterThanOrEqual(0);
		expect(pollTiming.statements).toBeGreaterThan(0);
		expect(pollTiming.rowsRead).toBeGreaterThan(0);

		const serialised = JSON.stringify(recorded);
		for (const forbidden of [
			sandbox.id,
			command.id,
			"secretQuery",
			"top_secret",
			"sbx-secret-body",
			"secret_cmd_body",
			"super_secret_token_xyz",
			"tok_very_secret_grant_123",
			"ghr_abc123def456",
			"secret_delivery",
		]) {
			expect(serialised).not.toContain(forbidden);
		}

		await api.close();
		db.close();
	});

	it("isolates host wait and SQL counters across concurrent requests", async () => {
		const recorded: RequestTiming[] = [];
		const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

		await Promise.all([
			timeRequest(
				"GET",
				"/v1/sandboxes/{sandboxId}",
				async () => {
					recordStoreQuery(2, 5);
					await wait(15);
					recordHostWait(12.34);
					recordStoreQuery(1, 3);
					return new Response(null, { status: 200 });
				},
				(timing) => recorded.push(timing),
			),
			timeRequest(
				"POST",
				"/v1/sandboxes/{sandboxId}/commands",
				async () => {
					recordStoreQuery(4, 11);
					await wait(5);
					recordHostWait(4.26);
					return new Response(null, { status: 201 });
				},
				(timing) => recorded.push(timing),
			),
		]);

		const getTiming = recorded.find((entry) => entry.method === "GET");
		const postTiming = recorded.find((entry) => entry.method === "POST");
		expect(getTiming).toMatchObject({
			method: "GET",
			route: "/v1/sandboxes/{sandboxId}",
			status: 200,
			hostMs: 12.3,
			statements: 3,
			rowsRead: 8,
		});
		expect(postTiming).toMatchObject({
			method: "POST",
			route: "/v1/sandboxes/{sandboxId}/commands",
			status: 201,
			hostMs: 4.3,
			statements: 4,
			rowsRead: 11,
		});
	});

	it("does not double-count drivers wrapped twice or already marked instrumented", async () => {
		const db = new DatabaseSync(":memory:");
		const raw = syncSqliteDriver(db);
		const wrappedOnce = instrumentSqlDriver(raw);
		const wrappedTwice = instrumentSqlDriver(wrappedOnce);
		expect(wrappedTwice).toBe(wrappedOnce);

		const preInstrumented = markSqlDriverInstrumented(syncSqliteDriver(db));
		expect(instrumentSqlDriver(preInstrumented)).toBe(preInstrumented);

		let timing: RequestTiming | undefined;
		await timeRequest(
			"GET",
			"/v1/whoami",
			async () => {
				await wrappedTwice.query("SELECT 1 AS n");
				await wrappedTwice.batch([{ sql: "SELECT 1" }, { sql: "SELECT 2" }]);
				return new Response(null, { status: 200 });
			},
			(entry) => {
				timing = entry;
			},
		);

		expect(timing).toMatchObject({ statements: 3, rowsRead: 1 });
		db.close();
	});

	it("logs slow requests, errors and a sampled share of fast successes", () => {
		const lines: string[] = [];
		let draw = 0.99;
		const log = createRequestTimingLogger({
			sampleRate: 0.1,
			slowMs: 250,
			errorStatus: 400,
			random: () => draw,
			log: (line) => lines.push(line),
		});

		const base: RequestTiming = {
			method: "GET",
			route: "/v1/sandboxes/{sandboxId}",
			status: 200,
			handlerMs: 4.2,
			hostMs: 0,
			heldMs: 0,
			statements: 2,
			rowsRead: 3,
		};

		// Unsampled fast 200: skipped.
		log(base);
		expect(lines).toHaveLength(0);

		// Sampled fast 200: logged.
		draw = 0.05;
		log(base);
		expect(lines).toHaveLength(1);

		// Slow 200 even when random >= sampleRate: always logged.
		draw = 0.99;
		log({ ...base, handlerMs: 250 });
		expect(lines).toHaveLength(2);

		// One held on purpose isn't slow for that; what is left over may be.
		log({ ...base, handlerMs: 20_010, heldMs: 20_000 });
		expect(lines).toHaveLength(2);
		log({ ...base, handlerMs: 20_300, heldMs: 20_000 });
		expect(lines).toHaveLength(3);

		// Error response even when fast and unsampled: always logged.
		log({ ...base, status: 404, handlerMs: 1.1 });
		log({ ...base, status: 500, handlerMs: 2.0 });
		expect(lines).toHaveLength(5);

		const parsed = JSON.parse(lines[0] as string) as Record<string, unknown>;
		expect(parsed).toEqual({
			event: "api.request",
			method: "GET",
			route: "/v1/sandboxes/{sandboxId}",
			status: 200,
			handlerMs: 4.2,
			hostMs: 0,
			heldMs: 0,
			statements: 2,
			rowsRead: 3,
		});
	});

	it("maps non-compute gateway routes to static templates without leaking path segments", async () => {
		expect(gatewayHostRouteTemplate("/v1/hosts/register")).toBe("/v1/hosts/register");
		expect(gatewayHostRouteTemplate("/v1/hosts/releases/check")).toBe("/v1/hosts/releases/check");
		expect(gatewayHostRouteTemplate("/v1/hosts/cluster/call")).toBe("/v1/hosts/cluster/call");
		expect(gatewayHostRouteTemplate("/v1/hosts/cluster/rewelcome")).toBe("/v1/hosts/cluster/rewelcome");
		expect(gatewayHostRouteTemplate("/v1/hosts/cluster/remesh")).toBe("/v1/hosts/cluster/remesh");
		expect(gatewayHostRouteTemplate("/v1/hosts/cluster/disconnect")).toBe("/v1/hosts/cluster/disconnect");
		expect(gatewayHostRouteTemplate("/v1/hosts/cluster/usage")).toBe("/v1/hosts/cluster/usage");
		expect(gatewayHostRouteTemplate("/v1/hosts/cluster/secret_op")).toBe("/v1/hosts/cluster/*");
		expect(gatewayHostRouteTemplate("/v1/hosts/images/rootfs-secret.img")).toBe("/v1/hosts/images/{file}");
		expect(gatewayHostRouteTemplate("/v1/hosts/bundles/sha256_deadbeef")).toBe("/v1/hosts/bundles/{digest}");
		expect(gatewayHostRouteTemplate("/v1/hosts/desktop/tkt_secret_123/index.html")).toBe("/v1/hosts/desktop/{ticket}");
		expect(gatewayHostRouteTemplate("/v1/hosts/host_abc")).toBeUndefined();

		const optionalTimings: RequestTiming[] = [];
		expect(
			await timeOptionalRequest(
				"GET",
				"/v1/hosts/*",
				async () => undefined,
				(timing) => optionalTimings.push(timing),
			),
		).toBeUndefined();
		expect(optionalTimings).toHaveLength(0);
		expect(
			(
				await timeOptionalRequest(
					"POST",
					"/v1/hosts/cluster/call",
					async () => new Response(null, { status: 204 }),
					(timing) => optionalTimings.push(timing),
				)
			)?.status,
		).toBe(204);
		expect(optionalTimings).toHaveLength(1);
		expect(optionalTimings[0]).toMatchObject({ method: "POST", route: "/v1/hosts/cluster/call", status: 204 });

		expect(gatewayRouteTemplate("/v1/me")).toBe("/v1/me");
		expect(gatewayRouteTemplate("/v1/projects/prj_secret_9/settings")).toBe("/v1/projects/{projectId}/settings");
		expect(gatewayRouteTemplate("/v1/invites/inv_secret_9/revoke")).toBe("/v1/invites/{inviteId}/revoke");
		expect(gatewayRouteTemplate("/v1/keys/key_secret_9/revoke")).toBe("/v1/keys/{keyId}/revoke");
		expect(gatewayRouteTemplate("/auth/oauth/github/callback")).toBe("/auth/oauth/{provider}/callback");
		expect(gatewayRouteTemplate("/v1/unknown/secret_id/path")).toBe("/v1/*");
		expect(gatewayRouteTemplate("/auth/unknown/secret_token")).toBe("/auth/*");
	});
});
