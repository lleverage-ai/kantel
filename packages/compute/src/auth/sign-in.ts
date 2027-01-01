/** Signing a call in: its bearer, and the principal that is. */

import { API_KEY_LAST_USED_PRECISION_MS } from "@kantel/contracts";
import type { ComputeStore, StoredAccount, StoredMember, StoredUser } from "../store.ts";
import { sha256Hex } from "../util.ts";
import { ensurePersonLoaded, personalAccountIdOf } from "./ensure-person.ts";
import { API_KEY_PREFIX, loadLiveKey, loadLiveToken, PERSONAL_TOKEN_PREFIX } from "./keys-and-tokens.ts";
import {
	type AuthenticatePerson,
	keyPrincipal,
	type PersonPrincipal,
	type Principal,
	personPrincipal,
} from "./principals.ts";
import { firstCheckOf, membershipOf, personRoleFrom } from "./standing.ts";

/** The call has no valid credential: answered 401 `unauthenticated`. */
export class UnauthenticatedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UnauthenticatedError";
	}
}

/** The request's bearer token, or undefined. */
export function bearerOf(request: Request): string | undefined {
	const header = request.headers.get("authorization");
	if (header === null) return undefined;
	const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
	return match?.[1];
}

export interface AuthenticateOptions {
	readonly store: ComputeStore;
	readonly authenticatePerson?: AuthenticatePerson;
	readonly now: number;
}

/**
 * The account a call signed in as a person is likely to check first, to be read with them: the one its path or query
 * names, else their personal one (undefined). One named beside a body isn't: the check waits for the body, however long
 * that takes, and they may be removed from an organisation meanwhile, as nobody is from their personal account.
 */
function firstAccountOf(request: Request): string | undefined {
	if (request.body !== null) return undefined;
	const { pathname, searchParams } = new URL(request.url);
	return /\/accounts\/([^/]+)/.exec(pathname)?.[1] ?? searchParams.get("account") ?? undefined;
}

/** A person signed in, with their place in the account read with them for the call's first check, where they have one. */
function withFirstCheck(
	principal: PersonPrincipal,
	{ account, member }: { readonly account?: StoredAccount; readonly member?: StoredMember },
): PersonPrincipal {
	if (account === undefined || member === undefined) return principal;
	const role = personRoleFrom(principal, account.id, account, member);
	if (role === undefined) return principal;
	return { ...principal, firstCheck: firstCheckOf({ account, role, membership: membershipOf(member) }) };
}

/** Who is calling; rejects with `UnauthenticatedError` for no bearer or one that is not valid. */
export async function authenticate(request: Request, options: AuthenticateOptions): Promise<Principal> {
	const { store, now } = options;
	const token = bearerOf(request);
	if (token === undefined) throw new UnauthenticatedError("This call needs a bearer: an API key or a sign-in");
	if (token.startsWith(API_KEY_PREFIX)) {
		const live = await loadLiveKey(store, { secretHash: await sha256Hex(token) }, now);
		if (live === undefined) throw new UnauthenticatedError("The API key is not valid");
		const { key, acting } = live;
		// The use is recorded at most once a minute (`API_KEY_LAST_USED_PRECISION_MS`), off the call's path: a busy key
		// costs one write a minute, and no call waits for it. It is written only while the key is still this secret and
		// unrevoked, so a revoke or a rotation that lands meanwhile is never undone, and only while the stored use is still
		// a minute old, so of many calls that saw it stale one writes; a write that fails is dropped, as the next use
		// records it.
		const stale = (lastUsedAt: number | undefined) =>
			lastUsedAt === undefined || now - lastUsedAt >= API_KEY_LAST_USED_PRECISION_MS;
		if (stale(key.lastUsedAt)) {
			void store.apiKeys
				.update(key.id, (current) =>
					current.revokedAt === undefined && current.secretHash === key.secretHash && stale(current.lastUsedAt)
						? { ...current, lastUsedAt: now }
						: undefined,
				)
				.catch(() => undefined);
		}
		return { ...keyPrincipal(key), firstCheck: firstCheckOf(acting) };
	}
	if (token.startsWith(PERSONAL_TOKEN_PREFIX)) {
		const live = await loadLiveToken(store, { secretHash: await sha256Hex(token) }, now, firstAccountOf(request));
		if (live === undefined) throw new UnauthenticatedError("The personal access token is not valid");
		// Its use is recorded as a key's is: at most once a minute, off the call's path, never over a revoke.
		const stale = (lastUsedAt: number | undefined) =>
			lastUsedAt === undefined || now - lastUsedAt >= API_KEY_LAST_USED_PRECISION_MS;
		if (stale(live.token.lastUsedAt)) {
			void store.personalTokens
				.update(live.token.id, (current) =>
					current.revokedAt === undefined && stale(current.lastUsedAt) ? { ...current, lastUsedAt: now } : undefined,
				)
				.catch(() => undefined);
		}
		return withFirstCheck(live.principal, live.loaded);
	}
	const identity = await options.authenticatePerson?.(request);
	if (identity === undefined) throw new UnauthenticatedError("The credentials are not valid");
	// Read deletion status, existing user record and their place in an account together in one store lookup.
	// Someone whose account deletion is under way is never let in again, nor made afresh by `ensurePerson`.
	const accountId = firstAccountOf(request) ?? personalAccountIdOf(identity.userId);
	const loaded = await store.loadPerson(identity.userId, accountId);
	if (loaded.deletion !== undefined) {
		throw new UnauthenticatedError("This account is being deleted");
	}
	let ensured: { readonly user: StoredUser; readonly wrote: boolean };
	try {
		ensured = await ensurePersonLoaded(store, identity, now, loaded.user);
	} catch (error) {
		// Refused by the store (`accountClosed`): their deletion was recorded as this ran.
		if ((await store.deletions.get(identity.userId)) !== undefined) {
			throw new UnauthenticatedError("This account is being deleted");
		}
		throw error;
	}
	// Checked again only when `ensurePerson` wrote (first sign-in, half-provision repair, or profile update): a warm
	// read-only path already verified `deletion === undefined` atomically alongside `users` above.
	if (ensured.wrote && (await store.deletions.get(identity.userId)) !== undefined) {
		throw new UnauthenticatedError("This account is being deleted");
	}
	const principal = personPrincipal(ensured.user, identity.session);
	// What was written may have changed what was read.
	return ensured.wrote ? principal : withFirstCheck(principal, loaded);
}
