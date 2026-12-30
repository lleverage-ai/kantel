import type { SqlDriver } from "./index.ts";

/** One gateway at a time builds indexes, whatever the table: an unfinished build elsewhere is not a failed one. */
const BUILD_LOCK = 7316102025;

const TURN_WAIT_MS = 250;

/** How many times a build Postgres ended to break a deadlock (`40P01`) is begun again. */
const DEADLOCK_RETRIES = 5;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const createdBy = (sql: string) => /^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)/.exec(sql)?.[1];
const droppedBy = (sql: string) => /^DROP INDEX IF EXISTS (\w+)/.exec(sql)?.[1];

/** Whether a statement creates or drops an index, so belongs to `migratePostgresIndexes` and not to a batch. */
export const isIndexStatement = (sql: string): boolean => createdBy(sql) !== undefined || droppedBy(sql) !== undefined;

function isDeadlock(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { code, cause } = error as { code?: unknown; cause?: unknown };
	return code === "40P01" || (cause !== undefined && cause !== error && isDeadlock(cause));
}

/**
 * Runs those of `statements` (`CREATE INDEX IF NOT EXISTS …` and `DROP INDEX IF EXISTS …`, on `tables`) that are still
 * owed, in order and each `CONCURRENTLY`, so the tables take writes throughout. An index a build left unfinished
 * (invalid) is dropped and built again.
 *
 * Gateways starting together take turns, by a lock the connection holds, so `driver` must keep to one connection and
 * not be inside a transaction. The turn is asked for again and again rather than waited for: a waiting statement holds
 * a snapshot, which the build in progress would wait for in its turn.
 */
export async function migratePostgresIndexes(
	driver: SqlDriver,
	tables: readonly string[],
	statements: readonly string[],
): Promise<void> {
	/** What is left to do, as statements that lock out nobody. */
	const owed = async (): Promise<string[]> => {
		const rows = await driver.query<{ name: string; valid: boolean }>(
			`SELECT c.relname AS name, i.indisvalid AS valid
			FROM pg_index i
			JOIN pg_class c ON c.oid = i.indexrelid
			JOIN pg_class t ON t.oid = i.indrelid
			JOIN pg_namespace n ON n.oid = t.relnamespace
			WHERE t.relname IN (${tables.map(() => "?").join(", ")}) AND n.nspname = current_schema()`,
			tables,
		);
		const valid = new Map(rows.map((row) => [row.name, row.valid === true]));
		return statements.flatMap((sql) => {
			const dropped = droppedBy(sql);
			if (dropped !== undefined) return valid.has(dropped) ? [`DROP INDEX CONCURRENTLY IF EXISTS ${dropped}`] : [];
			const created = createdBy(sql);
			if (created === undefined) throw new Error(`Not an index statement: ${sql}`);
			if (valid.get(created) === true) return [];
			const create = sql.replace("INDEX IF NOT EXISTS", "INDEX CONCURRENTLY IF NOT EXISTS");
			return valid.has(created) ? [`DROP INDEX CONCURRENTLY IF EXISTS ${created}`, create] : [create];
		});
	};

	if ((await owed()).length === 0) return;
	const locked = async (call: string) =>
		(await driver.query<{ ok: boolean }>(`SELECT ${call}(${BUILD_LOCK}) AS ok`))[0]?.ok === true;
	while (!(await locked("pg_try_advisory_lock"))) await pause(TURN_WAIT_MS);
	try {
		for (let tried = 0; ; tried++) {
			try {
				for (const sql of await owed()) await driver.query(sql);
				break;
			} catch (error) {
				// Such as with a gateway of an older release starting, which builds its indexes in a transaction.
				if (!isDeadlock(error) || tried >= DEADLOCK_RETRIES) throw error;
				await pause(TURN_WAIT_MS);
			}
		}
	} finally {
		// A broken connection has let go of the lock already, and its error is the one to report.
		await locked("pg_advisory_unlock").catch(() => undefined);
	}
}
