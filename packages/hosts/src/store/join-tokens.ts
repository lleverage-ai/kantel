/** The one-time tokens hosts join with, in memory here and in SQL in `join-tokens-sql.ts`. */
import { copy } from "./memory.ts";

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
	 * Spends a token, once: resolves it when it was unspent and unexpired at `now`, marking it used by `hostId`, and
	 * undefined otherwise.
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
