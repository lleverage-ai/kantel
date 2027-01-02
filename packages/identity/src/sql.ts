/**
 * The durable `IdentityDirectory`, on any `SqlDriver`: Postgres for the self-hosted target, D1 (or a Durable Object's
 * SQLite) for Cloudflare. It behaves as the in-memory directory in `./memory.ts` does and passes the same suite.
 *
 * - One table per record kind. A role binding is one row per organisation, principal and scope (`*` for the whole
 *   organisation), so a grant is one `INSERT … ON CONFLICT DO UPDATE` that replaces the old binding.
 * - API keys are kept only as the hex SHA-256 of their secret (looked up by it) and a display prefix; a key's projects
 *   are a JSON list in one column.
 * - There are no interactive transactions: a change that must be atomic (an organisation and its first admin) is one
 *   `batch`. Uniqueness races are settled by `UNIQUE` constraints: a second user taking an external subject fails on
 *   `identity_users.external_subject` and is reported as `conflict`, as the in-memory directory reports it.
 * - Lists bind as one JSON parameter (`json_each` / `jsonb_array_elements_text`), so no statement meets D1's
 *   100-parameter cap. Times are numbers (`DOUBLE PRECISION` / `REAL`); IDs are `TEXT`.
 * - Audit events go to the sink after the write, as the in-memory directory sends them.
 *
 * This module puts the directory together from its parts: `sql-organisations.ts`, `sql-users.ts`, `sql-roles.ts`,
 * `sql-api-keys.ts`, `sql-invites.ts` and `sql-sign-in.ts`, over who may do what (`sql-access.ts`), the audit
 * (`sql-audit.ts`), and the rows and tables (`sql-rows.ts`, `sql-schema.ts`).
 */
import { type IdentityDirectory, requireSystem, systemClock } from "@kantel/contracts";
import type { SqlDriver } from "@kantel/sql";
import type { MemoryIdentityOptions } from "./memory.ts";
import { createSqlAccess } from "./sql-access.ts";
import { createSqlApiKeys } from "./sql-api-keys.ts";
import { createSqlAudit } from "./sql-audit.ts";
import { createSqlInvites } from "./sql-invites.ts";
import { createSqlOrganisations } from "./sql-organisations.ts";
import { createSqlRoleGuard, createSqlRoles } from "./sql-roles.ts";
import { createSqlSignIn } from "./sql-sign-in.ts";
import { createSqlUserReads } from "./sql-user-reads.ts";
import { createSqlUsers } from "./sql-users.ts";

export { createSqlOtpStores, otpSchema } from "./otp-sql.ts";
export { identitySchema, migrateIdentity } from "./sql-schema.ts";

export interface SqlIdentityOptions extends MemoryIdentityOptions {
	readonly driver: SqlDriver;
}

/** The durable `IdentityDirectory`. Call `migrateIdentity(driver)` (or run `identitySchema`) once before using it. */
export function createSqlIdentity(options: SqlIdentityOptions): IdentityDirectory {
	const { driver } = options;
	const clock = options.clock ?? systemClock;
	const audit = options.audit;
	const workerOptions = { ...(audit === undefined ? {} : { audit }), clock };

	const emit = createSqlAudit(workerOptions);
	const access = createSqlAccess({ driver, clock });
	const guard = createSqlRoleGuard({ driver });
	const users = createSqlUserReads({ driver });
	const invites = createSqlInvites({ driver, clock, access, emit });
	const { requireRole, resolveRole, rolesIn } = access;

	return {
		...createSqlOrganisations({ driver, clock, access, users, emit }),
		...createSqlUsers({ driver, clock, workerOptions, access, guard, users, emit }),
		...createSqlRoles({ driver, clock, access, guard, users, emit }),
		...createSqlApiKeys({ driver, clock, workerOptions, access, emit }),
		...invites.methods,
		...createSqlSignIn({ driver, clock, workerOptions, access, users, invites, emit }),

		async roleOf(ctx, actor, organisationId, projectId) {
			await requireSystem(ctx, "identity.roleOf", { ...workerOptions, organisationId });
			return resolveRole(actor, organisationId, projectId);
		},

		async rolesOf(ctx, actor, organisationId, on) {
			await requireSystem(ctx, "identity.rolesOf", { ...workerOptions, organisationId });
			const projectIds = on.filter((projectId) => projectId !== undefined);
			return on.map(await rolesIn(actor, organisationId, projectIds));
		},

		async authorize(ctx, needed) {
			await requireRole(ctx.actor, ctx.organisationId, ctx.projectId, needed);
		},
	};
}
