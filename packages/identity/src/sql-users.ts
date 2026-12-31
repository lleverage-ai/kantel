/**
 * People in the SQL identity directory: made, read and deleted, and their own settings. It needs the driver, the clock,
 * who may do what, the role changes a deletion makes, and the audit, and keeps nothing.
 */
import {
	type Clock,
	type IdentityDirectory,
	KantelError,
	normaliseEmail,
	type RequireSystemOptions,
	requireSystem,
	type User,
	type UserId,
	type UserPreferences,
} from "@kantel/contracts";
import { type SqlDriver, sql } from "@kantel/sql";
import { changedPreferences, keptPreferences, preferencesOwner } from "./index.ts";
import type { SqlAccess } from "./sql-access.ts";
import type { EmitAudit } from "./sql-audit.ts";
import type { SqlRoleGuard } from "./sql-roles.ts";
import { isUniqueViolation, newId, notFound, requireName, USER_COLUMNS } from "./sql-rows.ts";
import type { SqlUserReads } from "./sql-user-reads.ts";

const subjectConflict = (): KantelError =>
	new KantelError("conflict", "another user already has this external subject");

export interface SqlUsersOptions {
	readonly driver: SqlDriver;
	readonly clock: Clock;
	/** What a refusal of a caller other than Kantel is told with (`requireSystem`). */
	readonly workerOptions: RequireSystemOptions;
	readonly access: Pick<SqlAccess, "holdsBindingIn" | "requireMember" | "requireRole" | "scopeExists">;
	readonly guard: SqlRoleGuard;
	readonly users: SqlUserReads;
	readonly emit: EmitAudit;
}

export type SqlUsers = Pick<
	IdentityDirectory,
	"createUser" | "deleteUser" | "getUser" | "setUserPreferences" | "userPreferences"
>;

export function createSqlUsers(options: SqlUsersOptions): SqlUsers {
	const { driver, clock, workerOptions, emit } = options;
	const { holdsBindingIn, requireMember, requireRole, scopeExists } = options.access;
	const { guardedRoleChange, rolesVersion } = options.guard;
	const { userById, userBySubject } = options.users;

	/** A person's settings as kept, keeping only the ones Kantel knows: a row it can't read is no settings. */
	async function preferencesOf(userId: UserId): Promise<UserPreferences> {
		const [row] = await driver.query<{ preferences: unknown }>(
			"SELECT preferences FROM identity_user_preferences WHERE user_id = ?",
			[userId],
		);
		if (row === undefined || typeof row.preferences !== "string") return {};
		try {
			return keptPreferences(JSON.parse(row.preferences));
		} catch {
			return {};
		}
	}

	return {
		async createUser(ctx, input) {
			if (ctx.actor.kind !== "system") await requireRole(ctx.actor, ctx.organisationId, undefined, "admin");
			const name = requireName(input.name, "a user");
			if (input.email !== undefined && typeof input.email !== "string") {
				throw new KantelError("invalid", "an email must be a string");
			}
			const externalSubject = input.externalSubject;
			if (externalSubject !== undefined) {
				if (typeof externalSubject !== "string" || externalSubject === "") {
					throw new KantelError("invalid", "an external subject must be a non-empty string");
				}
				if ((await userBySubject(externalSubject)) !== undefined) throw subjectConflict();
			}
			const user: User = Object.freeze({
				id: newId("usr"),
				name,
				...(input.email === undefined ? {} : { email: input.email }),
				...(externalSubject === undefined ? {} : { externalSubject }),
				createdAt: clock.now(),
			});
			try {
				await driver.query(
					`INSERT INTO identity_users (${USER_COLUMNS}, email_normalised) VALUES (?, ?, ?, ?, ?, ?, ?)`,
					[
						user.id,
						name,
						user.email ?? null,
						externalSubject ?? null,
						ctx.organisationId,
						user.createdAt,
						user.email === undefined ? null : normaliseEmail(user.email),
					],
				);
			} catch (error) {
				// Another user took the subject between the check and the insert: the constraint settles the race.
				if (
					externalSubject !== undefined &&
					(isUniqueViolation(error) ||
						(await userBySubject(externalSubject).then(
							(holder) => holder !== undefined,
							() => false,
						)))
				) {
					throw subjectConflict();
				}
				throw error;
			}
			await emit(ctx, "identity.user.created", ctx.organisationId, { kind: "identity.user", id: user.id }, {});
			return user;
		},

		async getUser(ctx, id) {
			await requireMember(ctx);
			const stored = await userById(id);
			if (stored === undefined) throw notFound("user");
			const visible =
				stored.createdInOrganisationId === ctx.organisationId ||
				(await holdsBindingIn(ctx.organisationId, { kind: "user", userId: stored.user.id }));
			if (!visible) throw notFound("user");
			return stored.user;
		},

		async userPreferences(ctx) {
			const userId = preferencesOwner(ctx.actor);
			await requireMember(ctx);
			return preferencesOf(userId);
		},

		async setUserPreferences(ctx, change) {
			const userId = preferencesOwner(ctx.actor);
			await requireMember(ctx);
			const next = changedPreferences(await preferencesOf(userId), change);
			await driver.query(
				`INSERT INTO identity_user_preferences (user_id, preferences, updated_at) VALUES (?, ?, ?)
				 ON CONFLICT (user_id) DO UPDATE SET preferences = excluded.preferences, updated_at = excluded.updated_at`,
				[userId, JSON.stringify(next), clock.now()],
			);
			return next;
		},

		async deleteUser(ctx, userId) {
			await requireSystem(ctx, "identity.deleteUser", workerOptions);
			const [user] = await driver.query<{ email_normalised: unknown }>(
				"SELECT email_normalised FROM identity_users WHERE id = ?",
				[userId],
			);
			const email = typeof user?.email_normalised === "string" ? user.email_normalised : undefined;
			const held = await driver.query<{ organisation_id: unknown }>(
				"SELECT DISTINCT organisation_id FROM identity_role_bindings WHERE principal_kind = 'user' AND principal_id = ?",
				[userId],
			);
			const organisationIds = held.map((row) => String(row.organisation_id));
			// The person first, in one batch, so nobody signs in as them from here on: a role a failure below leaves behind
			// names a user nobody can sign in as.
			// The user's row first: a link waiting on it (`linkAnother`) then finds them gone, and one that held it has
			// committed by now and goes with the subjects below.
			await driver.batch([
				sql("DELETE FROM identity_users WHERE id = ?", userId),
				sql("DELETE FROM identity_user_subjects WHERE user_id = ?", userId),
				sql("DELETE FROM identity_user_preferences WHERE user_id = ?", userId),
				sql("DELETE FROM identity_invites WHERE accepted_by = ?", userId),
				...(email === undefined ? [] : [sql("DELETE FROM identity_invites WHERE email_normalised = ?", email)]),
			]);
			// Each organisation's roles move on with the delete, as a revocation's do, so a grant checked before it can't
			// land after it. A grant that lands meanwhile fails the batch, and the delete reads the version again.
			for (const organisationId of organisationIds) {
				const statement = sql(
					"DELETE FROM identity_role_bindings WHERE principal_kind = 'user' AND principal_id = ? AND organisation_id = ?",
					userId,
					organisationId,
				);
				for (let attempt = 1; ; attempt++) {
					const seen = await rolesVersion(organisationId);
					if (!(await scopeExists(organisationId, undefined))) {
						await driver.batch([statement]);
						break;
					}
					try {
						await guardedRoleChange(organisationId, seen, [statement]);
						break;
					} catch (error) {
						if (!(error instanceof KantelError && error.code === "conflict") || attempt >= 3) throw error;
					}
				}
			}
			for (const organisationId of organisationIds) {
				await emit(
					{ actor: ctx.actor, organisationId },
					"identity.user.deleted",
					organisationId,
					{ kind: "identity.user", id: userId },
					{},
				);
			}
		},
	};
}
