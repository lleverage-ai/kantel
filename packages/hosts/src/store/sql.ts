/** What the SQL store's parts share: a record read from its row, and a change made to one as it is now. */
import { KantelError } from "@kantel/contracts";
import type { SqlDriver } from "@kantel/sql";
import { BOOKING_STATES } from "./placements.ts";

/** `BOOKING_STATES` as SQL string literals so partial-index predicates and query `WHERE` clauses stay identical. */
export const BOOKING_STATES_SQL = BOOKING_STATES.map((state) => `'${state}'`).join(", ");

export const parse = <T>(row: Record<string, unknown>): T => JSON.parse(String(row.data)) as T;

/** How many times `updateHost` reads again after losing a write to another, before it gives up. */
const UPDATE_ATTEMPTS = 8;

export const SELECT_HOST = "SELECT data FROM compute_hosts WHERE id = ?";

export const RETRY = Symbol("retry");

/** Compare-and-set read/transform/write loop shared by host and placement conditional updates and deletes. */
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
