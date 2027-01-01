/** The places of an account's sandboxes in SQL (`sandbox-places.ts`): counted in the statement that takes one. */
import { type SqlDriver, type SqlRow, sqlNumber } from "@kantel/sql";
import { ACTIVE_SANDBOX_STATES, type SandboxPlacesStore, takesPlace } from "./sandbox-places.ts";
import type { StoredSandbox } from "./sandboxes.ts";
import { type Bound, nextSeq, parse, SELECT_VERSIONED, UPDATE_ATTEMPTS, UPDATE_VERSIONED } from "./sql.ts";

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
	const takingTurns = (accountId: string): readonly Bound[] =>
		postgres ? [{ sql: "SELECT pg_advisory_xact_lock(731610201, hashtext(?))", params: [accountId] }] : [];
	/** Runs `write` in its turn on the account, then `rest` with it, and answers the rows `write` wrote: none when refused. */
	const inTurn = async (accountId: string, write: Bound, rest: readonly Bound[] = []): Promise<readonly SqlRow[]> => {
		const turn = takingTurns(accountId);
		if (turn.length + rest.length === 0) return driver.query(write.sql, write.params);
		if (driver.batchQuery === undefined) throw new Error("The compute store needs a SQL driver with batchQuery");
		const answers = await driver.batchQuery([...turn, write, ...rest]);
		return answers[turn.length] ?? [];
	};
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
		WHERE kind = 'sandboxes' AND id = ? AND version = ? AND data = ? AND (${countActiveSandboxesSql}) < ? RETURNING id`;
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
				const written =
					limit === undefined ? await driver.query(write.sql, write.params) : await inTurn(accountId, write);
				return written.length > 0;
			}
			const rest = records
				.slice(1)
				.map((record) => ({ sql: insertSandboxFollowSql, params: [...rowOf(record), first.id] }));
			return (await inTurn(accountId, insert([first]), rest)).length > 0;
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
			const read = async () => (await driver.query(SELECT_VERSIONED, ["sandboxes", id]))[0];
			let row = await read();
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				if (row === undefined) return undefined;
				const current = parse<StoredSandbox>(row);
				const next = change(current);
				if (next === undefined) return undefined;
				const data = JSON.stringify(next);
				const was = [id, sqlNumber(row.version), String(row.data)] as const;
				const taking = takesPlace(current, next);
				const written = taking
					? await inTurn(current.accountId, {
							sql: updateSandboxIfUnderLimitSql,
							params: [data, ...was, current.accountId, limit],
						})
					: await driver.query(UPDATE_VERSIONED, [data, "sandboxes", ...was]);
				// Answered as a later `get` would read it.
				if (written.length > 0) return JSON.parse(data) as StoredSandbox;
				row = await read();
				// Still as it was read: the limit refused it. Else another write came first, and it is made on that.
				const same = row !== undefined && sqlNumber(row.version) === was[1] && String(row.data) === was[2];
				if (taking && same) return "full";
			}
			throw new Error(`The sandbox ${id} kept changing while it was updated; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
	};
}
