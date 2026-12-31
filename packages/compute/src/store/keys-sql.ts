/** What a caller signs in with, in SQL (`keys.ts`). */
import { type SqlDriver, sqlNumber } from "@kantel/sql";
import { PERSONAL_ACCOUNT_PREFIX } from "./accounts.ts";
import type { KeysStore, StoredApiKey, StoredPersonalToken } from "./keys.ts";
import { personIn } from "./people-sql.ts";
import { deleteSome, numberField, parse, sqlCollection, textField } from "./sql.ts";

/** `KeysStore` in SQL. */
export function sqlKeys(driver: SqlDriver): KeysStore {
	const postgres = driver.dialect === "postgres";
	/** A key or token beside what `personIn` reads: its person's records, and the account it acts in (a token's is bound). */
	const credentialSql = (kind: "apiKeys" | "personalTokens", byId: boolean) => {
		const token = kind === "personalTokens";
		const ownerExpr = textField(postgres, token ? "userId" : "ownerUserId");
		const accountExpr = token
			? `COALESCE(CAST(? AS TEXT), '${PERSONAL_ACCOUNT_PREFIX}' || ${ownerExpr})`
			: textField(postgres, "accountId");
		const matchExpr = byId ? "id = ?" : `${textField(postgres, "secretHash")} = ?`;
		const users = `UNION ALL
			SELECT r.kind, r.data FROM compute_api_records r JOIN key_row k ON r.kind = 'users' AND r.id = k.owner_id`;
		return `WITH key_row AS MATERIALIZED (
				SELECT data, ${ownerExpr} AS owner_id, ${accountExpr} AS account_id
				FROM compute_api_records
				WHERE kind = '${kind}' AND ${matchExpr}
				LIMIT 1
			)
			SELECT '${kind}' AS kind, data FROM key_row
			UNION ALL
			SELECT r.kind, r.data FROM compute_api_records r JOIN key_row k ON r.kind = 'deletions' AND r.id = k.owner_id
			UNION ALL
			SELECT r.kind, r.data FROM compute_api_records r JOIN key_row k ON r.kind = 'accounts' AND r.id = k.account_id
			UNION ALL
			SELECT r.kind, r.data FROM compute_api_records r JOIN key_row k ON r.kind = 'members' AND r.id = k.account_id || ':' || k.owner_id
			${token ? users : ""}`;
	};
	const loadApiKeyByHashSql = credentialSql("apiKeys", false);
	const loadApiKeyByIdSql = credentialSql("apiKeys", true);
	const loadTokenByHashSql = credentialSql("personalTokens", false);
	const loadTokenByIdSql = credentialSql("personalTokens", true);
	const countPendingDeviceLoginsSql = postgres
		? `SELECT COUNT(*) AS count FROM compute_api_records
			WHERE kind = 'deviceLogins'
				AND (compute_api_jsonb(data) ->> 'state') = 'pending'
				AND (compute_api_jsonb(data) ->> 'expiresAt')::double precision > ?`
		: `SELECT COUNT(*) AS count FROM compute_api_records
			WHERE kind = 'deviceLogins'
				AND json_extract(data, '$.state') = 'pending'
				AND json_extract(data, '$.expiresAt') > ?`;
	return {
		async loadApiKey(by) {
			const rows = await driver.query("id" in by ? loadApiKeyByIdSql : loadApiKeyByHashSql, [
				"id" in by ? by.id : by.secretHash,
			]);
			const row = rows.find(({ kind }) => kind === "apiKeys");
			return row === undefined ? {} : { key: parse<StoredApiKey>(row), ...personIn(rows) };
		},
		async loadPersonalToken(by, accountId) {
			const rows = await driver.query("id" in by ? loadTokenByIdSql : loadTokenByHashSql, [
				accountId ?? null,
				"id" in by ? by.id : by.secretHash,
			]);
			const row = rows.find(({ kind }) => kind === "personalTokens");
			return row === undefined ? {} : { token: parse<StoredPersonalToken>(row), ...personIn(rows) };
		},
		apiKeys: sqlCollection(driver, "apiKeys"),
		personalTokens: sqlCollection(driver, "personalTokens"),
		deviceLogins: sqlCollection(driver, "deviceLogins"),
		pruneExpiredDeviceLogins: (before, limit) =>
			deleteSome(driver, "deviceLogins", `${numberField(postgres, "expiresAt")} <= ?`, [before], limit),
		async countPendingDeviceLogins(at) {
			const [row] = await driver.query(countPendingDeviceLoginsSql, [at]);
			return row === undefined ? 0 : sqlNumber(row.count);
		},
	};
}
