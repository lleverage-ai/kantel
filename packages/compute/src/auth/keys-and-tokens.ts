/** API keys and personal access tokens: their secrets, and whether one still works. */

import type { computeSchema } from "@kantel/api";
import type { ComputeStore, StoredAccount, StoredApiKey, StoredDeletion, StoredMember, StoredUser } from "../store.ts";
import { randomSecret, sha256Hex } from "../util.ts";
import { type KeyPrincipal, keyPrincipal, type PersonPrincipal, tokenPrincipal } from "./principals.ts";
import { type Acting, beingDeleted, madeUnder, memberId, membershipOf, personRoleFrom } from "./standing.ts";

/** The prefix of every API key's secret. */
export const API_KEY_PREFIX = "ksk_";

/** A personal access token's secret starts with this. */
export const PERSONAL_TOKEN_PREFIX = "kpt_";

/** A new personal access token's secret, `kpt_` and 32 base62 characters, with its prefix and hash. */
export async function newPersonalTokenSecret(): Promise<{ secret: string; prefix: string; hash: string }> {
	const secret = randomSecret(PERSONAL_TOKEN_PREFIX, 32);
	return { secret, prefix: secret.slice(0, 8), hash: await sha256Hex(secret) };
}

/** A new API key secret, `ksk_` and 32 base62 characters, with its prefix and hash. */
export async function newApiKeySecret(): Promise<{ secret: string; prefix: string; hash: string }> {
	const secret = randomSecret(API_KEY_PREFIX, 32);
	return { secret, prefix: secret.slice(0, 8), hash: await sha256Hex(secret) };
}

/**
 * Whether the person a key acts for is still in its account, that account is still there, and they haven't deleted
 * theirs. Leaving an organisation, deleting one and deleting an account each revoke the keys they find, but a key made
 * meanwhile may be stored after that, and a gateway may stop before it has revoked them all: from the moment the
 * membership goes, the organisation closes, or the person's deletion is accepted (its record, kept for good,
 * `StoredDeletion`), it works nowhere. Nor does joining again bring it back: a key is good only under the membership it
 * was made under.
 *
 * A personal account is its person's alone, with nobody to leave it: a key there needs no membership, so one of an
 * account whose membership record is missing still works. That includes the deployment's own bootstrap key, which is in
 * its administrator's personal account.
 */
export async function ownerRemains(
	store: ComputeStore,
	key: Pick<StoredApiKey, "accountId" | "ownerUserId" | "membership" | "createdAt">,
): Promise<boolean> {
	const [deletion, member, account] = await Promise.all([
		store.deletions.get(key.ownerUserId),
		store.members.get(memberId(key.accountId, key.ownerUserId)),
		store.accounts.get(key.accountId),
	]);
	return standingOfLoadedKey(key, { deletion, member, account }) !== undefined;
}

/** The key's standing in its account from already-read deletion, account and member records, or undefined if none. */
function standingOfLoadedKey(
	key: Pick<StoredApiKey, "accountId" | "ownerUserId" | "membership" | "createdAt">,
	loaded: {
		readonly deletion?: StoredDeletion;
		readonly account?: StoredAccount;
		readonly member?: StoredMember;
	},
): Acting | undefined {
	const { deletion, account, member } = loaded;
	if (deletion !== undefined || account === undefined || beingDeleted(account)) return undefined;
	if (account.kind !== "personal" && (member === undefined || !madeUnder(key, member))) return undefined;
	// A personal account's key works with no membership stored too, as a `member` (`standingIn`).
	return member === undefined
		? { account, role: "member" }
		: { account, role: member.role, membership: membershipOf(member) };
}

export async function loadLiveKey(
	store: ComputeStore,
	by: { readonly secretHash: string } | { readonly id: string },
	now: number,
): Promise<{ readonly key: StoredApiKey; readonly acting: Acting } | undefined> {
	const loaded = await store.loadApiKey(by);
	const { key } = loaded;
	if (key === undefined || key.revokedAt !== undefined) return undefined;
	if (key.expiresAt !== undefined && key.expiresAt <= now) return undefined;
	const acting = standingOfLoadedKey(key, loaded);
	return acting === undefined ? undefined : { key, acting };
}

/** The API key a secret is, while it is neither revoked nor expired and its person is still in its account. */
export async function keyForSecret(
	store: ComputeStore,
	secret: string,
	now: number,
): Promise<StoredApiKey | undefined> {
	return (await loadLiveKey(store, { secretHash: await sha256Hex(secret) }, now))?.key;
}

/** The principal the key with `keyId` is, while it is neither revoked nor expired and its person is in its account. */
export async function liveKeyPrincipal(
	store: ComputeStore,
	keyId: string,
	now: number,
): Promise<KeyPrincipal | undefined> {
	const live = await loadLiveKey(store, { id: keyId }, now);
	return live === undefined ? undefined : keyPrincipal(live.key);
}

/** The key as it is now, with its person's role in its account as read with it. */
export async function liveKey(
	store: ComputeStore,
	keyId: string,
	now: number,
): Promise<{ readonly principal: KeyPrincipal; readonly role: computeSchema.MemberRole } | undefined> {
	const live = await loadLiveKey(store, { id: keyId }, now);
	return live === undefined ? undefined : { principal: keyPrincipal(live.key), role: live.acting.role };
}

/** The same, with its person's role in `accountId` as read with it: undefined where they have none there. */
export async function liveKeyIn(
	store: ComputeStore,
	keyId: string,
	accountId: string,
	now: number,
): Promise<{ readonly principal: KeyPrincipal; readonly role: computeSchema.MemberRole } | undefined> {
	const live = await liveKey(store, keyId, now);
	return live === undefined || live.principal.accountId !== accountId ? undefined : live;
}

/** The person while they exist, aren't retired and have no account deletion recorded. */
export function activePerson(loaded: {
	readonly user?: StoredUser;
	readonly deletion?: StoredDeletion;
}): StoredUser | undefined {
	return loaded.user === undefined || loaded.user.retiredAt !== undefined || loaded.deletion !== undefined
		? undefined
		: loaded.user;
}

/**
 * A personal access token while it is neither revoked nor expired and its person is still here: not retired, and with
 * no account deletion recorded (a token made while the deletion ran works nowhere either). `loaded` has their place in
 * the account asked for (`loadPersonalToken`).
 */
export async function loadLiveToken(
	store: ComputeStore,
	by: { readonly secretHash: string } | { readonly id: string },
	now: number,
	accountId?: string,
) {
	const loaded = await store.loadPersonalToken(by, accountId);
	const { token } = loaded;
	if (token === undefined || token.revokedAt !== undefined || token.expiresAt <= now) return undefined;
	const user = activePerson(loaded);
	return user === undefined ? undefined : { token, principal: tokenPrincipal(token, user), loaded };
}

/** The principal the personal access token with `tokenId` is now, while it works. */
export async function liveTokenPrincipal(
	store: ComputeStore,
	tokenId: string,
	now: number,
): Promise<PersonPrincipal | undefined> {
	return (await loadLiveToken(store, { id: tokenId }, now))?.principal;
}

/** The same, with its person's role in `accountId` as read with it: undefined where they have none there. */
export async function liveTokenIn(
	store: ComputeStore,
	tokenId: string,
	accountId: string,
	now: number,
): Promise<{ readonly principal: PersonPrincipal; readonly role: computeSchema.MemberRole } | undefined> {
	const live = await loadLiveToken(store, { id: tokenId }, now, accountId);
	if (live === undefined) return undefined;
	const role = personRoleFrom(live.principal, accountId, live.loaded.account, live.loaded.member);
	return role === undefined ? undefined : { principal: live.principal, role };
}
