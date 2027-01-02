/** Hosts' join tokens in SQL (`join-tokens.ts`). */
import type { SqlDriver } from "@kantel/sql";
import type { JoinTokenRecord, JoinTokensStore } from "./join-tokens.ts";
import { parse } from "./sql.ts";

/** `JoinTokensStore` in SQL. */
export function sqlJoinTokens(driver: SqlDriver): JoinTokensStore {
	return {
		async insertJoinToken(token) {
			await driver.query(
				"INSERT INTO compute_host_join_tokens (hash, id, expires_at, used_at, data) VALUES (?, ?, ?, NULL, ?)",
				[token.hash, token.id, token.expiresAt, JSON.stringify(token)],
			);
		},
		async spendJoinToken(hash, hostId, now) {
			const [row] = await driver.query("SELECT data FROM compute_host_join_tokens WHERE hash = ?", [hash]);
			if (row === undefined) return undefined;
			// A token's row changes only when the token is spent, so what was read here still holds if the update below
			// finds the token unspent, and who used it is written in that same update.
			const spent: JoinTokenRecord = { ...parse<JoinTokenRecord>(row), usedAt: now, hostId };
			const rows = await driver.query(
				"UPDATE compute_host_join_tokens SET used_at = ?, data = ? WHERE hash = ? AND used_at IS NULL AND expires_at > ? RETURNING id",
				[now, JSON.stringify(spent), hash, now],
			);
			return rows.length > 0 ? spent : undefined;
		},
	};
}
