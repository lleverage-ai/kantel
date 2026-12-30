/**
 * Statement- and row-read budgets for hot compute plane routes and periodic passes over a counting `SqlDriver`.
 *
 * The hosted gateway runs inside a 128 MB Durable Object, so hot routes must stay O(page) or O(active) even when the
 * database holds a large accumulated history of deleted sandboxes, exited commands with big outputs, snapshots, events,
 * webhook deliveries, egress entries, expired file URLs and expired device logins. Each budget below is far below the
 * seeded history size so any regression back to an unbounded collection read fails immediately.
 */
import { createKantelClient } from "@kantel/api/sdk";
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase, pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryBundleStore } from "../src/bundles.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import type {
	StoredCommand,
	StoredDelivery,
	StoredDeviceLogin,
	StoredEgressEntry,
	StoredEvent,
	StoredFileUrl,
	StoredSample,
	StoredSandbox,
	StoredSnapshot,
} from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { TEMPLATE_RECONCILE_SAFETY_MS } from "../src/templates.ts";
import { ROLLUP_MS, USAGE_INTERVAL_MS } from "../src/usage-series.ts";
import { createWebhookDispatcher, newWebhookSecret } from "../src/webhooks.ts";

interface ReadStats {
	readonly statements: number;
	readonly rowsRead: number;
	readonly bytesRead: number;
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
	};
	return {
		driver,
		reset() {
			statements = 0;
			rowsRead = 0;
			bytesRead = 0;
		},
		stats: (): ReadStats => ({ statements, rowsRead, bytesRead }),
	};
}

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("hot route statement and row read budgets", { timeout: 60_000 }, () => {
	it("keeps command get, lists, sandbox lifecycle, device login, file URLs, webhooks and sweep within budget despite large history", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);

		const counter = countingDriver(database.driver);
		const store = createSqlComputeStore(counter.driver);
		let clock = NOW;
		const api: ComputeApi = createComputeApi({
			// Its readings are taken on a timer, whose reads would count as whichever call they fell in.
			backend: { ...createStubBackend(), usageReports: undefined },
			store,
			mounts: { bundles: createMemoryBundleStore() },
			now: () => clock,
			authenticatePerson: async () => ({
				userId: "usr_tom",
				name: "Tom",
				email: "tom@example.test",
				superAdmin: true,
			}),
		});
		cleanups.push(() => api.close());

		const client = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tok",
			fetch: async (input, init) =>
				(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});

		// Seed realistic live entities + a large accumulated history that dwarfs every budget below.
		const liveBox = await client.createSandbox({ wait: true });
		const accountId = liveBox.accountId;
		const tempBox = await client.createSandbox({ wait: true });
		await client.deleteSandbox(tempBox.id);
		const deletedProto = (await store.sandboxes.get(tempBox.id)) as StoredSandbox;

		// 400 deleted sandboxes
		for (let i = 0; i < 400; i++) {
			await store.sandboxes.put({ ...deletedProto, id: `sbx_deleted_${i}` });
		}
		// 200 exited commands with 64 KiB output each (~12.8 MiB total) + 1 target command
		const bigOut = "x".repeat(64 * 1024);
		for (let i = 0; i < 200; i++) {
			const cmd: StoredCommand = {
				id: `cmd_old_${i}`,
				sandboxId: liveBox.id,
				accountId,
				command: `echo ${i}`,
				cwd: "/",
				state: "exited",
				exitCode: 0,
				stdout: bigOut,
				stderr: "",
				truncated: false,
				startedAt: NOW - 10_000 + i,
				endedAt: NOW - 9_900 + i,
				durationMs: 100,
			};
			await store.commands.put(cmd);
		}
		const targetCmd: StoredCommand = {
			id: "cmd_target",
			sandboxId: liveBox.id,
			accountId,
			command: "echo ok",
			cwd: "/",
			state: "exited",
			exitCode: 0,
			stdout: "ok\n",
			stderr: "",
			truncated: false,
			startedAt: NOW - 100,
			endedAt: NOW - 50,
			durationMs: 50,
		};
		await store.commands.put(targetCmd);

		// 300 snapshots (saved + automatic)
		for (let i = 0; i < 300; i++) {
			const snap: StoredSnapshot = {
				id: `snp_hist_${i}`,
				accountId,
				kind: i % 3 === 0 ? "saved" : "automatic",
				name: i % 3 === 0 ? `snap-${i}` : undefined,
				sandboxId: `sbx_deleted_${i}`,
				sandboxType: "microvm",
				state: "ready",
				createdAt: NOW - 100_000 + i,
				memory: false,
			};
			await store.snapshots.put(snap);
		}

		// 500 events
		for (let i = 0; i < 500; i++) {
			const evt: StoredEvent = {
				id: `evt_hist_${i}`,
				type: "sandbox.running",
				accountId,
				sandboxId: liveBox.id,
				createdAt: NOW - 500_000 + i * 1000,
				data: { state: "running" },
			};
			await store.events.put(evt);
		}

		// 1 enabled webhook with 500 finished deliveries + 1 due pending delivery
		await store.webhooks.put({
			id: "whk_main",
			accountId,
			name: "main",
			url: "https://hooks.example.test/in",
			events: ["sandbox.running"],
			enabled: true,
			createdAt: NOW - 10_000,
			secret: newWebhookSecret(),
			consecutiveFailures: 0,
		});
		for (let i = 0; i < 500; i++) {
			const dlv: StoredDelivery = {
				id: `dlv_hist_${i}`,
				webhookId: "whk_main",
				accountId,
				eventId: `evt_hist_${i}`,
				eventType: "sandbox.running",
				state: "delivered",
				attempts: 1,
				createdAt: NOW - 500_000 + i * 1000,
				body: "{}",
				history: [],
			};
			await store.deliveries.put(dlv);
		}
		await store.deliveries.put({
			id: "dlv_due",
			webhookId: "whk_main",
			accountId,
			eventId: "evt_due",
			eventType: "sandbox.running",
			state: "pending",
			attempts: 0,
			nextAttemptAt: NOW,
			createdAt: NOW,
			body: "{}",
			history: [],
		});

		// 500 expired device logins + 1 live pending
		for (let i = 0; i < 500; i++) {
			const dl: StoredDeviceLogin = {
				id: `dev_exp_${i}`,
				userCode: `EXP0-${String(i).padStart(4, "0")}`,
				clientName: "cli",
				state: "pending",
				createdAt: NOW - 3_600_000,
				expiresAt: NOW - 60_000,
			};
			await store.deviceLogins.put(dl);
		}
		await store.deviceLogins.put({
			id: "dev_live",
			userCode: "LIVE-0001",
			clientName: "cli",
			state: "pending",
			createdAt: NOW - 1_000,
			expiresAt: NOW + 600_000,
		});

		// 500 expired file URLs
		for (let i = 0; i < 500; i++) {
			const fu: StoredFileUrl = {
				id: `fu_exp_${i}`,
				sandboxId: liveBox.id,
				accountId,
				path: `/tmp/${i}.txt`,
				method: "GET",
				createdAt: NOW - 3_600_000,
				expiresAt: NOW - 60_000,
				grantee: "user:usr_tom",
			};
			await store.fileUrls.put(fu);
		}

		// 500 egress rows on deleted sandboxes
		for (let i = 0; i < 500; i++) {
			const egr: StoredEgressEntry = {
				id: `egr_old_${i}`,
				sandboxId: `sbx_deleted_${i % 400}`,
				accountId,
				at: NOW - 10 * 86_400_000,
				method: "CONNECT",
				host: "example.test",
				port: 443,
				decision: "allowed",
				swapped: [],
				inspected: false,
				bytesUp: 0,
				bytesDown: 0,
			};
			await store.egress.put(egr);
		}

		// 1. Command get: O(1) lookup, never touches the 200 other commands' outputs.
		counter.reset();
		const got = await client.getCommand(liveBox.id, targetCmd.id);
		expect(got.id).toBe(targetCmd.id);
		const cmdGetStats = counter.stats();
		expect(cmdGetStats.statements, `getCommand stats: ${JSON.stringify(cmdGetStats)}`).toBeLessThanOrEqual(15);
		expect(cmdGetStats.rowsRead, `getCommand stats: ${JSON.stringify(cmdGetStats)}`).toBeLessThanOrEqual(15);
		expect(cmdGetStats.bytesRead, `getCommand stats: ${JSON.stringify(cmdGetStats)}`).toBeLessThan(64 * 1024);

		// 2. Sandbox list: never reads the 400 deleted sandboxes.
		counter.reset();
		const boxes = await client.listSandboxes();
		expect(boxes.items.map((b) => b.id)).toEqual([liveBox.id]);
		const listBoxesStats = counter.stats();
		expect(listBoxesStats.statements, `listSandboxes stats: ${JSON.stringify(listBoxesStats)}`).toBeLessThanOrEqual(50);
		expect(listBoxesStats.rowsRead, `listSandboxes stats: ${JSON.stringify(listBoxesStats)}`).toBeLessThanOrEqual(50);
		expect(listBoxesStats.bytesRead, `listSandboxes stats: ${JSON.stringify(listBoxesStats)}`).toBeLessThan(64 * 1024);

		// 3. Events list (page of 20): pages newest-first, never reads all 500 events.
		counter.reset();
		const eventsPage = await client.listEvents({ limit: 20 });
		expect(eventsPage.items).toHaveLength(20);
		const listEventsStats = counter.stats();
		expect(listEventsStats.statements, `listEvents stats: ${JSON.stringify(listEventsStats)}`).toBeLessThanOrEqual(20);
		expect(listEventsStats.rowsRead, `listEvents stats: ${JSON.stringify(listEventsStats)}`).toBeLessThanOrEqual(250);

		// 4. Start device login: prunes a bounded batch (<= 100) and counts pending via covering index.
		counter.reset();
		const devRes = await api.fetch(
			new Request("http://compute.test/v1/auth/device", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ clientName: "cli" }),
			}),
		);
		expect(devRes?.ok).toBe(true);
		const devStats = counter.stats();
		expect(devStats.statements, `startDeviceLogin stats: ${JSON.stringify(devStats)}`).toBeLessThanOrEqual(10);
		expect(devStats.rowsRead, `startDeviceLogin stats: ${JSON.stringify(devStats)}`).toBeLessThanOrEqual(110);
		expect(devStats.bytesRead, `startDeviceLogin stats: ${JSON.stringify(devStats)}`).toBeLessThan(8 * 1024);

		// 5. Mint signed file URL + background sweep: prunes a bounded batch (<= 100) in SQL.
		counter.reset();
		await client.createDownloadUrl(liveBox.id, { path: "/tmp/a.txt" });
		let prev = -1;
		while (counter.stats().statements !== prev) {
			prev = counter.stats().statements;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		const fileStats = counter.stats();
		expect(fileStats.statements, `createDownloadUrl stats: ${JSON.stringify(fileStats)}`).toBeLessThanOrEqual(20);
		expect(fileStats.rowsRead, `createDownloadUrl stats: ${JSON.stringify(fileStats)}`).toBeLessThanOrEqual(120);
		expect(fileStats.bytesRead, `createDownloadUrl stats: ${JSON.stringify(fileStats)}`).toBeLessThan(32 * 1024);

		// 6. Stop sandbox: seeks running commands via (sandboxId, state), never loads the 200 exited commands.
		counter.reset();
		await client.stopSandbox(liveBox.id, { wait: true });
		const stopStats = counter.stats();
		expect(stopStats.statements, `stopSandbox stats: ${JSON.stringify(stopStats)}`).toBeLessThanOrEqual(35);
		expect(stopStats.rowsRead, `stopSandbox stats: ${JSON.stringify(stopStats)}`).toBeLessThanOrEqual(35);
		expect(stopStats.bytesRead, `stopSandbox stats: ${JSON.stringify(stopStats)}`).toBeLessThan(64 * 1024);

		// 7. Webhook drain: reads only pending deliveries, never the 500 delivered ones.
		const dispatcher = createWebhookDispatcher({
			store,
			now: () => clock,
			fetch: async () => new Response("", { status: 200 }),
		});
		counter.reset();
		await dispatcher.drain();
		const webhookStats = counter.stats();
		expect(webhookStats.statements, `webhook drain stats: ${JSON.stringify(webhookStats)}`).toBeLessThanOrEqual(20);
		expect(webhookStats.rowsRead, `webhook drain stats: ${JSON.stringify(webhookStats)}`).toBeLessThanOrEqual(20);

		// 8. Delete webhook with 500 deliveries: bounded SQL batches, zero delivery JSON bytes loaded.
		counter.reset();
		await client.deleteWebhook("whk_main");
		const delWhStats = counter.stats();
		expect(delWhStats.statements, `deleteWebhook stats: ${JSON.stringify(delWhStats)}`).toBeLessThanOrEqual(20);
		expect(delWhStats.bytesRead, `deleteWebhook stats: ${JSON.stringify(delWhStats)}`).toBeLessThan(16 * 1024);

		// 9. Sweep: bounded statements and rows (never loads the 400 deleted sandboxes, 200 exited commands, or 500 events).
		clock += 1_000;
		counter.reset();
		await api.service.sweep();
		const sweepStats = counter.stats();
		expect(sweepStats.statements, `sweep stats: ${JSON.stringify(sweepStats)}`).toBeLessThanOrEqual(60);
		// 500 of them the IDs alone of one page of the egress log, looked over for what may go.
		expect(sweepStats.rowsRead, `sweep stats: ${JSON.stringify(sweepStats)}`).toBeLessThanOrEqual(800);
		expect(sweepStats.bytesRead, `sweep stats: ${JSON.stringify(sweepStats)}`).toBeLessThan(512 * 1024);
	});

	it("pages sandboxes via listNewest through watchSandboxes during account teardown", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const sql = createSqlComputeStore(database.driver);
		let unboundedAccountListCalls = 0;
		let listNewestCalls = 0;
		const wrapped = {
			...sql,
			sandboxes: {
				...sql.sandboxes,
				list: (where?: Partial<StoredSandbox>, anyOf?: Parameters<typeof sql.sandboxes.list>[1]) => {
					if (where?.accountId !== undefined && anyOf === undefined) unboundedAccountListCalls++;
					return sql.sandboxes.list(where, anyOf);
				},
				listNewest: (
					where?: Partial<StoredSandbox>,
					opts?: { readonly limit: number; readonly beforeSeq?: number },
				) => {
					listNewestCalls++;
					return sql.sandboxes.listNewest(where, opts ?? { limit: 100 });
				},
			},
		};
		const api = createComputeApi({
			backend: createStubBackend(),
			store: wrapped,
			now: () => NOW,
			authenticatePerson: async () => ({
				userId: "usr_paged",
				name: "Paged",
				email: "paged@example.test",
				superAdmin: false,
			}),
		});
		cleanups.push(() => api.close());
		const client = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tok",
			fetch: async (input, init) =>
				(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});
		const box = await client.createSandbox({ wait: true });
		await client.deleteSandbox(box.id);
		const proto = (await sql.sandboxes.get(box.id)) as StoredSandbox;
		// Seed 130 deleted sandboxes so teardown must span multiple 100-row pages.
		for (let i = 0; i < 130; i++) {
			await sql.sandboxes.put({ ...proto, id: `sbx_page_${i}` });
		}
		unboundedAccountListCalls = 0;
		listNewestCalls = 0;
		await client.deleteCaller();
		expect(unboundedAccountListCalls).toBe(0);
		expect(listNewestCalls).toBeGreaterThanOrEqual(2);
		expect(await sql.sandboxes.list({ accountId: box.accountId })).toEqual([]);
	});

	it("deletes NUL-bearing rows directly in Postgres SQL and propagates row-delete failures in cast fallbacks", {
		timeout: pgliteDatabase.testTimeoutMs,
	}, async () => {
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);

		let singleDeletes = 0;
		let forceCastErrorOnce = false;
		let failNextSingleDelete = false;
		const flakyDriver: SqlDriver = {
			dialect: database.driver.dialect,
			async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
				if (forceCastErrorOnce && sql.startsWith("DELETE FROM compute_api_records") && sql.includes("id IN (")) {
					forceCastErrorOnce = false;
					throw Object.assign(new Error("unsupported Unicode escape sequence"), { code: "22P05" });
				}
				if (sql.startsWith("DELETE FROM compute_api_records WHERE kind = ? AND id = ?")) {
					singleDeletes++;
					if (failNextSingleDelete) {
						failNextSingleDelete = false;
						throw new Error("simulated transient delete failure");
					}
				}
				return database.driver.query<Row>(sql, params);
			},
			batch: (stmts) => database.driver.batch(stmts),
		};
		const store = createSqlComputeStore(flakyDriver);

		// 1. Commands containing an escaped NUL delete directly in SQL via compute_api_jsonb (no fallback scan).
		await store.commands.put({
			id: "cmd_nul_1",
			sandboxId: "sbx_a",
			accountId: "acc_a",
			command: "bin",
			cwd: "/",
			state: "exited",
			stdout: "a\u0000b",
			stderr: "",
			truncated: false,
			startedAt: NOW,
		});
		await store.commands.put({
			id: "cmd_nul_2",
			sandboxId: "sbx_a",
			accountId: "acc_a",
			command: "bin",
			cwd: "/",
			state: "exited",
			stdout: "c",
			stderr: "",
			truncated: false,
			startedAt: NOW + 1,
		});
		await store.commands.put({
			id: "cmd_other",
			sandboxId: "sbx_b",
			accountId: "acc_b",
			command: "keep",
			cwd: "/",
			state: "exited",
			stdout: "ok",
			stderr: "",
			truncated: false,
			startedAt: NOW,
		});
		// Direct path handles NUL rows without falling back to per-row deletes; if a cast error still forces fallback,
		// a transient row-delete error propagates and retry cleans up cleanly.
		forceCastErrorOnce = true;
		failNextSingleDelete = true;
		await expect(store.deleteCommandsForSandbox("sbx_a", 200)).rejects.toThrow("simulated transient delete failure");
		singleDeletes = 0;
		expect(await store.deleteCommandsForSandbox("sbx_a", 200)).toBe(2);
		expect(singleDeletes).toBe(0);
		expect((await store.commands.list()).map((c) => c.id)).toEqual(["cmd_other"]);

		// 2. Deliveries containing an escaped NUL delete directly in SQL in deleteDeliveriesForWebhook & deleteAccountHistory.
		await store.deliveries.put({
			id: "dlv_nul_1",
			webhookId: "whk_a",
			accountId: "acc_a",
			eventId: "evt_1",
			eventType: "sandbox.created",
			state: "delivered",
			attempts: 1,
			createdAt: NOW,
			body: "a\u0000b",
			history: [],
		});
		await store.deliveries.put({
			id: "dlv_nul_2",
			webhookId: "whk_b",
			accountId: "acc_a",
			eventId: "evt_2",
			eventType: "sandbox.created",
			state: "delivered",
			attempts: 1,
			createdAt: NOW,
			body: "c\u0000d",
			history: [],
		});
		await store.deliveries.put({
			id: "dlv_other",
			webhookId: "whk_other",
			accountId: "acc_b",
			eventId: "evt_3",
			eventType: "sandbox.created",
			state: "delivered",
			attempts: 1,
			createdAt: NOW,
			body: "ok",
			history: [],
		});
		forceCastErrorOnce = true;
		failNextSingleDelete = true;
		await expect(store.deleteDeliveriesForWebhook("whk_a", 200)).rejects.toThrow("simulated transient delete failure");
		singleDeletes = 0;
		expect(await store.deleteDeliveriesForWebhook("whk_a", 200)).toBe(1);
		expect(singleDeletes).toBe(0);
		forceCastErrorOnce = true;
		failNextSingleDelete = true;
		await expect(store.deleteAccountHistory("deliveries", "acc_a", 200)).rejects.toThrow(
			"simulated transient delete failure",
		);
		singleDeletes = 0;
		expect(await store.deleteAccountHistory("deliveries", "acc_a", 200)).toBe(1);
		expect(singleDeletes).toBe(0);
		expect((await store.deliveries.list()).map((d) => d.id)).toEqual(["dlv_other"]);
	});

	it("keeps usage ticks, sandbox creates, separated samples (with legacy merge) and steady-state template sweeps within SQLite budgets", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);

		let statements = 0;
		let writes = 0;
		let rowsRead = 0;
		let bytesRead = 0;
		let bytesWritten = 0;
		const observed: string[] = [];
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			async query<Row extends SqlRow = SqlRow>(sql: string, params: readonly SqlValue[] = []): Promise<Row[]> {
				statements++;
				observed.push(sql);
				if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) {
					writes++;
					for (const p of params) if (typeof p === "string") bytesWritten += p.length;
				}
				const rows = await database.driver.query<Row>(sql, params);
				rowsRead += rows.length;
				for (const row of rows) {
					for (const v of Object.values(row)) if (typeof v === "string") bytesRead += v.length;
				}
				return rows;
			},
			async batch(stmts) {
				statements += stmts.length;
				for (const s of stmts) {
					observed.push(s.sql);
					if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(s.sql)) {
						writes++;
						for (const p of s.params ?? []) if (typeof p === "string") bytesWritten += p.length;
					}
				}
				return database.driver.batch(stmts);
			},
		};
		const reset = () => {
			statements = 0;
			writes = 0;
			rowsRead = 0;
			bytesRead = 0;
			bytesWritten = 0;
			observed.splice(0);
		};

		const store = createSqlComputeStore(driver);
		let clock = NOW;
		const runtime = { hostId: STUB_HOST_ID, kernel: "6.1.102", firecracker: "1.10.1" };
		const stub = createStubBackend({ now: () => clock });
		const api: ComputeApi = createComputeApi({
			backend: {
				...stub,
				usageReports: undefined,
				templateRuntimes: async () => [{ ...runtime }],
				buildTemplate: async (spec) => ({
					hostId: spec.hostId,
					ref: `tsn_ref_${spec.snapshotId}`,
					sizeBytes: 1024,
				}),
				deleteTemplateSnapshot: async () => undefined,
			},
			store,
			templates: true,
			limits: { concurrentSandboxes: 23 },
			now: () => clock,
			authenticatePerson: async () => ({
				userId: "usr_tom",
				name: "Tom",
				email: "tom@example.test",
				superAdmin: true,
			}),
		});
		cleanups.push(() => api.close());

		const client = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tok",
			fetch: async (input, init) =>
				(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});

		// Create 20 microVMs and seed 288 5-minute samples (~45 KB each) into sandboxSamples.
		const boxes: string[] = [];
		const daySamples: StoredSample[] = Array.from({ length: 288 }, (_, i) => ({
			at: NOW - (288 - i) * ROLLUP_MS,
			cpu: 0.25,
			memoryMb: 256,
			cpuMax: 0.4,
			memoryMbMax: 300,
			diskMb: 1024,
			io: 0.05,
			readings: 60,
		}));
		for (let i = 0; i < 20; i++) {
			const created = await client.createSandbox({ type: "microvm", wait: true });
			boxes.push(created.id);
			await store.sandboxSamples.put({ id: created.id, accountId: created.accountId, samples: daySamples });
		}
		const targetId = boxes[0]!;

		// 1A: Quiet usage tick -> 0 SQL statements, 0 writes.
		reset();
		await api.service.recordUsage(STUB_HOST_ID, {
			at: clock,
			intervalMs: USAGE_INTERVAL_MS,
			run: "run_1",
			seq: 1,
			host: { cpu: 0.1, memUsedBytes: 1e9, memTotalBytes: 8e9, diskUsedBytes: 1e9, diskTotalBytes: 8e9 },
			sandboxes: [],
		});
		expect({ statements, writes, rowsRead }).toEqual({ statements: 0, writes: 0, rowsRead: 0 });

		// 1A: Busy usage tick (10 sandboxes) -> 1 covering-index SELECT, 0 writes, tiny bytes read.
		reset();
		clock += USAGE_INTERVAL_MS;
		await api.service.recordUsage(STUB_HOST_ID, {
			at: clock,
			intervalMs: USAGE_INTERVAL_MS,
			run: "run_1",
			seq: 2,
			host: { cpu: 0.2, memUsedBytes: 2e9, memTotalBytes: 8e9, diskUsedBytes: 1e9, diskTotalBytes: 8e9 },
			sandboxes: boxes.slice(0, 10).map((id) => ({
				id,
				kind: "microvm" as const,
				cpu: 0.2,
				memUsedBytes: 256 * 1024 * 1024,
				memLimitBytes: 512 * 1024 * 1024,
			})),
		});
		expect(statements).toBe(1);
		expect(writes).toBe(0);
		expect(bytesRead).toBeLessThan(4_000);
		expect(await store.usageClaims.list()).toHaveLength(0);

		// 4: updateSandbox (label edit) and listSandboxes stay slim despite 288 stored samples per sandbox.
		reset();
		await client.updateSandbox(targetId, { labels: { env: "prod" } });
		expect(bytesRead).toBeLessThan(12_000);
		expect(bytesWritten).toBeLessThan(4_000);

		reset();
		const listed = await client.listSandboxes();
		expect(listed.items).toHaveLength(20);
		expect(bytesRead).toBeLessThan(60_000);

		// 4: Rolling-upgrade merge: legacy samples inline on StoredSandbox merge cleanly with sandboxSamples.
		const legacySample: StoredSample = {
			at: NOW + ROLLUP_MS,
			cpu: 0.75,
			memoryMb: 400,
			cpuMax: 0.9,
			memoryMbMax: 450,
			readings: 60,
		};
		await store.sandboxes.update(targetId, (current) => ({ ...current, samples: [legacySample] }));
		clock = NOW + 2 * ROLLUP_MS;
		const usage = await client.getSandboxUsage(targetId, {
			since: NOW - 2 * ROLLUP_MS,
			intervalSeconds: 300,
		});
		expect(usage.points.some((point) => Math.abs(point.cpu - 0.75) < 0.01)).toBe(true);

		// 2: createSandbox reads bounded bytes (no full sandbox list) and enforces concurrentSandboxes atomically.
		reset();
		await client.createSandbox({ type: "microvm", wait: true });
		expect(bytesRead).toBeLessThan(10_000);

		// 21 active sandboxes, limit is 23 -> 5 racing creates admit exactly 2 and refuse 3.
		const raced = await Promise.allSettled(
			Array.from({ length: 5 }, () => client.createSandbox({ type: "microvm", wait: true })),
		);
		expect(raced.filter((r) => r.status === "fulfilled")).toHaveLength(2);
		expect(raced.filter((r) => r.status === "rejected")).toHaveLength(3);
		expect(await store.countActiveSandboxes(listed.items[0]!.accountId)).toBe(23);

		// 5: Steady-state template sweep reads 0 template rows, re-runs on runtime change and after safety interval.
		await client.publishTemplateBase({
			image: "kantel/sandbox",
			channel: "stable",
			digest: `sha256:${"a".repeat(64)}`,
		});
		for (let i = 0; i < 3; i++) {
			await client.createTemplate({ name: `tpl-${i}`, spec: {} });
		}
		await api.service.idle();
		await api.service.sweep();
		await api.service.idle();

		reset();
		await api.service.sweep();
		await api.service.idle();
		expect(observed.filter((sql) => sql.includes("template")).length).toBe(0);
		expect(statements).toBeLessThanOrEqual(8);

		// Runtime change triggers reconcile on the very next sweep.
		runtime.kernel = "6.1.120";
		reset();
		await api.service.sweep();
		await api.service.idle();
		expect(statements).toBeGreaterThan(8);

		// Settled again -> skipped until TEMPLATE_RECONCILE_SAFETY_MS elapses.
		await api.service.sweep();
		await api.service.idle();
		reset();
		await api.service.sweep();
		await api.service.idle();
		expect(statements).toBeLessThanOrEqual(8);

		clock += TEMPLATE_RECONCILE_SAFETY_MS + 1;
		reset();
		await api.service.sweep();
		await api.service.idle();
		expect(statements).toBeGreaterThan(8);
	});
});
