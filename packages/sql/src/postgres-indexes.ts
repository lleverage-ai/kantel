import type { SqlDriver } from "./index.ts";

/** One gateway at a time builds indexes, whatever the table: an unfinished build elsewhere is not a failed one. */
const BUILD_LOCK = 7316102027;

const TURN_WAIT_MS = 250;

/** How many times a build Postgres ended to break a deadlock (`40P01`) is begun again. */
const DEADLOCK_RETRIES = 5;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const createdBy = (sql: string) => /^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)/.exec(sql)?.[1];
const isUniqueCreate = (sql: string) => /^CREATE UNIQUE INDEX IF NOT EXISTS \w+/.test(sql);
const droppedBy = (sql: string) => /^DROP INDEX IF EXISTS (\w+)/.exec(sql)?.[1];

/** Whether a statement creates or drops an index, so belongs to `migratePostgresIndexes` and not to a batch. */
export const isIndexStatement = (sql: string): boolean => createdBy(sql) !== undefined || droppedBy(sql) !== undefined;

function isDeadlock(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { code, cause } = error as { code?: unknown; cause?: unknown };
	return code === "40P01" || (cause !== undefined && cause !== error && isDeadlock(cause));
}

function isUniqueViolation(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { code, cause } = error as { code?: unknown; cause?: unknown };
	return code === "23505" || (cause !== undefined && cause !== error && isUniqueViolation(cause));
}

export interface MigratePostgresIndexesOptions {
	/**
	 * Replaced indexes (`oldName -> replacementName`): an old index is dropped only once its replacement is valid in
	 * `pg_index`, so uniqueness is never lost if a replacement build fails or has not finished.
	 */
	readonly replaces?: Readonly<Record<string, string>>;
}

/**
 * Runs those of `statements` (`CREATE INDEX IF NOT EXISTS …` and `DROP INDEX IF EXISTS …`, on `tables`) that are still
 * owed, creates before drops and each `CONCURRENTLY`, so the tables take writes throughout. An index a build left
 * unfinished (invalid) is dropped and built again. If a `CREATE UNIQUE INDEX` fails with a unique violation (`23505`),
 * its invalid leftover is dropped and any old index it replaces is kept so duplicates don't stop the gateway.
 *
 * Gateways starting together take turns, by a lock the connection holds, so `driver` must keep to one connection and
 * not be inside a transaction. The turn is asked for again and again rather than waited for: a waiting statement holds
 * a snapshot, which the build in progress would wait for in its turn.
 */
export async function migratePostgresIndexes(
	driver: SqlDriver,
	tables: readonly string[],
	statements: readonly string[],
	options?: MigratePostgresIndexesOptions,
): Promise<void> {
	const creates: { readonly name: string; readonly sql: string; readonly unique: boolean }[] = [];
	const drops: { readonly name: string }[] = [];
	for (const sql of statements) {
		const dropped = droppedBy(sql);
		if (dropped !== undefined) {
			drops.push({ name: dropped });
			continue;
		}
		const created = createdBy(sql);
		if (created === undefined) throw new Error(`Not an index statement: ${sql}`);
		creates.push({
			name: created,
			sql: sql.replace("INDEX IF NOT EXISTS", "INDEX CONCURRENTLY IF NOT EXISTS"),
			unique: isUniqueCreate(sql),
		});
	}
	const replaces = options?.replaces;

	const readValid = async (): Promise<Map<string, boolean>> => {
		const rows = await driver.query<{ name: string; valid: boolean }>(
			`SELECT c.relname AS name, i.indisvalid AS valid
			FROM pg_index i
			JOIN pg_class c ON c.oid = i.indexrelid
			JOIN pg_class t ON t.oid = i.indrelid
			JOIN pg_namespace n ON n.oid = t.relnamespace
			WHERE t.relname IN (${tables.map(() => "?").join(", ")}) AND n.nspname = current_schema()`,
			tables,
		);
		return new Map(rows.map((row) => [row.name, row.valid === true]));
	};

	const hasWork = (valid: ReadonlyMap<string, boolean>): boolean =>
		creates.some(({ name }) => valid.get(name) !== true) ||
		drops.some(({ name }) => {
			if (!valid.has(name)) return false;
			const replacement = replaces?.[name];
			return replacement === undefined || valid.get(replacement) === true;
		});

	if (!hasWork(await readValid())) return;
	const locked = async (call: string) =>
		(await driver.query<{ ok: boolean }>(`SELECT ${call}(${BUILD_LOCK}) AS ok`))[0]?.ok === true;
	while (!(await locked("pg_try_advisory_lock"))) await pause(TURN_WAIT_MS);
	try {
		const failedUnique = new Set<string>();
		for (let tried = 0; ; tried++) {
			try {
				const before = await readValid();
				let built = false;
				for (const { name, sql, unique } of creates) {
					if (before.get(name) === true || failedUnique.has(name)) continue;
					if (before.has(name)) await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
					try {
						await driver.query(sql);
						built = true;
					} catch (error) {
						if (unique && isUniqueViolation(error)) {
							// A failed CONCURRENTLY build leaves an invalid index behind; remove it and keep any old one.
							await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
							failedUnique.add(name);
							console.warn(
								`kantel: could not build unique index ${name} because existing rows collide; keeping any previous index`,
							);
							continue;
						}
						throw error;
					}
				}
				if (drops.length > 0) {
					const after = built ? await readValid() : before;
					for (const { name } of drops) {
						if (!after.has(name)) continue;
						const replacement = replaces?.[name];
						if (replacement !== undefined && after.get(replacement) !== true) continue;
						await driver.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
					}
				}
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
