/** Snapshots in SQL (`snapshots.ts`). */
import { type SqlDriver, type SqlValue, sqlNumber } from "@kantel/sql";
import type { NewestCursor } from "./collection.ts";
import { type StoredSandbox, UNDELETED_SANDBOX_STATES } from "./sandboxes.ts";
import {
	type SavedSnapshotDisk,
	SNAPSHOT_DEPENDENT_FIELDS,
	type SnapshotsStore,
	type StoredSnapshot,
	sandboxSnapshotDependencies,
} from "./snapshots.ts";
import { fieldsObject, numberField, parse, snapshotOf, sqlCollection, textField, withoutNulls } from "./sql.ts";

const SAVED_SNAPSHOT_DISK_FIELDS = ["ref", "hostId", "sandboxId", "sandboxType", "sizeBytes"] as const;

/** `SnapshotsStore` in SQL. */
export function sqlSnapshots(driver: SqlDriver): SnapshotsStore {
	const postgres = driver.dialect === "postgres";
	const accountIs = `${textField(postgres, "accountId")} = ?`;
	const snapshotCreated = numberField(postgres, "createdAt");
	const snapshotExpires = numberField(postgres, "expiresAt");
	const snapshotNotDeleting = `${textField(postgres, "state")} != 'deleting'`;
	const snapshotBySandbox = `${textField(postgres, "sandboxId")} = ?`;
	const snapshotByKind = `${textField(postgres, "kind")} = ?`;
	const undeletedStateList = UNDELETED_SANDBOX_STATES.map((state) => `'${state}'`).join(", ");
	const expiredAutomaticSql = `SELECT data FROM compute_api_records
		WHERE kind = 'snapshots'
			AND ${textField(postgres, "kind")} = 'automatic'
			AND ${textField(postgres, "state")} = 'ready'
			AND ${snapshotExpires} IS NOT NULL
			AND ${snapshotExpires} <= ?
		ORDER BY ${postgres ? "seq" : "+seq"}`;
	// Those that name one of the snapshots asked for: whether each depends on it is `sandboxSnapshotDependencies`'s to say.
	const undeleted = `kind = 'sandboxes' AND ${textField(postgres, "state")} IN (${undeletedStateList})`;
	const named = (["latestSnapshotId", "pausedSnapshotId", "source.snapshotId", "upgrading.snapshotId"] as const)
		.map((path) => (postgres ? `(doc #>> '{${path.replace(".", ",")}}')` : `json_extract(data, '$.${path}')`))
		.map((id) => `${id} IN (SELECT id FROM wanted)`)
		.join(" OR ");
	const snapshotDependentsSql = postgres
		? `WITH wanted AS (SELECT value AS id FROM jsonb_array_elements_text(CAST(? AS jsonb)) AS t(value)),
			undeleted AS MATERIALIZED (SELECT compute_api_jsonb(data) AS doc FROM compute_api_records WHERE ${undeleted})
			SELECT ${fieldsObject(true, SNAPSHOT_DEPENDENT_FIELDS)} AS data FROM undeleted WHERE ${named}`
		: `WITH wanted(id) AS (SELECT value FROM json_each(?))
			SELECT ${fieldsObject(false, SNAPSHOT_DEPENDENT_FIELDS)} AS data FROM compute_api_records
			WHERE ${undeleted} AND (${named})`;
	return {
		snapshots: sqlCollection(driver, "snapshots"),
		async snapshotUses(accountId, snapshotIds) {
			const uses = new Map<string, number>();
			const wanted = new Set(snapshotIds);
			if (wanted.size === 0) return uses;
			// The IDs as one JSON array, so one statement whatever their number. The few upgraded are all read, and counted
			// for both the snapshots they name.
			const isWanted = postgres
				? "= ANY (ARRAY(SELECT jsonb_array_elements_text(CAST(? AS jsonb))))"
				: "IN (SELECT value FROM json_each(?))";
			const [source, upgraded] = [snapshotOf(postgres, "source"), snapshotOf(postgres, "upgradedFrom")];
			const snapshotted = `kind = 'sandboxes' AND ${accountIs} AND (${source} IS NOT NULL OR ${upgraded} IS NOT NULL)`;
			const rows = await driver.query(
				`SELECT source, upgraded, COUNT(*) AS uses FROM (
					SELECT ${source} AS source, NULL AS upgraded FROM compute_api_records
						WHERE ${snapshotted} AND ${upgraded} IS NULL AND ${source} ${isWanted}
					UNION ALL
					SELECT ${source}, ${upgraded} FROM compute_api_records WHERE ${snapshotted} AND ${upgraded} > ''
				) AS named GROUP BY source, upgraded`,
				[accountId, JSON.stringify([...wanted]), accountId],
			);
			for (const row of rows) {
				for (const id of [row.source, row.upgraded]) {
					if (typeof id === "string" && wanted.has(id)) uses.set(id, (uses.get(id) ?? 0) + sqlNumber(row.uses));
				}
			}
			return uses;
		},
		async listSnapshotsPage(where, { limit, after }) {
			const take = Math.max(1, limit);
			// Narrow by sandboxId alone when given so SQLite chooses the sandbox index rather than scanning the account.
			const clauses: string[] = [];
			const params: SqlValue[] = [];
			if (where.sandboxId !== undefined) {
				clauses.push(snapshotBySandbox);
				params.push(where.sandboxId);
			} else if (where.kind !== undefined) {
				clauses.push(accountIs, snapshotByKind);
				params.push(where.accountId, where.kind);
			} else {
				clauses.push(accountIs);
				params.push(where.accountId);
			}
			clauses.push(snapshotNotDeleting);
			if (after !== undefined) {
				clauses.push(`${snapshotCreated} <= ? AND (${snapshotCreated} < ? OR seq < ?)`);
				params.push(after.at, after.at, after.seq);
			}
			params.push(take);
			const sql = `SELECT data, ${snapshotCreated} AS created_at, seq FROM compute_api_records
				WHERE kind = 'snapshots' AND ${clauses.join(" AND ")}
				ORDER BY ${snapshotCreated} DESC, seq DESC
				LIMIT ?`;
			const rows = await driver.query(sql, params);
			const items: StoredSnapshot[] = [];
			for (const row of rows) {
				const snapshot = parse<StoredSnapshot>(row);
				if (
					snapshot.accountId === where.accountId &&
					(where.sandboxId === undefined || snapshot.sandboxId === where.sandboxId) &&
					(where.kind === undefined || snapshot.kind === where.kind) &&
					snapshot.state !== "deleting"
				) {
					items.push(snapshot);
				}
			}
			const last = rows.at(-1);
			return {
				items,
				...(rows.length === take && last !== undefined
					? { next: { at: sqlNumber(last.created_at), seq: sqlNumber(last.seq) } satisfies NewestCursor }
					: {}),
			};
		},
		async listSavedSnapshotsForDisk() {
			const refField = textField(postgres, "ref");
			const stateField = textField(postgres, "state");
			const where = `kind = 'snapshots' AND ${textField(postgres, "kind")} = 'saved' AND ${stateField} IN ('creating', 'ready', 'failed') AND ${refField} IS NOT NULL`;
			const sql = postgres
				? `WITH matched AS MATERIALIZED (
					SELECT compute_api_jsonb(data) AS doc FROM compute_api_records WHERE ${where}
				)
				SELECT ${fieldsObject(true, SAVED_SNAPSHOT_DISK_FIELDS)} AS data FROM matched`
				: `SELECT ${fieldsObject(false, SAVED_SNAPSHOT_DISK_FIELDS)} AS data FROM compute_api_records WHERE ${where}`;
			const rows = await driver.query(sql);
			return rows.map((row) => withoutNulls(parse<SavedSnapshotDisk>(row)));
		},
		async listExpiredAutomaticSnapshots(at) {
			return (await driver.query(expiredAutomaticSql, [at])).map((row) => parse<StoredSnapshot>(row));
		},
		async snapshotDependents(snapshotIds) {
			const wanted = new Set(snapshotIds);
			if (wanted.size === 0) return new Set();
			const rows = await driver.query(snapshotDependentsSql, [JSON.stringify([...wanted])]);
			return new Set(
				rows
					.flatMap((row) => sandboxSnapshotDependencies(withoutNulls(parse<StoredSandbox>(row))))
					.filter((id) => wanted.has(id)),
			);
		},
		async snapshotRefCounts(refs) {
			const counts = new Map<string, number>();
			const wanted = new Set(refs);
			if (wanted.size === 0) return counts;
			const refField = textField(postgres, "ref");
			const isWanted = postgres
				? "= ANY (ARRAY(SELECT jsonb_array_elements_text(CAST(? AS jsonb))))"
				: "IN (SELECT value FROM json_each(?))";
			const rows = await driver.query(
				`SELECT ${refField} AS ref, COUNT(*) AS count FROM compute_api_records
					WHERE kind = 'snapshots' AND ${refField} ${isWanted}
					GROUP BY ${refField}`,
				[JSON.stringify([...wanted])],
			);
			for (const row of rows) {
				if (typeof row.ref === "string") counts.set(row.ref, sqlNumber(row.count));
			}
			return counts;
		},
	};
}
