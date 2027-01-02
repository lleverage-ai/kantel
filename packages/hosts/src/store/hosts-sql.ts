/** The hosts that have joined, in SQL (`hosts.ts`). */
import type { SqlDriver } from "@kantel/sql";
import type { HostRecord, HostRecordsStore } from "./hosts.ts";
import { compareAndSet, parse, RETRY, SELECT_HOST } from "./sql.ts";

export type HostFlag = "draining" | "revoked";

/** Whether `table`'s host is none of `flags`, by the record's own fields, read once. */
export const hostIsntSql = (dialect: SqlDriver["dialect"], table: string, ...flags: HostFlag[]): string =>
	dialect === "postgres"
		? `(${table}.data::jsonb @@ '${flags.map((flag) => `$.${flag} == true`).join(" || ")}') IS NOT TRUE`
		: flags.map((flag) => `json_extract(${table}.data, '$.${flag}') IS NOT 1`).join(" AND ");

/** `HostRecordsStore` in SQL. */
export function sqlHosts(driver: SqlDriver): HostRecordsStore {
	const hostIsnt = (table: string, ...flags: HostFlag[]) => hostIsntSql(driver.dialect, table, ...flags);
	return {
		async insertHost(host) {
			await driver.query("INSERT INTO compute_hosts (id, credential_hash, joined_at, data) VALUES (?, ?, ?, ?)", [
				host.id,
				host.credentialHash,
				host.joinedAt,
				JSON.stringify(host),
			]);
		},
		async getHost(id) {
			const rows = await driver.query("SELECT data FROM compute_hosts WHERE id = ?", [id]);
			return rows[0] === undefined ? undefined : parse<HostRecord>(rows[0]);
		},
		async hostByCredential(hash) {
			const rows = await driver.query("SELECT data FROM compute_hosts WHERE credential_hash = ?", [hash]);
			return rows[0] === undefined ? undefined : parse<HostRecord>(rows[0]);
		},
		async listHosts() {
			const rows = await driver.query("SELECT data FROM compute_hosts ORDER BY joined_at, id");
			return rows.map((row) => parse<HostRecord>(row));
		},
		async putHost(host) {
			// Revocation sticks: a change that read the host before it was revoked (on any replica) can't write
			// `revoked: false` back. Revoking it reads nothing of the row, so nothing in the row can refuse it.
			const written = await driver.query(
				`INSERT INTO compute_hosts (id, credential_hash, joined_at, data) VALUES (?, ?, ?, ?)
				ON CONFLICT (id) DO UPDATE SET credential_hash = excluded.credential_hash, joined_at = excluded.joined_at,
					data = excluded.data
				WHERE ${host.revoked ? "true" : hostIsnt("compute_hosts", "revoked")}
				RETURNING id`,
				[host.id, host.credentialHash, host.joinedAt, JSON.stringify(host)],
			);
			if (written.length === 0) await this.updateHost(host.id, () => host);
		},
		async updateHost(id, change) {
			// Compare and set on the row's data as read: a write that lost to another reads again and redoes its change.
			return compareAndSet<HostRecord, HostRecord | undefined>(
				driver,
				{ select: SELECT_HOST, id, missing: undefined, label: `The host ${id}` },
				async (current, read) => {
					const next = change(current);
					if (next === undefined) return undefined;
					const written = current.revoked ? { ...next, revoked: true } : next;
					const won = await driver.query("UPDATE compute_hosts SET data = ? WHERE id = ? AND data = ? RETURNING id", [
						JSON.stringify(written),
						id,
						read,
					]);
					return won.length > 0 ? written : RETRY;
				},
			);
		},
	};
}
