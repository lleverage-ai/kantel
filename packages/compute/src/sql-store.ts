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
import { type SqlDriver, type SqlRow, type SqlValue, sqlNumber } from "@kantel/sql";
import { isIndexStatement, migratePostgresIndexes } from "@kantel/sql/postgres-indexes";
import {
	type CommandHead,
	type CommandStream,
	type ListedCommand,
	outputEnd,
	type SizedCommand,
} from "./command-output.ts";
import type { StoredGithubRunnerJob } from "./github-runners.ts";
import {
	ACTIVE_SANDBOX_STATES,
	type Collection,
	type ComputeStore,
	type DiskHolderWrites,
	type EgressReads,
	type EgressWrites,
	type EventWrites,
	type ExpiryWrites,
	eventOutboxOf,
	type HostSandboxUsageInfo,
	LOSS_RECOVERY_SANDBOX_STATES,
	type MemberWritten,
	matches,
	type NewestCursor,
	type OwnerWrites,
	type PersonWrites,
	PLACED_SANDBOX_STATES,
	type ReadSandbox,
	type SandboxCollection,
	type SandboxRuns,
	type Says,
	type SeenSandbox,
	type StickyDiskWrites,
	type StoredAccount,
	type StoredApiKey,
	type StoredCommand,
	type StoredDeletion,
	type StoredDelivery,
	type StoredDeparture,
	type StoredDeviceLogin,
	type StoredDiskHolder,
	type StoredDiskReport,
	type StoredEgressEntry,
	type StoredEvent,
	type StoredEventOutbox,
	type StoredFileUrl,
	type StoredIdempotency,
	type StoredJoinToken,
	type StoredMember,
	type StoredSandbox,
	type StoredSandboxSamples,
	type StoredSnapshot,
	type StoredStickyDisk,
	type StoredStickyDiskVersion,
	type StoredTemplate,
	type StoredTemplateVersion,
	type StoredUsageClaim,
	type StoredUser,
	type StoredWebhook,
	type SweepSandboxSummary,
	stickyDiskNameId,
	stickyRunNoted,
	type TemplateWrites,
	takesPlace,
	UNDELETED_SANDBOX_STATES,
	UniqueViolation,
	webhookWants,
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

/** Maximum bound values in a generated `IN (...)` list: stays safely below Cloudflare SQLite/D1's 100-parameter cap. */
const SQL_IN_CHUNK = 80;
/** Maximum `UNION ALL` arms in one query: Cloudflare D1 caps `SQLITE_MAX_COMPOUND_SELECT` at 5. */
const SQL_UNION_BRANCHES = 5;

/** Splits `items` into slices of at most `size` elements so generated `IN (...)` lists stay under the parameter cap. */
function chunksOf<T>(items: readonly T[], size = SQL_IN_CHUNK): T[][] {
	const step = Math.max(1, size);
	const out: T[][] = [];
	for (let from = 0; from < items.length; from += step) out.push(items.slice(from, from + step));
	return out;
}

/** Writes an `update` retries after losing to another writer, before it gives up. */
const UPDATE_ATTEMPTS = 50;
/** The bytes that go on a UTF-8 character rather than start one, for Postgres. */
const UTF8_CONTINUATION = `'\\x${Array.from({ length: 64 }, (_, at) => (0x80 + at).toString(16)).join("")}'::bytea`;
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
const SANDBOX_RUNS_FIELDS = ["id", "type", "state", "runs", "resources", "shape", "size"] as const;
const SEEN_SANDBOX_FIELDS = [
	"id",
	"name",
	"accountId",
	"state",
	"hostId",
	"ownerUserId",
	"visibility",
	"createdBy",
] as const satisfies readonly (keyof SeenSandbox)[];
const READ_SANDBOX_FIELDS = [
	...SEEN_SANDBOX_FIELDS,
	"resources",
	"samples",
] as const satisfies readonly (keyof ReadSandbox)[];
/** Some fields of a record, as one JSON object, so the rest of it is never read out: on Postgres, of its `doc`. */
const fieldsObject = (postgres: boolean, fields: readonly string[]): string =>
	postgres
		? `jsonb_build_object(${fields.map((name) => `'${name}', doc -> '${name}'`).join(", ")})::text`
		: `json_object(${fields.map((name) => `'${name}', json_extract(data, '$.${name}')`).join(", ")})`;
const sandboxRunsObject = (postgres: boolean): string => fieldsObject(postgres, SANDBOX_RUNS_FIELDS);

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
		`CREATE INDEX IF NOT EXISTS compute_api_records_deliveries_by_account ON compute_api_records (${k(str("accountId"))}) WHERE kind = 'deliveries'`,
		// Commands: covering IDs for newest-first paging, running/killed per sandbox.
		`CREATE INDEX IF NOT EXISTS compute_api_records_commands_by_sandbox_started ON compute_api_records (${k(`${str("sandboxId")}, ${num("startedAt")} DESC, seq ASC, id`)}) WHERE kind = 'commands'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_commands_by_sandbox_state ON compute_api_records (${k(`${str("sandboxId")}, ${str("state")}, seq`)}) WHERE kind = 'commands'`,
		// Egress: per-sandbox trim & list, account teardown.
		`CREATE INDEX IF NOT EXISTS compute_api_records_egress_by_sandbox_at ON compute_api_records (${k(`${str("sandboxId")}, ${num("at")} DESC, seq DESC`)}) WHERE kind = 'egress'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_egress_by_account ON compute_api_records (${k(str("accountId"))}) WHERE kind = 'egress'`,
		// Samples kept beside sandboxes: account teardown.
		`CREATE INDEX IF NOT EXISTS compute_api_records_sandbox_samples_by_account ON compute_api_records (${k(str("accountId"))}) WHERE kind = 'sandboxSamples'`,
		// Usage claims, idempotency expiry & GitHub runners.
		`CREATE INDEX IF NOT EXISTS compute_api_records_usage_claims_keep_until ON compute_api_records (${k(num("keepUntil"))}) WHERE kind = 'usageClaims'`,
		`CREATE INDEX IF NOT EXISTS compute_api_records_github_runners_by_account ON compute_api_records (${k(`${str("accountId")}, seq`)}) WHERE kind = 'githubRunners'`,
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
		return migratePostgresIndexes(driver, ["compute_api_records"], indexes);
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
		if (name === "id") return "id";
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
			`SELECT seq, data FROM compute_api_records WHERE ${[ofKind, ...clauses].join(" AND ")} ORDER BY ${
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
			// String and boolean fields narrow the rows in SQL; numbers only in the check below, which every row passes
			// through so the answer is the memory store's.
			const whereClauses: string[] = [];
			const whereParams: SqlValue[] = [];
			for (const [name, value] of Object.entries(where ?? {})) {
				if (value === undefined) continue;
				const column = field(name);
				if (typeof value === "boolean") {
					whereClauses.push(`${column} = ?`);
					whereParams.push(postgres ? (value ? "true" : "false") : value ? 1 : 0);
					continue;
				}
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
			// The longest list is asked for in parts, so that no statement binds more than SQLite takes.
			const [longest, ...rest] = anyOfFields.sort((a, b) => b.values.length - a.values.length);
			const bound = whereParams.length + rest.reduce((sum, { values }) => sum + values.length, 0);
			const parts = longest === undefined ? [[]] : chunksOf(longest.values, SQL_IN_CHUNK - bound);
			const found = new Map<string, { readonly seq: number; readonly record: T }>();
			for (const part of parts) {
				const lists = longest === undefined ? [] : [{ ...longest, values: part }, ...rest];
				const clauses = lists.map(({ column, values }) => `${column} IN (${values.map(() => "?").join(", ")})`);
				const rows = await select(
					[...whereClauses, ...clauses],
					[...whereParams, ...lists.flatMap((list) => list.values)],
				);
				for (const row of rows) {
					const record = parse<T>(row);
					if (matches(record, where, anyOf)) found.set(record.id, { seq: sqlNumber(row.seq), record });
				}
			}
			const inOrder = [...found.values()];
			if (parts.length > 1) inOrder.sort((a, b) => a.seq - b.seq);
			return inOrder.map(({ record }) => record);
		},
		async listNewest(where, options) {
			const limit = Math.max(1, options.limit);
			const eqClauses = (fields: Partial<T> | undefined): { clauses: string[]; params: SqlValue[] } => {
				const clauses: string[] = [];
				const params: SqlValue[] = [];
				for (const [name, value] of Object.entries(fields ?? {})) {
					if (value === undefined) continue;
					const column = field(name);
					if (typeof value === "boolean") {
						clauses.push(`${column} = ?`);
						params.push(postgres ? (value ? "true" : "false") : value ? 1 : 0);
						continue;
					}
					if (typeof value !== "string" || (postgres && hasUncastableJsonChar(value))) continue;
					clauses.push(`${column} = ?`);
					params.push(value);
				}
				return { clauses, params };
			};
			const base = eqClauses(where);
			const extra = eqClauses(options.filter);
			const anyOfFields: { readonly column: string; readonly values: readonly string[] }[] = [];
			for (const [name, values] of Object.entries(options.anyOf ?? {}) as [string, readonly unknown[] | undefined][]) {
				if (values === undefined) continue;
				if (values.length === 0) return { items: [], seqs: [] };
				const column = field(name);
				if (!values.every((value): value is string => typeof value === "string")) continue;
				if (postgres && values.some(hasUncastableJsonChar)) continue;
				const distinct = [...new Set(values)];
				if (distinct.length === 1) {
					base.clauses.push(`${column} = ?`);
					base.params.push(distinct[0]!);
				} else {
					anyOfFields.push({ column, values: distinct });
				}
			}
			const [multi, ...otherLists] = anyOfFields.sort((a, b) => b.values.length - a.values.length);
			for (const list of otherLists) {
				extra.clauses.push(`${list.column} IN (${list.values.map(() => "?").join(", ")})`);
				extra.params.push(...list.values);
			}

			// Bounded `seq` window when `since` accompanies an unindexed filter (e.g. `listEvents` with `type` + `since`):
			// scans at most `scanLimit` index entries per step and stops as soon as the window's oldest row falls below `since`.
			if (options.since !== undefined && extra.clauses.length > 0 && multi === undefined) {
				if (!FIELD_NAME.test(options.since.field)) {
					throw new Error(`A compute record has no field ${JSON.stringify(options.since.field)} to bound by`);
				}
				const sinceExpr = postgres
					? `(compute_api_jsonb(data) ->> '${options.since.field}')::double precision`
					: `json_extract(data, '$.${options.since.field}')`;
				const scanLimit = Math.min(500, Math.max(limit * 4, 200));
				const scanClauses = [ofKind, ...base.clauses, ...(options.beforeSeq !== undefined ? ["seq < ?"] : [])];
				const scanParams: SqlValue[] = [
					...base.params,
					...(options.beforeSeq !== undefined ? [options.beforeSeq] : []),
					scanLimit,
				];
				const rows = await driver.query(
					`WITH scanned AS MATERIALIZED (
						SELECT seq, data FROM compute_api_records
						WHERE ${scanClauses.join(" AND ")}
						ORDER BY seq DESC
						LIMIT ?
					),
					matched AS (
						SELECT seq, data FROM scanned
						WHERE ${[...extra.clauses, `${sinceExpr} >= ?`].join(" AND ")}
						ORDER BY seq DESC
						LIMIT ?
					),
					edge AS (
						SELECT seq, ${sinceExpr} AS at, (SELECT COUNT(*) FROM scanned) AS total
						FROM scanned
						ORDER BY seq ASC
						LIMIT 1
					)
					SELECT 0 AS is_edge, seq, data, NULL AS at, NULL AS total FROM matched
					UNION ALL
					SELECT 1 AS is_edge, seq, NULL AS data, at, total FROM edge
					ORDER BY is_edge ASC, seq DESC`,
					[...scanParams, ...extra.params, options.since.at, limit],
				);
				const matchedRows: SqlRow[] = [];
				let edgeRow: SqlRow | undefined;
				for (const row of rows) {
					if (sqlNumber(row.is_edge) === 1) edgeRow = row;
					else matchedRows.push(row);
				}
				if (edgeRow === undefined) return { items: [], seqs: [] };
				const items: T[] = [];
				const seqs: number[] = [];
				for (const row of matchedRows) {
					const record = parse<T>(row);
					if (matches(record, where, options.anyOf) && matches(record, options.filter)) {
						items.push(record);
						seqs.push(sqlNumber(row.seq));
					}
				}
				let nextBeforeSeq: number | undefined;
				if (matchedRows.length === limit) {
					const lastMatched = matchedRows.at(-1);
					if (lastMatched !== undefined) nextBeforeSeq = sqlNumber(lastMatched.seq);
				} else {
					const total = sqlNumber(edgeRow.total);
					const edgeAt = edgeRow.at === null || edgeRow.at === undefined ? undefined : Number(edgeRow.at);
					if (total >= scanLimit && (edgeAt === undefined || edgeAt >= options.since.at)) {
						nextBeforeSeq = sqlNumber(edgeRow.seq);
					}
				}
				return {
					items,
					seqs,
					...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
				};
			}

			// Multi-value indexed seek (e.g. `sandboxes` across `ACTIVE_SANDBOX_STATES` or `LISTED_STATES`): take top
			// `limit` per branch in index order and merge, so deleted rows are never scanned and at most one page per
			// branch enters the merge. On SQLite without unindexed filters, branches read covering `(rowid, seq)` pairs
			// and join `data` only for the final `limit` winners.
			let rows: readonly SqlRow[];
			if (multi !== undefined) {
				const seqClause = options.beforeSeq !== undefined ? ["seq < ?"] : [];
				const seqParam: SqlValue[] = options.beforeSeq !== undefined ? [options.beforeSeq] : [];
				const coveringSqlite = !postgres && extra.clauses.length === 0;
				const perBranchParams = base.params.length + 1 + extra.params.length + seqParam.length + 1;
				const paramCap = Math.max(1, Math.floor((SQL_IN_CHUNK - 1) / perBranchParams));
				const maxBranches = postgres ? paramCap : Math.min(SQL_UNION_BRANCHES, paramCap);
				const parts = chunksOf(multi.values, maxBranches);
				const branchClauses = [ofKind, ...base.clauses, `${multi.column} = ?`, ...extra.clauses, ...seqClause];
				const whereSql = branchClauses.join(" AND ");
				const perPart = await Promise.all(
					parts.map((part) => {
						const params: SqlValue[] = [];
						const branches = part.map((value, index) => {
							params.push(...base.params, value, ...extra.params, ...seqParam, limit);
							return coveringSqlite
								? `SELECT rid, seq FROM (SELECT rowid AS rid, seq FROM compute_api_records WHERE ${whereSql} ORDER BY seq DESC LIMIT ?) AS b${index}`
								: `SELECT seq, data FROM (SELECT seq, data FROM compute_api_records WHERE ${whereSql} ORDER BY seq DESC LIMIT ?) AS b${index}`;
						});
						params.push(limit);
						const sql = coveringSqlite
							? `SELECT r.seq, r.data FROM (${branches.join(" UNION ALL ")} ORDER BY seq DESC LIMIT ?) AS top JOIN compute_api_records AS r ON r.rowid = top.rid ORDER BY top.seq DESC`
							: `SELECT seq, data FROM (${branches.join(" UNION ALL ")}) AS merged ORDER BY seq DESC LIMIT ?`;
						return driver.query(sql, params);
					}),
				);
				if (parts.length > 1) {
					const bySeq = new Map<number, SqlRow>();
					for (const row of perPart.flat()) {
						const seq = sqlNumber(row.seq);
						if (!bySeq.has(seq)) bySeq.set(seq, row);
					}
					rows = [...bySeq.entries()]
						.sort((a, b) => b[0] - a[0])
						.slice(0, limit)
						.map(([, row]) => row);
				} else {
					rows = perPart[0] ?? [];
				}
			} else {
				const clauses = [...base.clauses, ...extra.clauses, ...(options.beforeSeq !== undefined ? ["seq < ?"] : [])];
				const params: SqlValue[] = [
					...base.params,
					...extra.params,
					...(options.beforeSeq !== undefined ? [options.beforeSeq] : []),
					limit,
				];
				rows = await driver.query(
					`SELECT seq, data FROM compute_api_records WHERE ${[ofKind, ...clauses].join(" AND ")} ORDER BY seq DESC LIMIT ?`,
					params,
				);
			}

			const items: T[] = [];
			const seqs: number[] = [];
			let hitSince = false;
			for (const row of rows) {
				const record = parse<T>(row);
				if (options.since !== undefined) {
					const value = (record as { readonly [key: string]: unknown })[options.since.field];
					if (typeof value === "number" && value < options.since.at) {
						hitSince = true;
						break;
					}
				}
				if (!matches(record, where, options.anyOf) || !matches(record, options.filter)) continue;
				items.push(record);
				seqs.push(sqlNumber(row.seq));
			}
			const last = rows.at(-1);
			return {
				items,
				seqs,
				...(!hitSince && rows.length === limit && last !== undefined ? { nextBeforeSeq: sqlNumber(last.seq) } : {}),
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

/** A statement and what it binds. */
type Bound = { readonly sql: string; readonly params: readonly SqlValue[] };

/** What came of a write that says events (`sqlSaying`): whether it landed, and the webhooks each event is for. */
interface Landed {
	readonly landed: boolean;
	/** As `EventWrites.put` answers them, one for each event. */
	readonly wanted: readonly (readonly StoredWebhook[] | undefined)[];
}

/**
 * Events in SQL, written with what they say: their rows and their outbox records' land with it, or none of it does. An
 * outbox record is written only where an enabled webhook of the event's account is subscribed to its type
 * (`webhookWants`), sought via `compute_api_records_webhooks_by_account` so accounts with no enabled webhooks never scan
 * other accounts' webhooks. Stored again (`emit`'s `eventId`), an event stays as it first was, so its time and its place
 * in the list agree. The events of one write are all of one account.
 */
function sqlSaying(driver: SqlDriver) {
	/**
	 * Postgres: one statement, atomic by itself, where a batch is `BEGIN`, each statement and `COMMIT`, a request each
	 * (`postgresPoolDriver`). `write` answers a row when it lands.
	 */
	const inOne = ({ sql, params }: Bound, events: readonly StoredEvent[]): Bound => ({
		sql: `WITH landed AS (${sql}),
			said (id, data, outbox, type) AS (
				VALUES ${events.map(() => "(CAST(? AS text), CAST(? AS text), CAST(? AS text), CAST(? AS text))").join(", ")}
			),
			event AS (
				INSERT INTO compute_api_records (kind, id, seq, version, data)
				SELECT '${EVENTS}', id, nextval('compute_api_records_seq'), 1, data FROM said
				WHERE EXISTS (SELECT 1 FROM landed)
				ON CONFLICT (kind, id) DO NOTHING
			),
			webhooks AS (
				SELECT data, compute_api_jsonb(data) -> 'events' AS types FROM compute_api_records
				WHERE kind = 'webhooks'
					AND (compute_api_jsonb(data) ->> 'accountId') = ?
					AND (compute_api_jsonb(data) ->> 'enabled') = 'true'
			),
			outbox AS (
				INSERT INTO compute_api_records (kind, id, seq, version, data)
				SELECT '${EVENT_OUTBOX}', id, nextval('compute_api_records_seq'), 1, outbox FROM said
				WHERE EXISTS (SELECT 1 FROM landed)
					AND EXISTS (SELECT 1 FROM webhooks WHERE types @> jsonb_build_array(said.type))
				ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, version = compute_api_records.version + 1
			)
			SELECT (SELECT COUNT(*) FROM landed) AS landed, webhooks.data FROM (SELECT 1) AS one LEFT JOIN webhooks ON TRUE`,
		params: [
			...params,
			...events.flatMap((event) => [event.id, JSON.stringify(event), JSON.stringify(eventOutboxOf(event)), event.type]),
			events[0]?.accountId ?? "",
		],
	});
	/** SQLite: each event's two statements, for a batch, made only while `when` holds. The second answers a row if one wants it. */
	const inBatch = (when: Bound, event: StoredEvent): Bound[] => [
		{
			sql: `INSERT INTO compute_api_records (kind, id, seq, version, data)
				SELECT '${EVENTS}', ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = '${EVENTS}'), 1, ?
				WHERE ${when.sql}
				ON CONFLICT (kind, id) DO NOTHING`,
			params: [event.id, JSON.stringify(event), ...when.params],
		},
		{
			sql: `INSERT INTO compute_api_records (kind, id, seq, version, data)
				SELECT '${EVENT_OUTBOX}', ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = '${EVENT_OUTBOX}'), 1, ?
				WHERE ${when.sql} AND EXISTS (
					SELECT 1 FROM compute_api_records
					WHERE kind = 'webhooks'
						AND json_extract(data, '$.accountId') = ?
						AND json_extract(data, '$.enabled') = 1
						AND EXISTS (SELECT 1 FROM json_each(data, '$.events') WHERE value = ?)
				)
				ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, version = compute_api_records.version + 1
				RETURNING id`,
			params: [event.id, JSON.stringify(eventOutboxOf(event)), ...when.params, event.accountId, event.type],
		},
	];
	return {
		/** Postgres: runs `write` with `events`, in one statement. */
		async together(write: Bound, events: readonly StoredEvent[]): Promise<Landed> {
			const { sql, params } = inOne(write, events);
			const rows = await driver.query(sql, params);
			const webhooks = rows.flatMap((row) =>
				typeof row.data === "string" ? [parse<StoredWebhook>({ data: row.data })] : [],
			);
			return {
				landed: sqlNumber(rows[0]?.landed) > 0,
				wanted: events.map((event) => webhooks.filter((webhook) => webhookWants(webhook, event))),
			};
		},
		/**
		 * SQLite: runs a batch of `events`, made only while `when` holds, and `write`, if any, which answers a row when it
		 * lands. SQLite has one writer at a time, so what `when` finds is what `write` does.
		 */
		async batch(when: Bound, events: readonly StoredEvent[], write?: Bound): Promise<Landed> {
			// Every SQLite driver answers its batches' rows.
			if (driver.batchQuery === undefined) throw new Error("The compute store needs a SQLite driver with batchQuery");
			const answers = await driver.batchQuery([
				...events.flatMap((event) => inBatch(when, event)),
				...(write === undefined ? [] : [write]),
			]);
			return {
				landed: write === undefined || (answers.at(-1)?.length ?? 0) > 0,
				// No outbox record written means no enabled webhook wanted the event: nothing to look up.
				wanted: events.map((_, at) => ((answers[at * 2 + 1]?.length ?? 0) > 0 ? undefined : [])),
			};
		},
	};
}

/** `EventWrites` in SQL: an event that no change of a sandbox's record says. */
function sqlEventWrites(driver: SqlDriver): EventWrites {
	const saying = sqlSaying(driver);
	const always: Bound = { sql: "1 = 1", params: [] };
	return {
		async put(event) {
			const { wanted } =
				driver.dialect === "postgres"
					? await saying.together({ sql: "SELECT 1", params: [] }, [event])
					: await saying.batch(always, [event]);
			return wanted[0];
		},
	};
}

/** Tells `says` of each of `events` once they have landed. */
async function tellStored(
	says: Says,
	said: readonly { readonly event: StoredEvent; readonly sandbox: StoredSandbox }[],
	wanted: Landed["wanted"],
): Promise<void> {
	for (const [at, { event, sandbox }] of said.entries()) await says.stored(event, sandbox, wanted[at]);
}

/** The sandboxes' collection in SQL: `update` writes the events a change says (`Says`) with it. */
function sqlSandboxes(driver: SqlDriver): SandboxCollection {
	const kind = "sandboxes";
	const collection = sqlCollection<StoredSandbox>(driver, kind);
	const saying = sqlSaying(driver);
	/** Makes `change` over the record stored as `was`, at `version` where that was read; undefined where it isn't so now. */
	async function write(
		id: string,
		was: string,
		version: number | undefined,
		change: (current: StoredSandbox) => StoredSandbox | undefined,
		says: Says,
	): Promise<{ readonly written: StoredSandbox | undefined } | undefined> {
		const next = change(JSON.parse(was) as StoredSandbox);
		if (next === undefined) return { written: undefined };
		const data = JSON.stringify(next);
		const written = JSON.parse(data) as StoredSandbox;
		const update: Bound =
			version === undefined
				? { sql: UPDATE_IF_SAME, params: [data, kind, id, was] }
				: { sql: UPDATE_VERSIONED, params: [data, kind, id, version, was] };
		const events = says.events(written, JSON.parse(was) as StoredSandbox);
		if (events.length === 0) {
			return (await driver.query(update.sql, update.params)).length > 0 ? { written } : undefined;
		}
		const asRead: Bound = {
			sql: `EXISTS (SELECT 1 FROM compute_api_records WHERE kind = '${kind}' AND id = ? AND data = ?${
				version === undefined ? "" : " AND version = ?"
			})`,
			params: [id, was, ...(version === undefined ? [] : [version])],
		};
		const { landed, wanted } =
			driver.dialect === "postgres"
				? await saying.together(update, events)
				: await saying.batch(asRead, events, update);
		if (!landed) return undefined;
		await tellStored(
			says,
			events.map((event) => ({ event, sandbox: written })),
			wanted,
		);
		return { written };
	}
	return {
		...collection,
		async update(id, change, expected, says) {
			if (says === undefined) return collection.update(id, change, expected);
			// The caller's copy first, as `sqlCollection` tries it.
			if (expected !== undefined && expected.id === id) {
				const made = await write(id, JSON.stringify(expected), undefined, change, says);
				if (made?.written !== undefined) return made.written;
			}
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, [kind, id]);
				if (row === undefined) return undefined;
				const made = await write(id, String(row.data), sqlNumber(row.version), change, says);
				if (made !== undefined) return made.written;
			}
			throw new Error(`The sandbox ${id} kept changing while it was updated; gave up after ${UPDATE_ATTEMPTS} tries`);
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
function sqlEgressWrites(driver: SqlDriver): EgressWrites {
	const postgres = driver.dialect === "postgres";
	const upsert = upsertSql(driver.dialect);
	// One batch at a time on Postgres, whichever gateway's, held until it is committed: so entries get their places in the
	// order they can be read, and a reader of what arrives (`EgressReads.arrived`) passes none that turns up behind it. In
	// one statement, as each would wait for the last. (A gateway from before this takes no turn, until it is upgraded.)
	const takingTurns = "SELECT pg_advisory_xact_lock(7316102026)";
	const insertAllSql = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT 'egress', entry.id, nextval('compute_api_records_seq'), 1, entry.data FROM (
			SELECT made ->> 0 AS id, made ->> 1 AS data
			FROM jsonb_array_elements(CAST(? AS jsonb)) WITH ORDINALITY AS each (made, nth) ORDER BY nth
		) AS entry
		ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, version = compute_api_records.version + 1`;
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
			const inserts = postgres
				? [
						{ sql: takingTurns, params: [] },
						{ sql: insertAllSql, params: [JSON.stringify(entries.map((entry) => [entry.id, JSON.stringify(entry)]))] },
					]
				: entries.map((entry) => ({ sql: upsert, params: ["egress", entry.id, "egress", JSON.stringify(entry)] }));
			await driver.batch([...inserts, { sql: trimSql, params: [sandboxId, keep] }]);
		},
		async deleteForSandbox(sandboxId) {
			await driver.query(deleteForSandboxSql, [sandboxId]);
		},
		async pruneDeleted(afterSeq, before, limit) {
			const batch = Math.max(1, Math.min(limit, 500));
			let rows: readonly Record<string, unknown>[];
			const expiredIds: string[] = [];
			rows = await driver.query(scanDeletedSql, [before, afterSeq, batch]);
			if (rows.length === 0) return { removed: 0, nextAfterSeq: afterSeq, done: true };
			for (const row of rows) {
				if (row.expired === true || row.expired === 1 || row.expired === "1") expiredIds.push(String(row.id));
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

/**
 * `EgressReads`. A log's places come from `egress_by_sandbox_at` alone, however many logs in one statement, each seeking
 * to its own; what arrived, from the kind's own order.
 */
function sqlEgressReads(driver: SqlDriver): EgressReads {
	const postgres = driver.dialect === "postgres";
	const sandboxId = postgres ? "(compute_api_jsonb(data) ->> 'sandboxId')" : "json_extract(data, '$.sandboxId')";
	const accountId = postgres ? "(compute_api_jsonb(data) ->> 'accountId')" : "json_extract(data, '$.accountId')";
	const at = postgres ? "((compute_api_jsonb(data) ->> 'at')::double precision)" : "json_extract(data, '$.at')";
	/** The places in one log, asked for as `[sandboxId, at, seq]`: those strictly past that place. */
	const placesOf = (asked: (index: number) => string) => `SELECT ${at} AS at, seq FROM compute_api_records
			WHERE kind = 'egress' AND ${sandboxId} = ${asked(0)} AND ${at} <= ${asked(1)}
				AND (${at} < ${asked(1)} OR seq < ${asked(2)})
			ORDER BY ${at} DESC, seq DESC LIMIT ?`;
	const placesSql = postgres
		? `SELECT log.nth - 1 AS log, place.at, place.seq
			FROM jsonb_array_elements(CAST(? AS jsonb)) WITH ORDINALITY AS log (asked, nth)
			CROSS JOIN LATERAL (${placesOf((index) => (index === 0 ? "(log.asked ->> 0)" : `(log.asked ->> ${index})::${index === 1 ? "double precision" : "bigint"}`))}) AS place`
		: `SELECT log.key AS log, (
				SELECT json_group_array(json_array(at, seq)) FROM (${placesOf((index) => `json_extract(log.value, '$[${index}]')`)})
			) AS places
			FROM json_each(?) AS log`;
	// On Postgres each is looked up on its own (`LIMIT`), or a planner with few statistics reads the whole kind for them.
	const atSql = postgres
		? `SELECT entry.seq, entry.data FROM jsonb_array_elements_text(CAST(? AS jsonb)) AS asked (seq)
			CROSS JOIN LATERAL (
				SELECT seq, data FROM compute_api_records WHERE kind = 'egress' AND seq = asked.seq::bigint LIMIT 1
			) AS entry`
		: "SELECT seq, data FROM compute_api_records WHERE kind = 'egress' AND seq IN (SELECT value FROM json_each(?))";
	// Every account's come in one order, so the others' are passed over here, and only counted.
	const arrivedSql = `SELECT seq, id, CASE WHEN ${accountId} = ? THEN data END AS data FROM compute_api_records
		WHERE kind = 'egress' AND seq > ? ORDER BY seq LIMIT ?`;
	const stillThereSql = "SELECT 1 AS there FROM compute_api_records WHERE kind = 'egress' AND seq = ? AND id = ?";
	return {
		async places(logs, take) {
			if (logs.length === 0) return [];
			const end = Number.MAX_SAFE_INTEGER;
			const asked = JSON.stringify(
				logs.map(({ sandboxId, after }) => [sandboxId, after?.at ?? end, after?.seq ?? end]),
			);
			const found: NewestCursor[][] = logs.map(() => []);
			for (const row of await driver.query(placesSql, postgres ? [asked, take] : [take, asked])) {
				const places = found[sqlNumber(row.log)];
				if (postgres) places?.push({ at: Number(row.at), seq: sqlNumber(row.seq) });
				else for (const [at, seq] of JSON.parse(String(row.places)) as [number, number][]) places?.push({ at, seq });
			}
			for (const places of found) places.sort((a, b) => b.at - a.at || b.seq - a.seq);
			return found;
		},
		async at(seqs) {
			const rows = seqs.length === 0 ? [] : await driver.query(atSql, [JSON.stringify(seqs)]);
			return new Map(rows.map((row) => [sqlNumber(row.seq), parse<StoredEgressEntry>(row)]));
		},
		async arrivals() {
			const [row] = await driver.query(
				"SELECT seq, id FROM compute_api_records WHERE kind = 'egress' ORDER BY seq DESC LIMIT 1",
			);
			return row === undefined ? { seq: 0, id: "" } : { seq: sqlNumber(row.seq), id: String(row.id) };
		},
		async arrived(accountId, read, limit) {
			// Entries get their places in the order they are committed (`sqlEgressWrites`), so none turns up behind one read.
			const rows = await driver.query(arrivedSql, [accountId, read.seq, limit + 1]);
			if (rows.length > limit) return undefined;
			// SQLite's next place is the last there is and one more: while the entry read to is there, none before it is given
			// again. Looked for once the others are read, so it was there as they were.
			if (!postgres && read.seq > 0 && (await driver.query(stillThereSql, [read.seq, read.id])).length === 0) {
				return undefined;
			}
			const last = rows.at(-1);
			return {
				entries: rows.flatMap((row) => (row.data === null ? [] : [parse<StoredEgressEntry>(row)])),
				next: last === undefined ? read : { seq: sqlNumber(last.seq), id: String(last.id) },
			};
		},
	};
}

/** How many records one batch of `ExpiryWrites` looks at, and about how many bytes of them it removes at most. */
const EXPIRY_BATCH = 25;
const EXPIRY_BATCH_BYTES = 4 * 1024 * 1024;

/** `ExpiryWrites`. Each batch is stored before it answers (`flush`), so batches never pile up unwritten in an object. */
function sqlExpiryWrites(driver: SqlDriver): ExpiryWrites {
	const postgres = driver.dialect === "postgres";
	const text = (name: string) =>
		postgres ? `(compute_api_jsonb(data) ->> '${name}')` : `json_extract(data, '$.${name}')`;
	const createdAt = postgres ? `(${text("createdAt")}::double precision)` : text("createdAt");
	const oldestSql = (kind: string) => `SELECT seq, id, octet_length(data) AS bytes,
			CASE WHEN ${createdAt} < ? THEN 1 ELSE 0 END AS old,
			${kind === "deliveries" ? `CASE WHEN ${text("state")} = 'pending' THEN 0 ELSE 1 END` : "1"} AS ended
		FROM compute_api_records WHERE kind = '${kind}' AND seq > ? ORDER BY seq LIMIT ${EXPIRY_BATCH}`;
	// Read from an index alone (`compute_api_records_commands_by_sandbox_started`), not from the commands, which hold
	// their output.
	const nextSandboxSql = `SELECT ${text("sandboxId")} AS id FROM compute_api_records
		WHERE kind = 'commands' AND ${text("sandboxId")} > ? ORDER BY ${text("sandboxId")} LIMIT 1`;
	const goneSql = `SELECT 1 AS gone WHERE NOT EXISTS (
			SELECT 1 FROM compute_api_records WHERE kind = 'sandboxes' AND id = ?
				AND (${text("state")} <> 'deleted' OR COALESCE(${lastRunEnd(postgres)}, ${createdAt}) >= ?)
		)`;
	const commandsSql = `SELECT id, octet_length(data) AS bytes FROM compute_api_records
		WHERE kind = 'commands' AND ${text("sandboxId")} = ? ORDER BY ${postgres ? "seq" : "+seq"} LIMIT ${EXPIRY_BATCH}`;

	/** `rows` up to `EXPIRY_BATCH_BYTES`, one at least. */
	const fitting = (rows: readonly SqlRow[]): readonly SqlRow[] => {
		let bytes = 0;
		const over = rows.findIndex((row, index) => {
			bytes += sqlNumber(row.bytes);
			return index > 0 && bytes > EXPIRY_BATCH_BYTES;
		});
		return over === -1 ? rows : rows.slice(0, over);
	};
	const remove = async (kind: string, ids: readonly string[]): Promise<void> => {
		if (ids.length === 0) return;
		await driver.query(`DELETE FROM compute_api_records WHERE kind = ? AND id IN (${ids.map(() => "?").join(", ")})`, [
			kind,
			...ids,
		]);
		await driver.flush?.();
	};

	return {
		async pruneOldest(kind, afterSeq, before) {
			const rows = await driver.query(oldestSql(kind), [before, afterSeq]);
			const newer = rows.findIndex((row) => sqlNumber(row.old) !== 1);
			const old = newer === -1 ? rows : rows.slice(0, newer);
			const batch = fitting(old);
			const ended = batch.filter((row) => sqlNumber(row.ended) === 1).map((row) => String(row.id));
			await remove(kind, ended);
			const last = batch.at(-1);
			const more = batch.length < old.length || (newer === -1 && rows.length === EXPIRY_BATCH);
			return { removed: ended.length, ...(last !== undefined && more ? { next: sqlNumber(last.seq) } : {}) };
		},
		async pruneCommandsOfDeleted(afterSandboxId, before) {
			const [found] = await driver.query(nextSandboxSql, [afterSandboxId]);
			if (found === undefined) return { removed: 0 };
			const sandboxId = String(found.id);
			const gone = (await driver.query(goneSql, [sandboxId, before])).length > 0;
			if (!gone) return { removed: 0, next: sandboxId };
			const rows = await driver.query(commandsSql, [sandboxId]);
			const batch = fitting(rows);
			await remove(
				"commands",
				batch.map((row) => String(row.id)),
			);
			// The same sandbox again while it has more.
			const more = rows.length === EXPIRY_BATCH || batch.length < rows.length;
			return { removed: batch.length, next: more ? afterSandboxId : sandboxId };
		},
	};
}

/** A `ComputeStore` in SQL. Run `migrateComputeStore` first. */
export function createSqlComputeStore(driver: SqlDriver): ComputeStore {
	const postgres = driver.dialect === "postgres";
	const sandboxes = sqlSandboxes(driver);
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
	const commandStarted = postgres
		? "(compute_api_jsonb(data) ->> 'startedAt')::double precision"
		: "json_extract(data, '$.startedAt')";
	const commandBySandbox = postgres
		? "(compute_api_jsonb(data) ->> 'sandboxId') = ?"
		: "json_extract(data, '$.sandboxId') = ?";
	const commandHeadSql = `SELECT ${
		postgres ? "(compute_api_jsonb(data) - 'stdout' - 'stderr')::text" : "json_remove(data, '$.stdout', '$.stderr')"
	} AS data FROM compute_api_records WHERE kind = 'commands' AND id = ?`;
	const pendingKillsSql = `SELECT id FROM compute_api_records
		WHERE kind = 'commands' AND ${commandBySandbox} AND ${
			postgres
				? "(compute_api_jsonb(data) ->> 'state') = 'killed' AND (compute_api_jsonb(data) ->> 'killPending') = 'true'"
				: "json_extract(data, '$.state') = 'killed' AND json_extract(data, '$.killPending') = 1"
		} ORDER BY seq`;
	/**
	 * Commands by ID, newest first, with the last `outputBytes` of each stream (`ListedCommand`), up to the one that takes
	 * their JSON to the bytes asked for (its last parameter). Both count from the end in bytes: SQLite's `substr` of text
	 * stops at a NUL, and Postgres's `right` reads all of it. A character the cut falls in goes: Postgres trims what is
	 * left of it, and SQLite answers 3 bytes over, for `outputEnd` to cut. SQLite's end of an empty blob is NULL.
	 */
	const commandEndsSql = (ids: number, outputBytes: number): string => {
		const stream = (name: string) => (postgres ? `(doc ->> '${name}')` : `json_extract(data, '$.${name}')`);
		const end = (name: string) =>
			postgres
				? `convert_from(ltrim(substring(convert_to(${stream(name)}, 'UTF8')
					FROM greatest(1, octet_length(${stream(name)}) - ${outputBytes - 1})), ${UTF8_CONTINUATION}), 'UTF8')`
				: `COALESCE(CAST(substr(CAST(${stream(name)} AS BLOB), -${outputBytes + 3}) AS TEXT), '')`;
		const cut = (name: string) => `CASE WHEN octet_length(${stream(name)}) > ${outputBytes} THEN 1 ELSE 0 END`;
		const quoted = (name: string) => (postgres ? `to_json(${name})::text` : `json_quote(${name})`);
		const where = `FROM compute_api_records WHERE kind = 'commands' AND id IN (${Array(ids).fill("?").join(", ")})`;
		const [docs, startedAt, rest, from] = postgres
			? [
					`WITH docs AS MATERIALIZED (SELECT seq, compute_api_jsonb(data) AS doc ${where}) `,
					"(doc ->> 'startedAt')::double precision",
					"(doc - 'stdout' - 'stderr' - 'cut')::text",
					"FROM docs",
				]
			: ["", commandStarted, "json_remove(data, '$.stdout', '$.stderr', '$.cut')", where];
		return `${docs}SELECT * FROM (
			SELECT *, SUM(bytes) OVER (ORDER BY started_at DESC, seq) - bytes AS bytes_before FROM (
				SELECT *, octet_length(data) + octet_length(${quoted("stdout")}) + octet_length(${quoted("stderr")}) AS bytes
				FROM (
					SELECT seq, ${startedAt} AS started_at, ${rest} AS data,
						${end("stdout")} AS stdout, ${cut("stdout")} AS stdout_cut,
						${end("stderr")} AS stderr, ${cut("stderr")} AS stderr_cut
					${from}
				) AS ends
			) AS sized
		) AS counted WHERE bytes_before < ? ORDER BY started_at DESC, seq`;
	};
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
	const deliveryByWebhook = postgres
		? "(compute_api_jsonb(data) ->> 'webhookId') = ?"
		: "json_extract(data, '$.webhookId') = ?";
	const deliveryCreated = postgres
		? "(compute_api_jsonb(data) ->> 'createdAt')::double precision"
		: "json_extract(data, '$.createdAt')";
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
	const loadApiKeySql = (byId: boolean) => {
		const ownerExpr = postgres ? "(compute_api_jsonb(data) ->> 'ownerUserId')" : "json_extract(data, '$.ownerUserId')";
		const accountExpr = postgres ? "(compute_api_jsonb(data) ->> 'accountId')" : "json_extract(data, '$.accountId')";
		const matchExpr = byId
			? "id = ?"
			: postgres
				? "(compute_api_jsonb(data) ->> 'secretHash') = ?"
				: "json_extract(data, '$.secretHash') = ?";
		return `WITH key_row AS MATERIALIZED (
				SELECT data, ${ownerExpr} AS owner_id, ${accountExpr} AS account_id
				FROM compute_api_records
				WHERE kind = 'apiKeys' AND ${matchExpr}
				LIMIT 1
			)
			SELECT 'apiKeys' AS kind, data FROM key_row
			UNION ALL
			SELECT r.kind, r.data FROM compute_api_records r JOIN key_row k ON r.kind = 'deletions' AND r.id = k.owner_id
			UNION ALL
			SELECT r.kind, r.data FROM compute_api_records r JOIN key_row k ON r.kind = 'accounts' AND r.id = k.account_id
			UNION ALL
			SELECT r.kind, r.data FROM compute_api_records r JOIN key_row k ON r.kind = 'members' AND r.id = k.account_id || ':' || k.owner_id`;
	};
	const loadApiKeyByHashSql = loadApiKeySql(false);
	const loadApiKeyByIdSql = loadApiKeySql(true);
	const loadPersonWithAccountSql = `SELECT kind, data FROM compute_api_records WHERE kind = 'users' AND id = ?
		UNION ALL
		SELECT kind, data FROM compute_api_records WHERE kind = 'deletions' AND id = ?
		UNION ALL
		SELECT kind, data FROM compute_api_records WHERE kind = 'accounts' AND id = ?
		UNION ALL
		SELECT kind, data FROM compute_api_records WHERE kind = 'members' AND id = ?`;
	const snapshotSrcExpr = postgres
		? "(compute_api_jsonb(data) -> 'source' ->> 'snapshotId')"
		: "json_extract(data, '$.source.snapshotId')";
	const snapshotUpgExpr = postgres
		? "(compute_api_jsonb(data) -> 'upgradedFrom' ->> 'snapshotId')"
		: "json_extract(data, '$.upgradedFrom.snapshotId')";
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
	/** Some fields of each of an account's sandboxes but deleted ones. */
	const undeletedSql = (fields: readonly string[]) => {
		const undeleted = `kind = 'sandboxes' AND ${accountIs} AND ${stateIs} IN (${UNDELETED_SANDBOX_STATES.map((state) => `'${state}'`).join(", ")})`;
		return postgres
			? `WITH matched AS MATERIALIZED (
				SELECT compute_api_jsonb(data) AS doc FROM compute_api_records WHERE ${undeleted}
			)
			SELECT ${fieldsObject(true, fields)} AS data FROM matched`
			: `SELECT ${fieldsObject(false, fields)} AS data FROM compute_api_records WHERE ${undeleted}`;
	};
	const undeletedRunsSql = undeletedSql(SANDBOX_RUNS_FIELDS);
	const seenSandboxesSql = undeletedSql(SEEN_SANDBOX_FIELDS);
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
	/**
	 * First in a batch that takes places of an account's (`ACTIVE_SANDBOX_STATES`): a lock on the account for its
	 * transaction, so of two at once on Postgres the second counts what the first took. SQLite has one writer at a time.
	 */
	const takingTurns = (accountId: string) =>
		postgres ? [{ sql: "SELECT pg_advisory_xact_lock(731610201, hashtext(?))", params: [accountId] }] : [];
	const lossRecoveryStateList = LOSS_RECOVERY_SANDBOX_STATES.map((state) => `'${state}'`).join(", ");
	const listSandboxesForLossRecoverySql = postgres
		? `SELECT data FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND (compute_api_jsonb(data) ->> 'state') IN (${lossRecoveryStateList})
				AND ((compute_api_jsonb(data) -> 'recreating') IS NOT NULL OR (compute_api_jsonb(data) -> 'losing') IS NOT NULL OR (compute_api_jsonb(data) -> 'lostEvent') IS NOT NULL)
			ORDER BY seq`
		: `SELECT data FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND json_extract(data, '$.state') IN (${lossRecoveryStateList})
				AND (json_extract(data, '$.recreating') IS NOT NULL OR json_extract(data, '$.losing') IS NOT NULL OR json_extract(data, '$.lostEvent') IS NOT NULL)
			ORDER BY seq`;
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
	/**
	 * New sandboxes, all or none: in one statement on Postgres, and one each on SQLite (whose `MAX(seq)` a statement reads
	 * once), all but the first only once that is in. With `limited`, while their account has places for them all.
	 */
	const insertSandboxesSql = (count: number, limited: boolean): string =>
		`INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT 'sandboxes', made.id, ${sandboxSeqExpr}, 1, made.data
			FROM (${Array(count).fill("SELECT CAST(? AS TEXT) AS id, CAST(? AS TEXT) AS data").join(" UNION ALL ")}) AS made
			${limited ? `WHERE (${countActiveSandboxesSql}) + ? <= ?` : ""} RETURNING id`;
	// `UPDATE_VERSIONED`, only while the sandbox's account has a place left (it holds none itself yet).
	const updateSandboxIfUnderLimitSql = `UPDATE compute_api_records SET data = ?, version = version + 1
		WHERE kind = 'sandboxes' AND id = ? AND version = ? AND data = ? AND (${countActiveSandboxesSql}) < ?`;
	const sandboxThere = "EXISTS (SELECT 1 FROM compute_api_records WHERE kind = 'sandboxes' AND id = ?)";
	const insertSandboxFollowSql = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT 'sandboxes', ?, ${sandboxSeqExpr}, 1, ? WHERE ${sandboxThere}`;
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
	const deleteAccountHistorySqlFor = (kind: "deliveries" | "events" | "eventOutbox" | "egress" | "sandboxSamples") =>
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
		sandboxSamples: deleteAccountHistorySqlFor("sandboxSamples"),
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
		async loadPerson(userId, accountId) {
			const rows =
				accountId === undefined
					? await driver.query<{ kind: unknown; data: unknown }>(
							"SELECT kind, data FROM compute_api_records WHERE id = ? AND kind IN ('deletions', 'users')",
							[userId],
						)
					: await driver.query<{ kind: unknown; data: unknown }>(loadPersonWithAccountSql, [
							userId,
							userId,
							accountId,
							`${accountId}:${userId}`,
						]);
			let user: StoredUser | undefined;
			let deletion: StoredDeletion | undefined;
			let account: StoredAccount | undefined;
			let member: StoredMember | undefined;
			for (const row of rows) {
				if (typeof row.data !== "string") continue;
				if (row.kind === "users") user = JSON.parse(row.data) as StoredUser;
				else if (row.kind === "deletions") deletion = JSON.parse(row.data) as StoredDeletion;
				else if (row.kind === "accounts") account = JSON.parse(row.data) as StoredAccount;
				else if (row.kind === "members") member = JSON.parse(row.data) as StoredMember;
			}
			return {
				...(user === undefined ? {} : { user }),
				...(deletion === undefined ? {} : { deletion }),
				...(account === undefined ? {} : { account }),
				...(member === undefined ? {} : { member }),
			};
		},
		async loadApiKey(by) {
			const rows = await driver.query<{ kind: unknown; data: unknown }>(
				"id" in by ? loadApiKeyByIdSql : loadApiKeyByHashSql,
				["id" in by ? by.id : by.secretHash],
			);
			let key: StoredApiKey | undefined;
			let deletion: StoredDeletion | undefined;
			let account: StoredAccount | undefined;
			let member: StoredMember | undefined;
			for (const row of rows) {
				if (typeof row.data !== "string") continue;
				if (row.kind === "apiKeys") key = JSON.parse(row.data) as StoredApiKey;
				else if (row.kind === "deletions") deletion = JSON.parse(row.data) as StoredDeletion;
				else if (row.kind === "accounts") account = JSON.parse(row.data) as StoredAccount;
				else if (row.kind === "members") member = JSON.parse(row.data) as StoredMember;
			}
			return {
				...(key === undefined ? {} : { key }),
				...(deletion === undefined ? {} : { deletion }),
				...(account === undefined ? {} : { account }),
				...(member === undefined ? {} : { member }),
			};
		},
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
		async updateJoinToken(id, change) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_DATA, ["joinTokens", id]);
				if (row === undefined) return undefined;
				const token = parse<StoredJoinToken>(row);
				const maker = token.createdBy ?? "";
				const accountId = token.accountId ?? "";
				const found = await driver.query(loadPersonWithAccountSql, [maker, maker, accountId, `${accountId}:${maker}`]);
				const read = (kind: string) => found.find((one) => one.kind === kind);
				const [account, member, deletion] = [read("accounts"), read("members"), read("deletions")];
				const next = change(token, {
					...(account === undefined ? {} : { account: parse<StoredAccount>(account) }),
					...(member === undefined ? {} : { member: parse<StoredMember>(member) }),
					...(deletion === undefined ? {} : { deletion: parse<StoredDeletion>(deletion) }),
				});
				if (next === undefined) return undefined;
				// Each of them still as it was read, or still not there.
				const asRead = (kind: string, recordId: string, was: SqlRow | undefined): Bound => {
					const there = `SELECT 1 FROM compute_api_records r WHERE r.kind = '${kind}' AND r.id = ?`;
					return was === undefined
						? { sql: `NOT EXISTS (${there})`, params: [recordId] }
						: { sql: `EXISTS (${there} AND r.data = ?)`, params: [recordId, String(was.data)] };
				};
				const still = [
					asRead("accounts", accountId, account),
					asRead("members", `${accountId}:${maker}`, member),
					asRead("deletions", maker, deletion),
				];
				const data = JSON.stringify(next);
				const written = await driver.query(
					`UPDATE compute_api_records SET data = ?, version = version + 1
						WHERE kind = 'joinTokens' AND id = ? AND data = ? AND ${still.map(({ sql }) => sql).join(" AND ")}
						RETURNING id`,
					[data, id, String(row.data), ...still.flatMap(({ params }) => params)],
				);
				if (written.length > 0) return JSON.parse(data) as StoredJoinToken;
			}
			throw new Error(
				`The join token ${id} kept changing while it was updated; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		pools: sqlCollection(driver, "pools"),
		events,
		eventOutbox,
		eventWrites: sqlEventWrites(driver),
		idempotency,
		deviceLogins,
		environments: sqlCollection(driver, "environments"),
		egress,
		egressWrites: sqlEgressWrites(driver),
		egressReads: sqlEgressReads(driver),
		expiry: sqlExpiryWrites(driver),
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
		},
		async snapshotUses(accountId, snapshotIds) {
			const uses = new Map<string, number>();
			if (snapshotIds === undefined) {
				const rows = await driver.query(snapshotUsesSql, [accountId]);
				for (const row of rows) {
					if (typeof row.src === "string") uses.set(row.src, (uses.get(row.src) ?? 0) + 1);
					if (typeof row.upg === "string") uses.set(row.upg, (uses.get(row.upg) ?? 0) + 1);
				}
				return uses;
			}
			const wanted = [...new Set(snapshotIds)];
			if (wanted.length === 0) return uses;
			// The IDs as one JSON array, so one statement whatever their number: those upgraded into one can only be found by
			// going over the account's sandboxes made from snapshots.
			const ids = postgres ? "SELECT jsonb_array_elements_text(CAST(? AS jsonb))" : "SELECT value FROM json_each(?)";
			const naming = (snapshotId: string) => `SELECT ${snapshotId} AS snap_id FROM compute_api_records
				WHERE kind = 'sandboxes' AND ${accountIs}
					AND (${snapshotSrcExpr} IS NOT NULL OR ${snapshotUpgExpr} IS NOT NULL)
					AND ${snapshotId} IN (${ids})`;
			const named = JSON.stringify(wanted);
			const rows = await driver.query(
				`SELECT snap_id, COUNT(*) AS uses FROM (${naming(snapshotSrcExpr)} UNION ALL ${naming(snapshotUpgExpr)}) AS named
				GROUP BY snap_id`,
				[accountId, named, accountId, named],
			);
			for (const row of rows) uses.set(String(row.snap_id), sqlNumber(row.uses));
			return uses;
		},
		async sandboxRuns(accountId, since, { limit, after }) {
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
		},
		async pruneUsageClaims(before, limit) {
			const batch = Math.max(1, limit);
			const rows = await driver.query(pruneUsageClaimsSql, [before, batch]);
			return rows.length;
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
			const rows = await driver.query(listRecentGithubRunnerJobsSql, [integrationId, batch]);
			return rows.map((row) => parse<StoredGithubRunnerJob>(row));
		},
		async pruneGithubRunnerJobs(integrationId, before, limit) {
			const batch = Math.max(1, limit);
			const rows = await driver.query(pruneGithubRunnerJobsSql, [integrationId, before, batch]);
			return rows.length;
		},
		githubRunnerMachines: sqlCollection(driver, "githubRunnerMachines"),
		stickyDisks: sqlCollection(driver, STICKY_DISKS),
		stickyDiskVersions: sqlCollection(driver, STICKY_DISK_VERSIONS),
		stickyDiskNames: sqlCollection(driver, STICKY_DISK_NAMES),
		stickyDiskWrites: sqlStickyDiskWrites(driver),
		diskHolders: sqlCollection(driver, DISK_HOLDERS),
		diskReports: sqlCollection(driver, DISK_REPORTS),
		diskHolderWrites: sqlDiskHolderWrites(driver),
		async listCommandsPage(sandboxId, { limit, after, offset = 0, since, also = [], outputBytes, maxBytes }) {
			const take = Math.max(1, limit);
			const past = after === undefined ? "" : ` AND ${commandStarted} <= ? AND (${commandStarted} < ? OR seq > ?)`;
			const pastParams: SqlValue[] = after === undefined ? [] : [after.at, after.at, after.seq];
			const order = `ORDER BY ${commandStarted} DESC, seq ASC`;
			const rows = await driver.query(
				`SELECT id FROM compute_api_records WHERE kind = 'commands' AND ${commandBySandbox}${
					since === undefined ? "" : ` AND ${commandStarted} >= ?`
				}${past} ${order} LIMIT ? OFFSET ?`,
				since === undefined
					? [sandboxId, ...pastParams, take + 1, offset]
					: [sandboxId, since, ...pastParams, offset + take + 1, 0],
			);
			const found = rows.map((row) => String(row.id));
			// Then those named that started before `since`, which come after every one since it: one list, in one order, with
			// one cursor.
			if (since !== undefined && found.length <= offset + take) {
				const older: { readonly id: string; readonly at: number; readonly seq: number }[] = [];
				for (const named of chunksOf(also)) {
					const chunk = await driver.query(
						`SELECT id, ${commandStarted} AS started_at, seq FROM compute_api_records
						WHERE kind = 'commands' AND id IN (${named.map(() => "?").join(", ")})
							AND ${commandBySandbox} AND ${commandStarted} < ?${past}`,
						[...named, sandboxId, since, ...pastParams],
					);
					for (const row of chunk)
						older.push({ id: String(row.id), at: sqlNumber(row.started_at), seq: sqlNumber(row.seq) });
				}
				older.sort((a, b) => b.at - a.at || a.seq - b.seq);
				found.push(...older.map(({ id }) => id));
			}
			if (since !== undefined) found.splice(0, offset);
			const pageIds = found.slice(0, take);
			const items: ListedCommand[] = [];
			let last: NewestCursor | undefined;
			let left = maxBytes;
			for (const chunk of chunksOf(pageIds)) {
				if (left <= 0) break;
				for (const row of await driver.query(commandEndsSql(chunk.length, outputBytes), [...chunk, left])) {
					const head = parse<CommandHead & Pick<StoredCommand, "truncated">>(row);
					const cut = { stdout: sqlNumber(row.stdout_cut) === 1, stderr: sqlNumber(row.stderr_cut) === 1 };
					const end = (stream: CommandStream) =>
						cut[stream] ? outputEnd(String(row[stream]), outputBytes) : String(row[stream]);
					items.push({
						...head,
						stdout: end("stdout"),
						stderr: end("stderr"),
						outputCut: cut.stdout || cut.stderr,
					});
					last = { at: sqlNumber(row.started_at), seq: sqlNumber(row.seq) };
					left -= sqlNumber(row.bytes);
				}
			}
			const more = found.length > take || (left <= 0 && items.at(-1)?.id !== pageIds.at(-1));
			return { items, ...(more && last !== undefined ? { next: last } : {}) };
		},
		async commandHead(commandId) {
			const [row] = await driver.query(commandHeadSql, [commandId]);
			return row === undefined ? undefined : parse<SizedCommand>(row);
		},
		async pendingKills(sandboxId) {
			return (await driver.query(pendingKillsSql, [sandboxId])).map((row) => String(row.id));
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
			const rows = await driver.query(sql, params);
			const items: StoredSnapshot[] = [];
			const cursors: NewestCursor[] = [];
			for (const row of rows) {
				const snapshot = parse<StoredSnapshot>(row);
				if (
					snapshot.accountId === where.accountId &&
					(where.sandboxId === undefined || snapshot.sandboxId === where.sandboxId) &&
					(where.kind === undefined || snapshot.kind === where.kind) &&
					snapshot.state !== "deleting"
				) {
					items.push(snapshot);
					cursors.push({ at: sqlNumber(row.created_at), seq: sqlNumber(row.seq) });
				}
			}
			const last = rows.at(-1);
			return {
				items,
				cursors,
				...(rows.length === take && last !== undefined
					? { next: { at: sqlNumber(last.created_at), seq: sqlNumber(last.seq) } satisfies NewestCursor }
					: {}),
			};
		},
		async listDeliveriesPage(webhookId, since, { limit, after }) {
			const take = Math.max(1, limit);
			const clauses = [deliveryByWebhook, `${deliveryCreated} >= ?`];
			const params: SqlValue[] = [webhookId, since];
			if (after !== undefined) {
				clauses.push(`${deliveryCreated} <= ? AND (${deliveryCreated} < ? OR seq > ?)`);
				params.push(after.at, after.at, after.seq);
			}
			params.push(take);
			const rows = await driver.query(
				`SELECT data, ${deliveryCreated} AS created_at, seq FROM compute_api_records
				WHERE kind = 'deliveries' AND ${clauses.join(" AND ")}
				ORDER BY ${deliveryCreated} DESC, seq ASC
				LIMIT ?`,
				params,
			);
			const items: StoredDelivery[] = [];
			const cursors: NewestCursor[] = [];
			for (const row of rows) {
				items.push(parse<StoredDelivery>(row));
				cursors.push({ at: sqlNumber(row.created_at), seq: sqlNumber(row.seq) });
			}
			const last = rows.at(-1);
			return {
				items,
				cursors,
				...(rows.length === take && last !== undefined
					? { next: { at: sqlNumber(last.created_at), seq: sqlNumber(last.seq) } satisfies NewestCursor }
					: {}),
			};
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
		async listDueDeliveries(at, limit, options) {
			const take = Math.max(1, limit);
			const excluded =
				options?.excludeWebhookIds !== undefined && options.excludeWebhookIds.length > 0
					? [...new Set(options.excludeWebhookIds)].slice(0, SQL_IN_CHUNK - 2)
					: [];
			if (excluded.length === 0) {
				const rows = await driver.query(listDueDeliveriesSql, [at, take]);
				return rows.map((row) => parse<StoredDelivery>(row));
			}
			const placeholders = excluded.map(() => "?").join(", ");
			const sql = postgres
				? `SELECT data FROM compute_api_records
					WHERE kind = 'deliveries'
						AND (compute_api_jsonb(data) ->> 'state') = 'pending'
						AND COALESCE((compute_api_jsonb(data) ->> 'nextAttemptAt')::double precision, 0) <= ?
						AND (compute_api_jsonb(data) ->> 'webhookId') NOT IN (${placeholders})
					ORDER BY COALESCE((compute_api_jsonb(data) ->> 'nextAttemptAt')::double precision, 0) ASC, seq ASC
					LIMIT ?`
				: `SELECT data FROM compute_api_records
					WHERE kind = 'deliveries'
						AND json_extract(data, '$.state') = 'pending'
						AND COALESCE(json_extract(data, '$.nextAttemptAt'), 0) <= ?
						AND json_extract(data, '$.webhookId') NOT IN (${placeholders})
					ORDER BY COALESCE(json_extract(data, '$.nextAttemptAt'), 0) ASC, seq ASC
					LIMIT ?`;
			const rows = await driver.query(sql, [at, ...excluded, take]);
			return rows.map((row) => parse<StoredDelivery>(row));
		},
		listDueOutbox: async (at, limit) =>
			(await driver.query(listDueOutboxSql, [at, Math.max(1, limit)])).map((row) => parse<StoredEventOutbox>(row)),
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
			const rows = await driver.query(deleteCommandsForSandboxSql, [sandboxId, batch]);
			return rows.length;
		},
		async deleteDeliveriesForWebhook(webhookId, limit) {
			const batch = Math.max(1, limit);
			const rows = await driver.query(deleteDeliveriesForWebhookSql, [webhookId, batch]);
			return rows.length;
		},
		async deleteAccountHistory(kind, accountId, limit) {
			const batch = Math.max(1, limit);
			const rows = await driver.query(deleteAccountHistorySql[kind], [accountId, batch]);
			return rows.length;
		},
		async pruneExpiredFileUrls(before, limit) {
			const batch = Math.max(1, limit);
			const rows = await driver.query(pruneExpiredFileUrlsSql, [before, batch]);
			return rows.length;
		},
		async pruneExpiredDeviceLogins(before, limit) {
			const batch = Math.max(1, limit);
			const rows = await driver.query(pruneExpiredDeviceLoginsSql, [before, batch]);
			return rows.length;
		},
		async countPendingDeviceLogins(at) {
			const [row] = await driver.query(countPendingDeviceLoginsSql, [at]);
			return row === undefined ? 0 : sqlNumber(row.count);
		},
		sandboxSamples,
		async listHostSandboxesForUsage(hostId) {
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
		},
		async sandboxesRead(ids) {
			const parts = await Promise.all(
				chunksOf([...new Set(ids)]).map((part) => {
					const named = `kind = 'sandboxes' AND id IN (${part.map(() => "?").join(", ")})`;
					return driver.query(
						postgres
							? `WITH matched AS MATERIALIZED (
								SELECT compute_api_jsonb(data) AS doc FROM compute_api_records WHERE ${named}
							)
							SELECT ${fieldsObject(true, READ_SANDBOX_FIELDS)} AS data FROM matched`
							: `SELECT ${fieldsObject(false, READ_SANDBOX_FIELDS)} AS data FROM compute_api_records WHERE ${named}`,
						part,
					);
				}),
			);
			return parts.flat().map((row) => withoutNulls(parse<ReadSandbox>(row)));
		},
		async sandboxesSeen(accountId) {
			return (await driver.query(seenSandboxesSql, [accountId])).map((row) => withoutNulls(parse<SeenSandbox>(row)));
		},
		async countActiveSandboxes(accountId) {
			const [row] = await driver.query(countActiveSandboxesSql, [accountId]);
			return row === undefined ? 0 : sqlNumber(row.count);
		},
		async insertSandboxesWithinLimit(records, accountId, limit) {
			const first = records[0];
			if (first === undefined) return true;
			const rowOf = (record: StoredSandbox) => [record.id, JSON.stringify(record)];
			const insert = (rows: readonly StoredSandbox[]): Bound => ({
				sql: insertSandboxesSql(rows.length, limit !== undefined),
				params: [...rows.flatMap(rowOf), ...(limit === undefined ? [] : [accountId, records.length, limit])],
			});
			// One statement on Postgres, and on SQLite where there is but one.
			if (records.length === 1 || postgres) {
				const write = insert(records);
				if (!postgres || limit === undefined) return (await driver.query(write.sql, write.params)).length > 0;
				// Its turn on the account comes first, in a statement of its own, so this one counts what the last turn took.
				await driver.batch([...takingTurns(accountId), write]);
			} else {
				const rest = records
					.slice(1)
					.map((record) => ({ sql: insertSandboxFollowSql, params: [...rowOf(record), first.id] }));
				await driver.batch([insert([first]), ...rest]);
			}
			return (await driver.query(SELECT_DATA, ["sandboxes", first.id])).length > 0;
		},
		async withdrawSandboxes(ids) {
			if (ids.length === 0) return [];
			const deleted = await driver.query(
				`DELETE FROM compute_api_records WHERE kind = 'sandboxes' AND id IN (${ids.map(() => "?").join(", ")}) AND ${
					postgres ? "(compute_api_jsonb(data) ->> 'createdOwed') = 'true'" : "json_extract(data, '$.createdOwed') = 1"
				} RETURNING data`,
				ids,
			);
			return deleted.map((row) => parse<StoredSandbox>(row));
		},
		async updateSandboxWithinLimit(id, change, limit) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, ["sandboxes", id]);
				if (row === undefined) return undefined;
				const current = parse<StoredSandbox>(row);
				const next = change(current);
				if (next === undefined) return undefined;
				if (!takesPlace(current, next)) {
					const written = await driver.query(UPDATE_VERSIONED, [
						JSON.stringify(next),
						"sandboxes",
						id,
						sqlNumber(row.version),
						String(row.data),
					]);
					if (written.length > 0) return next;
					continue;
				}
				// A batch answers nothing, so whether this write landed is read back by its own ID, which the record keeps
				// through whatever changes it next.
				const placeId = crypto.randomUUID();
				const data = JSON.stringify({ ...next, placeId });
				await driver.batch([
					...takingTurns(current.accountId),
					{
						sql: updateSandboxIfUnderLimitSql,
						params: [data, id, sqlNumber(row.version), String(row.data), current.accountId, limit],
					},
				]);
				const [after] = await driver.query(SELECT_VERSIONED, ["sandboxes", id]);
				if (after === undefined) return undefined;
				if (parse<StoredSandbox>(after).placeId === placeId) return JSON.parse(data) as StoredSandbox;
				// Still as it was read: the limit refused it. Else another write came first, and it is made on that.
				if (sqlNumber(after.version) === sqlNumber(row.version) && String(after.data) === String(row.data))
					return "full";
			}
			throw new Error(`The sandbox ${id} kept changing while it was updated; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
		async listMicrovmsMissingPorts() {
			const rows = await driver.query(listMicrovmsMissingPortsSql);
			return rows.map((row) => String(row.id));
		},
		async listSandboxesForLossRecovery() {
			const rows = await driver.query(listSandboxesForLossRecoverySql);
			return rows.map((row) => JSON.parse(String(row.data)) as StoredSandbox);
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
 *
 * A removal's statement writes its departure too, which has the membership's ID: on SQLite, which has no `WITH` that
 * writes, the membership's row becomes the departure's (`OR REPLACE`: over an earlier one's).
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
	/** Whether `member` may go, or stop being an owner: another owner stays, or they are leaving with their account anyway. */
	const mayGo = (member: string) => `(
		${field(member, "role")} <> 'owner' OR ${ownedStill(member)}
		OR EXISTS (
			SELECT 1 FROM compute_api_records leaving
			WHERE leaving.kind = 'deletions' AND leaving.id = ${field(member, "userId")}
		)
	)`;
	const updateAny = `UPDATE compute_api_records SET data = ?, version = version + 1 WHERE ${theRecord}`;
	const updateGuarded = `${updateAny} AND ${mayGo("compute_api_records")}`;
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
	const nextSeq = (kind: string) =>
		postgres
			? "nextval('compute_api_records_seq')"
			: `(SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = '${kind}')`;
	const insertDeletion = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT 'deletions', CAST(? AS TEXT), ${nextSeq("deletions")}, 1, CAST(? AS TEXT)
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
	const onTurn = "EXISTS (SELECT 1 FROM turn)";
	/**
	 * Runs `sql`, a write ending in its `WHERE`, then `end`; whether it was made. On Postgres, only on its turn, and
	 * after `first`: more of its `WITH`, whose parameters come first.
	 */
	const write = async (sql: string, params: readonly SqlValue[], end = "", first = ""): Promise<boolean> => {
		if (!postgres) return (await driver.query(`${sql} ${end} RETURNING id`, params)).length > 0;
		// Read first, so the statement below, on that same turn, sees everything written on the turns before.
		const version = await turnVersion();
		const rows = await driver.query(
			`WITH turn AS (
				UPDATE compute_api_records SET version = version + 1
				WHERE kind = '${OWNER_TURNS}' AND id = 'all' AND version = ? RETURNING id
			)${first} ${sql} AND ${onTurn} ${end} RETURNING id`,
			[version, ...params],
		);
		return rows.length > 0;
	};
	/** Removes the membership read as `record`, if it may go, and writes its departure, in one statement. */
	const depart = (departure: StoredDeparture, record: readonly SqlValue[]): Promise<boolean> => {
		const data = JSON.stringify(departure);
		const guard = `WHERE ${theRecord} AND ${mayGo("compute_api_records")}`;
		return postgres
			? write(
					`INSERT INTO compute_api_records (kind, id, seq, version, data)
						SELECT 'departures', CAST(? AS TEXT), ${nextSeq("departures")}, 1, CAST(? AS TEXT)
						WHERE EXISTS (SELECT 1 FROM gone)`,
					[...record, departure.id, data],
					"ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, version = compute_api_records.version + 1",
					`, gone AS (DELETE FROM compute_api_records ${guard} AND ${onTurn} RETURNING id)`,
				)
			: write(
					`UPDATE OR REPLACE compute_api_records
						SET kind = 'departures', seq = ${nextSeq("departures")}, version = 1, data = ? ${guard}`,
					[data, ...record],
				);
	};
	const readMember = async (id: string) => {
		const [row] = await driver.query(SELECT_VERSIONED, ["members", id]);
		return row === undefined
			? undefined
			: { member: parse<StoredMember>(row), version: sqlNumber(row.version), data: String(row.data) };
	};
	const canGo = async (id: string) =>
		(
			await driver.query(
				`SELECT 1 AS yes FROM compute_api_records mine WHERE mine.kind = 'members' AND mine.id = ? AND ${mayGo("mine")}`,
				[id],
			)
		).length > 0;
	/**
	 * Makes one change to the membership `id`: `next` answers what it becomes, or undefined to refuse. With `departure`
	 * it is removed instead, and that written.
	 */
	async function change(
		id: string,
		next: (current: StoredMember) => StoredMember | undefined,
		departure?: StoredDeparture,
	): Promise<MemberWritten> {
		for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
			const read = await readMember(id);
			if (read === undefined) return { kept: "missing" };
			const member = next(read.member);
			if (member === undefined) return { kept: "refused" };
			const data = JSON.stringify(member);
			const record = [id, read.version, read.data];
			// Only a write that may take an owner away needs the check, and a turn.
			const keepsOwner = departure === undefined && member.role === "owner";
			const made = keepsOwner
				? (await driver.query(`${updateAny} RETURNING id`, [data, ...record])).length > 0
				: departure !== undefined
					? await depart(departure, record)
					: await write(updateGuarded, [data, ...record]);
			if (made) return { member };
			// Not made: the check refused it, or another write came first. Refused if it is still exactly as read and the
			// check still says no; else it is made again from what is there now.
			const after = await readMember(id);
			const untouched = after !== undefined && after.version === read.version && after.data === read.data;
			if (!keepsOwner && untouched && !(await canGo(id))) return { kept: "last_owner" };
		}
		throw new Error(`The membership ${id} kept changing while it was written; gave up after ${UPDATE_ATTEMPTS} tries`);
	}
	/** Whether a person, asked for by their ID twice, is there and isn't deleting their account. */
	const here = `EXISTS (
			SELECT 1 FROM compute_api_records person
			WHERE person.kind = 'users' AND person.id = ? AND ${field("person", "retiredAt")} IS NULL
		) AND NOT EXISTS (SELECT 1 FROM compute_api_records leaving WHERE leaving.kind = 'deletions' AND leaving.id = ?)`;
	const insertAccount = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT 'accounts', CAST(? AS TEXT), ${nextSeq("accounts")}, 1, CAST(? AS TEXT) WHERE ${here}`;
	const insertOwner = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT 'members', CAST(? AS TEXT), ${nextSeq("members")}, 1, CAST(? AS TEXT)`;
	return {
		async found(account, owner) {
			const person = [owner.userId, owner.userId];
			const accountRow = [account.id, JSON.stringify(account), ...person];
			const ownerRow = [owner.id, JSON.stringify(owner)];
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				if (!postgres) {
					await driver.batch([
						{ sql: insertAccount, params: accountRow },
						{
							sql: `${insertOwner} WHERE EXISTS (SELECT 1 FROM compute_api_records WHERE kind = 'accounts' AND id = ?)`,
							params: [...ownerRow, account.id],
						},
					]);
					return (await readMember(owner.id)) !== undefined;
				}
				// On a turn with `recordDeletion`, so of this and that person's deletion one sees the other.
				const made = await write(
					`${insertOwner} WHERE EXISTS (SELECT 1 FROM account)`,
					[...accountRow, ...ownerRow],
					"",
					`, account AS (${insertAccount} AND ${onTurn} RETURNING id)`,
				);
				if (made) return true;
				if ((await driver.query(`SELECT 1 AS yes WHERE ${here}`, person)).length === 0) return false;
			}
			throw new Error(`The organisation ${account.id} couldn't be made; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
		update: (id, to) => change(id, to),
		remove: (departure, should) =>
			change(departure.id, (current) => (should?.(current) === false ? undefined : current), departure),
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
						FROM ${from} WHERE ${joinable} AND (compute_api_jsonb(u.data) ->> 'retiredAt') IS NULL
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
