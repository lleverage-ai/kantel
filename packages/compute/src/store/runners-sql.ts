/** GitHub Actions runners' records in SQL (`runners.ts`). */
import type { SqlDriver } from "@kantel/sql";
import type { StoredGithubRunnerJob } from "../github-runners.ts";
import type { RunnersStore } from "./runners.ts";
import { type Bound, parse, sqlCollection, upsertSql } from "./sql.ts";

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
			const put = (kind: string, { id }: { readonly id: string }, data: string): Bound => ({
				sql: upsertSql(driver.dialect),
				params: postgres ? [kind, id, data] : [kind, id, kind, data],
			});
			await driver.batch([
				put("apiKeys", key, JSON.stringify(key)),
				put("githubRunners", record, JSON.stringify(record)),
			]);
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
		githubRunnerMachines: sqlCollection(driver, "githubRunnerMachines"),
	};
}
