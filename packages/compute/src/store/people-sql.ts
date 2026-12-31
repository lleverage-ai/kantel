/** The people who sign in, in SQL (`people.ts`). */
import { type SqlDriver, type SqlRow, sqlNumber } from "@kantel/sql";
import type { StoredAccount, StoredMember } from "./accounts.ts";
import type { StoredDeletion } from "./deletions.ts";
import type { PeopleStore, PersonWrites, StoredUser } from "./people.ts";
import { chunksOf, parse, SELECT_DATA, sqlCollection, textField } from "./sql.ts";

/** A person's record and account deletion, and an account and their membership of it, by the four IDs. */
export const loadPersonWithAccountSql = `SELECT kind, data FROM compute_api_records WHERE kind = 'users' AND id = ?
		UNION ALL
		SELECT kind, data FROM compute_api_records WHERE kind = 'deletions' AND id = ?
		UNION ALL
		SELECT kind, data FROM compute_api_records WHERE kind = 'accounts' AND id = ?
		UNION ALL
		SELECT kind, data FROM compute_api_records WHERE kind = 'members' AND id = ?`;

/** The person, their deletion, the account and their membership of it among rows of several kinds. */
export function personIn(rows: readonly SqlRow[]): Awaited<ReturnType<PeopleStore["loadPerson"]>> {
	const read = <T>(kind: string): T | undefined => {
		const row = rows.find((one) => one.kind === kind);
		return row === undefined ? undefined : parse<T>(row);
	};
	const user = read<StoredUser>("users");
	const deletion = read<StoredDeletion>("deletions");
	const account = read<StoredAccount>("accounts");
	const member = read<StoredMember>("members");
	return {
		...(user === undefined ? {} : { user }),
		...(deletion === undefined ? {} : { deletion }),
		...(account === undefined ? {} : { account }),
		...(member === undefined ? {} : { member }),
	};
}

/**
 * A person's first records, each one conditional insert: written only while the user's record exists with no
 * `retiredAt`. On Postgres the user's row is held (`FOR SHARE`) for the insert, so a retirement waits for it, and an
 * insert that waited reads the retirement; SQLite (D1 too) has one writer at a time.
 */
function sqlPersonWrites(driver: SqlDriver): PersonWrites {
	const postgres = driver.dialect === "postgres";
	const statement = postgres
		? `INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT ?, ?, nextval('compute_api_records_seq'), 1, ?
			FROM compute_api_records u
			WHERE u.kind = 'users' AND u.id = ? AND (compute_api_jsonb(u.data) ->> 'retiredAt') IS NULL
			FOR SHARE OF u
			ON CONFLICT (kind, id) DO NOTHING RETURNING id`
		: `INSERT INTO compute_api_records (kind, id, seq, version, data)
			SELECT ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = ?), 1, ?
			WHERE EXISTS (
				SELECT 1 FROM compute_api_records u
				WHERE u.kind = 'users' AND u.id = ? AND json_extract(u.data, '$.retiredAt') IS NULL
			)
			ON CONFLICT (kind, id) DO NOTHING RETURNING id`;
	const insert = async (kind: string, record: { readonly id: string }, userId: string) => {
		const data = JSON.stringify(record);
		const rows = await driver.query(
			statement,
			postgres ? [kind, record.id, data, userId] : [kind, record.id, kind, data, userId],
		);
		return rows.length > 0;
	};
	// A closed account is told by its text, as `sqlOwnerWrites` tells it.
	const joinable = `i.kind = 'invites' AND i.id = ? AND i.data = ? AND a.kind = 'accounts' AND a.id = ?
		AND a.data NOT LIKE '%"closedAt":%' AND u.kind = 'users' AND u.id = ?`;
	const from = "compute_api_records i, compute_api_records a, compute_api_records u";
	const useInvite = "UPDATE compute_api_records SET data = ?, version = version + 1 WHERE kind = 'invites' AND id = ?";
	return {
		insertAccount: (account, userId) => insert("accounts", account, userId),
		insertMember: (member) => insert("members", member, member.userId),
		async join(invite, member, usedAt) {
			const data = JSON.stringify(member);
			const read = JSON.stringify(invite);
			const used = JSON.stringify({ ...invite, usedAt, usedBy: member.userId });
			const where = [invite.id, read, member.accountId, member.userId];
			if (postgres) {
				// One statement. The invite's row is held first, so of two joins on it the second finds it used.
				const rows = await driver.query(
					`WITH joined AS (
						INSERT INTO compute_api_records (kind, id, seq, version, data)
						SELECT 'members', CAST(? AS TEXT), nextval('compute_api_records_seq'), 1, CAST(? AS TEXT)
						FROM ${from} WHERE ${joinable} AND (compute_api_jsonb(u.data) ->> 'retiredAt') IS NULL
						FOR UPDATE OF i FOR SHARE OF a, u
						ON CONFLICT (kind, id) DO NOTHING RETURNING id
					) ${useInvite} AND EXISTS (SELECT 1 FROM joined) RETURNING id`,
					[member.id, data, ...where, used, invite.id],
				);
				return rows.length > 0;
			}
			// The invite's use only beside this very membership (its `joinId`), which is then how whether it landed is told.
			await driver.batch([
				{
					sql: `INSERT INTO compute_api_records (kind, id, seq, version, data)
						SELECT 'members', ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = 'members'), 1, ?
						FROM ${from} WHERE ${joinable} AND json_extract(u.data, '$.retiredAt') IS NULL
						ON CONFLICT (kind, id) DO NOTHING`,
					params: [member.id, data, ...where],
				},
				{
					sql: `${useInvite} AND data = ?
						AND EXISTS (SELECT 1 FROM compute_api_records WHERE kind = 'members' AND id = ? AND data = ?)`,
					params: [used, invite.id, read, member.id, data],
				},
			]);
			const [landed] = await driver.query(SELECT_DATA, ["members", member.id]);
			return landed !== undefined && parse<StoredMember>(landed).joinId === member.joinId;
		},
	};
}

/** `PeopleStore` in SQL. */
export function sqlPeople(driver: SqlDriver): PeopleStore {
	const inAccount = textField(driver.dialect === "postgres", "accountId", "member.data");
	const countedAccounts = `SELECT data, (
			SELECT COUNT(*) FROM compute_api_records member
			WHERE member.kind = 'members' AND ${inAccount} = account.id
		) AS members
		FROM compute_api_records account WHERE kind = 'accounts'`;
	return {
		users: sqlCollection(driver, "users"),
		async loadPerson(userId, accountId) {
			return personIn(
				accountId === undefined
					? await driver.query(
							"SELECT kind, data FROM compute_api_records WHERE id = ? AND kind IN ('deletions', 'users')",
							[userId],
						)
					: await driver.query(loadPersonWithAccountSql, [userId, userId, accountId, `${accountId}:${userId}`]),
			);
		},
		async accountsCounted(ids) {
			const parts = await Promise.all(
				chunksOf([...new Set(ids)]).map((part) =>
					driver.query(`${countedAccounts} AND id IN (${part.map(() => "?").join(", ")})`, part),
				),
			);
			return parts.flat().map((row) => ({ ...parse<StoredAccount>(row), memberCount: sqlNumber(row.members) }));
		},
		personWrites: sqlPersonWrites(driver),
	};
}
