/** The registry's tables and indexes in SQL, and how a database is brought to them. */
import type { SqlDriver } from "@kantel/sql";
import { isIndexStatement, migratePostgresIndexes } from "@kantel/sql/postgres-indexes";
import { hostReleasesSchema } from "../releases.ts";
import { BOOKING_STATES_SQL } from "./sql.ts";

/** The registry's tables and indexes, for SQLite and Postgres alike. */
export function hostsSchema(dialect: SqlDriver["dialect"]): string[] {
	const pg = dialect === "postgres";
	const real = pg ? "DOUBLE PRECISION" : "REAL";
	const upgradeTarget = pg ? "(data::jsonb -> 'upgrade' ->> 'target')" : "json_extract(data, '$.upgrade.target')";
	const moveTarget = pg ? "(data::jsonb -> 'move' ->> 'target')" : "json_extract(data, '$.move.target')";
	const cleanupHost = pg ? "(data::jsonb -> 'cleanup' ->> 'hostId')" : "json_extract(data, '$.cleanup.hostId')";
	const fencedField = pg ? "(data::jsonb -> 'fenced')" : "json_extract(data, '$.fenced')";
	return [
		`CREATE TABLE IF NOT EXISTS compute_host_join_tokens (
			hash TEXT PRIMARY KEY,
			id TEXT NOT NULL UNIQUE,
			expires_at ${real} NOT NULL,
			used_at ${real},
			data TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS compute_hosts (
			id TEXT PRIMARY KEY,
			credential_hash TEXT NOT NULL UNIQUE,
			joined_at ${real} NOT NULL,
			data TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS compute_placements (
			sandbox_id TEXT PRIMARY KEY,
			host_id TEXT NOT NULL,
			created_at ${real} NOT NULL,
			data TEXT NOT NULL
		)`,
		"CREATE INDEX IF NOT EXISTS compute_placements_host ON compute_placements (host_id, created_at)",
		// Partial indexes for `placementSummaries` and `placeWithinVcpus`: stopped and paused microVMs stay in
		// `compute_placements` for disk accounting, so a create reads only live microVMs and isolates with an owner.
		// SQLite includes the predicate expressions and `vcpus`/`owner` so both reads stay covering index scans.
		pg
			? `CREATE INDEX IF NOT EXISTS compute_placements_live_microvms ON compute_placements (host_id, sandbox_id) WHERE (data::jsonb ->> 'tier') = 'microvm' AND (data::jsonb ->> 'state') IN (${BOOKING_STATES_SQL})`
			: `CREATE INDEX IF NOT EXISTS compute_placements_live_microvms ON compute_placements (host_id, json_extract(data, '$.tier'), json_extract(data, '$.state'), sandbox_id, json_extract(data, '$.vcpus')) WHERE json_extract(data, '$.tier') = 'microvm' AND json_extract(data, '$.state') IN (${BOOKING_STATES_SQL})`,
		pg
			? "CREATE INDEX IF NOT EXISTS compute_placements_isolate_owners ON compute_placements (host_id) WHERE (data::jsonb ->> 'tier') = 'isolate' AND (data::jsonb ->> 'owner') IS NOT NULL"
			: "CREATE INDEX IF NOT EXISTS compute_placements_isolate_owners ON compute_placements (host_id, json_extract(data, '$.tier'), json_extract(data, '$.owner')) WHERE json_extract(data, '$.tier') = 'isolate' AND json_extract(data, '$.owner') IS NOT NULL",
		// Partial indexes for `occupying(hostId)` and `fencedOn(hostId)`: almost no placements are mid-upgrade, mid-move,
		// awaiting cleanup, or fenced, so each stays tiny and avoids scanning `compute_placements`.
		`CREATE INDEX IF NOT EXISTS compute_placements_upgrade_target ON compute_placements (${upgradeTarget}) WHERE ${upgradeTarget} IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS compute_placements_move_target ON compute_placements (${moveTarget}) WHERE ${moveTarget} IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS compute_placements_cleanup_host ON compute_placements (${cleanupHost}) WHERE ${cleanupHost} IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS compute_placements_fenced_host ON compute_placements (host_id, created_at) WHERE ${fencedField} IS NOT NULL`,
		// When the latest kantel-host release was last checked, for every replica (`createSqlHostReleasesStore`).
		...hostReleasesSchema(dialect),
	];
}

/**
 * Creates the registry's tables and indexes if they are missing. On Postgres the tables are made in one batch under a
 * lock, then the indexes without locking out writes, one gateway at a time (`migratePostgresIndexes`, which says what it
 * asks of `driver`).
 */
export async function migrateHosts(driver: SqlDriver): Promise<void> {
	const statements = hostsSchema(driver.dialect);
	if (driver.dialect !== "postgres") return driver.batch(statements.map((sql) => ({ sql })));
	const tables = statements.filter((sql) => !isIndexStatement(sql));
	await driver.batch([{ sql: "SELECT pg_advisory_xact_lock(7316102024)" }, ...tables.map((sql) => ({ sql }))]);
	await migratePostgresIndexes(driver, ["compute_placements"], statements.filter(isIndexStatement));
}
