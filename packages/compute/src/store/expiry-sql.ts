/** Bulk removals in SQL (`expiry.ts`). */
import { type SqlDriver, type SqlRow, sqlNumber } from "@kantel/sql";
import type { ExpiryStore, ExpiryWrites } from "./expiry.ts";
import { lastRunEnd, textField } from "./sql.ts";

/** How many records one batch of `ExpiryWrites` looks at, and about how many bytes of them it removes at most. */
const EXPIRY_BATCH = 25;
const EXPIRY_BATCH_BYTES = 4 * 1024 * 1024;

/** `ExpiryWrites`. Each batch is stored before it answers (`flush`), so batches never pile up unwritten in an object. */
function sqlExpiryWrites(driver: SqlDriver): ExpiryWrites {
	const postgres = driver.dialect === "postgres";
	const text = (name: string) => textField(postgres, name);
	const createdAt = postgres ? `(${text("createdAt")}::double precision)` : text("createdAt");
	const expiresAt = postgres ? `(${text("expiresAt")}::double precision)` : text("expiresAt");
	const startedAt = postgres ? `(${text("startedAt")}::double precision)` : text("startedAt");
	const oldestSql = (kind: string) => `SELECT seq, id, octet_length(data) AS bytes,
			CASE WHEN ${createdAt} < ? THEN 1 ELSE 0 END AS old,
			${kind === "deliveries" ? `CASE WHEN ${text("state")} = 'pending' THEN 0 ELSE 1 END` : "1"} AS ended
		FROM compute_api_records WHERE kind = '${kind}' AND seq > ? ORDER BY seq LIMIT ${EXPIRY_BATCH}`;
	// Walks `joinTokens` in `compute_api_records_order` (no new index). Tokens may have different TTLs, so batches run to
	// the end rather than stopping at the first unexpired token; spent ones (`usedAt` / `hostId`) are always kept.
	const expiredJoinTokensSql = `SELECT seq, id, octet_length(data) AS bytes,
			CASE WHEN ${text("usedAt")} IS NULL AND ${text("hostId")} IS NULL AND ${expiresAt} <= ? THEN 1 ELSE 0 END AS expired
		FROM compute_api_records WHERE kind = 'joinTokens' AND seq > ? ORDER BY seq LIMIT ${EXPIRY_BATCH}`;
	// Read from an index alone (`compute_api_records_commands_by_sandbox_started`), not from the commands, which hold
	// their output.
	const nextSandboxSql = `SELECT ${text("sandboxId")} AS id FROM compute_api_records
		WHERE kind = 'commands' AND ${text("sandboxId")} > ? ORDER BY ${text("sandboxId")} LIMIT 1`;
	const goneSql = `SELECT 1 AS gone WHERE NOT EXISTS (
			SELECT 1 FROM compute_api_records WHERE kind = 'sandboxes' AND id = ?
				AND (${text("state")} <> 'deleted' OR COALESCE(${lastRunEnd(postgres)}, ${createdAt}) >= ?)
		)`;
	// In that index's own order, so a batch reads no more than it takes, however many are left.
	const commandsSql = `SELECT id, octet_length(data) AS bytes FROM compute_api_records
		WHERE kind = 'commands' AND ${text("sandboxId")} = ? ORDER BY ${startedAt} DESC, seq DESC LIMIT ${EXPIRY_BATCH}`;

	/** `rows` up to `EXPIRY_BATCH_BYTES`, one at least. */
	const fitting = (rows: readonly SqlRow[]): readonly SqlRow[] => {
		let bytes = 0;
		const over = rows.findIndex((row, index) => {
			bytes += sqlNumber(row.bytes);
			return index > 0 && bytes > EXPIRY_BATCH_BYTES;
		});
		return over === -1 ? rows : rows.slice(0, over);
	};
	const remove = async (kind: string, ids: readonly string[]): Promise<void> => {
		if (ids.length === 0) return;
		await driver.query(`DELETE FROM compute_api_records WHERE kind = ? AND id IN (${ids.map(() => "?").join(", ")})`, [
			kind,
			...ids,
		]);
		await driver.flush?.();
	};

	return {
		async pruneOldest(kind, afterSeq, before) {
			const rows = await driver.query(oldestSql(kind), [before, afterSeq]);
			const newer = rows.findIndex((row) => sqlNumber(row.old) !== 1);
			const old = newer === -1 ? rows : rows.slice(0, newer);
			const batch = fitting(old);
			const ended = batch.filter((row) => sqlNumber(row.ended) === 1).map((row) => String(row.id));
			await remove(kind, ended);
			const last = batch.at(-1);
			const more = batch.length < old.length || (newer === -1 && rows.length === EXPIRY_BATCH);
			return { removed: ended.length, ...(last !== undefined && more ? { next: sqlNumber(last.seq) } : {}) };
		},
		async pruneExpiredJoinTokens(afterSeq, before) {
			const rows = await driver.query(expiredJoinTokensSql, [before, afterSeq]);
			const batch = fitting(rows);
			const expired = batch.filter((row) => sqlNumber(row.expired) === 1).map((row) => String(row.id));
			let removed = 0;
			if (expired.length > 0) {
				// Re-check `usedAt` and `hostId` on the delete itself so a token spent concurrently is never removed.
				const deleted = await driver.query(
					`DELETE FROM compute_api_records
						WHERE kind = 'joinTokens' AND id IN (${expired.map(() => "?").join(", ")})
							AND ${text("usedAt")} IS NULL AND ${text("hostId")} IS NULL
						RETURNING id`,
					expired,
				);
				await driver.flush?.();
				removed = deleted.length;
			}
			const last = batch.at(-1);
			const more = batch.length < rows.length || rows.length === EXPIRY_BATCH;
			return { removed, ...(last !== undefined && more ? { next: sqlNumber(last.seq) } : {}) };
		},
		async pruneCommandsOfDeleted(afterSandboxId, before) {
			const [found] = await driver.query(nextSandboxSql, [afterSandboxId]);
			if (found === undefined) return { removed: 0 };
			const sandboxId = String(found.id);
			const gone = (await driver.query(goneSql, [sandboxId, before])).length > 0;
			if (!gone) return { removed: 0, next: sandboxId };
			const rows = await driver.query(commandsSql, [sandboxId]);
			const batch = fitting(rows);
			await remove(
				"commands",
				batch.map((row) => String(row.id)),
			);
			// The same sandbox again while it has more.
			const more = rows.length === EXPIRY_BATCH || batch.length < rows.length;
			return { removed: batch.length, next: more ? afterSandboxId : sandboxId };
		},
	};
}

/** `ExpiryStore` in SQL. */
export function sqlExpiry(driver: SqlDriver): ExpiryStore {
	const postgres = driver.dialect === "postgres";
	const deleteAccountHistorySqlFor = (kind: "deliveries" | "events" | "eventOutbox" | "egress" | "sandboxSamples") =>
		postgres
			? `DELETE FROM compute_api_records
				WHERE kind = '${kind}' AND id IN (
					SELECT id FROM compute_api_records
					WHERE kind = '${kind}' AND (compute_api_jsonb(data) ->> 'accountId') = ?
					LIMIT ?
				) RETURNING id`
			: `DELETE FROM compute_api_records
				WHERE kind = '${kind}' AND id IN (
					SELECT id FROM compute_api_records
					WHERE kind = '${kind}' AND json_extract(data, '$.accountId') = ?
					LIMIT ?
				) RETURNING id`;
	const deleteAccountHistorySql = {
		deliveries: deleteAccountHistorySqlFor("deliveries"),
		events: deleteAccountHistorySqlFor("events"),
		eventOutbox: deleteAccountHistorySqlFor("eventOutbox"),
		egress: deleteAccountHistorySqlFor("egress"),
		sandboxSamples: deleteAccountHistorySqlFor("sandboxSamples"),
	} as const;
	return {
		expiry: sqlExpiryWrites(driver),
		async deleteAccountHistory(kind, accountId, limit) {
			const batch = Math.max(1, limit);
			const rows = await driver.query(deleteAccountHistorySql[kind], [accountId, batch]);
			return rows.length;
		},
	};
}
