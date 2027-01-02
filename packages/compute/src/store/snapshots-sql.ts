/** Snapshots in SQL (`store/snapshots.ts`). */
import { type SqlDriver, type SqlRow, type SqlValue, sqlNumber } from "@kantel/sql";
import type { NewestCursor } from "./collection.ts";
import { sqlSaying } from "./events-sql.ts";
import { type Says, type StoredSandbox, UNDELETED_SANDBOX_STATES } from "./sandboxes.ts";
import { tellStored } from "./sandboxes-sql.ts";
import {
	COUNTED_HOLDER_FIELDS,
	COUNTED_SNAPSHOT_FIELDS,
	type CountedHolder,
	type CountedSnapshot,
	HISTORY_ENDED,
	type SavedForName,
	SNAPSHOT_DEPENDENT_FIELDS,
	type SnapshotsStore,
	type StoredSnapshot,
	sandboxSnapshotDependencies,
	takesHistory,
} from "./snapshots.ts";
import {
	type Bound,
	fieldsObject,
	inJson,
	nextSeq,
	numberField,
	parse,
	SELECT_VERSIONED,
	snapshotOf,
	sqlCollection,
	textField,
	UPDATE_ATTEMPTS,
	withoutNulls,
} from "./sql.ts";

/** `SnapshotsStore` in SQL. */
export function sqlSnapshots(driver: SqlDriver): SnapshotsStore {
	const postgres = driver.dialect === "postgres";
	const accountIs = `${textField(postgres, "accountId")} = ?`;
	const snapshotCreated = numberField(postgres, "createdAt");
	const snapshotExpires = numberField(postgres, "expiresAt");
	const snapshotNotDeleting = `${textField(postgres, "state")} != 'deleting'`;
	const snapshotBySandbox = `${textField(postgres, "sandboxId")} = ?`;
	const snapshotByKind = `${textField(postgres, "kind")} = ?`;
	const savedOfAccount = `kind = 'snapshots' AND ${accountIs} AND ${snapshotByKind}`;
	const writeAsRead =
		"UPDATE compute_api_records SET data = ?, version = version + 1 WHERE kind = 'snapshots' AND id = ? AND version = ?";
	/** Whether a batch's write of a snapshot landed, asked in the same batch: its record is at `version` with `data`. */
	const isWritten = (id: string, version: number, data: string): Bound => ({
		sql: "EXISTS (SELECT 1 FROM compute_api_records WHERE kind = 'snapshots' AND id = ? AND version = ? AND data = ?)",
		params: [id, version, data],
	});
	const saying = sqlSaying(driver);
	/** What `changes` of snapshots say, and the statements that write it once the write `landed` tells of has. */
	function saidOf(
		says: Says<StoredSnapshot> | undefined,
		changes: readonly { readonly written: StoredSnapshot; readonly was: StoredSnapshot }[],
		landed: Bound,
	) {
		const said = changes.flatMap(({ written, was }) =>
			(says?.events(written, was) ?? []).map((event) => ({ event, of: written })),
		);
		const { statements, wanted } = saying.within(
			landed,
			said.map(({ event }) => event),
		);
		return {
			statements,
			/** Tells `says` of them, by what those statements answered. */
			tell: async (answers: readonly (readonly SqlRow[])[]) => {
				if (says !== undefined) await tellStored(says, said, wanted(answers));
			},
		};
	}
	const isReady = `${textField(postgres, "state")} = 'ready'`;
	const isCreating = `${textField(postgres, "state")} = 'creating'`;
	const isNamed = `${isReady} AND ${textField(postgres, "name")} = ?`;
	/** The account bound takes a new saved snapshot (`takesSaves` in memory): open, and its deletion not being decided. */
	const takesSaves = `SELECT 1 AS yes FROM compute_api_records WHERE kind = 'accounts' AND id = ?
		AND ${textField(postgres, "closedAt")} IS NULL AND ${textField(postgres, "closingAt")} IS NULL`;
	const jsonRow = "(seq, version, data)";
	/**
	 * One row, however many an account has saved: how many are ready, and the records of a name and of one ID, whole. No
	 * index has a snapshot's name, so both come of one walk of the account's.
	 */
	const savedForNameSql = `SELECT COUNT(*) FILTER (WHERE ${isReady}) AS saved,
			${postgres ? `json_agg(json_build_array${jsonRow})` : `json_group_array(json_array${jsonRow})`} FILTER (WHERE id = ? OR (${isNamed}))${postgres ? "::text" : ""} AS found
		FROM compute_api_records WHERE ${savedOfAccount}`;
	/** An account's ready saved snapshots of a name and their number, with the record `id`, each record with its version. */
	async function readSaved(accountId: string, name: string, id: string) {
		const [row] = await driver.query(savedForNameSql, [id, name, accountId, "saved"]);
		const found = (JSON.parse(String(row?.found ?? "[]")) as [number, number, string][])
			.sort(([one], [other]) => one - other)
			.map(([, version, data]) => ({ version, record: JSON.parse(data) as StoredSnapshot }));
		const named = found.filter(({ record }) => record.state === "ready" && record.name === name);
		const saved: SavedForName = { named: named.map(({ record }) => record), count: sqlNumber(row?.saved) };
		return { found, named, saved };
	}
	/** Whether a name's ready records are those that were read, unchanged, and no more are saved in all than were then. */
	const savedAsRead = `(SELECT COUNT(*) FILTER (WHERE ${isReady}) <= ?
			AND COUNT(*) FILTER (WHERE ${isNamed}) = ?
			AND COUNT(*) FILTER (WHERE (id || ':' || version) IN (${postgres ? "SELECT jsonb_array_elements_text(CAST(? AS jsonb))" : "SELECT value FROM json_each(?)"})) = ?
		FROM compute_api_records WHERE ${savedOfAccount})`;
	const undeletedStateList = UNDELETED_SANDBOX_STATES.map((state) => `'${state}'`).join(", ");
	const expiredAutomaticBase = `FROM compute_api_records
		WHERE kind = 'snapshots'
			AND ${textField(postgres, "kind")} = 'automatic'
			AND ${textField(postgres, "state")} = 'ready'
			AND ${snapshotExpires} IS NOT NULL
			AND ${snapshotExpires} <= ?`;
	const expiredAutomaticFirstSql = `SELECT seq, ${snapshotExpires} AS expires_at, data ${expiredAutomaticBase}
		ORDER BY ${snapshotExpires} ASC, seq ASC
		LIMIT ?`;
	const expiredAutomaticAfterSql = `SELECT seq, ${snapshotExpires} AS expires_at, data ${expiredAutomaticBase}
		AND ${snapshotExpires} >= ?
		AND (${snapshotExpires} > ? OR seq > ?)
		ORDER BY ${snapshotExpires} ASC, seq ASC
		LIMIT ?`;
	// Those of the accounts asked for that name one of the snapshots asked for: whether each depends on it is `sandboxSnapshotDependencies`'s to say.
	const undeleted = `kind = 'sandboxes' AND ${textField(postgres, "accountId")} ${inJson(postgres)} AND ${textField(postgres, "state")} IN (${undeletedStateList})`;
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
	/** Saved snapshots `where` finds, each in one row with its disk's holders, found by its ID on its hosts (`refId`). */
	async function counted(where: string, params: readonly SqlValue[]) {
		const ref = postgres ? "(found.doc ->> 'ref')" : textField(false, "ref", "s.data");
		const ofObject = `h.kind = 'diskHolders' AND ${textField(postgres, "objectId", "h.data")} =
			substr(${ref}, ${postgres ? "strpos" : "instr"}(${ref}, '/') + 1)`;
		const ofDisk = ["kind", "version", "ref"]
			.map((name) => (postgres ? `(held.doc ->> '${name}')` : textField(false, name, "h.data")))
			.map((column, at) => `${column} = ${["'snapshot'", "'disk'", ref][at]}`)
			.join(" AND ");
		const found = `FROM compute_api_records s WHERE s.kind = 'snapshots' AND ${snapshotByKind}
			AND ${textField(postgres, "ref")} IS NOT NULL AND ${where}`;
		const rows = await driver.query(
			postgres
				? `WITH found AS MATERIALIZED (SELECT seq, compute_api_jsonb(data) AS doc ${found})
					SELECT seq, ${fieldsObject(true, COUNTED_SNAPSHOT_FIELDS)} AS data, (
						SELECT json_agg(${fieldsObject(true, COUNTED_HOLDER_FIELDS)}::json)::text FROM (
							SELECT compute_api_jsonb(h.data) AS doc FROM compute_api_records h WHERE ${ofObject} OFFSET 0
						) AS held WHERE ${ofDisk}
					) AS holders FROM found ORDER BY seq`
				: `SELECT seq, ${fieldsObject(false, COUNTED_SNAPSHOT_FIELDS)} AS data, (
						SELECT json_group_array(${fieldsObject(false, COUNTED_HOLDER_FIELDS)})
						FROM compute_api_records h WHERE ${ofObject} AND ${ofDisk}
					) AS holders ${found}`,
			["saved", ...params],
		);
		return rows.map((row) => {
			const holders = JSON.parse(String(row.holders ?? "[]")) as CountedHolder[];
			const record: CountedSnapshot = { ...withoutNulls(parse<Omit<CountedSnapshot, "holders">>(row)), holders };
			return { seq: sqlNumber(row.seq), record };
		});
	}
	const snapshots = sqlCollection<StoredSnapshot>(driver, "snapshots");
	// `nameSnapshot`, `changeUnnamed` and a `putSnapshotOf` of one reserved each begin with this read, which on Postgres
	// holds the snapshot's record, in whatever state it is: so they take turns, and what follows it finds what the other
	// wrote. SQLite has one writer at a time.
	const heldSql = `SELECT ${textField(postgres, "state")} AS state FROM compute_api_records
		WHERE kind = 'snapshots' AND id = ?${postgres ? " FOR UPDATE" : ""}`;
	/** `takesHistory`, of the record a statement finds. */
	const historyOpen = `${textField(postgres, "state")} NOT IN (${HISTORY_ENDED.map((state) => `'${state}'`).join(", ")})`;
	return {
		snapshots,
		async putSnapshotOf(snapshot, change, late, reserved = false) {
			if (driver.batchQuery === undefined) throw new Error("The compute store needs a SQL driver with batchQuery");
			const { id, sandboxId } = snapshot;
			const record = JSON.stringify(snapshot);
			const stillReserved = `EXISTS (SELECT 1 FROM compute_api_records WHERE kind = 'snapshots' AND id = ? AND ${isCreating})`;
			/** Stores the snapshot, over the record reserved for it where there is one, while its sandbox is as `sandboxIs` says. */
			const storeWhere = (sandboxIs: string, ...said: readonly SqlValue[]) => {
				const sandboxThere = `EXISTS (SELECT 1 FROM compute_api_records WHERE kind = 'sandboxes' AND id = ? AND ${sandboxIs})`;
				return reserved
					? {
							sql: `UPDATE compute_api_records SET data = ?, version = version + 1
								WHERE kind = 'snapshots' AND id = ? AND ${isCreating} AND ${sandboxThere} RETURNING id`,
							params: [record, id, sandboxId, ...said],
						}
					: {
							sql: `INSERT INTO compute_api_records (kind, id, seq, version, data)
								SELECT 'snapshots', CAST(? AS text), ${nextSeq(postgres, "snapshots")}, 1, CAST(? AS text)
								WHERE ${sandboxThere} RETURNING id`,
							params: [id, record, sandboxId, ...said],
						};
			};
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, ["sandboxes", sandboxId]);
				const current = row === undefined ? undefined : parse<StoredSandbox>(row);
				if (row === undefined || !takesHistory(current)) {
					await snapshots.put(late);
					return "late";
				}
				const next = change(current);
				const data = JSON.stringify(next ?? current);
				const version = sqlNumber(row.version);
				const answers = await driver.batchQuery([
					...(reserved ? [{ sql: heldSql, params: [id] }] : []),
					...(next === undefined
						? [
								// On Postgres the sandbox's record is held, so a delete of it waits, and then finds the snapshot.
								{
									sql: `SELECT id FROM compute_api_records WHERE kind = 'sandboxes' AND id = ?${postgres ? " FOR UPDATE" : ""}`,
									params: [sandboxId],
								},
								storeWhere(historyOpen),
							]
						: [
								// Nor does it name one given up on.
								{
									sql: `UPDATE compute_api_records SET data = ?, version = version + 1
										WHERE kind = 'sandboxes' AND id = ? AND version = ? AND data = ?${reserved ? ` AND ${stillReserved}` : ""}`,
									params: [data, sandboxId, version, String(row.data), ...(reserved ? [id] : [])],
								},
								// Only with that write, which this transaction then finds.
								storeWhere("version = ? AND data = ?", version + 1, data),
							]),
				]);
				if ((answers.at(-1)?.length ?? 0) > 0)
					return next === undefined ? undefined : (JSON.parse(data) as StoredSandbox);
				if (reserved && answers[0]?.[0]?.state !== "creating") {
					await snapshots.put(late);
					return "late";
				}
			}
			throw new Error(
				`The sandbox ${sandboxId} kept changing as its snapshot was stored; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		async nameSnapshot(sandboxId, snapshotId, change) {
			if (driver.batchQuery === undefined) throw new Error("The compute store needs a SQL driver with batchQuery");
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, ["sandboxes", sandboxId]);
				const next = row === undefined ? undefined : change(parse<StoredSandbox>(row));
				if (row === undefined || next === undefined) return undefined;
				const data = JSON.stringify(next);
				const [held, written] = await driver.batchQuery([
					{ sql: heldSql, params: [snapshotId] },
					{
						sql: `UPDATE compute_api_records SET data = ?, version = version + 1
							WHERE kind = 'sandboxes' AND id = ? AND version = ? AND data = ?
								AND EXISTS (SELECT 1 FROM compute_api_records WHERE kind = 'snapshots' AND id = ? AND ${isReady})
							RETURNING id`,
						params: [data, sandboxId, sqlNumber(row.version), String(row.data), snapshotId],
					},
				]);
				if ((written?.length ?? 0) > 0) return JSON.parse(data) as StoredSandbox;
				if (held?.[0]?.state !== "ready") return undefined;
			}
			throw new Error(
				`The sandbox ${sandboxId} kept changing as it was to name a snapshot; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		async changeUnnamed(id, change, says) {
			if (driver.batchQuery === undefined) throw new Error("The compute store needs a SQL driver with batchQuery");
			const namedSql = `SELECT 1 AS named FROM compute_api_records
				WHERE kind = 'sandboxes' AND id = ? AND ${textField(postgres, "latestSnapshotId")} = ?`;
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, ["snapshots", id]);
				if (row === undefined) return undefined;
				const current = parse<StoredSnapshot>(row);
				const naming = [current.sandboxId ?? "", id];
				const data = JSON.stringify(change(current));
				const version = sqlNumber(row.version);
				const next = JSON.parse(data) as StoredSnapshot;
				const said = saidOf(says, [{ written: next, was: current }], isWritten(id, version + 1, data));
				const [, written, namedBy, ...answers] = await driver.batchQuery([
					{ sql: heldSql, params: [id] },
					{
						sql: `${writeAsRead} AND NOT EXISTS (${namedSql}) RETURNING id`,
						params: [data, id, version, ...naming],
					},
					{ sql: namedSql, params: naming },
					...said.statements,
				]);
				if ((written?.length ?? 0) > 0) {
					await said.tell(answers);
					return next;
				}
				if ((namedBy?.length ?? 0) > 0) return "named";
			}
			throw new Error(`The snapshot ${id} kept changing as it was changed; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
		async snapshotUses(accountId, snapshotIds) {
			const uses = new Map<string, number>();
			const wanted = new Set(snapshotIds);
			if (wanted.size === 0) return uses;
			// The few upgraded are all read, and counted for both the snapshots they name.
			const [source, upgraded] = [snapshotOf(postgres, "source"), snapshotOf(postgres, "upgradedFrom")];
			const snapshotted = `kind = 'sandboxes' AND ${accountIs} AND (${source} IS NOT NULL OR ${upgraded} IS NOT NULL)`;
			const rows = await driver.query(
				`SELECT source, upgraded, COUNT(*) AS uses FROM (
					SELECT ${source} AS source, NULL AS upgraded FROM compute_api_records
						WHERE ${snapshotted} AND ${upgraded} IS NULL AND ${source} ${inJson(postgres)}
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
		async listSnapshotsPage(where, { limit, after, deleting = false }) {
			const take = Math.max(1, limit);
			// Narrow by sandboxId when given so SQLite and Postgres choose the sandbox createdAt index (no sort); when
			// `kind` is also set, wrap it in `COALESCE` so it filters before `LIMIT` without tempting the planner onto
			// the unordered `(sandboxId, kind, state, seq)` index.
			const clauses: string[] = [];
			const params: SqlValue[] = [];
			if (where.sandboxId !== undefined) {
				clauses.push(snapshotBySandbox);
				params.push(where.sandboxId);
				if (where.kind !== undefined) {
					clauses.push(`COALESCE(${textField(postgres, "kind")}, '') = ?`);
					params.push(where.kind);
				}
			} else if (where.kind !== undefined) {
				clauses.push(accountIs, snapshotByKind);
				params.push(where.accountId, where.kind);
			} else {
				clauses.push(accountIs);
				params.push(where.accountId);
			}
			if (!deleting) clauses.push(snapshotNotDeleting);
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
					(deleting || snapshot.state !== "deleting")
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
		async savedRefs(refs) {
			const ref = textField(postgres, "ref");
			// Some refs are sought by theirs: no index has the `COALESCE`, or a planner may sooner read every saved snapshot.
			const field = (name: string) =>
				refs === undefined ? textField(postgres, name) : `COALESCE(${textField(postgres, name)}, '')`;
			const rows = await driver.query(
				`SELECT DISTINCT ${ref} AS ref FROM compute_api_records
					WHERE kind = 'snapshots' AND ${field("kind")} = 'saved' AND ${field("state")} IN ('creating', 'ready', 'failed')
						AND ${ref} ${refs === undefined ? "IS NOT NULL" : inJson(postgres)}`,
				refs === undefined ? [] : [JSON.stringify([...new Set(refs)])],
			);
			return new Set(rows.map((row) => String(row.ref)));
		},
		async countedSnapshotsPage({ limit, after = 0 }) {
			const page = await counted(`${isReady} AND seq > ? ORDER BY seq LIMIT ?`, [after, limit]);
			const next = page.length === limit ? page.at(-1)?.seq : undefined;
			return { items: page.map(({ record }) => record), ...(next === undefined ? {} : { next }) };
		},
		countedSnapshotsOf: async (accountId) =>
			(await counted(`${accountIs} AND ${snapshotNotDeleting}`, [accountId])).map(({ record }) => record),
		async listExpiredAutomaticSnapshots(at, page) {
			const limit = Math.max(1, page?.limit ?? 200);
			const after = page?.after;
			const rows =
				after === undefined
					? await driver.query(expiredAutomaticFirstSql, [at, limit])
					: await driver.query(expiredAutomaticAfterSql, [at, after.at, after.at, after.seq, limit]);
			const last = rows.at(-1);
			return {
				items: rows.map((row) => parse<StoredSnapshot>(row)),
				...(rows.length === limit && last !== undefined
					? { next: { at: sqlNumber(last.expires_at), seq: sqlNumber(last.seq) } satisfies NewestCursor }
					: {}),
			};
		},
		savedForName: async (accountId, name) => (await readSaved(accountId, name, "")).saved,
		async admitSavedSnapshot({ id, accountId, name = "" }, admit, says) {
			if (driver.batchQuery === undefined) throw new Error("The compute store needs a SQL driver with batchQuery");
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const { found, named, saved } = await readSaved(accountId, name, id);
				const versions = new Map(found.map(({ version, record }) => [record.id, version]));
				const versionOf = (snapshotId: string) => versions.get(snapshotId) ?? 0;
				const saving = found.find(({ record }) => record.id === id)?.record;
				if (saving?.state !== "creating") return undefined;
				const replaced = admit(saved);
				const ready: StoredSnapshot = { ...saving, state: "ready" };
				const data = JSON.stringify(ready);
				const landed = isWritten(id, versionOf(id) + 1, data);
				const records = new Map(found.map(({ record }) => [record.id, record]));
				const said = saidOf(
					says,
					[...replaced, ready].map((written) => ({ written, was: records.get(written.id) ?? written })),
					landed,
				);
				const writes = [id, ...replaced.map((record) => record.id)];
				// On Postgres, saves of one account take turns, and what is to be written is held from here: so what the first
				// write finds as read still is for the rest. So is its account's row: a deletion's `closingAt` waits for this to
				// be committed, and then finds the save, or is committed already, and that write, whose own snapshot is taken
				// after the lock, finds it. SQLite has one writer at a time.
				const turn = postgres
					? [
							{ sql: "SELECT pg_advisory_xact_lock(731610203, hashtext(?))", params: [accountId] },
							{
								sql: "SELECT id FROM compute_api_records WHERE kind = 'accounts' AND id = ? FOR SHARE",
								params: [accountId],
							},
							{
								sql: `SELECT id FROM compute_api_records WHERE kind = 'snapshots' AND id IN (${writes.map(() => "?").join(", ")}) ORDER BY id FOR UPDATE`,
								params: writes,
							},
						]
					: [];
				const answers = await driver.batchQuery([
					...turn,
					{
						sql: `${writeAsRead} AND ${savedAsRead} AND EXISTS (${takesSaves}) RETURNING id`,
						params: [
							data,
							id,
							versionOf(id),
							saved.count,
							name,
							named.length,
							JSON.stringify(named.map(({ version, record }) => `${record.id}:${version}`)),
							named.length,
							accountId,
							"saved",
							accountId,
						],
					},
					...replaced.map((record) => ({
						sql: `${writeAsRead} AND ${landed.sql}`,
						params: [JSON.stringify(record), record.id, versionOf(record.id), ...landed.params],
					})),
					...said.statements,
				]);
				// By that write's own answer: read back, the save may have been replaced by another already.
				if ((answers[turn.length]?.length ?? 0) > 0) {
					await said.tell(answers.slice(turn.length + 1 + replaced.length));
					return replaced;
				}
				if ((await driver.query(takesSaves, [accountId])).length === 0) return "closed";
			}
			throw new Error(
				`The account's saved snapshots kept changing as one was saved; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		async snapshotDependents(asked) {
			const wanted = new Set(asked.map(({ id }) => id));
			if (wanted.size === 0) return new Set();
			const accounts = new Set(asked.map(({ accountId }) => accountId));
			const rows = await driver.query(snapshotDependentsSql, [
				JSON.stringify([...wanted]),
				JSON.stringify([...accounts]),
			]);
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
			const rows = await driver.query(
				`SELECT ${refField} AS ref, COUNT(*) AS count FROM compute_api_records
					WHERE kind = 'snapshots' AND ${refField} ${inJson(postgres)}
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
