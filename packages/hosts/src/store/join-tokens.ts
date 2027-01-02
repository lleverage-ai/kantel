/** The one-time tokens hosts join with, in memory here and in SQL in `join-tokens-sql.ts`. */
import { copy } from "./memory.ts";

/** A token that lets one host join, as the registry keeps it. */
export interface JoinTokenRecord {
	readonly id: string;
	/** The token's SHA-256, hex. */
	readonly hash: string;
	readonly name?: string;
	readonly labels: { readonly [key: string]: string };
	readonly createdAt: number;
	readonly expiresAt: number;
	readonly usedAt?: number;
	readonly hostId?: string;
}

/** Hosts' join tokens. */
export interface JoinTokensStore {
	insertJoinToken(token: JoinTokenRecord): Promise<void>;
	/**
	 * Spends a token, which works once, so that two hosts racing with the same one can't both join. Resolves to the
	 * token, marked as used by `hostId`. Resolves to undefined where there is no such token, or it was spent already or
	 * had expired by `now`.
	 */
	spendJoinToken(hash: string, hostId: string, now: number): Promise<JoinTokenRecord | undefined>;
}

/** `JoinTokensStore` in memory. */
export function memoryJoinTokens(): JoinTokensStore {
	const tokens = new Map<string, JoinTokenRecord>();
	return {
		async insertJoinToken(token) {
			tokens.set(token.hash, copy(token));
		},
		async spendJoinToken(hash, hostId, now) {
			const token = tokens.get(hash);
			if (token === undefined || token.usedAt !== undefined || token.expiresAt <= now) return undefined;
			const spent = { ...token, usedAt: now, hostId };
			tokens.set(hash, spent);
			return copy(spent);
		},
	};
}
