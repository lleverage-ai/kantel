/**
 * Idempotent calls' keys in SQL (`store/idempotency.ts`): a caller's are found by their prefix, on the primary key
 * where the dialect can seek it.
 */
import type { SqlDriver } from "@kantel/sql";
import type { IdempotencyStore } from "./idempotency.ts";
import { sqlCollection } from "./sql.ts";

/** `text` as a `LIKE` pattern that matches it literally, with `!` as the escape character. */
const likeLiteral = (text: string) => text.replace(/[!%_]/g, (char) => `!${char}`);

/**
 * The least string strictly greater than every string starting with `prefix` in binary code-unit order, so SQLite can
 * seek a prefix range on the primary key `(kind, id)` directly without a `LIKE` (which is case-insensitive in SQLite).
 */
function prefixUpperBound(prefix: string): string | undefined {
	if (prefix.length === 0) return undefined;
	const last = prefix.charCodeAt(prefix.length - 1);
	if (last >= 0xffff) return undefined;
	return `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`;
}

/** `text` as a SQLite `GLOB` pattern that matches it literally. */
const globLiteral = (text: string) => text.replace(/[*?[\]]/g, (char) => `[${char}]`);

/** `IdempotencyStore` in SQL. */
export function sqlIdempotency(driver: SqlDriver): IdempotencyStore {
	const postgres = driver.dialect === "postgres";
	const deleteIdempotencyLikeSql = `DELETE FROM compute_api_records
		WHERE kind = 'idempotency' AND id IN (
			SELECT id FROM compute_api_records
			WHERE kind = 'idempotency' AND id LIKE ? ESCAPE '!'
			LIMIT ?
		) RETURNING id`;
	const deleteIdempotencyRangeSql = `DELETE FROM compute_api_records
		WHERE kind = 'idempotency' AND id IN (
			SELECT id FROM compute_api_records
			WHERE kind = 'idempotency' AND id >= ? AND id < ?
			LIMIT ?
		) RETURNING id`;
	const deleteIdempotencyGlobSql = `DELETE FROM compute_api_records
		WHERE kind = 'idempotency' AND id IN (
			SELECT id FROM compute_api_records
			WHERE kind = 'idempotency' AND id GLOB ?
			LIMIT ?
		) RETURNING id`;
	return {
		idempotency: sqlCollection(driver, "idempotency"),
		async deleteIdempotencyByPrefix(prefix, limit) {
			const batch = Math.max(1, limit);
			if (postgres) {
				const rows = await driver.query(deleteIdempotencyLikeSql, [`${likeLiteral(prefix)}%`, batch]);
				return rows.length;
			}
			const upper = prefixUpperBound(prefix);
			if (upper !== undefined) {
				const rows = await driver.query(deleteIdempotencyRangeSql, [prefix, upper, batch]);
				return rows.length;
			}
			const rows = await driver.query(deleteIdempotencyGlobSql, [`${globLiteral(prefix)}*`, batch]);
			return rows.length;
		},
	};
}
