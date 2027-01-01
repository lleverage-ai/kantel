/** Who was given access that outlasts the call which made it, as a relay or a file URL keeps them. */
import type { Principal } from "./principals.ts";

/**
 * Who was given access a relay carries on with after the call (a tunnel ticket, an exposed port's URL): a key, or a
 * person and their sign-in. The relay asks `ComputeService.stillAllowed` while the access lasts, so revoking the key,
 * signing out or leaving the account ends it.
 */
export type Grantee =
	| { readonly kind: "key"; readonly keyId: string }
	| { readonly kind: "person"; readonly userId: string; readonly session?: string }
	/**
	 * A personal access token's: a kind of its own, not a `person` with a token beside it, so a gateway from before
	 * personal tokens can't read it as its person, unlimited, and refuses it instead.
	 */
	| { readonly kind: "token"; readonly userId: string; readonly tokenId: string };

/** The grantee a principal is, as the relay keeps it. */
export function encodeGrantee(principal: Principal): string {
	const grantee: Grantee =
		principal.kind === "key"
			? { kind: "key", keyId: principal.keyId }
			: principal.token !== undefined
				? { kind: "token", userId: principal.userId, tokenId: principal.token.id }
				: {
						kind: "person",
						userId: principal.userId,
						...(principal.session === undefined ? {} : { session: principal.session }),
					};
	return JSON.stringify(grantee);
}

/** A grantee `encodeGrantee` wrote, or undefined for anything else. */
export function decodeGrantee(text: string): Grantee | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as { kind?: unknown; keyId?: unknown; userId?: unknown; session?: unknown; tokenId?: unknown };
	if (record.kind === "key" && typeof record.keyId === "string") return { kind: "key", keyId: record.keyId };
	if (record.kind === "token" && typeof record.userId === "string" && typeof record.tokenId === "string") {
		return { kind: "token", userId: record.userId, tokenId: record.tokenId };
	}
	if (record.kind === "person" && typeof record.userId === "string") {
		if (record.session !== undefined && typeof record.session !== "string") return undefined;
		return {
			kind: "person",
			userId: record.userId,
			...(record.session === undefined ? {} : { session: record.session }),
		};
	}
	return undefined;
}
