/** Who a call is signed in as: a key, or a person, perhaps by a personal access token that limits them. */

import type { computeSchema } from "@kantel/api";
import { personName } from "../names.ts";
import type { StoredApiKey, StoredPersonalToken, StoredUser } from "../store.ts";
import type { FirstCheck } from "./standing.ts";

/** A signed-in person, as the host's authenticator reports them. */
export interface PersonIdentity {
	readonly userId: string;
	readonly email?: string;
	/** Their name as sign-in has it. Empty or their user ID when it has none: they are then called by their email. */
	readonly name: string;
	readonly superAdmin?: boolean;
	/**
	 * The sign-in itself, when the deployment can end it (a Kantel session's token hash): access relayed for this
	 * sign-in ends when it does, as `sessionLive` reports.
	 */
	readonly session?: string;
}

/** Checks a request's sign-in (any bearer but an API key); `undefined` when it is not one. */
export type AuthenticatePerson = (request: Request) => Promise<PersonIdentity | undefined>;

/** A call signed in with an API key. */
export interface KeyPrincipal {
	readonly kind: "key";
	readonly keyId: string;
	readonly keyName: string;
	readonly accountId: string;
	readonly scopes: readonly computeSchema.ApiKeyScope[];
	/** What the key is limited to besides its scopes. */
	readonly limits: { readonly sandboxIds?: readonly string[] };
	/** The person the key acts for. */
	readonly userId: string;
	readonly superAdmin: boolean;
	/** The membership the key was made under (`StoredApiKey.membership`). */
	readonly membership?: string;
	readonly createdAt: number;
	/**
	 * Only for the deployment's own cleanup of what the key made (`cleanupPrincipal`), which goes on once the key, or its
	 * person's membership, has ended. Never on a call's principal.
	 */
	readonly cleanup?: true;
	/** Only on a call's own principal (`authenticate`): what signing it in read, for its first check. */
	readonly firstCheck?: FirstCheck;
}

/** What a personal access token limits its person to (`PersonPrincipal.token`). */
export interface PersonalTokenLimits {
	readonly id: string;
	readonly name: string;
	/** At most these scopes, on top of the person's role. Absent: whatever their role allows. */
	readonly scopes?: readonly computeSchema.ApiKeyScope[];
	/** Only these accounts. Absent: every account the person belongs to. */
	readonly accounts?: readonly string[];
	readonly expiresAt: number;
}

/** A call signed in as a person. */
export interface PersonPrincipal {
	readonly kind: "person";
	readonly userId: string;
	readonly email?: string;
	readonly name: string;
	readonly superAdmin: boolean;
	readonly personalAccountId: string;
	/** The sign-in, when it can be ended (`PersonIdentity.session`). */
	readonly session?: string;
	/** Signed in with a personal access token: its limits. */
	readonly token?: PersonalTokenLimits;
	/**
	 * Only for the deployment's own moves off a host (`evacuatorOf`), made as whoever asked for them, in accounts they
	 * needn't belong to, and whatever becomes of them meanwhile. Never on a call's principal.
	 */
	readonly evacuating?: true;
	/** As a key's: only on a call's own principal. */
	readonly firstCheck?: FirstCheck;
}

export type Principal = KeyPrincipal | PersonPrincipal;

/** The principal a key is now, as `authenticate` would make it. */
export function keyPrincipal(key: StoredApiKey): KeyPrincipal {
	return {
		kind: "key",
		keyId: key.id,
		keyName: key.name,
		accountId: key.accountId,
		scopes: key.scopes,
		limits: key.sandboxIds === undefined ? {} : { sandboxIds: key.sandboxIds },
		userId: key.ownerUserId,
		superAdmin: key.scopes.includes("hosts:admin"),
		createdAt: key.createdAt,
		...(key.membership === undefined ? {} : { membership: key.membership }),
	};
}

/**
 * The principal that ends what a key made (its runners' sandboxes), whether or not the key still works: revoking it, or
 * its person leaving, stops it making more, not the deletion of what it made.
 */
export const cleanupPrincipal = (key: StoredApiKey): KeyPrincipal => ({ ...keyPrincipal(key), cleanup: true });

/**
 * Whether `principal` is the deployment at its own work, named for whoever that began with. It goes on once they have
 * left, so it is never asked whether they may still do it.
 */
export const isDeployments = (principal: Principal): boolean =>
	principal.kind === "key" ? principal.cleanup === true : principal.evacuating === true;

/** The principal a signed-in person acts as. */
export function personPrincipal(user: StoredUser, session?: string): PersonPrincipal {
	return {
		kind: "person",
		userId: user.id,
		name: personName({ userId: user.id, name: user.name, email: user.email }),
		superAdmin: user.superAdmin,
		personalAccountId: user.personalAccountId,
		...(user.email === undefined ? {} : { email: user.email }),
		...(session === undefined ? {} : { session }),
	};
}

/** The principal a personal access token signs in as. Never a super-admin: a token doesn't manage the deployment. */
export function tokenPrincipal(token: StoredPersonalToken, user: StoredUser): PersonPrincipal {
	return {
		kind: "person",
		userId: user.id,
		name: personName({ userId: user.id, name: user.name, email: user.email }),
		superAdmin: false,
		personalAccountId: user.personalAccountId,
		...(user.email === undefined ? {} : { email: user.email }),
		token: {
			id: token.id,
			name: token.name,
			...(token.scopes === undefined ? {} : { scopes: token.scopes }),
			...(token.accounts === undefined ? {} : { accounts: token.accounts }),
			expiresAt: token.expiresAt,
		},
	};
}
