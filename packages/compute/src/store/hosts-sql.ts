/** Hosts, their join tokens, pools and evacuations in SQL (`store/hosts.ts`). */
import type { SqlDriver, SqlRow } from "@kantel/sql";
import type { StoredAccount, StoredMember } from "./accounts.ts";
import type { StoredDeletion } from "./deletions.ts";
import type { HostsStore, StoredJoinToken } from "./hosts.ts";
import { loadPersonWithAccountSql } from "./people-sql.ts";
import { type Bound, parse, SELECT_DATA, sqlCollection, UPDATE_ATTEMPTS } from "./sql.ts";

/** `HostsStore` in SQL. */
export function sqlHosts(driver: SqlDriver): HostsStore {
	return {
		hosts: sqlCollection(driver, "hosts"),
		joinTokens: sqlCollection(driver, "joinTokens"),
		async updateJoinToken(id, change) {
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const [row] = await driver.query(SELECT_DATA, ["joinTokens", id]);
				if (row === undefined) return undefined;
				const token = parse<StoredJoinToken>(row);
				const maker = token.createdBy ?? "";
				const accountId = token.accountId ?? "";
				const found = await driver.query(loadPersonWithAccountSql, [maker, maker, accountId, `${accountId}:${maker}`]);
				const read = (kind: string) => found.find((one) => one.kind === kind);
				const [account, member, deletion] = [read("accounts"), read("members"), read("deletions")];
				const next = change(token, {
					...(account === undefined ? {} : { account: parse<StoredAccount>(account) }),
					...(member === undefined ? {} : { member: parse<StoredMember>(member) }),
					...(deletion === undefined ? {} : { deletion: parse<StoredDeletion>(deletion) }),
				});
				if (next === undefined) return undefined;
				// Each of them still as it was read, or still not there.
				const asRead = (kind: string, recordId: string, was: SqlRow | undefined): Bound => {
					const there = `SELECT 1 FROM compute_api_records r WHERE r.kind = '${kind}' AND r.id = ?`;
					return was === undefined
						? { sql: `NOT EXISTS (${there})`, params: [recordId] }
						: { sql: `EXISTS (${there} AND r.data = ?)`, params: [recordId, String(was.data)] };
				};
				const still = [
					asRead("accounts", accountId, account),
					asRead("members", `${accountId}:${maker}`, member),
					asRead("deletions", maker, deletion),
				];
				const data = JSON.stringify(next);
				const written = await driver.query(
					`UPDATE compute_api_records SET data = ?, version = version + 1
						WHERE kind = 'joinTokens' AND id = ? AND data = ? AND ${still.map(({ sql }) => sql).join(" AND ")}
						RETURNING id`,
					[data, id, String(row.data), ...still.flatMap(({ params }) => params)],
				);
				if (written.length > 0) return JSON.parse(data) as StoredJoinToken;
			}
			throw new Error(
				`The join token ${id} kept changing while it was updated; gave up after ${UPDATE_ATTEMPTS} tries`,
			);
		},
		pools: sqlCollection(driver, "pools"),
		evacuations: sqlCollection(driver, "evacuations"),
	};
}
