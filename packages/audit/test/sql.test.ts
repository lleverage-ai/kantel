import { createMemoryAuditOutbox } from "@kantel/audit/memory";
import { startAuditRelay } from "@kantel/audit/relay";
import { auditOutboxStatements, createSqlAuditOutbox, createSqlAuditStore, migrateAudit } from "@kantel/audit/sql";
import {
	type AuditEventInput,
	type AuditSink,
	type CallContext,
	type ProjectAccess,
	systemContext,
} from "@kantel/contracts";
import { type SqlDriver, type SqlValue, sql } from "@kantel/sql";
import { postgresClientDriver } from "@kantel/sql/postgres";
import { nodeSqliteDatabase, openPglite, pgliteDatabase, testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

const SYSTEM = systemContext("audit.test");
const ORGANISATION = "org_audit";
const reader: CallContext = { actor: { kind: "human", userId: "auditor" }, organisationId: ORGANISATION };

function event(id: string, extra: Partial<AuditEventInput> = {}): AuditEventInput {
	return {
		id,
		at: 1_000,
		source: "vault",
		type: "vault.injected",
		actor: { kind: "agent", agentId: "agent-1", sessionId: "ses-1" },
		organisationId: ORGANISATION,
		projectId: "proj-1",
		sessionId: "ses-1",
		...extra,
	};
}

async function ids(store: ReturnType<typeof createSqlAuditStore>): Promise<string[]> {
	return (await store.query(reader, {}, { limit: 500 })).items.map((row) => row.id);
}

/** A driver that notes each statement run on its own, and how many rows it answered. */
function recording(inner: SqlDriver) {
	const asked: { sql: string; params: readonly SqlValue[]; rows: number }[] = [];
	const driver: SqlDriver = {
		...inner,
		async query(text, params = []) {
			const rows = await inner.query(text, params);
			asked.push({ sql: text, params, rows: rows.length });
			return rows as never;
		},
	};
	return { driver, asked };
}

for (const kind of testDatabaseKinds()) {
	describe(`SQL audit on ${kind.name}`, { timeout: kind.testTimeoutMs }, () => {
		it("keeps rows, retention and the outbox across store instances, and seq keeps rising", async () => {
			const database = await kind.open();
			try {
				await migrateAudit(database.driver);
				await migrateAudit(database.driver);
				const clock = { now: () => 2_000 };
				const before = createSqlAuditStore({ driver: database.driver, clock });
				await before.append(SYSTEM, [event("a"), event("b")]);
				await before.setRetention(reader, 60_000);
				await createSqlAuditOutbox({ driver: database.driver }).append(SYSTEM, [event("queued")]);

				const after = createSqlAuditStore({ driver: database.driver, clock });
				const outbox = createSqlAuditOutbox({ driver: database.driver });
				expect(await ids(after)).toEqual(["a", "b"]);
				expect(await outbox.pending(SYSTEM)).toBe(1);
				await outbox.drain(SYSTEM, after);
				const rows = (await after.query(reader, {})).items;
				expect(rows.map((row) => row.id)).toEqual(["a", "b", "queued"]);
				expect(rows[2]!.seq).toBeGreaterThan(rows[1]!.seq);
				expect(await after.applyRetention(SYSTEM)).toBe(0);
			} finally {
				await database.close();
			}
		});

		it("stores each event once when the store took a batch but the relay never heard back", async () => {
			const database = await kind.open();
			try {
				await migrateAudit(database.driver);
				const store = createSqlAuditStore({ driver: database.driver });
				const outbox = createSqlAuditOutbox({ driver: database.driver });
				const injections = Array.from({ length: 150 }, (_, index) => event(`inject-${index}`));
				const decision = event("decision-1", {
					source: "vault",
					type: "vault.approved",
					actor: { kind: "human", userId: "alice" },
				});
				await outbox.append(SYSTEM, [...injections, decision]);
				let lostAcks = 2;
				const lossy: AuditSink = {
					async append(ctx, events) {
						await store.append(ctx, events);
						if (lostAcks > 0) {
							lostAcks -= 1;
							throw new Error("connection reset after the store committed");
						}
					},
				};
				await expect(outbox.drain(SYSTEM, lossy)).rejects.toThrow("connection reset");
				await expect(outbox.drain(SYSTEM, lossy)).rejects.toThrow("connection reset");
				expect(await outbox.drain(SYSTEM, lossy)).toBe(151);
				expect(await outbox.drain(SYSTEM, lossy)).toBe(0);
				const stored = await ids(store);
				expect(stored).toHaveLength(151);
				expect(new Set(stored).size).toBe(151);
				expect(stored.filter((id) => id === "decision-1")).toHaveLength(1);
			} finally {
				await database.close();
			}
		});

		it("deletes a drained batch in one statement, and only the rows it drained", async () => {
			const database = await kind.open();
			try {
				await migrateAudit(database.driver);
				const { driver, asked } = recording(database.driver);
				const outbox = createSqlAuditOutbox({ driver });
				await outbox.append(
					SYSTEM,
					Array.from({ length: 250 }, (_, index) => event(`evt-${index}`)),
				);
				const taken: string[] = [];
				let late: AuditEventInput | undefined = event("late");
				asked.length = 0;
				await outbox.drain(SYSTEM, {
					async append(_ctx, events) {
						taken.push(...events.map(({ id }) => id));
						// Another producer's commits now, from before those being drained.
						if (late !== undefined) {
							await database.driver.query(
								"INSERT INTO audit_outbox (position, organisation_id, id, event) VALUES (0, ?, ?, ?)",
								[late.organisationId, late.id, JSON.stringify(late)],
							);
						}
						late = undefined;
					},
				});
				expect(taken).toHaveLength(251);
				expect(taken.filter((id) => id === "late")).toHaveLength(1);
				expect(await outbox.pending(SYSTEM)).toBe(0);
				const deletes = asked.filter(({ sql: text }) => text.startsWith("DELETE"));
				expect(deletes.map(({ params }) => params.length)).toEqual([100, 100, 51]);
			} finally {
				await database.close();
			}
		});

		it("removes what is past retention a bounded step at a time, through the index on time", async () => {
			const database = await kind.open();
			try {
				await migrateAudit(database.driver);
				const { driver, asked } = recording(database.driver);
				const now = 1_000_000;
				const store = createSqlAuditStore({ driver, clock: { now: () => now }, retentionMs: 50_000 });
				const caller = (organisationId: string): CallContext => ({ ...reader, organisationId });
				await store.setRetention(caller("org_long"), 900_000);
				await store.setRetention(caller("org_short"), 10_000);
				const rows = (organisationId: string, count: number, at: (index: number) => number) =>
					Array.from({ length: count }, (_, index) =>
						event(`${at(index)}-${index}`, { organisationId, at: at(index) }),
					);
				await store.append(SYSTEM, [
					// More than a step of one time, and among them some kept longer, all older than what goes after them.
					...rows("org_long", 300, () => 200_000),
					...rows("org_default", 700, () => 200_000),
					...rows("org_default", 300, (index) => 900_000 + index),
					...rows("org_default", 1, () => now - 50_000),
					...rows("org_short", 200, (index) => 980_000 + index),
					...rows("org_default", 200, (index) => 980_000 + index),
					...rows("org_short", 300, (index) => 995_000 + index),
				]);
				asked.length = 0;
				expect(await store.applyRetention(SYSTEM)).toBe(700 + 300 + 200);
				expect(Math.max(...asked.map((each) => each.rows))).toBeLessThanOrEqual(500);
				// The shortest retention, 1,701 rows older than it in four steps, and none after them.
				expect(asked).toHaveLength(1 + 4 * 2 + 1);
				const left = async (organisationId: string) =>
					(await store.query(caller(organisationId), {}, { limit: 500 })).items.length;
				expect([await left("org_long"), await left("org_default"), await left("org_short")]).toEqual([300, 201, 300]);
				asked.length = 0;
				expect(await store.applyRetention(SYSTEM)).toBe(0);
				// The plan of Postgres for so few rows is to read them all: what is asked is whether the index can answer.
				if (driver.dialect === "postgres") await database.driver.query("SET enable_seqscan = off");
				for (const { sql: text, params } of asked.slice(1, 3)) {
					const plan = await database.driver.query(
						`${driver.dialect === "postgres" ? "EXPLAIN" : "EXPLAIN QUERY PLAN"} ${text}`,
						params,
					);
					expect(JSON.stringify(plan)).toContain("audit_events_by_time");
				}
				if (driver.dialect === "postgres") await database.driver.query("SET enable_seqscan = on");
			} finally {
				await database.close();
			}
		});

		it("matches a type prefix by characters, whatever the script", async () => {
			const database = await kind.open();
			try {
				await migrateAudit(database.driver);
				const store = createSqlAuditStore({ driver: database.driver });
				await store.append(SYSTEM, [
					event("rocket", { type: "custom.🚀.created" }),
					event("ship", { type: "custom.🚢.created" }),
				]);
				const typed = async (type: string) => (await store.query(reader, { type })).items.map((row) => row.id);
				expect(await typed("custom.🚀.")).toEqual(["rocket"]);
				expect(await typed("custom.")).toEqual(["rocket", "ship"]);
				expect(await typed("custom.🚀")).toEqual([]);
			} finally {
				await database.close();
			}
		});

		it("never pages past a visible row whose project appeared while access was being checked", async () => {
			const database = await kind.open();
			try {
				await migrateAudit(database.driver);
				let release: () => void = () => undefined;
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				let gated = true;
				const access = {
					async allows() {
						if (gated) {
							gated = false;
							await gate;
						}
						return true;
					},
					async require(_ctx: CallContext, check: { projectId?: string }) {
						return check.projectId === undefined ? {} : { projectId: check.projectId };
					},
				} as unknown as ProjectAccess;
				const store = createSqlAuditStore({ driver: database.driver, access });
				await store.append(SYSTEM, [event("a-1", { projectId: "proj-a" })]);

				const reading = store.query(reader, {}, { limit: 1, cursor: "1" });
				await new Promise((resolve) => setTimeout(resolve, 10));
				await store.append(SYSTEM, [event("b-1", { projectId: "proj-b" }), event("a-2", { projectId: "proj-a" })]);
				release();
				const page = await reading;
				expect(page.items.map((row) => row.id)).toEqual([]);
				expect(page.nextCursor).toBeUndefined();

				const next = await store.query(reader, {}, { limit: 1, cursor: "1" });
				expect(next.items.map((row) => row.id)).toEqual(["b-1"]);
			} finally {
				await database.close();
			}
		});

		it("applies an organisation's retention, and the store's default to the rest", async () => {
			const database = await kind.open();
			try {
				await migrateAudit(database.driver);
				const now = 100_000;
				const store = createSqlAuditStore({ driver: database.driver, retentionMs: 50_000, clock: { now: () => now } });
				const other: CallContext = { ...reader, organisationId: "org_other" };
				await store.append(SYSTEM, [
					event("old", { at: 10_000 }),
					event("new", { at: 90_000 }),
					event("other-old", { at: 10_000, organisationId: "org_other" }),
				]);
				await store.setRetention(reader, 95_000);
				expect(await store.applyRetention(SYSTEM)).toBe(1);
				expect(await ids(store)).toEqual(["old", "new"]);
				expect((await store.query(other, {})).items).toEqual([]);
			} finally {
				await database.close();
			}
		});
	});
}

describe("the outbox in a producer's own transaction", () => {
	it("commits a producer's row and its audit events together on Postgres, or neither", {
		timeout: pgliteDatabase.testTimeoutMs,
	}, async () => {
		const { database, close } = await openPglite();
		try {
			const driver = postgresClientDriver(database);
			await migrateAudit(driver);
			await database.query("CREATE TABLE secrets (id TEXT PRIMARY KEY)");

			await database.transaction(async (tx) => {
				await postgresClientDriver(tx).batch([
					sql("INSERT INTO secrets (id) VALUES (?)", "s1"),
					...auditOutboxStatements([event("created-s1")]),
				]);
			});
			await expect(
				database.transaction(async (tx) => {
					await postgresClientDriver(tx).batch([
						sql("INSERT INTO secrets (id) VALUES (?)", "s2"),
						...auditOutboxStatements([event("created-s2")]),
					]);
					throw new Error("the producer failed after writing");
				}),
			).rejects.toThrow("the producer failed");

			expect((await database.query("SELECT id FROM secrets")).rows).toEqual([{ id: "s1" }]);
			const outbox = createSqlAuditOutbox({ driver });
			expect(await outbox.pending(SYSTEM)).toBe(1);
		} finally {
			await close();
		}
	});

	it("commits a producer's row and its audit events in one SQLite batch, or neither", async () => {
		const { driver, close } = await nodeSqliteDatabase.open();
		try {
			await migrateAudit(driver);
			await driver.query("CREATE TABLE secrets (id TEXT PRIMARY KEY)");
			await driver.batch([
				sql("INSERT INTO secrets (id) VALUES (?)", "s1"),
				...auditOutboxStatements([event("created-s1")]),
			]);
			await expect(
				driver.batch([
					...auditOutboxStatements([event("created-s1-again")]),
					sql("INSERT INTO secrets (id) VALUES (?)", "s1"),
				]),
			).rejects.toThrow();
			const outbox = createSqlAuditOutbox({ driver });
			expect(await outbox.pending(SYSTEM)).toBe(1);
		} finally {
			await close();
		}
	});

	it("refuses a malformed event before any statement runs", () => {
		expect(() => auditOutboxStatements([{ ...event("x"), actor: undefined as never }])).toThrow(/actor/);
	});
});

describe("startAuditRelay", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("drains on a timer, backs off while the sink fails, and delivers every event once", async () => {
		vi.useFakeTimers();
		const outbox = createMemoryAuditOutbox();
		await outbox.append(SYSTEM, [event("a"), event("b")]);
		const delivered: string[] = [];
		let failures = 2;
		const sink: AuditSink = {
			async append(_ctx, events) {
				if (failures > 0) {
					failures -= 1;
					throw new Error("store down");
				}
				delivered.push(...events.map((row) => row.id));
			},
		};
		const errors: unknown[] = [];
		const relay = startAuditRelay({ outbox, sink, intervalMs: 100, onError: (error) => errors.push(error) });
		await vi.advanceTimersByTimeAsync(0);
		expect(errors).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(199);
		expect(errors).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(errors).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(400);
		expect(delivered).toEqual(["a", "b"]);

		await outbox.append(SYSTEM, [event("c")]);
		await vi.advanceTimersByTimeAsync(100);
		expect(delivered).toEqual(["a", "b", "c"]);
		await relay.stop();
		await outbox.append(SYSTEM, [event("d")]);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(delivered).toEqual(["a", "b", "c"]);
		expect(await relay.drainNow()).toBe(1);
		expect(delivered).toEqual(["a", "b", "c", "d"]);
	});

	it("waits in stop for a drainNow still in progress", async () => {
		const outbox = createMemoryAuditOutbox();
		let unblock: () => void = () => undefined;
		let blocking = false;
		const sink: AuditSink = {
			async append() {
				if (blocking)
					await new Promise<void>((resolve) => {
						unblock = resolve;
					});
			},
		};
		const relay = startAuditRelay({ outbox, sink, intervalMs: 60_000 });
		await new Promise((resolve) => setTimeout(resolve, 0));
		blocking = true;
		await outbox.append(SYSTEM, [event("late")]);
		const manual = relay.drainNow();
		let stopped = false;
		const stopping = relay.stop().then(() => {
			stopped = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(stopped).toBe(false);
		unblock();
		await stopping;
		expect(await manual).toBe(1);
		expect(stopped).toBe(true);
	});
});

describe("viewableProjects concurrency", () => {
	it("checks project access concurrently in bounded batches and keeps only allowed projects", async () => {
		const database = await nodeSqliteDatabase.open();
		try {
			await migrateAudit(database.driver);
			let inFlight = 0;
			let peak = 0;
			const guard: ProjectAccess = {
				async require() {
					throw new Error("unused");
				},
				async allows(_ctx, check) {
					inFlight += 1;
					peak = Math.max(peak, inFlight);
					await new Promise((resolve) => setTimeout(resolve, 10));
					inFlight -= 1;
					return check.projectId !== undefined && Number(check.projectId.slice("proj-".length)) % 2 === 0;
				},
				async resource() {
					throw new Error("unused");
				},
				async allowsResource() {
					return undefined;
				},
			};
			const store = createSqlAuditStore({ driver: database.driver, access: guard });
			await store.append(
				SYSTEM,
				Array.from({ length: 20 }, (_, i) => event(`e-${i}`, { projectId: `proj-${i}`, at: 1_000 + i })),
			);
			const page = await store.query(reader, {}, { limit: 100 });
			expect(page.items.map((item) => item.projectId)).toEqual(Array.from({ length: 10 }, (_, i) => `proj-${i * 2}`));
			expect(peak).toBeGreaterThan(1);
			expect(peak).toBeLessThanOrEqual(16);
		} finally {
			await database.close();
		}
	});
});
