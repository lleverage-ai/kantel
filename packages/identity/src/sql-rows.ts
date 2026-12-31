/**
 * The SQL identity directory's rows as its records, the columns and conditions its statements share, and the errors its
 * parts answer alike. Pure: it reads and writes nothing.
 */
import {
	type Actor,
	type ApiKey,
	externalSubjectOf,
	type Invite,
	KANTEL_SIGN_IN_ISSUERS,
	KantelError,
	type Organisation,
	type OrganisationId,
	type Principal,
	type Project,
	ROLES,
	type Role,
	type RoleBinding,
	type ServiceIdentity,
	type User,
} from "@kantel/contracts";
import { type SqlDialect, type SqlValue, sqlNumber, sqlOptionalString } from "@kantel/sql";
import { apiKeyPermissions } from "./index.ts";

/** The `scope` of an organisation-wide binding. Project IDs never take this value. */
export const ORGANISATION_SCOPE = "*";

/** The most a list answers at once. */
export const MAX_PAGE_LIMIT = 1000;

/** `column` is one of the strings in the JSON array bound as one parameter, so a list never meets D1's 100-parameter cap. */
export function inJsonList(dialect: SqlDialect, column: string): string {
	return dialect === "postgres"
		? `${column} IN (SELECT jsonb_array_elements_text(CAST(? AS jsonb)))`
		: `${column} IN (SELECT value FROM json_each(?))`;
}

/** Whether `error` is a not-null violation: Postgres's SQLSTATE 23502, or SQLite's (and D1's) message. */
export function isNotNullViolation(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { code, message } = error as { code?: unknown; message?: unknown };
	return code === "23502" || (typeof message === "string" && /NOT NULL constraint failed/i.test(message));
}

/** Whether `error` is a unique-constraint violation: Postgres's SQLSTATE 23505, or SQLite's (and D1's) message. */
export function isUniqueViolation(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { code, message } = error as { code?: unknown; message?: unknown };
	return code === "23505" || (typeof message === "string" && /UNIQUE constraint failed/i.test(message));
}

export type OrganisationRow = { id: unknown; name: unknown; created_at: unknown };
export type ProjectRow = { id: unknown; organisation_id: unknown; name: unknown; created_at: unknown };
export type UserRow = {
	id: unknown;
	name: unknown;
	email: unknown;
	external_subject: unknown;
	created_in_organisation_id: unknown;
	created_at: unknown;
};
export type ServiceRow = { id: unknown; organisation_id: unknown; name: unknown; created_at: unknown };
export type BindingRow = {
	organisation_id: unknown;
	principal_kind: unknown;
	principal_id: unknown;
	scope: unknown;
	role: unknown;
	granted_at: unknown;
	granted_by: unknown;
};
export type ApiKeyRow = {
	id: unknown;
	service_id: unknown;
	organisation_id: unknown;
	project_ids: unknown;
	role: unknown;
	prefix: unknown;
	created_at: unknown;
	expires_at: unknown;
	revoked_at: unknown;
	name: unknown;
	last_used_at: unknown;
	permissions: unknown;
	scope: unknown;
};
export type FoundRow = { found: unknown };
export type InviteRow = {
	id: unknown;
	organisation_id: unknown;
	email: unknown;
	role: unknown;
	invited_by: unknown;
	created_at: unknown;
	expires_at: unknown;
};

export const INVITE_COLUMNS = "id, organisation_id, email, role, invited_by, created_at, expires_at";
/** The condition on `identity_invites` for one still pending at the time bound as its one parameter. */
export const INVITE_PENDING = "accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?";

export function inviteOf(row: InviteRow): Invite {
	return Object.freeze({
		id: String(row.id),
		organisationId: String(row.organisation_id),
		email: String(row.email),
		role: String(row.role) as Role,
		invitedBy: JSON.parse(String(row.invited_by)) as Actor,
		createdAt: sqlNumber(row.created_at),
		expiresAt: sqlNumber(row.expires_at),
	});
}

export const PROJECT_COLUMNS = "p.id, p.organisation_id, p.name, p.created_at";
export const USER_COLUMNS = "id, name, email, external_subject, created_in_organisation_id, created_at";
/** `USER_COLUMNS` of `identity_users u`. */
export const USER_COLUMNS_OF_U = USER_COLUMNS.split(", ")
	.map((column) => `u.${column}`)
	.join(", ");
/**
 * `external_subject` is one of Kantel's own sign-ins' (`isKantelSignInSubject`): one `substr(external_subject, 1, ?) =
 * ?` per issuer, its prefix's length and the prefix following as parameters (`KANTEL_SUBJECT_PARAMS`).
 */
export const KANTEL_SUBJECT = `(${KANTEL_SIGN_IN_ISSUERS.map(() => "substr(external_subject, 1, ?) = ?").join(" OR ")})`;
export const KANTEL_SUBJECT_PARAMS: readonly SqlValue[] = KANTEL_SIGN_IN_ISSUERS.flatMap((issuer) => {
	const prefix = externalSubjectOf(issuer, "");
	return [prefix.length, prefix];
});
export const BINDING_COLUMNS = "organisation_id, principal_kind, principal_id, scope, role, granted_at, granted_by";
/** Every key column, with its details; follow with a `WHERE` on `k`. */
export const SELECT_KEYS =
	"SELECT k.id, k.service_id, k.organisation_id, k.project_ids, k.role, k.prefix, k.created_at, k.expires_at, k.revoked_at, d.name, d.last_used_at, kp.permissions, ks.scope FROM identity_api_keys k LEFT JOIN identity_api_key_details d ON d.key_id = k.id LEFT JOIN identity_api_key_permissions kp ON kp.key_id = k.id LEFT JOIN identity_api_key_scopes ks ON ks.key_id = k.id";

export interface StoredUser {
	readonly user: User;
	/** The organisation the creating call ran in; the user is visible there even before holding a role. */
	readonly createdInOrganisationId: OrganisationId;
}

const optionalNumber = (value: unknown): number | undefined =>
	value === null || value === undefined ? undefined : sqlNumber(value);

export function organisationOf(row: OrganisationRow): Organisation {
	return Object.freeze({ id: String(row.id), name: String(row.name), createdAt: sqlNumber(row.created_at) });
}

export function projectOf(row: ProjectRow): Project {
	return Object.freeze({
		id: String(row.id),
		organisationId: String(row.organisation_id),
		name: String(row.name),
		createdAt: sqlNumber(row.created_at),
	});
}

export function storedUserOf(row: UserRow): StoredUser {
	const email = sqlOptionalString(row.email);
	const externalSubject = sqlOptionalString(row.external_subject);
	const user: User = Object.freeze({
		id: String(row.id),
		name: String(row.name),
		...(email === undefined ? {} : { email }),
		...(externalSubject === undefined ? {} : { externalSubject }),
		createdAt: sqlNumber(row.created_at),
	});
	return { user, createdInOrganisationId: String(row.created_in_organisation_id) };
}

export function serviceOf(row: ServiceRow): ServiceIdentity {
	return Object.freeze({
		id: String(row.id),
		organisationId: String(row.organisation_id),
		name: String(row.name),
		createdAt: sqlNumber(row.created_at),
	});
}

export function bindingOf(row: BindingRow): RoleBinding {
	const scope = String(row.scope);
	const principalId = String(row.principal_id);
	const principal: Principal =
		String(row.principal_kind) === "user"
			? { kind: "user", userId: principalId }
			: { kind: "service", serviceId: principalId };
	return Object.freeze({
		organisationId: String(row.organisation_id),
		...(scope === ORGANISATION_SCOPE ? {} : { projectId: scope }),
		principal: Object.freeze(principal),
		role: String(row.role) as Role,
		grantedAt: sqlNumber(row.granted_at),
		grantedBy: JSON.parse(String(row.granted_by)) as Actor,
	});
}

export function apiKeyOf(row: ApiKeyRow): ApiKey {
	const expiresAt = optionalNumber(row.expires_at);
	const revokedAt = optionalNumber(row.revoked_at);
	const name = sqlOptionalString(row.name);
	const lastUsedAt = optionalNumber(row.last_used_at);
	const projectIds = (JSON.parse(String(row.project_ids)) as unknown[]).map(String);
	const stored = sqlOptionalString(row.permissions);
	const permissions = stored === undefined ? undefined : apiKeyPermissions(JSON.parse(stored));
	// Only `organisation` is ever written; any other value reads as the default, `projects`.
	const organisation = sqlOptionalString(row.scope) === "organisation";
	return Object.freeze({
		id: String(row.id),
		serviceId: String(row.service_id),
		organisationId: String(row.organisation_id),
		...(organisation ? { scope: "organisation" as const } : {}),
		projectIds: Object.freeze(projectIds),
		role: String(row.role) as Role,
		...(permissions === undefined ? {} : { permissions }),
		prefix: String(row.prefix),
		...(name === undefined ? {} : { name }),
		createdAt: sqlNumber(row.created_at),
		...(lastUsedAt === undefined ? {} : { lastUsedAt }),
		...(expiresAt === undefined ? {} : { expiresAt }),
		...(revokedAt === undefined ? {} : { revokedAt }),
	});
}

export const newId = (prefix: string): string => `${prefix}_${crypto.randomUUID()}`;

/** A principal as the binding columns: kind and ID. */
export const principalColumns = (principal: Principal): readonly [string, string] =>
	principal.kind === "user" ? ["user", principal.userId] : ["service", principal.serviceId];

export function principalOf(actor: Actor): Principal | undefined {
	if (actor.kind === "human") {
		return typeof actor.userId === "string" ? { kind: "user", userId: actor.userId } : undefined;
	}
	if (actor.kind === "service") {
		return typeof actor.serviceId === "string" ? { kind: "service", serviceId: actor.serviceId } : undefined;
	}
	return undefined;
}

export function requireName(name: unknown, what: string): string {
	if (typeof name !== "string" || name.trim() === "") throw new KantelError("invalid", `${what} needs a name`);
	return name;
}

export function requireRoleValue(role: unknown): Role {
	if (typeof role !== "string" || !ROLES.includes(role as Role)) throw new KantelError("invalid", "unknown role");
	return role as Role;
}

export const forbidden = (message: string): KantelError => new KantelError("forbidden", message);
export const notFound = (what: string): KantelError => new KantelError("not_found", `${what} not found`);

export const isTruthy = (value: unknown): boolean => value === true || value === 1 || value === "1" || value === "t";
