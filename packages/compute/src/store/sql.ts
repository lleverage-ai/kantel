/**
 * What the SQL store's parts share: the statements every kind's records are read and written with, one kind's
 * `Collection` over them (`sqlCollection`), and fields of a record's JSON in SQL. An index of `schema.ts` serves a read
 * only while both say a field the same way, so what an index is of, beyond a plain field, is said here for both.
 */
import { type SqlDriver, type SqlRow, type SqlValue, sqlNumber } from "@kantel/sql";
import { accountClosed, accountHolding } from "./closed-accounts.ts";
import {
	type Collection,
	type CursorsStore,
	hasLabels,
	matchAnyFilter,
	matchFilter,
	UniqueViolation,
} from "./collection.ts";

/** Whether `error` is a unique-constraint violation: Postgres's SQLSTATE 23505, or SQLite's (and D1's) message. */
function isUniqueViolation(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { code, message } = error as { code?: unknown; message?: unknown };
	return (
		code === "23505" ||
		(typeof message === "string" && /UNIQUE constraint failed|duplicate key value violates unique/i.test(message))
	);
}

/** Maximum bound values in a generated `IN (...)` list: stays safely below Cloudflare SQLite/D1's 100-parameter cap. */
export const SQL_IN_CHUNK = 80;
/** The most labels a list looks for in SQL, as each binds two values; every one is checked on what that finds. */
const SQL_LABELS = 8;

/** Splits `items` into slices of at most `size` elements so generated `IN (...)` lists stay under the parameter cap. */
export function chunksOf<T>(items: readonly T[], size = SQL_IN_CHUNK): T[][] {
	const step = Math.max(1, size);
	const out: T[][] = [];
	for (let from = 0; from < items.length; from += step) out.push(items.slice(from, from + step));
	return out;
}

/** Writes an `update` retries after losing to another writer, before it gives up. */
export const UPDATE_ATTEMPTS = 50;
/** A field `list` may filter on in SQL: it is written into the statement, so nothing but a plain name. */
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

export const SELECT_DATA = "SELECT data FROM compute_api_records WHERE kind = ? AND id = ?";
export const SELECT_VERSIONED = "SELECT data, version FROM compute_api_records WHERE kind = ? AND id = ?";
/**
 * Writes only over the record as it was read, its version and its data both, and answers a row only when it did. The
 * version alone isn't enough: a record deleted and inserted again starts at version 1 again, so a write that read the
 * first could land on the second, computed from what the first held (a bundle's deleted generation, say). With its data
 * too, the record it lands on holds exactly what was read, so the write is the one it would have made reading that.
 */
export const UPDATE_VERSIONED =
	"UPDATE compute_api_records SET data = ?, version = version + 1 WHERE kind = ? AND id = ? AND version = ? AND data = ? RETURNING id";
/** Writes only over the record exactly as the caller expected it, and answers a row only when it did. */
export const UPDATE_IF_SAME =
	"UPDATE compute_api_records SET data = ?, version = version + 1 WHERE kind = ? AND id = ? AND data = ? RETURNING id";
const DELETE_ONE = "DELETE FROM compute_api_records WHERE kind = ? AND id = ? RETURNING id";
/** Deletes only the record as it was read, its version and its data both (`UPDATE_VERSIONED`), and answers a row only when it did. */
export const DELETE_VERSIONED =
	"DELETE FROM compute_api_records WHERE kind = ? AND id = ? AND version = ? AND data = ? RETURNING id";

/** Whether `value` contains a NUL or UTF-16 surrogate that `compute_api_jsonb` replaces with U+FFFD on Postgres. */
function hasUncastableJsonChar(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code === 0 || (code >= 0xd800 && code <= 0xdfff)) return true;
	}
	return false;
}

/** A field of a record, as text, in SQL: of the row's own `data`, or of `data` as another table or alias has it. */
export const textField = (postgres: boolean, name: string, data = "data"): string =>
	postgres ? `(compute_api_jsonb(${data}) ->> '${name}')` : `json_extract(${data}, '$.${name}')`;
/** A field of a record, as a number, in SQL: of the row's own `data`, or of `data` as another table or alias has it. */
export const numberField = (postgres: boolean, name: string, data = "data"): string =>
	postgres ? `(compute_api_jsonb(${data}) ->> '${name}')::double precision` : `json_extract(${data}, '$.${name}')`;
/** Is one of the values of a JSON array, bound as one parameter: so one statement, however many they are. */
export const inJson = (postgres: boolean): string =>
	postgres
		? "= ANY (ARRAY(SELECT jsonb_array_elements_text(CAST(? AS jsonb))))"
		: "IN (SELECT value FROM json_each(?))";
/** A new record's place in its kind, in SQL. On SQLite its kind is `kind`, or bound where the statement doesn't say it. */
export const nextSeq = (postgres: boolean, kind?: string): string =>
	postgres
		? "nextval('compute_api_records_seq')"
		: `(SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = ${kind === undefined ? "?" : `'${kind}'`})`;
/**
 * A SQLite `WITH base AS (...)` CTE giving a kind's highest `seq` (or `0`) for a multi-row insert
 * (`base.seq + each.key + 1`). Uses `ORDER BY seq DESC LIMIT 1` inside a scalar subquery so SQLite seeks
 * `compute_api_records_order` in O(log N) instead of scanning the kind (or a partial index) as `COALESCE(MAX(seq), 0)`
 * inside a CTE co-routine does.
 */
export function sqliteBaseSeqCte(kind: string): string {
	if (!FIELD_NAME.test(kind)) throw new Error(`A compute record kind is a plain name, not ${JSON.stringify(kind)}`);
	return `WITH base AS (
				SELECT COALESCE((SELECT seq FROM compute_api_records WHERE kind = '${kind}' ORDER BY seq DESC LIMIT 1), 0) AS seq
			)`;
}
/** When a sandbox's last run ended, in SQL: NULL while it is open, or when it never ran. A deleted one's have all ended. */
export const lastRunEnd = (postgres: boolean): string =>
	postgres
		? "((compute_api_jsonb(data) -> 'runs' -> -1 ->> 'to')::double precision)"
		: "json_extract(data, '$.runs[#-1].to')";
/** The snapshot a sandbox was made from (`source`), or upgraded into (`upgradedFrom`), in SQL. */
export const snapshotOf = (postgres: boolean, field: "source" | "upgradedFrom"): string =>
	postgres ? `(compute_api_jsonb(data) -> '${field}' ->> 'snapshotId')` : `json_extract(data, '$.${field}.snapshotId')`;
/** A record's labels in SQL, on SQLite: as text, which an index can hold and `json_extract` then look in. */
export const SQLITE_LABELS = "CAST(json_extract(data, '$.labels') AS TEXT)";
/** `outboxDue`, in SQL. */
export const outboxDueSql = (postgres: boolean): string =>
	`COALESCE(${numberField(postgres, "claimedUntil")}, ${numberField(postgres, "createdAt")})`;
/** Some fields of a record, as one JSON object, so the rest of it is never read out: on Postgres, of its `doc`. */
export const fieldsObject = (postgres: boolean, fields: readonly string[]): string =>
	postgres
		? `jsonb_build_object(${fields.map((name) => `'${name}', doc -> '${name}'`).join(", ")})::text`
		: `json_object(${fields.map((name) => `'${name}', json_extract(data, '$.${name}')`).join(", ")})`;
/** A record read as a JSON object built in SQL, where a field it doesn't have comes as null. */
export const withoutNulls = <T extends object>(record: T): T =>
	Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null)) as T;

export const parse = <T>(row: { readonly [column: string]: unknown }): T => JSON.parse(String(row.data)) as T;

/** Whether `error` is a unique-constraint violation, answered as `UniqueViolation`; else it is thrown as it is. */
export function uniqueOf(kind: string, error: unknown): never {
	if (isUniqueViolation(error)) throw new UniqueViolation(kind);
	throw error;
}

/** A statement and what it binds. */
export type Bound = { readonly sql: string; readonly params: readonly SqlValue[] };

/**
 * One kind of record in `compute_api_records`. Postgres numbers `seq` from a sequence; SQLite takes one more than the
 * kind's highest inside the insert, which is safe because SQLite (D1 too) has one writer at a time.
 */
export function sqlCollection<T extends { readonly id: string }>(driver: SqlDriver, kind: string): Collection<T> {
	if (!FIELD_NAME.test(kind)) throw new Error(`A compute record kind is a plain name, not ${JSON.stringify(kind)}`);
	const postgres = driver.dialect === "postgres";
	const field = (name: string) => {
		if (!FIELD_NAME.test(name)) throw new Error(`A compute record has no field ${JSON.stringify(name)} to list by`);
		if (name === "id") return "id";
		return textField(postgres, name);
	};
	// The kind as a literal, not a parameter: a partial index (`WHERE kind = 'sandboxes'`) is one SQLite can use only
	// when the statement itself says the kind, and it is a plain name (above), so it is safe in the statement.
	const ofKind = `kind = '${kind}'`;
	/**
	 * Oldest first. On SQLite a read that filters sorts what it finds (`+seq`, which no index can answer, so none is
	 * chosen for it) rather than walking the kind in `seq` order: with no statistics SQLite took avoiding the sort over
	 * every index that narrows the rows but doesn't end in `seq` straight after the fields it matches (an account's
	 * sandboxes in several states, a key by its secret's hash), and read and parsed every record of the kind, deleted
	 * sandboxes and all, to answer a handful. A read of the whole kind still walks it in order. Postgres plans by its
	 * statistics, so it is asked for `seq` as before.
	 */
	const select = (clauses: readonly string[], params: readonly SqlValue[]) =>
		driver.query(
			`SELECT seq, data FROM compute_api_records WHERE ${[ofKind, ...clauses].join(" AND ")} ORDER BY ${
				!postgres && clauses.length > 0 ? "+seq" : "seq"
			}`,
			params,
		);
	/** A write, its refusal by a unique index (an environment's name) answered as `UniqueViolation`. */
	const write = async (sql: string, params: readonly SqlValue[]) => {
		try {
			return await driver.query(sql, params);
		} catch (error) {
			uniqueOf(kind, error);
		}
	};
	const matchPredicate = (
		where: Partial<T> | undefined,
		options?: Parameters<Collection<T>["hasAny"]>[1],
	): {
		readonly predicate: string;
		readonly params: SqlValue[];
		readonly exactInSql: boolean;
		readonly empty: boolean;
	} => {
		const clauses: string[] = [];
		const params: SqlValue[] = [];
		let exactInSql = true;
		for (const [name, value] of Object.entries(where ?? {})) {
			if (value === undefined) continue;
			const column = field(name);
			if (typeof value === "boolean") {
				clauses.push(`${column} = ?`);
				params.push(postgres ? (value ? "true" : "false") : value ? 1 : 0);
				continue;
			}
			if (typeof value !== "string" || (postgres && hasUncastableJsonChar(value))) {
				exactInSql = false;
				continue;
			}
			clauses.push(`${column} = ?`);
			params.push(value);
		}
		for (const [name, values] of Object.entries(options?.anyOf ?? {}) as [string, readonly unknown[] | undefined][]) {
			if (values === undefined) continue;
			if (values.length === 0) return { predicate: "", params: [], exactInSql: true, empty: true };
			const column = field(name);
			if (!values.every((value): value is string => typeof value === "string")) {
				exactInSql = false;
				continue;
			}
			if (postgres && values.some(hasUncastableJsonChar)) {
				exactInSql = false;
				continue;
			}
			const distinct = [...new Set(values)];
			if (distinct.length === 1) {
				clauses.push(`${column} = ?`);
				params.push(distinct[0]!);
			} else if (params.length + distinct.length > SQL_IN_CHUNK) {
				clauses.push(`${column} ${inJson(postgres)}`);
				params.push(JSON.stringify(distinct));
			} else {
				clauses.push(`${column} IN (${distinct.map(() => "?").join(", ")})`);
				params.push(...distinct);
			}
		}
		for (const [name, values] of Object.entries(options?.exclude ?? {}) as [string, readonly unknown[] | undefined][]) {
			if (values === undefined || values.length === 0) continue;
			const column = field(name);
			if (!values.every((value): value is string => typeof value === "string")) {
				exactInSql = false;
				continue;
			}
			if (postgres && values.some(hasUncastableJsonChar)) {
				exactInSql = false;
				continue;
			}
			const distinct = [...new Set(values)];
			if (params.length + distinct.length > SQL_IN_CHUNK) {
				clauses.push(`(${column} IS NULL OR NOT (${column} ${inJson(postgres)}))`);
				params.push(JSON.stringify(distinct));
			} else {
				clauses.push(`(${column} IS NULL OR ${column} NOT IN (${distinct.map(() => "?").join(", ")}))`);
				params.push(...distinct);
			}
		}
		for (const name of options?.absent ?? []) {
			const column = field(name);
			clauses.push(`${column} IS NULL`);
		}
		return { predicate: [ofKind, ...clauses].join(" AND "), params, exactInSql, empty: false };
	};
	return {
		async get(id) {
			const [row] = await driver.query(SELECT_DATA, [kind, id]);
			return row === undefined ? undefined : parse<T>(row);
		},
		async put(record) {
			const { sql, params } = insertSql(driver, kind, record, "replace");
			if ((await write(sql, params)).length === 0) throw accountClosed();
		},
		async insert(record) {
			const { sql, params } = insertSql(driver, kind, record, "leave");
			if ((await write(sql, params)).length > 0) return true;
			await refuseClosed(driver, accountHolding(kind, record));
			return false;
		},
		async update(id, change, expected) {
			// The caller's copy first: one statement, written only if the stored JSON is still exactly that copy's (every
			// write stores `JSON.stringify` of the record, so an unchanged record compares equal).
			if (expected !== undefined && expected.id === id) {
				const was = JSON.stringify(expected);
				const next = change(JSON.parse(was) as T);
				if (next !== undefined) {
					const data = JSON.stringify(next);
					const written = await write(UPDATE_IF_SAME, [data, kind, id, was]);
					if (written.length > 0) return JSON.parse(data) as T;
				}
			}
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, [kind, id]);
				if (row === undefined) return undefined;
				const next = change(parse<T>(row));
				if (next === undefined) return undefined;
				const data = JSON.stringify(next);
				const written = await write(UPDATE_VERSIONED, [data, kind, id, sqlNumber(row.version), String(row.data)]);
				// Answered as a later `get` would read it.
				if (written.length > 0) return JSON.parse(data) as T;
			}
			throw new Error(`The ${kind} record kept changing while it was updated; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
		async delete(id) {
			const rows = await driver.query(DELETE_ONE, [kind, id]);
			return rows.length > 0;
		},
		async deleteIf(id, should) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, [kind, id]);
				if (row === undefined || !should(parse<T>(row))) return false;
				const deleted = await driver.query(DELETE_VERSIONED, [kind, id, sqlNumber(row.version), String(row.data)]);
				if (deleted.length > 0) return true;
			}
			throw new Error(`The ${kind} record kept changing while it was deleted; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
		async list(where, anyOf) {
			// String and boolean fields narrow the rows in SQL; numbers only in the check below, which every row passes
			// through so the answer is the memory store's.
			const whereClauses: string[] = [];
			const whereParams: SqlValue[] = [];
			for (const [name, value] of Object.entries(where ?? {})) {
				if (value === undefined) continue;
				const column = field(name);
				if (typeof value === "boolean") {
					whereClauses.push(`${column} = ?`);
					whereParams.push(postgres ? (value ? "true" : "false") : value ? 1 : 0);
					continue;
				}
				if (typeof value !== "string" || (postgres && hasUncastableJsonChar(value))) continue;
				whereClauses.push(`${column} = ?`);
				whereParams.push(value);
			}
			const anyOfFields: { readonly column: string; readonly values: readonly string[] }[] = [];
			for (const [name, values] of Object.entries(anyOf ?? {}) as [string, readonly unknown[] | undefined][]) {
				if (values === undefined) continue;
				if (values.length === 0) return [];
				const column = field(name);
				if (!values.every((value): value is string => typeof value === "string")) continue;
				if (postgres && values.some(hasUncastableJsonChar)) continue;
				anyOfFields.push({ column, values: [...new Set(values)] });
			}
			// Lists too long for a statement to bind each value, as SQLite takes only so many, are bound as JSON, one each.
			const bound = whereParams.length + anyOfFields.reduce((sum, { values }) => sum + values.length, 0);
			const long = bound > SQL_IN_CHUNK;
			const clauses = anyOfFields.map(
				({ column, values }) => `${column} ${long ? inJson(postgres) : `IN (${values.map(() => "?").join(", ")})`}`,
			);
			const listed = anyOfFields.flatMap(({ values }) => (long ? [JSON.stringify(values)] : values));
			const rows = await select([...whereClauses, ...clauses], [...whereParams, ...listed]);
			const keep = matchFilter(where, anyOf);
			return rows.map((row) => parse<T>(row)).filter(keep);
		},
		async hasAny(where, options) {
			const { predicate, params, exactInSql, empty } = matchPredicate(where, options);
			if (empty) return false;
			if (exactInSql) {
				const rows = await driver.query(`SELECT 1 FROM compute_api_records WHERE ${predicate} LIMIT 1`, params);
				return rows.length > 0;
			}
			const rows = await driver.query(`SELECT data FROM compute_api_records WHERE ${predicate}`, params);
			const keep = matchAnyFilter(where, options);
			return rows.some((row) => keep(parse<T>(row)));
		},
		async count(where, options) {
			const { predicate, params, exactInSql, empty } = matchPredicate(where, options);
			if (empty) return 0;
			if (exactInSql) {
				const [row] = await driver.query(
					`SELECT COUNT(*) AS count FROM compute_api_records WHERE ${predicate}`,
					params,
				);
				return sqlNumber(row?.count);
			}
			const rows = await driver.query(`SELECT data FROM compute_api_records WHERE ${predicate}`, params);
			const keep = matchAnyFilter(where, options);
			let total = 0;
			for (const row of rows) if (keep(parse<T>(row))) total += 1;
			return total;
		},
		async listNewest(where, options) {
			const limit = Math.max(1, options.limit);
			const without = postgres ? [] : (options.without ?? []).map((name) => `'$.${name}'`);
			const kept = (column: string) =>
				without.length === 0 ? column : `json_remove(${column}, ${without.join(", ")}) AS data`;
			const eqClauses = (fields: Partial<T> | undefined): { clauses: string[]; params: SqlValue[] } => {
				const clauses: string[] = [];
				const params: SqlValue[] = [];
				for (const [name, value] of Object.entries(fields ?? {})) {
					if (value === undefined) continue;
					const column = field(name);
					if (typeof value === "boolean") {
						clauses.push(`${column} = ?`);
						params.push(postgres ? (value ? "true" : "false") : value ? 1 : 0);
						continue;
					}
					if (typeof value !== "string" || (postgres && hasUncastableJsonChar(value))) continue;
					clauses.push(`${column} = ?`);
					params.push(value);
				}
				return { clauses, params };
			};
			const base = eqClauses(where);
			const extra = eqClauses(options.filter);
			const anyOfFields: { readonly column: string; readonly values: readonly string[] }[] = [];
			for (const [name, values] of Object.entries(options.anyOf ?? {}) as [string, readonly unknown[] | undefined][]) {
				if (values === undefined) continue;
				if (values.length === 0) return { items: [] };
				const column = field(name);
				if (!values.every((value): value is string => typeof value === "string")) continue;
				if (postgres && values.some(hasUncastableJsonChar)) continue;
				const distinct = [...new Set(values)];
				if (distinct.length === 1) {
					base.clauses.push(`${column} = ?`);
					base.params.push(distinct[0]!);
				} else {
					anyOfFields.push({ column, values: distinct });
				}
			}
			const [multi, ...otherLists] = anyOfFields.sort((a, b) => b.values.length - a.values.length);
			for (const list of otherLists) {
				extra.clauses.push(`${list.column} IN (${list.values.map(() => "?").join(", ")})`);
				extra.params.push(...list.values);
			}
			// The first labels narrow the rows here, and each is checked below. On Postgres it is looked for in the record's text, which
			// is as `JSON.stringify` wrote it: reading the record as JSON takes several times as long.
			for (const [name, value] of Object.entries(options.labels ?? {}).slice(0, SQL_LABELS)) {
				const key = JSON.stringify(name);
				if (postgres) {
					extra.clauses.push("strpos(data, ?) > 0");
					extra.params.push(`${key}:${JSON.stringify(value)}`);
				} else if (key === `"${name}"` && !hasUncastableJsonChar(value)) {
					extra.clauses.push(`json_extract(${SQLITE_LABELS}, ?) = ?`);
					extra.params.push(`$.${key}`, value);
				}
			}

			// Bounded `seq` window when `since` accompanies an unindexed filter (e.g. `listEvents` with `type` + `since`):
			// scans at most `scanLimit` index entries per step and stops as soon as the window's oldest row falls below `since`.
			if (options.since !== undefined && extra.clauses.length > 0 && multi === undefined) {
				if (!FIELD_NAME.test(options.since.field)) {
					throw new Error(`A compute record has no field ${JSON.stringify(options.since.field)} to bound by`);
				}
				const sinceExpr = numberField(postgres, options.since.field);
				const scanLimit = Math.min(500, Math.max(limit * 4, 200));
				const scanClauses = [ofKind, ...base.clauses, ...(options.beforeSeq !== undefined ? ["seq < ?"] : [])];
				const scanParams: SqlValue[] = [
					...base.params,
					...(options.beforeSeq !== undefined ? [options.beforeSeq] : []),
					scanLimit,
				];
				const rows = await driver.query(
					`WITH scanned AS MATERIALIZED (
						SELECT seq, data FROM compute_api_records
						WHERE ${scanClauses.join(" AND ")}
						ORDER BY seq DESC
						LIMIT ?
					),
					matched AS (
						SELECT seq, data FROM scanned
						WHERE ${[...extra.clauses, `${sinceExpr} >= ?`].join(" AND ")}
						ORDER BY seq DESC
						LIMIT ?
					),
					edge AS (
						SELECT seq, ${sinceExpr} AS at, (SELECT COUNT(*) FROM scanned) AS total
						FROM scanned
						ORDER BY seq ASC
						LIMIT 1
					)
					SELECT 0 AS is_edge, seq, data, NULL AS at, NULL AS total FROM matched
					UNION ALL
					SELECT 1 AS is_edge, seq, NULL AS data, at, total FROM edge
					ORDER BY is_edge ASC, seq DESC`,
					[...scanParams, ...extra.params, options.since.at, limit],
				);
				const matchedRows: SqlRow[] = [];
				let edgeRow: SqlRow | undefined;
				for (const row of rows) {
					if (sqlNumber(row.is_edge) === 1) edgeRow = row;
					else matchedRows.push(row);
				}
				if (edgeRow === undefined) return { items: [] };
				const items: T[] = [];
				const keepBase = matchFilter(where, options.anyOf);
				const keepExtra = matchFilter(options.filter);
				for (const row of matchedRows) {
					const record = parse<T>(row);
					if (keepBase(record) && keepExtra(record) && hasLabels(record, options.labels)) items.push(record);
				}
				let nextBeforeSeq: number | undefined;
				if (matchedRows.length === limit) {
					const lastMatched = matchedRows.at(-1);
					if (lastMatched !== undefined) nextBeforeSeq = sqlNumber(lastMatched.seq);
				} else {
					const total = sqlNumber(edgeRow.total);
					const edgeAt = edgeRow.at === null || edgeRow.at === undefined ? undefined : Number(edgeRow.at);
					if (total >= scanLimit && (edgeAt === undefined || edgeAt >= options.since.at)) {
						nextBeforeSeq = sqlNumber(edgeRow.seq);
					}
				}
				return {
					items,
					...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
				};
			}

			// Multi-value indexed seek (e.g. `sandboxes` across `ACTIVE_SANDBOX_STATES` or `LISTED_STATES`): the newest
			// `limit` of each value, merged, so deleted rows are never scanned. Postgres stops at the page as it merges.
			// SQLite takes no more than 5 `UNION ALL` arms on D1, so it is given the values as JSON, and merges their places,
			// from the index alone where that has what is asked for, before it reads the page's rows.
			let rows: readonly SqlRow[];
			if (multi !== undefined) {
				const seqClause = options.beforeSeq !== undefined ? ["seq < ?"] : [];
				const seqParam: SqlValue[] = options.beforeSeq !== undefined ? [options.beforeSeq] : [];
				const newestOf = (columns: string, value: string) => `SELECT ${columns} FROM compute_api_records
					WHERE ${[ofKind, ...base.clauses, `${multi.column} = ${value}`, ...extra.clauses, ...seqClause].join(" AND ")}
					ORDER BY seq DESC LIMIT ?`;
				rows = postgres
					? await driver.query(
							`SELECT seq, data FROM (${multi.values
								.map((_, index) => `SELECT * FROM (${newestOf("seq, data", "?")}) AS b${index}`)
								.join(" UNION ALL ")}) AS merged ORDER BY seq DESC LIMIT ?`,
							[...multi.values.flatMap((value) => [...base.params, value, ...extra.params, ...seqParam, limit]), limit],
						)
					: await driver.query(
							`SELECT r.seq, ${kept("r.data")} FROM (
								SELECT place.value AS seq FROM json_each(?) AS asked, json_each((
									SELECT json_group_array(seq) FROM (${newestOf("seq", "asked.value")})
								)) AS place ORDER BY place.value DESC LIMIT ?
							) AS top CROSS JOIN compute_api_records AS r ON r.${ofKind} AND r.seq = top.seq ORDER BY top.seq DESC`,
							[JSON.stringify(multi.values), ...base.params, ...extra.params, ...seqParam, limit, limit],
						);
			} else {
				const clauses = [...base.clauses, ...extra.clauses, ...(options.beforeSeq !== undefined ? ["seq < ?"] : [])];
				const params: SqlValue[] = [
					...base.params,
					...extra.params,
					...(options.beforeSeq !== undefined ? [options.beforeSeq] : []),
					limit,
				];
				rows = await driver.query(
					`SELECT seq, ${kept("data")} FROM compute_api_records WHERE ${[ofKind, ...clauses].join(" AND ")} ORDER BY seq DESC LIMIT ?`,
					params,
				);
			}

			const items: T[] = [];
			const keepBase = matchFilter(where, options.anyOf);
			const keepExtra = matchFilter(options.filter);
			let hitSince = false;
			for (const row of rows) {
				const record = parse<T>(row);
				if (options.since !== undefined) {
					const value = (record as { readonly [key: string]: unknown })[options.since.field];
					if (typeof value === "number" && value < options.since.at) {
						hitSince = true;
						break;
					}
				}
				if (!keepBase(record) || !keepExtra(record)) continue;
				if (!hasLabels(record, options.labels)) continue;
				items.push(record);
			}
			const last = rows.at(-1);
			return {
				items,
				...(!hitSince && rows.length === limit && last !== undefined ? { nextBeforeSeq: sqlNumber(last.seq) } : {}),
			};
		},
	};
}

/**
 * Whether the account bound is open (`closed-accounts.ts`), by its row's own key. Told by its text, as a name's quotes are
 * escaped there, so none can look like the field.
 */
export const ACCOUNT_OPEN = `EXISTS (
	SELECT 1 FROM compute_api_records account
	WHERE account.kind = 'accounts' AND account.id = ? AND account.data NOT LIKE '%"closedAt":%'
)`;

/** Refuses a write that answered no row where that is because its account isn't open (`ACCOUNT_OPEN`). */
export async function refuseClosed(driver: SqlDriver, accountId: string | undefined): Promise<void> {
	if (accountId === undefined) return;
	if ((await driver.query(`SELECT 1 AS yes WHERE ${ACCOUNT_OPEN}`, [accountId])).length === 0) throw accountClosed();
}

/**
 * A new record's statement, written only while `accountId`, if any, is open: a row comes back where it landed. One
 * already there is replaced, keeping its `seq` (`Collection.put`), or else left alone (`Collection.insert`): one
 * statement, so of two inserts at once exactly one gets its row back.
 */
export function insertSql(
	driver: SqlDriver,
	kind: string,
	record: { readonly id: string },
	there: "replace" | "leave",
	accountId = accountHolding(kind, record),
): Bound {
	const postgres = driver.dialect === "postgres";
	const data = JSON.stringify(record);
	const row = `?, ?, ${nextSeq(postgres)}, 1, ?`;
	return {
		sql: `INSERT INTO compute_api_records (kind, id, seq, version, data)
			${accountId === undefined ? `VALUES (${row})` : `SELECT ${row} WHERE ${ACCOUNT_OPEN}`}
			ON CONFLICT (kind, id) DO ${
				there === "replace" ? "UPDATE SET data = excluded.data, version = compute_api_records.version + 1" : "NOTHING"
			} RETURNING id`,
		params: [kind, record.id, ...(postgres ? [] : [kind]), data, ...(accountId === undefined ? [] : [accountId])],
	};
}

/** `CursorsStore` in SQL. */
export function sqlCursors(driver: SqlDriver): CursorsStore {
	const postgres = driver.dialect === "postgres";
	return {
		async seqOf(kind, id, of) {
			const [[field, owner]] = Object.entries(of) as [[string, string]];
			const owned = textField(postgres, field);
			const [row] = await driver.query(
				`SELECT seq FROM compute_api_records WHERE kind = ? AND id = ? AND ${owned} = ?`,
				[kind, id, owner],
			);
			return row === undefined ? undefined : sqlNumber(row.seq);
		},
	};
}

/** Deletes up to `limit` (one at least) of a kind's records that `where` finds, by what it binds; answers how many went. */
export async function deleteSome(
	driver: SqlDriver,
	kind: string,
	where: string,
	params: readonly SqlValue[],
	limit: number,
): Promise<number> {
	const rows = await driver.query(
		`DELETE FROM compute_api_records
			WHERE kind = '${kind}' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = '${kind}' AND ${where}
				LIMIT ?
			) RETURNING id`,
		[...params, Math.max(1, limit)],
	);
	return rows.length;
}
