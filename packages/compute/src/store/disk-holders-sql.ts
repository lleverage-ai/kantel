/** The disk store's holders in SQL (`store/disk-holders.ts`). */
import type { SqlDriver } from "@kantel/sql";
import type { DiskHoldersStore, DiskHolderWrites, StoredDiskReport } from "./disk-holders.ts";
import { nextSeq, sqlCollection } from "./sql.ts";
import { STICKY_DISK_VERSIONS } from "./sticky-disks-sql.ts";

/** The kinds of a holder and of a host's newest report. */
const DISK_HOLDERS = "diskHolders";
const DISK_REPORTS = "diskReports";

/**
 * `DiskHolderWrites` in SQL. `claim` is one conditional write of the host's report row. `reconcile` is one batch (one
 * transaction), each statement only while the report row holds exactly the report's `at`. It starts by moving that row's
 * version on, which takes the row: on Postgres a newer report's `claim` waits for the batch to commit (and then finds the
 * row changed, and reads it again), so the newer report reads the holders only once the older batch has landed, and an
 * older batch that starts after a newer claim finds the row changed and writes nothing. Then the releases, each only as
 * it was read; then for each holder, its sticky version's row's version moved on (which takes the row, so a `forget`
 * deleting it at the version it read waits and then finds it changed) and the holder's insert, only while that version's
 * row is there.
 */
function sqlDiskHolderWrites(driver: SqlDriver): DiskHolderWrites {
	const postgres = driver.dialect === "postgres";
	const seq = nextSeq(postgres);
	const reports = sqlCollection<StoredDiskReport>(driver, DISK_REPORTS);
	const newest = "EXISTS (SELECT 1 FROM compute_api_records r WHERE r.kind = ? AND r.id = ? AND r.data = ?)";
	const release = `DELETE FROM compute_api_records WHERE kind = ? AND id = ? AND data = ? AND ${newest}`;
	const touch = `UPDATE compute_api_records SET version = version + 1 WHERE kind = ? AND id = ? AND ${newest}`;
	const lockReport = "UPDATE compute_api_records SET version = version + 1 WHERE kind = ? AND id = ? AND data = ?";
	const hold = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT ?, ?, ${seq}, 1, ?
		WHERE EXISTS (SELECT 1 FROM compute_api_records v WHERE v.kind = ? AND v.id = ?) AND ${newest}
		ON CONFLICT (kind, id) DO NOTHING`;
	// A holder of a kind with no version record of its own (a template's root filesystem).
	const holdUnrecorded = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT ?, ?, ${seq}, 1, ?
		WHERE ${newest}
		ON CONFLICT (kind, id) DO NOTHING`;
	return {
		async claim(hostId, at) {
			const report: StoredDiskReport = { id: hostId, at };
			if (await reports.insert(report)) return true;
			return (await reports.update(hostId, (current) => (current.at < at ? report : undefined))) !== undefined;
		},
		async reconcile(hostId, at, changes) {
			const report = [DISK_REPORTS, hostId, JSON.stringify({ id: hostId, at } satisfies StoredDiskReport)];
			const statements = [
				{ sql: lockReport, params: report },
				...changes.release.map((holder) => ({
					sql: release,
					params: [DISK_HOLDERS, holder.id, JSON.stringify(holder), ...report],
				})),
				...changes.hold.flatMap((holder) =>
					holder.kind !== "sticky"
						? [
								{
									sql: holdUnrecorded,
									params: [
										DISK_HOLDERS,
										holder.id,
										...(postgres ? [] : [DISK_HOLDERS]),
										JSON.stringify(holder),
										...report,
									],
								},
							]
						: [
								{ sql: touch, params: [STICKY_DISK_VERSIONS, holder.version, ...report] },
								{
									sql: hold,
									params: [
										DISK_HOLDERS,
										holder.id,
										...(postgres ? [] : [DISK_HOLDERS]),
										JSON.stringify(holder),
										STICKY_DISK_VERSIONS,
										holder.version,
										...report,
									],
								},
							],
				),
			];
			if (statements.length > 1) await driver.batch(statements);
		},
	};
}

/** `DiskHoldersStore` in SQL. */
export const sqlDiskHolders = (driver: SqlDriver): DiskHoldersStore => ({
	diskHolders: sqlCollection(driver, DISK_HOLDERS),
	diskReports: sqlCollection(driver, DISK_REPORTS),
	diskHolderWrites: sqlDiskHolderWrites(driver),
});
