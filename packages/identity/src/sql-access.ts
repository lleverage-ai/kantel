/**
 * Who may do what in the SQL identity directory: the role an actor holds, by binding or by key, and the records that
 * decides on (a key, a project or service of the organisation). It needs the driver and the clock, which a key's life is
 * judged by, and keeps nothing.
 */
import {
	type Actor,
	type ApiKey,
	type CallContext,
	type Clock,
	type OrganisationId,
	type Principal,
	type Project,
	type ProjectId,
	ROLES,
	type Role,
	roleSatisfies,
	type ServiceId,
	type ServiceIdentity,
} from "@kantel/contracts";
import type { SqlDriver, SqlValue } from "@kantel/sql";
import { scopeOfKey, strongestRole } from "./index.ts";
import {
	type ApiKeyRow,
	apiKeyOf,
	type FoundRow,
	forbidden,
	inJsonList,
	notFound,
	ORGANISATION_SCOPE,
	PROJECT_COLUMNS,
	type ProjectRow,
	principalColumns,
	principalOf,
	projectOf,
	SELECT_KEYS,
	type ServiceRow,
	serviceOf,
} from "./sql-rows.ts";

export interface SqlAccess {
	/** Whether a query finds any row. */
	exists(text: string, params: readonly SqlValue[]): Promise<boolean>;
	/** Whether a key is neither revoked nor expired. */
	keyIsLive(key: ApiKey): boolean;
	keyById(keyId: unknown): Promise<ApiKey | undefined>;
	/** Whether the organisation exists, and (when given) the project exists in it. */
	scopeExists(organisationId: OrganisationId, projectId: ProjectId | undefined): Promise<boolean>;
	/** Whether `principal` holds any binding in the organisation. */
	holdsBindingIn(organisationId: OrganisationId, principal: Principal): Promise<boolean>;
	/** The organisation's project; `not_found` for any other. */
	projectIn(organisationId: OrganisationId, projectId: ProjectId): Promise<Project>;
	/** The organisation's service identity; `not_found` for any other. */
	serviceIn(organisationId: OrganisationId, serviceId: ServiceId): Promise<ServiceIdentity>;
	/** The strongest role `actor` holds on `projectId`, or on the organisation as a whole when it is absent. */
	resolveRole(actor: Actor, organisationId: OrganisationId, projectId?: ProjectId): Promise<Role | undefined>;
	/**
	 * What `actor` holds in the organisation, read in one statement: on it as a whole (`undefined`), and on each of
	 * `projectIds` that is in it. For the one call it is read for, never kept: a role or key may be gone by the next.
	 */
	rolesIn(
		actor: Actor,
		organisationId: OrganisationId,
		projectIds: readonly ProjectId[],
	): Promise<(projectId: ProjectId | undefined) => Role | undefined>;
	/** Refuses an actor without `needed` there. */
	requireRole(
		actor: Actor,
		organisationId: OrganisationId,
		projectId: ProjectId | undefined,
		needed: Role,
	): Promise<void>;
	/** `requireRole` for each of `on`, in their order, read at once: a project, or the organisation as a whole (`undefined`). */
	requireRoles(
		actor: Actor,
		organisationId: OrganisationId,
		on: readonly (ProjectId | undefined)[],
		needed: Role,
	): Promise<void>;
	/** Refuses a caller that holds no role in its organisation. */
	requireMember(ctx: CallContext): Promise<void>;
	/** Whether `actor` calls with a live organisation key of `organisationId` that carries `create_projects`. */
	keyMayCreateProjects(actor: Actor, organisationId: OrganisationId): Promise<boolean>;
	/** The condition for the organisation's projects `actor` holds a role on; undefined when it holds none. */
	visibleProjects(
		actor: Actor,
		organisationId: OrganisationId,
	): Promise<{ readonly where: string; readonly params: readonly SqlValue[] } | undefined>;
}

export function createSqlAccess({ driver, clock }: { readonly driver: SqlDriver; readonly clock: Clock }): SqlAccess {
	const keyIsLive = (key: ApiKey): boolean =>
		key.revokedAt === undefined && (key.expiresAt === undefined || clock.now() < key.expiresAt);

	async function exists(text: string, params: readonly SqlValue[]): Promise<boolean> {
		return (await driver.query<FoundRow>(text, params)).length > 0;
	}

	async function keyById(keyId: unknown): Promise<ApiKey | undefined> {
		if (typeof keyId !== "string") return undefined;
		const [row] = await driver.query<ApiKeyRow>(`${SELECT_KEYS} WHERE k.id = ?`, [keyId]);
		return row === undefined ? undefined : apiKeyOf(row);
	}

	/** Whether the organisation exists, and (when given) the project exists in it. */
	async function scopeExists(organisationId: OrganisationId, projectId: ProjectId | undefined): Promise<boolean> {
		if (typeof organisationId !== "string") return false;
		if (projectId === undefined) {
			return exists("SELECT 1 AS found FROM identity_organisations WHERE id = ?", [organisationId]);
		}
		if (typeof projectId !== "string") return false;
		return exists(
			"SELECT 1 AS found FROM identity_projects p JOIN identity_organisations o ON o.id = p.organisation_id WHERE p.id = ? AND p.organisation_id = ?",
			[projectId, organisationId],
		);
	}

	/** Whether `principal` holds any binding in the organisation. */
	async function holdsBindingIn(organisationId: OrganisationId, principal: Principal): Promise<boolean> {
		const [kind, id] = principalColumns(principal);
		return exists(
			"SELECT 1 AS found FROM identity_role_bindings WHERE organisation_id = ? AND principal_kind = ? AND principal_id = ? LIMIT 1",
			[organisationId, kind, id],
		);
	}

	async function projectIn(organisationId: OrganisationId, projectId: ProjectId): Promise<Project> {
		if (typeof projectId !== "string") throw notFound("project");
		const [row] = await driver.query<ProjectRow>(`SELECT ${PROJECT_COLUMNS} FROM identity_projects p WHERE p.id = ?`, [
			projectId,
		]);
		if (row === undefined || String(row.organisation_id) !== organisationId) throw notFound("project");
		return projectOf(row);
	}

	async function serviceIn(organisationId: OrganisationId, serviceId: ServiceId): Promise<ServiceIdentity> {
		if (typeof serviceId !== "string") throw notFound("service identity");
		const [row] = await driver.query<ServiceRow>(
			"SELECT id, organisation_id, name, created_at FROM identity_services WHERE id = ?",
			[serviceId],
		);
		if (row === undefined || String(row.organisation_id) !== organisationId) throw notFound("service identity");
		return serviceOf(row);
	}

	/** Those of a JSON list of project IDs that are in an organisation, as one. Its parameters: the organisation, the list. */
	const projectsThere = `(SELECT ${
		driver.dialect === "postgres" ? "CAST(json_agg(p.id) AS text)" : "json_group_array(p.id)"
	} FROM identity_projects p WHERE p.organisation_id = ? AND ${inJsonList(driver.dialect, "p.id")})`;
	const ORGANISATION_THERE = "EXISTS (SELECT 1 FROM identity_organisations o WHERE o.id = ?)";

	const rolesIn: SqlAccess["rolesIn"] = async (actor, organisationId, projectIds) => {
		const none = () => undefined;
		if (actor.kind === "system") return () => "admin";
		if (actor.kind === "agent" || typeof organisationId !== "string") return none;
		const asked = [organisationId, JSON.stringify(projectIds.filter((id) => typeof id === "string"))];
		/** Whether what holds over the whole organisation, or is asked of it, may be said of `projectId`. */
		const thereOf = (row: { readonly there: unknown }) => {
			const there = new Set<unknown>(row.there == null ? [] : JSON.parse(String(row.there)));
			return (projectId: ProjectId | undefined) => projectId === undefined || there.has(projectId);
		};
		if (actor.kind === "service" && actor.keyId !== undefined) {
			if (typeof actor.keyId !== "string") return none;
			const [row] = await driver.query<ApiKeyRow & { readonly there: unknown }>(
				`SELECT held.*, ${projectsThere} AS there FROM (${SELECT_KEYS} WHERE k.id = ?) AS held WHERE ${ORGANISATION_THERE}`,
				[...asked, actor.keyId, organisationId],
			);
			if (row === undefined) return none;
			const key = apiKeyOf(row);
			if (key.serviceId !== actor.serviceId || key.organisationId !== organisationId || !keyIsLive(key)) return none;
			const isThere = thereOf(row);
			// An organisation key's role is an organisation-wide binding: on the organisation and each of its projects.
			const everywhere = scopeOfKey(key) === "organisation";
			return (projectId) =>
				isThere(projectId) && (everywhere || (projectId !== undefined && key.projectIds.includes(projectId)))
					? key.role
					: undefined;
		}
		const principal = principalOf(actor);
		if (principal === undefined) return none;
		const rows = await driver.query<{ scope: unknown; role: unknown; there: unknown }>(
			`SELECT b.scope, b.role, ${projectsThere} AS there FROM identity_role_bindings b WHERE b.organisation_id = ? AND b.principal_kind = ? AND b.principal_id = ? AND ${ORGANISATION_THERE}`,
			[...asked, organisationId, ...principalColumns(principal), organisationId],
		);
		if (rows[0] === undefined) return none;
		const isThere = thereOf(rows[0]);
		const held = rows.filter((row) => ROLES.includes(String(row.role) as Role));
		return (projectId) => {
			if (!isThere(projectId)) return undefined;
			const on = held.filter(({ scope }) => scope === ORGANISATION_SCOPE || scope === projectId);
			return strongestRole(on.map(({ role }) => String(role) as Role));
		};
	};

	const resolveRole: SqlAccess["resolveRole"] = async (actor, organisationId, projectId) =>
		(await rolesIn(actor, organisationId, projectId === undefined ? [] : [projectId]))(projectId);

	const requireRoles: SqlAccess["requireRoles"] = async (actor, organisationId, on, needed) => {
		if (actor.kind === "agent") throw forbidden("identity never authorises an agent; the runtime does, by session");
		const roleOn = await rolesIn(
			actor,
			organisationId,
			on.filter((projectId) => projectId !== undefined),
		);
		for (const projectId of on) {
			const held = roleOn(projectId);
			if (held === undefined || !roleSatisfies(held, needed)) {
				throw forbidden(`needs ${needed} on the ${projectId === undefined ? "organisation" : "project"}`);
			}
		}
	};

	const requireRole: SqlAccess["requireRole"] = (actor, organisationId, projectId, needed) =>
		requireRoles(actor, organisationId, [projectId], needed);

	/** Whether `actor` holds any role in the organisation: a binding anywhere in it, or a live key into it. */
	async function isMember(actor: Actor, organisationId: OrganisationId): Promise<boolean> {
		if (actor.kind === "system") return true;
		if (actor.kind === "agent") return false;
		if (actor.kind === "service" && actor.keyId !== undefined) {
			const key = await keyById(actor.keyId);
			return (
				key !== undefined &&
				key.serviceId === actor.serviceId &&
				key.organisationId === organisationId &&
				keyIsLive(key)
			);
		}
		const principal = principalOf(actor);
		if (principal === undefined || typeof organisationId !== "string") return false;
		return holdsBindingIn(organisationId, principal);
	}

	async function requireMember(ctx: CallContext): Promise<void> {
		if (!(await isMember(ctx.actor, ctx.organisationId))) {
			throw forbidden("the actor holds no role in this organisation");
		}
	}

	/** Whether `actor` calls with a live organisation key of `organisationId` that carries `create_projects`. */
	async function keyMayCreateProjects(actor: Actor, organisationId: OrganisationId): Promise<boolean> {
		if (actor.kind !== "service" || typeof actor.keyId !== "string" || typeof organisationId !== "string") return false;
		const [row] = await driver.query<ApiKeyRow>(`${SELECT_KEYS} WHERE k.id = ? AND ${ORGANISATION_THERE}`, [
			actor.keyId,
			organisationId,
		]);
		if (row === undefined) return false;
		const key = apiKeyOf(row);
		return (
			key.serviceId === actor.serviceId &&
			key.organisationId === organisationId &&
			keyIsLive(key) &&
			scopeOfKey(key) === "organisation" &&
			(key.permissions ?? []).includes("create_projects")
		);
	}

	/**
	 * The `WHERE` condition (on `identity_projects p`) for the projects of the organisation `actor` holds a role on, or
	 * undefined when it holds none.
	 */
	async function visibleProjects(
		actor: Actor,
		organisationId: OrganisationId,
	): Promise<{ readonly where: string; readonly params: readonly SqlValue[] } | undefined> {
		if (typeof organisationId !== "string") return undefined;
		if (actor.kind === "system") return { where: "p.organisation_id = ?", params: [organisationId] };
		if (actor.kind === "agent") return undefined;
		if (actor.kind === "service" && actor.keyId !== undefined) {
			const key = await keyById(actor.keyId);
			if (
				key === undefined ||
				key.serviceId !== actor.serviceId ||
				key.organisationId !== organisationId ||
				!keyIsLive(key)
			) {
				return undefined;
			}
			if (scopeOfKey(key) === "organisation") return { where: "p.organisation_id = ?", params: [organisationId] };
			return {
				where: `p.organisation_id = ? AND ${inJsonList(driver.dialect, "p.id")}`,
				params: [organisationId, JSON.stringify(key.projectIds)],
			};
		}
		const principal = principalOf(actor);
		if (principal === undefined) return undefined;
		const [kind, id] = principalColumns(principal);
		return {
			where: `p.organisation_id = ? AND (
				EXISTS (SELECT 1 FROM identity_role_bindings b WHERE b.organisation_id = ? AND b.principal_kind = ? AND b.principal_id = ? AND b.scope = ?)
				OR p.id IN (SELECT b.scope FROM identity_role_bindings b WHERE b.organisation_id = ? AND b.principal_kind = ? AND b.principal_id = ? AND b.scope <> ?)
			)`,
			params: [
				organisationId,
				organisationId,
				kind,
				id,
				ORGANISATION_SCOPE,
				organisationId,
				kind,
				id,
				ORGANISATION_SCOPE,
			],
		};
	}

	return {
		exists,
		keyIsLive,
		keyById,
		scopeExists,
		holdsBindingIn,
		projectIn,
		serviceIn,
		resolveRole,
		rolesIn,
		requireRole,
		requireRoles,
		requireMember,
		keyMayCreateProjects,
		visibleProjects,
	};
}
