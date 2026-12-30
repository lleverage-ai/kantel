import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createStorageReporter,
	OBJECT_STORAGE_LIMIT,
	STORAGE_REPORT_EVERY_MS,
	storageReport,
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
		for (let i = 0; i < 100; i += 1)
			put.run(i % 4 === 0 ? "commands" : "events", `r${i}`, i % 4 === 0 ? "é".repeat(500) : "x");
		db.exec("CREATE TABLE left_over (a TEXT); INSERT INTO left_over VALUES ('a'), ('b'); CREATE TABLE empty (a TEXT)");
		db.exec("CREATE TABLE keyed (a TEXT PRIMARY KEY) WITHOUT ROWID");
		let next = 0;
		const report = storageReport(sql, () => ((next++ % 100) + 0.5) / 100);
		expect(report.percentFull).toBe(25);
		expect(report.kinds).toEqual([
			{ kind: "commands", rows: 25, bytes: 99.7 },
			{ kind: "events", rows: 75, bytes: 0.3 },
		]);
		expect(report.tables).toEqual({ compute_api_records: 100, left_over: 2 });
		const [sample] = statements.filter((query) => query.includes("rowid >= ?"));
		const plan = JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${sample}`).all(1));
		expect(plan).toContain("SEARCH compute_api_records USING INTEGER PRIMARY KEY (rowid>?)");
	});

	it("reports an empty store", () => {
		expect(storageReport(objectSql(4096).sql)).toEqual({ bytes: 4096, percentFull: 0, kinds: [], tables: {} });
	});

	it("logs once a day, as a warning once it is nearly full, and never throws", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
		let at = 0;
		const roomy = createStorageReporter(objectSql(OBJECT_STORAGE_LIMIT / 2).sql, () => at);
		roomy();
		roomy();
		at = STORAGE_REPORT_EVERY_MS;
		roomy();
		expect(log).toHaveBeenCalledTimes(2);
		expect(log.mock.calls[0]?.[0]).toContain("50% full");
		createStorageReporter(objectSql(OBJECT_STORAGE_LIMIT * 0.9).sql)();
		expect(warn.mock.calls[0]?.[0]).toContain("90% full");
		createStorageReporter({
			databaseSize: 1,
			exec: () => {
				throw new Error("no such table");
			},
		})();
		expect(error).toHaveBeenCalledTimes(1);
	});
});
