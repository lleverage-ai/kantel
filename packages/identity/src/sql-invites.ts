/**
 * Invites in the SQL identity directory: made, listed, revoked, and accepted by the sign-in they were for
 * (`sql-sign-in.ts`). It needs the driver, the clock, who may do what, and the audit, and keeps nothing.
 */
import {
	type CallContext,
	type Clock,
	type IdentityDirectory,
	INVITE_TTL_MILLISECONDS,
	type Invite,
	KantelError,
	normaliseEmail,
	type Principal,
	type UserId,
} from "@kantel/contracts";
import { type SqlDriver, sql } from "@kantel/sql";
import { inviteEmail, inviteRole } from "./index.ts";
import type { SqlAccess } from "./sql-access.ts";
import { type EmitAudit, principalData } from "./sql-audit.ts";
import {
	BINDING_COLUMNS,
	INVITE_COLUMNS,
	INVITE_PENDING,
	type InviteRow,
	inviteOf,
	MAX_PAGE_LIMIT,
	newId,
	notFound,
	ORGANISATION_SCOPE,
} from "./sql-rows.ts";

export interface SqlInvitesOptions {
	readonly driver: SqlDriver;
	readonly clock: Clock;
	readonly access: Pick<SqlAccess, "exists" | "holdsBindingIn" | "requireRole" | "scopeExists">;
	readonly emit: EmitAudit;
}

export interface SqlInvites {
	/** The pending invites to a normalised email, oldest first. */
	pendingInvitesTo(email: string | undefined): Promise<Invite[]>;
	/** Accepts a pending invite for `userId`; one no longer pending, or taken by a racing sign-in, changes nothing. */
	acceptInvite(invite: Invite, userId: UserId): Promise<void>;
	readonly methods: Pick<IdentityDirectory, "createInvite" | "listInvites" | "revokeInvite">;
}

export function createSqlInvites({ driver, clock, access, emit }: SqlInvitesOptions): SqlInvites {
	const { exists, holdsBindingIn, requireRole, scopeExists } = access;

	/** The pending invites to a normalised email, oldest first. */
	async function pendingInvitesTo(email: string | undefined): Promise<Invite[]> {
		if (email === undefined || email === "") return [];
		const rows = await driver.query<InviteRow>(
			`SELECT ${INVITE_COLUMNS} FROM identity_invites WHERE email_normalised = ? AND ${INVITE_PENDING} ORDER BY seq`,
			[email, clock.now()],
		);
		return rows.map(inviteOf);
	}

	/**
	 * Accepts a pending invite for `userId`, in one batch: the invite's organisation-wide role (unless they hold a role in
	 * that organisation already) granted by whoever invited them, the roles version moved on, and the invite marked
	 * accepted, each only while it is still pending. Of two sign-ins that race, one takes it; the row keeps that one's
	 * `acceptance`, so only it audits `identity.invite.accepted` (and `identity.role.granted` when it granted one).
	 */
	async function acceptInvite(invite: Invite, userId: UserId): Promise<void> {
		const now = clock.now();
		const acceptance = crypto.randomUUID();
		const organisationId = invite.organisationId;
		const principal: Principal = Object.freeze({ kind: "user", userId });
		const held = await holdsBindingIn(organisationId, principal);
		const stillPending = `EXISTS (SELECT 1 FROM identity_invites WHERE id = ? AND ${INVITE_PENDING})`;
		// Postgres reads an untyped parameter in a SELECT list as text; the time column needs it as a number.
		const time = driver.dialect === "postgres" ? "DOUBLE PRECISION" : "REAL";
		await driver.batch([
			sql(
				`INSERT INTO identity_role_bindings (${BINDING_COLUMNS})
				SELECT ?, 'user', ?, ?, ?, CAST(? AS ${time}), ? WHERE ${stillPending} AND NOT EXISTS (
					SELECT 1 FROM identity_role_bindings WHERE organisation_id = ? AND principal_kind = 'user' AND principal_id = ?
				)
				ON CONFLICT (organisation_id, principal_kind, principal_id, scope) DO NOTHING`,
				organisationId,
				userId,
				ORGANISATION_SCOPE,
				invite.role,
				now,
				JSON.stringify(invite.invitedBy),
				invite.id,
				now,
				organisationId,
				userId,
			),
			sql(
				`UPDATE identity_organisations SET roles_version = ? WHERE id = ? AND ${stillPending}`,
				crypto.randomUUID(),
				organisationId,
				invite.id,
				now,
			),
			sql(
				`UPDATE identity_invites SET accepted_at = ?, accepted_by = ?, acceptance = ? WHERE id = ? AND ${INVITE_PENDING}`,
				now,
				userId,
				acceptance,
				invite.id,
				now,
			),
		]);
		const [row] = await driver.query<{ acceptance: unknown }>("SELECT acceptance FROM identity_invites WHERE id = ?", [
			invite.id,
		]);
		if (row?.acceptance !== acceptance) return;
		if (!held) {
			await emit(
				{ actor: invite.invitedBy, organisationId },
				"identity.role.granted",
				organisationId,
				{ kind: "identity.organisation", id: organisationId },
				{ principal: principalData(principal), role: invite.role },
			);
		}
		await emit(
			{ actor: { kind: "human", userId }, organisationId },
			"identity.invite.accepted",
			organisationId,
			{ kind: "identity.invite", id: invite.id },
			{ role: invite.role, granted: !held },
		);
	}

	/** The organisation's admin, on an organisation that exists: who may invite, list invites and revoke them. */
	async function requireInviter(ctx: CallContext): Promise<void> {
		await requireRole(ctx.actor, ctx.organisationId, undefined, "admin");
		if (!(await scopeExists(ctx.organisationId, undefined))) throw notFound("organisation");
	}

	const methods: SqlInvites["methods"] = {
		async createInvite(ctx, input) {
			await requireInviter(ctx);
			const email = inviteEmail(input?.email);
			const role = inviteRole(input?.role);
			const normalised = normaliseEmail(email);
			const organisationId = ctx.organisationId;
			const now = clock.now();
			// Two admins inviting one email at once may both get in; signing in then accepts both and grants one role.
			if (
				await exists(
					`SELECT 1 AS found FROM identity_invites WHERE organisation_id = ? AND email_normalised = ? AND ${INVITE_PENDING} LIMIT 1`,
					[organisationId, normalised, now],
				)
			) {
				throw new KantelError("conflict", "this email has a pending invite already");
			}
			if (
				await exists(
					`SELECT 1 AS found FROM identity_users u JOIN identity_role_bindings b
					ON b.principal_kind = 'user' AND b.principal_id = u.id AND b.organisation_id = ?
					WHERE u.email_normalised = ? LIMIT 1`,
					[organisationId, normalised],
				)
			) {
				throw new KantelError("conflict", "this email belongs to a member already");
			}
			const invite: Invite = Object.freeze({
				id: newId("inv"),
				organisationId,
				email,
				role,
				invitedBy: ctx.actor,
				createdAt: now,
				expiresAt: now + INVITE_TTL_MILLISECONDS,
			});
			await driver.query(
				`INSERT INTO identity_invites (${INVITE_COLUMNS}, email_normalised) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					invite.id,
					organisationId,
					email,
					role,
					JSON.stringify(ctx.actor),
					invite.createdAt,
					invite.expiresAt,
					normalised,
				],
			);
			await emit(ctx, "identity.invite.created", organisationId, { kind: "identity.invite", id: invite.id }, { role });
			return invite;
		},

		async listInvites(ctx) {
			await requireInviter(ctx);
			const rows = await driver.query<InviteRow>(
				`SELECT ${INVITE_COLUMNS} FROM identity_invites WHERE organisation_id = ? AND ${INVITE_PENDING} ORDER BY seq LIMIT ?`,
				[ctx.organisationId, clock.now(), MAX_PAGE_LIMIT],
			);
			return rows.map(inviteOf);
		},

		async revokeInvite(ctx, inviteId) {
			await requireInviter(ctx);
			if (typeof inviteId !== "string") throw notFound("invite");
			// Only a pending invite of this organisation, and only once: a revocation racing an acceptance loses or wins whole.
			const [revoked] = await driver.query<{ role: unknown }>(
				`UPDATE identity_invites SET revoked_at = ? WHERE id = ? AND organisation_id = ? AND ${INVITE_PENDING} RETURNING role`,
				[clock.now(), inviteId, ctx.organisationId, clock.now()],
			);
			if (revoked === undefined) throw notFound("invite");
			await emit(
				ctx,
				"identity.invite.revoked",
				ctx.organisationId,
				{ kind: "identity.invite", id: inviteId },
				{ role: String(revoked.role) },
			);
		},
	};

	return { pendingInvitesTo, acceptInvite, methods };
}
