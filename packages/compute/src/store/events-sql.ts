/** Events in SQL (`events.ts`), written with what they say in one statement or batch (`sqlSaying`). */
import { type SqlDriver, type SqlRow, sqlNumber } from "@kantel/sql";
import {
	type EventsStore,
	type EventWrites,
	eventOutboxOf,
	type NewEvent,
	type StoredEvent,
	type StoredEventOutbox,
} from "./events.ts";
import { ACCOUNT_OPEN, type Bound, outboxDueSql, parse, sqlCollection } from "./sql.ts";
import { type StoredWebhook, webhookWants } from "./webhooks.ts";

/** The kinds of an event and of its outbox record. */
const EVENTS = "events";
const EVENT_OUTBOX = "eventOutbox";

/** What came of a write that says events (`sqlSaying`): whether it landed, and the webhooks each event is for. */
export interface Landed {
	readonly landed: boolean;
	/** As `NewEvent.wanted`, one for each event. */
	readonly wanted: readonly (readonly StoredWebhook[] | undefined)[];
	/** Whether it stored each event: not one stored before under its ID, nor in an account that has closed. */
	readonly stored: readonly boolean[];
}

/**
 * Events in SQL, written with what they say: their rows and their outbox records' land with it, or none of it does. An
 * outbox record is written only where an enabled webhook of the event's account is subscribed to its type
 * (`webhookWants`), sought via `compute_api_records_webhooks_by_account` so accounts with no enabled webhooks never scan
 * other accounts' webhooks. Stored again (`emit`'s `eventId`), an event stays as it first was, so its time and its place
 * in the list agree, and is given no outbox record again. The events of one write are all of one account, and none is
 * written once it has closed (`ACCOUNT_OPEN`): what they say lands all the same.
 */
export function sqlSaying(driver: SqlDriver) {
	/**
	 * Postgres: one statement, atomic by itself, where a batch is `BEGIN`, each statement and `COMMIT`, a request each
	 * (`postgresPoolDriver`). `write` answers a row when it lands.
	 */
	const inOne = ({ sql, params }: Bound, events: readonly StoredEvent[]): Bound => ({
		sql: `WITH landed AS (${sql}),
			said (id, data, outbox, type) AS (
				SELECT * FROM (
					VALUES ${events.map(() => "(CAST(? AS text), CAST(? AS text), CAST(? AS text), CAST(? AS text))").join(", ")}
				) AS each WHERE ${ACCOUNT_OPEN}
			),
			event AS (
				INSERT INTO compute_api_records (kind, id, seq, version, data)
				SELECT '${EVENTS}', id, nextval('compute_api_records_seq'), 1, data FROM said
				WHERE EXISTS (SELECT 1 FROM landed)
				ON CONFLICT (kind, id) DO NOTHING
				RETURNING id
			),
			webhooks AS (
				SELECT data, compute_api_jsonb(data) -> 'events' AS types FROM compute_api_records
				WHERE kind = 'webhooks'
					AND (compute_api_jsonb(data) ->> 'accountId') = ?
					AND (compute_api_jsonb(data) ->> 'enabled') = 'true'
			),
			outbox AS (
				INSERT INTO compute_api_records (kind, id, seq, version, data)
				SELECT '${EVENT_OUTBOX}', id, nextval('compute_api_records_seq'), 1, outbox FROM said
				WHERE id IN (SELECT id FROM event)
					AND EXISTS (SELECT 1 FROM webhooks WHERE types @> jsonb_build_array(said.type))
				ON CONFLICT (kind, id) DO NOTHING
			)
			SELECT (SELECT COUNT(*) FROM landed) AS landed, (SELECT string_agg(id, ' ') FROM event) AS stored, webhooks.data
			FROM (SELECT 1) AS one LEFT JOIN webhooks ON TRUE`,
		params: [
			...params,
			...events.flatMap((event) => [event.id, JSON.stringify(event), JSON.stringify(eventOutboxOf(event)), event.type]),
			events[0]?.accountId ?? "",
			events[0]?.accountId ?? "",
		],
	});
	/**
	 * SQLite: each event's two statements, for a batch, made only while `when` holds: its outbox record, if one wants it and
	 * the event isn't there yet, then the event. Each answers a row when it writes one.
	 */
	const inBatch = (when: Bound, event: StoredEvent): Bound[] => [
		{
			sql: `INSERT INTO compute_api_records (kind, id, seq, version, data)
				SELECT '${EVENT_OUTBOX}', ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = '${EVENT_OUTBOX}'), 1, ?
				WHERE ${when.sql} AND NOT EXISTS (
					SELECT 1 FROM compute_api_records WHERE kind = '${EVENTS}' AND id = ?
				) AND EXISTS (
					SELECT 1 FROM compute_api_records
					WHERE kind = 'webhooks'
						AND json_extract(data, '$.accountId') = ?
						AND json_extract(data, '$.enabled') = 1
						AND EXISTS (SELECT 1 FROM json_each(data, '$.events') WHERE value = ?)
				) AND ${ACCOUNT_OPEN}
				ON CONFLICT (kind, id) DO NOTHING
				RETURNING id`,
			params: [
				event.id,
				JSON.stringify(eventOutboxOf(event)),
				...when.params,
				event.id,
				event.accountId,
				event.type,
				event.accountId,
			],
		},
		{
			sql: `INSERT INTO compute_api_records (kind, id, seq, version, data)
				SELECT '${EVENTS}', ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = '${EVENTS}'), 1, ?
				WHERE ${when.sql} AND ${ACCOUNT_OPEN}
				ON CONFLICT (kind, id) DO NOTHING
				RETURNING id`,
			params: [event.id, JSON.stringify(event), ...when.params, event.accountId],
		},
	];
	/** `Landed`, of what `inOne` of `events` answered. */
	const ofOne = (rows: readonly SqlRow[], events: readonly StoredEvent[]): Landed => {
		const webhooks = rows.flatMap((row) =>
			typeof row.data === "string" ? [parse<StoredWebhook>({ data: row.data })] : [],
		);
		const stored = new Set(String(rows[0]?.stored ?? "").split(" "));
		return {
			landed: sqlNumber(rows[0]?.landed) > 0,
			wanted: events.map((event) => webhooks.filter((webhook) => webhookWants(webhook, event))),
			stored: events.map(({ id }) => stored.has(id)),
		};
	};
	/** What each event's `inBatch` answered: no outbox record means no enabled webhook wanted it. */
	const ofBatch = (
		answers: readonly (readonly SqlRow[])[],
		events: readonly StoredEvent[],
	): Pick<Landed, "wanted" | "stored"> => ({
		wanted: events.map((_, at) => ((answers[at * 2]?.length ?? 0) > 0 ? undefined : [])),
		stored: events.map((_, at) => (answers[at * 2 + 1]?.length ?? 0) > 0),
	});
	return {
		/**
		 * The statements that write `events` in a batch of the caller's, made only while `when` holds (the write they are
		 * of is before them, and `when` finds it), and `wanted`, as `Landed` has it, of what those statements answer.
		 */
		within(when: Bound, events: readonly StoredEvent[]) {
			if (events.length === 0) return { statements: [], wanted: () => [] };
			if (driver.dialect === "postgres") {
				return {
					statements: [inOne({ sql: `SELECT 1 WHERE ${when.sql}`, params: when.params }, events)],
					wanted: ([rows = []]: readonly (readonly SqlRow[])[]) => ofOne(rows, events).wanted,
				};
			}
			return {
				statements: events.flatMap((event) => inBatch(when, event)),
				wanted: (answers: readonly (readonly SqlRow[])[]) => ofBatch(answers, events).wanted,
			};
		},
		/** Postgres: runs `write` with `events`, in one statement. */
		async together(write: Bound, events: readonly StoredEvent[]): Promise<Landed> {
			const { sql, params } = inOne(write, events);
			return ofOne(await driver.query(sql, params), events);
		},
		/**
		 * SQLite: runs a batch of `events`, made only while `when` holds, and `write`, if any, which answers a row when it
		 * lands. SQLite has one writer at a time, so what `when` finds is what `write` does.
		 */
		async batch(when: Bound, events: readonly StoredEvent[], write?: Bound): Promise<Landed> {
			// Every SQLite driver answers its batches' rows.
			if (driver.batchQuery === undefined) throw new Error("The compute store needs a SQLite driver with batchQuery");
			const answers = await driver.batchQuery([
				...events.flatMap((event) => inBatch(when, event)),
				...(write === undefined ? [] : [write]),
			]);
			return {
				landed: write === undefined || (answers.at(-1)?.length ?? 0) > 0,
				...ofBatch(answers, events),
			};
		},
	};
}

/** `EventWrites` in SQL: events that no change of a sandbox's record says. */
function sqlEventWrites(driver: SqlDriver): EventWrites {
	const saying = sqlSaying(driver);
	const always: Bound = { sql: "1 = 1", params: [] };
	return {
		async put(events) {
			if (events.length === 0) return [];
			const { wanted, stored } =
				driver.dialect === "postgres"
					? await saying.together({ sql: "SELECT 1", params: [] }, events)
					: await saying.batch(always, events);
			return events.map((_, at): NewEvent | undefined => (stored[at] ? { wanted: wanted[at] } : undefined));
		},
	};
}

/** `EventsStore` in SQL. */
export function sqlEvents(driver: SqlDriver): EventsStore {
	const outboxDueAt = outboxDueSql(driver.dialect === "postgres");
	const listDueOutboxSql = `SELECT data FROM compute_api_records
			WHERE kind = 'eventOutbox' AND ${outboxDueAt} <= ?
			ORDER BY ${outboxDueAt} ASC, seq ASC
			LIMIT ?`;
	return {
		events: sqlCollection(driver, EVENTS),
		eventOutbox: sqlCollection(driver, EVENT_OUTBOX),
		eventWrites: sqlEventWrites(driver),
		listDueOutbox: async (at, limit) =>
			(await driver.query(listDueOutboxSql, [at, Math.max(1, limit)])).map((row) => parse<StoredEventOutbox>(row)),
	};
}
