/**
 * `SqlDriver`s for SQLite. They take the database's shape, not a package: Cloudflare D1's `D1Database`, and a
 * synchronous database such as `node:sqlite`'s `DatabaseSync`, so this module has no dependencies and runs in Workers.
 */
import type { SqlDriver, SqlRow, SqlStatement, SqlValue } from "./index.ts";

/** The part of Cloudflare's `D1Database` the driver uses. */
export interface D1Like {
	prepare(query: string): D1PreparedLike;
	batch(statements: D1PreparedLike[]): Promise<unknown[]>;
}

export interface D1PreparedLike {
	bind(...values: unknown[]): D1PreparedLike;
	all(): Promise<{ readonly results: readonly unknown[]; readonly meta?: { readonly rows_read?: number } }>;
}

const d1RowsRead = (entry: unknown, fallback: number): number => {
	if (typeof entry === "object" && entry !== null && "meta" in entry) {
		const meta = (entry as { readonly meta?: { readonly rows_read?: unknown } }).meta;
		if (typeof meta?.rows_read === "number") return meta.rows_read;
	}
	return fallback;
};

/**
 * A driver over D1. `batch` is D1's own, which runs its statements in one transaction. When `onQuery` is given, each
 * statement reports its count and rows read (native `meta.rows_read` from D1 when present, else returned row count).
 */
export function d1Driver(database: D1Like, onQuery?: (statements: number, rowsRead: number) => void): SqlDriver {
	const prepared = (text: string, params: readonly SqlValue[] = []) =>
		params.length === 0 ? database.prepare(text) : database.prepare(text).bind(...params);
	return {
		dialect: "sqlite",
		async query<Row extends SqlRow>(text: string, params?: readonly SqlValue[]): Promise<Row[]> {
			const result = await prepared(text, params).all();
			onQuery?.(1, d1RowsRead(result, result.results.length));
			return result.results as Row[];
		},
		async batch(statements: readonly SqlStatement[]): Promise<void> {
			if (statements.length === 0) return;
			const results = await database.batch(statements.map((statement) => prepared(statement.sql, statement.params)));
			if (onQuery !== undefined) {
				let rowsRead = 0;
				for (const entry of results) rowsRead += d1RowsRead(entry, 0);
				onQuery(statements.length, rowsRead);
			}
		},
		async batchQuery(statements: readonly SqlStatement[]): Promise<SqlRow[][]> {
			if (statements.length === 0) return [];
			const results = await database.batch(statements.map((statement) => prepared(statement.sql, statement.params)));
			const out: SqlRow[][] = [];
			let rowsRead = 0;
			for (const entry of results) {
				const raw =
					typeof entry === "object" && entry !== null && "results" in entry
						? (entry as { readonly results?: unknown }).results
						: undefined;
				const rows = Array.isArray(raw) ? (raw as SqlRow[]) : [];
				out.push(rows);
				rowsRead += d1RowsRead(entry, rows.length);
			}
			onQuery?.(statements.length, rowsRead);
			return out;
		},
	};
}

/** A synchronous SQLite database: `node:sqlite`'s `DatabaseSync`, or Bun's `Database`. */
export interface SyncSqliteLike {
	exec(sql: string): unknown;
	prepare(sql: string): { all(...params: SqlValue[]): unknown[] };
}

/**
 * A driver over a synchronous SQLite database, for tests and single-process deployments. Each call runs to the end
 * before any other starts, so a batch in `BEGIN` … `COMMIT` cannot interleave with another.
 */
export function syncSqliteDriver(database: SyncSqliteLike): SqlDriver {
	return {
		dialect: "sqlite",
		async query<Row extends SqlRow>(text: string, params: readonly SqlValue[] = []): Promise<Row[]> {
			return database.prepare(text).all(...params) as Row[];
		},
		async batch(statements: readonly SqlStatement[]): Promise<void> {
			if (statements.length === 0) return;
			database.exec("BEGIN");
			try {
				for (const statement of statements) database.prepare(statement.sql).all(...(statement.params ?? []));
				database.exec("COMMIT");
			} catch (error) {
				database.exec("ROLLBACK");
				throw error;
			}
		},
		async batchQuery(statements: readonly SqlStatement[]): Promise<SqlRow[][]> {
			if (statements.length === 0) return [];
			database.exec("BEGIN");
			try {
				const out: SqlRow[][] = [];
				for (const statement of statements) {
					out.push(database.prepare(statement.sql).all(...(statement.params ?? [])) as SqlRow[]);
				}
				database.exec("COMMIT");
				return out;
			} catch (error) {
				database.exec("ROLLBACK");
				throw error;
			}
		},
	};
}
