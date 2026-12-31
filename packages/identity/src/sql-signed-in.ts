/**
 * A signed-in person with the organisations they may act in, in one statement: every call with a person's credentials
 * reads them, and on D1 a statement is a round trip. Found by a sign-in's subject (`sql-sign-in.ts`), or by the session
 * that names it, read in the same statement (`otp-sql.ts`).
 */
import { type OrganisationId, type Role, roleSatisfies, type SignIn } from "@kantel/contracts";
import {
	isTruthy,
	ORGANISATION_SCOPE,
	type StoredUser,
	storedUserOf,
	USER_COLUMNS,
	USER_COLUMNS_OF_U,
	type UserRow,
} from "./sql-rows.ts";

/** A row of `signedInSql`'s: the person, and one of the roles they hold. */
export type SignedInRow = UserRow & {
	readonly created_org_exists: unknown;
	readonly binding_org_id: unknown;
	readonly binding_role: unknown;
	readonly binding_scope: unknown;
	readonly binding_org_exists: unknown;
};

/** `matched`, for a `WITH`: the user whose subject `subject` (an expression, used twice) is, or who was linked to it. */
export const matchedUserSql = (subject: string): string => `matched AS (
	SELECT ${USER_COLUMNS} FROM identity_users WHERE external_subject = ${subject}
	UNION ALL
	SELECT ${USER_COLUMNS_OF_U} FROM identity_user_subjects s JOIN identity_users u ON u.id = s.user_id
	WHERE s.external_subject = ${subject}
)`;

/** The columns of a `SignedInRow`, of `SIGNED_IN_BINDINGS` joined to `matched m`. Its rows go in the order of `b.seq`. */
export const SIGNED_IN_COLUMNS = `m.id, m.name, m.email, m.external_subject, m.created_in_organisation_id, m.created_at,
	EXISTS(SELECT 1 FROM identity_organisations o WHERE o.id = m.created_in_organisation_id) AS created_org_exists,
	b.organisation_id AS binding_org_id,
	b.role AS binding_role,
	b.scope AS binding_scope,
	EXISTS(SELECT 1 FROM identity_organisations bo WHERE bo.id = b.organisation_id) AS binding_org_exists`;

export const SIGNED_IN_BINDINGS =
	"LEFT JOIN identity_role_bindings b ON b.principal_kind = 'user' AND b.principal_id = m.id";

/** The person `rows` are of, or undefined when no user matched. */
export function signedInOf(
	rows: readonly SignedInRow[],
): { readonly stored: StoredUser; readonly signIn: SignIn } | undefined {
	const first = rows[0];
	if (first === undefined || first.id === null) return undefined;
	const stored = storedUserOf(first);
	const organisationIds = new Set<OrganisationId>();
	const adminOrganisationIds = new Set<OrganisationId>();
	if (isTruthy(first.created_org_exists)) organisationIds.add(stored.createdInOrganisationId);
	for (const row of rows) {
		// One user at most has a subject, but no one is ever given another's roles.
		if (row.id !== first.id || row.binding_org_id === null || row.binding_org_id === undefined) continue;
		const orgId = String(row.binding_org_id);
		organisationIds.add(orgId);
		if (
			row.binding_scope === ORGANISATION_SCOPE &&
			isTruthy(row.binding_org_exists) &&
			typeof row.binding_role === "string" &&
			roleSatisfies(row.binding_role as Role, "admin")
		) {
			adminOrganisationIds.add(orgId);
		}
	}
	return {
		stored,
		signIn: {
			user: stored.user,
			organisationIds: [...organisationIds],
			adminOrganisationIds: [...adminOrganisationIds],
		},
	};
}
