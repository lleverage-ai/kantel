/**
 * Role bindings in the SQL identity directory: granted, revoked and listed, each change only while no other role in the
 * organisation changed since the caller's own was checked. It needs the driver, the clock, who may do what, users, and
 * the audit, and keeps nothing.
 */
import {
	type Clock,
	type IdentityDirectory,
	KantelError,
	type OrganisationId,
	type Principal,
	type RoleBinding,
} from "@kantel/contracts";
import { type SqlDriver, type SqlStatement, type SqlValue, sql } from "@kantel/sql";
import type { SqlAccess } from "./sql-access.ts";
import { type EmitAudit, principalData } from "./sql-audit.ts";
import {
	BINDING_COLUMNS,
	type BindingRow,
	bindingOf,
	isNotNullViolation,
	notFound,
	ORGANISATION_SCOPE,
	principalColumns,
	requireRoleValue,
} from "./sql-rows.ts";
import type { SqlUserReads } from "./sql-user-reads.ts";

export const INSERT_BINDING = `INSERT INTO identity_role_bindings (${BINDING_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (organisation_id, principal_kind, principal_id, scope)
		DO UPDATE SET role = excluded.role, granted_at = excluded.granted_at, granted_by = excluded.granted_by`;

export const bindingValues = (binding: RoleBinding): SqlValue[] => {
	const [kind, id] = principalColumns(binding.principal);
	return [
		binding.organisationId,
		kind,
		id,
		binding.projectId ?? ORGANISATION_SCOPE,
		binding.role,
		binding.grantedAt,
		JSON.stringify(binding.grantedBy),
	];
};

export interface SqlRoleGuard {
	/** The organisation's roles version, read before a grant or revocation checks the caller's own role. */
	rolesVersion(organisationId: OrganisationId): Promise<string>;
	/** Runs `statements` only if no role in the organisation changed since `seen` was read; else `conflict`. */
	guardedRoleChange(organisationId: OrganisationId, seen: string, statements: readonly SqlStatement[]): Promise<void>;
}

export function createSqlRoleGuard({ driver }: { readonly driver: SqlDriver }): SqlRoleGuard {
	/** The organisation's roles version, read before a grant or revocation checks the caller's own role. */
	async function rolesVersion(organisationId: OrganisationId): Promise<string> {
		const [row] = await driver.query<{ roles_version: unknown }>(
			"SELECT roles_version FROM identity_organisations WHERE id = ?",
			[organisationId],
		);
		return row === undefined ? "" : String(row.roles_version);
	}

	/**
	 * Runs a grant's or revocation's `statements` only if no role in the organisation changed since `seen` was read,
	 * which was before the caller's own role was checked. Without it, a grant checked just before the caller's binding
	 * was revoked could land after the revocation and bring the binding back. With no interactive transactions, the
	 * check is in the batch: the version moves from `seen` to a new one, and a NULL insert into `identity_role_guard`
	 * fails the whole batch when it did not move (on Postgres the update waits for a concurrent change's row lock, then
	 * checks again).
	 */
	async function guardedRoleChange(
		organisationId: OrganisationId,
		seen: string,
		statements: readonly SqlStatement[],
	): Promise<void> {
		const next = crypto.randomUUID();
		try {
			await driver.batch([
				sql(
					"UPDATE identity_organisations SET roles_version = ? WHERE id = ? AND roles_version = ?",
					next,
					organisationId,
					seen,
				),
				sql(
					"INSERT INTO identity_role_guard (version) VALUES ((SELECT roles_version FROM identity_organisations WHERE id = ? AND roles_version = ?))",
					organisationId,
					next,
				),
				sql("DELETE FROM identity_role_guard WHERE version = ?", next),
				...statements,
			]);
		} catch (error) {
			if (isNotNullViolation(error)) {
				throw new KantelError("conflict", "Roles in this organisation changed during the call; try again");
			}
			throw error;
		}
	}

	return { rolesVersion, guardedRoleChange };
}

export interface SqlRolesOptions {
	readonly driver: SqlDriver;
	readonly clock: Clock;
	readonly access: Pick<SqlAccess, "projectIn" | "requireRole" | "serviceIn">;
	readonly guard: SqlRoleGuard;
	readonly users: Pick<SqlUserReads, "userById">;
	readonly emit: EmitAudit;
}

export type SqlRoles = Pick<IdentityDirectory, "grantRole" | "listRoleBindings" | "revokeRole">;

export function createSqlRoles({ driver, clock, access, guard, users, emit }: SqlRolesOptions): SqlRoles {
	const { projectIn, requireRole, serviceIn } = access;
	const { guardedRoleChange, rolesVersion } = guard;
	const { userById } = users;

	return {
		async grantRole(ctx, input) {
			const role = requireRoleValue(input.role);
			if (input.projectId !== undefined) await projectIn(ctx.organisationId, input.projectId);
			const seen = await rolesVersion(ctx.organisationId);
			await requireRole(ctx.actor, ctx.organisationId, input.projectId, "admin");
			let principal: Principal;
			if (input.principal.kind === "user") {
				if ((await userById(input.principal.userId)) === undefined) throw notFound("user");
				principal = Object.freeze({ kind: "user", userId: input.principal.userId });
			} else {
				await serviceIn(ctx.organisationId, input.principal.serviceId);
				principal = Object.freeze({ kind: "service", serviceId: input.principal.serviceId });
			}
			const binding: RoleBinding = Object.freeze({
				organisationId: ctx.organisationId,
				...(input.projectId === undefined ? {} : { projectId: input.projectId }),
				principal,
				role,
				grantedAt: clock.now(),
				grantedBy: ctx.actor,
			});
			// One statement: a binding for the same principal and scope is replaced, never duplicated.
			await guardedRoleChange(ctx.organisationId, seen, [{ sql: INSERT_BINDING, params: bindingValues(binding) }]);
			await emit(
				ctx,
				"identity.role.granted",
				ctx.organisationId,
				input.projectId === undefined
					? { kind: "identity.organisation", id: ctx.organisationId }
					: { kind: "identity.project", id: input.projectId },
				{ principal: principalData(binding.principal), role },
				input.projectId,
			);
			return binding;
		},

		async revokeRole(ctx, input) {
			if (input.projectId !== undefined) await projectIn(ctx.organisationId, input.projectId);
			const seen = await rolesVersion(ctx.organisationId);
			await requireRole(ctx.actor, ctx.organisationId, input.projectId, "admin");
			const [kind, id] = principalColumns(input.principal);
			if (typeof id !== "string") throw notFound("role binding");
			const key: SqlValue[] = [ctx.organisationId, kind, id, input.projectId ?? ORGANISATION_SCOPE];
			const [removed] = await driver.query<BindingRow>(
				`SELECT ${BINDING_COLUMNS} FROM identity_role_bindings WHERE organisation_id = ? AND principal_kind = ? AND principal_id = ? AND scope = ?`,
				key,
			);
			if (removed === undefined) throw notFound("role binding");
			// The guard fails the delete if any role changed since `seen`, so the binding read above is the one removed.
			await guardedRoleChange(ctx.organisationId, seen, [
				{
					sql: "DELETE FROM identity_role_bindings WHERE organisation_id = ? AND principal_kind = ? AND principal_id = ? AND scope = ?",
					params: key,
				},
			]);
			const binding = bindingOf(removed);
			await emit(
				ctx,
				"identity.role.revoked",
				ctx.organisationId,
				input.projectId === undefined
					? { kind: "identity.organisation", id: ctx.organisationId }
					: { kind: "identity.project", id: input.projectId },
				{ principal: principalData(binding.principal), role: binding.role },
				input.projectId,
			);
		},

		async listRoleBindings(ctx, input) {
			const projectId = input?.projectId;
			if (projectId !== undefined) await projectIn(ctx.organisationId, projectId);
			await requireRole(ctx.actor, ctx.organisationId, projectId, "viewer");
			const rows =
				projectId === undefined
					? await driver.query<BindingRow>(
							`SELECT ${BINDING_COLUMNS} FROM identity_role_bindings WHERE organisation_id = ? ORDER BY seq`,
							[ctx.organisationId],
						)
					: await driver.query<BindingRow>(
							`SELECT ${BINDING_COLUMNS} FROM identity_role_bindings WHERE organisation_id = ? AND scope = ? ORDER BY seq`,
							[ctx.organisationId, projectId],
						);
			return rows.map(bindingOf);
		},
	};
}
