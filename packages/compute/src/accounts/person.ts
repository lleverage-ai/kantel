/**
 * A gateway's `AuthenticatePerson`, over the deployment's own sign-in (`Authenticator`) and directory: the one both
 * gateways use. It keeps three answers apart, because a caller acts on each differently:
 *
 * - no credential, one that isn't valid, or one that isn't a person's: undefined, which the API answers 401. A console
 *   that gets it forgets its session.
 * - someone signed in who may not act here (an organisation that isn't theirs, or none named when they have several):
 *   `forbidden`, 403.
 * - sign-in or the directory can't be asked now (its keys, its database): `unavailable`, 503. It says nothing about the
 *   credential, so the session is kept and the call can be made again.
 */
import {
	type AuthenticatedCaller,
	type Authenticator,
	authenticationFailureOf,
	callContextFor,
	type IdentityDirectory,
	isKantelError,
	KantelError,
	signInInfoOf,
} from "@kantel/contracts";
import type { PersonIdentity } from "../auth.ts";
import { personName } from "../names.ts";

/** What `personSignedIn` asks identity: whether the person administers the organisation, and their name and email. */
export type PersonDirectory = Pick<IdentityDirectory, "authorize"> & Partial<Pick<IdentityDirectory, "getUser">>;

export interface PersonSignInOptions {
	readonly authenticator: Authenticator;
	/** Absent, nobody is a super-admin, and people are known by their user ID. */
	readonly identity?: PersonDirectory;
	/**
	 * Whether the caller acts outside the deployment's own organisation, where nobody is its super-admin. It may refuse
	 * them by throwing. Absent, nobody does.
	 */
	readonly outside?: (caller: AuthenticatedCaller) => boolean;
	/** The session a bearer is, when it is one that can be ended: its hash (`PersonIdentity.session`). */
	readonly sessionOf: (bearer: string) => Promise<string | undefined>;
	/** Told what went wrong when sign-in couldn't be asked, for the operator's log: the caller is told only that. */
	readonly onUnavailable?: (error: unknown) => void;
}

export const SIGN_IN_UNAVAILABLE = "Sign-in is unavailable at the moment; try again shortly";

/**
 * The person a sign-in is, or undefined for a key or no valid sign-in (a `ksk_` key is the compute API's own). A
 * person's sign-in carries no role of its own, so `identity` says whether they administer the organisation: then they
 * are the compute plane's super-admin. Their name and email come from `identity` too: an invite made for an address is
 * joined by matching it, so without it no such invite could be, and the members list and "created by" name them so.
 */
export async function personSignedIn(
	request: Request,
	options: PersonSignInOptions,
): Promise<PersonIdentity | undefined> {
	const { identity } = options;
	/** What `error` is to the caller: a refusal as it is, anything else (a database, a provider) an outage. */
	const outage = (error: unknown): KantelError => {
		if (isKantelError(error) && error.code !== "unavailable") return error;
		options.onUnavailable?.(error);
		return new KantelError("unavailable", SIGN_IN_UNAVAILABLE);
	};
	let caller: AuthenticatedCaller;
	try {
		caller = await options.authenticator.authenticate(request);
	} catch (error) {
		const failure = authenticationFailureOf(error);
		if (failure === "missing" || failure === "invalid") return undefined;
		throw outage(error);
	}
	if (caller.actor.kind !== "human") return undefined;
	const { userId } = caller.actor;
	const outside = options.outside?.(caller) === true;
	const ctx = callContextFor(caller);
	// When `authenticator` resolved the user's profile and organisation-wide admin role live in `signIn`, reuse them
	// directly instead of making a second D1 round trip for `authorize("admin")` and `getUser`.
	const info = identity === undefined ? undefined : signInInfoOf(caller);
	const [superAdmin, user] = await Promise.all([
		outside || identity === undefined
			? false
			: info?.admin !== undefined
				? info.admin
				: identity.authorize(ctx, "admin").then(
						() => true,
						(error: unknown) => {
							// Not an admin is an answer. No answer isn't: taking it for one would write an admin down as not one.
							if (isKantelError(error) && error.code !== "unavailable") return false;
							throw outage(error);
						},
					),
		// Without them they are called what they were at their last sign-in (`ensurePerson`), so this alone refuses nobody.
		info !== undefined ? info : identity?.getUser?.(ctx, userId).catch(() => undefined),
	]);
	const email = user?.email === undefined || user.email === "" ? undefined : user.email;
	// A Kantel session can be ended (signing out), so access given under it records which one, to end with it.
	const bearer = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "")?.[1];
	const session = bearer === undefined ? undefined : await options.sessionOf(bearer);
	return {
		userId,
		// As they are known everywhere else: their name, else their email, never their user ID while either is known.
		name: personName({ userId, name: user?.name, email }),
		...(email === undefined ? {} : { email }),
		superAdmin,
		...(session === undefined ? {} : { session }),
	};
}
