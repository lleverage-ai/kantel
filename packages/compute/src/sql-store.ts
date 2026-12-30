/**
 * The compute plane's records in SQL (Postgres self-hosted, SQLite on D1 or `node:sqlite`), so a gateway keeps them
 * across restarts and several gateways over one database share them. It behaves as the memory store does
 * (`store.ts`): records copied in and out, `list` oldest first by first insertion, and `update` and `insert`
 * atomic.
 *
 * Every collection is rows of one table, `compute_api_records`: its kind (the collection's name), its ID, `seq` (when
 * it was first put, which a replace keeps), `version` (bumped on every write) and the record as JSON. The `SqlDriver`
 * has no interactive transactions (D1 has none), so `update` is optimistic: it reads the record and its version,
 * changes it, and writes it only if the version is still the one it read, else reads again and retries.
 *
 * It keeps exactly what the memory store keeps: secrets as their SHA-256 hex, except a webhook's signing secret and a
 * device sign-in's key secret until it is collected, and environments' protected values and secret files sealed with
 * the deployment's key. Nothing here logs a record. A new collection is a new kind in the same table, so it needs no
 * migration.
 *
 * It is `persistent`: the service seals nothing without the deployment's own secrets key.
 */
import type { computeSchema } from "@kantel/api";
import { type SqlDriver, type SqlValue, sqlNumber } from "@kantel/sql";
import { isIndexStatement, migratePostgresIndexes } from "@kantel/sql/postgres-indexes";
import type { StoredGithubRunnerJob } from "./github-runners.ts";
import {
	ACTIVE_SANDBOX_STATES,
	type Collection,
	type ComputeStore,
	type DiskHolderWrites,
	type EgressWrites,
	type EventWrites,
	eventOutboxOf,
	type HostSandboxUsageInfo,
	type MemberWritten,
	matches,
	type NewestCursor,
	type OwnerWrites,
	type PersonWrites,
	PLACED_SANDBOX_STATES,
	type SandboxRuns,
	type StickyDiskWrites,
	type StoredCommand,
	type StoredDeletion,
	type StoredDelivery,
	type StoredDeviceLogin,
	type StoredDiskHolder,
	type StoredDiskReport,
	type StoredEgressEntry,
	type StoredEvent,
	type StoredEventOutbox,
	type StoredFileUrl,
	type StoredIdempotency,
	type StoredMember,
	type StoredSandbox,
	type StoredSandboxSamples,
	type StoredSnapshot,
	type StoredStickyDisk,
	type StoredStickyDiskVersion,
	type StoredTemplate,
	type StoredTemplateVersion,
	type StoredUsageClaim,
	type StoredWebhook,
	SWEEP_SANDBOX_STATES,
	type SweepSandboxSummary,
	stickyDiskNameId,
	stickyRunNoted,
	sweepSummaryOf,
	type TemplateWrites,
	UNDELETED_SANDBOX_STATES,
	UniqueViolation,
} from "./store.ts";

/** Whether `error` is a unique-constraint violation: Postgres's SQLSTATE 23505, or SQLite's (and D1's) message. */
function isUniqueViolation(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { code, message } = error as { code?: unknown; message?: unknown };
	return (
		code === "23505" ||
		(typeof message === "string" && /UNIQUE constraint failed|duplicate key value violates unique/i.test(message))
	);
}

/**
 * Whether `error` is Postgres refusing to cast a record's JSON text to `jsonb`: an escaped NUL (`22P05`,
 * `untranslatable_character`) or a lone surrogate / invalid JSON text (`22P02`, `invalid_text_representation` for
 * `json`/`jsonb`). Any other failure — timeouts, dropped connections, parameter limits, syntax errors — must fail as
 * it is instead of falling back to a full-kind scan.
 */
function isPostgresJsonCastError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { code, message, cause } = error as { code?: unknown; message?: unknown; cause?: unknown };
	if (code === "22P05") return true;
	if (code === "22P02" && typeof message === "string" && /type jsonb?\b/i.test(message)) return true;
	return cause !== undefined && cause !== error && isPostgresJsonCastError(cause);
}

/** Maximum bound values in a generated `IN (...)` list: stays safely below Cloudflare SQLite/D1's 100-parameter cap. */
const SQL_IN_CHUNK = 80;

/** Splits `items` into slices of at most `size` elements so generated `IN (...)` lists stay under the parameter cap. */
function chunksOf<T>(items: readonly T[], size = SQL_IN_CHUNK): T[][] {
	const step = Math.max(1, size);
	const out: T[][] = [];
	for (let from = 0; from < items.length; from += step) out.push(items.slice(from, from + step));
	return out;
}

/** Writes an `update` retries after losing to another writer, before it gives up. */
const UPDATE_ATTEMPTS = 50;
/** The advisory lock a Postgres migration takes, so two gateways starting at once don't race to create the table. */
const MIGRATE_LOCK = "SELECT pg_advisory_xact_lock(7316102020)";
/** The record whose version every write of `OwnerWrites` moves on, on Postgres: one for the whole deployment. */
const OWNER_TURNS = "ownerTurns";
/** A field `list` may filter on in SQL: it is written into the statement, so nothing but a plain name. */
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

const SELECT_DATA = "SELECT data FROM compute_api_records WHERE kind = ? AND id = ?";
const SELECT_VERSIONED = "SELECT data, version FROM compute_api_records WHERE kind = ? AND id = ?";
/**
 * Writes only over the record as it was read, its version and its data both, and answers a row only when it did. The
 * version alone isn't enough: a record deleted and inserted again starts at version 1 again, so a write that read the
 * first could land on the second, computed from what the first held (a bundle's deleted generation, say). With its data
 * too, the record it lands on holds exactly what was read, so the write is the one it would have made reading that.
 */
const UPDATE_VERSIONED =
	"UPDATE compute_api_records SET data = ?, version = version + 1 WHERE kind = ? AND id = ? AND version = ? AND data = ? RETURNING id";
/** Writes only over the record exactly as the caller expected it, and answers a row only when it did. */
const UPDATE_IF_SAME =
	"UPDATE compute_api_records SET data = ?, version = version + 1 WHERE kind = ? AND id = ? AND data = ? RETURNING id";
const DELETE_ONE = "DELETE FROM compute_api_records WHERE kind = ? AND id = ? RETURNING id";
/** Deletes only the record as it was read, its version and its data both (`UPDATE_VERSIONED`), and answers a row only when it did. */
const DELETE_VERSIONED =
	"DELETE FROM compute_api_records WHERE kind = ? AND id = ? AND version = ? AND data = ? RETURNING id";

/** Whether `value` contains a NUL or UTF-16 surrogate that `compute_api_jsonb` replaces with U+FFFD on Postgres. */
function hasUncastableJsonChar(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code === 0 || (code >= 0xd800 && code <= 0xdfff)) return true;
	}
	return false;
}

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

/** When a sandbox's last run ended, in SQL: NULL while it is open, or when it never ran. A deleted one's have all ended. */
const lastRunEnd = (postgres: boolean): string =>
	postgres
		? "((compute_api_jsonb(data) -> 'runs' -> -1 ->> 'to')::double precision)"
		: "json_extract(data, '$.runs[#-1].to')";
/** `outboxDue`, in SQL. */
const outboxDueSql = (postgres: boolean): string =>
	postgres
		? "COALESCE((compute_api_jsonb(data) ->> 'claimedUntil')::double precision, (compute_api_jsonb(data) ->> 'createdAt')::double precision)"
		: "COALESCE(json_extract(data, '$.claimedUntil'), json_extract(data, '$.createdAt'))";
/** The fields of `SandboxRuns`, as one JSON object, so the rest of the record (a day of samples) is never read out. */
const SANDBOX_RUNS_FIELDS = ["id", "type", "state", "runs", "resources", "shape", "size"] as const;
const sandboxRunsObject = (postgres: boolean): string =>
	postgres
		? `jsonb_build_object(${SANDBOX_RUNS_FIELDS.map((name) => `'${name}', doc -> '${name}'`).join(", ")})::text`
		: `json_object(${SANDBOX_RUNS_FIELDS.map((name) => `'${name}', json_extract(data, '$.${name}')`).join(", ")})`;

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
	const str = (name: string) => (pg ? `(compute_api_jsonb(data) ->> '${name}')` : `json_extract(data, '$.${name}')`);
	const num = (name: string) =>
		pg ? `((compute_api_jsonb(data) ->> '${name}')::double precision)` : `json_extract(data, '$.${name}')`;
	// SQLite partial indexes start with `kind` so SQLite (which has no statistics here) prefers them over
	// `compute_api_records_order` for multi-value `IN` reads; Postgres omits the constant `kind` column from the key.
	const k = (cols: string) => (pg ? cols : `kind, ${cols}`);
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
		// Uniqueness constraints (existing Postgres deployments already hold these names on `data::jsonb`).
		pg
			? "CREATE UNIQUE INDEX IF NOT EXISTS compute_api_records_environment_name ON compute_api_records (((data::jsonb ->> 'accountId')), ((data::jsonb ->> 'name'))) WHERE kind = 'environments'"
			: "CREATE UNIQUE INDEX IF NOT EXISTS compute_api_records_environment_name ON compute_api_records (json_extract(data, '$.accountId'), json_extract(data, '$.name')) WHERE kind = 'environments'",
		pg
			? "CREATE UNIQUE INDEX IF NOT EXISTS compute_api_records_template_name ON compute_api_records (((data::jsonb ->> 'accountId')), ((data::jsonb ->> 'name'))) WHERE kind = 'templates'"
			: "CREATE UNIQUE INDEX IF NOT EXISTS compute_api_records_template_name ON compute_api_records (json_extract(data, '$.accountId'), json_extract(data, '$.name')) WHERE kind = 'templates'",
		pg
			? "CREATE UNIQUE INDEX IF NOT EXISTS compute_api_records_pool_name ON compute_api_records (((data::jsonb ->> 'owner')), ((data::jsonb ->> 'name'))) WHERE kind = 'pools'"
			: "CREATE UNIQUE INDEX IF NOT EXISTS compute_api_records_pool_name ON compute_api_records (json_extract(data, '$.owner'), json_extract(data, '$.name')) WHERE kind = 'pools'",
		// Auth sign-in lookups (`auth.ts`), scoped to their kinds.
		`CREATE INDEX IF NOT EXISTS compute_api_records_api_keys_by_secret_hash ON compute_api_records (${k(str("secretHash"))}) WHERE kind = 'apiKeys'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_personal_tokens_by_secret_hash ON compute_api_records (${k(str("secretHash"))}) WHERE kind = 'personalTokens'`,
		// Disk holders by host (each capacity report) and by object (template/sticky placement).
		`CREATE INDEX IF NOT EXISTS compute_api_records_disk_holders_by_host ON compute_api_records (${k(`${str("hostId")}, seq`)}) WHERE kind = 'diskHolders'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_disk_holders_by_object ON compute_api_records (${k(`${str("objectId")}, seq`)}) WHERE kind = 'diskHolders'`,
		// Sandboxes: account lists, state sweeps, host ticks/views, account teardown paging, snapshot uses, usage runs.
		`CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_by_account_state ON compute_api_records (${k(`${str("accountId")}, ${str("state")}, seq`)}) WHERE kind = 'sandboxes'`,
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
		// Sparse covering index of undeleted microVMs lacking `capabilities.ports`: zero rows in steady state so cold-start `grantPorts` reads nothing.
		pg
			? "CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_missing_ports ON compute_api_records (id) WHERE kind = 'sandboxes' AND (compute_api_jsonb(data) ->> 'type') = 'microvm' AND (compute_api_jsonb(data) ->> 'state') <> 'deleted' AND COALESCE((compute_api_jsonb(data) -> 'capabilities' ->> 'ports')::boolean, false) = false"
			: `CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_missing_ports ON compute_api_records (kind, json_extract(data, '$.type'), COALESCE(json_extract(data, '$.capabilities.ports'), 0), json_extract(data, '$.state'), id) WHERE kind = 'sandboxes' AND json_extract(data, '$.type') = 'microvm' AND json_extract(data, '$.state') IN (${UNDELETED_SANDBOX_STATES.map((state) => `'${state}'`).join(", ")}) AND COALESCE(json_extract(data, '$.capabilities.ports'), 0) = 0`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_by_account_seq ON compute_api_records (${k(`${str("accountId")}, seq`)}) WHERE kind = 'sandboxes'`,
		pg
			? "CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_by_snapshot_source ON compute_api_records ((compute_api_jsonb(data) ->> 'accountId'), (compute_api_jsonb(data) -> 'source' ->> 'snapshotId'), (compute_api_jsonb(data) -> 'upgradedFrom' ->> 'snapshotId')) WHERE kind = 'sandboxes' AND ((compute_api_jsonb(data) -> 'source' ->> 'snapshotId') IS NOT NULL OR (compute_api_jsonb(data) -> 'upgradedFrom' ->> 'snapshotId') IS NOT NULL)"
			: "CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_by_snapshot_source ON compute_api_records (kind, json_extract(data, '$.accountId'), json_extract(data, '$.source.snapshotId'), json_extract(data, '$.upgradedFrom.snapshotId')) WHERE kind = 'sandboxes' AND (json_extract(data, '$.source.snapshotId') IS NOT NULL OR json_extract(data, '$.upgradedFrom.snapshotId') IS NOT NULL)",
		`CREATE INDEX IF NOT EXISTS compute_api_records_sandboxes_deleted_by_last_run ON compute_api_records (${k(`${str("accountId")}, ${lastRunEnd(pg)}, seq`)}) WHERE kind = 'sandboxes' AND ${str("state")} = 'deleted'`,
		// Snapshots: by ref, kind/state expiry & copy sweeps, newest-first paging (account, account+kind, sandbox), sandbox state.
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_by_ref ON compute_api_records (${k(`${str("ref")}, seq`)}) WHERE kind = 'snapshots'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_by_kind_state ON compute_api_records (${k(`${str("kind")}, ${str("state")}, seq`)}) WHERE kind = 'snapshots'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_by_state ON compute_api_records (${k(`${str("state")}, seq`)}) WHERE kind = 'snapshots'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_by_sandbox_created ON compute_api_records (${k(`${str("sandboxId")}, ${num("createdAt")} DESC, seq ASC`)}) WHERE kind = 'snapshots'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_by_account_kind_created ON compute_api_records (${k(`${str("accountId")}, ${str("kind")}, ${num("createdAt")} DESC, seq ASC`)}) WHERE kind = 'snapshots'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_snapshots_by_account_created ON compute_api_records (${k(`${str("accountId")}, ${num("createdAt")} DESC, seq ASC`)}) WHERE kind = 'snapshots'`,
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
		`CREATE INDEX IF NOT EXISTS compute_api_records_deliveries_by_webhook_created ON compute_api_records (${k(`${str("webhookId")}, ${num("createdAt")} DESC, seq ASC`)}) WHERE kind = 'deliveries'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_deliveries_pending_due ON compute_api_records (${k(`(COALESCE(${num("nextAttemptAt")}, 0)), seq`)}) WHERE kind = 'deliveries' AND ${str("state")} = 'pending'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_deliveries_finished_created ON compute_api_records (${k(num("createdAt"))}) WHERE kind = 'deliveries' AND ${str("state")} IN ('delivered', 'failed')`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_deliveries_by_account ON compute_api_records (${k(str("accountId"))}) WHERE kind = 'deliveries'`,
		// Commands: covering IDs for newest-first paging, running/killed per sandbox.
		`CREATE INDEX IF NOT EXISTS compute_api_records_commands_by_sandbox_started ON compute_api_records (${k(`${str("sandboxId")}, ${num("startedAt")} DESC, seq ASC, id`)}) WHERE kind = 'commands'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_commands_by_sandbox_state ON compute_api_records (${k(`${str("sandboxId")}, ${str("state")}, seq`)}) WHERE kind = 'commands'`,
		// Egress: per-sandbox trim & list, account teardown.
		`CREATE INDEX IF NOT EXISTS compute_api_records_egress_by_sandbox_at ON compute_api_records (${k(`${str("sandboxId")}, ${num("at")} DESC, seq DESC`)}) WHERE kind = 'egress'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_egress_by_account ON compute_api_records (${k(str("accountId"))}) WHERE kind = 'egress'`,
		// Usage claims, idempotency expiry & GitHub runners.
		`CREATE INDEX IF NOT EXISTS compute_api_records_usage_claims_keep_until ON compute_api_records (${k(num("keepUntil"))}) WHERE kind = 'usageClaims'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_idempotency_created_at ON compute_api_records (${k(num("createdAt"))}) WHERE kind = 'idempotency'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_runner_jobs_by_integration_state ON compute_api_records (${k(`${str("integrationId")}, ${str("state")}, seq`)}) WHERE kind = 'githubRunnerJobs'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_runner_jobs_by_queued ON compute_api_records (${k(`${str("integrationId")}, ${num("queuedAt")} DESC, ${num("jobId")} DESC`)}) WHERE kind = 'githubRunnerJobs'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_runner_jobs_ended_updated_at ON compute_api_records (${k(`${str("integrationId")}, ${str("state")}, ${num("updatedAt")}`)}) WHERE kind = 'githubRunnerJobs' AND ${str("state")} IN ('completed', 'ignored')`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_runner_machines_by_integration ON compute_api_records (${k(`${str("integrationId")}, seq`)}) WHERE kind = 'githubRunnerMachines'`,
		// File URLs & device logins.
		`CREATE INDEX IF NOT EXISTS compute_api_records_file_urls_expires_at ON compute_api_records (${k(num("expiresAt"))}) WHERE kind = 'fileUrls'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_device_logins_expires_at ON compute_api_records (${k(num("expiresAt"))}) WHERE kind = 'deviceLogins'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_device_logins_pending_expires ON compute_api_records (${k(`${str("state")}, ${num("expiresAt")}`)}) WHERE kind = 'deviceLogins' AND ${str("state")} = 'pending'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_device_logins_user_code ON compute_api_records (${k(str("userCode"))}) WHERE kind = 'deviceLogins' AND ${str("userCode")} IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_device_logins_personal_user_code ON compute_api_records (${k(str("personalUserCode"))}) WHERE kind = 'deviceLogins' AND ${str("personalUserCode")} IS NOT NULL`,
		// Replaced unscoped / overlapping indexes — dropped only after every replacement index above exists.
		...(pg
			? [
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
 * Creates the store's table and indexes where they are missing, then drops replaced ones.
 *
 * On Postgres the table, sequence and function are made in one short batch under a lock, then the indexes without
 * locking out writes, one gateway at a time (`migratePostgresIndexes`, which says what it asks of `driver`).
 *
 * On SQLite each index is built on its own, once the rest is in. A new one reads every record of its kind, which on a
 * large store takes seconds of CPU, and a Durable Object may be stopped for using too much: built together, all of them
 * would be undone and begun again at each start, for ever. Apart, each kept (`flush`) before the next begins, a start
 * that is cut short loses only the one it was on, and the next goes on from there. Replaced indexes are dropped only
 * after every replacement exists. Those there already are passed over, so a start with none to build waits for nothing.
 */
export async function migrateComputeStore(driver: SqlDriver): Promise<void> {
	const statements = computeStoreSchema(driver.dialect).map((text) => ({ sql: text }));
	const createIndexOf = (sql: string) => /^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)/.exec(sql)?.[1];
	const dropIndexOf = (sql: string) => /^DROP INDEX IF EXISTS (\w+)/.exec(sql)?.[1];
	const base = statements.filter(({ sql }) => createIndexOf(sql) === undefined && dropIndexOf(sql) === undefined);
	if (driver.dialect === "postgres") {
		await driver.batch([{ sql: MIGRATE_LOCK }, ...base]);
		const indexes = statements.map(({ sql }) => sql).filter(isIndexStatement);
		return migratePostgresIndexes(driver, ["compute_api_records"], indexes);
	}
	await driver.batch(base);
	const built = new Set(
		(await driver.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")).map(
			({ name }) => name,
		),
	);
	for (const statement of statements) {
		const name = createIndexOf(statement.sql);
		if (name === undefined || built.has(name)) continue;
		await driver.batch([statement]);
		await driver.flush?.();
	}
	for (const statement of statements) {
		const name = dropIndexOf(statement.sql);
		if (name === undefined || !built.has(name)) continue;
		await driver.batch([statement]);
		await driver.flush?.();
	}
}

/** A record read as a JSON object built in SQL, where a field it doesn't have comes as null. */
const withoutNulls = <T extends object>(record: T): T =>
	Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null)) as T;

const parse = <T>(row: { readonly [column: string]: unknown }): T => JSON.parse(String(row.data)) as T;

/** Whether `error` is a unique-constraint violation, answered as `UniqueViolation`; else it is thrown as it is. */
function uniqueOf(kind: string, error: unknown): never {
	if (isUniqueViolation(error)) throw new UniqueViolation(kind);
	throw error;
}

/**
 * One kind of record in `compute_api_records`. Postgres numbers `seq` from a sequence; SQLite takes one more than the
 * kind's highest inside the insert, which is safe because SQLite (D1 too) has one writer at a time.
 */
export function sqlCollection<T extends { readonly id: string }>(driver: SqlDriver, kind: string): Collection<T> {
	if (!FIELD_NAME.test(kind)) throw new Error(`A compute record kind is a plain name, not ${JSON.stringify(kind)}`);
	const postgres = driver.dialect === "postgres";
	const insert = upsertSql(driver.dialect);
	// The same insert, but a row already there is left alone and no row comes back: one statement, so of two writers at
	// once exactly one gets its row back.
	const insertNew = postgres
		? `INSERT INTO compute_api_records (kind, id, seq, version, data)
			VALUES (?, ?, nextval('compute_api_records_seq'), 1, ?)
			ON CONFLICT (kind, id) DO NOTHING RETURNING id`
		: `INSERT INTO compute_api_records (kind, id, seq, version, data)
			VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = ?), 1, ?)
			ON CONFLICT (kind, id) DO NOTHING RETURNING id`;
	const field = (name: string) => {
		if (!FIELD_NAME.test(name)) throw new Error(`A compute record has no field ${JSON.stringify(name)} to list by`);
		return postgres ? `(compute_api_jsonb(data) ->> '${name}')` : `json_extract(data, '$.${name}')`;
	};
	// The kind as a literal, not a parameter: a partial index (`WHERE kind = 'sandboxes'`) is one SQLite can use only
	// when the statement itself says the kind, and it is a plain name (above), so it is safe in the statement.
	const ofKind = `kind = '${kind}'`;
	/**
	 * Oldest first. On SQLite a read that filters sorts what it finds (`+seq`, which no index can answer, so none is
	 * chosen for it) rather than walking the kind in `seq` order: with no statistics SQLite took avoiding the sort over
	 * every index that narrows the rows but doesn't end in `seq` straight after the fields it matches (an account's
	 * sandboxes in several states, a key by its secret's hash), and read and parsed every record of the kind, deleted
	 * sandboxes and all, to answer a handful. A read of the whole kind still walks it in order. Postgres plans by its
	 * statistics, so it is asked for `seq` as before.
	 */
	const select = (clauses: readonly string[], params: readonly SqlValue[]) =>
		driver.query(
			`SELECT data FROM compute_api_records WHERE ${[ofKind, ...clauses].join(" AND ")} ORDER BY ${
				!postgres && clauses.length > 0 ? "+seq" : "seq"
			}`,
			params,
		);
	/** A write, its refusal by a unique index (an environment's name) answered as `UniqueViolation`. */
	const write = async (sql: string, params: readonly SqlValue[]) => {
		try {
			return await driver.query(sql, params);
		} catch (error) {
			uniqueOf(kind, error);
		}
	};
	return {
		async get(id) {
			const [row] = await driver.query(SELECT_DATA, [kind, id]);
			return row === undefined ? undefined : parse<T>(row);
		},
		async put(record) {
			const data = JSON.stringify(record);
			await write(insert, postgres ? [kind, record.id, data] : [kind, record.id, kind, data]);
		},
		async insert(record) {
			const data = JSON.stringify(record);
			const rows = await write(insertNew, postgres ? [kind, record.id, data] : [kind, record.id, kind, data]);
			return rows.length > 0;
		},
		async update(id, change, expected) {
			// The caller's copy first: one statement, written only if the stored JSON is still exactly that copy's (every
			// write stores `JSON.stringify` of the record, so an unchanged record compares equal).
			if (expected !== undefined && expected.id === id) {
				const next = change(JSON.parse(JSON.stringify(expected)) as T);
				if (next !== undefined) {
					const data = JSON.stringify(next);
					const written = await write(UPDATE_IF_SAME, [data, kind, id, JSON.stringify(expected)]);
					if (written.length > 0) return JSON.parse(data) as T;
				}
			}
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, [kind, id]);
				if (row === undefined) return undefined;
				const next = change(parse<T>(row));
				if (next === undefined) return undefined;
				const data = JSON.stringify(next);
				const written = await write(UPDATE_VERSIONED, [data, kind, id, sqlNumber(row.version), String(row.data)]);
				// Answered as a later `get` would read it.
				if (written.length > 0) return JSON.parse(data) as T;
			}
			throw new Error(`The ${kind} record kept changing while it was updated; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
		async delete(id) {
			const rows = await driver.query(DELETE_ONE, [kind, id]);
			return rows.length > 0;
		},
		async deleteIf(id, should) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, [kind, id]);
				if (row === undefined || !should(parse<T>(row))) return false;
				const deleted = await driver.query(DELETE_VERSIONED, [kind, id, sqlNumber(row.version), String(row.data)]);
				if (deleted.length > 0) return true;
			}
			throw new Error(`The ${kind} record kept changing while it was deleted; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
		async list(where, anyOf) {
			// String fields narrow the rows in SQL; the rest (booleans, numbers) only in the check below, which every row
			// passes through so the answer is the memory store's.
			const whereClauses: string[] = [];
			const whereParams: SqlValue[] = [];
			for (const [name, value] of Object.entries(where ?? {})) {
				if (value === undefined) continue;
				const column = field(name);
				if (typeof value !== "string" || (postgres && hasUncastableJsonChar(value))) continue;
				whereClauses.push(`${column} = ?`);
				whereParams.push(value);
			}
			const anyOfFields: { readonly column: string; readonly values: readonly string[] }[] = [];
			for (const [name, values] of Object.entries(anyOf ?? {}) as [string, readonly unknown[] | undefined][]) {
				if (values === undefined) continue;
				if (values.length === 0) return [];
				const column = field(name);
				if (!values.every((value): value is string => typeof value === "string")) continue;
				if (postgres && values.some(hasUncastableJsonChar)) continue;
				anyOfFields.push({ column, values: [...new Set(values)] });
			}
			if (whereClauses.length === 0 && anyOfFields.length === 0) {
				const rows = await select([], []);
				return rows.map((row) => parse<T>(row)).filter((record) => matches(record, where, anyOf));
			}
			const totalAnyOf = anyOfFields.reduce((sum, entry) => sum + entry.values.length, 0);
			try {
				if (whereParams.length + totalAnyOf <= SQL_IN_CHUNK) {
					const clauses = [
						...whereClauses,
						...anyOfFields.map(({ column, values }) => `${column} IN (${values.map(() => "?").join(", ")})`),
					];
					const params: SqlValue[] = [...whereParams, ...anyOfFields.flatMap(({ values }) => values)];
					const rows = await select(clauses, params);
					return rows.map((row) => parse<T>(row)).filter((record) => matches(record, where, anyOf));
				}
				// Chunk oversized `IN (...)` lists so every statement stays within `SQL_IN_CHUNK` bound parameters,
				// merging deduplicated rows back into oldest-first `seq` order.
				const budget = Math.max(1, SQL_IN_CHUNK - whereParams.length);
				const batches: (readonly { readonly column: string; readonly values: readonly string[] }[])[] = [];
				const split = (fields: readonly { readonly column: string; readonly values: readonly string[] }[]): void => {
					const count = fields.reduce((sum, entry) => sum + entry.values.length, 0);
					if (count <= budget) {
						batches.push(fields);
						return;
					}
					let widest = 0;
					for (let index = 1; index < fields.length; index++) {
						if ((fields[index]?.values.length ?? 0) > (fields[widest]?.values.length ?? 0)) widest = index;
					}
					const target = fields[widest];
					if (target === undefined || target.values.length <= 1) {
						batches.push(fields.slice(0, budget));
						return;
					}
					const otherCount = count - target.values.length;
					const chunkSize = otherCount < budget ? budget - otherCount : Math.ceil(target.values.length / 2);
					for (const slice of chunksOf(target.values, chunkSize)) {
						split(fields.map((entry, index) => (index === widest ? { column: entry.column, values: slice } : entry)));
					}
				};
				split(anyOfFields);
				const seen = new Map<string, { readonly seq: number; readonly record: T }>();
				for (const batch of batches) {
					const clauses = [
						...whereClauses,
						...batch.map(({ column, values }) => `${column} IN (${values.map(() => "?").join(", ")})`),
					];
					const params: SqlValue[] = [...whereParams, ...batch.flatMap(({ values }) => values)];
					const rows = await driver.query(
						`SELECT seq, data FROM compute_api_records WHERE ${[ofKind, ...clauses].join(" AND ")}`,
						params,
					);
					for (const row of rows) {
						const record = parse<T>(row);
						if (!matches(record, where, anyOf)) continue;
						if (!seen.has(record.id)) seen.set(record.id, { seq: sqlNumber(row.seq), record });
					}
				}
				return [...seen.values()].sort((a, b) => a.seq - b.seq).map((entry) => entry.record);
			} catch (error) {
				// Postgres's `jsonb` refuses some JSON that JavaScript writes (a `\u0000` escape, as a command's binary output
				// may hold, or a lone surrogate), and one such row fails the whole query: then the kind is read whole and
				// checked below alone. Every other error propagates as it is.
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const rows = await select([], []);
				return rows.map((row) => parse<T>(row)).filter((record) => matches(record, where, anyOf));
			}
		},
		async listNewest(where, options) {
			const limit = Math.max(1, options.limit);
			const clauses: string[] = [];
			const params: SqlValue[] = [];
			for (const [name, value] of Object.entries(where ?? {})) {
				if (value === undefined) continue;
				const column = field(name);
				if (typeof value !== "string" || (postgres && hasUncastableJsonChar(value))) continue;
				clauses.push(`${column} = ?`);
				params.push(value);
			}
			if (options.beforeSeq !== undefined) {
				clauses.push("seq < ?");
				params.push(options.beforeSeq);
			}
			const run = (whereClauses: readonly string[], whereParams: readonly SqlValue[]) =>
				driver.query(
					`SELECT seq, data FROM compute_api_records WHERE ${[ofKind, ...whereClauses].join(" AND ")} ORDER BY seq DESC LIMIT ?`,
					[...whereParams, limit],
				);
			let rows: readonly Record<string, unknown>[];
			if (clauses.length === 0) {
				rows = await run([], []);
			} else {
				try {
					rows = await run(clauses, params);
				} catch (error) {
					if (!postgres || !isPostgresJsonCastError(error)) throw error;
					rows = await (options.beforeSeq === undefined ? run([], []) : run(["seq < ?"], [options.beforeSeq]));
				}
			}
			const items = rows.map((row) => parse<T>(row)).filter((record) => matches(record, where));
			const last = rows.at(-1);
			return {
				items,
				...(rows.length === limit && last !== undefined ? { nextBeforeSeq: sqlNumber(last.seq) } : {}),
			};
		},
	};
}

/** `Collection.put`'s statement: inserts the record, or replaces the one with its ID (keeping its `seq`). */
function upsertSql(dialect: SqlDriver["dialect"]): string {
	return dialect === "postgres"
		? `INSERT INTO compute_api_records (kind, id, seq, version, data)
			VALUES (?, ?, nextval('compute_api_records_seq'), 1, ?)
			ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, version = compute_api_records.version + 1`
		: `INSERT INTO compute_api_records (kind, id, seq, version, data)
			VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = ?), 1, ?)
			ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, version = compute_api_records.version + 1`;
}

/** The kinds `sqlEventWrites` writes, as `createSqlComputeStore` names their collections. */
const EVENTS = "events";
const EVENT_OUTBOX = "eventOutbox";
const WEBHOOKS = "webhooks";
const DELIVERIES = "deliveries";

/** `text` as a `LIKE` pattern that matches it literally, with `!` as the escape character. */
const likeLiteral = (text: string) => text.replace(/[!%_]/g, (char) => `!${char}`);

/**
 * The least string strictly greater than every string starting with `prefix` in binary code-unit order, so SQLite can
 * seek a prefix range on the primary key `(kind, id)` directly without a `LIKE` (which is case-insensitive in SQLite).
 */
function prefixUpperBound(prefix: string): string | undefined {
	if (prefix.length === 0) return undefined;
	const last = prefix.charCodeAt(prefix.length - 1);
	if (last >= 0xffff) return undefined;
	return `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`;
}

/** `text` as a SQLite `GLOB` pattern that matches it literally. */
const globLiteral = (text: string) => text.replace(/[*?[\]]/g, (char) => `[${char}]`);

/**
 * `EventWrites` in SQL: the event's upsert and its outbox record's together, in one database request. In Postgres that
 * is one statement, the event's upsert a data-modifying `WITH` before the outbox record's, so atomic by itself: a batch
 * there is `BEGIN`, each statement and `COMMIT`, a request each (`postgresPoolDriver`). Elsewhere it is one batch, which
 * D1 sends as one request and SQLite runs in-process. The outbox record's is conditional on an enabled webhook of the
 * event's account subscribed to its type (`webhookWants`), sought via `compute_api_records_webhooks_by_account` so
 * accounts with no enabled webhooks never scan other accounts' webhooks.
 */
function sqlEventWrites(driver: SqlDriver): EventWrites {
	const postgres = driver.dialect === "postgres";
	const upsert = upsertSql(driver.dialect);
	const seq = postgres
		? "nextval('compute_api_records_seq')"
		: "(SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = ?)";
	const wantedWebhook = postgres
		? `SELECT 1 FROM compute_api_records
			WHERE kind = 'webhooks'
				AND (compute_api_jsonb(data) ->> 'accountId') = ?
				AND (compute_api_jsonb(data) ->> 'enabled') = 'true'
				AND (compute_api_jsonb(data) -> 'events') @> jsonb_build_array(CAST(? AS text))`
		: `SELECT 1 FROM compute_api_records
			WHERE kind = 'webhooks'
				AND json_extract(data, '$.accountId') = ?
				AND json_extract(data, '$.enabled') = 1
				AND EXISTS (SELECT 1 FROM json_each(data, '$.events') WHERE value = ?)`;
	const upsertWanted = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT ?, ?, ${seq}, 1, ?
		WHERE EXISTS (${wantedWebhook})
		ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, version = compute_api_records.version + 1`;
	// Postgres runs a `WITH`'s data-modifying statement to completion whether or not the query reads it.
	const both = `WITH event AS (${upsert})\n${upsertWanted}`;
	return {
		async put(event) {
			const data = JSON.stringify(event);
			const outbox = eventOutboxOf(event);
			const eventParams: SqlValue[] = postgres ? [EVENTS, event.id, data] : [EVENTS, event.id, EVENTS, data];
			const outboxParams: SqlValue[] = [
				EVENT_OUTBOX,
				outbox.id,
				...(postgres ? [] : [EVENT_OUTBOX]),
				JSON.stringify(outbox),
				event.accountId,
				event.type,
			];
			if (postgres) {
				await driver.query(both, [...eventParams, ...outboxParams]);
				return;
			}
			await driver.batch([
				{ sql: upsert, params: eventParams },
				{ sql: upsertWanted, params: outboxParams },
			]);
		},
	};
}

/** The kinds `sqlTemplateWrites` writes, as `createSqlComputeStore` names their collections. */
const TEMPLATES = "templates";
const TEMPLATE_VERSIONS = "templateVersions";

/**
 * `TemplateWrites` in SQL: each a batch (one transaction) of the template's write and its version's insert, which
 * inserts only when the template's row then holds exactly the template written, so a template write that didn't happen
 * (another writer's came first) records no version either. Whether the batch wrote is read back from the version, which
 * is never changed, rather than the template, which another writer may already have changed again: by the version's
 * `writeId`, each attempt's own, never by what the version says, which another writer's may say too (the same spec
 * with another name or description, say).
 */
function sqlTemplateWrites(driver: SqlDriver): TemplateWrites {
	const postgres = driver.dialect === "postgres";
	const seq = postgres
		? "nextval('compute_api_records_seq')"
		: "(SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = ?)";
	const seqParams = (kind: string): SqlValue[] => (postgres ? [] : [kind]);
	const insertTemplate = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		VALUES (?, ?, ${seq}, 1, ?) ON CONFLICT (kind, id) DO NOTHING`;
	const insertVersion = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT ?, ?, ${seq}, 1, ?
		WHERE EXISTS (SELECT 1 FROM compute_api_records WHERE kind = ? AND id = ? AND data = ?)
		ON CONFLICT (kind, id) DO NOTHING`;
	const versionStatement = (version: StoredTemplateVersion, templateData: string, writeId: string) => ({
		sql: insertVersion,
		params: [
			TEMPLATE_VERSIONS,
			version.id,
			...seqParams(TEMPLATE_VERSIONS),
			JSON.stringify({ ...version, writeId } satisfies StoredTemplateVersion),
			TEMPLATES,
			version.templateId,
			templateData,
		],
	});
	const batch = async (statements: Parameters<SqlDriver["batch"]>[0]) => {
		try {
			await driver.batch(statements);
		} catch (error) {
			uniqueOf(TEMPLATES, error);
		}
	};
	/** Whether the version `id` is recorded by the write `writeId`. */
	const recordedBy = async (id: string, writeId: string): Promise<boolean> => {
		const [row] = await driver.query(SELECT_DATA, [TEMPLATE_VERSIONS, id]);
		return row !== undefined && parse<StoredTemplateVersion>(row).writeId === writeId;
	};
	return {
		async insert(template, version) {
			const data = JSON.stringify(template);
			const writeId = crypto.randomUUID();
			await batch([
				{ sql: insertTemplate, params: [TEMPLATES, template.id, ...seqParams(TEMPLATES), data] },
				versionStatement(version, data, writeId),
			]);
			return recordedBy(version.id, writeId);
		},
		async update(id, change) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, [TEMPLATES, id]);
				if (row === undefined) return undefined;
				const next = change(parse<StoredTemplate>(row));
				if (next === undefined) return undefined;
				const data = JSON.stringify(next.template);
				const params = [data, TEMPLATES, id, sqlNumber(row.version), String(row.data)];
				if (next.version === undefined) {
					try {
						if ((await driver.query(UPDATE_VERSIONED, params)).length > 0) return JSON.parse(data) as StoredTemplate;
					} catch (error) {
						uniqueOf(TEMPLATES, error);
					}
					continue;
				}
				const writeId = crypto.randomUUID();
				await batch([{ sql: UPDATE_VERSIONED, params }, versionStatement(next.version, data, writeId)]);
				if (await recordedBy(next.version.id, writeId)) return JSON.parse(data) as StoredTemplate;
			}
			throw new Error(`The template ${id} kept changing while it was updated; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
	};
}

/** The kinds `sqlStickyDiskWrites` writes, as `createSqlComputeStore` names their collections. */
const STICKY_DISKS = "stickyDisks";
const STICKY_DISK_NAMES = "stickyDiskNames";
const STICKY_DISK_VERSIONS = "stickyDiskVersions";

/**
 * `StickyDiskWrites` in SQL, each a batch (one transaction), so an interruption leaves all of a write or none of it:
 *
 * - `create`: the name's claim, inserted unless the name is claimed, and the disk, inserted only when the claim then
 *   names it. Whether it landed is read back from the disk, whose ID is the create's own.
 * - `tombstone`: the disk's write over the version it read (as `update`), and the release of its name's claim, only a
 *   claim naming this disk and only while the disk's row holds exactly the tombstone written (or, tombstoned already,
 *   read); another writer's change first means neither lands, and it reads again.
 *
 * Rows are matched by their exact stored text, never by a field read out of it: Postgres can't cast to `jsonb` the JSON
 * JavaScript writes for a NUL or a lone surrogate, which a disk's description may hold, and such a disk must stay
 * deletable. A claim's text is always `claimData`'s.
 * - `commit`: the disk's write over the live version it read, and the version's insert, only when the disk's row then
 *   holds exactly what was written, so a tombstone (or another commit) that came first means no version is recorded.
 *   Whether it landed is read back from the version, by its `writeId`, as `sqlTemplateWrites` does.
 * - `forget`: the version's delete, only while its disk's row holds exactly what was read, which named another head,
 *   and while the version's row is still at the version it was read at, before its holders were: a commit (or
 *   tombstone) that came first, or a holder recorded meanwhile (`sqlDiskHolderWrites` changes the row's version as it
 *   records one), means it reads again.
 * - `pool`: each disk with no pool written over the version it read, only while every other disk being given the pool
 *   still holds what was read of it or what this write gives it, so a disk another writer changed since it was read
 *   means none lands, and it reads again. On Postgres their rows are locked first (`FOR UPDATE`), so none changes
 *   between the batch's statements; SQLite (D1 too) has one writer at a time.
 * - `noteRun`: the disk's `update` over the version it read, unfenced.
 */
function sqlStickyDiskWrites(driver: SqlDriver): StickyDiskWrites {
	const disks = sqlCollection<StoredStickyDisk>(driver, STICKY_DISKS);
	const postgres = driver.dialect === "postgres";
	const seq = postgres
		? "nextval('compute_api_records_seq')"
		: "(SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = ?)";
	const seqParams = (kind: string): SqlValue[] => (postgres ? [] : [kind]);
	const insertClaim = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		VALUES (?, ?, ${seq}, 1, ?) ON CONFLICT (kind, id) DO NOTHING`;
	const insertDisk = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT ?, ?, ${seq}, 1, ?
		WHERE EXISTS (SELECT 1 FROM compute_api_records n WHERE n.kind = ? AND n.id = ? AND n.data = ?)
		ON CONFLICT (kind, id) DO NOTHING`;
	const releaseClaim = `DELETE FROM compute_api_records
		WHERE kind = ? AND id = ? AND data = ?
		AND EXISTS (SELECT 1 FROM compute_api_records d WHERE d.kind = ? AND d.id = ? AND d.data = ?)`;
	/** A disk's claim on its name, as `create` writes it: the text every claim of that disk has. */
	const claimData = (disk: StoredStickyDisk): string =>
		JSON.stringify({ id: stickyDiskNameId(disk.accountId, disk.name), accountId: disk.accountId, diskId: disk.id });
	const insertVersion = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT ?, ?, ${seq}, 1, ?
		WHERE EXISTS (SELECT 1 FROM compute_api_records d WHERE d.kind = ? AND d.id = ? AND d.data = ?)
		ON CONFLICT (kind, id) DO NOTHING`;
	const deleteVersion = `DELETE FROM compute_api_records
		WHERE kind = ? AND id = ? AND version = ?
		AND EXISTS (SELECT 1 FROM compute_api_records d WHERE d.kind = ? AND d.id = ? AND d.data = ?)`;
	const holders = sqlCollection<StoredDiskHolder>(driver, DISK_HOLDERS);
	const read = async <T>(kind: string, id: string): Promise<T | undefined> => {
		const [row] = await driver.query(SELECT_DATA, [kind, id]);
		return row === undefined ? undefined : parse<T>(row);
	};
	return {
		async create(disk) {
			const claim = stickyDiskNameId(disk.accountId, disk.name);
			const claimed = claimData(disk);
			await driver.batch([
				{ sql: insertClaim, params: [STICKY_DISK_NAMES, claim, ...seqParams(STICKY_DISK_NAMES), claimed] },
				{
					sql: insertDisk,
					params: [
						STICKY_DISKS,
						disk.id,
						...seqParams(STICKY_DISKS),
						JSON.stringify(disk),
						STICKY_DISK_NAMES,
						claim,
						claimed,
					],
				},
			]);
			const [row] = await driver.query(SELECT_DATA, [STICKY_DISKS, disk.id]);
			return row !== undefined && String(row.data) === JSON.stringify(disk);
		},
		async tombstone(id, at) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, [STICKY_DISKS, id]);
				if (row === undefined) return undefined;
				const current = parse<StoredStickyDisk>(row);
				const claim = stickyDiskNameId(current.accountId, current.name);
				// Released only while the disk's row is exactly `tombstone`: the one this attempt wrote, or read.
				const release = (tombstone: string) => ({
					sql: releaseClaim,
					params: [STICKY_DISK_NAMES, claim, claimData(current), STICKY_DISKS, id, tombstone],
				});
				let tombstone = String(row.data);
				if (current.deletedAt === undefined) {
					tombstone = JSON.stringify({ ...current, deletedAt: at, updatedAt: at } satisfies StoredStickyDisk);
					await driver.batch([
						{ sql: UPDATE_VERSIONED, params: [tombstone, STICKY_DISKS, id, sqlNumber(row.version), String(row.data)] },
						release(tombstone),
					]);
				} else {
					await driver.batch([release(tombstone)]);
				}
				// Done once the disk is tombstoned and holds no claim: lost to another writer, read again.
				const [after] = await driver.query(SELECT_DATA, [STICKY_DISKS, id]);
				if (after === undefined) return undefined;
				const now = parse<StoredStickyDisk>(after);
				if (now.deletedAt === undefined) continue;
				const [held] = await driver.query(SELECT_DATA, [STICKY_DISK_NAMES, claim]);
				if (held === undefined || String(held.data) !== claimData(current)) return now;
			}
			throw new Error(
				`The sticky disk ${id} kept changing while it was deleted; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		async commit(version, at) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, [STICKY_DISKS, version.diskId]);
				if (row === undefined) return undefined;
				const current = parse<StoredStickyDisk>(row);
				if (current.deletedAt !== undefined) return undefined;
				const commits = (current.commits ?? 0) + 1;
				const data = JSON.stringify({
					...current,
					head: version.id,
					commits,
					updatedAt: at,
				} satisfies StoredStickyDisk);
				const recorded: StoredStickyDiskVersion = { ...version, seq: commits, writeId: crypto.randomUUID() };
				await driver.batch([
					{
						sql: UPDATE_VERSIONED,
						params: [data, STICKY_DISKS, version.diskId, sqlNumber(row.version), String(row.data)],
					},
					{
						sql: insertVersion,
						params: [
							STICKY_DISK_VERSIONS,
							version.id,
							...seqParams(STICKY_DISK_VERSIONS),
							JSON.stringify(recorded),
							STICKY_DISKS,
							version.diskId,
							data,
						],
					},
				]);
				const stored = await read<StoredStickyDiskVersion>(STICKY_DISK_VERSIONS, version.id);
				if (stored?.writeId === recorded.writeId) return stored;
				// Recorded by another write under this ID: never this commit's.
				if (stored !== undefined) return undefined;
			}
			throw new Error(
				`The sticky disk ${version.diskId} kept changing while a version was committed; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		async forget(id, keep) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [versionRow] = await driver.query(SELECT_VERSIONED, [STICKY_DISK_VERSIONS, id]);
				if (versionRow === undefined) return true;
				const version = parse<StoredStickyDiskVersion>(versionRow);
				const [row] = await driver.query(SELECT_DATA, [STICKY_DISKS, version.diskId]);
				if (row !== undefined && parse<StoredStickyDisk>(row).head === id) return false;
				if (keep !== undefined) {
					const held = (await holders.list({ objectId: version.diskId })).filter(
						(holder) => holder.kind === "sticky" && holder.version === id,
					);
					if (keep(held)) return false;
				}
				const at = sqlNumber(versionRow.version);
				await driver.batch([
					row === undefined
						? {
								sql: "DELETE FROM compute_api_records WHERE kind = ? AND id = ? AND version = ?",
								params: [STICKY_DISK_VERSIONS, id, at],
							}
						: {
								sql: deleteVersion,
								params: [STICKY_DISK_VERSIONS, id, at, STICKY_DISKS, version.diskId, String(row.data)],
							},
				]);
				if ((await read<StoredStickyDiskVersion>(STICKY_DISK_VERSIONS, id)) === undefined) return true;
			}
			throw new Error(
				`The sticky disk version ${id} kept changing while it was forgotten; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		async pool(ids, poolId) {
			const unique = [...new Set(ids)].sort();
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const read: { id: string; version: SqlValue; was: string; disk: StoredStickyDisk }[] = [];
				for (const id of unique) {
					const [row] = await driver.query(SELECT_VERSIONED, [STICKY_DISKS, id]);
					if (row === undefined) continue;
					const disk = parse<StoredStickyDisk>(row);
					if (disk.deletedAt !== undefined) continue;
					if (disk.poolId !== undefined && disk.poolId !== poolId) return { diskId: id, poolId: disk.poolId };
					read.push({ id, version: sqlNumber(row.version), was: String(row.data), disk });
				}
				const giving = read
					.filter((each) => each.disk.poolId === undefined)
					.map((each) => ({ ...each, next: JSON.stringify({ ...each.disk, poolId } satisfies StoredStickyDisk) }));
				if (giving.length === 0) return undefined;
				const marks = giving.map(() => "?").join(", ");
				const statements: { sql: string; params: SqlValue[] }[] = postgres
					? [
							{
								sql: `SELECT id FROM compute_api_records WHERE kind = ? AND id IN (${marks}) ORDER BY id FOR UPDATE`,
								params: [STICKY_DISKS, ...giving.map((each) => each.id)],
							},
						]
					: [];
				for (const each of giving) {
					const others = giving.filter((other) => other.id !== each.id);
					// Every other disk as it was read, or as this write gives it.
					const unchanged = others
						.map(
							() =>
								" AND EXISTS (SELECT 1 FROM compute_api_records o WHERE o.kind = ? AND o.id = ? AND (o.data = ? OR o.data = ?))",
						)
						.join("");
					statements.push({
						sql: `UPDATE compute_api_records SET data = ?, version = version + 1
							WHERE kind = ? AND id = ? AND version = ? AND data = ?${unchanged}`,
						params: [
							each.next,
							STICKY_DISKS,
							each.id,
							each.version,
							each.was,
							...others.flatMap((other) => [STICKY_DISKS, other.id, other.was, other.next]),
						],
					});
				}
				await driver.batch(statements);
				// Landed, all of it, or none: read again to tell which.
				let landed = true;
				for (const each of giving) {
					const [row] = await driver.query(SELECT_DATA, [STICKY_DISKS, each.id]);
					if (row === undefined) continue;
					const now = parse<StoredStickyDisk>(row);
					if (now.deletedAt !== undefined) continue;
					if (now.poolId !== poolId) landed = false;
				}
				if (landed) return undefined;
			}
			throw new Error(
				`The sticky disks ${unique.join(", ")} kept changing while they were given a pool; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		async noteRun(id, hostId, at) {
			await disks.update(id, (disk) => stickyRunNoted(disk, hostId, at));
		},
	};
}

/** The kinds `sqlDiskHolderWrites` writes. */
const DISK_HOLDERS = "diskHolders";
const DISK_REPORTS = "diskReports";

/**
 * `DiskHolderWrites` in SQL. `claim` is one conditional write of the host's report row. `reconcile` is one batch (one
 * transaction), each statement only while the report row holds exactly the report's `at`. It starts by moving that row's
 * version on, which takes the row: on Postgres a newer report's `claim` waits for the batch to commit (and then finds the
 * row changed, and reads it again), so the newer report reads the holders only once the older batch has landed, and an
 * older batch that starts after a newer claim finds the row changed and writes nothing. Then the releases, each only as
 * it was read; then for each holder, its sticky version's row's version moved on (which takes the row, so a `forget`
 * deleting it at the version it read waits and then finds it changed) and the holder's insert, only while that version's
 * row is there.
 */
function sqlDiskHolderWrites(driver: SqlDriver): DiskHolderWrites {
	const postgres = driver.dialect === "postgres";
	const seq = postgres
		? "nextval('compute_api_records_seq')"
		: "(SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = ?)";
	const reports = sqlCollection<StoredDiskReport>(driver, DISK_REPORTS);
	const newest = "EXISTS (SELECT 1 FROM compute_api_records r WHERE r.kind = ? AND r.id = ? AND r.data = ?)";
	const release = `DELETE FROM compute_api_records WHERE kind = ? AND id = ? AND data = ? AND ${newest}`;
	const touch = `UPDATE compute_api_records SET version = version + 1 WHERE kind = ? AND id = ? AND ${newest}`;
	const lockReport = "UPDATE compute_api_records SET version = version + 1 WHERE kind = ? AND id = ? AND data = ?";
	const hold = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT ?, ?, ${seq}, 1, ?
		WHERE EXISTS (SELECT 1 FROM compute_api_records v WHERE v.kind = ? AND v.id = ?) AND ${newest}
		ON CONFLICT (kind, id) DO NOTHING`;
	// A holder of a kind with no version record of its own (a template's root filesystem).
	const holdUnrecorded = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT ?, ?, ${seq}, 1, ?
		WHERE ${newest}
		ON CONFLICT (kind, id) DO NOTHING`;
	return {
		async claim(hostId, at) {
			const report: StoredDiskReport = { id: hostId, at };
			if (await reports.insert(report)) return true;
			return (await reports.update(hostId, (current) => (current.at < at ? report : undefined))) !== undefined;
		},
		async reconcile(hostId, at, changes) {
			const report = [DISK_REPORTS, hostId, JSON.stringify({ id: hostId, at } satisfies StoredDiskReport)];
			const statements = [
				{ sql: lockReport, params: report },
				...changes.release.map((holder) => ({
					sql: release,
					params: [DISK_HOLDERS, holder.id, JSON.stringify(holder), ...report],
				})),
				...changes.hold.flatMap((holder) =>
					holder.kind !== "sticky"
						? [
								{
									sql: holdUnrecorded,
									params: [
										DISK_HOLDERS,
										holder.id,
										...(postgres ? [] : [DISK_HOLDERS]),
										JSON.stringify(holder),
										...report,
									],
								},
							]
						: [
								{ sql: touch, params: [STICKY_DISK_VERSIONS, holder.version, ...report] },
								{
									sql: hold,
									params: [
										DISK_HOLDERS,
										holder.id,
										...(postgres ? [] : [DISK_HOLDERS]),
										JSON.stringify(holder),
										STICKY_DISK_VERSIONS,
										holder.version,
										...report,
									],
								},
							],
				),
			];
			if (statements.length > 1) await driver.batch(statements);
		},
	};
}

/** Batched egress log inserts, SQL-side per-sandbox trimming, and bounded cursor pruning for deleted sandboxes. */
function sqlEgressWrites(
	driver: SqlDriver,
	egress: Collection<StoredEgressEntry>,
	sandboxes: Collection<StoredSandbox>,
): EgressWrites {
	const postgres = driver.dialect === "postgres";
	const upsert = upsertSql(driver.dialect);
	// Retain the newest `maxEntries` by event time (`at DESC`), with later arrival (`seq DESC`) breaking ties — matching `egressLog`.
	const trimSql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'egress' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'egress' AND (compute_api_jsonb(data) ->> 'sandboxId') = ?
				ORDER BY (compute_api_jsonb(data) ->> 'at')::double precision DESC, seq DESC
				OFFSET ?
			)`
		: `DELETE FROM compute_api_records
			WHERE kind = 'egress' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'egress' AND json_extract(data, '$.sandboxId') = ?
				ORDER BY json_extract(data, '$.at') DESC, seq DESC
				LIMIT -1 OFFSET ?
			)`;
	const deleteForSandboxSql = postgres
		? "DELETE FROM compute_api_records WHERE kind = 'egress' AND (compute_api_jsonb(data) ->> 'sandboxId') = ?"
		: "DELETE FROM compute_api_records WHERE kind = 'egress' AND json_extract(data, '$.sandboxId') = ?";
	const scanDeletedSql = postgres
		? `SELECT e.seq, e.id,
				((compute_api_jsonb(e.data) ->> 'at')::double precision < ? AND (s.id IS NULL OR (compute_api_jsonb(s.data) ->> 'state') = 'deleted')) AS expired
			FROM compute_api_records e
			LEFT JOIN compute_api_records s
				ON s.kind = 'sandboxes' AND s.id = (compute_api_jsonb(e.data) ->> 'sandboxId')
			WHERE e.kind = 'egress' AND e.seq > ?
			ORDER BY e.seq ASC
			LIMIT ?`
		: `SELECT e.seq, e.id,
				(json_extract(e.data, '$.at') < ? AND (s.id IS NULL OR json_extract(s.data, '$.state') = 'deleted')) AS expired
			FROM compute_api_records e
			LEFT JOIN compute_api_records s
				ON s.kind = 'sandboxes' AND s.id = json_extract(e.data, '$.sandboxId')
			WHERE e.kind = 'egress' AND e.seq > ?
			ORDER BY e.seq ASC
			LIMIT ?`;
	return {
		async append(sandboxId, entries, maxEntries) {
			if (entries.length === 0) return;
			const keep = Math.max(0, maxEntries);
			const inserts = entries.map((entry) => {
				const data = JSON.stringify(entry);
				return { sql: upsert, params: postgres ? ["egress", entry.id, data] : ["egress", entry.id, "egress", data] };
			});
			try {
				await driver.batch([...inserts, { sql: trimSql, params: [sandboxId, keep] }]);
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				// Postgres jsonb fails if a row carries an escaped NUL: write the batch without the SQL trim and trim in JS.
				await driver.batch(inserts);
				const listed = await egress.list({ sandboxId });
				const ordered = listed
					.map((entry, index) => ({ entry, index }))
					.sort((a, b) => b.entry.at - a.entry.at || b.index - a.index)
					.map(({ entry }) => entry);
				for (const stale of ordered.slice(keep)) {
					await egress.delete(stale.id);
				}
			}
		},
		async deleteForSandbox(sandboxId) {
			try {
				await driver.query(deleteForSandboxSql, [sandboxId]);
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				for (const entry of await egress.list({ sandboxId })) await egress.delete(entry.id);
			}
		},
		async pruneDeleted(afterSeq, before, limit) {
			const batch = Math.max(1, Math.min(limit, 500));
			let rows: readonly Record<string, unknown>[];
			const expiredIds: string[] = [];
			try {
				rows = await driver.query(scanDeletedSql, [before, afterSeq, batch]);
				if (rows.length === 0) return { removed: 0, nextAfterSeq: afterSeq, done: true };
				for (const row of rows) {
					if (row.expired === true || row.expired === 1 || row.expired === "1") expiredIds.push(String(row.id));
				}
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				rows = await driver.query(
					"SELECT seq, id, data FROM compute_api_records WHERE kind = 'egress' AND seq > ? ORDER BY seq ASC LIMIT ?",
					[afterSeq, batch],
				);
				if (rows.length === 0) return { removed: 0, nextAfterSeq: afterSeq, done: true };
				const cache = new Map<string, boolean>();
				for (const row of rows) {
					const entry = parse<StoredEgressEntry>(row);
					if (entry.at >= before) continue;
					let gone = cache.get(entry.sandboxId);
					if (gone === undefined) {
						const sandbox = await sandboxes.get(entry.sandboxId);
						gone = sandbox === undefined || sandbox.state === "deleted";
						cache.set(entry.sandboxId, gone);
					}
					if (gone) expiredIds.push(entry.id);
				}
			}
			if (expiredIds.length > 0) {
				const deletes = chunksOf(expiredIds).map((chunk) => ({
					sql: `DELETE FROM compute_api_records WHERE kind = 'egress' AND id IN (${chunk.map(() => "?").join(", ")})`,
					params: chunk,
				}));
				await driver.batch(deletes);
			}
			const last = rows.at(-1);
			return {
				removed: expiredIds.length,
				nextAfterSeq: last === undefined ? afterSeq : sqlNumber(last.seq),
				done: rows.length < batch,
			};
		},
	};
}

/** A `ComputeStore` in SQL. Run `migrateComputeStore` first. */
export function createSqlComputeStore(driver: SqlDriver): ComputeStore {
	const postgres = driver.dialect === "postgres";
	const sandboxes = sqlCollection<StoredSandbox>(driver, "sandboxes");
	const commands = sqlCollection<StoredCommand>(driver, "commands");
	const snapshots = sqlCollection<StoredSnapshot>(driver, "snapshots");
	const deliveries = sqlCollection<StoredDelivery>(driver, "deliveries");
	const egress = sqlCollection<StoredEgressEntry>(driver, "egress");
	const usageClaims = sqlCollection<StoredUsageClaim>(driver, "usageClaims");
	const idempotency = sqlCollection<StoredIdempotency>(driver, "idempotency");
	const sandboxSamples = sqlCollection<StoredSandboxSamples>(driver, "sandboxSamples");
	const githubRunnerJobs = sqlCollection<StoredGithubRunnerJob>(driver, "githubRunnerJobs");
	const sandboxesForSweepSql = postgres
		? `WITH matched AS MATERIALIZED (
				SELECT id, compute_api_jsonb(data) AS doc
				FROM compute_api_records
				WHERE kind = 'sandboxes'
					AND (compute_api_jsonb(data) ->> 'state') IN ('starting', 'stopping', 'error', 'deleting', 'running')
				ORDER BY seq
			)
			SELECT id,
				(doc ->> 'state') AS state,
				(doc ->> 'type') AS type,
				(doc ->> 'hostId') AS host_id,
				(doc ->> 'latestSnapshotId') AS latest_snapshot_id,
				(doc ->> 'stopsAt') AS stops_at,
				(doc ->> 'stopFor') AS stop_for,
				(doc ->> 'stopClaimedAt') AS stop_claimed_at,
				(doc ->> 'idleStopMinutes') AS idle_stop_minutes,
				(doc ->> 'lastActiveAt') AS last_active_at,
				(doc ->> 'startedAt') AS started_at,
				(doc ->> 'egressRevision') AS egress_revision,
				(doc ->> 'egressApplied') AS egress_applied,
				(doc ->> 'signingFloor') AS signing_floor,
				(doc ->> 'signingApplied') AS signing_applied,
				(doc ->> 'signingAppliedState') AS signing_applied_state,
				(doc ->> 'environmentId') AS environment_id,
				(doc ->> 'environmentIds') AS environment_ids,
				(doc -> 'memoryDropped' ->> 'at') AS memory_dropped_at,
				(doc -> 'moving' ->> 'heartbeatAt') AS moving_heartbeat_at,
				(doc -> 'upgrading' ->> 'heartbeatAt') AS upgrading_heartbeat_at,
				(doc -> 'booting' ->> 'heartbeatAt') AS booting_heartbeat_at,
				(doc -> 'recreating' ->> 'heartbeatAt') AS recreating_heartbeat_at,
				(doc -> 'deleteOwed' ->> 'at') AS delete_owed_at,
				(doc -> 'deleteOwed' ->> 'claimedAt') AS delete_owed_claimed_at,
				((doc -> 'losing') IS NOT NULL) AS has_losing,
				((doc -> 'lostEvent') IS NOT NULL) AS has_lost_event
			FROM matched`
		: `SELECT id,
				json_extract(data, '$.state') AS state,
				json_extract(data, '$.type') AS type,
				json_extract(data, '$.hostId') AS host_id,
				json_extract(data, '$.latestSnapshotId') AS latest_snapshot_id,
				json_extract(data, '$.stopsAt') AS stops_at,
				json_extract(data, '$.stopFor') AS stop_for,
				json_extract(data, '$.stopClaimedAt') AS stop_claimed_at,
				json_extract(data, '$.idleStopMinutes') AS idle_stop_minutes,
				json_extract(data, '$.lastActiveAt') AS last_active_at,
				json_extract(data, '$.startedAt') AS started_at,
				json_extract(data, '$.egressRevision') AS egress_revision,
				json_extract(data, '$.egressApplied') AS egress_applied,
				json_extract(data, '$.signingFloor') AS signing_floor,
				json_extract(data, '$.signingApplied') AS signing_applied,
				json_extract(data, '$.signingAppliedState') AS signing_applied_state,
				json_extract(data, '$.environmentId') AS environment_id,
				json_extract(data, '$.environmentIds') AS environment_ids,
				json_extract(data, '$.memoryDropped.at') AS memory_dropped_at,
				json_extract(data, '$.moving.heartbeatAt') AS moving_heartbeat_at,
				json_extract(data, '$.upgrading.heartbeatAt') AS upgrading_heartbeat_at,
				json_extract(data, '$.booting.heartbeatAt') AS booting_heartbeat_at,
				json_extract(data, '$.recreating.heartbeatAt') AS recreating_heartbeat_at,
				json_extract(data, '$.deleteOwed.at') AS delete_owed_at,
				json_extract(data, '$.deleteOwed.claimedAt') AS delete_owed_claimed_at,
				(json_extract(data, '$.losing') IS NOT NULL) AS has_losing,
				(json_extract(data, '$.lostEvent') IS NOT NULL) AS has_lost_event
			FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND json_extract(data, '$.state') IN ('starting', 'stopping', 'error', 'deleting', 'running')
			ORDER BY seq`;
	const commandIdsSql = postgres
		? `SELECT id FROM compute_api_records
			WHERE kind = 'commands' AND (compute_api_jsonb(data) ->> 'sandboxId') = ?
			ORDER BY (compute_api_jsonb(data) ->> 'startedAt')::double precision DESC, seq ASC
			LIMIT ? OFFSET ?`
		: `SELECT id FROM compute_api_records
			WHERE kind = 'commands' AND json_extract(data, '$.sandboxId') = ?
			ORDER BY json_extract(data, '$.startedAt') DESC, seq ASC
			LIMIT ? OFFSET ?`;
	const snapshotCreated = postgres
		? "(compute_api_jsonb(data) ->> 'createdAt')::double precision"
		: "json_extract(data, '$.createdAt')";
	const snapshotNotDeleting = postgres
		? "(compute_api_jsonb(data) ->> 'state') != 'deleting'"
		: "json_extract(data, '$.state') != 'deleting'";
	const snapshotBySandbox = postgres
		? "(compute_api_jsonb(data) ->> 'sandboxId') = ?"
		: "json_extract(data, '$.sandboxId') = ?";
	const snapshotByAccount = postgres
		? "(compute_api_jsonb(data) ->> 'accountId') = ?"
		: "json_extract(data, '$.accountId') = ?";
	const snapshotByKind = postgres ? "(compute_api_jsonb(data) ->> 'kind') = ?" : "json_extract(data, '$.kind') = ?";
	const deliveriesPageSql = postgres
		? `SELECT data FROM compute_api_records
			WHERE kind = 'deliveries'
				AND (compute_api_jsonb(data) ->> 'webhookId') = ?
				AND (compute_api_jsonb(data) ->> 'createdAt')::double precision >= ?
			ORDER BY (compute_api_jsonb(data) ->> 'createdAt')::double precision DESC, seq ASC
			LIMIT ? OFFSET ?`
		: `SELECT data FROM compute_api_records
			WHERE kind = 'deliveries'
				AND json_extract(data, '$.webhookId') = ?
				AND json_extract(data, '$.createdAt') >= ?
			ORDER BY json_extract(data, '$.createdAt') DESC, seq ASC
			LIMIT ? OFFSET ?`;
	const deleteIdempotencyLikeSql = `DELETE FROM compute_api_records
		WHERE kind = 'idempotency' AND id IN (
			SELECT id FROM compute_api_records
			WHERE kind = 'idempotency' AND id LIKE ? ESCAPE '!'
			LIMIT ?
		) RETURNING id`;
	const deleteIdempotencyRangeSql = `DELETE FROM compute_api_records
		WHERE kind = 'idempotency' AND id IN (
			SELECT id FROM compute_api_records
			WHERE kind = 'idempotency' AND id >= ? AND id < ?
			LIMIT ?
		) RETURNING id`;
	const deleteIdempotencyGlobSql = `DELETE FROM compute_api_records
		WHERE kind = 'idempotency' AND id IN (
			SELECT id FROM compute_api_records
			WHERE kind = 'idempotency' AND id GLOB ?
			LIMIT ?
		) RETURNING id`;
	const snapshotUsesSql = postgres
		? `SELECT compute_api_jsonb(data) -> 'source' ->> 'snapshotId' AS src,
				compute_api_jsonb(data) -> 'upgradedFrom' ->> 'snapshotId' AS upg
			FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND (compute_api_jsonb(data) ->> 'accountId') = ?
				AND ((compute_api_jsonb(data) -> 'source' ->> 'snapshotId') IS NOT NULL
					OR (compute_api_jsonb(data) -> 'upgradedFrom' ->> 'snapshotId') IS NOT NULL)`
		: `SELECT json_extract(data, '$.source.snapshotId') AS src,
				json_extract(data, '$.upgradedFrom.snapshotId') AS upg
			FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND json_extract(data, '$.accountId') = ?
				AND (json_extract(data, '$.source.snapshotId') IS NOT NULL
					OR json_extract(data, '$.upgradedFrom.snapshotId') IS NOT NULL)`;
	const accountIs = postgres
		? "(compute_api_jsonb(data) ->> 'accountId') = ?"
		: "json_extract(data, '$.accountId') = ?";
	const stateIs = postgres ? "(compute_api_jsonb(data) ->> 'state')" : "json_extract(data, '$.state')";
	const runEnd = lastRunEnd(postgres);
	const undeletedRunsSql = postgres
		? `WITH matched AS MATERIALIZED (
				SELECT compute_api_jsonb(data) AS doc FROM compute_api_records
				WHERE kind = 'sandboxes' AND ${accountIs} AND ${stateIs} IN (${UNDELETED_SANDBOX_STATES.map((state) => `'${state}'`).join(", ")})
			)
			SELECT ${sandboxRunsObject(true)} AS data FROM matched`
		: `SELECT ${sandboxRunsObject(false)} AS data FROM compute_api_records
			WHERE kind = 'sandboxes' AND ${accountIs} AND ${stateIs} IN (${UNDELETED_SANDBOX_STATES.map((state) => `'${state}'`).join(", ")})`;
	// By the index's own order, so a page is a seek and a walk, with nothing sorted.
	const deletedRunsSql = postgres
		? `WITH matched AS MATERIALIZED (
				SELECT compute_api_jsonb(data) AS doc, ${runEnd} AS ended_at, seq FROM compute_api_records
				WHERE kind = 'sandboxes' AND ${accountIs} AND ${stateIs} = 'deleted' AND ${runEnd} >= ? AND (${runEnd} > ? OR seq > ?)
				ORDER BY ${runEnd}, seq LIMIT ?
			)
			SELECT ${sandboxRunsObject(true)} AS data, ended_at, seq FROM matched`
		: `SELECT ${sandboxRunsObject(false)} AS data, ${runEnd} AS ended_at, seq FROM compute_api_records
			WHERE kind = 'sandboxes' AND ${accountIs} AND ${stateIs} = 'deleted' AND ${runEnd} >= ? AND (${runEnd} > ? OR seq > ?)
			ORDER BY ${runEnd}, seq LIMIT ?`;
	const pruneUsageClaimsSql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'usageClaims' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'usageClaims' AND (compute_api_jsonb(data) ->> 'keepUntil')::double precision < ?
				LIMIT ?
			) RETURNING id`
		: `DELETE FROM compute_api_records
			WHERE kind = 'usageClaims' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'usageClaims' AND json_extract(data, '$.keepUntil') < ?
				LIMIT ?
			) RETURNING id`;
	const pruneIdempotencySql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'idempotency' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'idempotency' AND (compute_api_jsonb(data) ->> 'createdAt')::double precision < ?
				LIMIT ?
			) RETURNING id`
		: `DELETE FROM compute_api_records
			WHERE kind = 'idempotency' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'idempotency' AND json_extract(data, '$.createdAt') < ?
				LIMIT ?
			) RETURNING id`;
	const placedStateList = PLACED_SANDBOX_STATES.map((state) => `'${state}'`).join(", ");
	const activeStateList = ACTIVE_SANDBOX_STATES.map((state) => `'${state}'`).join(", ");
	const listHostSandboxesForUsageSql = postgres
		? `SELECT id, (compute_api_jsonb(data) -> 'oomKills')::text AS oom_kills
			FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND (compute_api_jsonb(data) ->> 'hostId') = ?
				AND (compute_api_jsonb(data) ->> 'state') IN (${placedStateList})`
		: `SELECT id, json_extract(data, '$.oomKills') AS oom_kills
			FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND json_extract(data, '$.hostId') = ?
				AND json_extract(data, '$.state') IN (${placedStateList})`;
	const countActiveSandboxesSql = postgres
		? `SELECT COUNT(*) AS count FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND (compute_api_jsonb(data) ->> 'accountId') = ?
				AND (compute_api_jsonb(data) ->> 'state') IN (${activeStateList})`
		: `SELECT COUNT(*) AS count FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND json_extract(data, '$.accountId') = ?
				AND json_extract(data, '$.state') IN (${activeStateList})`;
	const undeletedStateList = UNDELETED_SANDBOX_STATES.map((state) => `'${state}'`).join(", ");
	const listMicrovmsMissingPortsSql = postgres
		? `SELECT id FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND (compute_api_jsonb(data) ->> 'type') = 'microvm'
				AND (compute_api_jsonb(data) ->> 'state') <> 'deleted'
				AND COALESCE((compute_api_jsonb(data) -> 'capabilities' ->> 'ports')::boolean, false) = false`
		: `SELECT id FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND json_extract(data, '$.type') = 'microvm'
				AND json_extract(data, '$.state') IN (${undeletedStateList})
				AND COALESCE(json_extract(data, '$.capabilities.ports'), 0) = 0`;
	const sandboxSeqExpr = postgres
		? "nextval('compute_api_records_seq')"
		: "(SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = 'sandboxes')";
	const insertSandboxIfUnderLimitSql = postgres
		? `INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT 'sandboxes', ?, ${sandboxSeqExpr}, 1, ?
			WHERE (
				SELECT COUNT(*) FROM compute_api_records
				WHERE kind = 'sandboxes'
					AND (compute_api_jsonb(data) ->> 'accountId') = ?
					AND (compute_api_jsonb(data) ->> 'state') IN (${activeStateList})
			) + ? <= ?
			ON CONFLICT (kind, id) DO NOTHING`
		: `INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT 'sandboxes', ?, ${sandboxSeqExpr}, 1, ?
			WHERE (
				SELECT COUNT(*) FROM compute_api_records
				WHERE kind = 'sandboxes'
					AND json_extract(data, '$.accountId') = ?
					AND json_extract(data, '$.state') IN (${activeStateList})
			) + ? <= ?
			ON CONFLICT (kind, id) DO NOTHING`;
	const insertSandboxFollowSql = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT 'sandboxes', ?, ${sandboxSeqExpr}, 1, ?
		WHERE EXISTS (SELECT 1 FROM compute_api_records WHERE kind = 'sandboxes' AND id = ?)
		ON CONFLICT (kind, id) DO NOTHING`;
	const listRecentGithubRunnerJobsSql = postgres
		? `SELECT data FROM compute_api_records
			WHERE kind = 'githubRunnerJobs' AND (compute_api_jsonb(data) ->> 'integrationId') = ?
			ORDER BY (compute_api_jsonb(data) ->> 'queuedAt')::double precision DESC, (compute_api_jsonb(data) ->> 'jobId')::double precision DESC
			LIMIT ?`
		: `SELECT data FROM compute_api_records
			WHERE kind = 'githubRunnerJobs' AND json_extract(data, '$.integrationId') = ?
			ORDER BY json_extract(data, '$.queuedAt') DESC, json_extract(data, '$.jobId') DESC
			LIMIT ?`;
	const pruneGithubRunnerJobsSql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'githubRunnerJobs' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'githubRunnerJobs'
					AND (compute_api_jsonb(data) ->> 'integrationId') = ?
					AND (compute_api_jsonb(data) ->> 'state') IN ('completed', 'ignored')
					AND (compute_api_jsonb(data) ->> 'updatedAt')::double precision < ?
				LIMIT ?
			) RETURNING id`
		: `DELETE FROM compute_api_records
			WHERE kind = 'githubRunnerJobs' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'githubRunnerJobs'
					AND json_extract(data, '$.integrationId') = ?
					AND json_extract(data, '$.state') IN ('completed', 'ignored')
					AND json_extract(data, '$.updatedAt') < ?
				LIMIT ?
			) RETURNING id`;
	const listDueDeliveriesSql = postgres
		? `SELECT data FROM compute_api_records
			WHERE kind = 'deliveries'
				AND (compute_api_jsonb(data) ->> 'state') = 'pending'
				AND COALESCE((compute_api_jsonb(data) ->> 'nextAttemptAt')::double precision, 0) <= ?
			ORDER BY COALESCE((compute_api_jsonb(data) ->> 'nextAttemptAt')::double precision, 0) ASC, seq ASC
			LIMIT ?`
		: `SELECT data FROM compute_api_records
			WHERE kind = 'deliveries'
				AND json_extract(data, '$.state') = 'pending'
				AND COALESCE(json_extract(data, '$.nextAttemptAt'), 0) <= ?
			ORDER BY COALESCE(json_extract(data, '$.nextAttemptAt'), 0) ASC, seq ASC
			LIMIT ?`;
	const outboxDueAt = outboxDueSql(postgres);
	const listDueOutboxSql = `SELECT data FROM compute_api_records
			WHERE kind = 'eventOutbox' AND ${outboxDueAt} <= ?
			ORDER BY ${outboxDueAt} ASC, seq ASC
			LIMIT ?`;
	const pruneFinishedDeliveriesSql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'deliveries' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'deliveries'
					AND (compute_api_jsonb(data) ->> 'state') IN ('delivered', 'failed')
					AND (compute_api_jsonb(data) ->> 'createdAt')::double precision < ?
				LIMIT ?
			) RETURNING id`
		: `DELETE FROM compute_api_records
			WHERE kind = 'deliveries' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'deliveries'
					AND json_extract(data, '$.state') IN ('delivered', 'failed')
					AND json_extract(data, '$.createdAt') < ?
				LIMIT ?
			) RETURNING id`;
	const events = sqlCollection<StoredEvent>(driver, EVENTS);
	const eventOutbox = sqlCollection<StoredEventOutbox>(driver, EVENT_OUTBOX);
	const fileUrls = sqlCollection<StoredFileUrl>(driver, "fileUrls");
	const deviceLogins = sqlCollection<StoredDeviceLogin>(driver, "deviceLogins");
	const deleteCommandsForSandboxSql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'commands' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'commands' AND (compute_api_jsonb(data) ->> 'sandboxId') = ?
				LIMIT ?
			) RETURNING id`
		: `DELETE FROM compute_api_records
			WHERE kind = 'commands' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'commands' AND json_extract(data, '$.sandboxId') = ?
				LIMIT ?
			) RETURNING id`;
	const deleteDeliveriesForWebhookSql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'deliveries' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'deliveries' AND (compute_api_jsonb(data) ->> 'webhookId') = ?
				LIMIT ?
			) RETURNING id`
		: `DELETE FROM compute_api_records
			WHERE kind = 'deliveries' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'deliveries' AND json_extract(data, '$.webhookId') = ?
				LIMIT ?
			) RETURNING id`;
	const deleteAccountHistorySqlFor = (kind: "deliveries" | "events" | "eventOutbox" | "egress") =>
		postgres
			? `DELETE FROM compute_api_records
				WHERE kind = '${kind}' AND id IN (
					SELECT id FROM compute_api_records
					WHERE kind = '${kind}' AND (compute_api_jsonb(data) ->> 'accountId') = ?
					LIMIT ?
				) RETURNING id`
			: `DELETE FROM compute_api_records
				WHERE kind = '${kind}' AND id IN (
					SELECT id FROM compute_api_records
					WHERE kind = '${kind}' AND json_extract(data, '$.accountId') = ?
					LIMIT ?
				) RETURNING id`;
	const deleteAccountHistorySql = {
		deliveries: deleteAccountHistorySqlFor("deliveries"),
		events: deleteAccountHistorySqlFor("events"),
		eventOutbox: deleteAccountHistorySqlFor("eventOutbox"),
		egress: deleteAccountHistorySqlFor("egress"),
	} as const;
	const pruneExpiredFileUrlsSql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'fileUrls' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'fileUrls' AND (compute_api_jsonb(data) ->> 'expiresAt')::double precision <= ?
				LIMIT ?
			) RETURNING id`
		: `DELETE FROM compute_api_records
			WHERE kind = 'fileUrls' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'fileUrls' AND json_extract(data, '$.expiresAt') <= ?
				LIMIT ?
			) RETURNING id`;
	const pruneExpiredDeviceLoginsSql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'deviceLogins' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'deviceLogins' AND (compute_api_jsonb(data) ->> 'expiresAt')::double precision <= ?
				LIMIT ?
			) RETURNING id`
		: `DELETE FROM compute_api_records
			WHERE kind = 'deviceLogins' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'deviceLogins' AND json_extract(data, '$.expiresAt') <= ?
				LIMIT ?
			) RETURNING id`;
	const countPendingDeviceLoginsSql = postgres
		? `SELECT COUNT(*) AS count FROM compute_api_records
			WHERE kind = 'deviceLogins'
				AND (compute_api_jsonb(data) ->> 'state') = 'pending'
				AND (compute_api_jsonb(data) ->> 'expiresAt')::double precision > ?`
		: `SELECT COUNT(*) AS count FROM compute_api_records
			WHERE kind = 'deviceLogins'
				AND json_extract(data, '$.state') = 'pending'
				AND json_extract(data, '$.expiresAt') > ?`;
	return {
		persistent: true,
		users: sqlCollection(driver, "users"),
		accounts: sqlCollection(driver, "accounts"),
		members: sqlCollection(driver, "members"),
		invites: sqlCollection(driver, "invites"),
		sandboxes,
		commands,
		snapshots,
		apiKeys: sqlCollection(driver, "apiKeys"),
		personalTokens: sqlCollection(driver, "personalTokens"),
		webhooks: sqlCollection(driver, WEBHOOKS),
		deliveries,
		telemetry: sqlCollection(driver, "telemetry"),
		proxies: sqlCollection(driver, "proxies"),
		hosts: sqlCollection(driver, "hosts"),
		joinTokens: sqlCollection(driver, "joinTokens"),
		pools: sqlCollection(driver, "pools"),
		events,
		eventOutbox,
		eventWrites: sqlEventWrites(driver),
		idempotency,
		deviceLogins,
		environments: sqlCollection(driver, "environments"),
		egress,
		egressWrites: sqlEgressWrites(driver, egress, sandboxes),
		bundles: sqlCollection(driver, "bundles"),
		bucketSources: sqlCollection(driver, "bucketSources"),
		fileUrls,
		settings: sqlCollection(driver, "settings"),
		usageClaims,
		async listSandboxesForSweep() {
			const optString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
			const optNumber = (value: unknown): number | undefined => {
				if (value === null || value === undefined) return undefined;
				const parsed = typeof value === "number" ? value : Number(value);
				return Number.isFinite(parsed) ? parsed : undefined;
			};
			const optStringArray = (value: unknown): string[] | undefined => {
				if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
				if (typeof value !== "string") return undefined;
				try {
					const parsed: unknown = JSON.parse(value);
					return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : undefined;
				} catch {
					return undefined;
				}
			};
			const flag = (value: unknown): boolean => value === true || value === 1 || value === "1";
			try {
				const rows = await driver.query(sandboxesForSweepSql);
				return rows.map((row): SweepSandboxSummary => {
					const hostId = optString(row.host_id);
					const latestSnapshotId = optString(row.latest_snapshot_id);
					const stopsAt = optNumber(row.stops_at);
					const stopFor = optString(row.stop_for);
					const stopClaimedAt = optNumber(row.stop_claimed_at);
					const idleStopMinutes = optNumber(row.idle_stop_minutes);
					const lastActiveAt = optNumber(row.last_active_at);
					const startedAt = optNumber(row.started_at);
					const egressRevision = optNumber(row.egress_revision);
					const egressApplied = optNumber(row.egress_applied);
					const signingFloor = optNumber(row.signing_floor);
					const signingApplied = optNumber(row.signing_applied);
					const signingAppliedState = optString(row.signing_applied_state);
					const environmentId = optString(row.environment_id);
					const environmentIds = optStringArray(row.environment_ids);
					const memoryDroppedAt = optNumber(row.memory_dropped_at);
					const movingHeartbeatAt = optNumber(row.moving_heartbeat_at);
					const upgradingHeartbeatAt = optNumber(row.upgrading_heartbeat_at);
					const bootingHeartbeatAt = optNumber(row.booting_heartbeat_at);
					const recreatingHeartbeatAt = optNumber(row.recreating_heartbeat_at);
					const deleteOwedAt = optNumber(row.delete_owed_at);
					const deleteOwedClaimedAt = optNumber(row.delete_owed_claimed_at);
					return {
						id: String(row.id),
						state: String(row.state) as computeSchema.SandboxState,
						type: String(row.type) as computeSchema.SandboxType,
						...(hostId === undefined ? {} : { hostId }),
						...(latestSnapshotId === undefined ? {} : { latestSnapshotId }),
						...(stopsAt === undefined ? {} : { stopsAt }),
						...(stopFor === undefined ? {} : { stopFor }),
						...(stopClaimedAt === undefined ? {} : { stopClaimedAt }),
						...(idleStopMinutes === undefined ? {} : { idleStopMinutes }),
						...(lastActiveAt === undefined ? {} : { lastActiveAt }),
						...(startedAt === undefined ? {} : { startedAt }),
						...(egressRevision === undefined ? {} : { egressRevision }),
						...(egressApplied === undefined ? {} : { egressApplied }),
						...(signingFloor === undefined ? {} : { signingFloor }),
						...(signingApplied === undefined ? {} : { signingApplied }),
						...(signingAppliedState === undefined ? {} : { signingAppliedState }),
						...(environmentId === undefined ? {} : { environmentId }),
						...(environmentIds === undefined ? {} : { environmentIds }),
						...(memoryDroppedAt === undefined ? {} : { memoryDroppedAt }),
						...(movingHeartbeatAt === undefined ? {} : { movingHeartbeatAt }),
						...(upgradingHeartbeatAt === undefined ? {} : { upgradingHeartbeatAt }),
						...(bootingHeartbeatAt === undefined ? {} : { bootingHeartbeatAt }),
						...(recreatingHeartbeatAt === undefined ? {} : { recreatingHeartbeatAt }),
						...(deleteOwedAt === undefined ? {} : { deleteOwedAt }),
						...(deleteOwedClaimedAt === undefined ? {} : { deleteOwedClaimedAt }),
						...(flag(row.has_losing) ? { hasLosing: true } : {}),
						...(flag(row.has_lost_event) ? { hasLostEvent: true } : {}),
					};
				});
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				// Postgres jsonb fails on a row holding an escaped NUL; fall back to scanning in JS.
				return (await sandboxes.list(undefined, { state: SWEEP_SANDBOX_STATES })).map(sweepSummaryOf);
			}
		},
		async snapshotUses(accountId) {
			const uses = new Map<string, number>();
			try {
				const rows = await driver.query(snapshotUsesSql, [accountId]);
				for (const row of rows) {
					if (typeof row.src === "string") uses.set(row.src, (uses.get(row.src) ?? 0) + 1);
					if (typeof row.upg === "string") uses.set(row.upg, (uses.get(row.upg) ?? 0) + 1);
				}
				return uses;
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				// Postgres jsonb fails on a row holding an escaped NUL; fall back to scanning in JS.
				for (const sandbox of await sandboxes.list({ accountId })) {
					const from = sandbox.source?.snapshotId;
					if (from !== undefined) uses.set(from, (uses.get(from) ?? 0) + 1);
					const into = sandbox.upgradedFrom?.snapshotId;
					if (into !== undefined) uses.set(into, (uses.get(into) ?? 0) + 1);
				}
				return uses;
			}
		},
		async sandboxRuns(accountId, since, { limit, after }) {
			try {
				// The undeleted ones come with the first page, over its limit, and first: a sandbox may stop, resume or be deleted
				// as the pages are read, but a deleted one never changes again, so none slips between the two reads.
				const undeleted = after === undefined ? await driver.query(undeletedRunsSql, [accountId]) : [];
				const from = after ?? { endedAt: since, seq: Number.MAX_SAFE_INTEGER };
				const deleted = await driver.query(deletedRunsSql, [accountId, from.endedAt, from.endedAt, from.seq, limit]);
				const last = deleted.at(-1);
				return {
					items: [...undeleted, ...deleted].map((row) => withoutNulls(parse<SandboxRuns>(row))),
					...(deleted.length === limit && last !== undefined
						? { next: { endedAt: sqlNumber(last.ended_at), seq: sqlNumber(last.seq) } }
						: {}),
				};
			} catch (error) {
				// Postgres jsonb fails on a row holding an escaped NUL; fall back to scanning in JS, all in one page.
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				return { items: await sandboxes.list({ accountId }) };
			}
		},
		async pruneUsageClaims(before, limit) {
			const batch = Math.max(1, limit);
			try {
				const rows = await driver.query(pruneUsageClaimsSql, [before, batch]);
				return rows.length;
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const expired = (await usageClaims.list()).filter((claim) => claim.keepUntil < before).slice(0, batch);
				let removed = 0;
				for (const claim of expired) {
					if (await usageClaims.delete(claim.id)) removed++;
				}
				return removed;
			}
		},
		deletions: sqlCollection(driver, "deletions"),
		departures: sqlCollection(driver, "departures"),
		organisationDeletions: sqlCollection(driver, "organisationDeletions"),
		evacuations: sqlCollection(driver, "evacuations"),
		personWrites: sqlPersonWrites(driver),
		ownerWrites: sqlOwnerWrites(driver),
		templates: sqlCollection(driver, TEMPLATES),
		templateVersions: sqlCollection(driver, TEMPLATE_VERSIONS),
		templateWrites: sqlTemplateWrites(driver),
		templateSnapshots: sqlCollection(driver, "templateSnapshots"),
		templateBases: sqlCollection(driver, "templateBases"),
		githubRunners: sqlCollection(driver, "githubRunners"),
		githubRunnerJobs,
		async listRecentGithubRunnerJobs(integrationId, limit) {
			const batch = Math.max(1, limit);
			try {
				const rows = await driver.query(listRecentGithubRunnerJobsSql, [integrationId, batch]);
				return rows.map((row) => parse<StoredGithubRunnerJob>(row));
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				return (await githubRunnerJobs.list({ integrationId }))
					.sort((a, b) => b.queuedAt - a.queuedAt || b.jobId - a.jobId)
					.slice(0, batch);
			}
		},
		async pruneGithubRunnerJobs(integrationId, before, limit) {
			const batch = Math.max(1, limit);
			try {
				const rows = await driver.query(pruneGithubRunnerJobsSql, [integrationId, before, batch]);
				return rows.length;
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const expired = (await githubRunnerJobs.list({ integrationId }, { state: ["completed", "ignored"] }))
					.filter((job) => job.updatedAt < before)
					.slice(0, batch);
				let removed = 0;
				for (const job of expired) {
					if (await githubRunnerJobs.delete(job.id)) removed++;
				}
				return removed;
			}
		},
		githubRunnerMachines: sqlCollection(driver, "githubRunnerMachines"),
		stickyDisks: sqlCollection(driver, STICKY_DISKS),
		stickyDiskVersions: sqlCollection(driver, STICKY_DISK_VERSIONS),
		stickyDiskNames: sqlCollection(driver, STICKY_DISK_NAMES),
		stickyDiskWrites: sqlStickyDiskWrites(driver),
		diskHolders: sqlCollection(driver, DISK_HOLDERS),
		diskReports: sqlCollection(driver, DISK_REPORTS),
		diskHolderWrites: sqlDiskHolderWrites(driver),
		async listCommandsPage(sandboxId, { offset, limit }) {
			const take = Math.max(1, limit);
			const skip = Math.max(0, offset);
			try {
				// Pick only the page's IDs (plus one lookahead) from the covering index so `data` (stdout/stderr) is read
				// solely for the commands answered.
				const idRows = await driver.query(commandIdsSql, [sandboxId, take + 1, skip]);
				const hasMore = idRows.length > take;
				const pageIds = idRows.slice(0, take).map((row) => String(row.id));
				if (pageIds.length === 0) return { items: [], hasMore: false };
				const byId = new Map<string, StoredCommand>();
				for (const chunk of chunksOf(pageIds)) {
					const placeholders = chunk.map(() => "?").join(", ");
					const rows = await driver.query(
						`SELECT id, data FROM compute_api_records WHERE kind = 'commands' AND id IN (${placeholders})`,
						chunk,
					);
					for (const row of rows) byId.set(String(row.id), parse<StoredCommand>(row));
				}
				const items = pageIds.flatMap((id) => {
					const item = byId.get(id);
					return item === undefined ? [] : [item];
				});
				return { items, hasMore };
			} catch (error) {
				// Postgres jsonb fails on a row holding an escaped NUL (binary output); fall back to scanning in JS.
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const sorted = [...(await commands.list({ sandboxId }))].sort((a, b) => b.startedAt - a.startedAt);
				return {
					items: sorted.slice(skip, skip + take),
					hasMore: skip + take < sorted.length,
				};
			}
		},
		async listSnapshotsPage(where, { limit, after }) {
			const take = Math.max(1, limit);
			// Narrow by sandboxId alone when given so SQLite chooses the sandbox index rather than scanning the account.
			const clauses: string[] = [];
			const params: SqlValue[] = [];
			if (where.sandboxId !== undefined) {
				clauses.push(snapshotBySandbox);
				params.push(where.sandboxId);
			} else if (where.kind !== undefined) {
				clauses.push(snapshotByAccount, snapshotByKind);
				params.push(where.accountId, where.kind);
			} else {
				clauses.push(snapshotByAccount);
				params.push(where.accountId);
			}
			clauses.push(snapshotNotDeleting);
			if (after !== undefined) {
				clauses.push(`${snapshotCreated} <= ? AND (${snapshotCreated} < ? OR seq > ?)`);
				params.push(after.at, after.at, after.seq);
			}
			params.push(take);
			const sql = `SELECT data, ${snapshotCreated} AS created_at, seq FROM compute_api_records
				WHERE kind = 'snapshots' AND ${clauses.join(" AND ")}
				ORDER BY ${snapshotCreated} DESC, seq ASC
				LIMIT ?`;
			try {
				const rows = await driver.query(sql, params);
				const items = rows
					.map((row) => parse<StoredSnapshot>(row))
					.filter(
						(snapshot) =>
							snapshot.accountId === where.accountId &&
							(where.sandboxId === undefined || snapshot.sandboxId === where.sandboxId) &&
							(where.kind === undefined || snapshot.kind === where.kind) &&
							snapshot.state !== "deleting",
					);
				const last = rows.at(-1);
				return {
					items,
					...(rows.length === take && last !== undefined
						? { next: { at: sqlNumber(last.created_at), seq: sqlNumber(last.seq) } satisfies NewestCursor }
						: {}),
				};
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const rows = await driver.query(
					"SELECT seq, data FROM compute_api_records WHERE kind = 'snapshots' ORDER BY seq ASC",
					[],
				);
				const items = rows
					.map((row) => ({ seq: sqlNumber(row.seq), item: parse<StoredSnapshot>(row) }))
					.filter(
						({ seq, item }) =>
							item.accountId === where.accountId &&
							(where.sandboxId === undefined || item.sandboxId === where.sandboxId) &&
							(where.kind === undefined || item.kind === where.kind) &&
							item.state !== "deleting" &&
							(after === undefined || item.createdAt < after.at || (item.createdAt === after.at && seq > after.seq)),
					)
					.sort((a, b) => b.item.createdAt - a.item.createdAt || a.seq - b.seq)
					.map(({ item }) => item);
				return { items };
			}
		},
		async listDeliveriesPage(webhookId, since, { offset, limit }) {
			const take = Math.max(1, limit);
			const skip = Math.max(0, offset);
			try {
				const rows = await driver.query(deliveriesPageSql, [webhookId, since, take + 1, skip]);
				return {
					items: rows.slice(0, take).map((row) => parse<StoredDelivery>(row)),
					hasMore: rows.length > take,
				};
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const sorted = (await deliveries.list({ webhookId }))
					.filter((delivery) => delivery.createdAt >= since)
					.sort((a, b) => b.createdAt - a.createdAt);
				return {
					items: sorted.slice(skip, skip + take),
					hasMore: skip + take < sorted.length,
				};
			}
		},
		async deleteIdempotencyByPrefix(prefix, limit) {
			const batch = Math.max(1, limit);
			if (postgres) {
				const rows = await driver.query(deleteIdempotencyLikeSql, [`${likeLiteral(prefix)}%`, batch]);
				return rows.length;
			}
			const upper = prefixUpperBound(prefix);
			if (upper !== undefined) {
				const rows = await driver.query(deleteIdempotencyRangeSql, [prefix, upper, batch]);
				return rows.length;
			}
			const rows = await driver.query(deleteIdempotencyGlobSql, [`${globLiteral(prefix)}*`, batch]);
			return rows.length;
		},
		async listDueDeliveries(at, limit) {
			const take = Math.max(1, limit);
			try {
				const rows = await driver.query(listDueDeliveriesSql, [at, take]);
				return rows.map((row) => parse<StoredDelivery>(row));
			} catch (error) {
				// Postgres jsonb fails on a row holding an escaped NUL; fall back to scanning pending deliveries in JS.
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				return (await deliveries.list({ state: "pending" }))
					.filter((delivery) => (delivery.nextAttemptAt ?? 0) <= at)
					.sort((a, b) => (a.nextAttemptAt ?? 0) - (b.nextAttemptAt ?? 0))
					.slice(0, take);
			}
		},
		listDueOutbox: async (at, limit) =>
			(await driver.query(listDueOutboxSql, [at, Math.max(1, limit)])).map((row) => parse<StoredEventOutbox>(row)),
		async pruneFinishedDeliveries(before, limit) {
			const batch = Math.max(1, limit);
			try {
				const rows = await driver.query(pruneFinishedDeliveriesSql, [before, batch]);
				return rows.length;
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const expired = (await deliveries.list(undefined, { state: ["delivered", "failed"] }))
					.filter((delivery) => delivery.createdAt < before)
					.slice(0, batch);
				let removed = 0;
				for (const delivery of expired) {
					if (await deliveries.delete(delivery.id)) removed++;
				}
				return removed;
			}
		},
		async completeDelivery(deliveryId, webhookId, apply) {
			const completePg = `WITH locked AS (
				SELECT kind, id, version, data
				FROM compute_api_records
				WHERE (kind = 'deliveries' AND id = ?) OR (kind = 'webhooks' AND id = ?)
				ORDER BY kind, id
				FOR UPDATE
			),
			ready AS (
				SELECT 1
				WHERE EXISTS (SELECT 1 FROM locked WHERE kind = 'deliveries' AND id = ? AND version = ? AND data = ?)
					AND EXISTS (SELECT 1 FROM locked WHERE kind = 'webhooks' AND id = ? AND version = ? AND data = ?)
			),
			updated_delivery AS (
				UPDATE compute_api_records
				SET data = ?, version = version + 1
				WHERE kind = 'deliveries' AND id = ? AND EXISTS (SELECT 1 FROM ready)
				RETURNING id
			),
			updated_webhook AS (
				UPDATE compute_api_records
				SET data = ?, version = version + 1
				WHERE kind = 'webhooks' AND id = ? AND EXISTS (SELECT 1 FROM ready)
				RETURNING id
			)
			SELECT d.id FROM updated_delivery d WHERE EXISTS (SELECT 1 FROM updated_webhook)`;
			const completeSqliteDelivery = `UPDATE compute_api_records
				SET data = ?, version = version + 1
				WHERE kind = 'deliveries' AND id = ? AND version = ? AND data = ?
					AND EXISTS (
						SELECT 1 FROM compute_api_records
						WHERE kind = 'webhooks' AND id = ? AND version = ? AND data = ?
					)`;
			const completeSqliteWebhook = `UPDATE compute_api_records
				SET data = ?, version = version + 1
				WHERE kind = 'webhooks' AND id = ? AND version = ? AND data = ?
					AND EXISTS (
						SELECT 1 FROM compute_api_records
						WHERE kind = 'deliveries' AND id = ? AND version = ? AND data = ?
					)`;
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [[deliveryRow], [webhookRow]] = await Promise.all([
					driver.query(SELECT_VERSIONED, [DELIVERIES, deliveryId]),
					driver.query(SELECT_VERSIONED, [WEBHOOKS, webhookId]),
				]);
				if (deliveryRow === undefined) return undefined;
				const currentDelivery = parse<StoredDelivery>(deliveryRow);
				const currentWebhook = webhookRow === undefined ? undefined : parse<StoredWebhook>(webhookRow);
				const next = apply(currentDelivery, currentWebhook);
				if (next === undefined) return undefined;
				const deliveryVersion = sqlNumber(deliveryRow.version);
				const deliveryData = String(deliveryRow.data);
				const nextDeliveryData = JSON.stringify(next.delivery);
				if (webhookRow === undefined || next.webhook === undefined) {
					const written = await driver.query(UPDATE_VERSIONED, [
						nextDeliveryData,
						DELIVERIES,
						deliveryId,
						deliveryVersion,
						deliveryData,
					]);
					if (written.length > 0) return JSON.parse(nextDeliveryData) as StoredDelivery;
					continue;
				}
				const webhookVersion = sqlNumber(webhookRow.version);
				const webhookData = String(webhookRow.data);
				const nextWebhookData = JSON.stringify(next.webhook);
				if (postgres) {
					const written = await driver.query(completePg, [
						deliveryId,
						webhookId,
						deliveryId,
						deliveryVersion,
						deliveryData,
						webhookId,
						webhookVersion,
						webhookData,
						nextDeliveryData,
						deliveryId,
						nextWebhookData,
						webhookId,
					]);
					if (written.length > 0) return JSON.parse(nextDeliveryData) as StoredDelivery;
					continue;
				}
				await driver.batch([
					{
						sql: completeSqliteDelivery,
						params: [
							nextDeliveryData,
							deliveryId,
							deliveryVersion,
							deliveryData,
							webhookId,
							webhookVersion,
							webhookData,
						],
					},
					{
						sql: completeSqliteWebhook,
						params: [
							nextWebhookData,
							webhookId,
							webhookVersion,
							webhookData,
							deliveryId,
							deliveryVersion + 1,
							nextDeliveryData,
						],
					},
				]);
				const [after] = await driver.query(SELECT_VERSIONED, [DELIVERIES, deliveryId]);
				if (
					after !== undefined &&
					sqlNumber(after.version) === deliveryVersion + 1 &&
					String(after.data) === nextDeliveryData
				) {
					return JSON.parse(nextDeliveryData) as StoredDelivery;
				}
			}
			throw new Error(
				`The delivery ${deliveryId} or webhook ${webhookId} kept changing while completing; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		async deleteCommandsForSandbox(sandboxId, limit) {
			const batch = Math.max(1, limit);
			try {
				const rows = await driver.query(deleteCommandsForSandboxSql, [sandboxId, batch]);
				return rows.length;
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const slice = (await commands.list({ sandboxId })).slice(0, batch);
				let removed = 0;
				for (const command of slice) {
					if (await commands.delete(command.id)) removed++;
				}
				return removed;
			}
		},
		async deleteDeliveriesForWebhook(webhookId, limit) {
			const batch = Math.max(1, limit);
			try {
				const rows = await driver.query(deleteDeliveriesForWebhookSql, [webhookId, batch]);
				return rows.length;
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const slice = (await deliveries.list({ webhookId })).slice(0, batch);
				let removed = 0;
				for (const delivery of slice) {
					if (await deliveries.delete(delivery.id)) removed++;
				}
				return removed;
			}
		},
		async deleteAccountHistory(kind, accountId, limit) {
			const batch = Math.max(1, limit);
			try {
				const rows = await driver.query(deleteAccountHistorySql[kind], [accountId, batch]);
				return rows.length;
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const collection =
					kind === "deliveries"
						? deliveries
						: kind === "events"
							? events
							: kind === "eventOutbox"
								? eventOutbox
								: egress;
				const slice = (await collection.list({ accountId })).slice(0, batch);
				let removed = 0;
				for (const record of slice) {
					if (await collection.delete(record.id)) removed++;
				}
				return removed;
			}
		},
		async pruneExpiredFileUrls(before, limit) {
			const batch = Math.max(1, limit);
			try {
				const rows = await driver.query(pruneExpiredFileUrlsSql, [before, batch]);
				return rows.length;
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const expired = (await fileUrls.list()).filter((grant) => grant.expiresAt <= before).slice(0, batch);
				let removed = 0;
				for (const grant of expired) {
					if (await fileUrls.delete(grant.id)) removed++;
				}
				return removed;
			}
		},
		async pruneExpiredDeviceLogins(before, limit) {
			const batch = Math.max(1, limit);
			try {
				const rows = await driver.query(pruneExpiredDeviceLoginsSql, [before, batch]);
				return rows.length;
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const expired = (await deviceLogins.list()).filter((login) => login.expiresAt <= before).slice(0, batch);
				let removed = 0;
				for (const login of expired) {
					if (await deviceLogins.delete(login.id)) removed++;
				}
				return removed;
			}
		},
		async countPendingDeviceLogins(at) {
			try {
				const [row] = await driver.query(countPendingDeviceLoginsSql, [at]);
				return row === undefined ? 0 : sqlNumber(row.count);
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				return (await deviceLogins.list({ state: "pending" })).filter((login) => login.expiresAt > at).length;
			}
		},
		sandboxSamples,
		async listHostSandboxesForUsage(hostId) {
			try {
				const rows = await driver.query(listHostSandboxesForUsageSql, [hostId]);
				return rows.map((row): HostSandboxUsageInfo => {
					const raw = row.oom_kills;
					let oomKills: StoredSandbox["oomKills"];
					if (typeof raw === "string") {
						try {
							oomKills = JSON.parse(raw) as StoredSandbox["oomKills"];
						} catch {
							oomKills = undefined;
						}
					}
					return { id: String(row.id), ...(oomKills === undefined ? {} : { oomKills }) };
				});
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				return (await sandboxes.list({ hostId }, { state: PLACED_SANDBOX_STATES }))
					.filter((sandbox) => sandbox.state !== "deleted" && sandbox.state !== "deleting")
					.map((sandbox) => ({
						id: sandbox.id,
						...(sandbox.oomKills === undefined ? {} : { oomKills: sandbox.oomKills }),
					}));
			}
		},
		async countActiveSandboxes(accountId) {
			try {
				const [row] = await driver.query(countActiveSandboxesSql, [accountId]);
				return row === undefined ? 0 : sqlNumber(row.count);
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const active = new Set<string>(ACTIVE_SANDBOX_STATES);
				return (await sandboxes.list({ accountId }, { state: ACTIVE_SANDBOX_STATES })).filter((s) =>
					active.has(s.state),
				).length;
			}
		},
		async insertSandboxesWithinLimit(records, accountId, limit) {
			if (records.length === 0) return true;
			if (limit === undefined) {
				for (const record of records) await sandboxes.put(record);
				return true;
			}
			const first = records[0];
			if (first === undefined) return true;
			// On SQLite (single writer), a single-sandbox insert checks the index count and inserts in one statement.
			if (!postgres && records.length === 1) {
				const rows = await driver.query(`${insertSandboxIfUnderLimitSql} RETURNING id`, [
					first.id,
					JSON.stringify(first),
					accountId,
					1,
					limit,
				]);
				return rows.length > 0;
			}
			// On Postgres, lock per account for the transaction so concurrent creates cannot both pass the count check.
			const statements: { sql: string; params: SqlValue[] }[] = [
				...(postgres ? [{ sql: "SELECT pg_advisory_xact_lock(731610201, hashtext(?))", params: [accountId] }] : []),
				{
					sql: insertSandboxIfUnderLimitSql,
					params: [first.id, JSON.stringify(first), accountId, records.length, limit],
				},
				...records.slice(1).map((record) => ({
					sql: insertSandboxFollowSql,
					params: [record.id, JSON.stringify(record), first.id],
				})),
			];
			await driver.batch(statements);
			const [row] = await driver.query("SELECT id FROM compute_api_records WHERE kind = 'sandboxes' AND id = ?", [
				first.id,
			]);
			return row !== undefined;
		},
		async listMicrovmsMissingPorts() {
			try {
				const rows = await driver.query(listMicrovmsMissingPortsSql);
				return rows.map((row) => String(row.id));
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				return (await sandboxes.list({ type: "microvm" }, { state: UNDELETED_SANDBOX_STATES }))
					.filter((sandbox) => !sandbox.capabilities.ports)
					.map((sandbox) => sandbox.id);
			}
		},
		async pruneIdempotency(before, limit) {
			const batch = Math.max(1, limit);
			try {
				const rows = await driver.query(pruneIdempotencySql, [before, batch]);
				return rows.length;
			} catch (error) {
				if (!postgres || !isPostgresJsonCastError(error)) throw error;
				const expired = (await idempotency.list()).filter((entry) => entry.createdAt < before).slice(0, batch);
				let removed = 0;
				for (const entry of expired) {
					if (await idempotency.delete(entry.id)) removed++;
				}
				return removed;
			}
		},
	};
}

/**
 * `OwnerWrites` in SQL: each write is one statement that carries its own check of who else owns the organisation, and
 * answers a row only when it was made, so one that was is never made again. SQLite (D1 too) has one writer at a time,
 * so that is enough. On Postgres two such statements at once would each still see the owner the other is removing: there
 * each also takes a turn, moving one record's version on from the one read just before. Of two at once the second waits
 * for that record, finds its version gone and writes nothing, and is made again seeing what the first did. One record
 * serves the deployment, as these writes are rare and an account's deletion is about every organisation its person owns.
 */
function sqlOwnerWrites(driver: SqlDriver): OwnerWrites {
	const postgres = driver.dialect === "postgres";
	const field = (table: string, name: string) =>
		postgres ? `(compute_api_jsonb(${table}.data) ->> '${name}')` : `json_extract(${table}.data, '$.${name}')`;
	/** Whether the organisation of `member` (a table or alias) has another owner who isn't deleting their account. */
	const ownedStill = (member: string) => `EXISTS (
		SELECT 1 FROM compute_api_records other
		WHERE other.kind = 'members' AND ${field("other", "accountId")} = ${field(member, "accountId")}
			AND other.id <> ${member}.id AND ${field("other", "role")} = 'owner'
			AND NOT EXISTS (
				SELECT 1 FROM compute_api_records leaving
				WHERE leaving.kind = 'deletions' AND leaving.id = ${field("other", "userId")}
			)
	)`;
	const theRecord = "kind = 'members' AND id = ? AND version = ? AND data = ?";
	const mayGo = `(${field("compute_api_records", "role")} <> 'owner' OR ${ownedStill("compute_api_records")})`;
	const updateAny = `UPDATE compute_api_records SET data = ?, version = version + 1 WHERE ${theRecord}`;
	const updateGuarded = `${updateAny} AND ${mayGo}`;
	const removeGuarded = `DELETE FROM compute_api_records WHERE ${theRecord} AND ${mayGo}`;
	// The personal account is told by its ID, and a closing one by its text: an account's name may hold what Postgres
	// can't cast to `jsonb` (`list`), and a string field's quotes are escaped, so none can look like the field.
	const lastOwned = `SELECT ${field("mine", "accountId")} AS account FROM compute_api_records mine
		WHERE mine.kind = 'members' AND ${field("mine", "userId")} = ? AND ${field("mine", "role")} = 'owner'
			AND ${field("mine", "accountId")} <> ?
			AND EXISTS (
				SELECT 1 FROM compute_api_records account
				WHERE account.kind = 'accounts' AND account.id = ${field("mine", "accountId")}
					AND account.data NOT LIKE '%"closedAt":%'
			)
			AND NOT ${ownedStill("mine")}`;
	const seq = postgres
		? "nextval('compute_api_records_seq')"
		: "(SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = 'deletions')";
	const insertDeletion = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT 'deletions', CAST(? AS TEXT), ${seq}, 1, CAST(? AS TEXT)
		WHERE NOT EXISTS (${lastOwned})`;
	const turnVersion = async (): Promise<number> => {
		for (let attempt = 0; attempt < 2; attempt++) {
			const [row] = await driver.query(SELECT_VERSIONED, [OWNER_TURNS, "all"]);
			if (row !== undefined) return sqlNumber(row.version);
			await driver.query(
				`INSERT INTO compute_api_records (kind, id, seq, version, data)
					VALUES (?, 'all', nextval('compute_api_records_seq'), 1, '{"id":"all"}') ON CONFLICT (kind, id) DO NOTHING`,
				[OWNER_TURNS],
			);
		}
		throw new Error("The record owners' writes take turns on couldn't be made");
	};
	/** Runs `sql`, a write ending in its `WHERE`, then `end`; whether it was made. On Postgres, only on its turn. */
	const write = async (sql: string, params: readonly SqlValue[], end = ""): Promise<boolean> => {
		if (!postgres) return (await driver.query(`${sql} ${end} RETURNING id`, params)).length > 0;
		// Read first, so the statement below, on that same turn, sees everything written on the turns before.
		const version = await turnVersion();
		const rows = await driver.query(
			`WITH turn AS (
				UPDATE compute_api_records SET version = version + 1
				WHERE kind = '${OWNER_TURNS}' AND id = 'all' AND version = ? RETURNING id
			) ${sql} AND EXISTS (SELECT 1 FROM turn) ${end} RETURNING id`,
			[version, ...params],
		);
		return rows.length > 0;
	};
	const readMember = async (id: string) => {
		const [row] = await driver.query(SELECT_VERSIONED, ["members", id]);
		return row === undefined
			? undefined
			: { member: parse<StoredMember>(row), version: sqlNumber(row.version), data: String(row.data) };
	};
	const hasOtherOwner = async (id: string) =>
		(
			await driver.query(
				`SELECT 1 AS yes FROM compute_api_records mine WHERE mine.kind = 'members' AND mine.id = ? AND ${ownedStill("mine")}`,
				[id],
			)
		).length > 0;
	/** Makes one change to the membership `id`: `attempt` makes it and answers what it wrote, or undefined to refuse. */
	async function change(
		id: string,
		next: (current: StoredMember) => { readonly member: StoredMember; readonly gone: boolean } | undefined,
	): Promise<MemberWritten> {
		for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
			const read = await readMember(id);
			if (read === undefined) return { kept: "missing" };
			const wanted = next(read.member);
			if (wanted === undefined) return { kept: "refused" };
			const data = JSON.stringify(wanted.member);
			const record = [id, read.version, read.data];
			// Only a write that may take an owner away needs the check, and a turn.
			const keepsOwner = !wanted.gone && wanted.member.role === "owner";
			const made = keepsOwner
				? (await driver.query(`${updateAny} RETURNING id`, [data, ...record])).length > 0
				: wanted.gone
					? await write(removeGuarded, record)
					: await write(updateGuarded, [data, ...record]);
			if (made) return { member: wanted.member };
			// Not made: the check refused it, or another write came first. Refused if it is still exactly as read and there
			// is still no other owner; else it is made again from what is there now.
			const after = await readMember(id);
			const untouched = after !== undefined && after.version === read.version && after.data === read.data;
			if (!keepsOwner && untouched && read.member.role === "owner" && !(await hasOtherOwner(id))) {
				return { kept: "last_owner" };
			}
		}
		throw new Error(`The membership ${id} kept changing while it was written; gave up after ${UPDATE_ATTEMPTS} tries`);
	}
	return {
		update: (id, to) =>
			change(id, (current) => {
				const member = to(current);
				return member === undefined ? undefined : { member, gone: false };
			}),
		remove: (id, should) =>
			change(id, (current) => (should?.(current) === false ? undefined : { member: current, gone: true })),
		async recordDeletion(deletion: StoredDeletion) {
			const asked: SqlValue[] = [deletion.id, deletion.personalAccountId];
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const made = await write(
					insertDeletion,
					[deletion.id, JSON.stringify(deletion), ...asked],
					"ON CONFLICT (kind, id) DO NOTHING",
				);
				if (made) return undefined;
				// Recorded already, or this person is a last owner; else another write came first, and it is made again.
				if ((await driver.query(SELECT_DATA, ["deletions", deletion.id])).length > 0) return undefined;
				const [last] = await driver.query(lastOwned, asked);
				if (last !== undefined) return { lastOwnerOf: String(last.account) };
			}
			throw new Error(`The deletion ${deletion.id} couldn't be recorded; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
	};
}

/**
 * A person's first records, each one conditional insert: written only while the user's record exists with no
 * `retiredAt`. On Postgres the user's row is held (`FOR SHARE`) for the insert, so a retirement waits for it, and an
 * insert that waited reads the retirement; SQLite (D1 too) has one writer at a time.
 */
function sqlPersonWrites(driver: SqlDriver): PersonWrites {
	const postgres = driver.dialect === "postgres";
	const statement = postgres
		? `INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT ?, ?, nextval('compute_api_records_seq'), 1, ?
			FROM compute_api_records u
			WHERE u.kind = 'users' AND u.id = ? AND (compute_api_jsonb(u.data) ->> 'retiredAt') IS NULL
			FOR SHARE OF u
			ON CONFLICT (kind, id) DO NOTHING RETURNING id`
		: `INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = ?), 1, ?
			WHERE EXISTS (
				SELECT 1 FROM compute_api_records u
				WHERE u.kind = 'users' AND u.id = ? AND json_extract(u.data, '$.retiredAt') IS NULL
			)
			ON CONFLICT (kind, id) DO NOTHING RETURNING id`;
	const insert = async (kind: string, record: { readonly id: string }, userId: string) => {
		const data = JSON.stringify(record);
		const rows = await driver.query(
			statement,
			postgres ? [kind, record.id, data, userId] : [kind, record.id, kind, data, userId],
		);
		return rows.length > 0;
	};
	// A closed account is told by its text, as `sqlOwnerWrites` tells it.
	const joinable = `i.kind = 'invites' AND i.id = ? AND i.data = ? AND a.kind = 'accounts' AND a.id = ?
		AND a.data NOT LIKE '%"closedAt":%' AND u.kind = 'users' AND u.id = ?`;
	const from = "compute_api_records i, compute_api_records a, compute_api_records u";
	const useInvite = "UPDATE compute_api_records SET data = ?, version = version + 1 WHERE kind = 'invites' AND id = ?";
	return {
		insertAccount: (account, userId) => insert("accounts", account, userId),
		insertMember: (member) => insert("members", member, member.userId),
		async join(invite, member, usedAt) {
			const data = JSON.stringify(member);
			const read = JSON.stringify(invite);
			const used = JSON.stringify({ ...invite, usedAt, usedBy: member.userId });
			const where = [invite.id, read, member.accountId, member.userId];
			if (postgres) {
				// One statement. The invite's row is held first, so of two joins on it the second finds it used.
				const rows = await driver.query(
					`WITH joined AS (
						INSERT INTO compute_api_records (kind, id, seq, version, data)
						SELECT 'members', CAST(? AS TEXT), nextval('compute_api_records_seq'), 1, CAST(? AS TEXT)
						FROM ${from} WHERE ${joinable} AND (u.data::jsonb ->> 'retiredAt') IS NULL
						FOR UPDATE OF i FOR SHARE OF a, u
						ON CONFLICT (kind, id) DO NOTHING RETURNING id
					) ${useInvite} AND EXISTS (SELECT 1 FROM joined) RETURNING id`,
					[member.id, data, ...where, used, invite.id],
				);
				return rows.length > 0;
			}
			// The invite's use only beside this very membership (its `joinId`), which is then how whether it landed is told.
			await driver.batch([
				{
					sql: `INSERT INTO compute_api_records (kind, id, seq, version, data)
						SELECT 'members', ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = 'members'), 1, ?
						FROM ${from} WHERE ${joinable} AND json_extract(u.data, '$.retiredAt') IS NULL
						ON CONFLICT (kind, id) DO NOTHING`,
					params: [member.id, data, ...where],
				},
				{
					sql: `${useInvite} AND data = ?
						AND EXISTS (SELECT 1 FROM compute_api_records WHERE kind = 'members' AND id = ? AND data = ?)`,
					params: [used, invite.id, read, member.id, data],
				},
			]);
			const [landed] = await driver.query(SELECT_DATA, ["members", member.id]);
			return landed !== undefined && parse<StoredMember>(landed).joinId === member.joinId;
		},
	};
}
