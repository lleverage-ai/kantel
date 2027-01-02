/** Which host each sandbox is on, in SQL (`placements.ts`). */
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { admits, type HostRecord, type SaidOn } from "./hosts.ts";
import { type HostFlag, hostIsntSql } from "./hosts-sql.ts";
import { byHost, occupies, type PlacementRecord, type PlacementsStore, sameRecord } from "./placements.ts";
import { BOOKING_STATES_SQL, compareAndSet, parse, RETRY, SELECT_HOST } from "./sql.ts";

/**
 * The most values bound in one generated `IN (...)` list. Cloudflare's SQLite, D1's included, takes no more than 100
 * parameters in a statement.
 */
const SQL_IN_CHUNK = 80;

const SELECT_PLACEMENT = "SELECT data FROM compute_placements WHERE sandbox_id = ?";

/** `PlacementsStore` in SQL. */
export function sqlPlacements(driver: SqlDriver): PlacementsStore {
	const upsert = (table: string, key: string, columns: string[], values: SqlValue[]) => {
		const set = columns.filter((column) => column !== key).map((column) => `${column} = excluded.${column}`);
		return driver.query(
			`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ON CONFLICT (${key}) DO UPDATE SET ${set.join(", ")}`,
			values,
		);
	};
	const admission =
		driver.dialect === "postgres" ? "(data::jsonb ->> 'admission')" : "json_extract(data, '$.admission')";
	/**
	 * What an admission does where its sandbox is placed already: it writes over `over`, as long as that is still as it
	 * was read, and otherwise writes nothing.
	 */
	const overOnly = (over: PlacementRecord | undefined) =>
		over === undefined
			? { sql: "ON CONFLICT (sandbox_id) DO NOTHING", params: [] }
			: {
					sql: `ON CONFLICT (sandbox_id) DO UPDATE SET host_id = excluded.host_id, created_at = excluded.created_at,
					data = excluded.data
				WHERE compute_placements.data = ?`,
					params: [JSON.stringify(over)],
				};
	const hostIsnt = (table: string, ...flags: HostFlag[]) => hostIsntSql(driver.dialect, table, ...flags);
	const pg = driver.dialect === "postgres";
	const fenced = pg ? "(data::jsonb -> 'fenced')" : "json_extract(data, '$.fenced')";
	/**
	 * The SQL that makes a placement's write land only while `on` is its host's last connection. `first` goes before
	 * the statement, and `and` at the end of its conditions.
	 *
	 * On Postgres the host's row is locked (`FOR SHARE`, so that two reports don't wait for each other). A hello that
	 * is already writing the row is waited for, and the row is read as the hello left it. A later hello waits for this
	 * write, and then finds it in the placements it reads. SQLite (D1 too) has one writer at a time, and needs no lock.
	 */
	const whileLast = (on: SaidOn | undefined) => {
		if (on === undefined) return { first: { sql: "", params: [] }, and: { sql: "", params: [] } };
		const connection = pg ? "(host.data::jsonb ->> 'connection')" : "json_extract(host.data, '$.connection')";
		return {
			first: {
				sql: `WITH host AS (SELECT data FROM compute_hosts WHERE id = ?${pg ? " FOR SHARE" : ""}) `,
				params: [on.hostId],
			},
			and: {
				sql: ` AND EXISTS (SELECT 1 FROM host WHERE COALESCE(${connection}, '') = ?)`,
				params: [on.connection ?? ""],
			},
		};
	};
	/**
	 * Whether `on` is its host's last connection. It tells a write of `whileLast` that didn't land because of its
	 * connection from one that lost to another write, and is asked too where there is nothing to write.
	 */
	const isLast = async (on: SaidOn | undefined): Promise<boolean> => {
		if (on === undefined) return true;
		const [row] = await driver.query("SELECT data FROM compute_hosts WHERE id = ?", [on.hostId]);
		return row !== undefined && parse<HostRecord>(row).connection === on.connection;
	};
	/**
	 * A microVM's admission under a vCPU cap (`placeOnTakingHost` with `maxVcpus`). One statement counts what the
	 * host's other live microVMs book and inserts the placement.
	 *
	 * On Postgres the host's row is locked first, in the same transaction. Each statement there reads a new snapshot
	 * (read committed), so the insert then counts every placement admitted before it. Without the lock, two creates at
	 * once would each miss the other's. SQLite (D1 too) has one writer at a time.
	 *
	 * The write itself answers that the placement went in, and its host's pool. Only where it didn't is anything read
	 * again, to say why.
	 */
	const placeWithinVcpus = async (
		placement: PlacementRecord,
		poolId: string | undefined,
		maxVcpus: number,
		over: PlacementRecord | undefined,
	): Promise<{ readonly poolId?: string } | "vcpus" | "taken" | undefined> => {
		const replaces = overOnly(over);
		const postgres = driver.dialect === "postgres";
		const field = (name: string, table: string) =>
			postgres ? `(${table}.data::jsonb ->> '${name}')` : `json_extract(${table}.data, '$.${name}')`;
		const vcpus = postgres ? `(${field("vcpus", "p")})::integer` : field("vcpus", "p");
		const pooled = poolId === undefined ? "" : ` AND (${field("poolId", "h")} IS NULL OR ${field("poolId", "h")} = ?)`;
		const insert = {
			sql: `WITH booked AS (
					SELECT COALESCE(SUM(${vcpus}), 0) AS total
					FROM compute_placements p
					WHERE p.host_id = ? AND p.sandbox_id <> ? AND ${field("tier", "p")} = 'microvm' AND ${field("state", "p")} IN (${BOOKING_STATES_SQL})
				), taking AS (
					SELECT h.id, ${field("poolId", "h")} AS pool
					FROM compute_hosts h, booked b
					WHERE h.id = ? AND ${hostIsnt("h", "draining", "revoked")}${pooled}
						AND (b.total = 0 OR b.total + ? <= ?)
				)
				INSERT INTO compute_placements (sandbox_id, host_id, created_at, data)
				SELECT ?, ?, ?, ? FROM taking WHERE true
				${replaces.sql}
				RETURNING sandbox_id, (SELECT pool FROM taking) AS pool`,
			params: [
				placement.hostId,
				placement.sandboxId,
				placement.hostId,
				...(poolId === undefined ? [] : [poolId]),
				placement.vcpus,
				maxVcpus,
				placement.sandboxId,
				placement.hostId,
				placement.createdAt,
				JSON.stringify(placement),
				...replaces.params,
			] satisfies SqlValue[],
		};
		const write = async (): Promise<readonly SqlRow[]> => {
			if (!postgres) return driver.query(insert.sql, insert.params);
			if (driver.batchQuery === undefined) throw new Error("The host store needs a Postgres driver with batchQuery");
			const lock = { sql: "SELECT id FROM compute_hosts WHERE id = ? FOR UPDATE", params: [placement.hostId] };
			const [, rows = []] = await driver.batchQuery([lock, insert]);
			return rows;
		};
		const [written] = await write();
		if (written !== undefined) return typeof written.pool === "string" ? { poolId: written.pool } : {};
		const [[row], [hostRow]] = await Promise.all([
			driver.query("SELECT data FROM compute_placements WHERE sandbox_id = ?", [placement.sandboxId]),
			driver.query("SELECT data FROM compute_hosts WHERE id = ?", [placement.hostId]),
		]);
		if (row !== undefined && !sameRecord(parse<PlacementRecord>(row), over)) return "taken";
		return admits(hostRow === undefined ? undefined : parse<HostRecord>(hostRow), poolId) ? "vcpus" : undefined;
	};

	return {
		async putPlacement(placement) {
			await upsert(
				"compute_placements",
				"sandbox_id",
				["sandbox_id", "host_id", "created_at", "data"],
				[placement.sandboxId, placement.hostId, placement.createdAt, JSON.stringify(placement)],
			);
		},
		async insertPlacement(placement) {
			const rows = await driver.query(
				"INSERT INTO compute_placements (sandbox_id, host_id, created_at, data) VALUES (?, ?, ?, ?) ON CONFLICT (sandbox_id) DO NOTHING RETURNING sandbox_id",
				[placement.sandboxId, placement.hostId, placement.createdAt, JSON.stringify(placement)],
			);
			return rows.length > 0;
		},
		async replacePlacement(placement, on, from) {
			const { first, and } = whileLast(on);
			const state = pg ? "(data::jsonb ->> 'state')" : "json_extract(data, '$.state')";
			const states =
				from === undefined
					? { sql: "", params: [] }
					: { sql: ` AND ${state} IN (${from.map(() => "?").join(", ")})`, params: from };
			const rows = await driver.query(
				`${first.sql}UPDATE compute_placements SET data = ?
				WHERE sandbox_id = ? AND host_id = ? AND created_at = ? AND COALESCE(${admission}, '') = ? AND ${fenced} IS NULL${states.sql}${and.sql}
				RETURNING sandbox_id`,
				[
					...first.params,
					JSON.stringify(placement),
					placement.sandboxId,
					placement.hostId,
					placement.createdAt,
					placement.admission ?? "",
					...states.params,
					...and.params,
				],
			);
			return rows.length > 0;
		},
		async placeOnTakingHost(placement, poolId, maxVcpus, over) {
			if (maxVcpus !== undefined && placement.tier === "microvm") {
				return placeWithinVcpus(placement, poolId, maxVcpus, over);
			}
			const replaces = overOnly(over);
			// On Postgres the host's row is read under a lock (`FOR UPDATE`). A drain then waits for this placement to
			// be written, and one that is being written already is waited for, and refuses this placement. So the check
			// a move to another pool makes after its drain sees every placement that got in. SQLite (D1 too) has one
			// writer at a time, and needs no lock.
			const lock = driver.dialect === "postgres" ? " FOR UPDATE" : "";
			// The host must be in the pool it was chosen in, unless its row says none. The field is the record's own
			// `poolId`, as a label may have the same name.
			const field = driver.dialect === "postgres" ? "(data::jsonb ->> 'poolId')" : "json_extract(data, '$.poolId')";
			const pooled = poolId === undefined ? "" : ` AND (${field} IS NULL OR ${field} = ?)`;
			// The same statement answers the host's pool, from the row as it admitted the placement.
			const rows = await driver.query(
				`WITH taking AS (
					SELECT id, ${field} AS pool FROM compute_hosts
					WHERE id = ? AND ${hostIsnt("compute_hosts", "draining", "revoked")}${pooled}${lock}
				)
				INSERT INTO compute_placements (sandbox_id, host_id, created_at, data)
				SELECT ?, ?, ?, ? FROM taking WHERE true
				${replaces.sql}
				RETURNING sandbox_id, (SELECT pool FROM taking) AS pool`,
				[
					placement.hostId,
					...(poolId === undefined ? [] : [poolId]),
					placement.sandboxId,
					placement.hostId,
					placement.createdAt,
					JSON.stringify(placement),
					...replaces.params,
				],
			);
			const [row] = rows;
			if (row === undefined) {
				const [held] = await driver.query("SELECT data FROM compute_placements WHERE sandbox_id = ?", [
					placement.sandboxId,
				]);
				return held !== undefined && !sameRecord(parse<PlacementRecord>(held), over) ? "taken" : undefined;
			}
			return typeof row.pool === "string" ? { poolId: row.pool } : {};
		},
		async occupying(hostId) {
			// One statement reads one snapshot, so a handover between hosts, which is one write, is seen on one side or
			// the other. Each branch looks in an index of its own (`compute_placements_host`, and the three tiny
			// partial ones for upgrades, moves and cleanups under way), and none scans the table.
			const pg = driver.dialect === "postgres";
			const upgradeTarget = pg ? "(data::jsonb -> 'upgrade' ->> 'target')" : "json_extract(data, '$.upgrade.target')";
			const moveTarget = pg ? "(data::jsonb -> 'move' ->> 'target')" : "json_extract(data, '$.move.target')";
			const cleanupHost = pg ? "(data::jsonb -> 'cleanup' ->> 'hostId')" : "json_extract(data, '$.cleanup.hostId')";
			const rows = await driver.query(
				`SELECT sandbox_id, data FROM compute_placements WHERE host_id = ?
				UNION
				SELECT sandbox_id, data FROM compute_placements WHERE ${upgradeTarget} IS NOT NULL AND ${upgradeTarget} = ?
				UNION
				SELECT sandbox_id, data FROM compute_placements WHERE ${moveTarget} IS NOT NULL AND ${moveTarget} = ?
				UNION
				SELECT sandbox_id, data FROM compute_placements WHERE ${cleanupHost} IS NOT NULL AND ${cleanupHost} = ?`,
				[hostId, hostId, hostId, hostId],
			);
			return rows.map((row) => parse<PlacementRecord>(row)).filter((placement) => occupies(placement, hostId));
		},
		async fencedOn(hostId) {
			const pg = driver.dialect === "postgres";
			const fencedField = pg ? "(data::jsonb -> 'fenced')" : "json_extract(data, '$.fenced')";
			const cleanupHost = pg ? "(data::jsonb -> 'cleanup' ->> 'hostId')" : "json_extract(data, '$.cleanup.hostId')";
			const cleanupFenced = pg
				? "(data::jsonb -> 'cleanup' ->> 'fenced') = 'true'"
				: "json_extract(data, '$.cleanup.fenced') = 1";
			const rows = await driver.query(
				`SELECT sandbox_id, data FROM compute_placements WHERE host_id = ? AND ${fencedField} IS NOT NULL
				UNION
				SELECT sandbox_id, data FROM compute_placements WHERE ${cleanupHost} IS NOT NULL AND ${cleanupHost} = ? AND ${cleanupFenced}`,
				[hostId, hostId],
			);
			return rows
				.map((row) => parse<PlacementRecord>(row))
				.filter(
					(placement) =>
						(placement.hostId === hostId && placement.fenced !== undefined) ||
						(placement.cleanup?.hostId === hostId && placement.cleanup.fenced === true),
				)
				.sort((a, b) => a.createdAt - b.createdAt || a.sandboxId.localeCompare(b.sandboxId));
		},
		async updatePlacement(sandboxId, change, on) {
			const { first, and } = whileLast(on);
			return compareAndSet<PlacementRecord, PlacementRecord | undefined>(
				driver,
				{ select: SELECT_PLACEMENT, id: sandboxId, missing: undefined, label: `The placement of ${sandboxId}` },
				async (current, read) => {
					const next = change(current);
					if (next === undefined) return undefined;
					if (next === current) return (await isLast(on)) ? current : undefined;
					// The host and `createdAt` have columns of their own, which are written along with the record. A
					// change can give both new values, as the fence of a late copy does (`fenceOrphan`).
					const won = await driver.query(
						`${first.sql}UPDATE compute_placements SET host_id = ?, created_at = ?, data = ? WHERE sandbox_id = ? AND data = ?${and.sql} RETURNING sandbox_id`,
						[...first.params, next.hostId, next.createdAt, JSON.stringify(next), sandboxId, read, ...and.params],
					);
					if (won.length > 0) return next;
					return (await isLast(on)) ? RETRY : undefined;
				},
			);
		},
		async updatePlacementUnseen(sandboxId, hostId, seenAt, change) {
			// One statement checks the host's `lastSeenAt` and writes the placement only as it was read. On Postgres
			// the host's row is locked whatever it says (`FOR UPDATE`, as in `placeOnTakingHost`). A hello that is
			// already writing it is waited for, and the row is read as the hello left it. A later hello waits for this
			// write, and then finds it among the fences it reads. SQLite (D1 too) has one writer at a time.
			const postgres = driver.dialect === "postgres";
			const seen = postgres
				? "(host.data::jsonb ->> 'lastSeenAt')::double precision"
				: "json_extract(host.data, '$.lastSeenAt')";
			const since = seenAt === undefined ? `${seen} IS NOT NULL` : `(${seen} IS NULL OR ${seen} <> ?)`;
			return compareAndSet<PlacementRecord, PlacementRecord | "seen" | undefined>(
				driver,
				{ select: SELECT_PLACEMENT, id: sandboxId, missing: undefined, label: `The placement of ${sandboxId}` },
				async (current, read) => {
					const next = change(current);
					if (next === undefined) return undefined;
					const won = await driver.query(
						`WITH host AS (
							SELECT id, data FROM compute_hosts WHERE id = ?${postgres ? " FOR UPDATE" : ""}
						)
						UPDATE compute_placements SET host_id = ?, data = ?
						WHERE sandbox_id = ? AND data = ? AND NOT EXISTS (SELECT 1 FROM host WHERE ${since})
						RETURNING sandbox_id`,
						[hostId, next.hostId, JSON.stringify(next), sandboxId, read, ...(seenAt === undefined ? [] : [seenAt])],
					);
					if (won.length > 0) return next;
					// Nothing was written. The placement is looked at before the host: one that changed since it was
					// read is changed again as it is now. Another caller's fence may have landed just before the host
					// was seen, and the placement is then answered as fenced, not refused.
					const [now] = await driver.query(SELECT_PLACEMENT, [sandboxId]);
					if (now === undefined || String(now.data) !== read) return RETRY;
					const [hostRow] = await driver.query(SELECT_HOST, [hostId]);
					const host = hostRow === undefined ? undefined : parse<HostRecord>(hostRow);
					if (host !== undefined && host.lastSeenAt !== seenAt) return "seen";
					return RETRY;
				},
			);
		},
		async getPlacement(sandboxId) {
			const rows = await driver.query("SELECT data FROM compute_placements WHERE sandbox_id = ?", [sandboxId]);
			return rows[0] === undefined ? undefined : parse<PlacementRecord>(rows[0]);
		},
		async placementsOn(hostId) {
			const rows = await driver.query(
				"SELECT data FROM compute_placements WHERE host_id = ? ORDER BY created_at, sandbox_id",
				[hostId],
			);
			return rows.map((row) => parse<PlacementRecord>(row));
		},
		async placementsOnHosts(hostIds) {
			const unique = [...new Set(hostIds)];
			if (unique.length === 0) return new Map();
			const all: PlacementRecord[] = [];
			for (let from = 0; from < unique.length; from += SQL_IN_CHUNK) {
				const chunk = unique.slice(from, from + SQL_IN_CHUNK);
				const rows = await driver.query(
					`SELECT data FROM compute_placements WHERE host_id IN (${chunk.map(() => "?").join(", ")}) ORDER BY created_at, sandbox_id`,
					chunk,
				);
				for (const row of rows) all.push(parse<PlacementRecord>(row));
			}
			return byHost(all);
		},
		async placementSummaries(hostIds) {
			const unique = [...new Set(hostIds)];
			if (unique.length === 0) return new Map();
			const pg = driver.dialect === "postgres";
			const tier = pg ? "(data::jsonb ->> 'tier')" : "json_extract(data, '$.tier')";
			const state = pg ? "(data::jsonb ->> 'state')" : "json_extract(data, '$.state')";
			const vcpus = pg ? "(data::jsonb ->> 'vcpus')::integer" : "json_extract(data, '$.vcpus')";
			const owner = pg ? "(data::jsonb ->> 'owner')" : "json_extract(data, '$.owner')";
			// Both branches below bind every host ID in the chunk, so a chunk is half as long as `SQL_IN_CHUNK`.
			const step = Math.max(1, Math.floor(SQL_IN_CHUNK / 2));
			const chunks: string[][] = [];
			for (let from = 0; from < unique.length; from += step) chunks.push(unique.slice(from, from + step));
			const batches = await Promise.all(
				chunks.map((chunk) => {
					const placeholders = chunk.map(() => "?").join(", ");
					// There are two branches so that each uses its own partial index, and no stopped or paused microVM
					// is read.
					const sql = `SELECT host_id, COALESCE(SUM(${vcpus}), 0) AS booked_vcpus, NULL AS owner
						FROM compute_placements
						WHERE host_id IN (${placeholders}) AND ${tier} = 'microvm' AND ${state} IN (${BOOKING_STATES_SQL})
						GROUP BY host_id
						UNION ALL
						SELECT DISTINCT host_id, 0 AS booked_vcpus, ${owner} AS owner
						FROM compute_placements
						WHERE host_id IN (${placeholders}) AND ${tier} = 'isolate' AND ${owner} IS NOT NULL`;
					return driver.query(sql, [...chunk, ...chunk]);
				}),
			);
			const summaries = new Map<string, { bookedVcpus: number; owners: Set<string> }>();
			for (const rows of batches) {
				for (const row of rows) {
					const hostId = String(row.host_id);
					let entry = summaries.get(hostId);
					if (entry === undefined) {
						entry = { bookedVcpus: 0, owners: new Set() };
						summaries.set(hostId, entry);
					}
					entry.bookedVcpus += Number(row.booked_vcpus ?? 0);
					if (typeof row.owner === "string") entry.owners.add(row.owner);
				}
			}
			return summaries;
		},
		async removePlacement(sandboxId) {
			await driver.query("DELETE FROM compute_placements WHERE sandbox_id = ?", [sandboxId]);
		},
		async removePlacementIf(sandboxId, should, on) {
			const { first, and } = whileLast(on);
			return compareAndSet<PlacementRecord, boolean>(
				driver,
				{ select: SELECT_PLACEMENT, id: sandboxId, missing: false, label: `The placement of ${sandboxId}` },
				async (current, read) => {
					if (!should(current)) return false;
					const won = await driver.query(
						`${first.sql}DELETE FROM compute_placements WHERE sandbox_id = ? AND data = ?${and.sql} RETURNING sandbox_id`,
						[...first.params, sandboxId, read, ...and.params],
					);
					if (won.length > 0) return true;
					return (await isLast(on)) ? RETRY : false;
				},
			);
		},
	};
}
