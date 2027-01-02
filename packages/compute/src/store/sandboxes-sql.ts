/**
 * Sandboxes in SQL (`sandboxes.ts`): each read asks for only the fields it answers, by an index that has no deleted
 * ones where it wants none.
 */
import { type SqlDriver, type SqlValue, sqlNumber } from "@kantel/sql";
import type { StoredEvent } from "./events.ts";
import { type Landed, sqlSaying } from "./events-sql.ts";
import {
	type BaseSandbox,
	HOST_ALLOCATED_SANDBOX_STATES,
	type HostAllocatedSandbox,
	type HostConnectionSandbox,
	LOSS_RECOVERY_SANDBOX_STATES,
	type ReadSandbox,
	type SandboxCollection,
	type SandboxesStore,
	type SandboxRuns,
	type Says,
	type SeenSandbox,
	type SetUpSandbox,
	type StoredSandbox,
	UNDELETED_SANDBOX_STATES,
	type UnattributedSandbox,
} from "./sandboxes.ts";
import {
	type Bound,
	chunksOf,
	fieldsObject,
	inJson,
	lastRunEnd,
	parse,
	SELECT_VERSIONED,
	SQL_IN_CHUNK,
	sqlCollection,
	textField,
	UPDATE_ATTEMPTS,
	UPDATE_IF_SAME,
	UPDATE_VERSIONED,
	withoutNulls,
} from "./sql.ts";

const SANDBOX_RUNS_FIELDS = ["id", "type", "state", "runs", "resources", "shape", "size"] as const;
const HOST_ALLOCATED_FIELDS = ["hostId", "state", "type", "resources"] as const;
const SEEN_SANDBOX_FIELDS = [
	"id",
	"name",
	"accountId",
	"state",
	"hostId",
	"ownerUserId",
	"visibility",
	"createdBy",
] as const satisfies readonly (keyof SeenSandbox)[];
const READ_SANDBOX_FIELDS = [
	...SEEN_SANDBOX_FIELDS,
	"type",
	"resources",
	"losing",
	"deleteOwed",
	"recreating",
	"servedBefore",
] as const satisfies readonly (keyof ReadSandbox)[];
const SANDBOX_BASE_FIELDS = [
	"id",
	"hostId",
	"state",
	"base",
	"baseAt",
] as const satisfies readonly (keyof BaseSandbox)[];
const SET_UP_SANDBOX_FIELDS = [
	"id",
	"state",
	"startedAt",
	"egressRevision",
	"egressApplied",
	"pendingProvision",
] as const satisfies readonly (keyof SetUpSandbox)[];
const sandboxRunsObject = (postgres: boolean): string => fieldsObject(postgres, SANDBOX_RUNS_FIELDS);

/** Tells `says` of each of `events` once they have landed. */
export async function tellStored<Of>(
	says: Says<Of>,
	said: readonly { readonly event: StoredEvent; readonly of: Of }[],
	wanted: Landed["wanted"],
): Promise<void> {
	for (const [at, { event, of }] of said.entries()) await says.stored(event, of, wanted[at]);
}

/** The sandboxes' collection in SQL: `update` writes the events a change says (`Says`) with it. */
function sqlSandboxCollection(driver: SqlDriver): SandboxCollection {
	const kind = "sandboxes";
	const collection = sqlCollection<StoredSandbox>(driver, kind);
	const saying = sqlSaying(driver);
	/** Makes `change` over the record stored as `was`, at `version` where that was read; undefined where it isn't so now. */
	async function write(
		id: string,
		was: string,
		version: number | undefined,
		change: (current: StoredSandbox) => StoredSandbox | undefined,
		says: Says,
	): Promise<{ readonly written: StoredSandbox | undefined } | undefined> {
		// Callers must not mutate `before` (enforced by frozen records in `memorySandboxes`), so one parse suffices for
		// both `change` and `says.events`.
		const before = JSON.parse(was) as StoredSandbox;
		const next = change(before);
		if (next === undefined) return { written: undefined };
		const data = JSON.stringify(next);
		const written = JSON.parse(data) as StoredSandbox;
		const update: Bound =
			version === undefined
				? { sql: UPDATE_IF_SAME, params: [data, kind, id, was] }
				: { sql: UPDATE_VERSIONED, params: [data, kind, id, version, was] };
		const events = says.events(written, before);
		if (events.length === 0) {
			return (await driver.query(update.sql, update.params)).length > 0 ? { written } : undefined;
		}
		const asRead: Bound = {
			sql: `EXISTS (SELECT 1 FROM compute_api_records WHERE kind = '${kind}' AND id = ? AND data = ?${
				version === undefined ? "" : " AND version = ?"
			})`,
			params: [id, was, ...(version === undefined ? [] : [version])],
		};
		const { landed, wanted } =
			driver.dialect === "postgres"
				? await saying.together(update, events)
				: await saying.batch(asRead, events, update);
		if (!landed) return undefined;
		await tellStored(
			says,
			events.map((event) => ({ event, of: written })),
			wanted,
		);
		return { written };
	}
	return {
		...collection,
		async update(id, change, expected, says) {
			if (says === undefined) return collection.update(id, change, expected);
			// The caller's copy first, as `sqlCollection` tries it.
			if (expected !== undefined && expected.id === id) {
				const made = await write(id, JSON.stringify(expected), undefined, change, says);
				if (made?.written !== undefined) return made.written;
			}
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, [kind, id]);
				if (row === undefined) return undefined;
				const made = await write(id, String(row.data), sqlNumber(row.version), change, says);
				if (made !== undefined) return made.written;
			}
			throw new Error(`The sandbox ${id} kept changing while it was updated; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
	};
}

/** `SandboxesStore` in SQL. */
export function sqlSandboxes(driver: SqlDriver): SandboxesStore {
	const postgres = driver.dialect === "postgres";
	const accountIs = `${textField(postgres, "accountId")} = ?`;
	const stateIs = textField(postgres, "state");
	const runEnd = lastRunEnd(postgres);
	/** Some fields of each of an account's sandboxes but deleted ones. */
	const undeletedSql = (fields: readonly string[]) => {
		const undeleted = `kind = 'sandboxes' AND ${accountIs} AND ${stateIs} IN (${UNDELETED_SANDBOX_STATES.map((state) => `'${state}'`).join(", ")})`;
		return postgres
			? `WITH matched AS MATERIALIZED (
				SELECT compute_api_jsonb(data) AS doc FROM compute_api_records WHERE ${undeleted}
			)
			SELECT ${fieldsObject(true, fields)} AS data FROM matched`
			: `SELECT ${fieldsObject(false, fields)} AS data FROM compute_api_records WHERE ${undeleted}`;
	};
	// Found in the record's text, which only a field's own name can match (a quote in a value is escaped), so of the many
	// with none nothing is parsed.
	const toSetUp = `kind = 'sandboxes' AND id ${inJson(postgres)} AND ${postgres ? "strpos" : "instr"}(data, '"pendingProvision":[') > 0`;
	const sandboxesSetUpSql = postgres
		? `WITH matched AS MATERIALIZED (
				SELECT compute_api_jsonb(data) AS doc FROM compute_api_records WHERE ${toSetUp}
			)
			SELECT ${fieldsObject(true, SET_UP_SANDBOX_FIELDS)} AS data FROM matched`
		: `SELECT ${fieldsObject(false, SET_UP_SANDBOX_FIELDS)} AS data FROM compute_api_records WHERE ${toSetUp}`;
	const undeletedRunsSql = undeletedSql(SANDBOX_RUNS_FIELDS);
	const seenSandboxesSql = undeletedSql(SEEN_SANDBOX_FIELDS);
	const sandboxPortsSql = `SELECT ${
		postgres ? "(compute_api_jsonb(data) -> 'ports')::text" : "json_extract(data, '$.ports')"
	} AS ports FROM compute_api_records WHERE kind = 'sandboxes' AND id = ?`;
	const usingSql = { template: undeletedSql(["template"]), mounts: undeletedSql(["mounts"]) };
	// By the index's own order, so a page is a seek and a walk, with nothing sorted.
	const deletedRunsSql = postgres
		? `WITH matched AS MATERIALIZED (
				SELECT compute_api_jsonb(data) AS doc, ${runEnd} AS ended_at, seq FROM compute_api_records
				WHERE kind = 'sandboxes' AND ${accountIs} AND ${stateIs} = 'deleted' AND ${runEnd} >= ? AND (${runEnd} > ? OR seq > ?)
				ORDER BY ${runEnd}, seq LIMIT ?
			)
			SELECT ${sandboxRunsObject(true)} AS data, ended_at, seq FROM matched`
		: `SELECT ${sandboxRunsObject(false)} AS data, ${runEnd} AS ended_at, seq FROM compute_api_records
			WHERE kind = 'sandboxes' AND ${accountIs} AND ${stateIs} = 'deleted' AND ${runEnd} >= ? AND (${runEnd} > ? OR seq > ?)
			ORDER BY ${runEnd}, seq LIMIT ?`;
	const lossRecoveryStateList = LOSS_RECOVERY_SANDBOX_STATES.map((state) => `'${state}'`).join(", ");
	const listSandboxesForLossRecoverySql = postgres
		? `SELECT data FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND (compute_api_jsonb(data) ->> 'state') IN (${lossRecoveryStateList})
				AND ((compute_api_jsonb(data) -> 'recreating') IS NOT NULL OR (compute_api_jsonb(data) -> 'losing') IS NOT NULL OR (compute_api_jsonb(data) -> 'lostEvent') IS NOT NULL)
			ORDER BY seq`
		: `SELECT data FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND json_extract(data, '$.state') IN (${lossRecoveryStateList})
				AND (json_extract(data, '$.recreating') IS NOT NULL OR json_extract(data, '$.losing') IS NOT NULL OR json_extract(data, '$.lostEvent') IS NOT NULL)
			ORDER BY seq`;
	const undeletedStateList = UNDELETED_SANDBOX_STATES.map((state) => `'${state}'`).join(", ");
	const environmentSandboxCountsSql = postgres
		? `WITH matched AS MATERIALIZED (
				SELECT id, compute_api_jsonb(data) AS doc FROM compute_api_records
				WHERE kind = 'sandboxes' AND ${accountIs} AND ${stateIs} IN (${undeletedStateList})
			)
			SELECT env.id AS environment_id, COUNT(DISTINCT matched.id) AS count
			FROM matched
			CROSS JOIN LATERAL jsonb_array_elements_text(
				CASE
					WHEN jsonb_typeof(matched.doc -> 'environmentIds') = 'array' THEN matched.doc -> 'environmentIds'
					WHEN (matched.doc ->> 'environmentId') IS NOT NULL THEN jsonb_build_array(matched.doc ->> 'environmentId')
					ELSE '[]'::jsonb
				END
			) AS env(id)
			GROUP BY env.id`
		: `SELECT env.value AS environment_id, COUNT(DISTINCT compute_api_records.id) AS count
			FROM compute_api_records
			JOIN json_each(
				CASE
					WHEN json_type(data, '$.environmentIds') = 'array' THEN json_extract(data, '$.environmentIds')
					WHEN json_extract(data, '$.environmentId') IS NOT NULL THEN json_array(json_extract(data, '$.environmentId'))
					ELSE '[]'
				END
			) AS env
			WHERE kind = 'sandboxes'
				AND ${accountIs}
				AND ${stateIs} IN (${undeletedStateList})
				AND (json_extract(data, '$.environmentId') IS NOT NULL OR json_extract(data, '$.environmentIds') IS NOT NULL)
			GROUP BY env.value`;
	const listMicrovmsMissingPortsSql = postgres
		? `SELECT id FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND (compute_api_jsonb(data) ->> 'type') = 'microvm'
				AND (compute_api_jsonb(data) ->> 'state') <> 'deleted'
				AND COALESCE((compute_api_jsonb(data) -> 'capabilities' ->> 'ports')::boolean, false) = false`
		: `SELECT id FROM compute_api_records
			WHERE kind = 'sandboxes'
				AND json_extract(data, '$.type') = 'microvm'
				AND json_extract(data, '$.state') IN (${undeletedStateList})
				AND COALESCE(json_extract(data, '$.capabilities.ports'), 0) = 0`;
	const hostIs = `${textField(postgres, "hostId")} = ?`;
	const listHostConnectionSandboxesSql = postgres
		? `WITH matched AS MATERIALIZED (
				SELECT compute_api_jsonb(data) AS doc FROM compute_api_records
				WHERE kind = 'sandboxes' AND ${hostIs} AND ${stateIs} IN (${undeletedStateList})
			)
			SELECT ${fieldsObject(true, SEEN_SANDBOX_FIELDS)} AS data,
				((doc -> 'deleteOwed') IS NOT NULL) AS has_delete_owed
			FROM matched`
		: `SELECT ${fieldsObject(false, SEEN_SANDBOX_FIELDS)} AS data,
				(json_extract(data, '$.deleteOwed') IS NOT NULL) AS has_delete_owed
			FROM compute_api_records
			WHERE kind = 'sandboxes' AND ${hostIs} AND ${stateIs} IN (${undeletedStateList})`;
	return {
		sandboxes: sqlSandboxCollection(driver),
		async sandboxRuns(accountId, since, { limit, after }) {
			// The undeleted ones come with the first page, over its limit, and first: a sandbox may stop, resume or be deleted
			// as the pages are read, but a deleted one never changes again, so none slips between the two reads.
			const undeleted = after === undefined ? await driver.query(undeletedRunsSql, [accountId]) : [];
			const from = after ?? { endedAt: since, seq: Number.MAX_SAFE_INTEGER };
			const deleted = await driver.query(deletedRunsSql, [accountId, from.endedAt, from.endedAt, from.seq, limit]);
			const last = deleted.at(-1);
			return {
				items: [...undeleted, ...deleted].map((row) => withoutNulls(parse<SandboxRuns>(row))),
				...(deleted.length === limit && last !== undefined
					? { next: { endedAt: sqlNumber(last.ended_at), seq: sqlNumber(last.seq) } }
					: {}),
			};
		},
		async sandboxesRead(ids) {
			const parts = await Promise.all(
				chunksOf([...new Set(ids)]).map((part) => {
					const named = `kind = 'sandboxes' AND id IN (${part.map(() => "?").join(", ")})`;
					return driver.query(
						postgres
							? `WITH matched AS MATERIALIZED (
								SELECT compute_api_jsonb(data) AS doc FROM compute_api_records WHERE ${named}
							)
							SELECT ${fieldsObject(true, READ_SANDBOX_FIELDS)} AS data FROM matched`
							: `SELECT ${fieldsObject(false, READ_SANDBOX_FIELDS)} AS data FROM compute_api_records WHERE ${named}`,
						part,
					);
				}),
			);
			return parts.flat().map((row) => withoutNulls(parse<ReadSandbox>(row)));
		},
		async sandboxBases(ids) {
			const parts = await Promise.all(
				chunksOf([...new Set(ids)]).map((part) => {
					const named = `kind = 'sandboxes' AND id IN (${part.map(() => "?").join(", ")})`;
					return driver.query(
						postgres
							? `WITH matched AS MATERIALIZED (
								SELECT compute_api_jsonb(data) AS doc FROM compute_api_records WHERE ${named}
							)
							SELECT ${fieldsObject(true, SANDBOX_BASE_FIELDS)} AS data FROM matched`
							: `SELECT ${fieldsObject(false, SANDBOX_BASE_FIELDS)} AS data FROM compute_api_records WHERE ${named}`,
						part,
					);
				}),
			);
			return parts.flat().map((row) => withoutNulls(parse<BaseSandbox>(row)));
		},
		async sandboxesSetUp(ids) {
			const rows = await driver.query(sandboxesSetUpSql, [JSON.stringify(ids)]);
			return rows.map((row) => withoutNulls(parse<SetUpSandbox>(row)));
		},
		async sandboxPorts(id) {
			const [row] = await driver.query(sandboxPortsSql, [id]);
			return typeof row?.ports === "string" ? (JSON.parse(row.ports) as StoredSandbox["ports"]) : [];
		},
		async sandboxesSeen(accountId) {
			return (await driver.query(seenSandboxesSql, [accountId])).map((row) => withoutNulls(parse<SeenSandbox>(row)));
		},
		async sandboxesUsing<K extends "template" | "mounts">(accountId: string, field: K) {
			const rows = await driver.query(usingSql[field], [accountId]);
			return rows.map((row) => withoutNulls(parse<Pick<StoredSandbox, K>>(row)));
		},
		async environmentSandboxCounts(accountId) {
			const counts = new Map<string, number>();
			for (const row of await driver.query(environmentSandboxCountsSql, [accountId])) {
				if (typeof row.environment_id === "string") counts.set(row.environment_id, sqlNumber(row.count));
			}
			return counts;
		},
		async listMicrovmsMissingPorts() {
			const rows = await driver.query(listMicrovmsMissingPortsSql);
			return rows.map((row) => String(row.id));
		},
		async listSandboxesForLossRecovery() {
			const rows = await driver.query(listSandboxesForLossRecoverySql);
			return rows.map((row) => JSON.parse(String(row.data)) as StoredSandbox);
		},
		async listHostAllocatedSandboxes(hostIds) {
			if (hostIds !== undefined && hostIds.length === 0) return [];
			const distinct = hostIds === undefined ? undefined : [...new Set(hostIds)];
			const hostField = textField(postgres, "hostId");
			const nonErrorStates = HOST_ALLOCATED_SANDBOX_STATES.filter((state) => state !== "error")
				.map((state) => `'${state}'`)
				.join(", ");
			let hostClause = "";
			let hostParams: SqlValue[] = [];
			if (distinct !== undefined) {
				if (distinct.length === 1) {
					hostClause = ` AND ${hostField} = ?`;
					hostParams = distinct;
				} else if (distinct.length <= Math.floor(SQL_IN_CHUNK / 2)) {
					hostClause = ` AND ${hostField} IN (${distinct.map(() => "?").join(", ")})`;
					hostParams = distinct;
				} else {
					hostClause = ` AND ${hostField} ${inJson(postgres)}`;
					hostParams = [JSON.stringify(distinct)];
				}
			}
			const nonErrorWhere = `kind = 'sandboxes' AND ${stateIs} IN (${nonErrorStates})${hostClause}`;
			const owedErrorWhere = `kind = 'sandboxes' AND ${stateIs} = 'error'${hostClause}`;
			// Split non-error allocated states from `error` rows so historical non-owed `error` sandboxes are filtered by a
			// cheap substring check without re-parsing JSON on every row, then confirm the real `deleteOwed` field so
			// literals inside `env` never pass.
			const sql = postgres
				? `WITH matched AS MATERIALIZED (
					SELECT compute_api_jsonb(data) AS doc FROM compute_api_records WHERE ${nonErrorWhere}
					UNION ALL
					SELECT compute_api_jsonb(data) AS doc FROM compute_api_records
					WHERE ${owedErrorWhere} AND strpos(data, '"deleteOwed"') > 0
				)
				SELECT ${fieldsObject(true, HOST_ALLOCATED_FIELDS)} AS data,
					((doc -> 'deleteOwed') IS NOT NULL) AS has_delete_owed
				FROM matched
				WHERE (doc ->> 'state') <> 'error' OR (doc -> 'deleteOwed') IS NOT NULL`
				: `SELECT ${fieldsObject(false, HOST_ALLOCATED_FIELDS)} AS data,
					(json_extract(data, '$.deleteOwed') IS NOT NULL) AS has_delete_owed
				FROM compute_api_records WHERE ${nonErrorWhere}
				UNION ALL
				SELECT ${fieldsObject(false, HOST_ALLOCATED_FIELDS)} AS data,
					1 AS has_delete_owed
				FROM compute_api_records
				WHERE ${owedErrorWhere} AND instr(data, '"deleteOwed"') > 0 AND json_extract(data, '$.deleteOwed') IS NOT NULL`;
			const rows = await driver.query(sql, [...hostParams, ...hostParams]);
			const found: HostAllocatedSandbox[] = [];
			for (const row of rows) {
				const parsed = withoutNulls(parse<Omit<HostAllocatedSandbox, "hasDeleteOwed">>(row));
				const hasDeleteOwed = row.has_delete_owed === true || row.has_delete_owed === 1 || row.has_delete_owed === "1";
				found.push(hasDeleteOwed ? { ...parsed, hasDeleteOwed: true } : parsed);
			}
			return found;
		},
		async listHostConnectionSandboxes(hostId) {
			const rows = await driver.query(listHostConnectionSandboxesSql, [hostId]);
			const found: HostConnectionSandbox[] = [];
			for (const row of rows) {
				const parsed = withoutNulls(parse<SeenSandbox>(row));
				const hasDeleteOwed = row.has_delete_owed === true || row.has_delete_owed === 1 || row.has_delete_owed === "1";
				found.push(hasDeleteOwed ? { ...parsed, hasDeleteOwed: true } : parsed);
			}
			return found;
		},
		async listUnattributedSandboxes({ states, includeMoving = false, movingTo }) {
			if (states.length === 0) return [];
			const distinct = [...new Set(states)];
			const stateList = distinct.map((state) => `'${state}'`).join(", ");
			const hostField = textField(postgres, "hostId");
			const movingExpr = postgres ? "(compute_api_jsonb(data) -> 'moving')" : "json_extract(data, '$.moving')";
			const movingToExpr = postgres
				? "(compute_api_jsonb(data) -> 'moving' ->> 'to')"
				: "json_extract(data, '$.moving.to')";
			const params: SqlValue[] = [];
			let extra: string;
			if (movingTo !== undefined) {
				extra = `${movingToExpr} = ?`;
				params.push(movingTo);
			} else if (includeMoving) {
				extra = `(${hostField} IS NULL OR ${movingExpr} IS NOT NULL)`;
			} else {
				extra = `${hostField} IS NULL`;
			}
			const selectCols = includeMoving || movingTo !== undefined ? `id, ${movingToExpr} AS moving_to` : "id";
			const rows = await driver.query(
				`SELECT ${selectCols} FROM compute_api_records WHERE kind = 'sandboxes' AND ${stateIs} IN (${stateList}) AND ${extra}`,
				params,
			);
			const found: UnattributedSandbox[] = [];
			for (const row of rows) {
				const id = String(row.id);
				const target = typeof row.moving_to === "string" ? row.moving_to : undefined;
				found.push(target === undefined ? { id } : { id, movingTo: target });
			}
			return found;
		},
	};
}
