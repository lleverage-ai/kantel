/** The SQL identity directory's tables and indexes, and creating them. */
import type { SqlDialect, SqlDriver } from "@kantel/sql";
import { otpSchema } from "./otp-sql.ts";

/** The advisory lock a Postgres migration takes, so gateways starting at once don't race to create the tables. */
const MIGRATE_LOCK = "SELECT pg_advisory_xact_lock(7316102023)";

/** The tables and indexes, for `migrateIdentity` or a target's own migrations. Every statement is idempotent. */
export function identitySchema(dialect: SqlDialect): readonly string[] {
	const key = dialect === "postgres" ? "BIGSERIAL PRIMARY KEY" : "INTEGER PRIMARY KEY AUTOINCREMENT";
	const time = dialect === "postgres" ? "DOUBLE PRECISION" : "REAL";
	return [
		// `roles_version` changes with every grant and revocation in the organisation (see `guardedRoleChange`).
		`CREATE TABLE IF NOT EXISTS identity_organisations (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			created_at ${time} NOT NULL,
			roles_version TEXT NOT NULL DEFAULT ''
		)`,
		// Never holds a row once a batch commits: `guardedRoleChange` inserts NULL here to fail a stale batch.
		`CREATE TABLE IF NOT EXISTS identity_role_guard (
			version TEXT NOT NULL
		)`,
		// `seq` keeps creation order, so listProjects pages in the order projects were made.
		`CREATE TABLE IF NOT EXISTS identity_projects (
			seq ${key},
			id TEXT NOT NULL UNIQUE,
			organisation_id TEXT NOT NULL,
			name TEXT NOT NULL,
			created_at ${time} NOT NULL
		)`,
		"CREATE INDEX IF NOT EXISTS identity_projects_by_organisation ON identity_projects (organisation_id, seq)",
		// A user is global; `created_in_organisation_id` is the organisation the creating call ran in (it may name none
		// that exists, such as a bootstrap context), so it has no foreign key.
		`CREATE TABLE IF NOT EXISTS identity_users (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			email TEXT,
			email_normalised TEXT,
			external_subject TEXT UNIQUE,
			created_in_organisation_id TEXT NOT NULL,
			created_at ${time} NOT NULL
		)`,
		"CREATE INDEX IF NOT EXISTS identity_users_by_email ON identity_users (email_normalised)",
		// More of Kantel's own sign-ins (an email code, GitHub, Google) linked to a user beside their `external_subject`,
		// by verified email (see `IdentityDirectory.signIn`). A subject is here or in `identity_users`, never both.
		`CREATE TABLE IF NOT EXISTS identity_user_subjects (
			external_subject TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			issuer TEXT NOT NULL,
			created_at ${time} NOT NULL
		)`,
		"CREATE INDEX IF NOT EXISTS identity_user_subjects_by_user ON identity_user_subjects (user_id)",
		`CREATE TABLE IF NOT EXISTS identity_services (
			id TEXT PRIMARY KEY,
			organisation_id TEXT NOT NULL,
			name TEXT NOT NULL,
			created_at ${time} NOT NULL
		)`,
		"CREATE INDEX IF NOT EXISTS identity_services_by_organisation ON identity_services (organisation_id)",
		// `scope` is a project ID, or `*` for the whole organisation. A replacing grant keeps the row's `seq`.
		`CREATE TABLE IF NOT EXISTS identity_role_bindings (
			seq ${key},
			organisation_id TEXT NOT NULL,
			principal_kind TEXT NOT NULL,
			principal_id TEXT NOT NULL,
			scope TEXT NOT NULL,
			role TEXT NOT NULL,
			granted_at ${time} NOT NULL,
			granted_by TEXT NOT NULL,
			UNIQUE (organisation_id, principal_kind, principal_id, scope)
		)`,
		"CREATE INDEX IF NOT EXISTS identity_role_bindings_by_principal ON identity_role_bindings (principal_kind, principal_id)",
		`CREATE TABLE IF NOT EXISTS identity_api_keys (
			seq ${key},
			id TEXT NOT NULL UNIQUE,
			secret_hash TEXT NOT NULL UNIQUE,
			service_id TEXT NOT NULL,
			organisation_id TEXT NOT NULL,
			project_ids TEXT NOT NULL,
			role TEXT NOT NULL,
			prefix TEXT NOT NULL,
			created_at ${time} NOT NULL,
			expires_at ${time},
			revoked_at ${time}
		)`,
		"CREATE INDEX IF NOT EXISTS identity_api_keys_by_organisation ON identity_api_keys (organisation_id, seq)",
		// A key's name and when it was last used, in a table of their own so that a directory made before them gains
		// them with a `CREATE TABLE IF NOT EXISTS`, and a use writes here rather than to the key's row. A key issued
		// before it has no row until its first use.
		`CREATE TABLE IF NOT EXISTS identity_api_key_details (
			key_id TEXT PRIMARY KEY,
			name TEXT,
			last_used_at ${time}
		)`,
		// A key's permissions beyond its role (`API_KEY_PERMISSIONS`), as a JSON list, in a table of their own for the same
		// reason. Written once, with the key; a key with none has no row.
		`CREATE TABLE IF NOT EXISTS identity_api_key_permissions (
			key_id TEXT PRIMARY KEY,
			permissions TEXT NOT NULL
		)`,
		// A key's scope (`ApiKeyScope`), in a table of its own for the same reason. Written once, with the key, for an
		// `organisation` key only: a key with no row is a `projects` key, as every key issued before scopes is.
		`CREATE TABLE IF NOT EXISTS identity_api_key_scopes (
			key_id TEXT PRIMARY KEY,
			scope TEXT NOT NULL
		)`,
		// A person's own settings (`UserPreferences`), as one JSON object, so a new setting needs no new column.
		`CREATE TABLE IF NOT EXISTS identity_user_preferences (
			user_id TEXT PRIMARY KEY,
			preferences TEXT NOT NULL,
			updated_at ${time} NOT NULL
		)`,
		// A project's own settings (`ProjectSettings`), as one JSON object for the same reason. A project with none has no row.
		`CREATE TABLE IF NOT EXISTS identity_project_settings (
			project_id TEXT PRIMARY KEY,
			settings TEXT NOT NULL,
			updated_at ${time} NOT NULL
		)`,
		// An invite is pending while `accepted_at` and `revoked_at` are unset and `expires_at` is ahead. `acceptance` is the
		// accepting sign-in's own ID, so of two that race, the one whose ID the row keeps audits it.
		`CREATE TABLE IF NOT EXISTS identity_invites (
			seq ${key},
			id TEXT NOT NULL UNIQUE,
			organisation_id TEXT NOT NULL,
			email TEXT NOT NULL,
			email_normalised TEXT NOT NULL,
			role TEXT NOT NULL,
			invited_by TEXT NOT NULL,
			created_at ${time} NOT NULL,
			expires_at ${time} NOT NULL,
			accepted_at ${time},
			accepted_by TEXT,
			acceptance TEXT,
			revoked_at ${time}
		)`,
		"CREATE INDEX IF NOT EXISTS identity_invites_by_email ON identity_invites (email_normalised)",
		"CREATE INDEX IF NOT EXISTS identity_invites_by_organisation ON identity_invites (organisation_id, seq)",
		...otpSchema(dialect),
		// The agent plane's passkey tables (`identity_passkeys`, `identity_passkey_challenges`), created before
		// TASK-4721, are no longer made here; where they exist they stay, unread.
	];
}

/**
 * Creates the identity tables if they are missing, in one batch. On Postgres the batch takes an advisory lock first: two
 * `CREATE ... IF NOT EXISTS` at once can still both try to create, and one fail.
 */
export async function migrateIdentity(driver: SqlDriver): Promise<void> {
	const statements = identitySchema(driver.dialect).map((text) => ({ sql: text }));
	await driver.batch(driver.dialect === "postgres" ? [{ sql: MIGRATE_LOCK }, ...statements] : statements);
}
