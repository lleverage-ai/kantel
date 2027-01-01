/** Bulk removals in SQL (`store/expiry.ts`). */
import { type SqlDriver, type SqlRow, type SqlValue, sqlNumber } from "@kantel/sql";
import type { ExpiryStore, ExpiryWrites } from "./expiry.ts";
import { lastRunEnd, textField } from "./sql.ts";

/** How many records one batch of `ExpiryWrites` looks at, and about how many bytes of them it removes at most. */
const EXPIRY_BATCH = 25;
const EXPIRY_BATCH_BYTES = 4 * 1024 * 1024;
/** How many sandboxes with commands one look for deleted ones takes: below the 100 values Cloudflare lets a statement bind. */
const SANDBOXES_LOOKED_AT = 50;

/** `ExpiryWrites`. Each batch is stored before it answers (`flush`), so batches never pile up unwritten in an object. */
function sqlExpiryWrites(driver: SqlDriver): ExpiryWrites {
	const postgres = driver.dialect === "postgres";
	const text = (name: string) => textField(postgres, name);
	const createdAt = postgres ? `(${text("createdAt")}::double precision)` : text("createdAt");
	const expiresAt = postgres ? `(${text("expiresAt")}::double precision)` : text("expiresAt");
	const startedAt = postgres ? `(${text("startedAt")}::double precision)` : text("startedAt");
	const claimExpiresAt = postgres ? `(${text("claimExpiresAt")}::double precision)` : text("claimExpiresAt");
	/** What isn't still under way: a delivery with nothing left to send, a call answered or whose claim lapsed (`?`: before). */
	const endedSql = {
		deliveries: { sql: `COALESCE(${text("state")}, '') <> 'pending'`, params: () => [] },
		idempotency: { sql: `COALESCE(${claimExpiresAt}, 0) < ?`, params: (before: number) => [before] },
	} as const;
	const oldestSql = (kind: "deliveries" | "idempotency") => `SELECT seq, id, octet_length(data) AS bytes,
			CASE WHEN ${createdAt} < ? THEN 1 ELSE 0 END AS old,
			CASE WHEN ${endedSql[kind].sql} THEN 1 ELSE 0 END AS ended
		FROM compute_api_records WHERE kind = '${kind}' AND seq > ? ORDER BY seq LIMIT ${EXPIRY_BATCH}`;
	// Walks `joinTokens` in `compute_api_records_order` (no new index). Tokens may have different TTLs, so batches run to
	// the end rather than stopping at the first unexpired token; spent ones (`usedAt` / `hostId`) are always kept.
	const expiredJoinTokensSql = `SELECT seq, id, octet_length(data) AS bytes,
			CASE WHEN ${text("usedAt")} IS NULL AND ${text("hostId")} IS NULL AND ${expiresAt} <= ? THEN 1 ELSE 0 END AS expired
		FROM compute_api_records WHERE kind = 'joinTokens' AND seq > ? ORDER BY seq LIMIT ${EXPIRY_BATCH}`;
	/** Whether no sandbox `id` is there that isn't deleted, or last ran at or after `?`: its commands can't be read. */
	const goneSql = (id: string) => `NOT EXISTS (
			SELECT 1 FROM compute_api_records AS kept WHERE kept.kind = 'sandboxes' AND kept.id = ${id}
				AND (${text("state")} <> 'deleted' OR COALESCE(${lastRunEnd(postgres)}, ${createdAt}) >= ?)
		)`;
	// A seek for each sandbox in an index of commands by sandbox (`compute_api_records_commands_by_sandbox_*`): neither its
	// commands, which hold their output, nor the index's entries for them all are read through.
	const sandboxAfter = (id: string) => `(SELECT ${text("sandboxId")} FROM compute_api_records
		WHERE kind = 'commands' AND ${text("sandboxId")} > ${id} ORDER BY ${text("sandboxId")} LIMIT 1)`;
	const sandboxesSql = `WITH RECURSIVE sandbox(id, n) AS (
			SELECT ${sandboxAfter("?")}, 1
			UNION ALL
			SELECT ${sandboxAfter("sandbox.id")}, n + 1 FROM sandbox WHERE id IS NOT NULL AND n < ${SANDBOXES_LOOKED_AT}
		)
		SELECT id, CASE WHEN ${goneSql("sandbox.id")} THEN 1 ELSE 0 END AS gone FROM sandbox WHERE id IS NOT NULL ORDER BY n`;
	// One sandbox after another, each by that index, so a batch reads no more than it takes, however many are left.
	const commandsSql = (sandboxes: number) => {
		const gone = `(VALUES ${Array.from({ length: sandboxes }, () => "(?)").join(", ")})`;
		return postgres
			? `SELECT command.id, command.bytes FROM ${gone} AS gone(id) CROSS JOIN LATERAL (
					SELECT id, octet_length(data) AS bytes FROM compute_api_records
					WHERE kind = 'commands' AND ${text("sandboxId")} = gone.id ORDER BY ${startedAt} DESC, seq DESC LIMIT ${EXPIRY_BATCH}
				) AS command LIMIT ${EXPIRY_BATCH}`
			: `WITH gone(id) AS ${gone}
				SELECT command.id, octet_length(command.data) AS bytes FROM gone CROSS JOIN compute_api_records AS command
				WHERE command.kind = 'commands' AND ${textField(postgres, "sandboxId", "command.data")} = gone.id LIMIT ${EXPIRY_BATCH}`;
	};

	/** `rows` up to `EXPIRY_BATCH_BYTES`, one at least. */
	const fitting = (rows: readonly SqlRow[]): readonly SqlRow[] => {
		let bytes = 0;
		const over = rows.findIndex((row, index) => {
			bytes += sqlNumber(row.bytes);
			return index > 0 && bytes > EXPIRY_BATCH_BYTES;
		});
		return over === -1 ? rows : rows.slice(0, over);
	};
	/**
	 * Removes `ids`, those still past their time as `stillSql` has it: a record read a moment ago may have another in its
	 * place by now, or have been taken up. Answers how many went.
	 */
	const remove = async (
		kind: "commands" | "deliveries" | "idempotency" | "joinTokens",
		ids: readonly string[],
		stillSql: string,
		params: readonly SqlValue[] = [],
	): Promise<number> => {
		if (ids.length === 0) return 0;
		const gone = await driver.query(
			`DELETE FROM compute_api_records WHERE kind = '${kind}' AND id IN (${ids.map(() => "?").join(", ")}) AND ${stillSql}
				RETURNING id`,
			[...ids, ...params],
		);
		await driver.flush?.();
		return gone.length;
	};

	return {
		async pruneOldest(kind, afterSeq, before) {
			const still = endedSql[kind];
			const rows = await driver.query(oldestSql(kind), [before, ...still.params(before), afterSeq]);
			const newer = rows.findIndex((row) => sqlNumber(row.old) !== 1);
			const old = newer === -1 ? rows : rows.slice(0, newer);
			const batch = fitting(old);
			const ended = batch.filter((row) => sqlNumber(row.ended) === 1).map((row) => String(row.id));
			const removed = await remove(kind, ended, `${createdAt} < ? AND ${still.sql}`, [before, ...still.params(before)]);
			const last = batch.at(-1);
			const more = batch.length < old.length || (newer === -1 && rows.length === EXPIRY_BATCH);
			return { removed, ...(last !== undefined && more ? { next: sqlNumber(last.seq) } : {}) };
		},
		async pruneExpiredJoinTokens(afterSeq, before) {
			const rows = await driver.query(expiredJoinTokensSql, [before, afterSeq]);
			const batch = fitting(rows);
			const expired = batch.filter((row) => sqlNumber(row.expired) === 1).map((row) => String(row.id));
			const removed = await remove("joinTokens", expired, `${text("usedAt")} IS NULL AND ${text("hostId")} IS NULL`);
			const last = batch.at(-1);
			const more = batch.length < rows.length || rows.length === EXPIRY_BATCH;
			return { removed, ...(last !== undefined && more ? { next: sqlNumber(last.seq) } : {}) };
		},
		async pruneCommandsOfDeleted(afterSandboxId, before) {
			const looked = await driver.query(sandboxesSql, [afterSandboxId, before]);
			const last = looked.at(-1);
			const next = last === undefined || looked.length < SANDBOXES_LOOKED_AT ? {} : { next: String(last.id) };
			const gone = looked.filter((row) => sqlNumber(row.gone) === 1).map((row) => String(row.id));
			if (gone.length === 0) return { removed: 0, ...next };
			const rows = await driver.query(commandsSql(gone.length), gone);
			const batch = fitting(rows);
			const removed = await remove(
				"commands",
				batch.map((row) => String(row.id)),
				goneSql(textField(postgres, "sandboxId", "compute_api_records.data")),
				[before],
			);
			// The same sandboxes again while they have more: those done with have none left to be found by.
			const more = rows.length === EXPIRY_BATCH || batch.length < rows.length;
			return { removed, ...(more ? { next: afterSandboxId } : next) };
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
