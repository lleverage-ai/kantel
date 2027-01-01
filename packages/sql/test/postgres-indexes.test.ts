import { pgliteDatabase } from "@kantel/sql/testing";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import type { SqlDriver } from "../src/index.ts";
import { postgresPoolDriver } from "../src/postgres.ts";
import { migratePostgresIndexes } from "../src/postgres-indexes.ts";

const INDEXES = [
	"CREATE INDEX IF NOT EXISTS things_by_size ON things ((length(data)), id) WHERE id > 0",
	"CREATE UNIQUE INDEX IF NOT EXISTS things_by_id ON things (id)",
	"DROP INDEX IF EXISTS things_old",
];

const indexesOf = async (driver: SqlDriver) =>
	await driver.query<{ name: string; valid: boolean }>(
		`SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
		WHERE i.indrelid = 'things'::regclass ORDER BY c.relname`,
	);

const DONE = [
	{ name: "things_by_id", valid: true },
	{ name: "things_by_size", valid: true },
];

describe("migratePostgresIndexes", { timeout: 30_000 }, () => {
	it("builds what is missing or unfinished, drops what is replaced, and then has nothing to do", async () => {
		const { driver, close } = await pgliteDatabase.open();
		try {
			await driver.batch([
				{ sql: "CREATE TABLE things (id INTEGER, data TEXT)" },
				{ sql: "CREATE INDEX things_old ON things (data)" },
				{ sql: "CREATE INDEX things_by_size ON things (id)" },
				{ sql: "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'things_by_size'::regclass" },
			]);
			const sent: string[] = [];
			const recorded: SqlDriver = {
				...driver,
				query: (sql, params) => {
					sent.push(sql);
					return driver.query(sql, params);
				},
			};
			await migratePostgresIndexes(recorded, ["things"], INDEXES);
			expect(await indexesOf(driver)).toEqual(DONE);
			const ddl = sent.filter((sql) => /^(CREATE|DROP)/.test(sql));
			expect(ddl).toHaveLength(4);
			expect(ddl.every((sql) => sql.includes("INDEX CONCURRENTLY"))).toBe(true);

			sent.length = 0;
			await migratePostgresIndexes(recorded, ["things"], INDEXES);
			expect(sent).toHaveLength(1);
		} finally {
			await close();
		}
	});

	it("refuses a statement that isn't about an index", async () => {
		const { driver, close } = await pgliteDatabase.open();
		try {
			await expect(migratePostgresIndexes(driver, ["things"], ["DROP TABLE things"])).rejects.toThrow(
				"Not an index statement",
			);
		} finally {
			await close();
		}
	});

	it("keeps the replaced unique index and cleans up the invalid build when existing rows collide", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const { driver, close } = await pgliteDatabase.open();
		try {
			await driver.batch([
				{ sql: "CREATE TABLE things (id INTEGER, grp TEXT, name TEXT)" },
				{ sql: "INSERT INTO things VALUES (1, 'a', 'one'), (2, 'a', 'ONE'), (3, 'b', 'two')" },
				{ sql: "CREATE UNIQUE INDEX things_old_a ON things (grp, name) WHERE grp = 'a'" },
				{ sql: "CREATE UNIQUE INDEX things_old_b ON things (grp, name) WHERE grp = 'b'" },
			]);
			await migratePostgresIndexes(
				driver,
				["things"],
				[
					"CREATE UNIQUE INDEX IF NOT EXISTS things_new_a ON things (grp, lower(name)) WHERE grp = 'a'",
					"CREATE UNIQUE INDEX IF NOT EXISTS things_new_b ON things (grp, lower(name)) WHERE grp = 'b'",
					"DROP INDEX IF EXISTS things_old_a",
					"DROP INDEX IF EXISTS things_old_b",
				],
				{ replaces: { things_old_a: "things_new_a", things_old_b: "things_new_b" } },
			);
			// Colliding group kept its old unique index and left no invalid index behind; non-colliding group swapped cleanly.
			expect(await indexesOf(driver)).toEqual([
				{ name: "things_new_b", valid: true },
				{ name: "things_old_a", valid: true },
			]);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0]?.[0]).toContain("things_new_a");
			expect(warn.mock.calls[0]?.[0]).toContain("things_old_a");

			// Once the collision is resolved, a rerun finishes the swap.
			await driver.query("DELETE FROM things WHERE id = 2");
			await migratePostgresIndexes(
				driver,
				["things"],
				[
					"CREATE UNIQUE INDEX IF NOT EXISTS things_new_a ON things (grp, lower(name)) WHERE grp = 'a'",
					"CREATE UNIQUE INDEX IF NOT EXISTS things_new_b ON things (grp, lower(name)) WHERE grp = 'b'",
					"DROP INDEX IF EXISTS things_old_a",
					"DROP INDEX IF EXISTS things_old_b",
				],
				{ replaces: { things_old_a: "things_new_a", things_old_b: "things_new_b" } },
			);
			expect(await indexesOf(driver)).toEqual([
				{ name: "things_new_a", valid: true },
				{ name: "things_new_b", valid: true },
			]);
		} finally {
			warn.mockRestore();
			await close();
		}
	});

	it("fails loudly and removes the invalid build when colliding rows have no valid previous unique index", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const { driver, close } = await pgliteDatabase.open();
		try {
			await driver.batch([
				{ sql: "CREATE TABLE things (id INTEGER, grp TEXT, name TEXT)" },
				{ sql: "INSERT INTO things VALUES (1, 'a', 'one'), (2, 'a', 'one')" },
			]);
			// No previous unique index at all.
			await expect(
				migratePostgresIndexes(
					driver,
					["things"],
					["CREATE UNIQUE INDEX IF NOT EXISTS things_uniq ON things (grp, name)"],
				),
			).rejects.toThrow(/unique|duplicate/i);
			expect(await indexesOf(driver)).toEqual([]);
			expect(warn).not.toHaveBeenCalled();

			// A replaced entry pointing to a non-unique index does not count as a previous unique guard.
			await driver.query("CREATE INDEX things_plain ON things (grp, name)");
			await expect(
				migratePostgresIndexes(
					driver,
					["things"],
					["CREATE UNIQUE INDEX IF NOT EXISTS things_uniq ON things (grp, name)", "DROP INDEX IF EXISTS things_plain"],
					{ replaces: { things_plain: "things_uniq" } },
				),
			).rejects.toThrow(/unique|duplicate/i);
			expect(await indexesOf(driver)).toEqual([{ name: "things_plain", valid: true }]);

			// A replaced entry whose previous unique index is absent or invalid also fails loudly.
			await expect(
				migratePostgresIndexes(
					driver,
					["things"],
					[
						"CREATE UNIQUE INDEX IF NOT EXISTS things_uniq ON things (grp, name)",
						"DROP INDEX IF EXISTS things_missing_old",
					],
					{ replaces: { things_missing_old: "things_uniq" } },
				),
			).rejects.toThrow(/unique|duplicate/i);
			await driver.batch([
				{ sql: "CREATE UNIQUE INDEX things_invalid_old ON things (id)" },
				{ sql: "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'things_invalid_old'::regclass" },
			]);
			await expect(
				migratePostgresIndexes(
					driver,
					["things"],
					[
						"CREATE UNIQUE INDEX IF NOT EXISTS things_uniq ON things (grp, name)",
						"DROP INDEX IF EXISTS things_invalid_old",
					],
					{ replaces: { things_invalid_old: "things_uniq" } },
				),
			).rejects.toThrow(/unique|duplicate/i);
			expect(await indexesOf(driver)).toEqual([
				{ name: "things_invalid_old", valid: false },
				{ name: "things_plain", valid: true },
			]);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
			await close();
		}
	});
});

// PGlite has one connection, so only a real Postgres shows gateways getting in each other's way.
const databaseUrl = process.env.KANTEL_TEST_POSTGRES_URL ?? "";
describe.skipIf(databaseUrl === "")("migratePostgresIndexes on a real Postgres", { timeout: 60_000 }, () => {
	it("has gateways that start together take turns, while the table takes writes", async () => {
		const schema = `indexes_${process.pid}_${Date.now()}`;
		const pools = Array.from(
			{ length: 4 },
			() => new pg.Pool({ connectionString: databaseUrl, max: 1, options: `-c search_path=${schema}` }),
		);
		const [writer, ...gateways] = pools.map((pool) => postgresPoolDriver(pool)) as [SqlDriver, ...SqlDriver[]];
		try {
			await writer.query(`CREATE SCHEMA ${schema}`);
			await writer.query("CREATE TABLE things (id INTEGER, data TEXT)");
			await writer.query("INSERT INTO things SELECT g, repeat('x', g % 500) FROM generate_series(1, 100000) g");
			let migrating = true;
			const writes = (async () => {
				for (let id = 200_000; migrating; id++) await writer.query("INSERT INTO things VALUES (?, 'new')", [id]);
			})();
			try {
				await Promise.all(gateways.map((gateway) => migratePostgresIndexes(gateway, ["things"], INDEXES)));
			} finally {
				migrating = false;
			}
			await writes;
			expect(await indexesOf(writer)).toEqual(DONE);
		} finally {
			await writer.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
			await Promise.all(pools.map((pool) => pool.end()));
		}
	});

	it("keeps uniqueness throughout a concurrent unique replacement and survives colliding rows", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const schema = `indexes_uniq_${process.pid}_${Date.now()}`;
		const pools = Array.from(
			{ length: 3 },
			() => new pg.Pool({ connectionString: databaseUrl, max: 1, options: `-c search_path=${schema}` }),
		);
		const [writer, oldGateway, newGateway] = pools.map((pool) => postgresPoolDriver(pool)) as [
			SqlDriver,
			SqlDriver,
			SqlDriver,
		];
		try {
			await writer.query(`CREATE SCHEMA ${schema}`);
			await writer.query("CREATE TABLE things (id INTEGER, grp TEXT, name TEXT)");
			await writer.query("CREATE UNIQUE INDEX things_old_a ON things (grp, name) WHERE grp = 'a'");
			await writer.query("CREATE UNIQUE INDEX things_old_b ON things (grp, name) WHERE grp = 'b'");
			await writer.query(
				"INSERT INTO things SELECT g, 'a', 'n_' || g FROM generate_series(1, 5000) g UNION ALL VALUES (10001, 'b', 'dup'), (10002, 'b', 'DUP')",
			);
			const newIndexes = [
				"CREATE UNIQUE INDEX IF NOT EXISTS things_new_a ON things (grp, lower(name)) WHERE grp = 'a'",
				"CREATE UNIQUE INDEX IF NOT EXISTS things_new_b ON things (grp, lower(name)) WHERE grp = 'b'",
				"DROP INDEX IF EXISTS things_old_a",
				"DROP INDEX IF EXISTS things_old_b",
			];
			const replaces = { things_old_a: "things_new_a", things_old_b: "things_new_b" };
			// Duplicate writes must be refused at every point during the swap.
			let migrating = true;
			let duplicateAccepted = false;
			const duplicateAttempts = (async () => {
				for (let id = 20_000; migrating; id++) {
					try {
						await writer.query("INSERT INTO things VALUES (?, 'a', 'n_1')", [id]);
						duplicateAccepted = true;
						break;
					} catch (error) {
						if ((error as { code?: unknown }).code !== "23505") throw error;
					}
				}
			})();
			try {
				await migratePostgresIndexes(newGateway, ["things"], newIndexes, { replaces });
			} finally {
				migrating = false;
			}
			await duplicateAttempts;
			expect(duplicateAccepted).toBe(false);
			expect(await indexesOf(writer)).toEqual([
				{ name: "things_new_a", valid: true },
				{ name: "things_old_b", valid: true },
			]);
			expect(warn).toHaveBeenCalledTimes(1);

			// An old-version gateway starting afterwards still succeeds on clean rows, and a later new start drops the old name again.
			await migratePostgresIndexes(
				oldGateway,
				["things"],
				["CREATE UNIQUE INDEX IF NOT EXISTS things_old_a ON things (grp, name) WHERE grp = 'a'"],
			);
			expect(await indexesOf(writer)).toEqual([
				{ name: "things_new_a", valid: true },
				{ name: "things_old_a", valid: true },
				{ name: "things_old_b", valid: true },
			]);
			await migratePostgresIndexes(newGateway, ["things"], newIndexes, { replaces });
			expect(await indexesOf(writer)).toEqual([
				{ name: "things_new_a", valid: true },
				{ name: "things_old_b", valid: true },
			]);
		} finally {
			warn.mockRestore();
			await writer.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
			await Promise.all(pools.map((pool) => pool.end()));
		}
	});
});
