// Unchanged 15 s host heartbeats keep fresh timestamps and capacity in memory rather than rewriting `compute_hosts` on
// every tick, and are written every `HOST_HEARTBEAT_PERSIST_MS` (60 s), so a restarted process still sees recently
// connected hosts as expected back. Other replicas read the store, so with any, what they place by is written at once.
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import { HOST_HEARTBEAT_PERSIST_MS } from "../src/heartbeats.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore, createSqlHostStore, type HostStore, migrateHosts } from "../src/store.ts";
import { FakeHost, facts } from "./fake-host.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("heartbeat persistence", () => {
	it("touches no SQL but every 60 s, whatever a heartbeat says, and answers from the newest one meanwhile", async () => {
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

		// As every host sends it: its memory read afresh, so no two are the same.
		const reported = (freeMemoryMiB: number, running: number) => ({
			...baseCapacity,
			load1: clock % 7,
			freeMemoryMiB,
			running,
			memory: {
				mode: "reserved",
				state: "ok",
				totalMiB: 16_000,
				reserveMiB: 1_000,
				capacityMiB: 15_000,
				reservedMiB: 0,
				committedMiB: 0,
				guestUsedMiB: clock % 1_000,
				residentMiB: clock % 900,
				availableMiB: 14_000,
				swapUsedMiB: 0,
				pressureSome: 0,
				pressureFull: 0,
				maxRatio: 1,
				measuredAt: clock,
			},
		});
		const beat = async (freeMemoryMiB: number, running = 0) => {
			clock += 15_000;
			reset();
			conn.receive(JSON.stringify({ type: "heartbeat", heartbeat: { capacity: reported(freeMemoryMiB, running) } }));
			await new Promise((resolve) => setTimeout(resolve, 25));
		};
		await beat(11_000);
		expect({ statements, writes, hostUpdates }).toEqual({ statements: 0, writes: 0, hostUpdates: 0 });

		// Live reads on this process immediately reflect the fresher heartbeat timestamp.
		expect((await service.get(registered.hostId)).lastSeenAt).toBe(NOW + 15_000);
		expect((await service.stickyReports())[0]?.at).toBe(NOW + 15_000);
		expect((await service.objectFetch(registered.hostId, "snapshot", "snp_1", "v1")).at).toBe(NOW + 15_000);
		// Meanwhile SQL still holds the hello timestamp until the 60 s checkpoint or a real capacity change.
		expect((await store.getHost(registered.hostId))?.lastSeenAt).toBe(NOW);

		// 30 s and 45 s later, with a sandbox placed: still none, and its page here is as it just said.
		for (const freeMemory of [10_000, 9_000]) {
			await beat(freeMemory, 1);
			expect({ statements, writes, hostUpdates }).toEqual({ statements: 0, writes: 0, hostUpdates: 0 });
			expect((await service.get(registered.hostId)).memory?.measuredAt).toBe(clock);
		}

		// At HOST_HEARTBEAT_PERSIST_MS (60 s), what it says then is kept.
		await beat(8_000, 1);
		expect(clock).toBe(NOW + HOST_HEARTBEAT_PERSIST_MS);
		await expect.poll(async () => (await store.getHost(registered.hostId))?.lastSeenAt).toBe(clock);
		expect((await store.getHost(registered.hostId))?.capacity?.freeMemoryMiB).toBe(8_000);
		expect(hostUpdates).toBe(1);

		// Disconnect persists lastSeenAt immediately and drops in-memory state.
		clock += 5_000;
		reset();
		conn.closed(1000, "done");
		await expect.poll(async () => (await store.getHost(registered.hostId))?.lastSeenAt).toBe(clock);
		expect(hostUpdates).toBe(1);
	});

	it("on multi-replica ignores noise in load1, disk, and small memory/disk moves until 60 s, but writes material changes at once", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateHosts(database.driver);

		let hostUpdates = 0;
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
				if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql) && sql.includes("compute_hosts")) hostUpdates++;
				return database.driver.query<Row>(sql, params);
			},
			async batch(stmts) {
				for (const stmt of stmts) {
					if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(stmt.sql) && stmt.sql.includes("compute_hosts")) hostUpdates++;
				}
				return database.driver.batch(stmts);
			},
		};

		const store = createSqlHostStore(driver);
		const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
		let clock = NOW;
		const service = createHostsService({
			store,
			clock: { now: () => clock },
			publicUrl: "https://kantel.test",
			log: () => undefined,
			// Any cluster object enables multi-replica mode.
			cluster: {
				id: "rep_1",
				route: (local: unknown) => local,
				claim: async () => 1,
				claimOf: () => 1,
				holds: async () => true,
				release: () => undefined,
				shareUsage: () => undefined,
				onRemoteChange: () => () => undefined,
			} as unknown as Parameters<typeof createHostsService>[0]["cluster"],
		});
		cleanups.push(async () => service.close());

		const join = await service.createJoinToken({ name: "h-multi", labels: {} });
		const hostFacts = facts();
		const registered = await service.register({ token: join.token, name: "h-multi", facts: hostFacts });
		const conn = service.hub.accept(registered.hostId, {
			sendText: () => undefined,
			sendBinary: () => undefined,
			close: () => undefined,
		});
		const makeCap = (overrides: {
			freeMemoryMiB?: number;
			committableMiB?: number;
			freeDiskGiB?: number;
			running?: number;
			memState?: "ok" | "tight" | "critical";
		}) => ({
			freeMemoryMiB: overrides.freeMemoryMiB ?? 12_000,
			freeDiskGiB: overrides.freeDiskGiB ?? 150,
			load1: (clock % 10) / 10,
			running: overrides.running ?? 0,
			stopped: 0,
			memory: {
				mode: "reserved" as const,
				state: overrides.memState ?? ("ok" as const),
				totalMiB: 16_000,
				reserveMiB: 1_000,
				capacityMiB: 15_000,
				reservedMiB: 0,
				committedMiB: 0,
				guestUsedMiB: clock % 1_000,
				residentMiB: clock % 900,
				availableMiB: 14_000,
				swapUsedMiB: 0,
				pressureSome: 0,
				pressureFull: 0,
				maxRatio: 1,
				measuredAt: clock,
				admission: {
					state: overrides.memState ?? ("ok" as const),
					committableMiB: overrides.committableMiB ?? 12_000,
					availableFloorMiB: 1_000,
				},
			},
			disk: {
				totalGiB: 200,
				availableGiB: overrides.freeDiskGiB ?? 150,
				measuredAt: clock,
			},
		});
		conn.receive(
			JSON.stringify({
				type: "hello",
				hello: {
					hostId: registered.hostId,
					credential: registered.credential,
					facts: hostFacts,
					capacity: makeCap({}),
					sandboxes: [],
				},
			}),
		);
		await expect.poll(() => service.hub.connected(registered.hostId)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 25));

		const beat = async (overrides: Parameters<typeof makeCap>[0]) => {
			clock += 15_000;
			hostUpdates = 0;
			conn.receive(JSON.stringify({ type: "heartbeat", heartbeat: { capacity: makeCap(overrides) } }));
			await new Promise((resolve) => setTimeout(resolve, 25));
		};

		// Small moves (< 512 MiB memory, < 10 GiB disk) + fresh measuredAt + load1 jitter: zero DB writes.
		await beat({ freeMemoryMiB: 11_800, committableMiB: 11_750, freeDiskGiB: 146 });
		expect(hostUpdates).toBe(0);
		await beat({ freeMemoryMiB: 11_600, committableMiB: 11_550, freeDiskGiB: 143 });
		expect(hostUpdates).toBe(0);

		// A material memory drop (>= 512 MiB vs persisted 12_000) writes immediately.
		await beat({ freeMemoryMiB: 11_200, committableMiB: 11_200, freeDiskGiB: 143 });
		expect(hostUpdates).toBe(1);

		// A sandbox count change writes immediately even within 15 s.
		await beat({ freeMemoryMiB: 11_150, committableMiB: 11_150, freeDiskGiB: 143, running: 1 });
		expect(hostUpdates).toBe(1);

		// A memory admission state transition writes immediately.
		const tight = {
			freeMemoryMiB: 11_100,
			committableMiB: 11_100,
			freeDiskGiB: 143,
			running: 1,
			memState: "tight",
		} as const;
		await beat(tight);
		expect(hostUpdates).toBe(1);

		// What was placed here for another replica, which holds room for it until this host is next stored: the next
		// heartbeat is, though it says the same as the last.
		for (const method of ["sandbox.create", "sandbox.start", "sandbox.resume", "sandbox.upgrade"]) {
			await beat(tight);
			expect(hostUpdates).toBe(0);
			service.hub.call(registered.hostId, method, { sandboxId: "sbx_1" }).catch(() => undefined);
			await beat(tight);
			expect({ method, hostUpdates }).toEqual({ method, hostUpdates: 1 });
		}
	});

	it("skips periodic fence placement scans in single-process mode and carries forward omitted holdings", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateHosts(database.driver);

		const placementQueries: string[] = [];
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
				if (sql.includes("compute_placements")) placementQueries.push(sql);
				return database.driver.query<Row>(sql, params);
			},
			batch: (stmts) => database.driver.batch(stmts),
		};

		const store = createSqlHostStore(driver);
		const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
		let clock = NOW;
		const receivedHoldings: unknown[] = [];
		let welcome: Record<string, unknown> | undefined;
		const service = createHostsService({
			store,
			clock: { now: () => clock },
			publicUrl: "https://kantel.test",
			log: () => undefined,
		});
		service.useCompute({
			secrets: async () => undefined,
			recordEgress: async () => undefined,
			recordHoldings: async (_hostId, _at, report) => {
				receivedHoldings.push(report);
			},
		});
		cleanups.push(async () => service.close());

		const join = await service.createJoinToken({ name: "h-quiet", labels: {} });
		const hostFacts = facts();
		const registered = await service.register({ token: join.token, name: "h-quiet", facts: hostFacts });
		const conn = service.hub.accept(registered.hostId, {
			sendText: (text) => {
				const parsed = JSON.parse(text) as { type?: string; welcome?: Record<string, unknown> };
				if (parsed.type === "welcome") welcome = parsed.welcome;
			},
			sendBinary: () => undefined,
			close: () => undefined,
		});

		const initialSticky = [
			{
				diskId: "dsk_1",
				versions: [{ version: "v1", allocatedBytes: 4096, at: NOW, mapDigest: `sha256:${"a".repeat(64)}` }],
			},
		];
		conn.receive(
			JSON.stringify({
				type: "hello",
				hello: {
					hostId: registered.hostId,
					credential: registered.credential,
					facts: hostFacts,
					capacity: {
						freeMemoryMiB: 12_000,
						freeDiskGiB: 150,
						load1: 0.1,
						running: 0,
						stopped: 0,
						stickyDisks: initialSticky,
						fetches: [],
					},
					sandboxes: [],
				},
			}),
		);
		await expect.poll(() => service.hub.connected(registered.hostId)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(welcome?.holdingsDelta).toBe(true);

		// Over 2+ minutes of idle heartbeats omitting unchanged holdings, single-process mode runs 0 placement queries
		// and carries forward the last stickyDisks/fetches onto the host's capacity.
		placementQueries.length = 0;
		receivedHoldings.length = 0;
		for (let i = 0; i < 8; i++) {
			clock += 15_000;
			conn.receive(
				JSON.stringify({
					type: "heartbeat",
					heartbeat: {
						capacity: { freeMemoryMiB: 12_000, freeDiskGiB: 150, load1: 0.1, running: 0, stopped: 0 },
					},
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(placementQueries).toEqual([]);
		const reports = await service.stickyReports();
		expect(reports[0]?.stickyDisks).toEqual(initialSticky);
		const stored = await store.getHost(registered.hostId);
		expect(stored?.capacity?.stickyDisks).toEqual(initialSticky);
		expect(stored?.capacity?.fetches).toEqual([]);
		// Omitted holdings on heartbeats do not re-invoke compute.recordHoldings; only reports carrying holdings do.
		expect(receivedHoldings).toEqual([]);
	});
});

describe("what a create waiting for its snapshot reads of the hosts fetching it", () => {
	it("is a connected host's last report, with no read, and one read shared of any other host", async () => {
		const memory = createMemoryHostStore();
		let reads = 0;
		const store: HostStore = {
			...memory,
			getHost: (hostId) => {
				reads++;
				return memory.getHost(hostId);
			},
		};
		const service = createHostsService({ store, publicUrl: "https://kantel.test", log: () => undefined });
		cleanups.push(async () => service.close());
		const record = { labels: {}, credentialHash: "x", revoked: false, draining: false, joinedAt: 1 };
		for (const id of ["host_here", "host_away"]) await memory.insertHost({ id, name: id, ...record });
		new FakeHost(service, "host_here").connect();
		await expect.poll(() => service.hub.connected("host_here")).toBe(true);
		const ask = (hostId: string) => service.objectFetch(hostId, "snapshot", "snp_1", "disk");

		reads = 0;
		await Promise.all(Array.from({ length: 20 }, () => ask("host_here")));
		expect(reads).toBe(0);
		await Promise.all(Array.from({ length: 20 }, () => ask("host_away")));
		expect(reads).toBe(1);

		// Revoked here, it is known at once; there being no such host is as good.
		await service.revoke("host_here");
		expect(await ask("host_here")).toEqual({ held: false, gone: true });
		expect(await ask("host_none")).toEqual({ held: false, gone: true });
	});
});
