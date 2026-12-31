/**
 * Commands in SQL (`commands.ts`): their output is cut in the database, so what a page leaves out is never read out.
 */
import { type SqlDriver, type SqlValue, sqlNumber } from "@kantel/sql";
import {
	type CommandHead,
	type CommandStream,
	type ListedCommand,
	outputEnd,
	type SizedCommand,
} from "../command-output.ts";
import type { NewestCursor } from "./collection.ts";
import type { CommandsStore, StoredCommand } from "./commands.ts";
import { chunksOf, deleteSome, numberField, parse, sqlCollection, textField } from "./sql.ts";

/** The bytes that go on a UTF-8 character rather than start one, for Postgres. */
const UTF8_CONTINUATION = `'\\x${Array.from({ length: 64 }, (_, at) => (0x80 + at).toString(16)).join("")}'::bytea`;

/** `CommandsStore` in SQL. */
export function sqlCommands(driver: SqlDriver): CommandsStore {
	const postgres = driver.dialect === "postgres";
	const commandStarted = numberField(postgres, "startedAt");
	const commandBySandbox = `${textField(postgres, "sandboxId")} = ?`;
	const commandHeadSql = `SELECT ${
		postgres ? "(compute_api_jsonb(data) - 'stdout' - 'stderr')::text" : "json_remove(data, '$.stdout', '$.stderr')"
	} AS data FROM compute_api_records WHERE kind = 'commands' AND id = ?`;
	const pendingKillsSql = `SELECT id FROM compute_api_records
		WHERE kind = 'commands' AND ${commandBySandbox} AND ${
			postgres
				? "(compute_api_jsonb(data) ->> 'state') = 'killed' AND (compute_api_jsonb(data) ->> 'killPending') = 'true'"
				: "json_extract(data, '$.state') = 'killed' AND json_extract(data, '$.killPending') = 1"
		} ORDER BY seq`;
	const sandboxMemoryGen = postgres
		? "COALESCE((compute_api_jsonb(s.data) -> 'memoryDropped' ->> 'generation')::double precision, 0)"
		: "COALESCE(json_extract(s.data, '$.memoryDropped.generation'), 0)";
	// Conditional command insert: verifies the account is open and the sandbox is still running on the same host,
	// responsive, without `stopFor`, and at or before `command.memoryGeneration` in one atomic statement. Postgres locks
	// both rows `FOR SHARE` so a concurrent account close or sandbox stop either commits first (rejecting the insert) or
	// waits and sees the inserted command; SQLite has one writer at a time.
	const admitCommandSql = (hasHost: boolean): string => {
		const hostMatch = hasHost
			? `${textField(postgres, "hostId", "s.data")} = ?`
			: `${textField(postgres, "hostId", "s.data")} IS NULL`;
		const sandboxWhere = `s.kind = 'sandboxes' AND s.id = ?
			AND ${textField(postgres, "state", "s.data")} = 'running'
			AND ${hostMatch}
			AND COALESCE(${textField(postgres, "health", "s.data")}, '') <> 'unresponsive'
			AND ${textField(postgres, "stopFor", "s.data")} IS NULL
			AND ${sandboxMemoryGen} <= ?`;
		return postgres
			? `INSERT INTO compute_api_records (kind, id, seq, version, data)
				SELECT 'commands', CAST(? AS TEXT), nextval('compute_api_records_seq'), 1, CAST(? AS TEXT)
				FROM compute_api_records a, compute_api_records s
				WHERE a.kind = 'accounts' AND a.id = ? AND (compute_api_jsonb(a.data) ->> 'closedAt') IS NULL
					AND ${sandboxWhere}
				FOR SHARE OF a, s
				ON CONFLICT (kind, id) DO NOTHING RETURNING id`
			: `INSERT INTO compute_api_records (kind, id, seq, version, data)
				SELECT 'commands', ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = 'commands'), 1, ?
				WHERE EXISTS (
					SELECT 1 FROM compute_api_records a
					WHERE a.kind = 'accounts' AND a.id = ? AND json_extract(a.data, '$.closedAt') IS NULL
				)
				AND EXISTS (
					SELECT 1 FROM compute_api_records s
					WHERE ${sandboxWhere}
				)
				ON CONFLICT (kind, id) DO NOTHING RETURNING id`;
	};
	const admitWithHostSql = admitCommandSql(true);
	const admitWithoutHostSql = admitCommandSql(false);
	/**
	 * Commands by ID, newest first, with the last `outputBytes` of each stream (`ListedCommand`), up to the one that takes
	 * their JSON to the bytes asked for (its last parameter). Both count from the end in bytes: SQLite's `substr` of text
	 * stops at a NUL, and Postgres's `right` reads all of it. A character the cut falls in goes: Postgres trims what is
	 * left of it, and SQLite answers 3 bytes over, for `outputEnd` to cut. SQLite's end of an empty blob is NULL.
	 */
	const commandEndsSql = (ids: number, outputBytes: number): string => {
		const stream = (name: string) => (postgres ? `(doc ->> '${name}')` : `json_extract(data, '$.${name}')`);
		const end = (name: string) =>
			postgres
				? `convert_from(ltrim(substring(convert_to(${stream(name)}, 'UTF8')
					FROM greatest(1, octet_length(${stream(name)}) - ${outputBytes - 1})), ${UTF8_CONTINUATION}), 'UTF8')`
				: `COALESCE(CAST(substr(CAST(${stream(name)} AS BLOB), -${outputBytes + 3}) AS TEXT), '')`;
		const cut = (name: string) => `CASE WHEN octet_length(${stream(name)}) > ${outputBytes} THEN 1 ELSE 0 END`;
		const quoted = (name: string) => (postgres ? `to_json(${name})::text` : `json_quote(${name})`);
		const where = `FROM compute_api_records WHERE kind = 'commands' AND id IN (${Array(ids).fill("?").join(", ")})`;
		const [docs, startedAt, rest, from] = postgres
			? [
					`WITH docs AS MATERIALIZED (SELECT seq, compute_api_jsonb(data) AS doc ${where}) `,
					"(doc ->> 'startedAt')::double precision",
					"(doc - 'stdout' - 'stderr' - 'cut')::text",
					"FROM docs",
				]
			: ["", commandStarted, "json_remove(data, '$.stdout', '$.stderr', '$.cut')", where];
		return `${docs}SELECT * FROM (
			SELECT *, SUM(bytes) OVER (ORDER BY started_at DESC, seq DESC) - bytes AS bytes_before FROM (
				SELECT *, octet_length(data) + octet_length(${quoted("stdout")}) + octet_length(${quoted("stderr")}) AS bytes
				FROM (
					SELECT seq, ${startedAt} AS started_at, ${rest} AS data,
						${end("stdout")} AS stdout, ${cut("stdout")} AS stdout_cut,
						${end("stderr")} AS stderr, ${cut("stderr")} AS stderr_cut
					${from}
				) AS ends
			) AS sized
		) AS counted WHERE bytes_before < ? ORDER BY started_at DESC, seq DESC`;
	};
	const commands = {
		...sqlCollection<StoredCommand>(driver, "commands"),
		async admit(command: StoredCommand, expected: { readonly hostId?: string }) {
			const hasHost = expected.hostId !== undefined;
			const rows = await driver.query(hasHost ? admitWithHostSql : admitWithoutHostSql, [
				command.id,
				JSON.stringify(command),
				command.accountId,
				command.sandboxId,
				...(hasHost ? [expected.hostId] : []),
				command.memoryGeneration ?? 0,
			]);
			return rows.length > 0;
		},
	};
	return {
		commands,
		async listCommandsPage(sandboxId, { limit, after, offset = 0, since, also = [], outputBytes, maxBytes }) {
			const take = Math.max(1, limit);
			const past = after === undefined ? "" : ` AND ${commandStarted} <= ? AND (${commandStarted} < ? OR seq < ?)`;
			const pastParams: SqlValue[] = after === undefined ? [] : [after.at, after.at, after.seq];
			const order = `ORDER BY ${commandStarted} DESC, seq DESC`;
			const rows = await driver.query(
				`SELECT id FROM compute_api_records WHERE kind = 'commands' AND ${commandBySandbox}${
					since === undefined ? "" : ` AND ${commandStarted} >= ?`
				}${past} ${order} LIMIT ? OFFSET ?`,
				since === undefined
					? [sandboxId, ...pastParams, take + 1, offset]
					: [sandboxId, since, ...pastParams, offset + take + 1, 0],
			);
			const found = rows.map((row) => String(row.id));
			// Then those named that started before `since`, which come after every one since it: one list, in one order, with
			// one cursor.
			if (since !== undefined && found.length <= offset + take) {
				const older: { readonly id: string; readonly at: number; readonly seq: number }[] = [];
				for (const named of chunksOf(also)) {
					const chunk = await driver.query(
						`SELECT id, ${commandStarted} AS started_at, seq FROM compute_api_records
						WHERE kind = 'commands' AND id IN (${named.map(() => "?").join(", ")})
							AND ${commandBySandbox} AND ${commandStarted} < ?${past}`,
						[...named, sandboxId, since, ...pastParams],
					);
					for (const row of chunk)
						older.push({ id: String(row.id), at: sqlNumber(row.started_at), seq: sqlNumber(row.seq) });
				}
				older.sort((a, b) => b.at - a.at || b.seq - a.seq);
				found.push(...older.map(({ id }) => id));
			}
			if (since !== undefined) found.splice(0, offset);
			const pageIds = found.slice(0, take);
			const items: ListedCommand[] = [];
			let last: NewestCursor | undefined;
			let left = maxBytes;
			for (const chunk of chunksOf(pageIds)) {
				if (left <= 0) break;
				for (const row of await driver.query(commandEndsSql(chunk.length, outputBytes), [...chunk, left])) {
					const head = parse<CommandHead & Pick<StoredCommand, "truncated">>(row);
					const cut = { stdout: sqlNumber(row.stdout_cut) === 1, stderr: sqlNumber(row.stderr_cut) === 1 };
					const end = (stream: CommandStream) =>
						cut[stream] ? outputEnd(String(row[stream]), outputBytes) : String(row[stream]);
					items.push({
						...head,
						stdout: end("stdout"),
						stderr: end("stderr"),
						outputCut: cut.stdout || cut.stderr,
					});
					last = { at: sqlNumber(row.started_at), seq: sqlNumber(row.seq) };
					left -= sqlNumber(row.bytes);
				}
			}
			const more = found.length > take || (left <= 0 && items.at(-1)?.id !== pageIds.at(-1));
			return { items, ...(more && last !== undefined ? { next: last } : {}) };
		},
		async commandHead(commandId) {
			const [row] = await driver.query(commandHeadSql, [commandId]);
			return row === undefined ? undefined : parse<SizedCommand>(row);
		},
		async pendingKills(sandboxId) {
			return (await driver.query(pendingKillsSql, [sandboxId])).map((row) => String(row.id));
		},
		deleteCommandsForSandbox: (sandboxId, limit) =>
			deleteSome(driver, "commands", commandBySandbox, [sandboxId], limit),
	};
}
