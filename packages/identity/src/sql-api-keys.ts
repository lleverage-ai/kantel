/**
 * API keys in the SQL identity directory: issued, revoked, listed, authenticated, and what they permit. It needs the
 * driver, the clock, who may do what, and the audit, and keeps when it last recorded each key's use.
 */
import {
	API_KEY_LAST_USED_PRECISION_MS,
	type ApiKey,
	type ApiKeyId,
	type Authentication,
	type Clock,
	type IdentityDirectory,
	type IssuedApiKey,
	KantelError,
	type ProjectId,
	type RequireSystemOptions,
	type Role,
	requireSystem,
	roleSatisfies,
} from "@kantel/contracts";
import { type SqlDriver, sql } from "@kantel/sql";
import {
	apiKeyName,
	apiKeyPermissions,
	apiKeyPrefix,
	apiKeyScope,
	callsWithKey,
	checkApiKeyScope,
	generateApiKeySecret,
	hashApiKeySecret,
	lastUsedIsStale,
	scopeOfKey,
} from "./index.ts";
import type { SqlAccess } from "./sql-access.ts";
import type { EmitAudit } from "./sql-audit.ts";
import {
	type ApiKeyRow,
	apiKeyOf,
	forbidden,
	inJsonList,
	newId,
	notFound,
	requireRoleValue,
	SELECT_KEYS,
} from "./sql-rows.ts";

export interface SqlApiKeysOptions {
	readonly driver: SqlDriver;
	readonly clock: Clock;
	/** What a refusal of a caller other than Kantel is told with (`requireSystem`). */
	readonly workerOptions: RequireSystemOptions;
	readonly access: Pick<
		SqlAccess,
		"keyById" | "keyIsLive" | "loadRolesIn" | "requireMember" | "requireRole" | "serviceIn"
	>;
	readonly emit: EmitAudit;
}

export type SqlApiKeys = Pick<
	IdentityDirectory,
	"authenticateApiKey" | "issueApiKey" | "keyPermits" | "listApiKeys" | "revokeApiKey"
>;

export function createSqlApiKeys(options: SqlApiKeysOptions): SqlApiKeys {
	const { driver, clock, workerOptions, emit } = options;
	const { keyById, keyIsLive, loadRolesIn, requireMember, requireRole, serviceIn } = options.access;

	/** When this instance last recorded each key's use, so a busy key skips the write it would not change. */
	const usesRecorded = new Map<ApiKeyId, number>();

	/**
	 * Records a key's use, at most once per `API_KEY_LAST_USED_PRECISION_MS`: the upsert moves `last_used_at` on only
	 * when it is unset or that much older, whichever instance wrote it. A failed write never fails the call it records.
	 */
	async function recordUse(key: ApiKey): Promise<void> {
		const now = clock.now();
		if (!lastUsedIsStale(key.lastUsedAt, now) || !lastUsedIsStale(usesRecorded.get(key.id), now)) return;
		if (usesRecorded.size >= 10_000) usesRecorded.clear();
		usesRecorded.set(key.id, now);
		try {
			await driver.query(
				`INSERT INTO identity_api_key_details (key_id, name, last_used_at) VALUES (?, NULL, ?)
				 ON CONFLICT (key_id) DO UPDATE SET last_used_at = excluded.last_used_at
				 WHERE identity_api_key_details.last_used_at IS NULL OR identity_api_key_details.last_used_at <= ?`,
				[key.id, now, now - API_KEY_LAST_USED_PRECISION_MS],
			);
		} catch {
			usesRecorded.delete(key.id);
		}
	}

	return {
		async issueApiKey(ctx, input): Promise<IssuedApiKey> {
			const scope = apiKeyScope(input.scope);
			const projectIds = [...new Set(input.projectIds ?? [])];
			const role = requireRoleValue(input.role);
			const permissions = apiKeyPermissions(input.permissions);
			checkApiKeyScope(scope, { projectIds, role, permissions });
			let roleOn: ((projectId: ProjectId | undefined) => Role | undefined) | undefined;
			if (scope === "organisation") {
				// A key never mints a key that reaches past its own projects; only a person (or Kantel) issues one.
				if (callsWithKey(ctx.actor)) throw forbidden("an API key cannot issue an organisation key");
				await requireRole(ctx.actor, ctx.organisationId, undefined, "admin");
			} else {
				if (projectIds.some((projectId) => typeof projectId !== "string")) throw notFound("project");
				const found = await driver.query<{ id: unknown }>(
					`SELECT p.id FROM identity_projects p WHERE p.organisation_id = ? AND ${inJsonList(driver.dialect, "p.id")}`,
					[ctx.organisationId, JSON.stringify(projectIds)],
				);
				if (found.length !== projectIds.length) throw notFound("project");
				if (ctx.actor.kind === "agent") {
					throw forbidden("identity never authorises an agent; the runtime does, by session");
				}
				roleOn = await loadRolesIn(ctx.actor, ctx.organisationId, { projectsVerified: true });
				for (const projectId of projectIds) {
					const held = roleOn(projectId);
					if (held === undefined || !roleSatisfies(held, "admin")) throw forbidden("needs admin on the project");
				}
			}
			await serviceIn(ctx.organisationId, input.serviceId);
			const name = apiKeyName(input.name);
			// A permission reaches beyond the key's projects, so only an organisation admin may hand one out.
			if (permissions !== undefined) {
				if (roleOn !== undefined) {
					const held = roleOn(undefined);
					if (held === undefined || !roleSatisfies(held, "admin")) throw forbidden("needs admin on the organisation");
				} else {
					await requireRole(ctx.actor, ctx.organisationId, undefined, "admin");
				}
			}
			const now = clock.now();
			if (input.expiresAt !== undefined && input.expiresAt <= now) {
				throw new KantelError("invalid", "a key cannot expire before it is issued");
			}
			const secret = generateApiKeySecret();
			const key: ApiKey = Object.freeze({
				id: newId("key"),
				serviceId: input.serviceId,
				organisationId: ctx.organisationId,
				...(scope === "organisation" ? { scope } : {}),
				projectIds: Object.freeze(projectIds),
				role,
				...(permissions === undefined ? {} : { permissions }),
				prefix: apiKeyPrefix(secret),
				...(name === undefined ? {} : { name }),
				createdAt: now,
				...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
			});
			const insertKey = {
				sql: "INSERT INTO identity_api_keys (id, secret_hash, service_id, organisation_id, project_ids, role, prefix, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
				params: [
					key.id,
					await hashApiKeySecret(secret),
					key.serviceId,
					key.organisationId,
					JSON.stringify(key.projectIds),
					role,
					key.prefix,
					now,
					key.expiresAt ?? null,
				],
			};
			// The key, its name, its permissions and its scope land together or not at all.
			await driver.batch([
				insertKey,
				...(name === undefined
					? []
					: [
							{
								sql: "INSERT INTO identity_api_key_details (key_id, name, last_used_at) VALUES (?, ?, NULL)",
								params: [key.id, name],
							},
						]),
				...(permissions === undefined
					? []
					: [
							{
								sql: "INSERT INTO identity_api_key_permissions (key_id, permissions) VALUES (?, ?)",
								params: [key.id, JSON.stringify(permissions)],
							},
						]),
				...(scope === "organisation"
					? [sql("INSERT INTO identity_api_key_scopes (key_id, scope) VALUES (?, ?)", key.id, scope)]
					: []),
			]);
			await emit(
				ctx,
				"identity.key.issued",
				ctx.organisationId,
				{ kind: "identity.api_key", id: key.id },
				{
					serviceId: key.serviceId,
					scope,
					projectIds: [...key.projectIds],
					role,
					...(permissions === undefined ? {} : { permissions: [...permissions] }),
					...(name === undefined ? {} : { name }),
					...(key.expiresAt === undefined ? {} : { expiresAt: key.expiresAt }),
				},
			);
			return { key, secret };
		},

		async revokeApiKey(ctx, keyId) {
			const key = await keyById(keyId);
			if (key === undefined || key.organisationId !== ctx.organisationId) throw notFound("API key");
			const orgKey = scopeOfKey(key) === "organisation";
			if (orgKey && key.projectIds.length === 0) {
				await requireRole(ctx.actor, ctx.organisationId, undefined, "admin");
			} else if (!orgKey && key.projectIds.length === 1) {
				await requireRole(ctx.actor, ctx.organisationId, key.projectIds[0], "admin");
			} else if (orgKey || key.projectIds.length > 0) {
				if (ctx.actor.kind === "agent") {
					throw forbidden("identity never authorises an agent; the runtime does, by session");
				}
				const roleOn = await loadRolesIn(ctx.actor, ctx.organisationId, { projectIds: key.projectIds });
				if (orgKey) {
					const held = roleOn(undefined);
					if (held === undefined || !roleSatisfies(held, "admin")) throw forbidden("needs admin on the organisation");
				}
				for (const projectId of key.projectIds) {
					const held = roleOn(projectId);
					if (held === undefined || !roleSatisfies(held, "admin")) throw forbidden("needs admin on the project");
				}
			}
			if (key.revokedAt !== undefined) return;
			// Only the call that sets `revoked_at` audits; a concurrent second revocation is the same no-op as a late one.
			const revoked = await driver.query<{ id: unknown }>(
				"UPDATE identity_api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING id",
				[clock.now(), key.id],
			);
			if (revoked.length === 0) return;
			await emit(
				ctx,
				"identity.key.revoked",
				ctx.organisationId,
				{ kind: "identity.api_key", id: key.id },
				{ serviceId: key.serviceId, scope: scopeOfKey(key), projectIds: [...key.projectIds], role: key.role },
			);
		},

		async listApiKeys(ctx, input) {
			await requireMember(ctx);
			const serviceId = input?.serviceId;
			const rows =
				serviceId === undefined
					? await driver.query<ApiKeyRow>(`${SELECT_KEYS} WHERE k.organisation_id = ? ORDER BY k.seq`, [
							ctx.organisationId,
						])
					: await driver.query<ApiKeyRow>(
							`${SELECT_KEYS} WHERE k.organisation_id = ? AND k.service_id = ? ORDER BY k.seq`,
							[ctx.organisationId, String(serviceId)],
						);
			if (rows.length === 0) return [];
			const keys = rows.map(apiKeyOf);
			const projectIds = keys.flatMap((key) => (scopeOfKey(key) === "organisation" ? [] : key.projectIds));
			const roleOn = await loadRolesIn(ctx.actor, ctx.organisationId, { projectIds });
			const isAdminOn = (projectId: ProjectId | undefined): boolean => {
				const held = roleOn(projectId);
				return held !== undefined && roleSatisfies(held, "admin");
			};
			const listed: ApiKey[] = [];
			for (const key of keys) {
				// An organisation key is shown to an organisation-wide admin only.
				if (scopeOfKey(key) === "organisation") {
					if (isAdminOn(undefined)) listed.push(key);
					continue;
				}
				if (key.projectIds.every((projectId) => isAdminOn(projectId))) listed.push(key);
			}
			return listed;
		},

		async authenticateApiKey(ctx, secret): Promise<Authentication> {
			await requireSystem(ctx, "identity.authenticateApiKey", workerOptions);
			let key: ApiKey | undefined;
			if (typeof secret === "string") {
				const [row] = await driver.query<ApiKeyRow>(`${SELECT_KEYS} WHERE k.secret_hash = ?`, [
					await hashApiKeySecret(secret),
				]);
				key = row === undefined ? undefined : apiKeyOf(row);
			}
			if (key === undefined || !keyIsLive(key)) throw forbidden("the API key is not valid");
			await recordUse(key);
			return {
				actor: { kind: "service", serviceId: key.serviceId, keyId: key.id },
				organisationId: key.organisationId,
				projectIds: key.projectIds,
				role: key.role,
				...(key.scope === undefined ? {} : { scope: key.scope }),
			};
		},

		async keyPermits(ctx, actor, organisationId, permission) {
			await requireSystem(ctx, "identity.keyPermits", { ...workerOptions, organisationId });
			if (actor?.kind !== "service" || actor.keyId === undefined) return false;
			const key = await keyById(actor.keyId);
			return (
				key !== undefined &&
				key.serviceId === actor.serviceId &&
				key.organisationId === organisationId &&
				keyIsLive(key) &&
				(key.permissions ?? []).includes(permission)
			);
		},
	};
}
