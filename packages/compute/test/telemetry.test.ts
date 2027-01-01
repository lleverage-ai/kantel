import type { computeSchema } from "@kantel/api";
import { createKantelClient } from "@kantel/api/sdk";
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { describe, expect, it, vi } from "vitest";
import { createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore, type StoredTelemetry } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import {
	createTelemetryExporter,
	MAX_QUEUED_PER_ACCOUNT,
	MAX_QUEUED_TOTAL,
	otlpLogs,
	otlpMetrics,
	type TelemetryUsageSample,
} from "../src/telemetry.ts";
import { openAccounts } from "./accounts-fixture.ts";

/** Stores an account's export settings, its account open. */
async function takeExport(store: ComputeStore, telemetry: StoredTelemetry): Promise<void> {
	await openAccounts(store, telemetry.id);
	await store.telemetry.put(telemetry);
}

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
		// One its host reported later than it happened has both times.
		const late = { ...event, data: { ...event.data, occurredAt: 1_690_000_000_000 } };
		expect(otlpLogs("acc_1", [{ event: late }]).resourceLogs[0]?.scopeLogs[0]?.logRecords[0]).toMatchObject({
			timeUnixNano: "1690000000000000000",
			observedTimeUnixNano: "1700000000000000000",
		});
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
		await takeExport(store, {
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
		await takeExport(store, {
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

		await takeExport(store, {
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
			await takeExport(store, {
				id: "acc_logs",
				accountId: "acc_logs",
				endpoint: "https://logs.example",
				headerNames: [],
				headers: {},
				signals: ["logs"],
				updatedAt: 0,
			});
			await takeExport(store, {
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
			// Nothing to send: nothing but who exports is read.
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
			// Who exports, then acc_logs's export as it is sent to, and what came of it: nothing for the others.
			expect(queries).toHaveLength(3);
		} finally {
			await database.close();
		}
	});

	it("goes by the settings as they are at each flush, whichever gateway made them", async () => {
		const clock = 1_700_000_000_000;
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
			const saved = await client.putTelemetry({ endpoint: "https://local.example", signals: ["logs"] });
			const accountId = saved.telemetry.accountId;
			sent.length = 0;
			await client.createSandbox({ wait: true });
			await api.service.idle();
			await api.exporter.flush();
			expect(sent.map((request) => request.url)).toEqual(["https://local.example/v1/logs"]);

			// Deleted: what waited isn't sent.
			sent.length = 0;
			api.exporter.record({ event: { ...event, id: "evt_before_del", accountId } });
			await client.deleteTelemetry();
			api.exporter.record({ event: { ...event, id: "evt_after_del", accountId } });
			await api.exporter.flush();
			expect(sent).toHaveLength(0);

			// One another gateway made in the store they share counts at the next flush, for what came before it too.
			api.exporter.record({ event: { ...event, id: "evt_remote", accountId: "acc_remote" } });
			await takeExport(store, {
				id: "acc_remote",
				accountId: "acc_remote",
				endpoint: "https://remote.example",
				headerNames: [],
				headers: {},
				signals: ["logs"],
				updatedAt: clock,
			});
			await api.exporter.flush();
			expect(sent.map((request) => request.url)).toEqual(["https://remote.example/v1/logs"]);
		} finally {
			await api.close();
		}
	});

	it("bounds each account's queue and total memory so a busy account never pushes out a quiet one", async () => {
		const store = createMemoryStore();
		const busyCount = Math.ceil(MAX_QUEUED_TOTAL / MAX_QUEUED_PER_ACCOUNT) + 1;
		for (let i = 0; i < busyCount; i++) {
			await takeExport(store, {
				id: `acc_busy_${i}`,
				accountId: `acc_busy_${i}`,
				endpoint: `https://busy-${i}.example`,
				headerNames: [],
				headers: {},
				signals: ["logs"],
				updatedAt: 0,
			});
		}
		await takeExport(store, {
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

		// As many accounts as records, and more: the oldest go, each with its account's queue.
		delivered.clear();
		for (let i = 0; i < 3; i++) exporter.record({ event: { ...event, id: `first_${i}`, accountId: "acc_quiet" } });
		for (let i = 0; i < MAX_QUEUED_TOTAL; i++) {
			exporter.record({ event: { ...event, id: `one_${i}`, accountId: `acc_one_${i}` } });
		}
		exporter.record({ event: { ...event, id: "last", accountId: "acc_quiet" } });
		await exporter.flush();
		expect(delivered.get("acc_quiet")?.at(-1)).toBe("last");
	});

	it("sends accounts side by side so a slow collector holds up only its own", async () => {
		const store = createMemoryStore();
		for (const [id, endpoint] of [
			["acc_slow", "https://slow.example"],
			["acc_fast", "https://fast.example"],
		] as const) {
			await takeExport(store, {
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

	it("sends again what a busy collector, or none, didn't take, and not what it refused", async () => {
		const store = createMemoryStore();
		await takeExport(store, {
			id: "acc_1",
			accountId: "acc_1",
			endpoint: "https://collector.example",
			headerNames: [],
			headers: {},
			signals: ["logs", "metrics"],
			updatedAt: 0,
		});
		const answers: (number | Error)[] = [];
		const got: string[] = [];
		const fakeFetch: typeof fetch = async (input, init) => {
			const body = String(init?.body);
			const ids = [...new Set(body.match(/(?:evt|sbx)_[a-z0-9]+/g))];
			got.push(`${new URL(String(input)).pathname} ${ids.join(" ")}`);
			const answer = answers.shift() ?? 200;
			if (answer instanceof Error) throw answer;
			return new Response("{}", { status: answer });
		};
		const fresh: TelemetryUsageSample[] = [];
		const exporter = createTelemetryExporter({
			store,
			fetch: fakeFetch,
			now: () => 99,
			collect: async () => fresh.splice(0),
		});
		const happened = (id: string) =>
			exporter.record({ event: { ...event, id, sandboxId: undefined, accountId: "acc_1" } });
		const flushed = async (...answered: (number | Error)[]) => {
			answers.push(...answered);
			got.length = 0;
			await exporter.flush();
			return [...got];
		};

		happened("evt_a");
		expect(await flushed(503)).toEqual(["/v1/logs evt_a"]);
		expect((await store.telemetry.get("acc_1"))?.lastExport).toMatchObject({ ok: false, status: 503 });
		happened("evt_b");
		expect(await flushed(new Error("no route"))).toEqual(["/v1/logs evt_a evt_b"]);
		expect(await flushed(200)).toEqual(["/v1/logs evt_a evt_b"]);
		expect(await flushed()).toEqual([]);

		fresh.push({
			accountId: "acc_1",
			sandboxId: "sbx_a",
			sandboxType: "isolate",
			cpu: 0.5,
			memoryBytes: 1,
			runningSeconds: 1,
			at: 1,
		});
		expect(await flushed(429)).toEqual(["/v1/metrics sbx_a"]);
		expect(await flushed(200)).toEqual(["/v1/metrics sbx_a"]);

		happened("evt_c");
		expect(await flushed(400)).toEqual(["/v1/logs evt_c"]);
		expect(await flushed()).toEqual([]);
	});

	it("never drops a new event for one to be sent again, whatever their times and whoever has most", async () => {
		const store = createMemoryStore();
		const ids = Array.from({ length: 1 + MAX_QUEUED_TOTAL / MAX_QUEUED_PER_ACCOUNT }, (_, i) => `acc_${i}`);
		for (const id of ids) {
			const endpoint = `https://${id.replace("_", "-")}.example`;
			const common = { headerNames: [], headers: {}, signals: ["logs" as const], updatedAt: 0 };
			await takeExport(store, { ...common, id, accountId: id, endpoint });
		}
		/** Each account's events, by when it was sent them. */
		let sent = new Map<string, string[]>();
		let answer = Promise.resolve(200);
		const exporter = createTelemetryExporter({
			store,
			fetch: async (input, init) => {
				const names = [...String(init?.body).matchAll(/"((?:old|new)_\d+)"/g)].map(([, name]) => name ?? "");
				sent.set(new URL(String(input)).hostname.replace("-", "_").replace(".example", ""), names);
				return new Response("{}", { status: await answer });
			},
		});
		const happened = (accountId: string, name: string, count: number, createdAt: number) => {
			for (let i = 0; i < count; i++)
				exporter.record({ event: { ...event, id: `${name}_${i}`, accountId, createdAt } });
		};
		/** What is sent after a flush that `failing` had events in, while whose requests were out `meanwhile` went on. */
		const afterFailing = async (failing: readonly string[], each: number, meanwhile: () => void) => {
			for (const id of failing) happened(id, "old", each, 100);
			sent = new Map();
			let fail: (status: number) => void = () => undefined;
			answer = new Promise((resolve) => {
				fail = resolve;
			});
			const flushing = exporter.flush();
			await vi.waitFor(() => expect(sent.size).toBe(failing.length));
			meanwhile();
			fail(503);
			await flushing;
			answer = Promise.resolve(200);
			sent = new Map();
			await exporter.flush();
			return sent;
		};
		const numbered = (name: string, from: number, to: number) =>
			Array.from({ length: to - from }, (_, i) => `${name}_${from + i}`);

		// An account's own queue full: one new event of the same time, and one of an earlier time.
		for (const createdAt of [100, 50]) {
			const after = await afterFailing(["acc_0"], MAX_QUEUED_PER_ACCOUNT, () => happened("acc_0", "new", 1, createdAt));
			expect(after.get("acc_0")).toEqual([...numbered("old", 1, MAX_QUEUED_PER_ACCOUNT), "new_0"]);
		}
		// All queues full of new events: none goes, and nothing is sent again.
		const [failing = "", ...others] = ids;
		const full = await afterFailing([failing], 10, () => {
			for (const id of others) happened(id, "new", MAX_QUEUED_PER_ACCOUNT, 50);
		});
		expect(full.get(failing)).toBeUndefined();
		for (const id of others) expect(full.get(id)).toEqual(numbered("new", 0, MAX_QUEUED_PER_ACCOUNT));
		// Room for some: those that failed share it, their newest, whatever each had.
		const shared = await afterFailing([failing, "acc_1", "acc_2"], 300, () => {
			for (const id of others.slice(2)) happened(id, "new", MAX_QUEUED_PER_ACCOUNT, 50);
			happened("acc_2", "new", MAX_QUEUED_PER_ACCOUNT, 50);
			happened("acc_1", "new", 800, 50);
		});
		expect(shared.get(failing)).toEqual(numbered("old", 200, 300));
		expect(shared.get("acc_1")).toEqual([...numbered("old", 200, 300), ...numbered("new", 0, 800)]);
		expect(shared.get("acc_2")).toEqual(numbered("new", 0, MAX_QUEUED_PER_ACCOUNT));
	});

	it("sends all of a busy account's readings, some at a time, and again from where a collector stopped taking them", async () => {
		const store = createMemoryStore();
		const taking = { id: "acc_1", accountId: "acc_1", headerNames: [], headers: {}, updatedAt: 0 };
		await takeExport(store, { ...taking, endpoint: "https://collector.example", signals: ["metrics"] });
		let fresh = 0;
		const answers: number[] = [];
		const sizes: number[] = [];
		const points: number[] = [];
		const exporter = createTelemetryExporter({
			store,
			fetch: async (_, init) => {
				const { resourceMetrics } = JSON.parse(String(init?.body)) as {
					resourceMetrics: { scopeMetrics: { metrics: MetricShape[] }[] }[];
				};
				const cpu = resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.gauge?.dataPoints ?? [];
				sizes.push(cpu.length);
				const status = answers.shift() ?? 200;
				if (status === 200) points.push(...cpu.map(({ asDouble }) => asDouble ?? -1));
				return new Response("{}", { status });
			},
			collect: async () =>
				Array.from({ length: 2_500 }, () => ({
					accountId: "acc_1",
					sandboxId: "sbx_a",
					sandboxType: "isolate" as const,
					cpu: fresh++,
					memoryBytes: 1,
					runningSeconds: 1,
					at: 1,
				})),
		});
		answers.push(200, 503);
		await exporter.flush();
		expect(sizes).toEqual([1_000, 1_000]);
		expect((await store.telemetry.get("acc_1"))?.lastExport).toMatchObject({ ok: false, status: 503 });
		await exporter.flush();
		expect(sizes).toEqual([1_000, 1_000, 1_000, 1_000, 1_000, 1_000]);
		// Each once, in order.
		expect(points).toEqual(Array.from({ length: 5_000 }, (_, i) => i));
	});

	it("keeps every account's newest readings while no collector answers, however they come and whoever fails first", async () => {
		const store = createMemoryStore();
		const busy = ["acc_1", "acc_2", "acc_3", "acc_4", "acc_5", "acc_6"];
		for (const accountId of [...busy, "acc_quiet"]) {
			await takeExport(store, {
				id: accountId,
				accountId,
				endpoint: `https://${accountId.replace("_", "-")}.example`,
				headerNames: [],
				headers: {},
				signals: ["metrics"],
				updatedAt: 0,
			});
		}
		let up = false;
		const got = new Map<string, number[]>();
		const reading = (accountId: string, sandbox: number, at: number) => ({
			accountId,
			sandboxId: `sbx_${sandbox}`,
			sandboxType: "isolate" as const,
			cpu: at,
			memoryBytes: 1,
			runningSeconds: 1,
			at,
		});
		let fresh = [
			// A sandbox's all together, as they are collected: 1,200 sandboxes', 10 each.
			...busy.flatMap((accountId) =>
				Array.from({ length: 12_000 }, (_, i) => reading(accountId, Math.floor(i / 10), i % 10)),
			),
			...Array.from({ length: 5 }, (_, i) => reading("acc_quiet", 0, i)),
		];
		const exporter = createTelemetryExporter({
			store,
			fetch: async (input, init) => {
				const host = new URL(String(input)).hostname;
				// The quiet account's fails last.
				if (!up && host.startsWith("acc-quiet")) await new Promise((resolve) => setTimeout(resolve, 20));
				if (!up) return new Response("{}", { status: 503 });
				const body = JSON.parse(String(init?.body)) as {
					resourceMetrics: { scopeMetrics: { metrics: MetricShape[] }[] }[];
				};
				const points = body.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0]?.gauge?.dataPoints ?? [];
				got.set(host, [...(got.get(host) ?? []), ...points.map(({ asDouble }) => asDouble ?? -1)]);
				return new Response("{}", { status: 200 });
			},
			collect: async () => {
				const taken = fresh;
				fresh = [];
				return taken;
			},
		});
		await exporter.flush();
		up = true;
		await exporter.flush();
		expect(got.get("acc-quiet.example")).toEqual([0, 1, 2, 3, 4]);
		const lengths = busy.map((id) => got.get(`${id.replace("_", "-")}.example`)?.length ?? 0);
		// All the room there is, shared evenly.
		expect(lengths.reduce((sum, length) => sum + length, 5)).toBe(50_000);
		expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThanOrEqual(1);
		// The oldest of every sandbox went, none of the newest: 8,332 or 8,333 of the 12,000, 1,200 to a time.
		const kept = got.get("acc-1.example") ?? [];
		expect(kept.filter((at) => at >= 4)).toHaveLength(6 * 1_200);
		expect(Math.min(...kept)).toBe(3);
	});

	it("sends an account's readings once, in order and one request at a time to a collector slower than the interval, and others' meanwhile", async () => {
		const store = createMemoryStore();
		for (const accountId of ["acc_slow", "acc_fast"]) {
			await takeExport(store, {
				id: accountId,
				accountId,
				endpoint: `https://${accountId.replace("_", "-")}.example`,
				headerNames: [],
				headers: {},
				signals: ["metrics"],
				updatedAt: 0,
			});
		}
		let clock = 0;
		let collectedUntil = 0;
		let atOnce = 0;
		let most = 0;
		const got = new Map<string, number[]>([
			["acc-slow.example", []],
			["acc-fast.example", []],
		]);
		/** What the slow collector answers, once it does. */
		let answer: ((status: number) => void) | undefined;
		const exporter = createTelemetryExporter({
			store,
			fetch: async (input, init) => {
				const { hostname } = new URL(String(input));
				const times = [...String(init?.body).matchAll(/"asDouble":(\d+),/g)].map(([, at]) => Number(at));
				let status = 200;
				if (hostname === "acc-slow.example") {
					atOnce += 1;
					most = Math.max(most, atOnce);
					status = await new Promise<number>((resolve) => {
						answer = resolve;
					});
					atOnce -= 1;
				}
				// Each reading comes as its CPU and as its running time.
				if (status === 200) got.get(hostname)?.push(...new Set(times));
				return new Response("{}", { status });
			},
			// As the service's: from where the last read ended, a store's round trip away.
			collect: async () => {
				const from = collectedUntil;
				const until = clock;
				await new Promise((resolve) => setTimeout(resolve, 1));
				collectedUntil = until;
				return ["acc_slow", "acc_fast"].flatMap((accountId) =>
					Array.from({ length: until - from }, (_, i) => ({
						accountId,
						sandboxId: "sbx_a",
						sandboxType: "isolate" as const,
						cpu: from + i + 1,
						memoryBytes: 1,
						runningSeconds: from + i + 1,
						at: from + i + 1,
					})),
				);
			},
		});
		const answered = async (status: number) => {
			await vi.waitFor(() => expect(answer).toBeDefined());
			answer?.(status);
			answer = undefined;
		};

		clock = 1;
		const first = exporter.flush();
		const beside = exporter.flush();
		await vi.waitFor(() => expect(answer).toBeDefined());
		// Two more come round while the slow one has the first.
		for (clock = 2; clock <= 3; clock += 1) await exporter.flush();
		clock = 3;
		expect(got.get("acc-fast.example")).toEqual([1, 2, 3]);
		await answered(503);
		await Promise.all([first, beside]);
		const last = exporter.flush();
		await answered(200);
		await last;
		expect(got.get("acc-slow.example")).toEqual([1, 2, 3]);
		expect(got.get("acc-fast.example")).toEqual([1, 2, 3]);
		expect(most).toBe(1);
	});

	it("never drops an exporting account's event for those of accounts that export nothing, or for one to be sent again", async () => {
		const store = createMemoryStore();
		const others = Array.from({ length: MAX_QUEUED_TOTAL / MAX_QUEUED_PER_ACCOUNT - 1 }, (_, i) => `acc_${i}`);
		for (const accountId of ["acc_down", "acc_new", ...others]) {
			await takeExport(store, {
				id: accountId,
				accountId,
				endpoint: `https://${accountId.replace("_", "-")}.example`,
				headerNames: [],
				headers: {},
				signals: ["logs"],
				updatedAt: 0,
			});
		}
		let up = false;
		const got = new Map<string, number>();
		const exporter = createTelemetryExporter({
			store,
			fetch: async (input, init) => {
				if (!up) return new Response("{}", { status: 503 });
				got.set(new URL(String(input)).hostname, String(init?.body).match(/"timeUnixNano"/g)?.length ?? 0);
				return new Response("{}", { status: 200 });
			},
		});
		const happened = (accountId: string, count: number) => {
			for (let i = 0; i < count; i++) exporter.record({ event: { ...event, id: `evt_${i}`, accountId } });
		};
		await exporter.flush();
		happened("acc_down", 500);
		await exporter.flush();
		// Room for 500 more: the others' new events, each queue longer than what is to be sent again.
		for (const accountId of others) happened(accountId, MAX_QUEUED_PER_ACCOUNT);
		for (let i = 0; i < MAX_QUEUED_TOTAL; i++) happened(`acc_none_${i % 20}`, 1);
		happened("acc_new", 600);
		up = true;
		await exporter.flush();
		for (const accountId of others) {
			expect(got.get(`${accountId.replace("_", "-")}.example`)).toBe(MAX_QUEUED_PER_ACCOUNT);
		}
		expect(got.get("acc-new.example")).toBe(600);
		expect(got.get("acc-down.example")).toBe(400);
	});

	it("sends nothing more to an export removed or changed since the flush began", async () => {
		const store = createMemoryStore();
		const taking = { id: "acc_1", accountId: "acc_1", headerNames: [], headers: {}, updatedAt: 0 };
		const { sent, fakeFetch } = fakeCollector(200);
		let meanwhile: () => Promise<unknown> = async () => undefined;
		const exporter = createTelemetryExporter({
			store,
			fetch: fakeFetch,
			collect: async () => {
				await meanwhile();
				return [];
			},
		});
		const flushedWith = async (change: () => Promise<unknown>) => {
			await takeExport(store, { ...taking, endpoint: "https://old.example", signals: ["logs"] });
			exporter.record({ event: { ...event, accountId: "acc_1" } });
			meanwhile = change;
			sent.length = 0;
			await exporter.flush();
			return sent.map(({ url }) => url);
		};
		expect(await flushedWith(async () => undefined)).toEqual(["https://old.example/v1/logs"]);
		expect(await flushedWith(() => store.telemetry.delete("acc_1"))).toEqual([]);
		expect(
			await flushedWith(() => takeExport(store, { ...taking, endpoint: "https://new.example", signals: ["logs"] })),
		).toEqual(["https://new.example/v1/logs"]);
		expect(
			await flushedWith(() => takeExport(store, { ...taking, endpoint: "https://new.example", signals: ["metrics"] })),
		).toEqual([]);
	});

	it("still exports other accounts when one account's store update fails during flush", async () => {
		const base = createMemoryStore();
		for (const [id, endpoint] of [
			["acc_bad", "https://bad.example"],
			["acc_good", "https://good.example"],
		] as const) {
			await takeExport(base, {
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

	it("writes lastExport once per account flush when both logs and metrics are exported", async () => {
		const database = await nodeSqliteDatabase.open();
		try {
			await migrateComputeStore(database.driver);
			const queries: { readonly sql: string; readonly params: readonly SqlValue[] }[] = [];
			const driver: SqlDriver = {
				...database.driver,
				query(sql, params = []) {
					queries.push({ sql, params });
					return database.driver.query(sql, params);
				},
			};
			const store = createSqlComputeStore(driver);
			await takeExport(store, {
				id: "acc_1",
				accountId: "acc_1",
				endpoint: "https://otel.example",
				headerNames: [],
				headers: {},
				signals: ["logs", "metrics"],
				updatedAt: 0,
			});
			const sample: TelemetryUsageSample = {
				accountId: "acc_1",
				sandboxId: "sbx_1",
				sandboxType: "microvm",
				cpu: 0.5,
				memoryBytes: 2048,
				runningSeconds: 60,
				at: 1_700_000_060_000,
				startedAt: 1_700_000_000_000,
			};
			const { sent, fakeFetch } = fakeCollector(200);
			const exporter = createTelemetryExporter({
				store,
				fetch: fakeFetch,
				now: () => 123,
				collect: async () => [sample],
			});
			exporter.record({ event, sandboxType: "microvm" });

			queries.length = 0;
			await exporter.flush();

			expect(sent.map((request) => request.url)).toEqual([
				"https://otel.example/v1/logs",
				"https://otel.example/v1/metrics",
			]);
			const telemetryUpdates = queries.filter(
				({ sql, params }) => sql.startsWith("UPDATE compute_api_records") && params.includes("telemetry"),
			);
			expect(telemetryUpdates).toHaveLength(1);
			expect((await store.telemetry.get("acc_1"))?.lastExport).toEqual({ at: 123, ok: true, status: 200 });
		} finally {
			await database.close();
		}
	});
});
