/**
 * Signing in to the SQL identity directory: whose a sign-in is, by its subject, by an email another of Kantel's own
 * sign-ins has, or by an invite, linked or made as it needs. It needs the driver, the clock, users, invites and the
 * audit, and keeps nothing.
 */
import {
	type Clock,
	type ExternalIdentity,
	externalSubjectOf,
	type IdentityDirectory,
	isKantelSignInIssuer,
	KantelError,
	kantelPrimarySubject,
	normaliseEmail,
	type OrganisationId,
	type RequireSystemOptions,
	type Role,
	requireSystem,
	roleSatisfies,
	type SignIn,
	type User,
} from "@kantel/contracts";
import { type SqlDriver, sqlNumber } from "@kantel/sql";
import { inviteeName } from "./index.ts";
import type { SqlAccess } from "./sql-access.ts";
import type { EmitAudit } from "./sql-audit.ts";
import type { SqlInvites } from "./sql-invites.ts";
import {
	forbidden,
	INVITE_PENDING,
	isTruthy,
	isUniqueViolation,
	KANTEL_SUBJECT,
	KANTEL_SUBJECT_PARAMS,
	newId,
	ORGANISATION_SCOPE,
	type StoredUser,
	storedUserOf,
	USER_COLUMNS,
	USER_COLUMNS_OF_U,
	type UserRow,
} from "./sql-rows.ts";
import type { SqlUserReads } from "./sql-user-reads.ts";

type SignInLookupRow = UserRow & {
	readonly created_org_exists: unknown;
	readonly binding_org_id: unknown;
	readonly binding_role: unknown;
	readonly binding_scope: unknown;
	readonly binding_org_exists: unknown;
};

export interface SqlSignInOptions {
	readonly driver: SqlDriver;
	readonly clock: Clock;
	/** What a refusal of a caller other than Kantel is told with (`requireSystem`). */
	readonly workerOptions: RequireSystemOptions;
	readonly access: Pick<SqlAccess, "exists">;
	readonly users: Pick<SqlUserReads, "userBySubject">;
	readonly invites: Pick<SqlInvites, "acceptInvite" | "pendingInvitesTo">;
	readonly emit: EmitAudit;
}

export type SqlSignIn = Pick<IdentityDirectory, "canSignIn" | "signIn">;

export function createSqlSignIn(options: SqlSignInOptions): SqlSignIn {
	const { driver, clock, workerOptions, emit } = options;
	const { exists } = options.access;
	const { userBySubject } = options.users;
	const { acceptInvite, pendingInvitesTo } = options.invites;

	/**
	 * Looks up a user by `externalSubject` together with their organisation memberships and organisation-wide admin
	 * status in a single SQL statement, avoiding a second D1 round trip on every warm signed-in request.
	 */
	async function signInLookup(externalSubject: string): Promise<
		| {
				readonly stored: StoredUser;
				readonly organisationIds: readonly OrganisationId[];
				readonly adminOrganisationIds: readonly OrganisationId[];
		  }
		| undefined
	> {
		const rows = await driver.query<SignInLookupRow>(
			`WITH matched AS (
				SELECT ${USER_COLUMNS} FROM identity_users WHERE external_subject = ?
				UNION ALL
				SELECT ${USER_COLUMNS_OF_U} FROM identity_user_subjects s JOIN identity_users u ON u.id = s.user_id
				WHERE s.external_subject = ?
			)
			SELECT
				m.id, m.name, m.email, m.external_subject, m.created_in_organisation_id, m.created_at,
				EXISTS(SELECT 1 FROM identity_organisations o WHERE o.id = m.created_in_organisation_id) AS created_org_exists,
				b.organisation_id AS binding_org_id,
				b.role AS binding_role,
				b.scope AS binding_scope,
				EXISTS(SELECT 1 FROM identity_organisations bo WHERE bo.id = b.organisation_id) AS binding_org_exists
			FROM matched m
			LEFT JOIN identity_role_bindings b
				ON b.principal_kind = 'user' AND b.principal_id = m.id
			ORDER BY b.seq`,
			[externalSubject, externalSubject],
		);
		const first = rows[0];
		if (first === undefined) return undefined;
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
			organisationIds: [...organisationIds],
			adminOrganisationIds: [...adminOrganisationIds],
		};
	}

	/**
	 * The one user who signs in with `email` (normalised) another of Kantel's own ways, or undefined when none or several
	 * do. Only for a sign-in of Kantel's own (`isKantelSignInIssuer`).
	 */
	async function kantelSignInByEmail(email: string): Promise<StoredUser | undefined> {
		const rows = await driver.query<UserRow>(
			`SELECT ${USER_COLUMNS} FROM identity_users WHERE email_normalised = ? AND ${KANTEL_SUBJECT} LIMIT 2`,
			[email, ...KANTEL_SUBJECT_PARAMS],
		);
		return rows.length === 1 && rows[0] !== undefined ? storedUserOf(rows[0]) : undefined;
	}

	/**
	 * Links `externalSubject` to `user` beside the subject they have, or, when a concurrent sign-in linked it first, finds
	 * whoever now holds it. Audits `identity.user.linked` once, from the sign-in that linked.
	 */
	async function linkAnother(
		user: StoredUser,
		externalSubject: string,
		issuer: string,
		options: { readonly audit?: boolean } = {},
	): Promise<StoredUser> {
		// Their own subject already: a first sign-in racing this one made them with it after this one's subject lookup.
		// Never recorded twice, or the subject would match two rows and `canSignIn` would count it ambiguous.
		if (user.user.externalSubject === externalSubject) return user;
		// Only while the user is there, in the same statement: a link and the user's deletion never pass each other (on
		// Postgres the user's row is held for it; the deletion removes the row before its subjects, so it waits for this
		// link and then removes it, or this one finds the user gone).
		let linked: readonly unknown[];
		try {
			linked = await driver.query(
				`INSERT INTO identity_user_subjects (external_subject, user_id, issuer, created_at)
				SELECT ?, id, ?, ? FROM identity_users WHERE id = ?${driver.dialect === "postgres" ? " FOR SHARE" : ""}
				RETURNING external_subject`,
				[externalSubject, issuer, clock.now(), user.user.id],
			);
		} catch (error) {
			const holder = await userBySubject(externalSubject).catch(() => undefined);
			if (holder !== undefined) return holder;
			throw error;
		}
		if (linked.length === 0) throw forbidden("no user matches this sign-in");
		// Not when the sign-in has just made or linked the user, which it audited.
		if (options.audit === false) return user;
		await emit(
			{ actor: { kind: "human", userId: user.user.id }, organisationId: user.createdInOrganisationId },
			"identity.user.linked",
			user.createdInOrganisationId,
			{ kind: "identity.user", id: user.user.id },
			{ issuer },
		);
		return user;
	}

	/**
	 * Links the one invited user an email matched to `externalSubject`, or, when a concurrent sign-in linked them first,
	 * finds whoever now holds the subject. Audits `identity.user.linked` once, from the sign-in that linked.
	 */
	async function linkInvited(only: StoredUser, externalSubject: string, issuer: string): Promise<StoredUser> {
		let linked: boolean;
		try {
			// Links only a user still unlinked; the UNIQUE subject refuses a second user taking this subject.
			const updated = await driver.query<{ id: unknown }>(
				"UPDATE identity_users SET external_subject = ? WHERE id = ? AND external_subject IS NULL RETURNING id",
				[externalSubject, only.user.id],
			);
			linked = updated.length > 0;
		} catch (error) {
			if (!isUniqueViolation(error) && (await userBySubject(externalSubject)) === undefined) throw error;
			linked = false;
		}
		if (!linked) {
			// A concurrent sign-in linked first. Whoever now holds this subject is this person; anyone else is not.
			const holder = await userBySubject(externalSubject);
			if (holder === undefined) throw forbidden("no user matches this sign-in");
			return holder;
		}
		const stored: StoredUser = { ...only, user: Object.freeze({ ...only.user, externalSubject }) };
		await emit(
			// The person signing in links themselves; the authenticator only carried their token.
			{ actor: { kind: "human", userId: stored.user.id }, organisationId: stored.createdInOrganisationId },
			"identity.user.linked",
			stored.createdInOrganisationId,
			{ kind: "identity.user", id: stored.user.id },
			{ issuer },
		);
		return stored;
	}

	/**
	 * A user for someone new an invite let in, linked to their sign-in and created in `organisationId`. When a concurrent
	 * sign-in of theirs made it first, the UNIQUE subject refuses this one and theirs is used. Audited as
	 * `identity.user.created` with the person as actor, by the sign-in that made it.
	 */
	async function joinByInvite(
		identity: ExternalIdentity,
		externalSubject: string,
		organisationId: OrganisationId,
	): Promise<StoredUser> {
		const email = String(identity.email).trim();
		const user: User = Object.freeze({
			id: newId("usr"),
			name: inviteeName(identity.name, email),
			email,
			externalSubject,
			createdAt: clock.now(),
		});
		try {
			await driver.query(
				`INSERT INTO identity_users (${USER_COLUMNS}, email_normalised) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				[user.id, user.name, email, externalSubject, organisationId, user.createdAt, normaliseEmail(email)],
			);
		} catch (error) {
			const holder = await userBySubject(externalSubject).catch(() => undefined);
			if (holder !== undefined) return holder;
			throw error;
		}
		await emit(
			{ actor: { kind: "human", userId: user.id }, organisationId },
			"identity.user.created",
			organisationId,
			{ kind: "identity.user", id: user.id },
			{},
		);
		return { user, createdInOrganisationId: organisationId };
	}

	return {
		async signIn(ctx, identity): Promise<SignIn> {
			await requireSystem(ctx, "identity.signIn", workerOptions);
			if (
				typeof identity?.issuer !== "string" ||
				identity.issuer === "" ||
				typeof identity.subject !== "string" ||
				identity.subject === ""
			) {
				throw new KantelError("invalid", "a sign-in needs an issuer and a subject");
			}
			const externalSubject = externalSubjectOf(identity.issuer, identity.subject);
			const email =
				identity.emailVerified === true && typeof identity.email === "string"
					? normaliseEmail(identity.email)
					: undefined;
			// Every pending invite to the verified email is accepted below, so it is one indexed read on each sign-in. It and
			// the user's read go out together: every API call signs in, and on D1 each read is a round trip (TASK-4486).
			// `external_subject` is UNIQUE, so at most one user matches.
			const [pending, looked] = await Promise.all([pendingInvitesTo(email), signInLookup(externalSubject)]);
			const found = looked?.stored;
			// A stored sign-in (`userId`) is its user's by its subject, or no one's: never linked, made or matched by email,
			// so one from before its user was deleted changes nothing for whoever has that email now.
			if (identity.userId !== undefined && found?.user.id !== identity.userId) {
				throw forbidden("no user matches this sign-in");
			}
			// Warm path: known user with no pending invites to accept — reuse memberships and admin status from the lookup.
			if (looked !== undefined && pending.length === 0) {
				return {
					user: looked.stored.user,
					organisationIds: looked.organisationIds,
					adminOrganisationIds: looked.adminOrganisationIds,
				};
			}
			let stored = found;
			// Someone who signs in with this email another of Kantel's ways (an email code, GitHub, Google) is this person.
			const signsInWithKantel =
				stored === undefined && email !== undefined && email !== "" && isKantelSignInIssuer(identity.issuer)
					? await kantelSignInByEmail(email)
					: undefined;
			if (signsInWithKantel !== undefined)
				stored = await linkAnother(signsInWithKantel, externalSubject, identity.issuer);
			if (stored === undefined) {
				// A user someone makes with one of Kantel's own sign-ins is made with the email code's subject, UNIQUE, so two
				// first sign-ins with one email (a code and GitHub, say) meet on it; the provider's is linked beside it below.
				const primary = kantelPrimarySubject(identity) ?? externalSubject;
				const invited =
					email === undefined || email === ""
						? []
						: await driver.query<UserRow>(
								`SELECT ${USER_COLUMNS} FROM identity_users WHERE external_subject IS NULL AND email_normalised = ? LIMIT 2`,
								[email],
							);
				const only = invited.length === 1 && invited[0] !== undefined ? storedUserOf(invited[0]) : undefined;
				// A concurrent first sign-in may have linked the invited user since the subject lookup, taking them out of
				// the unlinked candidates; whoever now holds this subject is this person. Ambiguity is still refused.
				if (only === undefined) {
					stored =
						(await userBySubject(externalSubject)) ??
						(primary === externalSubject ? undefined : await userBySubject(primary));
					const first = pending[0];
					if (stored === undefined && first !== undefined) {
						// Someone new, invited: a user of their own, in the first inviting organisation.
						stored = await joinByInvite(identity, primary, first.organisationId);
					}
					if (stored === undefined) throw forbidden("no user matches this sign-in");
				} else {
					stored = await linkInvited(only, primary, identity.issuer);
				}
				// Made or linked with the email code's subject (by this sign-in or one racing it): the provider's beside it.
				if (stored.user.externalSubject !== externalSubject) {
					stored = await linkAnother(stored, externalSubject, identity.issuer, { audit: false });
				}
			}
			const userId = stored.user.id;
			for (const invite of pending) await acceptInvite(invite, userId);
			const organisationIds = new Set<OrganisationId>();
			const adminOrganisationIds = new Set<OrganisationId>();
			// Both reads at once, as above; the organisation of creation still comes first in the answer.
			const [created, bound] = await Promise.all([
				exists("SELECT 1 AS found FROM identity_organisations WHERE id = ?", [stored.createdInOrganisationId]),
				driver.query<{ organisation_id: unknown; role: unknown; scope: unknown; org_exists: unknown }>(
					`SELECT b.organisation_id, b.role, b.scope,
						EXISTS(SELECT 1 FROM identity_organisations o WHERE o.id = b.organisation_id) AS org_exists
					FROM identity_role_bindings b
					WHERE b.principal_kind = ? AND b.principal_id = ?
					ORDER BY b.seq`,
					["user", userId],
				),
			]);
			if (created) organisationIds.add(stored.createdInOrganisationId);
			for (const row of bound) {
				const orgId = String(row.organisation_id);
				organisationIds.add(orgId);
				if (
					row.scope === ORGANISATION_SCOPE &&
					isTruthy(row.org_exists) &&
					typeof row.role === "string" &&
					roleSatisfies(row.role as Role, "admin")
				) {
					adminOrganisationIds.add(orgId);
				}
			}
			return {
				user: stored.user,
				organisationIds: [...organisationIds],
				adminOrganisationIds: [...adminOrganisationIds],
			};
		},

		async canSignIn(ctx, identity) {
			await requireSystem(ctx, "identity.canSignIn", workerOptions);
			const wellFormed =
				typeof identity?.issuer === "string" &&
				identity.issuer !== "" &&
				typeof identity.subject === "string" &&
				identity.subject !== "";
			const externalSubject = wellFormed ? externalSubjectOf(identity.issuer, identity.subject) : "";
			const email =
				wellFormed && identity.emailVerified === true && typeof identity.email === "string"
					? normaliseEmail(identity.email)
					: "";
			// The same statement whoever the identity names: both index lookups run every time, and the subject's match
			// wins over any number of unlinked users with the email, as it does in `signIn`.
			// Only one of Kantel's own sign-ins is matched by another's email.
			const kantelEmail = isKantelSignInIssuer(identity?.issuer) ? email : "";
			const [row] = await driver.query<{
				by_subject: unknown;
				by_link: unknown;
				by_kantel: unknown;
				invited: unknown;
				invites: unknown;
			}>(
				`SELECT
					(SELECT COUNT(*) FROM identity_users WHERE external_subject = ?) AS by_subject,
					(SELECT COUNT(*) FROM identity_user_subjects WHERE external_subject = ?) AS by_link,
					(SELECT COUNT(*) FROM (
						SELECT 1 AS one FROM identity_users
						WHERE email_normalised = ? AND email_normalised <> '' AND ${KANTEL_SUBJECT}
						LIMIT 2
					) AS kantel) AS by_kantel,
					(SELECT COUNT(*) FROM (
						SELECT 1 AS one FROM identity_users
						WHERE external_subject IS NULL AND email_normalised = ? AND email_normalised <> ''
						LIMIT 2
					) AS candidates) AS invited,
					(SELECT COUNT(*) FROM (
						SELECT 1 AS one FROM identity_invites
						WHERE email_normalised = ? AND email_normalised <> '' AND ${INVITE_PENDING}
						LIMIT 1
					) AS pending) AS invites`,
				[externalSubject, externalSubject, kantelEmail, ...KANTEL_SUBJECT_PARAMS, email, email, clock.now()],
			);
			if (!wellFormed || row === undefined) return false;
			const bySubject = sqlNumber(row.by_subject) + sqlNumber(row.by_link);
			if (bySubject > 0) return bySubject === 1;
			if (email === "") return false;
			if (sqlNumber(row.by_kantel) === 1) return true;
			return sqlNumber(row.invited) === 1 || sqlNumber(row.invites) > 0;
		},
	};
}
