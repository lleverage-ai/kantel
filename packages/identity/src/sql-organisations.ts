/**
 * Organisations in the SQL identity directory, with their projects, those projects' settings and their service
 * identities. It needs the driver, the clock, who may do what, users, and the audit, and keeps nothing.
 */
import {
	type CallContext,
	type Clock,
	type IdentityDirectory,
	KantelError,
	type Organisation,
	type Page,
	type PageRequest,
	type Project,
	type ProjectId,
	type ProjectSettings,
	type RoleBinding,
	type ServiceIdentity,
} from "@kantel/contracts";
import { type SqlDriver, type SqlValue, sql, sqlNumber } from "@kantel/sql";
import { changedProjectSettings, knownProjectSettings } from "./index.ts";
import type { SqlAccess } from "./sql-access.ts";
import { type EmitAudit, principalData } from "./sql-audit.ts";
import { bindingValues, INSERT_BINDING } from "./sql-roles.ts";
import {
	forbidden,
	MAX_PAGE_LIMIT,
	newId,
	notFound,
	type OrganisationRow,
	organisationOf,
	PROJECT_COLUMNS,
	type ProjectRow,
	projectOf,
	requireName,
} from "./sql-rows.ts";
import type { SqlUserReads } from "./sql-user-reads.ts";

const DEFAULT_PAGE_LIMIT = 100;

/** The advisory lock every Postgres project insert takes, so projects commit in `seq` order. */
const PROJECT_ORDER_LOCK = "SELECT pg_advisory_xact_lock(7316102019)";

export interface SqlOrganisationsOptions {
	readonly driver: SqlDriver;
	readonly clock: Clock;
	readonly access: Pick<
		SqlAccess,
		"keyMayCreateProjects" | "projectIn" | "requireMember" | "requireRole" | "resolveRole" | "visibleProjects"
	>;
	readonly users: Pick<SqlUserReads, "userById">;
	readonly emit: EmitAudit;
}

export type SqlOrganisations = Pick<
	IdentityDirectory,
	| "createOrganisation"
	| "createProject"
	| "createServiceIdentity"
	| "getOrganisation"
	| "getProject"
	| "listProjects"
	| "projectSettings"
	| "setProjectSettings"
>;

export function createSqlOrganisations(options: SqlOrganisationsOptions): SqlOrganisations {
	const { driver, clock, emit } = options;
	const { keyMayCreateProjects, projectIn, requireMember, requireRole, resolveRole, visibleProjects } = options.access;
	const { userById } = options.users;

	/** A project's settings as kept, keeping only the ones Kantel knows: a row it can't read is no settings. */
	async function projectSettingsOf(projectId: ProjectId): Promise<ProjectSettings> {
		const [row] = await driver.query<{ settings: unknown }>(
			"SELECT settings FROM identity_project_settings WHERE project_id = ?",
			[projectId],
		);
		if (row === undefined || typeof row.settings !== "string") return {};
		try {
			return knownProjectSettings(JSON.parse(row.settings));
		} catch {
			return {};
		}
	}

	/** The project, when the caller holds a role on it; else `not_found`, as `getProject` answers. */
	async function visibleProject(ctx: CallContext, projectId: ProjectId): Promise<void> {
		await projectIn(ctx.organisationId, projectId);
		if ((await resolveRole(ctx.actor, ctx.organisationId, projectId)) === undefined) throw notFound("project");
	}

	return {
		async createOrganisation(ctx, input) {
			if (ctx.actor.kind !== "system") throw forbidden("only a system actor may create an organisation");
			const name = requireName(input.name, "an organisation");
			if (input.admin.kind === "service") {
				throw new KantelError("invalid", "a service identity belongs to one organisation and cannot found another");
			}
			if ((await userById(input.admin.userId)) === undefined) throw notFound("user");
			const now = clock.now();
			const organisation: Organisation = Object.freeze({ id: newId("org"), name, createdAt: now });
			const binding: RoleBinding = Object.freeze({
				organisationId: organisation.id,
				principal: Object.freeze({ kind: "user", userId: input.admin.userId }),
				role: "admin",
				grantedAt: now,
				grantedBy: ctx.actor,
			});
			// The organisation and its first admin commit together.
			await driver.batch([
				sql("INSERT INTO identity_organisations (id, name, created_at) VALUES (?, ?, ?)", organisation.id, name, now),
				{ sql: INSERT_BINDING, params: bindingValues(binding) },
			]);
			await emit(
				ctx,
				"identity.organisation.created",
				organisation.id,
				{ kind: "identity.organisation", id: organisation.id },
				{ name },
			);
			await emit(
				ctx,
				"identity.role.granted",
				organisation.id,
				{ kind: "identity.organisation", id: organisation.id },
				{ principal: principalData(binding.principal), role: binding.role },
			);
			return organisation;
		},

		async getOrganisation(ctx, id) {
			await requireMember(ctx);
			if (typeof id !== "string" || id !== ctx.organisationId) throw notFound("organisation");
			const [row] = await driver.query<OrganisationRow>(
				"SELECT id, name, created_at FROM identity_organisations WHERE id = ?",
				[id],
			);
			if (row === undefined) throw notFound("organisation");
			return organisationOf(row);
		},

		async createProject(ctx, input) {
			if (!(await keyMayCreateProjects(ctx.actor, ctx.organisationId))) {
				await requireRole(ctx.actor, ctx.organisationId, undefined, "admin");
			}
			const name = requireName(input.name, "a project");
			const project: Project = Object.freeze({
				id: newId("prj"),
				organisationId: ctx.organisationId,
				name,
				createdAt: clock.now(),
			});
			const insert = {
				sql: "INSERT INTO identity_projects (id, organisation_id, name, created_at) VALUES (?, ?, ?, ?)",
				params: [project.id, project.organisationId, name, project.createdAt],
			};
			// On Postgres the lock makes projects commit in `seq` order, so a reader paging by cursor never skips one that
			// commits late. SQLite and D1 run one write at a time anyway.
			await driver.batch(driver.dialect === "postgres" ? [{ sql: PROJECT_ORDER_LOCK }, insert] : [insert]);
			await emit(
				ctx,
				"identity.project.created",
				project.organisationId,
				{ kind: "identity.project", id: project.id },
				{ name },
				project.id,
			);
			return project;
		},

		async getProject(ctx, id) {
			await requireMember(ctx);
			const project = await projectIn(ctx.organisationId, id);
			if ((await resolveRole(ctx.actor, ctx.organisationId, id)) === undefined) throw notFound("project");
			return project;
		},

		async listProjects(ctx, page?: PageRequest): Promise<Page<Project>> {
			const limit = page?.limit ?? DEFAULT_PAGE_LIMIT;
			if (!Number.isInteger(limit) || limit < 1) throw new KantelError("invalid", "limit must be a positive integer");
			const capped = Math.min(limit, MAX_PAGE_LIMIT);
			const visible = await visibleProjects(ctx.actor, ctx.organisationId);
			if (visible === undefined) {
				if (page?.cursor !== undefined) throw new KantelError("invalid", "unknown cursor");
				return { items: [] };
			}
			const where = [visible.where];
			const params: SqlValue[] = [...visible.params];
			if (page?.cursor !== undefined) {
				// The cursor is the last project of the previous page, which must still be one the actor sees.
				const [row] = await driver.query<{ seq: unknown }>(
					`SELECT p.seq FROM identity_projects p WHERE ${visible.where} AND p.id = ?`,
					[...visible.params, String(page.cursor)],
				);
				if (row === undefined) throw new KantelError("invalid", "unknown cursor");
				where.push("p.seq > ?");
				params.push(sqlNumber(row.seq));
			}
			const rows = await driver.query<ProjectRow>(
				`SELECT ${PROJECT_COLUMNS} FROM identity_projects p WHERE ${where.join(" AND ")} ORDER BY p.seq LIMIT ?`,
				[...params, capped + 1],
			);
			const items = rows.slice(0, capped).map(projectOf);
			const last = items.at(-1);
			return rows.length > capped && last !== undefined ? { items, nextCursor: last.id } : { items };
		},

		async createServiceIdentity(ctx, input) {
			await requireRole(ctx.actor, ctx.organisationId, undefined, "admin");
			const name = requireName(input.name, "a service identity");
			const service: ServiceIdentity = Object.freeze({
				id: newId("svc"),
				organisationId: ctx.organisationId,
				name,
				createdAt: clock.now(),
			});
			await driver.query("INSERT INTO identity_services (id, organisation_id, name, created_at) VALUES (?, ?, ?, ?)", [
				service.id,
				service.organisationId,
				name,
				service.createdAt,
			]);
			await emit(
				ctx,
				"identity.service.created",
				ctx.organisationId,
				{ kind: "identity.service", id: service.id },
				{ name },
			);
			return service;
		},

		async projectSettings(ctx, projectId) {
			await visibleProject(ctx, projectId);
			return projectSettingsOf(projectId);
		},

		async setProjectSettings(ctx, projectId, change) {
			await visibleProject(ctx, projectId);
			await requireRole(ctx.actor, ctx.organisationId, projectId, "admin");
			const next = changedProjectSettings(await projectSettingsOf(projectId), change);
			await driver.query(
				`INSERT INTO identity_project_settings (project_id, settings, updated_at) VALUES (?, ?, ?)
				 ON CONFLICT (project_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at`,
				[projectId, JSON.stringify(next), clock.now()],
			);
			return next;
		},
	};
}
