/**
 * Callers as they are now, read again from the store: whether their credentials are still live and what their place in an
 * account is, for a call that waited, a watcher that stays, and someone given access earlier.
 *
 * It knows nothing of sandboxes: what a caller may see and do there is `sandbox-sight.ts`'s.
 */
import type { computeSchema } from "@kantel/api";
import {
	activePerson,
	decodeGrantee,
	isDeployments,
	liveKeyIn,
	liveKeyPrincipal,
	liveTokenIn,
	liveTokenPrincipal,
	type PersonPrincipal,
	type Principal,
	personPrincipal,
	personRoleFrom,
	UnauthenticatedError,
} from "./auth.ts";
import type { ComputeStore, StoredUser } from "./store.ts";
import { notFound } from "./util.ts";

type MemberRole = computeSchema.MemberRole;

export interface CallersNowOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	/** Whether a person's sign-in is still live (`ComputeServiceOptions.sessionLive`). */
	readonly sessionLive?: (session: string) => Promise<boolean>;
}

export interface CallersNow {
	/** Whether a sign-in is live. One that names no session counts as live, as all do where the deployment can't say. */
	sessionIsLive(session: string | undefined): Promise<boolean>;
	personInAccount(
		userId: string,
		accountId: string,
		asPrincipal: (user: StoredUser) => PersonPrincipal,
	): Promise<{ readonly principal: PersonPrincipal; readonly role: MemberRole } | undefined>;
	granteePrincipal(text: string): Promise<Principal | undefined>;
	/** A watcher as they are now, together with their current role in `accountId`, in one store lookup where possible. */
	watcherInAccount(
		principal: Principal,
		accountId: string,
	): Promise<{ readonly principal: Principal; readonly role: MemberRole } | undefined>;
	callerNow(
		principal: Principal,
		accountId: string,
		what: string,
	): Promise<{ readonly principal: Principal; readonly role: MemberRole }>;
	/**
	 * The caller of a call that waited, as they are now, with their role in `accountId`, for a wait of the call's own:
	 * refused as `sandboxStillFor` refuses them, a place they have no more as there being no such `what`. The
	 * deployment's own work isn't asked about (`isDeployments`): undefined.
	 */
	callerStillIn(
		principal: Principal,
		accountId: string,
		what: string,
	): Promise<{ readonly principal: Principal; readonly role: MemberRole } | undefined>;
}

export function createCallersNow(options: CallersNowOptions): CallersNow {
	const { store, now } = options;

	const sessionIsLive = (session: string | undefined): Promise<boolean> =>
		session !== undefined && options.sessionLive !== undefined ? options.sessionLive(session) : Promise.resolve(true);

	/** A live person and their role in `accountId` from one `loadPerson` lookup, or undefined if retired, deleting or out. */
	async function personInAccount(
		userId: string,
		accountId: string,
		asPrincipal: (user: StoredUser) => PersonPrincipal,
	): Promise<{ readonly principal: PersonPrincipal; readonly role: MemberRole } | undefined> {
		const loaded = await store.loadPerson(userId, accountId);
		const user = activePerson(loaded);
		if (user === undefined) return undefined;
		const principal = asPrincipal(user);
		const role = personRoleFrom(principal, accountId, loaded.account, loaded.member);
		return role === undefined ? undefined : { principal, role };
	}

	/**
	 * Who was given access (`encodeGrantee`'s text), as they are now: undefined once the key or personal token is revoked
	 * or expired, the sign-in has ended, or the person is gone, retired or being deleted. Their rights are checked by the caller.
	 */
	async function granteePrincipal(text: string): Promise<Principal | undefined> {
		const grantee = decodeGrantee(text);
		if (grantee === undefined) return undefined;
		if (grantee.kind === "key") return liveKeyPrincipal(store, grantee.keyId, now());
		if (grantee.kind === "token") {
			// Given with a personal token: it lasts as long as the token, within the token's limits.
			const token = await liveTokenPrincipal(store, grantee.tokenId, now());
			return token === undefined || token.userId !== grantee.userId ? undefined : token;
		}
		const [liveSession, loaded] = await Promise.all([sessionIsLive(grantee.session), store.loadPerson(grantee.userId)]);
		const user = liveSession ? activePerson(loaded) : undefined;
		return user === undefined ? undefined : personPrincipal(user, grantee.session);
	}

	/**
	 * A watcher as they are now: a key's current scopes and limits, or a person whose sign-in is still live; undefined once
	 * the key is revoked or expired, the sign-in has ended, or the person has deleted their account (their deletion is
	 * recorded, or their user record retired), whatever memberships of theirs remain.
	 */
	async function watcherNow(principal: Principal): Promise<Principal | undefined> {
		if (principal.kind === "key") return liveKeyPrincipal(store, principal.keyId, now());
		if (principal.token !== undefined) return liveTokenPrincipal(store, principal.token.id, now());
		const [liveSession, loaded] = await Promise.all([
			sessionIsLive(principal.session),
			store.loadPerson(principal.userId),
		]);
		return liveSession && activePerson(loaded) !== undefined ? principal : undefined;
	}

	/**
	 * Checks a watcher's current credential and role in `accountId` fresh against the store without caching, so a removed
	 * member, revoked key/token or ended session is cut off immediately on every gateway while combining the store reads
	 * into one lookup (and overlapping `sessionLive` with it).
	 */
	async function watcherInAccount(
		principal: Principal,
		accountId: string,
	): Promise<{ readonly principal: Principal; readonly role: MemberRole } | undefined> {
		if (principal.kind === "key") {
			return liveKeyIn(store, principal.keyId, accountId, now());
		}
		if (principal.token !== undefined) {
			return liveTokenIn(store, principal.token.id, accountId, now());
		}
		const [liveSession, loaded] = await Promise.all([
			sessionIsLive(principal.session),
			store.loadPerson(principal.userId, accountId),
		]);
		if (!liveSession || activePerson(loaded) === undefined) return undefined;
		const role = personRoleFrom(principal, accountId, loaded.account, loaded.member);
		return role === undefined ? undefined : { principal, role };
	}

	/**
	 * A caller as they are now, with their role in `accountId`. Refused as signed out once their credentials have ended,
	 * and, signed in still with no place in the account any more, as there being no such `what`.
	 */
	async function callerNow(
		principal: Principal,
		accountId: string,
		what: string,
	): Promise<{ readonly principal: Principal; readonly role: MemberRole }> {
		const caller = await watcherInAccount(principal, accountId);
		if (caller !== undefined) return caller;
		if ((await watcherNow(principal)) === undefined) {
			throw new UnauthenticatedError("The credentials are no longer valid");
		}
		throw notFound(what);
	}

	const callerStillIn = async (principal: Principal, accountId: string, what: string) =>
		isDeployments(principal) ? undefined : callerNow(principal, accountId, what);

	return { sessionIsLive, personInAccount, granteePrincipal, watcherInAccount, callerNow, callerStillIn };
}
