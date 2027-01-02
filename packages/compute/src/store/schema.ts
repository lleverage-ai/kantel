/**
 * The SQL store's table and indexes, and how a store out there is brought to them (`migrateComputeStore`). Every kind of
 * record is in the one table, so they are all here, each index beside the reads it is for.
 */
import type { SqlDriver } from "@kantel/sql";
import { isIndexStatement, migratePostgresIndexes } from "@kantel/sql/postgres-indexes";
import { LOSS_RECOVERY_SANDBOX_STATES, PLACED_SANDBOX_STATES, UNDELETED_SANDBOX_STATES } from "./sandboxes.ts";
import { lastRunEnd, outboxDueSql, SQLITE_LABELS, snapshotOf, textField } from "./sql.ts";

/** The advisory lock a Postgres migration takes, so two gateways starting at once don't race to create the table. */
const MIGRATE_LOCK = "SELECT pg_advisory_xact_lock(7316102020)";
/**
 * Postgres safe JSONB cast for expression indexes and queries: returns `raw::jsonb` on the fast path, and on
 * `\u0000` (`22P05`) or lone UTF-16 surrogates (`22P02`) replaces only those invalid escape sequences with U+FFFD so
 * clean metadata fields (`accountId`, `sandboxId`, `state`, timestamps) stay indexed and queryable while the raw
 * `data` TEXT column stays untouched. Falls back to NULL if `raw` is not JSON at all, so writes never fail.
 *
 * Not for parallel plans: catching an error starts a subtransaction, which Postgres before 17 refuses in one, so a
 * query it chose such a plan for would fail.
 */
const POSTGRES_SAFE_JSONB_FN = String.raw`CREATE OR REPLACE FUNCTION compute_api_jsonb(raw text) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL UNSAFE AS $$
BEGIN
	RETURN raw::jsonb;
EXCEPTION WHEN invalid_text_representation OR untranslatable_character THEN
	BEGIN
		RETURN regexp_replace(
			raw,
			'((^|[^\\])(\\\\)*)(\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2}))+',
			'\1\\ufffd',
			'g'
		)::jsonb;
	EXCEPTION WHEN invalid_text_representation OR untranslatable_character THEN
		RETURN NULL;
	END;
END;
$$`;

/**
 * The store's table, sequence, safe cast function and indexes. Every statement is `IF NOT EXISTS` (or `IF EXISTS`), so
 * migrating again is harmless.
 *
 * Every secondary index beyond `compute_api_records_order` is scoped to its own kind (`WHERE kind = '...'`), so busy
 * kinds never pay for another kind's indexes on write and each index builds over only its own kind's rows.
 *
 * On Postgres, every query index uses `compute_api_jsonb(data)` so records holding escaped NULs or lone surrogates
 * still write and index cleanly, and `migrateComputeStore` builds each missing index `CONCURRENTLY` outside a
 * transaction so an existing large table is never write-locked. Older replicas writing the same 5 columns keep every
 * expression index automatically maintained during rolling upgrades and rollbacks.
 *
 * Obsolete unscoped / overlapping indexes are listed with `DROP INDEX IF EXISTS` and dropped only after every
 * replacement index exists.
 */
export function computeStoreSchema(dialect: SqlDriver["dialect"]): string[] {
	const pg = dialect === "postgres";
	const seq = pg ? "BIGINT" : "INTEGER";
	const str = (name: string) => textField(pg, name);
	const num = (name: string) =>
		pg ? `((compute_api_jsonb(data) ->> '${name}')::double precision)` : `json_extract(data, '$.${name}')`;
	// SQLite partial indexes start with `kind` so SQLite (which has no statistics here) prefers them over
	// `compute_api_records_order` for multi-value `IN` reads; Postgres omits the constant `kind` column from the key.
	const k = (cols: string) => (pg ? cols : `kind, ${cols}`);
	// A name on Postgres, for its unique indexes: the few records the safe cast can't take at all (an escaped NUL, a
	// backslash, then another) would have none, and so never clash, so the plain cast refuses them as they are written.
	const nameOrRefuse = `COALESCE(${str("name")}, data::jsonb ->> 'name')`;
	return [
		...(pg ? ["CREATE SEQUENCE IF NOT EXISTS compute_api_records_seq", POSTGRES_SAFE_JSONB_FN] : []),
		`CREATE TABLE IF NOT EXISTS compute_api_records (
			kind TEXT NOT NULL,
			id TEXT NOT NULL,
			seq ${seq} NOT NULL,
			version INTEGER NOT NULL,
			data TEXT NOT NULL,
			PRIMARY KEY (kind, id)
		)`,
		// Universal kind-order index: full-kind `list()`, `listNewest()`, `egressWrites.pruneDeleted`, SQLite `MAX(seq)`.
		"CREATE INDEX IF NOT EXISTS compute_api_records_order ON compute_api_records (kind, seq)",
		// Removed E2E chain (#784): drop its old index and entries.
		pg ? "DROP INDEX IF EXISTS compute_api_records_e2e_chain" : "DROP INDEX IF EXISTS compute_api_records_by_space",
		"DELETE FROM compute_api_records WHERE kind = 'e2eChain'",
		// Uniqueness constraints: Postgres indexes `compute_api_jsonb(data)` so lists by account/owner seek here and
		// records with escaped NULs or lone surrogates write cleanly; the old `data::jsonb` names are dropped below once
		// these are valid (`POSTGRES_REPLACED_UNIQUE`). SQLite's stay as they are.
		pg
			? `CREATE UNIQUE INDEX IF NOT EXISTS compute_api_records_environments_by_account_name ON compute_api_records (${str("accountId")}, ${nameOrRefuse}) WHERE kind = 'environments'`
			: "CREATE UNIQUE INDEX IF NOT EXISTS compute_api_records_environment_name ON compute_api_records (json_extract(data, '$.accountId'), json_extract(data, '$.name')) WHERE kind = 'environments'",
		pg
			? `CREATE UNIQUE INDEX IF NOT EXISTS compute_api_records_templates_by_account_name ON compute_api_records (${str("accountId")}, ${nameOrRefuse}) WHERE kind = 'templates'`
			: "CREATE UNIQUE INDEX IF NOT EXISTS compute_api_records_template_name ON compute_api_records (json_extract(data, '$.accountId'), json_extract(data, '$.name')) WHERE kind = 'templates'",
		pg
			? `CREATE UNIQUE INDEX IF NOT EXISTS compute_api_records_pools_by_owner_name ON compute_api_records (${str("owner")}, ${nameOrRefuse}) WHERE kind = 'pools'`
			: "CREATE UNIQUE INDEX IF NOT EXISTS compute_api_records_pool_name ON compute_api_records (json_extract(data, '$.owner'), json_extract(data, '$.name')) WHERE kind = 'pools'",
		// Auth sign-in lookups (`auth.ts`) and per-account/per-user listings, scoped to their kinds.
		`CREATE INDEX IF NOT EXISTS compute_api_records_api_keys_by_secret_hash ON compute_api_records (${k(str("secretHash"))}) WHERE kind = 'apiKeys'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_api_keys_by_account ON compute_api_records (${k(`${str("accountId")}, seq`)}) WHERE kind = 'apiKeys'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_personal_tokens_by_secret_hash ON compute_api_records (${k(str("secretHash"))}) WHERE kind = 'personalTokens'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_personal_tokens_by_user ON compute_api_records (${k(`${str("userId")}, seq`)}) WHERE kind = 'personalTokens'`,
		// Memberships: per-user sign-in / console boot and per-account member lists & teardown.
		`CREATE INDEX IF NOT EXISTS compute_api_records_members_by_user ON compute_api_records (${k(`${str("userId")}, seq`)}) WHERE kind = 'members'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_members_by_account ON compute_api_records (${k(`${str("accountId")}, seq`)}) WHERE kind = 'members'`,
		// Account deletions & host evacuations: duty scans over active rows only.
		`CREATE INDEX IF NOT EXISTS compute_api_records_deletions_by_stage ON compute_api_records (${k(`${str("stage")}, seq`)}) WHERE kind = 'deletions'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_evacuations_by_state ON compute_api_records (${k(`${str("state")}, seq`)}) WHERE kind = 'evacuations'`,
		// Disk holders by host (each capacity report) and by object (template/sticky placement).
		`CREATE INDEX IF NOT EXISTS compute_api_records_disk_holders_by_host ON compute_api_records (${k(`${str("hostId")}, seq`)}) WHERE kind = 'diskHolders'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_disk_holders_by_object ON compute_api_records (${k(`${str("objectId")}, seq`)}) WHERE kind = 'diskHolders'`,
		// Sandboxes: account lists, state sweeps, host ticks/views, account teardown paging, snapshot uses, usage runs.
		// SQLite's has their labels too, so a list by label looks for them in the index alone.
		`CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_by_account_state ON compute_api_records (${k(`${str("accountId")}, ${str("state")}, seq${pg ? "" : `, ${SQLITE_LABELS}`}`)}) WHERE kind = 'sandboxes'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_by_state ON compute_api_records (${k(`${str("state")}, seq`)}) WHERE kind = 'sandboxes'`,
		// Sweep read of live sandboxes (`listSandboxesForSweep`): covering on SQLite so overflow pages / `samples` are
		// never touched; compact partial `(seq)` index on Postgres skipping deleted/stopped/paused/lost rows.
		pg
			? `CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_sweep ON compute_api_records (seq) WHERE kind = 'sandboxes' AND ${str("state")} IN ('starting', 'stopping', 'error', 'deleting', 'running')`
			: "CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_sweep ON compute_api_records (kind, seq, id, json_extract(data, '$.state'), json_extract(data, '$.type'), json_extract(data, '$.hostId'), json_extract(data, '$.latestSnapshotId'), json_extract(data, '$.stopsAt'), json_extract(data, '$.stopFor'), json_extract(data, '$.stopClaimedAt'), json_extract(data, '$.idleStopMinutes'), json_extract(data, '$.lastActiveAt'), json_extract(data, '$.startedAt'), json_extract(data, '$.egressRevision'), json_extract(data, '$.egressApplied'), json_extract(data, '$.signingFloor'), json_extract(data, '$.signingApplied'), json_extract(data, '$.signingAppliedState'), json_extract(data, '$.environmentId'), json_extract(data, '$.environmentIds'), json_extract(data, '$.memoryDropped.at'), json_extract(data, '$.moving.heartbeatAt'), json_extract(data, '$.upgrading.heartbeatAt'), json_extract(data, '$.booting.heartbeatAt'), json_extract(data, '$.recreating.heartbeatAt'), json_extract(data, '$.deleteOwed.at'), json_extract(data, '$.deleteOwed.claimedAt'), json_extract(data, '$.losing') IS NOT NULL, json_extract(data, '$.lostEvent') IS NOT NULL) WHERE kind = 'sandboxes' AND json_extract(data, '$.state') IN ('starting', 'stopping', 'error', 'deleting', 'running')",
		`CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_by_host_state ON compute_api_records (${k(`${str("hostId")}, ${str("state")}, seq`)}) WHERE kind = 'sandboxes'`,
		// Covering index on SQLite for 5 s usage ticks (`listHostSandboxesForUsage`) so full sandbox JSON is never read.
		...(pg
			? []
			: [
					`CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_host_usage ON compute_api_records (kind, json_extract(data, '$.hostId'), json_extract(data, '$.state'), id, json_extract(data, '$.oomKills')) WHERE kind = 'sandboxes' AND json_extract(data, '$.state') IN (${PLACED_SANDBOX_STATES.map((state) => `'${state}'`).join(", ")})`,
				]),
		// Sparse partial index for `markLostHosts` recovery (`listSandboxesForLossRecovery`): zero rows in steady state
		// so recovering interrupted recreates or losses never scans every undeleted sandbox.
		pg
			? `CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_loss_recovery ON compute_api_records (seq) WHERE kind = 'sandboxes' AND ${str("state")} IN (${LOSS_RECOVERY_SANDBOX_STATES.map((state) => `'${state}'`).join(", ")}) AND ((compute_api_jsonb(data) -> 'recreating') IS NOT NULL OR (compute_api_jsonb(data) -> 'losing') IS NOT NULL OR (compute_api_jsonb(data) -> 'lostEvent') IS NOT NULL)`
			: `CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_loss_recovery ON compute_api_records (kind, seq) WHERE kind = 'sandboxes' AND json_extract(data, '$.state') IN (${LOSS_RECOVERY_SANDBOX_STATES.map((state) => `'${state}'`).join(", ")}) AND (json_extract(data, '$.recreating') IS NOT NULL OR json_extract(data, '$.losing') IS NOT NULL OR json_extract(data, '$.lostEvent') IS NOT NULL)`,
		// Sparse covering index of undeleted microVMs lacking `capabilities.ports`: zero rows in steady state so cold-start `grantPorts` reads nothing.
		pg
			? "CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_missing_ports ON compute_api_records (id) WHERE kind = 'sandboxes' AND (compute_api_jsonb(data) ->> 'type') = 'microvm' AND (compute_api_jsonb(data) ->> 'state') <> 'deleted' AND COALESCE((compute_api_jsonb(data) -> 'capabilities' ->> 'ports')::boolean, false) = false"
			: `CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_missing_ports ON compute_api_records (kind, json_extract(data, '$.type'), COALESCE(json_extract(data, '$.capabilities.ports'), 0), json_extract(data, '$.state'), id) WHERE kind = 'sandboxes' AND json_extract(data, '$.type') = 'microvm' AND json_extract(data, '$.state') IN (${UNDELETED_SANDBOX_STATES.map((state) => `'${state}'`).join(", ")}) AND COALESCE(json_extract(data, '$.capabilities.ports'), 0) = 0`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_by_account_seq ON compute_api_records (${k(`${str("accountId")}, seq`)}) WHERE kind = 'sandboxes'`,
		// Postgres's by the snapshot upgraded into first, which few have: a snapshot's uses are a seek among the rest, and
		// those few. SQLite's, which reads no more than the index either way, is as large stores have it already.
		`CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_by_snapshot_source ON compute_api_records (${k(
			[
				str("accountId"),
				...(pg ? (["upgradedFrom", "source"] as const) : (["source", "upgradedFrom"] as const)).map((field) =>
					snapshotOf(pg, field),
				),
			].join(", "),
		)}) WHERE kind = 'sandboxes' AND (${snapshotOf(pg, "source")} IS NOT NULL OR ${snapshotOf(pg, "upgradedFrom")} IS NOT NULL)`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_deleted_by_last_run ON compute_api_records (${k(`${str("accountId")}, ${lastRunEnd(pg)}, seq`)}) WHERE kind = 'sandboxes' AND ${str("state")} = 'deleted'`,
		// Snapshots: by ref, kind/state expiry & copy sweeps, newest-first paging (account, account+kind, sandbox), sandbox state.
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_by_ref ON compute_api_records (${k(`${str("ref")}, seq`)}) WHERE kind = 'snapshots'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_by_kind_state ON compute_api_records (${k(`${str("kind")}, ${str("state")}, seq`)}) WHERE kind = 'snapshots'`,
		// Ready automatic snapshots with an `expiresAt`, ordered by when they expire so expiry sweeps touch none not yet due.
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_automatic_ready_expires ON compute_api_records (${k(`${num("expiresAt")}, seq`)}) WHERE kind = 'snapshots' AND ${str("kind")} = 'automatic' AND ${str("state")} = 'ready' AND ${num("expiresAt")} IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_by_state ON compute_api_records (${k(`${str("state")}, seq`)}) WHERE kind = 'snapshots'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_by_sandbox_created ON compute_api_records (${k(`${str("sandboxId")}, ${num("createdAt")} DESC, seq DESC`)}) WHERE kind = 'snapshots'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_by_account_kind_created ON compute_api_records (${k(`${str("accountId")}, ${str("kind")}, ${num("createdAt")} DESC, seq DESC`)}) WHERE kind = 'snapshots'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_by_account_created ON compute_api_records (${k(`${str("accountId")}, ${num("createdAt")} DESC, seq DESC`)}) WHERE kind = 'snapshots'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_by_sandbox_kind_state ON compute_api_records (${k(`${str("sandboxId")}, ${str("kind")}, ${str("state")}, seq`)}) WHERE kind = 'snapshots'`,
		// Events & outbox: newest-first by account or sandbox, account teardown.
		`CREATE INDEX IF NOT EXISTS compute_api_records_events_by_account_seq ON compute_api_records (${k(`${str("accountId")}, seq`)}) WHERE kind = 'events'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_events_by_sandbox_seq ON compute_api_records (${k(`${str("sandboxId")}, seq`)}) WHERE kind = 'events'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_event_outbox_by_account ON compute_api_records (${k(str("accountId"))}) WHERE kind = 'eventOutbox'`,
		// Outbox records by when they fall due (`outboxDue`): a drain reads those that are, and when the next is.
		`CREATE INDEX IF NOT EXISTS compute_api_records_event_outbox_due ON compute_api_records (${k(`(${outboxDueSql(pg)}), seq`)}) WHERE kind = 'eventOutbox'`,
		// Webhooks: account + enabled lookup for `sqlEventWrites` (no cross-account LIKE scan) and `webhooks.list`.
		`CREATE INDEX IF NOT EXISTS compute_api_records_webhooks_by_account ON compute_api_records (${k(`${str("accountId")}, ${str("enabled")}`)}) WHERE kind = 'webhooks'`,
		// Deliveries: newest-first per webhook, pending due queue, finished retention prune, account teardown.
		`CREATE INDEX IF NOT EXISTS compute_api_records_deliveries_by_webhook_created ON compute_api_records (${k(`${str("webhookId")}, ${num("createdAt")} DESC, seq DESC`)}) WHERE kind = 'deliveries'`,
		// SQLite's says whose each is, so those of a webhook left out are passed over in the index alone.
		`CREATE INDEX IF NOT EXISTS compute_api_records_deliveries_pending_due ON compute_api_records (${k(`(COALESCE(${num("nextAttemptAt")}, 0)), seq${pg ? "" : `, ${str("webhookId")}`}`)}) WHERE kind = 'deliveries' AND ${str("state")} = 'pending'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_deliveries_by_account ON compute_api_records (${k(str("accountId"))}) WHERE kind = 'deliveries'`,
		// Commands: covering IDs for newest-first paging, running/killed per sandbox.
		`CREATE INDEX IF NOT EXISTS compute_api_records_commands_by_sandbox_started ON compute_api_records (${k(`${str("sandboxId")}, ${num("startedAt")} DESC, seq DESC, id`)}) WHERE kind = 'commands'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_commands_by_sandbox_state ON compute_api_records (${k(`${str("sandboxId")}, ${str("state")}, seq`)}) WHERE kind = 'commands'`,
		// Egress: per-sandbox trim & list, newest-first account page, what arrived in an account, account teardown.
		`CREATE INDEX IF NOT EXISTS compute_api_records_egress_by_sandbox_at ON compute_api_records (${k(`${str("sandboxId")}, ${num("at")} DESC, seq DESC`)}) WHERE kind = 'egress'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_egress_by_account_at ON compute_api_records (${k(`${str("accountId")}, ${num("at")} DESC, seq DESC`)}) WHERE kind = 'egress'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_egress_by_account ON compute_api_records (${k(`${str("accountId")}, seq`)}) WHERE kind = 'egress'`,
		// Samples kept beside sandboxes: account teardown.
		`CREATE INDEX IF NOT EXISTS compute_api_records_sandbox_samples_by_account ON compute_api_records (${k(str("accountId"))}) WHERE kind = 'sandboxSamples'`,
		// Usage claims, idempotency prefix teardown & GitHub runners.
		`CREATE INDEX IF NOT EXISTS compute_api_records_usage_claims_keep_until ON compute_api_records (${k(num("keepUntil"))}) WHERE kind = 'usageClaims'`,
		// Postgres's primary key uses the database's collation, which can't serve a binary prefix range when non-C.
		// SQLite's primary key is already binary, so no new SQLite index is added.
		...(pg
			? [
					"CREATE INDEX IF NOT EXISTS compute_api_records_idempotency_by_prefix ON compute_api_records (id COLLATE \"C\") WHERE kind = 'idempotency'",
				]
			: []),
		`CREATE INDEX IF NOT EXISTS compute_api_records_github_runners_by_account ON compute_api_records (${k(`${str("accountId")}, seq`)}) WHERE kind = 'githubRunners'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_runner_jobs_by_integration_state ON compute_api_records (${k(`${str("integrationId")}, ${str("state")}, seq`)}) WHERE kind = 'githubRunnerJobs'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_runner_jobs_by_queued ON compute_api_records (${k(`${str("integrationId")}, ${num("queuedAt")} DESC, ${num("jobId")} DESC`)}) WHERE kind = 'githubRunnerJobs'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_runner_jobs_ended_updated_at ON compute_api_records (${k(`${str("integrationId")}, ${str("state")}, ${num("updatedAt")}`)}) WHERE kind = 'githubRunnerJobs' AND ${str("state")} IN ('completed', 'ignored')`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_runner_machines_by_integration ON compute_api_records (${k(`${str("integrationId")}, seq`)}) WHERE kind = 'githubRunnerMachines'`,
		// Templates' snapshots and versions, sticky disks and their versions, and bundles.
		`CREATE INDEX IF NOT EXISTS compute_api_records_template_snapshots_by_template ON compute_api_records (${k(`${str("templateId")}, seq`)}) WHERE kind = 'templateSnapshots'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_template_snapshots_by_account ON compute_api_records (${k(`${str("accountId")}, seq`)}) WHERE kind = 'templateSnapshots'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_template_snapshots_by_state ON compute_api_records (${k(`${str("state")}, seq`)}) WHERE kind = 'templateSnapshots'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_template_versions_by_template ON compute_api_records (${k(`${str("templateId")}, seq`)}) WHERE kind = 'templateVersions'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_sticky_disks_by_account ON compute_api_records (${k(`${str("accountId")}, seq`)}) WHERE kind = 'stickyDisks'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_sticky_disk_versions_by_disk ON compute_api_records (${k(`${str("diskId")}, seq`)}) WHERE kind = 'stickyDiskVersions'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_sticky_disk_versions_by_account ON compute_api_records (${k(`${str("accountId")}, seq`)}) WHERE kind = 'stickyDiskVersions'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_bundles_by_account ON compute_api_records (${k(`${str("accountId")}, seq`)}) WHERE kind = 'bundles'`,
		// File URLs & device logins.
		`CREATE INDEX IF NOT EXISTS compute_api_records_file_urls_expires_at ON compute_api_records (${k(num("expiresAt"))}) WHERE kind = 'fileUrls'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_device_logins_expires_at ON compute_api_records (${k(num("expiresAt"))}) WHERE kind = 'deviceLogins'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_device_logins_pending_expires ON compute_api_records (${k(`${str("state")}, ${num("expiresAt")}`)}) WHERE kind = 'deviceLogins' AND ${str("state")} = 'pending'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_device_logins_user_code ON compute_api_records (${k(str("userCode"))}) WHERE kind = 'deviceLogins' AND ${str("userCode")} IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_device_logins_personal_user_code ON compute_api_records (${k(str("personalUserCode"))}) WHERE kind = 'deviceLogins' AND ${str("personalUserCode")} IS NOT NULL`,
		// Replaced unscoped / overlapping indexes — dropped only after every replacement index above exists.
		...(pg
			? [
					"DROP INDEX IF EXISTS compute_api_records_environment_name",
					"DROP INDEX IF EXISTS compute_api_records_template_name",
					"DROP INDEX IF EXISTS compute_api_records_pool_name",
					"DROP INDEX IF EXISTS compute_api_records_egress",
					"DROP INDEX IF EXISTS compute_api_records_personal_token",
					"DROP INDEX IF EXISTS compute_api_records_disk_holders",
					"DROP INDEX IF EXISTS compute_api_records_disk_holders_object",
				]
			: [
					"DROP INDEX IF EXISTS compute_api_records_by_sandbox",
					"DROP INDEX IF EXISTS compute_api_records_by_secret_hash",
					"DROP INDEX IF EXISTS compute_api_records_by_host",
					"DROP INDEX IF EXISTS compute_api_records_by_account_state",
					"DROP INDEX IF EXISTS compute_api_records_by_object",
					"DROP INDEX IF EXISTS compute_api_records_snapshots_by_account_kind",
					"DROP INDEX IF EXISTS compute_api_records_deliveries_by_state",
					"DROP INDEX IF EXISTS compute_api_records_runner_jobs_by_integration",
				]),
	];
}

/**
 * Old Postgres `data::jsonb` unique indexes dropped only once their `compute_api_jsonb` replacements are valid.
 *
 * Every release since each kind was introduced (`#616` for environments, `#653` for templates, `#855` for pools)
 * created its old unique index before serving, and `data::jsonb` refused escaped NULs and lone surrogates on write, so
 * no deployed store can lack the old index while holding rows that collide under `compute_api_jsonb`. If a store ever
 * does hold colliding rows without a valid previous unique index, `migratePostgresIndexes` drops the invalid build and
 * fails startup rather than serving without uniqueness.
 */
const POSTGRES_REPLACED_UNIQUE: Readonly<Record<string, string>> = {
	compute_api_records_environment_name: "compute_api_records_environments_by_account_name",
	compute_api_records_template_name: "compute_api_records_templates_by_account_name",
	compute_api_records_pool_name: "compute_api_records_pools_by_owner_name",
};

/** The most rows a SQLite store may have for its indexes to be changed as it starts. */
const CHANGE_AT_START_ROWS = 50_000;

const createdIndex = (sql: string): string | undefined =>
	/^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)/.exec(sql)?.[1];
const droppedIndex = (sql: string): string | undefined => /^DROP INDEX IF EXISTS (\w+)/.exec(sql)?.[1];

/** A change an index of the store's still needs: the statement that builds it, or that drops one replaced since. */
export interface IndexChange {
	readonly name: string;
	readonly sql: string;
}

/**
 * What the SQLite store's indexes still need, in the order to do it: each missing one built, then, once none is, each
 * replaced one dropped.
 */
export async function pendingIndexChanges(driver: SqlDriver): Promise<readonly IndexChange[]> {
	const built = new Set(
		(await driver.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")).map(
			({ name }) => name,
		),
	);
	const statements = computeStoreSchema(driver.dialect);
	const named = (nameOf: (sql: string) => string | undefined, there: boolean) =>
		statements.flatMap((sql) => {
			const name = nameOf(sql);
			return name === undefined || built.has(name) !== there ? [] : [{ name, sql }];
		});
	return [...named(createdIndex, false), ...named(droppedIndex, true)];
}

/**
 * Creates the store's table and indexes where they are missing, then drops replaced ones.
 *
 * On Postgres the table, sequence and function are made in one short batch under a lock, then the indexes without
 * locking out writes, one gateway at a time (`migratePostgresIndexes`, which says what it asks of `driver`).
 *
 * On SQLite each index is built on its own, once the rest is in, and kept (`flush`) before the next begins, so a start
 * that is cut short loses only the one it was on. Those there already are passed over.
 *
 * But building one reads the whole table, whatever kind it is for, with nothing else answered meanwhile: in a large
 * store that is a minute or more, past what a Durable Object may take. So one with more than `CHANGE_AT_START_ROWS` rows
 * starts with its indexes as they are, which its host sees to later (`pendingIndexChanges`), and until then what would
 * use a missing one reads its kind in order. All but the unique ones: what they refuse must be refused from the first
 * write.
 */
export async function migrateComputeStore(driver: SqlDriver): Promise<void> {
	const statements = computeStoreSchema(driver.dialect).map((text) => ({ sql: text }));
	const base = statements.filter(({ sql }) => createdIndex(sql) === undefined && droppedIndex(sql) === undefined);
	if (driver.dialect === "postgres") {
		await driver.batch([{ sql: MIGRATE_LOCK }, ...base]);
		const indexes = statements.map(({ sql }) => sql).filter(isIndexStatement);
		return migratePostgresIndexes(driver, ["compute_api_records"], indexes, { replaces: POSTGRES_REPLACED_UNIQUE });
	}
	await driver.batch(base);
	const pending = await pendingIndexChanges(driver);
	if (pending.length === 0) return;
	// How far apart the first and last `rowid` are, which is at least how many rows there are and takes two look-ups.
	const [rows] = await driver.query(
		"SELECT (SELECT max(rowid) FROM compute_api_records) - (SELECT min(rowid) FROM compute_api_records) AS most",
	);
	const large = Number(rows?.most ?? 0) > CHANGE_AT_START_ROWS;
	const later: string[] = [];
	for (const { name, sql } of pending) {
		if (large && !sql.startsWith("CREATE UNIQUE")) {
			later.push(name);
			continue;
		}
		await driver.batch([{ sql }]);
		await driver.flush?.();
	}
	if (later.length > 0)
		console.warn("kantel: the compute store is too large to change these indexes as it starts", later);
}
