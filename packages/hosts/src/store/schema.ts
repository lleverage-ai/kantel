/** The registry's tables and indexes in SQL, and how a database is brought to them. */
import type { SqlDriver } from "@kantel/sql";
import { isIndexStatement, migratePostgresIndexes } from "@kantel/sql/postgres-indexes";
import { hostReleasesSchema } from "../releases.ts";
import { BOOKING_STATES_SQL } from "./sql.ts";

/** The statements that make the registry's tables and indexes, on SQLite or on Postgres. */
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
		// Two partial indexes, for `placementSummaries` and for a microVM's admission under a vCPU cap
		// (`placeWithinVcpus`). A stopped or paused microVM keeps its placement, as its disk is still on the host, so a
		// create that read a host's every placement would read many that book nothing. By these indexes it reads only
		// live microVMs, and isolates with an owner. On SQLite each index also holds the fields those reads need, so
		// that they never go to the table.
		pg
			? `CREATE INDEX IF NOT EXISTS compute_placements_live_microvms ON compute_placements (host_id, sandbox_id) WHERE (data::jsonb ->> 'tier') = 'microvm' AND (data::jsonb ->> 'state') IN (${BOOKING_STATES_SQL})`
			: `CREATE INDEX IF NOT EXISTS compute_placements_live_microvms ON compute_placements (host_id, json_extract(data, '$.tier'), json_extract(data, '$.state'), sandbox_id, json_extract(data, '$.vcpus')) WHERE json_extract(data, '$.tier') = 'microvm' AND json_extract(data, '$.state') IN (${BOOKING_STATES_SQL})`,
		pg
			? "CREATE INDEX IF NOT EXISTS compute_placements_isolate_owners ON compute_placements (host_id) WHERE (data::jsonb ->> 'tier') = 'isolate' AND (data::jsonb ->> 'owner') IS NOT NULL"
			: "CREATE INDEX IF NOT EXISTS compute_placements_isolate_owners ON compute_placements (host_id, json_extract(data, '$.tier'), json_extract(data, '$.owner')) WHERE json_extract(data, '$.tier') = 'isolate' AND json_extract(data, '$.owner') IS NOT NULL",
		// Four partial indexes, for `occupying` and `fencedOn`. Almost no placement is in an upgrade or a move, owes a
		// cleanup or is fenced, so each index stays tiny. Without them, both reads would scan the whole of
		// `compute_placements`.
		`CREATE INDEX IF NOT EXISTS compute_placements_upgrade_target ON compute_placements (${upgradeTarget}) WHERE ${upgradeTarget} IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS compute_placements_move_target ON compute_placements (${moveTarget}) WHERE ${moveTarget} IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS compute_placements_cleanup_host ON compute_placements (${cleanupHost}) WHERE ${cleanupHost} IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS compute_placements_fenced_host ON compute_placements (host_id, created_at) WHERE ${fencedField} IS NOT NULL`,
		// When the latest kantel-host release was last checked for, shared by every replica
		// (`createSqlHostReleasesStore`).
		...hostReleasesSchema(dialect),
	];
}

/**
 * Creates the registry's tables and indexes where they are missing. On Postgres the tables are made in one batch under
 * a lock, as several gateways may start at once. The indexes are made after that, one gateway at a time and without
 * locking out writes, since the tables may be in use (`migratePostgresIndexes`, which says what it needs of `driver`).
 */
export async function migrateHosts(driver: SqlDriver): Promise<void> {
	const statements = hostsSchema(driver.dialect);
	if (driver.dialect !== "postgres") return driver.batch(statements.map((sql) => ({ sql })));
	const tables = statements.filter((sql) => !isIndexStatement(sql));
	await driver.batch([{ sql: "SELECT pg_advisory_xact_lock(7316102024)" }, ...tables.map((sql) => ({ sql }))]);
	await migratePostgresIndexes(driver, ["compute_placements"], statements.filter(isIndexStatement));
}
