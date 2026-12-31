/** The writes that can take an owner from an organisation, in SQL (`owners.ts`). */
import { type SqlDriver, type SqlValue, sqlNumber } from "@kantel/sql";
import type { StoredMember } from "./accounts.ts";
import type { StoredDeletion, StoredDeparture } from "./deletions.ts";
import type { MemberWritten, OwnerWrites } from "./owners.ts";
import { nextSeq, parse, SELECT_DATA, SELECT_VERSIONED, textField, UPDATE_ATTEMPTS } from "./sql.ts";

/** The record whose version every write of `OwnerWrites` moves on, on Postgres: one for the whole deployment. */
const OWNER_TURNS = "ownerTurns";

/**
 * `OwnerWrites` in SQL: each write is one statement that carries its own check of who else owns the organisation, and
 * answers a row only when it was made, so one that was is never made again. SQLite (D1 too) has one writer at a time,
 * so that is enough. On Postgres two such statements at once would each still see the owner the other is removing: there
 * each also takes a turn, moving one record's version on from the one read just before. Of two at once the second waits
 * for that record, finds its version gone and writes nothing, and is made again seeing what the first did. One record
 * serves the deployment, as these writes are rare and an account's deletion is about every organisation its person owns.
 *
 * A removal's statement writes its departure too, which has the membership's ID: on SQLite, which has no `WITH` that
 * writes, the membership's row becomes the departure's (`OR REPLACE`: over an earlier one's).
 */
export function sqlOwnerWrites(driver: SqlDriver): OwnerWrites {
	const postgres = driver.dialect === "postgres";
	const field = (table: string, name: string) => textField(postgres, name, `${table}.data`);
	/** Whether the organisation of `member` (a table or alias) has another owner who isn't deleting their account. */
	const ownedStill = (member: string) => `EXISTS (
		SELECT 1 FROM compute_api_records other
		WHERE other.kind = 'members' AND ${field("other", "accountId")} = ${field(member, "accountId")}
			AND other.id <> ${member}.id AND ${field("other", "role")} = 'owner'
			AND NOT EXISTS (
				SELECT 1 FROM compute_api_records leaving
				WHERE leaving.kind = 'deletions' AND leaving.id = ${field("other", "userId")}
			)
	)`;
	const theRecord = "kind = 'members' AND id = ? AND version = ? AND data = ?";
	/** Whether `member` may go, or stop being an owner: another owner stays, or they are leaving with their account anyway. */
	const mayGo = (member: string) => `(
		${field(member, "role")} <> 'owner' OR ${ownedStill(member)}
		OR EXISTS (
			SELECT 1 FROM compute_api_records leaving
			WHERE leaving.kind = 'deletions' AND leaving.id = ${field(member, "userId")}
		)
	)`;
	const updateAny = `UPDATE compute_api_records SET data = ?, version = version + 1 WHERE ${theRecord}`;
	const updateGuarded = `${updateAny} AND ${mayGo("compute_api_records")}`;
	// The personal account is told by its ID, and a closing one by its text: an account's name may hold what Postgres
	// can't cast to `jsonb` (`list`), and a string field's quotes are escaped, so none can look like the field.
	const lastOwned = `SELECT ${field("mine", "accountId")} AS account FROM compute_api_records mine
		WHERE mine.kind = 'members' AND ${field("mine", "userId")} = ? AND ${field("mine", "role")} = 'owner'
			AND ${field("mine", "accountId")} <> ?
			AND EXISTS (
				SELECT 1 FROM compute_api_records account
				WHERE account.kind = 'accounts' AND account.id = ${field("mine", "accountId")}
					AND account.data NOT LIKE '%"closedAt":%'
			)
			AND NOT ${ownedStill("mine")}`;
	const insertDeletion = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT 'deletions', CAST(? AS TEXT), ${nextSeq(postgres, "deletions")}, 1, CAST(? AS TEXT)
		WHERE NOT EXISTS (${lastOwned})`;
	const turnVersion = async (): Promise<number> => {
		for (let attempt = 0; attempt < 2; attempt++) {
			const [row] = await driver.query(SELECT_VERSIONED, [OWNER_TURNS, "all"]);
			if (row !== undefined) return sqlNumber(row.version);
			await driver.query(
				`INSERT INTO compute_api_records (kind, id, seq, version, data)
					VALUES (?, 'all', nextval('compute_api_records_seq'), 1, '{"id":"all"}') ON CONFLICT (kind, id) DO NOTHING`,
				[OWNER_TURNS],
			);
		}
		throw new Error("The record owners' writes take turns on couldn't be made");
	};
	const onTurn = "EXISTS (SELECT 1 FROM turn)";
	/**
	 * Runs `sql`, a write ending in its `WHERE`, then `end`; whether it was made. On Postgres, only on its turn, and
	 * after `first`: more of its `WITH`, whose parameters come first.
	 */
	const write = async (sql: string, params: readonly SqlValue[], end = "", first = ""): Promise<boolean> => {
		if (!postgres) return (await driver.query(`${sql} ${end} RETURNING id`, params)).length > 0;
		// Read first, so the statement below, on that same turn, sees everything written on the turns before.
		const version = await turnVersion();
		const rows = await driver.query(
			`WITH turn AS (
				UPDATE compute_api_records SET version = version + 1
				WHERE kind = '${OWNER_TURNS}' AND id = 'all' AND version = ? RETURNING id
			)${first} ${sql} AND ${onTurn} ${end} RETURNING id`,
			[version, ...params],
		);
		return rows.length > 0;
	};
	/** Removes the membership read as `record`, if it may go, and writes its departure, in one statement. */
	const depart = (departure: StoredDeparture, record: readonly SqlValue[]): Promise<boolean> => {
		const data = JSON.stringify(departure);
		const guard = `WHERE ${theRecord} AND ${mayGo("compute_api_records")}`;
		return postgres
			? write(
					`INSERT INTO compute_api_records (kind, id, seq, version, data)
						SELECT 'departures', CAST(? AS TEXT), ${nextSeq(postgres, "departures")}, 1, CAST(? AS TEXT)
						WHERE EXISTS (SELECT 1 FROM gone)`,
					[...record, departure.id, data],
					"ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, version = compute_api_records.version + 1",
					`, gone AS (DELETE FROM compute_api_records ${guard} AND ${onTurn} RETURNING id)`,
				)
			: write(
					`UPDATE OR REPLACE compute_api_records
						SET kind = 'departures', seq = ${nextSeq(postgres, "departures")}, version = 1, data = ? ${guard}`,
					[data, ...record],
				);
	};
	const readMember = async (id: string) => {
		const [row] = await driver.query(SELECT_VERSIONED, ["members", id]);
		return row === undefined
			? undefined
			: { member: parse<StoredMember>(row), version: sqlNumber(row.version), data: String(row.data) };
	};
	const canGo = async (id: string) =>
		(
			await driver.query(
				`SELECT 1 AS yes FROM compute_api_records mine WHERE mine.kind = 'members' AND mine.id = ? AND ${mayGo("mine")}`,
				[id],
			)
		).length > 0;
	/**
	 * Makes one change to the membership `id`: `next` answers what it becomes, or undefined to refuse. With `departure`
	 * it is removed instead, and that written.
	 */
	async function change(
		id: string,
		next: (current: StoredMember) => StoredMember | undefined,
		departure?: StoredDeparture,
	): Promise<MemberWritten> {
		for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
			const read = await readMember(id);
			if (read === undefined) return { kept: "missing" };
			const member = next(read.member);
			if (member === undefined) return { kept: "refused" };
			const data = JSON.stringify(member);
			const record = [id, read.version, read.data];
			// Only a write that may take an owner away needs the check, and a turn.
			const keepsOwner = departure === undefined && member.role === "owner";
			const made = keepsOwner
				? (await driver.query(`${updateAny} RETURNING id`, [data, ...record])).length > 0
				: departure !== undefined
					? await depart(departure, record)
					: await write(updateGuarded, [data, ...record]);
			if (made) return { member };
			// Not made: the check refused it, or another write came first. Refused if it is still exactly as read and the
			// check still says no; else it is made again from what is there now.
			const after = await readMember(id);
			const untouched = after !== undefined && after.version === read.version && after.data === read.data;
			if (!keepsOwner && untouched && !(await canGo(id))) return { kept: "last_owner" };
		}
		throw new Error(`The membership ${id} kept changing while it was written; gave up after ${UPDATE_ATTEMPTS} tries`);
	}
	/** Whether a person, asked for by their ID twice, is there and isn't deleting their account. */
	const here = `EXISTS (
			SELECT 1 FROM compute_api_records person
			WHERE person.kind = 'users' AND person.id = ? AND ${field("person", "retiredAt")} IS NULL
		) AND NOT EXISTS (SELECT 1 FROM compute_api_records leaving WHERE leaving.kind = 'deletions' AND leaving.id = ?)`;
	const insertAccount = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT 'accounts', CAST(? AS TEXT), ${nextSeq(postgres, "accounts")}, 1, CAST(? AS TEXT) WHERE ${here}`;
	const insertOwner = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT 'members', CAST(? AS TEXT), ${nextSeq(postgres, "members")}, 1, CAST(? AS TEXT)`;
	return {
		async found(account, owner) {
			const person = [owner.userId, owner.userId];
			const accountRow = [account.id, JSON.stringify(account), ...person];
			const ownerRow = [owner.id, JSON.stringify(owner)];
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				if (!postgres) {
					await driver.batch([
						{ sql: insertAccount, params: accountRow },
						{
							sql: `${insertOwner} WHERE EXISTS (SELECT 1 FROM compute_api_records WHERE kind = 'accounts' AND id = ?)`,
							params: [...ownerRow, account.id],
						},
					]);
					return (await readMember(owner.id)) !== undefined;
				}
				// On a turn with `recordDeletion`, so of this and that person's deletion one sees the other.
				const made = await write(
					`${insertOwner} WHERE EXISTS (SELECT 1 FROM account)`,
					[...accountRow, ...ownerRow],
					"",
					`, account AS (${insertAccount} AND ${onTurn} RETURNING id)`,
				);
				if (made) return true;
				if ((await driver.query(`SELECT 1 AS yes WHERE ${here}`, person)).length === 0) return false;
			}
			throw new Error(`The organisation ${account.id} couldn't be made; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
		update: (id, to) => change(id, to),
		remove: (departure, should) =>
			change(departure.id, (current) => (should?.(current) === false ? undefined : current), departure),
		async recordDeletion(deletion: StoredDeletion) {
			const asked: SqlValue[] = [deletion.id, deletion.personalAccountId];
			for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
				const made = await write(
					insertDeletion,
					[deletion.id, JSON.stringify(deletion), ...asked],
					"ON CONFLICT (kind, id) DO NOTHING",
				);
				if (made) return undefined;
				// Recorded already, or this person is a last owner; else another write came first, and it is made again.
				if ((await driver.query(SELECT_DATA, ["deletions", deletion.id])).length > 0) return undefined;
				const [last] = await driver.query(lastOwned, asked);
				if (last !== undefined) return { lastOwnerOf: String(last.account) };
			}
			throw new Error(`The deletion ${deletion.id} couldn't be recorded; gave up after ${UPDATE_ATTEMPTS} tries`);
		},
	};
}
