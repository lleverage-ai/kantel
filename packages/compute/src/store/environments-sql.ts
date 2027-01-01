/** What is read of environments in SQL beyond their collection (`store/environments.ts`). */
import { type SqlDriver, sqlNumber } from "@kantel/sql";
import type { EnvironmentSigning, EnvironmentsStore } from "./environments.ts";
import { chunksOf } from "./sql.ts";

/** `EnvironmentsStore` in SQL: each row by its key, so many to a statement, its versions taken out of the record there. */
export function sqlEnvironments(driver: SqlDriver): EnvironmentsStore {
	const postgres = driver.dialect === "postgres";
	const signingSql = (count: number) => {
		const asked = `kind = 'environments' AND id IN (${Array.from({ length: count }, () => "?").join(", ")})`;
		// As `environmentSigningVersion` has it. On Postgres the record is parsed once for both.
		return postgres
			? `WITH asked AS MATERIALIZED (
					SELECT id, compute_api_jsonb(data) AS doc FROM compute_api_records WHERE ${asked}
				)
				SELECT id, COALESCE(doc ->> 'signingVersion', doc -> 'gitSigning' ->> 'version') AS version FROM asked`
			: `SELECT id, COALESCE(json_extract(data, '$.signingVersion'), json_extract(data, '$.gitSigning.version')) AS version
				FROM compute_api_records WHERE ${asked}`;
	};
	return {
		async environmentSigning(ids) {
			const read = new Map<string, EnvironmentSigning>();
			for (const chunk of chunksOf([...new Set(ids)])) {
				for (const row of await driver.query(signingSql(chunk.length), chunk)) {
					const id = String(row.id);
					read.set(id, { id, ...(row.version === null ? {} : { signingVersion: sqlNumber(row.version) }) });
				}
			}
			return read;
		},
		async existingEnvironmentIds(ids) {
			const existing = new Set<string>();
			for (const chunk of chunksOf([...new Set(ids)])) {
				const sql = `SELECT id FROM compute_api_records WHERE kind = 'environments' AND id IN (${chunk.map(() => "?").join(", ")})`;
				for (const row of await driver.query(sql, chunk)) existing.add(String(row.id));
			}
			return existing;
		},
	};
}
