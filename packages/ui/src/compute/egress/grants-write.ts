// How a list of grants is written: whole, with the one it was made from, so that two people's changes at once are both kept.

import type { EgressGrant } from "../compute-model.ts";

/** How many times a change is made on a fresh read when Kantel says what it changes changed since: the CLI's too. */
export const ATTEMPTS = 3;

export const isConflict = (error: unknown): boolean =>
	typeof error === "object" && error !== null && (error as { readonly code?: unknown }).code === "conflict";

/** What a change makes of a list of grants. */
export type GrantsChange = (grants: readonly EgressGrant[]) => readonly EgressGrant[];

/**
 * Writes what `next` makes of `grants`, the grants as read, sent with those as `expected`. On `conflict` someone changed
 * them since: `next` is made again on a fresh read of them, up to ATTEMPTS.
 */
export async function changeGrants<T>(
	grants: readonly EgressGrant[],
	next: GrantsChange,
	read: () => Promise<{ readonly grants: readonly EgressGrant[] }>,
	write: (grants: readonly EgressGrant[], expected: readonly EgressGrant[]) => Promise<T>,
): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await write(next(grants), grants);
		} catch (error) {
			if (attempt >= ATTEMPTS || !isConflict(error)) throw error;
		}
		({ grants } = await read());
	}
}
