/** GitHub Actions runners' records in SQL (`runners.ts`). */
import type { SqlDriver } from "@kantel/sql";
import type { StoredGithubRunnerJob } from "../runners/github-runners.ts";
import { accountClosed } from "./closed-accounts.ts";
import type { RunnersStore } from "./runners.ts";
import { deleteSome, insertSql, nextSeq, parse, sqlCollection, textField } from "./sql.ts";

/** `RunnersStore` in SQL. */
export function sqlRunners(driver: SqlDriver): RunnersStore {
	const postgres = driver.dialect === "postgres";
	const listRecentGithubRunnerJobsSql = postgres
		? `SELECT data FROM compute_api_records
			WHERE kind = 'githubRunnerJobs' AND (compute_api_jsonb(data) ->> 'integrationId') = ?
			ORDER BY (compute_api_jsonb(data) ->> 'queuedAt')::double precision DESC, (compute_api_jsonb(data) ->> 'jobId')::double precision DESC
			LIMIT ?`
		: `SELECT data FROM compute_api_records
			WHERE kind = 'githubRunnerJobs' AND json_extract(data, '$.integrationId') = ?
			ORDER BY json_extract(data, '$.queuedAt') DESC, json_extract(data, '$.jobId') DESC
			LIMIT ?`;
	const pruneGithubRunnerJobsSql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'githubRunnerJobs' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'githubRunnerJobs'
					AND (compute_api_jsonb(data) ->> 'integrationId') = ?
					AND (compute_api_jsonb(data) ->> 'state') IN ('completed', 'ignored')
					AND (compute_api_jsonb(data) ->> 'updatedAt')::double precision < ?
				LIMIT ?
			) RETURNING id`
		: `DELETE FROM compute_api_records
			WHERE kind = 'githubRunnerJobs' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'githubRunnerJobs'
					AND json_extract(data, '$.integrationId') = ?
					AND json_extract(data, '$.state') IN ('completed', 'ignored')
					AND json_extract(data, '$.updatedAt') < ?
				LIMIT ?
			) RETURNING id`;
	return {
		githubRunners: sqlCollection(driver, "githubRunners"),
		async connectGithubRunners(record, key) {
			// The account is asked after once, by the integration's write; its key's goes by whether that landed. On Postgres
			// each statement sees what is committed as it begins, so a close between the two would part them. Whether it
			// landed is what the write itself answered: once they are committed, a broker's pass may change the integration.
			if (driver.batchQuery === undefined) throw new Error("The compute store needs a SQL driver with batchQuery");
			const [written] = await driver.batchQuery([
				insertSql(driver, "githubRunners", record, "replace"),
				{
					sql: `INSERT INTO compute_api_records (kind, id, seq, version, data)
						SELECT 'apiKeys', ?, ${nextSeq(postgres)}, 1, ?
						WHERE EXISTS (SELECT 1 FROM compute_api_records r WHERE r.kind = 'githubRunners' AND r.id = ? AND r.data = ?)
						ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, version = compute_api_records.version + 1`,
					params: [key.id, ...(postgres ? [] : ["apiKeys"]), JSON.stringify(key), record.id, JSON.stringify(record)],
				},
			]);
			if (written === undefined || written.length === 0) throw accountClosed();
		},
		async disconnectGithubRunners(id, revoked) {
			await driver.batch([
				{
					sql: "UPDATE compute_api_records SET data = ?, version = version + 1 WHERE kind = 'apiKeys' AND id = ?",
					params: [JSON.stringify(revoked), revoked.id],
				},
				{ sql: "DELETE FROM compute_api_records WHERE kind = 'githubRunners' AND id = ?", params: [id] },
			]);
		},
		githubRunnerJobs: sqlCollection(driver, "githubRunnerJobs"),
		async listRecentGithubRunnerJobs(integrationId, limit) {
			const batch = Math.max(1, limit);
			const rows = await driver.query(listRecentGithubRunnerJobsSql, [integrationId, batch]);
			return rows.map((row) => parse<StoredGithubRunnerJob>(row));
		},
		async pruneGithubRunnerJobs(integrationId, before, limit) {
			const batch = Math.max(1, limit);
			const rows = await driver.query(pruneGithubRunnerJobsSql, [integrationId, before, batch]);
			return rows.length;
		},
		async deleteGithubRunnerJobs(where, limit) {
			const [field, value] =
				"integrationId" in where
					? (["integrationId", where.integrationId] as const)
					: (["accountId", where.accountId] as const);
			return deleteSome(driver, "githubRunnerJobs", `${textField(postgres, field)} = ?`, [value], limit);
		},
		githubRunnerMachines: sqlCollection(driver, "githubRunnerMachines"),
	};
}
