import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createStorageReporter,
	FIRST_STORAGE_REPORT_MS,
	OBJECT_STORAGE_LIMIT,
	STORAGE_REPORT_EVERY_MS,
	storageReport,
	storageReportChunked,
} from "../src/storage-report.ts";

function objectSql(databaseSize: number) {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE compute_api_records (kind TEXT, id TEXT, data TEXT, PRIMARY KEY (kind, id))");
	const statements: string[] = [];
	return {
		db,
		statements,
		sql: {
			databaseSize,
			exec(query: string, ...bindings: (string | number | null)[]) {
				statements.push(query);
				const rows = db.prepare(query).all(...bindings);
				return { toArray: () => rows };
			},
		},
	};
}

describe("the stack object's storage report", () => {
	afterEach(() => vi.restoreAllMocks());

	it("says how full it is and estimates what fills it, without reading the whole table", () => {
		const { db, sql, statements } = objectSql(OBJECT_STORAGE_LIMIT / 4);
		const put = db.prepare("INSERT INTO compute_api_records VALUES (?, ?, ?)");
		const command = (state: string) =>
			JSON.stringify({ state, output: "é\n".repeat(240), exit: null, "cut.off": false });
		for (let i = 0; i < 100; i += 1)
			put.run(
				...(i % 4 === 0
					? ["commands", `r${i}`, command(i % 8 === 0 ? "exited" : "failed")]
					: ["events", `r${i}`, "{}"]),
			);
		db.exec("CREATE TABLE left_over (a TEXT); INSERT INTO left_over VALUES ('a'), ('b'); CREATE TABLE empty (a TEXT)");
		db.exec("CREATE TABLE keyed (a TEXT PRIMARY KEY) WITHOUT ROWID");
		let next = 0;
		const report = storageReport(sql, () => ((next++ % 100) + 0.5) / 100);
		expect(report).toMatchObject({ percentFull: 25, records: 100, sampled: 3_000 });
		expect(report.kinds).toEqual([
			{
				kind: "commands",
				rows: 25,
				bytes: 99.4,
				fields: [
					{ name: "output", bytes: 94.5 },
					{ name: "state", bytes: 0.8 },
					{ name: "cut.off", bytes: 0.5 },
					{ name: "exit", bytes: 0.4 },
				],
				states: [
					{ name: "exited", bytes: 52 },
					{ name: "failed", bytes: 48 },
				],
			},
			{ kind: "events", rows: 75, bytes: 0.6, fields: [] },
		]);
		expect(JSON.stringify(report)).not.toContain("é");
		expect(report.tables).toEqual({ compute_api_records: 100, left_over: 2 });
		const [sample] = statements.filter((query) => query.includes("rowid IN (") && !query.includes("json_each"));
		const [fields] = statements.filter((query) => query.includes("json_each"));
		for (const query of [sample, fields]) {
			const params = Array.from({ length: (query!.match(/\?/g) ?? []).length }, (_, i) => i + 1);
			const plan = JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params));
			expect(plan).toContain("SEARCH compute_api_records USING INTEGER PRIMARY KEY (rowid=?)");
		}
	});

	it("counts a record once, however many were deleted before it", () => {
		const { db, sql } = objectSql(1);
		const put = db.prepare("INSERT INTO compute_api_records (rowid, kind, id, data) VALUES (?, ?, ?, '{}')");
		for (let i = 1; i <= 100; i += 1) put.run(i, "events", `e${i}`);
		put.run(1_000, "commands", "c");
		let next = 0;
		const report = storageReport(sql, () => ((next++ % 1_000) + 0.5) / 1_000);
		expect(report).toMatchObject({ records: 101, sampled: 303 });
		expect(report.kinds.map(({ kind, rows }) => [kind, rows])).toEqual([
			["events", 99],
			["commands", 1],
		]);
	});

	it("reports an empty store", () => {
		expect(storageReport(objectSql(4096).sql)).toEqual({
			bytes: 4096,
			percentFull: 0,
			records: 0,
			sampled: 0,
			kinds: [],
			tables: {},
		});
	});

	describe("made once a day", () => {
		let at = 0;
		const making: Promise<void>[] = [];
		const kvOf = (kept = new Map<string, unknown>()) => ({
			get: (key: string) => kept.get(key),
			put: (key: string, value: number) => void kept.set(key, value),
		});
		const reporter = (sql: Parameters<typeof storageReport>[0], kv = kvOf()) =>
			createStorageReporter(
				{ sql, kv },
				(work) => void making.push(work),
				() => at,
			);
		/** What the alarm does with one, and then the reports it left going. */
		const report = async (of: ReturnType<typeof reporter>) => {
			const next = of.report();
			await Promise.all(making.splice(0));
			return next;
		};
		beforeEach(() => {
			at = 0;
		});

		it("logs a while after the first start and then once a day, as a warning once nearly full", async () => {
			const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
			const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
			const roomy = reporter(objectSql(OBJECT_STORAGE_LIMIT / 2).sql);
			expect(roomy.dueAt()).toBe(FIRST_STORAGE_REPORT_MS);
			expect(await report(roomy)).toBe(FIRST_STORAGE_REPORT_MS);
			expect(log).not.toHaveBeenCalled();
			at = FIRST_STORAGE_REPORT_MS;
			expect(await report(roomy)).toBe(at + STORAGE_REPORT_EVERY_MS);
			expect(await report(roomy)).toBe(at + STORAGE_REPORT_EVERY_MS);
			expect(log).toHaveBeenCalledTimes(1);
			expect(log.mock.calls[0]?.[0]).toContain("50% full");
			// It is made after the answer, so nothing else the alarm does waits for it.
			at += STORAGE_REPORT_EVERY_MS;
			expect(roomy.report()).toBe(at + STORAGE_REPORT_EVERY_MS);
			expect(log).toHaveBeenCalledTimes(1);
			await Promise.all(making.splice(0));
			expect(log).toHaveBeenCalledTimes(2);

			// What is still to be written is said with it: 90 minutes' worth, and nothing.
			at += STORAGE_REPORT_EVERY_MS;
			roomy.report({ count: 1200, oldestAt: at - 90 * 60_000 });
			at += STORAGE_REPORT_EVERY_MS;
			roomy.report({ count: 0 });
			await Promise.all(making.splice(0));
			expect(log.mock.calls.slice(2).map(([, report]) => JSON.parse(report).waitingSummaries)).toEqual([
				{ count: 1200, oldestMinutes: 90 },
				{ count: 0 },
			]);

			at = 0;
			const full = reporter(objectSql(OBJECT_STORAGE_LIMIT * 0.9).sql);
			full.dueAt();
			at = FIRST_STORAGE_REPORT_MS;
			await report(full);
			expect(warn.mock.calls[0]?.[0]).toContain("90% full");
		});

		it("yields between probe batches while producing the same figures as storageReport", async () => {
			const { db, sql } = objectSql(OBJECT_STORAGE_LIMIT / 4);
			const put = db.prepare("INSERT INTO compute_api_records VALUES (?, ?, ?)");
			for (let i = 0; i < 40; i += 1) {
				put.run(
					i % 2 === 0 ? "commands" : "events",
					`r${i}`,
					JSON.stringify({ state: "exited", output: "x".repeat(50) }),
				);
			}
			let syncNext = 0;
			const syncReport = storageReport(sql, () => ((syncNext++ % 40) + 0.5) / 40);
			let chunkNext = 0;
			let yields = 0;
			const chunked = await storageReportChunked(sql, {
				random: () => ((chunkNext++ % 40) + 0.5) / 40,
				batchSize: 150,
				yieldTurn: async () => {
					yields += 1;
				},
			});
			expect(chunked).toEqual(syncReport);
			expect(yields).toBe(19);
		});

		it("makes it though the object was evicted before the first, and before each after it", async () => {
			const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
			const { sql } = objectSql(1);
			const kv = kvOf();
			expect(reporter(sql, kv).dueAt()).toBe(FIRST_STORAGE_REPORT_MS);
			for (let made = 1; made <= 3; made += 1) {
				// The alarm wakes a new object, whose start asks when the report is due and whose alarm then makes it.
				const woken = reporter(sql, kv);
				at = woken.dueAt();
				expect(await report(woken)).toBe(at + STORAGE_REPORT_EVERY_MS);
				expect(log).toHaveBeenCalledTimes(made);
			}
		});

		it("never throws, and is made though its time can't be kept", async () => {
			const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
			const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
			const fail = () => {
				throw new Error("database or disk is full");
			};
			const broken = reporter({ databaseSize: 1, exec: fail });
			at = broken.dueAt();
			expect(await report(broken)).toBe(at + STORAGE_REPORT_EVERY_MS);
			expect(error).toHaveBeenCalledTimes(1);

			const full = reporter(objectSql(1).sql, { ...kvOf(), put: fail });
			at = full.dueAt();
			expect(await report(full)).toBe(at + STORAGE_REPORT_EVERY_MS);
			expect(await report(full)).toBe(at + STORAGE_REPORT_EVERY_MS);
			expect(log).toHaveBeenCalledTimes(1);
		});
	});
});
