import type { computeSchema } from "@kantel/api";
import { createKantelClient } from "@kantel/api/sdk";
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { describe, expect, it, vi } from "vitest";
import { createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { createMemoryStore, type StoredTelemetry } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import {
	createTelemetryExporter,
	MAX_QUEUED_PER_ACCOUNT,
	MAX_QUEUED_TOTAL,
	otlpLogs,
	otlpMetrics,
	TELEMETRY_REFRESH_MS,
	watchTelemetry,
} from "../src/telemetry.ts";

const event: computeSchema.Event = {
	id: "evt_1",
	type: "sandbox.running",
	accountId: "acc_1",
	createdAt: 1_700_000_000_000,
	sandboxId: "sbx_1",
	data: { name: "brave-otter", state: "running", previousState: "starting" },
};

interface MetricShape {
	readonly name: string;
	readonly gauge?: { readonly dataPoints: { readonly asDouble?: number; readonly asInt?: string }[] };
	readonly sum?: { readonly dataPoints: { readonly [key: string]: unknown }[] };
}

interface Sent {
	readonly url: string;
	readonly headers: Headers;
	readonly body: string;
}

function fakeCollector(status: number) {
	const sent: Sent[] = [];
	const fakeFetch: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		sent.push({ url: request.url, headers: request.headers, body: await request.text() });
		return new Response("{}", { status });
	};
	return { sent, fakeFetch };
}

describe("the OTLP payloads", () => {
	it("makes a lifecycle event a log record", () => {
		const payload = otlpLogs("acc_1", [{ event, sandboxType: "isolate" }]);
		const resourceLogs = payload.resourceLogs[0];
		expect(resourceLogs?.resource.attributes).toEqual([
			{ key: "service.name", value: { stringValue: "kantel" } },
			{ key: "kantel.account.id", value: { stringValue: "acc_1" } },
		]);
		const record = resourceLogs?.scopeLogs[0]?.logRecords[0];
		expect(record?.timeUnixNano).toBe("1700000000000000000");
		expect(record?.severityText).toBe("INFO");
		expect(record?.body).toEqual({ stringValue: "sandbox.running" });
		expect(record?.attributes).toEqual(
			expect.arrayContaining([
				{ key: "event.name", value: { stringValue: "sandbox.running" } },
				{ key: "kantel.sandbox.id", value: { stringValue: "sbx_1" } },
				{ key: "kantel.sandbox.type", value: { stringValue: "isolate" } },
			]),
		);
	});

	it("makes usage gauges and a running-time sum", () => {
		const payload = otlpMetrics("acc_1", [
			{
				accountId: "acc_1",
				sandboxId: "sbx_1",
				sandboxType: "microvm",
				cpu: 0.25,
				memoryBytes: 1024,
				runningSeconds: 90,
				at: 1_700_000_090_000,
				startedAt: 1_700_000_000_000,
			},
		]);
		const metrics =
			(
				JSON.parse(JSON.stringify(payload)) as {
					resourceMetrics: { scopeMetrics: { metrics: MetricShape[] }[] }[];
				}
			).resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? [];
		expect(metrics.map((metric) => metric.name)).toEqual([
			"kantel.sandbox.cpu",
			"kantel.sandbox.memory_bytes",
			"kantel.sandbox.running_seconds",
		]);
		expect(metrics[0]?.gauge?.dataPoints[0]?.asDouble).toBe(0.25);
		expect(metrics[2]?.sum?.dataPoints[0]).toMatchObject({
			asDouble: 90,
			startTimeUnixNano: "1700000000000000000",
			timeUnixNano: "1700000090000000000",
		});
	});
});

describe("the exporter", () => {
	it("sends each account's events to its endpoint with its headers, and records the export", async () => {
		const store = createMemoryStore();
		await store.telemetry.put({
			id: "acc_1",
			accountId: "acc_1",
			endpoint: "https://otel.example/",
			headerNames: ["x-api-key"],
			headers: { "x-api-key": "key-1" },
			signals: ["logs"],
			updatedAt: 0,
		});
		const { sent, fakeFetch } = fakeCollector(200);
		const exporter = createTelemetryExporter({ store, fetch: fakeFetch, now: () => 42 });
		exporter.record({ event, sandboxType: "isolate" });
		exporter.record({ event: { ...event, id: "evt_2", accountId: "acc_2" } });
		await exporter.flush();

		expect(sent.map((request) => request.url)).toEqual(["https://otel.example/v1/logs"]);
		expect(sent[0]?.headers.get("x-api-key")).toBe("key-1");
		expect(sent[0]?.headers.get("content-type")).toBe("application/json");
		const body = JSON.parse(sent[0]?.body ?? "{}") as ReturnType<typeof otlpLogs>;
		expect(body.resourceLogs[0]?.scopeLogs[0]?.logRecords).toHaveLength(1);
		expect((await store.telemetry.get("acc_1"))?.lastExport).toEqual({ at: 42, ok: true, status: 200 });

		await exporter.flush();
		expect(sent).toHaveLength(1);
	});

	it("tests a target with an empty export and answers what the collector said", async () => {
		const store = createMemoryStore();
		const refusing = fakeCollector(401);
		const result = await createTelemetryExporter({ store, fetch: refusing.fakeFetch }).test({
			endpoint: "https://otel.example",
			headers: { authorization: "Bearer nope" },
			signals: ["logs", "metrics"],
		});
		expect(result).toEqual({ ok: false, status: 401, error: "The collector answered 401" });
		expect(refusing.sent[0]?.url).toBe("https://otel.example/v1/logs");
		expect(JSON.parse(refusing.sent[0]?.body ?? "")).toEqual({ resourceLogs: [] });

		const accepting = fakeCollector(200);
		const ok = await createTelemetryExporter({ store, fetch: accepting.fakeFetch }).test({
			endpoint: "https://otel.example",
			headers: {},
			signals: ["metrics"],
		});
		expect(ok).toEqual({ ok: true, status: 200 });
		expect(accepting.sent[0]?.url).toBe("https://otel.example/v1/metrics");
	});

	it("collects at every flush, for the accounts that take metrics", async () => {
		const store = createMemoryStore();
		const calls: (readonly string[])[] = [];
		const { fakeFetch, sent } = fakeCollector(200);
		const exporter = createTelemetryExporter({
			store,
			fetch: fakeFetch,
			collect: async (accountIds) => {
				calls.push([...(accountIds ?? [])]);
				return [];
			},
		});

		// For no one's export, but it keeps the last means of sandboxes that stopped.
		await exporter.flush();
		expect(calls).toEqual([[]]);

		// One that takes only logs.
		await store.telemetry.put({
			id: "acc_logs",
			accountId: "acc_logs",
			endpoint: "https://otel.example",
			headerNames: [],
			headers: {},
			signals: ["logs"],
			updatedAt: 0,
		});
		await exporter.flush();
		expect(calls).toEqual([[], []]);

		await store.telemetry.put({
			id: "acc_metrics",
			accountId: "acc_metrics",
			endpoint: "https://otel.example",
			headerNames: [],
			headers: {},
			signals: ["metrics"],
			updatedAt: 0,
		});
		await exporter.flush();
		expect(calls).toEqual([[], [], ["acc_metrics"]]);
		expect(sent).toHaveLength(0);
	});

	it("skips non-exporting and metrics-only accounts without looking them up on flush", async () => {
		const database = await nodeSqliteDatabase.open();
		try {
			await migrateComputeStore(database.driver);
			const queries: string[] = [];
			const driver: SqlDriver = {
				dialect: database.driver.dialect,
				query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
					queries.push(sql);
					return database.driver.query<Row>(sql, params);
				},
				batch: (statements) => database.driver.batch(statements),
				...(database.driver.batchQuery === undefined
					? {}
					: { batchQuery: (statements) => database.driver.batchQuery!(statements) }),
			};
			const store = createSqlComputeStore(driver);
			await store.telemetry.put({
				id: "acc_logs",
				accountId: "acc_logs",
				endpoint: "https://logs.example",
				headerNames: [],
				headers: {},
				signals: ["logs"],
				updatedAt: 0,
			});
			await store.telemetry.put({
				id: "acc_metrics",
				accountId: "acc_metrics",
				endpoint: "https://metrics.example",
				headerNames: [],
				headers: {},
				signals: ["metrics"],
				updatedAt: 0,
			});
			const { sent, fakeFetch } = fakeCollector(200);
			const exporter = createTelemetryExporter({ store, fetch: fakeFetch, now: () => 100 });
			// Warm the exporting-accounts cache.
			await exporter.flush();
			queries.length = 0;

			for (let i = 0; i < 20; i++) {
				exporter.record({ event: { ...event, id: `evt_none_${i}`, accountId: `acc_none_${i}` } });
			}
			exporter.record({ event: { ...event, id: "evt_metrics_only", accountId: "acc_metrics" } });
			exporter.record({ event: { ...event, id: "evt_wanted", accountId: "acc_logs" }, sandboxType: "isolate" });
			await exporter.flush();

			expect(sent.map((request) => request.url)).toEqual(["https://logs.example/v1/logs"]);
			const body = JSON.parse(sent[0]?.body ?? "{}") as ReturnType<typeof otlpLogs>;
			expect(body.resourceLogs[0]?.scopeLogs[0]?.logRecords).toHaveLength(1);
			// One list for all telemetry configs, plus one conditional update for acc_logs's lastExport; zero per-account gets.
			expect(queries).toHaveLength(2);
			expect(queries.filter((sql) => sql.startsWith("SELECT data FROM compute_api_records"))).toHaveLength(0);
		} finally {
			await database.close();
		}
	});

	it("keeps events arriving before settings are read on a cold start, and never clobbers a concurrent local change", async () => {
		const base = createMemoryStore();
		await base.telemetry.put({
			id: "acc_1",
			accountId: "acc_1",
			endpoint: "https://acc1.example",
			headerNames: [],
			headers: {},
			signals: ["logs"],
			updatedAt: 0,
		});
		let releaseFirstList: (() => void) | undefined;
		let lists = 0;
		const store = {
			...base,
			telemetry: {
				...base.telemetry,
				async list(where?: Partial<StoredTelemetry>) {
					lists += 1;
					const result = await base.telemetry.list(where);
					if (lists === 1) {
						await new Promise<void>((resolve) => {
							releaseFirstList = resolve;
						});
					}
					return result;
				},
			},
		};
		const { sent, fakeFetch } = fakeCollector(200);
		const exporter = createTelemetryExporter({ store, fetch: fakeFetch });

		// Cold start: first record kicks off the list, which hasn't resolved yet.
		exporter.record({ event: { ...event, id: "evt_cold_1", accountId: "acc_1" } });
		exporter.record({ event: { ...event, id: "evt_cold_none", accountId: "acc_none" } });
		expect(lists).toBe(1);

		// Meanwhile a second account enables telemetry locally before the first list resolves.
		await base.telemetry.put({
			id: "acc_new",
			accountId: "acc_new",
			endpoint: "https://new.example",
			headerNames: [],
			headers: {},
			signals: ["logs"],
			updatedAt: 0,
		});
		exporter.note("acc_new", ["logs"]);
		exporter.record({ event: { ...event, id: "evt_new_1", accountId: "acc_new" } });

		// First list resolves with only acc_1; acc_new must stay known and queued.
		releaseFirstList?.();
		await vi.waitFor(() => expect(lists).toBe(1));
		await Promise.resolve();
		await Promise.resolve();

		exporter.record({ event: { ...event, id: "evt_new_2", accountId: "acc_new" } });
		await exporter.flush();

		const urls = sent.map((request) => request.url).sort();
		expect(urls).toEqual(["https://acc1.example/v1/logs", "https://new.example/v1/logs"]);
		const newBody = JSON.parse(
			sent.find((request) => request.url === "https://new.example/v1/logs")?.body ?? "{}",
		) as ReturnType<typeof otlpLogs>;
		expect(newBody.resourceLogs[0]?.scopeLogs[0]?.logRecords).toHaveLength(2);
	});

	it("applies settings changes made on this gateway at once, and another gateway's within a minute", async () => {
		let clock = 1_700_000_000_000;
		const store = createMemoryStore();
		const { sent, fakeFetch } = fakeCollector(200);
		const api = createComputeApi({
			store,
			backend: createStubBackend(),
			fetch: fakeFetch,
			now: () => clock,
			authenticatePerson: async () => ({ userId: "usr_1", email: "a@example.com", name: "A" }),
		});
		try {
			const client = createKantelClient({
				baseUrl: "http://gateway.test/v1",
				token: "person",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
			});
			// Warm the exporter with no exporting accounts.
			await api.exporter.flush();

			// Enabling through the API counts immediately without an intervening flush.
			const saved = await client.putTelemetry({ endpoint: "https://local.example", signals: ["logs"] });
			const accountId = saved.telemetry.accountId;
			sent.length = 0;
			await client.createSandbox({ wait: true });
			await api.service.idle();
			await api.exporter.flush();
			expect(sent.map((request) => request.url)).toEqual(["https://local.example/v1/logs"]);

			// Deleting through the API drops queued events and stops queueing at once.
			sent.length = 0;
			api.exporter.record({ event: { ...event, id: "evt_before_del", accountId } });
			await client.deleteTelemetry();
			api.exporter.record({ event: { ...event, id: "evt_after_del", accountId } });
			await api.exporter.flush();
			expect(sent).toHaveLength(0);

			// A change written directly to the shared store by another gateway is picked up once a minute passes.
			await store.telemetry.put({
				id: "acc_remote",
				accountId: "acc_remote",
				endpoint: "https://remote.example",
				headerNames: [],
				headers: {},
				signals: ["logs"],
				updatedAt: clock,
			});
			clock += TELEMETRY_REFRESH_MS;
			// Triggers the background refresh at the one-minute mark.
			api.exporter.record({ event: { ...event, id: "evt_tick", accountId: "acc_other" } });
			await new Promise((resolve) => setTimeout(resolve, 10));
			api.exporter.record({ event: { ...event, id: "evt_remote", accountId: "acc_remote" } });
			await api.exporter.flush();
			expect(sent.map((request) => request.url)).toEqual(["https://remote.example/v1/logs"]);
		} finally {
			await api.close();
		}
	});

	it("notifies immediately on direct deletes through watchTelemetry (such as account deletion)", async () => {
		const base = createMemoryStore();
		const changes: [string, readonly ("metrics" | "logs")[] | undefined][] = [];
		const telemetry = watchTelemetry(base.telemetry, (accountId, signals) => changes.push([accountId, signals]));
		await telemetry.put({
			id: "acc_del",
			accountId: "acc_del",
			endpoint: "https://del.example",
			headerNames: [],
			headers: {},
			signals: ["logs", "metrics"],
			updatedAt: 0,
		});
		await telemetry.delete("acc_del");
		expect(changes).toEqual([
			["acc_del", ["logs", "metrics"]],
			["acc_del", undefined],
		]);
	});

	it("bounds each account's queue and total memory so a busy account never pushes out a quiet one", async () => {
		const store = createMemoryStore();
		const busyCount = Math.ceil(MAX_QUEUED_TOTAL / MAX_QUEUED_PER_ACCOUNT) + 1;
		for (let i = 0; i < busyCount; i++) {
			await store.telemetry.put({
				id: `acc_busy_${i}`,
				accountId: `acc_busy_${i}`,
				endpoint: `https://busy-${i}.example`,
				headerNames: [],
				headers: {},
				signals: ["logs"],
				updatedAt: 0,
			});
		}
		await store.telemetry.put({
			id: "acc_quiet",
			accountId: "acc_quiet",
			endpoint: "https://quiet.example",
			headerNames: [],
			headers: {},
			signals: ["logs"],
			updatedAt: 0,
		});

		const delivered = new Map<string, string[]>();
		const stringAttr = (
			attributes: readonly { readonly key: string; readonly value: object }[] | undefined,
			key: string,
		) => {
			const value = attributes?.find((attr) => attr.key === key)?.value;
			return value !== undefined && "stringValue" in value && typeof value.stringValue === "string"
				? value.stringValue
				: "";
		};
		const fakeFetch: typeof fetch = async (input, init) => {
			const request = new Request(input, init);
			const body = JSON.parse(await request.text()) as ReturnType<typeof otlpLogs>;
			const accountId = stringAttr(body.resourceLogs[0]?.resource.attributes, "kantel.account.id");
			const ids = (body.resourceLogs[0]?.scopeLogs[0]?.logRecords ?? []).map((record) =>
				stringAttr(record.attributes, "kantel.event.id"),
			);
			delivered.set(accountId, ids);
			return new Response("{}", { status: 200 });
		};
		const exporter = createTelemetryExporter({ store, fetch: fakeFetch });
		await exporter.flush();

		// One noisy account exceeding MAX_QUEUED_PER_ACCOUNT drops only its own oldest events.
		for (let i = 0; i < 5; i++) exporter.record({ event: { ...event, id: `quiet_${i}`, accountId: "acc_quiet" } });
		for (let i = 0; i < MAX_QUEUED_PER_ACCOUNT + 250; i++) {
			exporter.record({ event: { ...event, id: `busy0_${i}`, accountId: "acc_busy_0" } });
		}
		await exporter.flush();
		expect(delivered.get("acc_quiet")).toEqual(["quiet_0", "quiet_1", "quiet_2", "quiet_3", "quiet_4"]);
		expect(delivered.get("acc_busy_0")).toHaveLength(MAX_QUEUED_PER_ACCOUNT);
		expect(delivered.get("acc_busy_0")?.[0]).toBe("busy0_250");
		expect(delivered.get("acc_busy_0")?.at(-1)).toBe(`busy0_${MAX_QUEUED_PER_ACCOUNT + 249}`);

		// Filling past MAX_QUEUED_TOTAL across many busy accounts keeps total bounded without starving a quiet account.
		delivered.clear();
		for (let b = 0; b < busyCount; b++) {
			for (let i = 0; i < MAX_QUEUED_PER_ACCOUNT; i++) {
				exporter.record({ event: { ...event, id: `b${b}_${i}`, accountId: `acc_busy_${b}` } });
			}
		}
		for (let i = 0; i < 5; i++) exporter.record({ event: { ...event, id: `after_${i}`, accountId: "acc_quiet" } });
		await exporter.flush();

		expect(delivered.get("acc_quiet")).toEqual(["after_0", "after_1", "after_2", "after_3", "after_4"]);
		let totalDelivered = 0;
		for (const ids of delivered.values()) {
			expect(ids.length).toBeLessThanOrEqual(MAX_QUEUED_PER_ACCOUNT);
			totalDelivered += ids.length;
		}
		expect(totalDelivered).toBe(MAX_QUEUED_TOTAL);
	});

	it("sends accounts side by side so a slow collector holds up only its own", async () => {
		const store = createMemoryStore();
		for (const [id, endpoint] of [
			["acc_slow", "https://slow.example"],
			["acc_fast", "https://fast.example"],
		] as const) {
			await store.telemetry.put({
				id,
				accountId: id,
				endpoint,
				headerNames: [],
				headers: {},
				signals: ["logs"],
				updatedAt: 0,
			});
		}
		let releaseSlow: (() => void) | undefined;
		const finished: string[] = [];
		const fakeFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.startsWith("https://slow.example")) {
				await new Promise<void>((resolve) => {
					releaseSlow = resolve;
				});
				finished.push("acc_slow");
			} else {
				finished.push("acc_fast");
			}
			return new Response("{}", { status: 200 });
		};
		const exporter = createTelemetryExporter({ store, fetch: fakeFetch, now: () => 99 });
		await exporter.flush();
		exporter.record({ event: { ...event, id: "evt_slow", accountId: "acc_slow" } });
		exporter.record({ event: { ...event, id: "evt_fast", accountId: "acc_fast" } });

		const flushing = exporter.flush();
		// acc_fast finishes and records its lastExport while acc_slow is still waiting on its collector.
		await vi.waitFor(async () => {
			expect((await store.telemetry.get("acc_fast"))?.lastExport).toEqual({ at: 99, ok: true, status: 200 });
		});
		expect(finished).toEqual(["acc_fast"]);
		expect((await store.telemetry.get("acc_slow"))?.lastExport).toBeUndefined();

		releaseSlow?.();
		await flushing;
		expect(finished).toEqual(["acc_fast", "acc_slow"]);
		expect((await store.telemetry.get("acc_slow"))?.lastExport).toEqual({ at: 99, ok: true, status: 200 });
	});

	it("still exports other accounts when one account's store update fails during flush", async () => {
		const base = createMemoryStore();
		for (const [id, endpoint] of [
			["acc_bad", "https://bad.example"],
			["acc_good", "https://good.example"],
		] as const) {
			await base.telemetry.put({
				id,
				accountId: id,
				endpoint,
				headerNames: [],
				headers: {},
				signals: ["logs"],
				updatedAt: 0,
			});
		}
		const store = {
			...base,
			telemetry: {
				...base.telemetry,
				async update(
					id: string,
					change: (current: StoredTelemetry) => StoredTelemetry | undefined,
					expected?: StoredTelemetry,
				) {
					if (id === "acc_bad") throw new Error("account closed");
					return base.telemetry.update(id, change, expected);
				},
			},
		};
		const { sent, fakeFetch } = fakeCollector(200);
		const exporter = createTelemetryExporter({ store, fetch: fakeFetch, now: () => 55 });
		await exporter.flush();
		exporter.record({ event: { ...event, id: "evt_bad", accountId: "acc_bad" } });
		exporter.record({ event: { ...event, id: "evt_good", accountId: "acc_good" } });
		await exporter.flush();

		expect(sent.map((request) => request.url).sort()).toEqual([
			"https://bad.example/v1/logs",
			"https://good.example/v1/logs",
		]);
		expect((await base.telemetry.get("acc_good"))?.lastExport).toEqual({ at: 55, ok: true, status: 200 });
	});
});
