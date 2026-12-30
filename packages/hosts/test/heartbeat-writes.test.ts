// Unchanged 15 s host heartbeats keep fresh timestamps and capacity in memory rather than rewriting `compute_hosts` on
// every tick, persisting immediately on any durable capacity change and at least every `HOST_HEARTBEAT_PERSIST_MS` (60 s)
// so a restarted process still sees recently connected hosts as expected back.
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createHostsService, HOST_HEARTBEAT_PERSIST_MS } from "../src/service.ts";
import { createSqlHostStore, migrateHosts } from "../src/store.ts";
import { facts } from "./fake-host.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("heartbeat persistence", () => {
	it("skips SQL reads and writes on unchanged 15 s heartbeats while serving fresh live state, and persists on capacity changes or every 60 s", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateHosts(database.driver);

		let statements = 0;
		let writes = 0;
		let hostUpdates = 0;
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
				statements++;
				if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) {
					writes++;
					if (sql.includes("compute_hosts")) hostUpdates++;
				}
				return database.driver.query<Row>(sql, params);
			},
			async batch(stmts) {
				statements += stmts.length;
				for (const stmt of stmts) {
					if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(stmt.sql)) {
						writes++;
						if (stmt.sql.includes("compute_hosts")) hostUpdates++;
					}
				}
				return database.driver.batch(stmts);
			},
		};
		const reset = () => {
			statements = 0;
			writes = 0;
			hostUpdates = 0;
		};

		const store = createSqlHostStore(driver);
		const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
		let clock = NOW;
		const service = createHostsService({
			store,
			clock: { now: () => clock },
			publicUrl: "https://kantel.test",
			log: () => undefined,
		});
		cleanups.push(async () => service.close());

		const join = await service.createJoinToken({ name: "h1", labels: {} });
		const hostFacts = facts();
		const registered = await service.register({ token: join.token, name: "h1", facts: hostFacts });
		const conn = service.hub.accept(registered.hostId, {
			sendText: () => undefined,
			sendBinary: () => undefined,
			close: () => undefined,
		});

		const baseCapacity = {
			freeMemoryMiB: 12_000,
			freeDiskGiB: 150,
			load1: 0.1,
			running: 0,
			stopped: 0,
		};
		conn.receive(
			JSON.stringify({
				type: "hello",
				hello: {
					hostId: registered.hostId,
					credential: registered.credential,
					facts: hostFacts,
					capacity: baseCapacity,
					sandboxes: [],
				},
			}),
		);
		await expect.poll(() => service.hub.connected(registered.hostId)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 25));

		// 15 s later, unchanged capacity (with load1 jitter): 0 SQL statements, 0 writes.
		clock += 15_000;
		reset();
		conn.receive(JSON.stringify({ type: "heartbeat", heartbeat: { capacity: { ...baseCapacity, load1: 0.18 } } }));
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect({ statements, writes, hostUpdates }).toEqual({ statements: 0, writes: 0, hostUpdates: 0 });

		// Live reads on this process immediately reflect the fresher heartbeat timestamp.
		expect((await service.get(registered.hostId)).lastSeenAt).toBe(NOW + 15_000);
		expect((await service.stickyReports())[0]?.at).toBe(NOW + 15_000);
		expect((await service.objectFetch(registered.hostId, "snapshot", "snp_1", "v1")).at).toBe(NOW + 15_000);
		// Meanwhile SQL still holds the hello timestamp until the 60 s checkpoint or a real capacity change.
		expect((await store.getHost(registered.hostId))?.lastSeenAt).toBe(NOW);

		// 30 s and 45 s later, still unchanged: still 0 SQL writes.
		for (const step of [15_000, 15_000]) {
			clock += step;
			reset();
			conn.receive(JSON.stringify({ type: "heartbeat", heartbeat: { capacity: { ...baseCapacity, load1: 0.22 } } }));
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect({ statements, writes, hostUpdates }).toEqual({ statements: 0, writes: 0, hostUpdates: 0 });
		}

		// At HOST_HEARTBEAT_PERSIST_MS (60 s): persists lastSeenAt to SQLite.
		clock = NOW + HOST_HEARTBEAT_PERSIST_MS;
		reset();
		conn.receive(JSON.stringify({ type: "heartbeat", heartbeat: { capacity: baseCapacity } }));
		await expect.poll(async () => (await store.getHost(registered.hostId))?.lastSeenAt).toBe(clock);
		expect(hostUpdates).toBe(1);

		// Durable capacity change (freeMemoryMiB / running) persists immediately even 15 s after the checkpoint.
		clock += 15_000;
		reset();
		conn.receive(
			JSON.stringify({
				type: "heartbeat",
				heartbeat: { capacity: { ...baseCapacity, freeMemoryMiB: 10_000, running: 1 } },
			}),
		);
		await expect.poll(async () => (await store.getHost(registered.hostId))?.capacity?.freeMemoryMiB).toBe(10_000);
		expect(hostUpdates).toBe(1);

		// Disconnect persists lastSeenAt immediately and drops in-memory state.
		clock += 5_000;
		reset();
		conn.closed(1000, "done");
		await expect.poll(async () => (await store.getHost(registered.hostId))?.lastSeenAt).toBe(clock);
		expect(hostUpdates).toBe(1);
	});
});
