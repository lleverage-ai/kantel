/** The egress log in SQL (`store/egress.ts`). */
import { type SqlDriver, type SqlValue, sqlNumber } from "@kantel/sql";
import type { NewestCursor } from "./collection.ts";
import type {
	AccountEgressRow,
	EgressEntryFilter,
	EgressReads,
	EgressStore,
	EgressWrites,
	StoredEgressEntry,
} from "./egress.ts";
import { ACCOUNT_OPEN, chunksOf, parse, sqlCollection, textField } from "./sql.ts";

/** Batched egress log inserts, SQL-side per-sandbox trimming, and bounded cursor pruning for deleted sandboxes. */
function sqlEgressWrites(driver: SqlDriver): EgressWrites {
	const postgres = driver.dialect === "postgres";
	// One batch of an account's at a time on Postgres, whichever gateway's, held until it is committed: so its entries get
	// their places in the order they can be read, and a reader of what arrives (`EgressReads.arrived`) passes none that
	// turns up behind it. In one statement, as each would wait for the last. (A gateway from before this takes no turn,
	// until it is upgraded.)
	const takingTurns = "SELECT pg_advisory_xact_lock(731610202, hashtext(?))";
	// One statement per batch on both dialects: Postgres uses the shared sequence, SQLite reads `MAX(seq)` once and
	// numbers each entry by its array index so order is preserved without N statements or N MAX lookups. Gated on
	// `ACCOUNT_OPEN` so nothing lands once the account has closed.
	const insertAllSql = postgres
		? `INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT 'egress', entry.id, nextval('compute_api_records_seq'), 1, entry.data FROM (
				SELECT made ->> 0 AS id, made ->> 1 AS data
				FROM jsonb_array_elements(CAST(? AS jsonb)) WITH ORDINALITY AS each (made, nth) ORDER BY nth
			) AS entry
			WHERE ${ACCOUNT_OPEN}
			ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, version = compute_api_records.version + 1
			RETURNING id`
		: `WITH base AS (
				SELECT COALESCE(MAX(seq), 0) AS seq FROM compute_api_records WHERE kind = 'egress'
			)
			INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT 'egress', json_extract(each.value, '$[0]'), base.seq + each.key + 1, 1, json_extract(each.value, '$[1]')
			FROM base, json_each(?) AS each
			WHERE ${ACCOUNT_OPEN}
			ORDER BY each.key
			ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, version = compute_api_records.version + 1
			RETURNING id`;
	// Retain the newest `maxEntries` by event time (`at DESC`), with later arrival (`seq DESC`) breaking ties — matching `egressLog`.
	const trimSql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'egress' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'egress' AND (compute_api_jsonb(data) ->> 'sandboxId') = ?
				ORDER BY (compute_api_jsonb(data) ->> 'at')::double precision DESC, seq DESC
				OFFSET ?
			)`
		: `DELETE FROM compute_api_records
			WHERE kind = 'egress' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'egress' AND json_extract(data, '$.sandboxId') = ?
				ORDER BY json_extract(data, '$.at') DESC, seq DESC
				LIMIT -1 OFFSET ?
			)`;
	const deleteForSandboxSql = postgres
		? "DELETE FROM compute_api_records WHERE kind = 'egress' AND (compute_api_jsonb(data) ->> 'sandboxId') = ?"
		: "DELETE FROM compute_api_records WHERE kind = 'egress' AND json_extract(data, '$.sandboxId') = ?";
	const scanDeletedSql = postgres
		? `SELECT e.seq, e.id,
				((compute_api_jsonb(e.data) ->> 'at')::double precision < ? AND (s.id IS NULL OR (compute_api_jsonb(s.data) ->> 'state') = 'deleted')) AS expired
			FROM compute_api_records e
			LEFT JOIN compute_api_records s
				ON s.kind = 'sandboxes' AND s.id = (compute_api_jsonb(e.data) ->> 'sandboxId')
			WHERE e.kind = 'egress' AND e.seq > ?
			ORDER BY e.seq ASC
			LIMIT ?`
		: `SELECT e.seq, e.id,
				(json_extract(e.data, '$.at') < ? AND (s.id IS NULL OR json_extract(s.data, '$.state') = 'deleted')) AS expired
			FROM compute_api_records e
			LEFT JOIN compute_api_records s
				ON s.kind = 'sandboxes' AND s.id = json_extract(e.data, '$.sandboxId')
			WHERE e.kind = 'egress' AND e.seq > ?
			ORDER BY e.seq ASC
			LIMIT ?`;
	return {
		async append(entries) {
			const [first] = entries;
			if (first === undefined) return false;
			const payload = JSON.stringify(entries.map((entry) => [entry.id, JSON.stringify(entry)]));
			if (postgres) {
				if (driver.batchQuery === undefined)
					throw new Error("The compute store needs a Postgres driver with batchQuery");
				const results = await driver.batchQuery([
					{ sql: takingTurns, params: [first.accountId] },
					{ sql: insertAllSql, params: [payload, first.accountId] },
				]);
				return (results[1]?.length ?? 0) > 0;
			}
			const rows = await driver.query(insertAllSql, [payload, first.accountId]);
			return rows.length > 0;
		},
		async trim(sandboxId, maxEntries) {
			await driver.query(trimSql, [sandboxId, Math.max(0, maxEntries)]);
		},
		async deleteForSandbox(sandboxId) {
			await driver.query(deleteForSandboxSql, [sandboxId]);
		},
		async pruneDeleted(afterSeq, before, limit) {
			const batch = Math.max(1, Math.min(limit, 500));
			let rows: readonly Record<string, unknown>[];
			const expiredIds: string[] = [];
			rows = await driver.query(scanDeletedSql, [before, afterSeq, batch]);
			if (rows.length === 0) return { removed: 0, nextAfterSeq: afterSeq, done: true };
			for (const row of rows) {
				if (row.expired === true || row.expired === 1 || row.expired === "1") expiredIds.push(String(row.id));
			}
			if (expiredIds.length > 0) {
				const deletes = chunksOf(expiredIds).map((chunk) => ({
					sql: `DELETE FROM compute_api_records WHERE kind = 'egress' AND id IN (${chunk.map(() => "?").join(", ")})`,
					params: chunk,
				}));
				await driver.batch(deletes);
			}
			const last = rows.at(-1);
			return {
				removed: expiredIds.length,
				nextAfterSeq: last === undefined ? afterSeq : sqlNumber(last.seq),
				done: rows.length < batch,
			};
		},
	};
}

/**
 * `EgressReads`. A log's places come from `egress_by_sandbox_at` alone, however many logs in one statement, each seeking
 * to its own; an account's newest-first pages from `egress_by_account_at`; what arrived in an account, from
 * `egress_by_account` alone, which has them in the order they did. What arrived in one sandbox is looked for among its
 * own places, as many as its log is kept to, and only that is read.
 */
function sqlEgressReads(driver: SqlDriver): EgressReads {
	const postgres = driver.dialect === "postgres";
	const sandboxId = textField(postgres, "sandboxId");
	const accountId = textField(postgres, "accountId");
	const at = postgres ? "((compute_api_jsonb(data) ->> 'at')::double precision)" : "json_extract(data, '$.at')";
	const filterPredicate = (
		filter: Pick<EgressEntryFilter, "decision" | "swapped"> | undefined,
		data: string,
	): { readonly clause?: string; readonly params: SqlValue[] } => {
		if (filter === undefined) return { params: [] };
		const clauses: string[] = [];
		const params: SqlValue[] = [];
		if (filter.decision !== undefined) {
			clauses.push(`${textField(postgres, "decision", data)} = ?`);
			params.push(filter.decision);
		}
		if (filter.swapped !== undefined) {
			const hasSwapped = postgres
				? `(jsonb_typeof(compute_api_jsonb(${data}) -> 'swapped') = 'array' AND jsonb_array_length(compute_api_jsonb(${data}) -> 'swapped') > 0)`
				: `COALESCE(json_array_length(${data}, '$.swapped'), 0) > 0`;
			clauses.push(filter.swapped ? hasSwapped : `NOT (${hasSwapped})`);
		}
		return clauses.length === 0 ? { params: [] } : { clause: clauses.join(" AND "), params };
	};
	/** The places in one log, asked for as `[sandboxId, at, seq]`: those strictly past that place. */
	const placesOf = (asked: (index: number) => string) => `SELECT ${at} AS at, seq FROM compute_api_records
			WHERE kind = 'egress' AND ${sandboxId} = ${asked(0)} AND ${at} <= ${asked(1)}
				AND (${at} < ${asked(1)} OR seq < ${asked(2)})
			ORDER BY ${at} DESC, seq DESC LIMIT ?`;
	const placesSql = postgres
		? `SELECT log.nth - 1 AS log, place.at, place.seq
			FROM jsonb_array_elements(CAST(? AS jsonb)) WITH ORDINALITY AS log (asked, nth)
			CROSS JOIN LATERAL (${placesOf((index) => (index === 0 ? "(log.asked ->> 0)" : `(log.asked ->> ${index})::${index === 1 ? "double precision" : "bigint"}`))}) AS place`
		: `SELECT log.key AS log, (
				SELECT json_group_array(json_array(at, seq)) FROM (${placesOf((index) => `json_extract(log.value, '$[${index}]')`)})
			) AS places
			FROM json_each(?) AS log`;
	// On Postgres each is looked up on its own (`LIMIT`), or a planner with few statistics reads the whole kind for them.
	const atSql = postgres
		? `SELECT entry.seq, entry.data FROM jsonb_array_elements_text(CAST(? AS jsonb)) AS asked (seq)
			CROSS JOIN LATERAL (
				SELECT seq, data FROM compute_api_records WHERE kind = 'egress' AND seq = asked.seq::bigint LIMIT 1
			) AS entry`
		: "SELECT seq, data FROM compute_api_records WHERE kind = 'egress' AND seq IN (SELECT value FROM json_each(?))";
	const newestOfAccountSql = `SELECT id FROM compute_api_records WHERE kind = 'egress' AND ${accountId} = ? ORDER BY seq DESC LIMIT 1`;
	// `seq + 0`, which no index has in order: else either planner may walk every log from the newest for this one's.
	const newestOfSandboxSql = `SELECT id FROM compute_api_records WHERE kind = 'egress' AND seq = (
			SELECT max(seq + 0) FROM compute_api_records WHERE kind = 'egress' AND ${sandboxId} = ?
		) LIMIT 1`;
	/**
	 * Those past `from`, each log's in the order of its own index, so that is the one read; more than `LIMIT` are none.
	 * `+seq`: SQLite, with no statistics, else walks every log from there for one sandbox's.
	 */
	const arrivedSql = (one: boolean, from: string) => `SELECT seq, id, data FROM compute_api_records
		WHERE kind = 'egress' AND ${one ? sandboxId : accountId} = ? AND ${one && !postgres ? "+seq" : "seq"} > ${from}
		ORDER BY ${one ? `${at} DESC, seq DESC` : "seq"} LIMIT ?`;
	const fromLastSql = (one: boolean) => `SELECT seq, id, data FROM compute_api_records
			WHERE kind = 'egress' AND id = ?
		UNION ALL SELECT seq, id, data FROM (
			${arrivedSql(one, "(SELECT seq FROM compute_api_records WHERE kind = 'egress' AND id = ?)")}
		) AS entry`;
	return {
		async places(logs, take) {
			if (logs.length === 0) return [];
			const end = Number.MAX_SAFE_INTEGER;
			const asked = JSON.stringify(
				logs.map(({ sandboxId, after }) => [sandboxId, after?.at ?? end, after?.seq ?? end]),
			);
			const found: NewestCursor[][] = logs.map(() => []);
			for (const row of await driver.query(placesSql, postgres ? [asked, take] : [take, asked])) {
				const places = found[sqlNumber(row.log)];
				if (postgres) places?.push({ at: Number(row.at), seq: sqlNumber(row.seq) });
				else for (const [at, seq] of JSON.parse(String(row.places)) as [number, number][]) places?.push({ at, seq });
			}
			for (const places of found) places.sort((a, b) => b.at - a.at || b.seq - a.seq);
			return found;
		},
		async at(seqs, filter) {
			if (seqs.length === 0) return new Map();
			const data = postgres ? "entry.data" : "data";
			const { clause, params: filterParams } = filterPredicate(filter, data);
			const params: SqlValue[] = [JSON.stringify(seqs), ...filterParams];
			let sql = atSql;
			if (clause !== undefined) {
				const kept = filter?.keepSeq === undefined ? clause : `((${clause}) OR ${postgres ? "entry.seq" : "seq"} = ?)`;
				if (filter?.keepSeq !== undefined) params.push(filter.keepSeq);
				sql = postgres ? `${atSql} WHERE ${kept}` : `${atSql} AND ${kept}`;
			}
			const rows = await driver.query(sql, params);
			return new Map(rows.map((row) => [sqlNumber(row.seq), parse<StoredEgressEntry>(row)]));
		},
		async accountEntries(account, { after, limit, filter }) {
			const take = Math.max(0, limit);
			if (take === 0) return [];
			const { clause, params: filterParams } = filterPredicate(filter, "data");
			const cursorClause = after === undefined ? "" : ` AND ${at} <= ? AND (${at} < ? OR seq < ?)`;
			const cursorParams: SqlValue[] = after === undefined ? [] : [after.at, after.at, after.seq];
			const sql =
				clause === undefined
					? `SELECT seq, data FROM compute_api_records
						WHERE kind = 'egress' AND ${accountId} = ?${cursorClause}
						ORDER BY ${at} DESC, seq DESC
						LIMIT ?`
					: `SELECT seq, id, ${at} AS at, ${sandboxId} AS sandbox_id,
							CASE WHEN ${clause} THEN data ELSE NULL END AS data
						FROM compute_api_records
						WHERE kind = 'egress' AND ${accountId} = ?${cursorClause}
						ORDER BY ${at} DESC, seq DESC
						LIMIT ?`;
			const rows = await driver.query(sql, [...filterParams, account, ...cursorParams, take]);
			return rows.map((row): AccountEgressRow => {
				const seq = sqlNumber(row.seq);
				if (row.data !== null && row.data !== undefined) {
					const entry = parse<StoredEgressEntry>(row);
					return { seq, id: entry.id, at: entry.at, sandboxId: entry.sandboxId, entry };
				}
				return {
					seq,
					id: String(row.id),
					at: Number(row.at),
					sandboxId: String(row.sandbox_id),
				};
			});
		},
		async arrivals({ accountId, sandboxId }) {
			const [row] = await (sandboxId === undefined
				? driver.query(newestOfAccountSql, [accountId])
				: driver.query(newestOfSandboxSql, [sandboxId]));
			return row === undefined ? "" : String(row.id);
		},
		async arrived({ accountId, sandboxId }, last, limit) {
			// An account's entries get their places in the order they are committed (`sqlEgressWrites`), so none turns up behind
			// one read. The last read is read again with them, in one statement: while it is there, SQLite, whose next place is
			// the last there is and one more, has given no place before it again.
			const one = sandboxId !== undefined;
			const log = sandboxId ?? accountId;
			const rows = await (last === ""
				? driver.query(arrivedSql(one, "0"), [log, limit + 1])
				: driver.query(fromLastSql(one), [last, log, last, limit + 1]));
			// Whose it is, is checked here: asked in SQL, a planner with few statistics looks through the account for it.
			const from = rows.find((row) => row.id === last);
			if (last !== "" && (from === undefined || parse<StoredEgressEntry>(from).accountId !== accountId))
				return undefined;
			const arrived = rows.filter((row) => row.id !== last).sort((a, b) => sqlNumber(a.seq) - sqlNumber(b.seq));
			if (arrived.length > limit) return undefined;
			return { entries: arrived.map((row) => parse<StoredEgressEntry>(row)), last: String(arrived.at(-1)?.id ?? last) };
		},
	};
}

/** `EgressStore` in SQL. */
export const sqlEgress = (driver: SqlDriver): EgressStore => ({
	egress: sqlCollection(driver, "egress"),
	egressWrites: sqlEgressWrites(driver),
	egressReads: sqlEgressReads(driver),
});
