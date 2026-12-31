/** The places of an account's sandboxes in SQL (`sandbox-places.ts`): counted in the statement that takes one. */
import { type SqlDriver, sqlNumber } from "@kantel/sql";
import { ACTIVE_SANDBOX_STATES, type SandboxPlacesStore, takesPlace } from "./sandbox-places.ts";
import type { StoredSandbox } from "./sandboxes.ts";
import { type Bound, nextSeq, parse, SELECT_DATA, SELECT_VERSIONED, UPDATE_ATTEMPTS, UPDATE_VERSIONED } from "./sql.ts";

/** `SandboxPlacesStore` in SQL. */
export function sqlSandboxPlaces(driver: SqlDriver): SandboxPlacesStore {
	const postgres = driver.dialect === "postgres";
	const activeStateList = ACTIVE_SANDBOX_STATES.map((state) => `'${state}'`).join(", ");
	const countActiveSandboxesSql = postgres
		? `SELECT COUNT(*) AS count FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND (compute_api_jsonb(data) ->> 'accountId') = ?
				AND (compute_api_jsonb(data) ->> 'state') IN (${activeStateList})`
		: `SELECT COUNT(*) AS count FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND json_extract(data, '$.accountId') = ?
				AND json_extract(data, '$.state') IN (${activeStateList})`;
	/**
	 * First in a batch that takes places of an account's (`ACTIVE_SANDBOX_STATES`): a lock on the account for its
	 * transaction, so of two at once on Postgres the second counts what the first took. SQLite has one writer at a time.
	 */
	const takingTurns = (accountId: string) =>
		postgres ? [{ sql: "SELECT pg_advisory_xact_lock(731610201, hashtext(?))", params: [accountId] }] : [];
	const sandboxSeqExpr = nextSeq(postgres, "sandboxes");
	/**
	 * New sandboxes, all or none: in one statement on Postgres, and one each on SQLite (whose `MAX(seq)` a statement reads
	 * once), all but the first only once that is in. With `limited`, while their account has places for them all.
	 */
	const insertSandboxesSql = (count: number, limited: boolean): string =>
		`INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT 'sandboxes', made.id, ${sandboxSeqExpr}, 1, made.data
			FROM (${Array(count).fill("SELECT CAST(? AS TEXT) AS id, CAST(? AS TEXT) AS data").join(" UNION ALL ")}) AS made
			${limited ? `WHERE (${countActiveSandboxesSql}) + ? <= ?` : ""} RETURNING id`;
	// `UPDATE_VERSIONED`, only while the sandbox's account has a place left (it holds none itself yet).
	const updateSandboxIfUnderLimitSql = `UPDATE compute_api_records SET data = ?, version = version + 1
		WHERE kind = 'sandboxes' AND id = ? AND version = ? AND data = ? AND (${countActiveSandboxesSql}) < ?`;
	const sandboxThere = "EXISTS (SELECT 1 FROM compute_api_records WHERE kind = 'sandboxes' AND id = ?)";
	const insertSandboxFollowSql = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT 'sandboxes', ?, ${sandboxSeqExpr}, 1, ? WHERE ${sandboxThere}`;
	return {
		async countActiveSandboxes(accountId) {
			const [row] = await driver.query(countActiveSandboxesSql, [accountId]);
			return row === undefined ? 0 : sqlNumber(row.count);
		},
		async insertSandboxesWithinLimit(records, accountId, limit) {
			const first = records[0];
			if (first === undefined) return true;
			const rowOf = (record: StoredSandbox) => [record.id, JSON.stringify(record)];
			const insert = (rows: readonly StoredSandbox[]): Bound => ({
				sql: insertSandboxesSql(rows.length, limit !== undefined),
				params: [...rows.flatMap(rowOf), ...(limit === undefined ? [] : [accountId, records.length, limit])],
			});
			// One statement on Postgres, and on SQLite where there is but one.
			if (records.length === 1 || postgres) {
				const write = insert(records);
				if (!postgres || limit === undefined) return (await driver.query(write.sql, write.params)).length > 0;
				// Its turn on the account comes first, in a statement of its own, so this one counts what the last turn took.
				await driver.batch([...takingTurns(accountId), write]);
			} else {
				const rest = records
					.slice(1)
					.map((record) => ({ sql: insertSandboxFollowSql, params: [...rowOf(record), first.id] }));
				await driver.batch([insert([first]), ...rest]);
			}
			return (await driver.query(SELECT_DATA, ["sandboxes", first.id])).length > 0;
		},
		async withdrawSandboxes(ids) {
			if (ids.length === 0) return [];
			const deleted = await driver.query(
				`DELETE FROM compute_api_records WHERE kind = 'sandboxes' AND id IN (${ids.map(() => "?").join(", ")}) AND ${
					postgres ? "(compute_api_jsonb(data) ->> 'createdOwed') = 'true'" : "json_extract(data, '$.createdOwed') = 1"
				} RETURNING data`,
				ids,
			);
			return deleted.map((row) => parse<StoredSandbox>(row));
		},
		async updateSandboxWithinLimit(id, change, limit) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, ["sandboxes", id]);
				if (row === undefined) return undefined;
				const current = parse<StoredSandbox>(row);
				const next = change(current);
				if (next === undefined) return undefined;
				if (!takesPlace(current, next)) {
					const written = await driver.query(UPDATE_VERSIONED, [
						JSON.stringify(next),
						"sandboxes",
						id,
						sqlNumber(row.version),
						String(row.data),
					]);
					if (written.length > 0) return next;
					continue;
				}
				// A batch answers nothing, so whether this write landed is read back by its own ID, which the record keeps
				// through whatever changes it next.
				const placeId = crypto.randomUUID();
				const data = JSON.stringify({ ...next, placeId });
				await driver.batch([
					...takingTurns(current.accountId),
					{
						sql: updateSandboxIfUnderLimitSql,
						params: [data, id, sqlNumber(row.version), String(row.data), current.accountId, limit],
					},
				]);
				const [after] = await driver.query(SELECT_VERSIONED, ["sandboxes", id]);
				if (after === undefined) return undefined;
				if (parse<StoredSandbox>(after).placeId === placeId) return JSON.parse(data) as StoredSandbox;
				// Still as it was read: the limit refused it. Else another write came first, and it is made on that.
				if (sqlNumber(after.version) === sqlNumber(row.version) && String(after.data) === String(row.data))
					return "full";
			}
			throw new Error(`The sandbox ${id} kept changing while it was updated; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
	};
}
