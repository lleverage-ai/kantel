/** What account a call acts in, and the caller's role there. */

import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { ComputeStore, StoredAccount, StoredApiKey, StoredMember } from "../store.ts";
import type { PersonPrincipal, Principal } from "./principals.ts";

/** Which membership of a person's in an organisation this is, as a key made under it keeps it (`StoredApiKey`). */
export const membershipOf = (member: StoredMember): string => member.joinId ?? `at:${member.joinedAt}`;

/**
 * Whether `member`, a person's membership of an organisation now, is the one a key of theirs was made under. A key with
 * none on it (an older gateway's) was made under this one only if it is no older.
 */
export const madeUnder = (key: Pick<StoredApiKey, "membership" | "createdAt">, member: StoredMember): boolean =>
	key.membership === undefined ? key.createdAt >= member.joinedAt : key.membership === membershipOf(member);

/** A membership's ID. */
export const memberId = (accountId: string, userId: string): string => `${accountId}:${userId}`;

/**
 * What signing a call in read of an account and its person's place there, for the first check the call makes, which is
 * made then. It answers that one, if it is of that account, and is gone: a later check, however long the call goes on
 * or whatever keeps its principal, reads them as they are by then. So does a first one the call was long in coming to
 * (`FIRST_CHECK_MS`), which has waited for its body: its person may have been removed meanwhile.
 */
export interface FirstCheck {
	/** What was read of the account, if this is the first time anything is asked for. */
	take(accountId: string): Acting | undefined;
}

/** How long what signing in read is good for: a body sent with its call is here well within it. */
const FIRST_CHECK_MS = 2_000;

export function firstCheckOf(read: Acting): FirstCheck {
	const readAt = performance.now();
	let left: Acting | undefined = read;
	return {
		take(accountId) {
			const acting = left;
			left = undefined;
			if (performance.now() - readAt > FIRST_CHECK_MS) return undefined;
			return acting?.account.id === accountId ? acting : undefined;
		},
	};
}

/**
 * The caller's role in an account, or undefined when they may not act in it. A key acts only in its own account, with
 * its person's role there: none once they have left an organisation, as `ownerRemains` has it. The deployment's cleanup
 * of what a key made (`cleanupPrincipal`) goes on as a `member`.
 */
export async function roleIn(
	store: ComputeStore,
	principal: Principal,
	accountId: string,
	/** The account, where the caller is reading it too. */
	reading?: Promise<StoredAccount | undefined>,
): Promise<computeSchema.MemberRole | undefined> {
	if (principal.kind === "key" && principal.accountId !== accountId) {
		reading?.catch(() => undefined);
		return undefined;
	}
	const known = principal.firstCheck?.take(accountId);
	if (known !== undefined) {
		reading?.catch(() => undefined);
		return known.role;
	}
	return (await standingIn(store, principal, accountId, reading ?? store.accounts.get(accountId)))?.role;
}

/** As `roleIn`, never from what signing in read: for a check made after a write, of whether it may stand. */
export function roleNow(
	store: ComputeStore,
	principal: Principal,
	accountId: string,
	reading?: Promise<StoredAccount | undefined>,
): Promise<computeSchema.MemberRole | undefined> {
	principal.firstCheck?.take(accountId);
	return roleIn(store, principal, accountId, reading);
}

/** A person's role in an account from already-read account and member records (`loadPerson` with `accountId`). */
export function personRoleFrom(
	principal: PersonPrincipal,
	accountId: string,
	account: StoredAccount | undefined,
	member: StoredMember | undefined,
): computeSchema.MemberRole | undefined {
	if (tokenRefusal(principal, accountId, account) !== undefined) return undefined;
	if (account !== undefined && beingDeleted(account)) return undefined;
	return member?.role;
}

/** The caller's role in an account as `roleIn` has it, with the membership of their person's that gives it. */
async function standingIn(
	store: ComputeStore,
	principal: Principal,
	accountId: string,
	reading: Promise<StoredAccount | undefined>,
): Promise<Pick<Acting, "role" | "membership"> | undefined> {
	reading.catch(() => undefined);
	if (principal.kind === "key" && principal.accountId !== accountId) return undefined;
	// Both reads under way before anything is waited for: one round trip.
	const finding = store.members.get(memberId(accountId, principal.userId));
	finding.catch(() => undefined);
	const [member, account] = await Promise.all([finding, reading]);
	if (tokenRefusal(principal, accountId, account) !== undefined) return undefined;
	// The deployment's own clean-up acts as the key that made what it clears, whatever has become of its person or account.
	if (principal.kind === "key" && principal.cleanup === true) return { role: member?.role ?? "member" };
	// Nobody has a role in an organisation being deleted, however far its deletion has got with its members and keys.
	if (account !== undefined && beingDeleted(account)) return undefined;
	if (member !== undefined) {
		if (principal.kind === "key" && account?.kind !== "personal" && !madeUnder(principal, member)) return undefined;
		return { role: member.role, membership: membershipOf(member) };
	}
	return principal.kind === "key" && account?.kind === "personal" ? { role: "member" } : undefined;
}

/**
 * Why a personal access token may not act in an account, or undefined when it may (or the caller isn't one): it names
 * other accounts, or the account (as read; undefined where there is none) is an organisation that blocks personal tokens.
 */
export function tokenRefusal(
	principal: Principal,
	accountId: string,
	account: StoredAccount | undefined,
): string | undefined {
	if (principal.kind !== "person" || principal.token === undefined) return undefined;
	const { accounts } = principal.token;
	if (accounts !== undefined && !accounts.includes(accountId)) {
		return accountId === principal.personalAccountId
			? `The personal access token ${principal.token.name} can't act in your personal account; name one of its accounts (${accounts.join(", ")})`
			: `The personal access token ${principal.token.name} can't act in that account`;
	}
	if (account?.kind === "organisation" && account.personalTokens === "blocked") {
		return `${account.name} doesn't allow personal access tokens: use the console, or one of its API keys`;
	}
	return undefined;
}

/** The account a call acts in when it names none: a key's own; a person's personal account, or a token's one account. */
export function defaultAccountOf(principal: Principal): string {
	if (principal.kind === "key") return principal.accountId;
	const accounts = principal.token?.accounts;
	if (accounts?.length === 1 && accounts[0] !== undefined && accounts[0] !== principal.personalAccountId) {
		return accounts[0];
	}
	return principal.personalAccountId;
}

/**
 * Whether an account is an organisation whose deletion has closed it: gone to everyone from then, though what it had is
 * still being cleared. (A person whose account is being deleted can't sign in at all.)
 */
export const beingDeleted = (account: StoredAccount): boolean =>
	account.kind === "organisation" && account.closedAt !== undefined;

/** An account the caller acts in, and their role there. */
export interface Acting {
	readonly account: StoredAccount;
	readonly role: computeSchema.MemberRole;
	/** The membership that gives it (`membershipOf`), which a key made by this call is bound to. */
	readonly membership?: string;
}

/**
 * The account a call acts in: a key's own (naming another is `forbidden`), or a person's personal account unless
 * `requested` names an account they belong to (`forbidden` otherwise).
 */
export async function actingAccount(
	store: ComputeStore,
	principal: Principal,
	requested: string | undefined,
): Promise<Acting> {
	if (principal.kind === "key" && requested !== undefined && requested !== principal.accountId) {
		throw new KantelError("forbidden", "An API key acts in its own account only");
	}
	const accountId = requested ?? defaultAccountOf(principal);
	const known = principal.firstCheck?.take(accountId);
	if (known !== undefined) return known;
	// Two reads that don't depend on each other: one round trip.
	const reading = store.accounts.get(accountId);
	const [standing, account] = await Promise.all([standingIn(store, principal, accountId, reading), reading]);
	const refusal = tokenRefusal(principal, accountId, account);
	if (refusal !== undefined) throw new KantelError("forbidden", refusal);
	if (standing === undefined || account === undefined) {
		throw new KantelError("forbidden", "You are not a member of that account");
	}
	return { account, ...standing };
}

/**
 * An account by ID, for a route that names it in its path: `not_found` when it doesn't exist or the caller may not act
 * in it, so its existence isn't given away.
 */
export async function accountById(store: ComputeStore, principal: Principal, accountId: string): Promise<Acting> {
	if (principal.kind === "key" && principal.accountId !== accountId) {
		throw new KantelError("not_found", "No such account");
	}
	const known = principal.firstCheck?.take(accountId);
	if (known !== undefined) return known;
	const reading = store.accounts.get(accountId);
	const [role, account] = await Promise.all([roleIn(store, principal, accountId, reading), reading]);
	if (role === undefined || account === undefined) throw new KantelError("not_found", "No such account");
	return { account, role };
}
