/**
 * What a person signs in to the API with other than the console: API keys, personal tokens, and the device login that
 * gives a command line a key.
 */
import { computeSchema, type PublicComputeRoutes, type RouteHandlers, type SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { AccountFence } from "./accounts/account-fence.ts";
import {
	actingAccount,
	keyPrincipal,
	memberId,
	newApiKeySecret,
	newPersonalTokenSecret,
	type PersonPrincipal,
	type Principal,
	personRoleFrom,
	requireGrantable,
	requirePerson,
	requireScope,
	requireSignIn,
	roleIn,
} from "./auth.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import type { Idempotency } from "./idempotency.ts";
import type { Makers } from "./makers.ts";
import type { ComputeStore, StoredApiKey, StoredDeviceLogin, StoredPersonalToken } from "./store.ts";
import { DAY_MS, newestFirst, notFound, randomId, randomSecret, randomUserCode, sha256Hex, unique } from "./util.ts";

/** What someone kept off the shared hosts is told when they rotate a key that isn't. */
export const SHARED_KEY_REFUSED =
	"This key may use the deployment's shared hosts, which you may not, so you can't take its secret; revoke it instead";

/** The console's page where a person approves a device sign-in. */
export const DEFAULT_DEVICE_LOGIN_URL = "{url}/device";
/** How long a device sign-in waits for a person, and how often its device may poll. */
export const DEVICE_LOGIN_TTL_MS = 15 * 60_000;
export const DEVICE_LOGIN_INTERVAL_SECONDS = 2;
/** A device sign-in's key works this long unless its approver says otherwise. */
export const DEVICE_LOGIN_KEY_DAYS = 90;
/** At most this many device sign-ins wait at once, as their start takes no credential. */
export const MAX_PENDING_DEVICE_LOGINS = 1000;

/**
 * The sandbox limit a key made or rotated by `principal` may carry: a limited key grants only sandboxes in its own list,
 * and a key it makes with none named gets its list.
 */
function grantableSandboxes(principal: Principal, wanted: readonly string[] | undefined): string[] | undefined {
	if (principal.kind !== "key" || principal.limits.sandboxIds === undefined) {
		return wanted === undefined ? undefined : [...wanted];
	}
	const allowed = principal.limits.sandboxIds;
	if (wanted === undefined) return [...allowed];
	if (!wanted.every((id) => allowed.includes(id))) {
		throw new KantelError("forbidden", "A limited key can't grant sandboxes beyond its own");
	}
	return [...wanted];
}

type CredentialRoutes =
	| "getDeviceLogin"
	| "approveDeviceLogin"
	| "denyDeviceLogin"
	| "listApiKeys"
	| "createApiKey"
	| "getApiKey"
	| "rotateApiKey"
	| "revokeApiKey"
	| "listPersonalTokens"
	| "createPersonalToken"
	| "revokePersonalToken";

export type CredentialHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, CredentialRoutes>;
export type DeviceLoginHandlers = Pick<
	RouteHandlers<PublicComputeRoutes, undefined>,
	"startDeviceLogin" | "pollDeviceLogin"
>;

export interface CredentialsOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	/** The control plane's public URL, where the deployment sets it, else the request's origin. */
	readonly publicUrl?: string;
	/** Where a device login is approved (`ComputeServiceOptions.deviceLoginUrl`). */
	readonly deviceLoginUrl?: string;
	readonly fence: Pick<AccountFence, "boundTo" | "holdKey">;
	readonly makers: Pick<Makers, "actorOf" | "withMakerNamed" | "withMakersNamed">;
	readonly hosts: Pick<HostRegistry, "mayShare">;
	readonly once: Idempotency["once"];
}

export interface Credentials {
	readonly handlers: CredentialHandlers;
	readonly publicHandlers: DeviceLoginHandlers;
}

export function createCredentials(options: CredentialsOptions): Credentials {
	const { store, now, once } = options;
	const { boundTo, holdKey } = options.fence;
	const { actorOf, withMakerNamed, withMakersNamed } = options.makers;
	const { mayShare } = options.hosts;

	const apiKeyView = (key: StoredApiKey): computeSchema.ApiKey => ({
		id: key.id,
		accountId: key.accountId,
		name: key.name,
		prefix: key.prefix,
		scopes: [...key.scopes],
		sandboxIds: key.sandboxIds === undefined ? undefined : [...key.sandboxIds],
		createdBy: key.createdBy,
		createdAt: key.createdAt,
		expiresAt: key.expiresAt,
		lastUsedAt: key.lastUsedAt,
		revokedAt: key.revokedAt,
	});

	const personalTokenView = (token: StoredPersonalToken): computeSchema.PersonalToken => ({
		id: token.id,
		name: token.name,
		prefix: token.prefix,
		...(token.scopes === undefined ? {} : { scopes: [...token.scopes] }),
		...(token.accounts === undefined ? {} : { accounts: [...token.accounts] }),
		createdAt: token.createdAt,
		expiresAt: token.expiresAt,
		lastUsedAt: token.lastUsedAt,
		revokedAt: token.revokedAt,
	});

	/**
	 * Checks that `person` may make a personal access token with these limits: expiry, scopes and accounts held to the
	 * token `person` signed in with, if any, and every account named checked as one they may act in now. Mints no secret,
	 * so `createPersonalToken` checks once before `once` without discarding a generated secret and hash.
	 */
	async function checkPersonalToken(
		person: PersonPrincipal,
		input: {
			readonly scopes?: readonly computeSchema.ApiKeyScope[];
			readonly accounts?: readonly string[];
			readonly expiresInDays?: number;
		},
	): Promise<{
		readonly days: number;
		readonly scopes: readonly computeSchema.ApiKeyScope[] | undefined;
		readonly accounts: readonly string[] | undefined;
	}> {
		const days = input.expiresInDays ?? computeSchema.PERSONAL_TOKEN_DEFAULT_DAYS;
		if (days > computeSchema.PERSONAL_TOKEN_MAX_DAYS) {
			throw new KantelError(
				"invalid",
				`A personal access token lasts at most ${computeSchema.PERSONAL_TOKEN_MAX_DAYS} days`,
			);
		}
		const scopes = input.scopes === undefined ? undefined : unique([...input.scopes]);
		if (scopes?.includes("hosts:admin")) {
			throw new KantelError("invalid", "A personal access token can't hold hosts:admin: use a super-admin's API key");
		}
		const limits = person.token;
		const accounts =
			input.accounts === undefined
				? limits?.accounts === undefined
					? undefined
					: [...limits.accounts]
				: unique([...input.accounts]);
		if (limits !== undefined) {
			if (limits.scopes !== undefined) {
				if (scopes === undefined)
					throw new KantelError("forbidden", "A token with scopes can only make tokens with scopes");
				requireGrantable(person, scopes);
			}
			if (limits.accounts !== undefined && accounts?.some((id) => !limits.accounts?.includes(id))) {
				throw new KantelError("forbidden", "A token can only make tokens for the accounts it has");
			}
		}
		if (accounts !== undefined && accounts.length === 1) {
			const accountId = accounts[0]!;
			if ((await roleIn(store, person, accountId)) === undefined) {
				throw new KantelError("forbidden", `You can't act in ${accountId}`);
			}
		} else if (accounts !== undefined && accounts.length > 1) {
			// Batch all named accounts and their memberships into one round trip instead of two sequential reads per account.
			const memberIds = accounts.map((accountId) => memberId(accountId, person.userId));
			const [accountRows, memberRows] = await Promise.all([
				store.accounts.list(undefined, { id: accounts }),
				store.members.list(undefined, { id: memberIds }),
			]);
			const accountsById = new Map(accountRows.map((account) => [account.id, account]));
			const membersById = new Map(memberRows.map((member) => [member.id, member]));
			for (const accountId of accounts) {
				const role = personRoleFrom(
					person,
					accountId,
					accountsById.get(accountId),
					membersById.get(memberId(accountId, person.userId)),
				);
				if (role === undefined) throw new KantelError("forbidden", `You can't act in ${accountId}`);
			}
		}
		return { days, scopes, accounts };
	}

	/** Mints a personal access token after `checkPersonalToken` has authorised its limits. Not stored yet. */
	async function mintPersonalToken(
		person: PersonPrincipal,
		name: string,
		checked: {
			readonly days: number;
			readonly scopes: readonly computeSchema.ApiKeyScope[] | undefined;
			readonly accounts: readonly string[] | undefined;
		},
	): Promise<{ token: StoredPersonalToken; secret: string }> {
		const createdAt = now();
		const expiresAt = Math.min(createdAt + checked.days * DAY_MS, person.token?.expiresAt ?? Number.POSITIVE_INFINITY);
		const { secret, prefix, hash } = await newPersonalTokenSecret();
		return {
			token: {
				id: randomId("pat"),
				name,
				prefix,
				...(checked.scopes === undefined ? {} : { scopes: [...checked.scopes] }),
				...(checked.accounts === undefined ? {} : { accounts: [...checked.accounts] }),
				createdAt,
				expiresAt,
				secretHash: hash,
				userId: person.userId,
			},
			secret,
		};
	}

	async function apiKeyFor(principal: Principal, apiKeyId: string, scope: computeSchema.ApiKeyScope) {
		const key = await store.apiKeys.get(apiKeyId);
		const role = key === undefined ? undefined : await roleIn(store, principal, key.accountId);
		if (key === undefined || role === undefined) throw notFound("API key");
		requireScope(principal, scope, role);
		return key;
	}

	// Device sign-ins.

	const deviceLoginView = (login: StoredDeviceLogin): computeSchema.DeviceLoginRequest => ({
		userCode: login.userCode ?? login.personalUserCode ?? "",
		clientName: login.clientName,
		...(login.personal === true ? { personal: true } : {}),
		state: login.state === "pending" && login.expiresAt <= now() ? "expired" : login.state,
		createdAt: login.createdAt,
		expiresAt: login.expiresAt,
	});

	/** The pending sign-in a person typed or followed the code of; `not_found` for an unknown or finished one. */
	async function pendingDeviceLogin(userCode: string): Promise<StoredDeviceLogin> {
		const typed = userCode.toUpperCase().replace(/[^A-Z]/g, "");
		const code = typed.length === 8 ? `${typed.slice(0, 4)}-${typed.slice(4)}` : userCode;
		const [keyed] = await store.deviceLogins.list({ userCode: code });
		const login = keyed ?? (await store.deviceLogins.list({ personalUserCode: code }))[0];
		if (login === undefined || login.expiresAt <= now()) throw new KantelError("not_found", "No such sign-in code");
		return login;
	}

	const handlers: CredentialHandlers = {
		// Device sign-ins, which a person approves on the console's page.

		getDeviceLogin: async (principal, { params }) => {
			requireSignIn(principal, "Approving a sign-in");
			return deviceLoginView(await pendingDeviceLogin(params.userCode));
		},

		approveDeviceLogin: async (principal, { params, body }) => {
			const person = requireSignIn(principal, "Approving a sign-in");
			const login = await pendingDeviceLogin(params.userCode);
			if (login.state !== "pending") throw new KantelError("conflict", `The sign-in is already ${login.state}`);
			if (login.personal === true) {
				// Consent to a personal token must be explicit: a console from before them shows an API key in one account and
				// sends only `account`, and its approval mustn't hand out a token for all of the person's accounts.
				if (body.personal !== true) {
					throw new KantelError(
						"invalid",
						"This sign-in asks for a personal access token, which acts as you in your accounts: reload the page to approve it",
					);
				}
				// A personal token acts as its approver with their role, so any member may approve one: no account:admin.
				const checked = await checkPersonalToken(person, {
					...(body.preset === undefined
						? {}
						: { scopes: computeSchema.API_KEY_PRESETS[body.preset].filter((scope) => scope !== "hosts:admin") }),
					...(body.accounts === undefined ? {} : { accounts: body.accounts }),
					expiresInDays: Math.min(body.expiresInDays ?? DEVICE_LOGIN_KEY_DAYS, computeSchema.PERSONAL_TOKEN_MAX_DAYS),
				});
				const { token, secret } = await mintPersonalToken(person, login.clientName, checked);
				// The token is stored before the approval names it, so a poll never finds an approval without it; should the
				// approval lose to another decision, the token is revoked, never handed to anyone.
				await store.personalTokens.put(token);
				const approved = await store.deviceLogins.update(login.id, (current) =>
					current.state === "pending"
						? { ...current, state: "approved", personalTokenId: token.id, secret, decidedBy: person.userId }
						: undefined,
				);
				if (approved === undefined) {
					await store.personalTokens.put({ ...token, revokedAt: now() });
					throw new KantelError("conflict", "The sign-in was decided meanwhile");
				}
				return deviceLoginView(approved);
			}
			const acting = await actingAccount(store, person, body.account);
			const { account, role } = acting;
			requireScope(person, "account:admin", role);
			const scopes =
				body.preset === undefined
					? computeSchema.API_KEY_SCOPES.filter((scope) => scope !== "hosts:admin" || person.superAdmin)
					: [...computeSchema.API_KEY_PRESETS[body.preset]];
			requireGrantable(person, scopes);
			const { secret, prefix, hash } = await newApiKeySecret();
			const key: StoredApiKey = {
				id: randomId("key"),
				accountId: account.id,
				name: login.clientName,
				prefix,
				scopes,
				createdBy: actorOf(person),
				createdAt: now(),
				expiresAt: now() + (body.expiresInDays ?? DEVICE_LOGIN_KEY_DAYS) * DAY_MS,
				secretHash: hash,
				ownerUserId: person.userId,
				...boundTo(acting),
			};
			// The key is stored first, as a personal token is above.
			await store.apiKeys.put(key);
			await holdKey(key);
			const approved = await store.deviceLogins.update(login.id, (current) =>
				current.state === "pending"
					? { ...current, state: "approved", apiKeyId: key.id, secret, decidedBy: person.userId }
					: undefined,
			);
			if (approved === undefined) {
				await store.apiKeys.put({ ...key, revokedAt: now() });
				throw new KantelError("conflict", "The sign-in was decided meanwhile");
			}
			return deviceLoginView(approved);
		},

		denyDeviceLogin: async (principal, { params }) => {
			const person = requireSignIn(principal, "Denying a sign-in");
			const login = await pendingDeviceLogin(params.userCode);
			if (login.state !== "pending") throw new KantelError("conflict", `The sign-in is already ${login.state}`);
			const denied = await store.deviceLogins.update(login.id, (current) =>
				current.state === "pending" ? { ...current, state: "denied", decidedBy: person.userId } : undefined,
			);
			if (denied === undefined) throw new KantelError("conflict", "The sign-in was decided meanwhile");
			return deviceLoginView(denied);
		},

		// API keys.

		listApiKeys: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			return {
				items: await withMakersNamed(newestFirst(await store.apiKeys.list({ accountId: account.id })).map(apiKeyView)),
			};
		},

		createApiKey: async (principal, { body, idempotencyKey }) => {
			const acting = await actingAccount(store, principal, body.account);
			const { account, role } = acting;
			requireScope(principal, "account:admin", role);
			// Checked before `once`, so a retry answered the first call's secret is held to what the caller may grant now.
			const scopes = unique([
				...(body.scopes ?? []),
				...(body.preset === undefined ? [] : computeSchema.API_KEY_PRESETS[body.preset]),
			]);
			if (scopes.length === 0) throw new KantelError("invalid", "Give scopes or a preset");
			requireGrantable(principal, scopes);
			const sandboxIds = grantableSandboxes(principal, body.sandboxIds);
			return once(
				principal,
				"createApiKey",
				{ body, idempotencyKey },
				async () => {
					const { secret, prefix, hash } = await newApiKeySecret();
					const key: StoredApiKey = {
						id: randomId("key"),
						accountId: account.id,
						name: body.name,
						prefix,
						scopes,
						sandboxIds,
						createdBy: actorOf(principal),
						createdAt: now(),
						expiresAt: body.expiresInDays === undefined ? undefined : now() + body.expiresInDays * DAY_MS,
						secretHash: hash,
						ownerUserId: principal.userId,
						...boundTo(acting),
					};
					await store.apiKeys.put(key);
					await holdKey(key);
					return { key: apiKeyView(key), secret };
				},
				{ secret: true },
			);
		},

		getApiKey: async (principal, { params }) =>
			withMakerNamed(apiKeyView(await apiKeyFor(principal, params.apiKeyId, "account:read"))),

		rotateApiKey: async (principal, { params, idempotencyKey }) => {
			const key = await apiKeyFor(principal, params.apiKeyId, "account:admin");
			// Rotating answers the key's new secret, so it is as much as making the key: the caller must be able to grant
			// everything it holds. Checked before `once`, so a retry answered the first call's secret is held to it now too.
			requireGrantable(principal, key.scopes);
			grantableSandboxes(principal, key.sandboxIds);
			if (principal.kind === "key" && principal.limits.sandboxIds !== undefined && key.sandboxIds === undefined) {
				throw new KantelError("forbidden", "A limited key can't rotate a key without limits");
			}
			// A key acts as its owner, shared hosts included (`mayShare`), so someone kept off them can't take one that
			// isn't, as another of the account's admins' key would be.
			if (!(await mayShare(principal)) && (await mayShare(keyPrincipal(key)))) {
				throw new KantelError("forbidden", SHARED_KEY_REFUSED);
			}
			// A key rotating itself can't sign in to a retry once it is done (its secret has changed), so its answer isn't
			// kept (`withhold`). Its key still holds the claim, so a retry while it works waits or is `conflict` rather than
			// rotating it again.
			const self = principal.kind === "key" && principal.keyId === key.id;
			// Each rotation ends the secret before: a retry with the key answers the first one's rather than ending it.
			return once(
				principal,
				"rotateApiKey",
				{ params, idempotencyKey },
				async () => {
					if (key.revokedAt !== undefined) throw new KantelError("conflict", "The key is revoked");
					const { secret, prefix, hash } = await newApiKeySecret();
					const rotated = await store.apiKeys.update(key.id, (current) =>
						current.revokedAt === undefined ? { ...current, prefix, secretHash: hash } : undefined,
					);
					if (rotated === undefined) throw new KantelError("conflict", "The key is revoked");
					return { key: apiKeyView(rotated), secret };
				},
				{ secret: true, ...(self ? { withhold: true as const } : {}) },
			);
		},

		revokeApiKey: async (principal, { params }) => {
			const key = await apiKeyFor(principal, params.apiKeyId, "account:admin");
			const revoked: StoredApiKey = key.revokedAt === undefined ? { ...key, revokedAt: now() } : key;
			await store.apiKeys.put(revoked);
			return apiKeyView(revoked);
		},

		// Personal access tokens: a person's own, whichever account they act in.

		listPersonalTokens: async (principal) => {
			const person = requirePerson(principal);
			return { items: newestFirst(await store.personalTokens.list({ userId: person.userId })).map(personalTokenView) };
		},

		createPersonalToken: async (principal, { body, idempotencyKey }) => {
			const person = requirePerson(principal);
			const scopes =
				body.scopes === undefined && body.preset === undefined
					? undefined
					: unique([
							...(body.scopes ?? []),
							...(body.preset === undefined
								? []
								: computeSchema.API_KEY_PRESETS[body.preset].filter((scope) => scope !== "hosts:admin")),
						]);
			// Checked before `once`, so a retry answered the first call's secret is held to what the caller may make now,
			// without minting a secret and hash that a fresh call would discard.
			const checked = await checkPersonalToken(person, {
				...(scopes === undefined ? {} : { scopes }),
				...(body.accounts === undefined ? {} : { accounts: body.accounts }),
				...(body.expiresInDays === undefined ? {} : { expiresInDays: body.expiresInDays }),
			});
			return once(
				principal,
				"createPersonalToken",
				{ body, idempotencyKey },
				async () => {
					const { token, secret } = await mintPersonalToken(person, body.name, checked);
					await store.personalTokens.put(token);
					return { token: personalTokenView(token), secret };
				},
				{ secret: true },
			);
		},

		revokePersonalToken: async (principal, { params }) => {
			const person = requirePerson(principal);
			const token = await store.personalTokens.get(params.tokenId);
			if (token === undefined || token.userId !== person.userId) throw notFound("personal access token");
			const revoked = await store.personalTokens.update(token.id, (current) =>
				current.revokedAt === undefined ? { ...current, revokedAt: now() } : undefined,
			);
			// Another revoke may have won: answer the token as it is stored now, revoked, not as it was read.
			return personalTokenView(revoked ?? (await store.personalTokens.get(token.id)) ?? token);
		},
	};

	const publicHandlers: DeviceLoginHandlers = {
		startDeviceLogin: async (_none, { body }, request) => {
			const at = now();
			// Prune a bounded batch of expired logins per start request and count active pending logins in the store
			// without loading expired or completed sign-ins into memory.
			await store.pruneExpiredDeviceLogins(at, 100);
			const waiting = await store.countPendingDeviceLogins(at);
			if (waiting >= MAX_PENDING_DEVICE_LOGINS) {
				throw new KantelError("exhausted", "Too many sign-ins are waiting; try again in a few minutes");
			}
			const deviceCode = randomSecret("kdc_", 40);
			const taken = async (code: string) =>
				(await store.deviceLogins.list({ userCode: code })).length > 0 ||
				(await store.deviceLogins.list({ personalUserCode: code })).length > 0;
			let userCode = randomUserCode();
			while (await taken(userCode)) userCode = randomUserCode();
			const login: StoredDeviceLogin = {
				id: await sha256Hex(deviceCode),
				// A personal sign-in's code where only a gateway that knows personal tokens looks (`personalUserCode`).
				...(body.personal === true ? { personalUserCode: userCode } : { userCode }),
				clientName: body.clientName ?? "kantel",
				...(body.personal === true ? { personal: true } : {}),
				state: "pending",
				createdAt: at,
				expiresAt: at + DEVICE_LOGIN_TTL_MS,
			};
			await store.deviceLogins.put(login);
			const publicUrl = (options.publicUrl ?? new URL(request.url).origin).replace(/\/+$/, "");
			const verificationUrl = (options.deviceLoginUrl ?? DEFAULT_DEVICE_LOGIN_URL).replaceAll("{url}", publicUrl);
			const complete = new URL(verificationUrl);
			complete.searchParams.set("code", userCode);
			return {
				deviceCode,
				userCode,
				verificationUrl,
				verificationUrlComplete: complete.toString(),
				intervalSeconds: DEVICE_LOGIN_INTERVAL_SECONDS,
				expiresAt: login.expiresAt,
			};
		},

		pollDeviceLogin: async (_none, { body }) => {
			const id = await sha256Hex(body.deviceCode);
			const login = await store.deviceLogins.get(id);
			if (login === undefined) throw new KantelError("not_found", "No such sign-in");
			// Only the first poll that sees it gets the secret, which is then dropped. The credential is read first: one an
			// approval hasn't stored yet (or that failed to store) leaves the secret for the next poll, never spent on nothing.
			if (login.state === "approved" && login.secret !== undefined && login.personalTokenId !== undefined) {
				const token = await store.personalTokens.get(login.personalTokenId);
				if (token === undefined) return { state: "pending" };
				const collected = await store.deviceLogins.update(id, (current) =>
					current.secret === undefined ? undefined : { ...current, secret: undefined, collectedAt: now() },
				);
				if (collected === undefined) return { state: "expired" };
				return { state: "approved", token: { token: personalTokenView(token), secret: login.secret } };
			}
			if (login.state === "approved" && login.secret !== undefined && login.apiKeyId !== undefined) {
				const key = await store.apiKeys.get(login.apiKeyId);
				if (key === undefined) return { state: "pending" };
				const collected = await store.deviceLogins.update(id, (current) =>
					current.secret === undefined ? undefined : { ...current, secret: undefined, collectedAt: now() },
				);
				if (collected === undefined) return { state: "expired" };
				return { state: "approved", issued: { key: apiKeyView(key), secret: login.secret } };
			}
			if (login.state === "approved") return { state: "expired" };
			return { state: deviceLoginView(login).state };
		},
	};

	return { handlers, publicHandlers };
}
