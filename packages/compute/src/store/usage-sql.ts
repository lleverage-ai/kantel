/** What sandboxes use, in SQL (`store/usage.ts`). */
import type { SqlDriver } from "@kantel/sql";
import { PLACED_SANDBOX_STATES, type StoredSandbox } from "./sandboxes.ts";
import { chunksOf, deleteSome, inJson, numberField, parse, SQL_IN_CHUNK, sqlCollection } from "./sql.ts";
import type { HostSandboxUsageInfo, StoredSandboxSamples, StoredUsageClaim, UsageStore } from "./usage.ts";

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
	const insertClaimsSql = postgres
		? `INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT ?, made ->> 0, nextval('compute_api_records_seq'), 1, made ->> 1
			FROM jsonb_array_elements(CAST(? AS jsonb)) AS each (made)
			ON CONFLICT (kind, id) DO NOTHING
			RETURNING id`
		: `WITH base AS (
				SELECT COALESCE(MAX(seq), 0) AS seq FROM compute_api_records WHERE kind = 'usageClaims'
			)
			INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT ?, json_extract(each.value, '$[0]'), base.seq + each.key + 1, 1, json_extract(each.value, '$[1]')
			FROM base, json_each(?) AS each
			WHERE true
			ORDER BY each.key
			ON CONFLICT (kind, id) DO NOTHING
			RETURNING id`;
	const selectClaimsSql = `SELECT id, data FROM compute_api_records WHERE kind = 'usageClaims' AND id ${inJson(postgres)}`;
	return {
		usageClaims: sqlCollection(driver, "usageClaims"),
		async claimUsageTicks(claims) {
			const byId = new Map<string, StoredUsageClaim>();
			for (const claim of claims) if (!byId.has(claim.id)) byId.set(claim.id, claim);
			if (byId.size === 0) return new Set();
			const owned = new Set<string>();
			for (const chunk of chunksOf([...byId.values()], 200)) {
				let remaining = chunk;
				for (let attempt = 0; attempt < 2 && remaining.length > 0; attempt += 1) {
					const payload = JSON.stringify(remaining.map((claim) => [claim.id, JSON.stringify(claim)]));
					const inserted = await driver.query(insertClaimsSql, ["usageClaims", payload]);
					const insertedIds = new Set(inserted.map((row) => String(row.id)));
					for (const id of insertedIds) owned.add(id);
					const contested = remaining.filter((claim) => !insertedIds.has(claim.id));
					if (contested.length === 0) break;
					const rows = await driver.query(selectClaimsSql, [JSON.stringify(contested.map((claim) => claim.id))]);
					const found = new Map(rows.map((row) => [String(row.id), parse<StoredUsageClaim>(row)]));
					const vanished: StoredUsageClaim[] = [];
					for (const claim of contested) {
						const current = found.get(claim.id);
						if (current === undefined) vanished.push(claim);
						else if (current.owner === claim.owner) owned.add(claim.id);
					}
					remaining = vanished;
				}
			}
			return owned;
		},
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
