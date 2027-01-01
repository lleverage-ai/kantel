/** What a caller may do: refusals by their scopes, their role and how they signed in. */

import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { PersonPrincipal, Principal } from "./principals.ts";

/**
 * Refuses (`forbidden`) a call the caller may not make in an account where they have `role`: a key needs the scope; a
 * person needs admin or owner for `account:admin`, and to be a super-admin for `hosts:admin`.
 */
export function requireScope(
	principal: Principal,
	scope: computeSchema.ApiKeyScope,
	role: computeSchema.MemberRole = "member",
): void {
	if (principal.kind === "key") {
		if (!principal.scopes.includes(scope)) throw new KantelError("forbidden", `This key lacks the ${scope} scope`);
		return;
	}
	const capped = principal.token?.scopes;
	if (capped !== undefined && !capped.includes(scope)) {
		throw new KantelError("forbidden", `This personal access token lacks the ${scope} scope`);
	}
	if (scope === "hosts:admin" && !principal.superAdmin) {
		throw new KantelError("forbidden", "Only a deployment super-admin manages hosts");
	}
	if (scope === "account:admin" && role === "member") {
		throw new KantelError("forbidden", "This needs an admin or owner of the account");
	}
}

/** Refuses a key: for the routes only people may call (a person's personal access token may). */
export function requirePerson(principal: Principal): PersonPrincipal {
	if (principal.kind !== "person") throw new KantelError("forbidden", "Only a person may do this, not an API key");
	return principal;
}

/**
 * Refuses a key and a personal access token: for what only a person signed in at the console does, such as approving
 * another device's sign-in or deleting their account, so a leaked token can do neither.
 */
export function requireSignIn(principal: Principal, what: string): PersonPrincipal {
	const person = requirePerson(principal);
	if (person.token !== undefined) {
		throw new KantelError("forbidden", `${what} needs you signed in at the console, not a personal access token`);
	}
	return person;
}

/**
 * Refuses a personal access token limited to some accounts, or lacking `account:admin` when it has scopes: for what
 * reaches past the accounts a token names, such as making or joining an organisation.
 */
export function requireUnlimitedToken(principal: Principal, what: string): void {
	const token = principal.kind === "person" ? principal.token : undefined;
	if (token === undefined) return;
	if (token.accounts !== undefined) {
		throw new KantelError("forbidden", `${what} needs a personal access token for all your accounts`);
	}
	if (token.scopes !== undefined && !token.scopes.includes("account:admin")) {
		throw new KantelError("forbidden", `This personal access token lacks the account:admin scope`);
	}
}

/**
 * Refuses (`forbidden`) scopes the caller may not grant a key: a key only the ones it holds, a person no `hosts:admin`
 * unless a super-admin.
 */
export function requireGrantable(principal: Principal, scopes: readonly computeSchema.ApiKeyScope[]): void {
	for (const scope of scopes) {
		if (principal.kind === "key" && !principal.scopes.includes(scope)) {
			throw new KantelError("forbidden", `A key can't grant ${scope}, which it doesn't hold`);
		}
		const capped = principal.kind === "person" ? principal.token?.scopes : undefined;
		if (capped !== undefined && !capped.includes(scope)) {
			throw new KantelError("forbidden", `A personal access token can't grant ${scope}, which it doesn't hold`);
		}
		if (scope === "hosts:admin" && !principal.superAdmin) {
			throw new KantelError("forbidden", "Only a deployment super-admin may grant hosts:admin");
		}
	}
}
