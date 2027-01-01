/** The disk store's holders in SQL (`store/disk-holders.ts`). */
import type { SqlDriver } from "@kantel/sql";
import type { DiskHoldersStore, DiskHolderWrites, StoredDiskReport } from "./disk-holders.ts";
import { type Bound, inJson, nextSeq, numberField, sqlCollection } from "./sql.ts";
import { STICKY_DISK_VERSIONS } from "./sticky-disks-sql.ts";

/** The kinds of a holder and of a host's newest report. */
const DISK_HOLDERS = "diskHolders";
const DISK_REPORTS = "diskReports";

/**
 * `DiskHolderWrites` in SQL. `claim` is one conditional write of the host's report row. `reconcile` is one batch (one
 * transaction) of at most four set-based statements, each guarded by the report row still holding the report's `at`. It
 * starts by moving that row's version on, which takes the row: on Postgres a newer report's `claim` waits for the batch
 * to commit (and then finds the row changed, and reads it again), so the newer report reads the holders only once the
 * older batch has landed, and an older batch that starts after a newer claim finds the row changed and writes nothing.
 * Then all releases in one `DELETE` (each only as it was read); then all sticky versions being held touched in one
 * `UPDATE` (taking their rows and bumping `version` so a concurrent `forget` deleting at the version it read waits and
 * then sees it changed); then all holds in one `INSERT` (sticky ones only while their version row exists, preserving
 * input order for duplicates and `seq`).
 */
function sqlDiskHolderWrites(driver: SqlDriver): DiskHolderWrites {
	const postgres = driver.dialect === "postgres";
	const claimReport = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		VALUES ('${DISK_REPORTS}', ?, ${nextSeq(postgres, DISK_REPORTS)}, 1, ?)
		ON CONFLICT (kind, id) DO UPDATE
			SET data = excluded.data, version = compute_api_records.version + 1
			WHERE ${numberField(postgres, "at", "compute_api_records.data")} < ?
		RETURNING id`;
	const newest = "EXISTS (SELECT 1 FROM compute_api_records r WHERE r.kind = ? AND r.id = ? AND r.data = ?)";
	const lockReport = "UPDATE compute_api_records SET version = version + 1 WHERE kind = ? AND id = ? AND data = ?";
	const releaseAll = postgres
		? `DELETE FROM compute_api_records AS c
			USING jsonb_array_elements(CAST(? AS jsonb)) AS wanted (entry)
			WHERE c.kind = '${DISK_HOLDERS}'
				AND c.id = (wanted.entry ->> 0)
				AND c.data = (wanted.entry ->> 1)
				AND ${newest}`
		: `WITH wanted(id, data) AS (
				SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
			)
			DELETE FROM compute_api_records
			WHERE kind = '${DISK_HOLDERS}'
				AND id IN (SELECT id FROM wanted)
				AND (id, data) IN (SELECT id, data FROM wanted)
				AND ${newest}`;
	const touchAll = `UPDATE compute_api_records SET version = version + 1
		WHERE kind = '${STICKY_DISK_VERSIONS}' AND id ${inJson(postgres)} AND ${newest}`;
	const holdAll = postgres
		? `INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT '${DISK_HOLDERS}', entry.id, nextval('compute_api_records_seq'), 1, entry.data FROM (
				SELECT made ->> 0 AS id, made ->> 1 AS data, made ->> 2 AS version, nth
				FROM jsonb_array_elements(CAST(? AS jsonb)) WITH ORDINALITY AS each (made, nth)
			) AS entry
			WHERE (entry.version IS NULL
				OR EXISTS (SELECT 1 FROM compute_api_records v WHERE v.kind = '${STICKY_DISK_VERSIONS}' AND v.id = entry.version))
				AND ${newest}
			ORDER BY entry.nth
			ON CONFLICT (kind, id) DO NOTHING`
		: `WITH base AS (
				SELECT COALESCE(MAX(seq), 0) AS seq FROM compute_api_records WHERE kind = '${DISK_HOLDERS}'
			)
			INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT '${DISK_HOLDERS}', json_extract(each.value, '$[0]'), base.seq + each.key + 1, 1, json_extract(each.value, '$[1]')
			FROM base, json_each(?) AS each
			WHERE (json_extract(each.value, '$[2]') IS NULL
				OR EXISTS (SELECT 1 FROM compute_api_records v WHERE v.kind = '${STICKY_DISK_VERSIONS}' AND v.id = json_extract(each.value, '$[2]')))
				AND ${newest}
			ORDER BY each.key
			ON CONFLICT (kind, id) DO NOTHING`;
	return {
		async claim(hostId, at) {
			const data = JSON.stringify({ id: hostId, at } satisfies StoredDiskReport);
			return (await driver.query(claimReport, [hostId, data, at])).length > 0;
		},
		async reconcile(hostId, at, changes) {
			if (changes.release.length === 0 && changes.hold.length === 0) return;
			const report = [DISK_REPORTS, hostId, JSON.stringify({ id: hostId, at } satisfies StoredDiskReport)];
			const statements: Bound[] = [{ sql: lockReport, params: report }];
			if (changes.release.length > 0) {
				statements.push({
					sql: releaseAll,
					params: [JSON.stringify(changes.release.map((holder) => [holder.id, JSON.stringify(holder)])), ...report],
				});
			}
			const stickyVersions = [
				...new Set(changes.hold.flatMap((holder) => (holder.kind === "sticky" ? [holder.version] : []))),
			].sort();
			if (stickyVersions.length > 0) {
				statements.push({
					sql: touchAll,
					params: [JSON.stringify(stickyVersions), ...report],
				});
			}
			if (changes.hold.length > 0) {
				statements.push({
					sql: holdAll,
					params: [
						JSON.stringify(
							changes.hold.map((holder) => [
								holder.id,
								JSON.stringify(holder),
								holder.kind === "sticky" ? holder.version : null,
							]),
						),
						...report,
					],
				});
			}
			await driver.batch(statements);
		},
	};
}

/** `DiskHoldersStore` in SQL. */
export const sqlDiskHolders = (driver: SqlDriver): DiskHoldersStore => ({
	diskHolders: sqlCollection(driver, DISK_HOLDERS),
	diskReports: sqlCollection(driver, DISK_REPORTS),
	diskHolderWrites: sqlDiskHolderWrites(driver),
});
