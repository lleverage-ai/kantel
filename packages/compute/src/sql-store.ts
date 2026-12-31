/**
 * The compute plane's records in SQL (Postgres self-hosted, SQLite on D1 or `node:sqlite`), so a gateway keeps them
 * across restarts and several gateways over one database share them. It behaves as the memory store does
 * (`store.ts`): records copied in and out, `list` oldest first by first insertion, and `update` and `insert`
 * atomic.
 *
 * Every collection is rows of one table, `compute_api_records`: its kind (the collection's name), its ID, `seq` (when
 * it was first put, which a replace keeps), `version` (bumped on every write) and the record as JSON. The `SqlDriver`
 * has no interactive transactions (D1 has none), so `update` is optimistic: it reads the record and its version,
 * changes it, and writes it only if the version is still the one it read, else reads again and retries.
 *
 * It keeps exactly what the memory store keeps: secrets as their SHA-256 hex, except a webhook's signing secret and a
 * device sign-in's key secret until it is collected, and environments' protected values and secret files sealed with
 * the deployment's key. Nothing here logs a record. A new collection is a new kind in the same table, so it needs no
 * migration.
 *
 * The parts are in `store/`: each kind's statements in a module beside its memory store (`webhooks-sql.ts` by
 * `webhooks.ts`), what they share in `sql.ts`, and the table, its indexes and their migrations in `schema.ts`.
 *
 * It is `persistent`: the service seals nothing without the deployment's own secrets key.
 */
import { type SqlDriver, type SqlRow, type SqlValue, sqlNumber } from "@kantel/sql";
import type { StoredGithubRunnerJob } from "./github-runners.ts";
import { sqlCommands } from "./store/commands-sql.ts";
import { sqlDiskHolders } from "./store/disk-holders-sql.ts";
import { sqlEgress } from "./store/egress-sql.ts";
import { sqlEvents } from "./store/events-sql.ts";
import { sqlExpiry } from "./store/expiry-sql.ts";
import { sqlIdempotency } from "./store/idempotency-sql.ts";
import { sqlSandboxPlaces } from "./store/sandbox-places-sql.ts";
import { sqlSandboxSweep } from "./store/sandbox-sweep-sql.ts";
import { sqlSandboxes } from "./store/sandboxes-sql.ts";
import { sqlSnapshots } from "./store/snapshots-sql.ts";
import {
	type Bound,
	parse,
	SELECT_DATA,
	SELECT_VERSIONED,
	sqlCollection,
	sqlCursors,
	UPDATE_ATTEMPTS,
	upsertSql,
} from "./store/sql.ts";
import { sqlStickyDisks } from "./store/sticky-disks-sql.ts";
import { sqlTemplates } from "./store/templates-sql.ts";
import { sqlUsage } from "./store/usage-sql.ts";
import { sqlWebhooks } from "./store/webhooks-sql.ts";
import type {
	ComputeStore,
	MemberWritten,
	OwnerWrites,
	PersonWrites,
	StoredAccount,
	StoredApiKey,
	StoredDeletion,
	StoredDeparture,
	StoredDeviceLogin,
	StoredFileUrl,
	StoredJoinToken,
	StoredMember,
	StoredUser,
} from "./store.ts";

export { computeStoreSchema, type IndexChange, migrateComputeStore, pendingIndexChanges } from "./store/schema.ts";
export { sqlCollection } from "./store/sql.ts";

/** The record whose version every write of `OwnerWrites` moves on, on Postgres: one for the whole deployment. */
const OWNER_TURNS = "ownerTurns";
/** A `ComputeStore` in SQL. Run `migrateComputeStore` first. */
export function createSqlComputeStore(driver: SqlDriver): ComputeStore {
	const postgres = driver.dialect === "postgres";
	const githubRunnerJobs = sqlCollection<StoredGithubRunnerJob>(driver, "githubRunnerJobs");
	const loadApiKeySql = (byId: boolean) => {
		const ownerExpr = postgres ? "(compute_api_jsonb(data) ->> 'ownerUserId')" : "json_extract(data, '$.ownerUserId')";
		const accountExpr = postgres ? "(compute_api_jsonb(data) ->> 'accountId')" : "json_extract(data, '$.accountId')";
		const matchExpr = byId
			? "id = ?"
			: postgres
				? "(compute_api_jsonb(data) ->> 'secretHash') = ?"
				: "json_extract(data, '$.secretHash') = ?";
		return `WITH key_row AS MATERIALIZED (
				SELECT data, ${ownerExpr} AS owner_id, ${accountExpr} AS account_id
				FROM compute_api_records
				WHERE kind = 'apiKeys' AND ${matchExpr}
				LIMIT 1
			)
			SELECT 'apiKeys' AS kind, data FROM key_row
			UNION ALL
			SELECT r.kind, r.data FROM compute_api_records r JOIN key_row k ON r.kind = 'deletions' AND r.id = k.owner_id
			UNION ALL
			SELECT r.kind, r.data FROM compute_api_records r JOIN key_row k ON r.kind = 'accounts' AND r.id = k.account_id
			UNION ALL
			SELECT r.kind, r.data FROM compute_api_records r JOIN key_row k ON r.kind = 'members' AND r.id = k.account_id || ':' || k.owner_id`;
	};
	const loadApiKeyByHashSql = loadApiKeySql(false);
	const loadApiKeyByIdSql = loadApiKeySql(true);
	const loadPersonWithAccountSql = `SELECT kind, data FROM compute_api_records WHERE kind = 'users' AND id = ?
		UNION ALL
		SELECT kind, data FROM compute_api_records WHERE kind = 'deletions' AND id = ?
		UNION ALL
		SELECT kind, data FROM compute_api_records WHERE kind = 'accounts' AND id = ?
		UNION ALL
		SELECT kind, data FROM compute_api_records WHERE kind = 'members' AND id = ?`;
	const listRecentGithubRunnerJobsSql = postgres
		? `SELECT data FROM compute_api_records
			WHERE kind = 'githubRunnerJobs' AND (compute_api_jsonb(data) ->> 'integrationId') = ?
			ORDER BY (compute_api_jsonb(data) ->> 'queuedAt')::double precision DESC, (compute_api_jsonb(data) ->> 'jobId')::double precision DESC
			LIMIT ?`
		: `SELECT data FROM compute_api_records
			WHERE kind = 'githubRunnerJobs' AND json_extract(data, '$.integrationId') = ?
			ORDER BY json_extract(data, '$.queuedAt') DESC, json_extract(data, '$.jobId') DESC
			LIMIT ?`;
	const pruneGithubRunnerJobsSql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'githubRunnerJobs' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'githubRunnerJobs'
					AND (compute_api_jsonb(data) ->> 'integrationId') = ?
					AND (compute_api_jsonb(data) ->> 'state') IN ('completed', 'ignored')
					AND (compute_api_jsonb(data) ->> 'updatedAt')::double precision < ?
				LIMIT ?
			) RETURNING id`
		: `DELETE FROM compute_api_records
			WHERE kind = 'githubRunnerJobs' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'githubRunnerJobs'
					AND json_extract(data, '$.integrationId') = ?
					AND json_extract(data, '$.state') IN ('completed', 'ignored')
					AND json_extract(data, '$.updatedAt') < ?
				LIMIT ?
			) RETURNING id`;
	const fileUrls = sqlCollection<StoredFileUrl>(driver, "fileUrls");
	const deviceLogins = sqlCollection<StoredDeviceLogin>(driver, "deviceLogins");
	const pruneExpiredFileUrlsSql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'fileUrls' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'fileUrls' AND (compute_api_jsonb(data) ->> 'expiresAt')::double precision <= ?
				LIMIT ?
			) RETURNING id`
		: `DELETE FROM compute_api_records
			WHERE kind = 'fileUrls' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'fileUrls' AND json_extract(data, '$.expiresAt') <= ?
				LIMIT ?
			) RETURNING id`;
	const pruneExpiredDeviceLoginsSql = postgres
		? `DELETE FROM compute_api_records
			WHERE kind = 'deviceLogins' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'deviceLogins' AND (compute_api_jsonb(data) ->> 'expiresAt')::double precision <= ?
				LIMIT ?
			) RETURNING id`
		: `DELETE FROM compute_api_records
			WHERE kind = 'deviceLogins' AND id IN (
				SELECT id FROM compute_api_records
				WHERE kind = 'deviceLogins' AND json_extract(data, '$.expiresAt') <= ?
				LIMIT ?
			) RETURNING id`;
	const countPendingDeviceLoginsSql = postgres
		? `SELECT COUNT(*) AS count FROM compute_api_records
			WHERE kind = 'deviceLogins'
				AND (compute_api_jsonb(data) ->> 'state') = 'pending'
				AND (compute_api_jsonb(data) ->> 'expiresAt')::double precision > ?`
		: `SELECT COUNT(*) AS count FROM compute_api_records
			WHERE kind = 'deviceLogins'
				AND json_extract(data, '$.state') = 'pending'
				AND json_extract(data, '$.expiresAt') > ?`;
	return {
		persistent: true,
		...sqlSandboxes(driver),
		...sqlSandboxPlaces(driver),
		...sqlSandboxSweep(driver),
		...sqlUsage(driver),
		...sqlEvents(driver),
		...sqlWebhooks(driver),
		...sqlCommands(driver),
		...sqlSnapshots(driver),
		...sqlEgress(driver),
		...sqlTemplates(driver),
		...sqlStickyDisks(driver),
		...sqlDiskHolders(driver),
		...sqlIdempotency(driver),
		...sqlExpiry(driver),
		...sqlCursors(driver),
		users: sqlCollection(driver, "users"),
		async loadPerson(userId, accountId) {
			const rows =
				accountId === undefined
					? await driver.query<{ kind: unknown; data: unknown }>(
							"SELECT kind, data FROM compute_api_records WHERE id = ? AND kind IN ('deletions', 'users')",
							[userId],
						)
					: await driver.query<{ kind: unknown; data: unknown }>(loadPersonWithAccountSql, [
							userId,
							userId,
							accountId,
							`${accountId}:${userId}`,
						]);
			let user: StoredUser | undefined;
			let deletion: StoredDeletion | undefined;
			let account: StoredAccount | undefined;
			let member: StoredMember | undefined;
			for (const row of rows) {
				if (typeof row.data !== "string") continue;
				if (row.kind === "users") user = JSON.parse(row.data) as StoredUser;
				else if (row.kind === "deletions") deletion = JSON.parse(row.data) as StoredDeletion;
				else if (row.kind === "accounts") account = JSON.parse(row.data) as StoredAccount;
				else if (row.kind === "members") member = JSON.parse(row.data) as StoredMember;
			}
			return {
				...(user === undefined ? {} : { user }),
				...(deletion === undefined ? {} : { deletion }),
				...(account === undefined ? {} : { account }),
				...(member === undefined ? {} : { member }),
			};
		},
		async loadApiKey(by) {
			const rows = await driver.query<{ kind: unknown; data: unknown }>(
				"id" in by ? loadApiKeyByIdSql : loadApiKeyByHashSql,
				["id" in by ? by.id : by.secretHash],
			);
			let key: StoredApiKey | undefined;
			let deletion: StoredDeletion | undefined;
			let account: StoredAccount | undefined;
			let member: StoredMember | undefined;
			for (const row of rows) {
				if (typeof row.data !== "string") continue;
				if (row.kind === "apiKeys") key = JSON.parse(row.data) as StoredApiKey;
				else if (row.kind === "deletions") deletion = JSON.parse(row.data) as StoredDeletion;
				else if (row.kind === "accounts") account = JSON.parse(row.data) as StoredAccount;
				else if (row.kind === "members") member = JSON.parse(row.data) as StoredMember;
			}
			return {
				...(key === undefined ? {} : { key }),
				...(deletion === undefined ? {} : { deletion }),
				...(account === undefined ? {} : { account }),
				...(member === undefined ? {} : { member }),
			};
		},
		accounts: sqlCollection(driver, "accounts"),
		members: sqlCollection(driver, "members"),
		invites: sqlCollection(driver, "invites"),
		apiKeys: sqlCollection(driver, "apiKeys"),
		personalTokens: sqlCollection(driver, "personalTokens"),
		telemetry: sqlCollection(driver, "telemetry"),
		proxies: sqlCollection(driver, "proxies"),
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
		deviceLogins,
		environments: sqlCollection(driver, "environments"),
		bundles: sqlCollection(driver, "bundles"),
		bucketSources: sqlCollection(driver, "bucketSources"),
		fileUrls,
		settings: sqlCollection(driver, "settings"),
		deletions: sqlCollection(driver, "deletions"),
		departures: sqlCollection(driver, "departures"),
		organisationDeletions: sqlCollection(driver, "organisationDeletions"),
		evacuations: sqlCollection(driver, "evacuations"),
		personWrites: sqlPersonWrites(driver),
		ownerWrites: sqlOwnerWrites(driver),
		githubRunners: sqlCollection(driver, "githubRunners"),
		async connectGithubRunners(record, key) {
			const put = (kind: string, { id }: { readonly id: string }, data: string): Bound => ({
				sql: upsertSql(driver.dialect),
				params: postgres ? [kind, id, data] : [kind, id, kind, data],
			});
			await driver.batch([
				put("apiKeys", key, JSON.stringify(key)),
				put("githubRunners", record, JSON.stringify(record)),
			]);
		},
		githubRunnerJobs,
		async listRecentGithubRunnerJobs(integrationId, limit) {
			const batch = Math.max(1, limit);
			const rows = await driver.query(listRecentGithubRunnerJobsSql, [integrationId, batch]);
			return rows.map((row) => parse<StoredGithubRunnerJob>(row));
		},
		async pruneGithubRunnerJobs(integrationId, before, limit) {
			const batch = Math.max(1, limit);
			const rows = await driver.query(pruneGithubRunnerJobsSql, [integrationId, before, batch]);
			return rows.length;
		},
		githubRunnerMachines: sqlCollection(driver, "githubRunnerMachines"),
		async pruneExpiredFileUrls(before, limit) {
			const batch = Math.max(1, limit);
			const rows = await driver.query(pruneExpiredFileUrlsSql, [before, batch]);
			return rows.length;
		},
		async pruneExpiredDeviceLogins(before, limit) {
			const batch = Math.max(1, limit);
			const rows = await driver.query(pruneExpiredDeviceLoginsSql, [before, batch]);
			return rows.length;
		},
		async countPendingDeviceLogins(at) {
			const [row] = await driver.query(countPendingDeviceLoginsSql, [at]);
			return row === undefined ? 0 : sqlNumber(row.count);
		},
	};
}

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
function sqlOwnerWrites(driver: SqlDriver): OwnerWrites {
	const postgres = driver.dialect === "postgres";
	const field = (table: string, name: string) =>
		postgres ? `(compute_api_jsonb(${table}.data) ->> '${name}')` : `json_extract(${table}.data, '$.${name}')`;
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
	const nextSeq = (kind: string) =>
		postgres
			? "nextval('compute_api_records_seq')"
			: `(SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = '${kind}')`;
	const insertDeletion = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT 'deletions', CAST(? AS TEXT), ${nextSeq("deletions")}, 1, CAST(? AS TEXT)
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
						SELECT 'departures', CAST(? AS TEXT), ${nextSeq("departures")}, 1, CAST(? AS TEXT)
						WHERE EXISTS (SELECT 1 FROM gone)`,
					[...record, departure.id, data],
					"ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, version = compute_api_records.version + 1",
					`, gone AS (DELETE FROM compute_api_records ${guard} AND ${onTurn} RETURNING id)`,
				)
			: write(
					`UPDATE OR REPLACE compute_api_records
						SET kind = 'departures', seq = ${nextSeq("departures")}, version = 1, data = ? ${guard}`,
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
		SELECT 'accounts', CAST(? AS TEXT), ${nextSeq("accounts")}, 1, CAST(? AS TEXT) WHERE ${here}`;
	const insertOwner = `INSERT INTO compute_api_records (kind, id, seq, version, data)
		SELECT 'members', CAST(? AS TEXT), ${nextSeq("members")}, 1, CAST(? AS TEXT)`;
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
