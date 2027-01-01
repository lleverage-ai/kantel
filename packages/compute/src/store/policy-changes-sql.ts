/** Policy changes in SQL (`store/policy-changes.ts`), each written with what it changed in one statement or batch. */
import { type SqlDriver, sqlNumber } from "@kantel/sql";
import { accountHolding } from "./closed-accounts.ts";
import type { PolicyChangesStore, PolicyCollection, StoredPolicyChange } from "./policy-changes.ts";
import {
	ACCOUNT_OPEN,
	type Bound,
	DELETE_VERSIONED,
	insertSql,
	nextSeq,
	parse,
	refuseClosed,
	SELECT_VERSIONED,
	sqlCollection,
	UPDATE_ATTEMPTS,
	UPDATE_VERSIONED,
	uniqueOf,
} from "./sql.ts";

const POLICY_CHANGES = "policyChanges";

/** `PolicyChangesStore` in SQL. */
export function sqlPolicyChanges(driver: SqlDriver): PolicyChangesStore {
	const postgres = driver.dialect === "postgres";

	/**
	 * Runs `write`, which answers a row when it lands, with `owed`: both land, or neither does. Postgres has one statement
	 * do both. SQLite runs a batch, `owed` first and only while `when` holds: it has one writer at a time, so what `when`
	 * finds is what `write` does.
	 */
	async function together(write: Bound, when: Bound, owed: StoredPolicyChange): Promise<boolean> {
		const params = [owed.id, JSON.stringify(owed)];
		if (postgres) {
			const rows = await driver.query(
				`WITH landed AS (${write.sql}),
				owed AS (
					INSERT INTO compute_api_records (kind, id, seq, version, data)
					SELECT '${POLICY_CHANGES}', CAST(? AS text), ${nextSeq(true)}, 1, CAST(? AS text)
					WHERE EXISTS (SELECT 1 FROM landed)
				)
				SELECT id FROM landed`,
				[...write.params, ...params],
			);
			return rows.length > 0;
		}
		// Every SQLite driver answers its batches' rows.
		if (driver.batchQuery === undefined) throw new Error("The compute store needs a SQLite driver with batchQuery");
		const answers = await driver.batchQuery([
			{
				sql: `INSERT INTO compute_api_records (kind, id, seq, version, data)
					SELECT '${POLICY_CHANGES}', ?, ${nextSeq(false, POLICY_CHANGES)}, 1, ? WHERE ${when.sql}`,
				params: [...params, ...when.params],
			},
			write,
		]);
		return (answers[1]?.length ?? 0) > 0;
	}

	function policyCollection<T extends { readonly id: string }>(kind: string): PolicyCollection<T> {
		const collection = sqlCollection<T>(driver, kind);
		const there = "SELECT 1 FROM compute_api_records WHERE kind = ? AND id = ?";
		return {
			...collection,
			async insert(record, owes) {
				if (owes === undefined) return collection.insert(record);
				const accountId = accountHolding(kind, record) ?? "";
				const write = insertSql(driver, kind, record, "leave");
				const when = { sql: `NOT EXISTS (${there}) AND ${ACCOUNT_OPEN}`, params: [kind, record.id, accountId] };
				const landed = await together(write, when, owes).catch((error: unknown) => uniqueOf(kind, error));
				if (!landed) await refuseClosed(driver, accountId);
				return landed;
			},
			async update(id, change, expected, owes) {
				if (owes === undefined) return collection.update(id, change, expected);
				for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
					const [row] = await driver.query(SELECT_VERSIONED, [kind, id]);
					if (row === undefined) return undefined;
					const next = change(parse<T>(row));
					if (next === undefined) return undefined;
					const data = JSON.stringify(next);
					const [version, was] = [sqlNumber(row.version), String(row.data)];
					const write = { sql: UPDATE_VERSIONED, params: [data, kind, id, version, was] };
					const when = { sql: `EXISTS (${there} AND version = ? AND data = ?)`, params: [kind, id, version, was] };
					const written = JSON.parse(data) as T;
					const owed = owes(written);
					const landed =
						owed === undefined
							? driver.query(write.sql, write.params).then((rows) => rows.length > 0)
							: together(write, when, owed);
					if (await landed.catch((error: unknown) => uniqueOf(kind, error))) return written;
				}
				throw new Error(
					`The ${kind} record kept changing while it was updated; gave up after ${UPDATE_ATTEMPTS} tries`,
				);
			},
			async delete(id, owes) {
				if (owes === undefined) return collection.delete(id);
				for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
					const [row] = await driver.query(SELECT_VERSIONED, [kind, id]);
					if (row === undefined) return false;
					const params = [kind, id, sqlNumber(row.version), String(row.data)];
					const when = { sql: `EXISTS (${there} AND version = ? AND data = ?)`, params };
					if (await together({ sql: DELETE_VERSIONED, params }, when, owes(parse<T>(row)))) return true;
				}
				throw new Error(
					`The ${kind} record kept changing while it was deleted; gave up after ${UPDATE_ATTEMPTS} tries`,
				);
			},
		};
	}

	return {
		proxies: policyCollection("proxies"),
		environments: policyCollection("environments"),
		policyChanges: sqlCollection(driver, POLICY_CHANGES),
	};
}
