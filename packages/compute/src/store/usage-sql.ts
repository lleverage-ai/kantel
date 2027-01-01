/** What sandboxes use, in SQL (`usage.ts`). */
import type { SqlDriver } from "@kantel/sql";
import { PLACED_SANDBOX_STATES, type StoredSandbox } from "./sandboxes.ts";
import { deleteSome, inJson, numberField, parse, SQL_IN_CHUNK, sqlCollection } from "./sql.ts";
import type { HostSandboxUsageInfo, StoredSandboxSamples, UsageStore } from "./usage.ts";

/** `UsageStore` in SQL. */
export function sqlUsage(driver: SqlDriver): UsageStore {
	const postgres = driver.dialect === "postgres";
	const placedStateList = PLACED_SANDBOX_STATES.map((state) => `'${state}'`).join(", ");
	const listHostSandboxesForUsageSql = postgres
		? `SELECT id,
				CASE WHEN strpos(data, '"oomKills"') > 0 THEN (compute_api_jsonb(data) -> 'oomKills')::text END AS oom_kills
			FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND (compute_api_jsonb(data) ->> 'hostId') = ?
				AND (compute_api_jsonb(data) ->> 'state') IN (${placedStateList})`
		: `SELECT id, json_extract(data, '$.oomKills') AS oom_kills
			FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND json_extract(data, '$.hostId') = ?
				AND json_extract(data, '$.state') IN (${placedStateList})`;
	return {
		usageClaims: sqlCollection(driver, "usageClaims"),
		pruneUsageClaims: (before, limit) =>
			deleteSome(driver, "usageClaims", `${numberField(postgres, "keepUntil")} < ?`, [before], limit),
		sandboxSamples: sqlCollection(driver, "sandboxSamples"),
		async loadRollupBatch(ids) {
			const distinct = [...new Set(ids)];
			const foundSandboxes = new Map<string, StoredSandbox>();
			const foundSamples = new Map<string, StoredSandboxSamples>();
			if (distinct.length === 0) return { sandboxes: foundSandboxes, samples: foundSamples };
			const useJson = distinct.length > SQL_IN_CHUNK;
			const idClause = useJson
				? inJson(postgres)
				: distinct.length === 1
					? "= ?"
					: `IN (${distinct.map(() => "?").join(", ")})`;
			const rows = await driver.query(
				`SELECT kind, id, data FROM compute_api_records WHERE kind IN ('sandboxes', 'sandboxSamples') AND id ${idClause}`,
				useJson ? [JSON.stringify(distinct)] : distinct,
			);
			for (const row of rows) {
				const id = String(row.id);
				if (row.kind === "sandboxes") foundSandboxes.set(id, parse<StoredSandbox>(row));
				else if (row.kind === "sandboxSamples") foundSamples.set(id, parse<StoredSandboxSamples>(row));
			}
			return { sandboxes: foundSandboxes, samples: foundSamples };
		},
		async listHostSandboxesForUsage(hostId) {
			const rows = await driver.query(listHostSandboxesForUsageSql, [hostId]);
			return rows.map((row): HostSandboxUsageInfo => {
				const raw = row.oom_kills;
				let oomKills: StoredSandbox["oomKills"];
				if (typeof raw === "string") {
					try {
						oomKills = JSON.parse(raw) as StoredSandbox["oomKills"];
					} catch {
						oomKills = undefined;
					}
				}
				return { id: String(row.id), ...(oomKills === undefined ? {} : { oomKills }) };
			});
		},
	};
}
