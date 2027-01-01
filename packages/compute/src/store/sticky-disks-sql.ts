/** Sticky disks in SQL (`store/sticky-disks.ts`). */
import { type SqlDriver, type SqlValue, sqlNumber } from "@kantel/sql";
import type { StoredDiskHolder } from "./disk-holders.ts";
import {
	ACCOUNT_OPEN,
	type Bound,
	inJson,
	nextSeq,
	parse,
	refuseClosed,
	SELECT_DATA,
	SELECT_VERSIONED,
	sqlCollection,
	UPDATE_ATTEMPTS,
	UPDATE_VERSIONED,
} from "./sql.ts";
import {
	type StickyDisksStore,
	type StickyDiskWrites,
	type StoredStickyDisk,
	type StoredStickyDiskVersion,
	stickyDiskNameId,
	stickyRunNoted,
} from "./sticky-disks.ts";

/** The kinds of a sticky disk, of its name's claim and of its versions. */
const STICKY_DISKS = "stickyDisks";
const STICKY_DISK_NAMES = "stickyDiskNames";
export const STICKY_DISK_VERSIONS = "stickyDiskVersions";

/**
 * `StickyDiskWrites` in SQL, each a `batchQuery` (one transaction), so an interruption leaves all of a write or none of
 * it, and each tells whether it landed from `RETURNING` rather than follow-up reads:
 *
 * - `create`: the name's claim, inserted unless the name or disk ID is taken or the account isn't open, and the disk,
 *   inserted only when the claim then names it (`RETURNING id`).
 * - `tombstone`: the disk's write over the version it read (as `update`, `RETURNING id`), and the release of its name's
 *   claim, only a claim naming this disk and only while the disk's row holds exactly the tombstone written (or,
 *   tombstoned already, read); another writer's change first means neither lands, and it reads again.
 *
 * Rows are matched by their exact stored text, never by a field read out of it: Postgres can't cast to `jsonb` the JSON
 * JavaScript writes for a NUL or a lone surrogate, which a disk's description may hold, and such a disk must stay
 * deletable. A claim's text is always `claimData`'s.
 * - `commit`: the disk's write over the live version it read (only while no version holds that ID), and the version's
 *   insert (`RETURNING id`), only when the disk's row then holds exactly what was written, so a tombstone (or another
 *   commit) that came first means no version is recorded.
 * - `forget`: the version's delete (`RETURNING id`), only while its disk's row holds exactly what was read, which named
 *   another head, and while the version's row is still at the version it was read at, before its holders were: a commit
 *   (or tombstone) that came first, or a holder recorded meanwhile (`sqlDiskHolderWrites` changes the row's version as
 *   it records one), means it reads again.
 * - `pool`: all asked disks read in one statement, then each disk with no pool written over the version it read
 *   (`RETURNING id`), only while every other disk being given the pool still holds what was read of it or what this
 *   write gives it, so a disk another writer changed since it was read means none lands (or a retry sees the new state).
 *   On Postgres their rows are locked first (`FOR UPDATE`), so none changes between the batch's statements; SQLite
 *   (D1 too) has one writer at a time.
 * - `noteRun`: the disk's `update` over the version it read, unfenced.
 */
function sqlStickyDiskWrites(driver: SqlDriver): StickyDiskWrites {
	const disks = sqlCollection<StoredStickyDisk>(driver, STICKY_DISKS);
	const postgres = driver.dialect === "postgres";
	const seq = nextSeq(postgres);
	const seqParams = (kind: string): SqlValue[] => (postgres ? [] : [kind]);
	const batchQuery = (statements: readonly Bound[]) => {
		if (driver.batchQuery === undefined) throw new Error("The compute store needs a SQL driver with batchQuery");
		return driver.batchQuery(statements);
	};
	const insertClaim = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT ?, ?, ${seq}, 1, ?
		WHERE ${ACCOUNT_OPEN} AND NOT EXISTS (SELECT 1 FROM compute_api_records d WHERE d.kind = ? AND d.id = ?)
		ON CONFLICT (kind, id) DO NOTHING`;
	const insertDisk = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT ?, ?, ${seq}, 1, ?
		WHERE EXISTS (SELECT 1 FROM compute_api_records n WHERE n.kind = ? AND n.id = ? AND n.data = ?)
		ON CONFLICT (kind, id) DO NOTHING RETURNING id`;
	const releaseClaim = `DELETE FROM compute_api_records
		WHERE kind = ? AND id = ? AND data = ?
		AND EXISTS (SELECT 1 FROM compute_api_records d WHERE d.kind = ? AND d.id = ? AND d.data = ?)`;
	/** A disk's claim on its name, as `create` writes it: the text every claim of that disk has. */
	const claimData = (disk: StoredStickyDisk): string =>
		JSON.stringify({ id: stickyDiskNameId(disk.accountId, disk.name), accountId: disk.accountId, diskId: disk.id });
	const updateDiskForCommit = `UPDATE compute_api_records SET data = ?, version = version + 1
		WHERE kind = ? AND id = ? AND version = ? AND data = ?
			AND NOT EXISTS (SELECT 1 FROM compute_api_records v WHERE v.kind = ? AND v.id = ?)
		RETURNING id`;
	const insertVersion = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT ?, ?, ${seq}, 1, ?
		WHERE EXISTS (SELECT 1 FROM compute_api_records d WHERE d.kind = ? AND d.id = ? AND d.data = ?)
		ON CONFLICT (kind, id) DO NOTHING RETURNING id`;
	const deleteVersion = `DELETE FROM compute_api_records
		WHERE kind = ? AND id = ? AND version = ?
		AND EXISTS (SELECT 1 FROM compute_api_records d WHERE d.kind = ? AND d.id = ? AND d.data = ?)
		RETURNING id`;
	const selectDisks = `SELECT id, data, version FROM compute_api_records WHERE kind = ? AND id ${inJson(postgres)}`;
	const holders = sqlCollection<StoredDiskHolder>(driver, "diskHolders");
	return {
		async create(disk) {
			const claim = stickyDiskNameId(disk.accountId, disk.name);
			const claimed = claimData(disk);
			const [, inserted] = await batchQuery([
				{
					sql: insertClaim,
					params: [
						STICKY_DISK_NAMES,
						claim,
						...seqParams(STICKY_DISK_NAMES),
						claimed,
						disk.accountId,
						STICKY_DISKS,
						disk.id,
					],
				},
				{
					sql: insertDisk,
					params: [
						STICKY_DISKS,
						disk.id,
						...seqParams(STICKY_DISKS),
						JSON.stringify(disk),
						STICKY_DISK_NAMES,
						claim,
						claimed,
					],
				},
			]);
			if ((inserted?.length ?? 0) > 0) return true;
			await refuseClosed(driver, disk.accountId);
			return false;
		},
		async tombstone(id, at) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, [STICKY_DISKS, id]);
				if (row === undefined) return undefined;
				const current = parse<StoredStickyDisk>(row);
				const claim = stickyDiskNameId(current.accountId, current.name);
				const claimed = claimData(current);
				// Released only while the disk's row is exactly `tombstone`: the one this attempt wrote, or read.
				const release = (tombstone: string): Bound => ({
					sql: releaseClaim,
					params: [STICKY_DISK_NAMES, claim, claimed, STICKY_DISKS, id, tombstone],
				});
				if (current.deletedAt === undefined) {
					const tombstone = JSON.stringify({ ...current, deletedAt: at, updatedAt: at } satisfies StoredStickyDisk);
					const [updated] = await batchQuery([
						{ sql: UPDATE_VERSIONED, params: [tombstone, STICKY_DISKS, id, sqlNumber(row.version), String(row.data)] },
						release(tombstone),
					]);
					if ((updated?.length ?? 0) > 0) return JSON.parse(tombstone) as StoredStickyDisk;
					continue;
				}
				const [, afterRows, heldRows] = await batchQuery([
					release(String(row.data)),
					{ sql: SELECT_DATA, params: [STICKY_DISKS, id] },
					{
						sql: "SELECT 1 AS held FROM compute_api_records WHERE kind = ? AND id = ? AND data = ?",
						params: [STICKY_DISK_NAMES, claim, claimed],
					},
				]);
				const [after] = afterRows ?? [];
				if (after === undefined) return undefined;
				const now = parse<StoredStickyDisk>(after);
				if (now.deletedAt !== undefined && (heldRows?.length ?? 0) === 0) return now;
			}
			throw new Error(
				`The sticky disk ${id} kept changing while it was deleted; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		async commit(version, at) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_VERSIONED, [STICKY_DISKS, version.diskId]);
				if (row === undefined) return undefined;
				const current = parse<StoredStickyDisk>(row);
				if (current.deletedAt !== undefined) return undefined;
				const commits = (current.commits ?? 0) + 1;
				const data = JSON.stringify({
					...current,
					head: version.id,
					commits,
					updatedAt: at,
				} satisfies StoredStickyDisk);
				const recorded: StoredStickyDiskVersion = { ...version, seq: commits };
				const recordedData = JSON.stringify(recorded);
				const [, inserted, existing] = await batchQuery([
					{
						sql: updateDiskForCommit,
						params: [
							data,
							STICKY_DISKS,
							version.diskId,
							sqlNumber(row.version),
							String(row.data),
							STICKY_DISK_VERSIONS,
							version.id,
						],
					},
					{
						sql: insertVersion,
						params: [
							STICKY_DISK_VERSIONS,
							version.id,
							...seqParams(STICKY_DISK_VERSIONS),
							recordedData,
							STICKY_DISKS,
							version.diskId,
							data,
						],
					},
					{
						sql: "SELECT 1 AS found FROM compute_api_records WHERE kind = ? AND id = ?",
						params: [STICKY_DISK_VERSIONS, version.id],
					},
				]);
				if ((inserted?.length ?? 0) > 0) return JSON.parse(recordedData) as StoredStickyDiskVersion;
				// Recorded by another write under this ID: never this commit's.
				if ((existing?.length ?? 0) > 0) return undefined;
			}
			throw new Error(
				`The sticky disk ${version.diskId} kept changing while a version was committed; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		async forget(id, keep) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [versionRow] = await driver.query(SELECT_VERSIONED, [STICKY_DISK_VERSIONS, id]);
				if (versionRow === undefined) return true;
				const version = parse<StoredStickyDiskVersion>(versionRow);
				const [row] = await driver.query(SELECT_DATA, [STICKY_DISKS, version.diskId]);
				if (row !== undefined && parse<StoredStickyDisk>(row).head === id) return false;
				if (keep !== undefined) {
					const held = (await holders.list({ objectId: version.diskId })).filter(
						(holder) => holder.kind === "sticky" && holder.version === id,
					);
					if (keep(held)) return false;
				}
				const at = sqlNumber(versionRow.version);
				const [deleted, stillThere] = await batchQuery([
					row === undefined
						? {
								sql: "DELETE FROM compute_api_records WHERE kind = ? AND id = ? AND version = ? RETURNING id",
								params: [STICKY_DISK_VERSIONS, id, at],
							}
						: {
								sql: deleteVersion,
								params: [STICKY_DISK_VERSIONS, id, at, STICKY_DISKS, version.diskId, String(row.data)],
							},
					{
						sql: "SELECT 1 AS found FROM compute_api_records WHERE kind = ? AND id = ?",
						params: [STICKY_DISK_VERSIONS, id],
					},
				]);
				if ((deleted?.length ?? 0) > 0 || (stillThere?.length ?? 0) === 0) return true;
			}
			throw new Error(
				`The sticky disk version ${id} kept changing while it was forgotten; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		async pool(ids, poolId) {
			const unique = [...new Set(ids)].sort();
			if (unique.length === 0) return undefined;
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const rows = await driver.query(selectDisks, [STICKY_DISKS, JSON.stringify(unique)]);
				const byId = new Map(rows.map((row) => [String(row.id), row]));
				const read: { id: string; version: SqlValue; was: string; disk: StoredStickyDisk }[] = [];
				for (const id of unique) {
					const row = byId.get(id);
					if (row === undefined) continue;
					const disk = parse<StoredStickyDisk>(row);
					if (disk.deletedAt !== undefined) continue;
					if (disk.poolId !== undefined && disk.poolId !== poolId) return { diskId: id, poolId: disk.poolId };
					read.push({ id, version: sqlNumber(row.version), was: String(row.data), disk });
				}
				const giving = read
					.filter((each) => each.disk.poolId === undefined)
					.map((each) => ({ ...each, next: JSON.stringify({ ...each.disk, poolId } satisfies StoredStickyDisk) }));
				if (giving.length === 0) return undefined;
				const statements: Bound[] = postgres
					? [
							{
								sql: `SELECT id FROM compute_api_records WHERE kind = ? AND id ${inJson(postgres)} ORDER BY id FOR UPDATE`,
								params: [STICKY_DISKS, JSON.stringify(giving.map((each) => each.id))],
							},
						]
					: [];
				for (const each of giving) {
					const others = giving.filter((other) => other.id !== each.id);
					// Every other disk as it was read, or as this write gives it.
					const unchanged = others
						.map(
							() =>
								" AND EXISTS (SELECT 1 FROM compute_api_records o WHERE o.kind = ? AND o.id = ? AND (o.data = ? OR o.data = ?))",
						)
						.join("");
					statements.push({
						sql: `UPDATE compute_api_records SET data = ?, version = version + 1
							WHERE kind = ? AND id = ? AND version = ? AND data = ?${unchanged}
							RETURNING id`,
						params: [
							each.next,
							STICKY_DISKS,
							each.id,
							each.version,
							each.was,
							...others.flatMap((other) => [STICKY_DISKS, other.id, other.was, other.next]),
						],
					});
				}
				const answers = await batchQuery(statements);
				const updated = postgres ? answers.slice(1) : answers;
				if (updated.every((written) => written.length > 0)) return undefined;
			}
			throw new Error(
				`The sticky disks ${unique.join(", ")} kept changing while they were given a pool; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		async noteRun(id, hostId, at) {
			await disks.update(id, (disk) => stickyRunNoted(disk, hostId, at));
		},
	};
}

/** `StickyDisksStore` in SQL. */
export const sqlStickyDisks = (driver: SqlDriver): StickyDisksStore => ({
	stickyDisks: sqlCollection(driver, STICKY_DISKS),
	stickyDiskVersions: sqlCollection(driver, STICKY_DISK_VERSIONS),
	stickyDiskNames: sqlCollection(driver, STICKY_DISK_NAMES),
	stickyDiskWrites: sqlStickyDiskWrites(driver),
});
