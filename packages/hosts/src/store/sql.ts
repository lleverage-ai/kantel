/** What the SQL store's parts share: a record read from its row, and a change made to one as it is now. */
import { KantelError } from "@kantel/contracts";
import type { SqlDriver } from "@kantel/sql";
import { BOOKING_STATES } from "./placements.ts";

/**
 * `BOOKING_STATES` as a list of SQL string literals, for the partial index on live microVMs and the queries that use
 * it. A database uses a partial index only for a query whose condition implies the index's own, so both take the list
 * from here.
 */
export const BOOKING_STATES_SQL = BOOKING_STATES.map((state) => `'${state}'`).join(", ");

/** The record that a row's `data` column holds. */
export const parse = <T>(row: Record<string, unknown>): T => JSON.parse(String(row.data)) as T;

/** How many times `compareAndSet` tries a write that keeps losing to other writes, before it gives up. */
const UPDATE_ATTEMPTS = 8;

export const SELECT_HOST = "SELECT data FROM compute_hosts WHERE id = ?";

/** What a step of `compareAndSet` answers when its write lost to another one and has to be redone. */
export const RETRY = Symbol("retry");

/**
 * Reads a record and has `step` change it, again and again until the change lands or isn't wanted. `step` is given the
 * record and the text it was read from (`read`). Its write must land only over that same text, or a change made by
 * someone else in between would be lost; where it doesn't land, `step` answers `RETRY`, and the record is read again.
 *
 * Resolves to what `step` answers, or to `missing` where there is no record. Rejects with `unavailable` once it has
 * tried `UPDATE_ATTEMPTS` times.
 */
export async function compareAndSet<Record, Result>(
	driver: SqlDriver,
	what: {
		readonly select: string;
		readonly id: string;
		readonly missing: Result;
		readonly label: string;
	},
	step: (current: Record, read: string) => Promise<Result | typeof RETRY>,
): Promise<Result> {
	for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt += 1) {
		const [row] = await driver.query(what.select, [what.id]);
		if (row === undefined) return what.missing;
		const read = String(row.data);
		const result = await step(JSON.parse(read) as Record, read);
		if (result !== RETRY) return result;
	}
	throw new KantelError("unavailable", `${what.label} kept changing; try again`);
}
