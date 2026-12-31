/** What a caller signs in with, in SQL (`keys.ts`). */
import { type SqlDriver, sqlNumber } from "@kantel/sql";
import type { StoredAccount, StoredMember } from "./accounts.ts";
import type { StoredDeletion } from "./deletions.ts";
import type { KeysStore, StoredApiKey } from "./keys.ts";
import { deleteSome, numberField, sqlCollection, textField } from "./sql.ts";

/** `KeysStore` in SQL. */
export function sqlKeys(driver: SqlDriver): KeysStore {
	const postgres = driver.dialect === "postgres";
	const loadApiKeySql = (byId: boolean) => {
		const ownerExpr = textField(postgres, "ownerUserId");
		const accountExpr = textField(postgres, "accountId");
		const matchExpr = byId ? "id = ?" : `${textField(postgres, "secretHash")} = ?`;
		return `WITH key_row AS MATERIALIZED (
				SELECT data, ${ownerExpr} AS owner_id, ${accountExpr} AS account_id
				FROM compute_api_records
				WHERE kind = 'apiKeys' AND ${matchExpr}
				LIMIT 1
			)
			SELECT 'apiKeys' AS kind, data FROM key_row
			UNION ALL
			SELECT r.kind, r.data FROM compute_api_records r JOIN key_row k ON r.kind = 'deletions' AND r.id = k.owner_id
			UNION ALL
			SELECT r.kind, r.data FROM compute_api_records r JOIN key_row k ON r.kind = 'accounts' AND r.id = k.account_id
			UNION ALL
			SELECT r.kind, r.data FROM compute_api_records r JOIN key_row k ON r.kind = 'members' AND r.id = k.account_id || ':' || k.owner_id`;
	};
	const loadApiKeyByHashSql = loadApiKeySql(false);
	const loadApiKeyByIdSql = loadApiKeySql(true);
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
			const rows = await driver.query<{ kind: unknown; data: unknown }>(
				"id" in by ? loadApiKeyByIdSql : loadApiKeyByHashSql,
				["id" in by ? by.id : by.secretHash],
			);
			let key: StoredApiKey | undefined;
			let deletion: StoredDeletion | undefined;
			let account: StoredAccount | undefined;
			let member: StoredMember | undefined;
			for (const row of rows) {
				if (typeof row.data !== "string") continue;
				if (row.kind === "apiKeys") key = JSON.parse(row.data) as StoredApiKey;
				else if (row.kind === "deletions") deletion = JSON.parse(row.data) as StoredDeletion;
				else if (row.kind === "accounts") account = JSON.parse(row.data) as StoredAccount;
				else if (row.kind === "members") member = JSON.parse(row.data) as StoredMember;
			}
			return {
				...(key === undefined ? {} : { key }),
				...(deletion === undefined ? {} : { deletion }),
				...(account === undefined ? {} : { account }),
				...(member === undefined ? {} : { member }),
			};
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
