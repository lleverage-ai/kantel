// A long list's rows in groups of about fifty, for the browser to lay out only the groups near the window
// (`content-visibility`, which skips a block, never a table's row) while every row stays in the page for its search, a
// screen reader and Tab. A row keeps its group whatever comes and goes around it: moving it to another would make it
// again, and lose the name being typed in it or its open dialog.

/** How many rows a group starts with. */
export const GROUP_ROWS = 50;

export interface RowGroup<T> {
	readonly key: number;
	readonly rows: readonly T[];
}

/**
 * Puts `rows` in groups, `groupOf` remembering each row's from one call to the next: a new row joins the group beside
 * it, unless that one is full. A group whose rows are the same as in `last` is the same object, for `memo`.
 */
export function groupRows<T extends { readonly id: string }>(
	rows: readonly T[],
	groupOf: Map<string, number>,
	last: readonly RowGroup<T>[] = [],
): readonly RowGroup<T>[] {
	const sizes = new Map<number, number>();
	let newest = 0;
	for (const key of groupOf.values()) {
		sizes.set(key, (sizes.get(key) ?? 0) + 1);
		newest = Math.max(newest, key);
	}
	const full = (key: number) => (sizes.get(key) ?? 0) >= GROUP_ROWS;
	const groups: { key: number; rows: T[] }[] = [];
	const used = new Set<number>();
	const first = rows.find((row) => groupOf.has(row.id));
	for (const row of rows) {
		const before = groups.at(-1);
		let key = groupOf.get(row.id);
		if (key === undefined) {
			const beside = before?.key ?? (first === undefined ? undefined : groupOf.get(first.id));
			key = beside === undefined || full(beside) ? ++newest : beside;
			sizes.set(key, (sizes.get(key) ?? 0) + 1);
		}
		// Rows of one group that are no longer together can't share it.
		if (key !== before?.key && used.has(key)) key = ++newest;
		groupOf.set(row.id, key);
		used.add(key);
		if (before?.key === key) before.rows.push(row);
		else groups.push({ key, rows: [row] });
	}
	const was = new Map(last.map((group) => [group.key, group]));
	return groups.map((group) => {
		const same = was.get(group.key);
		return same?.rows.length === group.rows.length && same.rows.every((row, at) => row === group.rows[at])
			? same
			: group;
	});
}

const NONE_TICKED: ReadonlySet<string> = new Set();

/**
 * Which of each group's rows are ticked, by the group's key. A group whose ticks are as they were in `last` has the
 * same set, for `memo`: ticking a row draws its own group alone.
 */
export function ticksOf(
	groups: readonly RowGroup<{ readonly id: string }>[],
	ticked: ReadonlySet<string>,
	last: ReadonlyMap<number, ReadonlySet<string>>,
): ReadonlyMap<number, ReadonlySet<string>> {
	return new Map(
		groups.map(({ key, rows }) => {
			const ids = ticked.size === 0 ? [] : rows.flatMap(({ id }) => (ticked.has(id) ? [id] : []));
			const was = last.get(key) ?? NONE_TICKED;
			return [key, ids.length === was.size && ids.every((id) => was.has(id)) ? was : new Set(ids)];
		}),
	);
}

/** Whether two plain values (an API's answers) say the same. */
export function sameValue(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	const keys = Object.keys(a);
	return (
		keys.length === Object.keys(b).length &&
		keys.every((key) => key in b && sameValue(a[key as keyof typeof a], b[key as keyof typeof b]))
	);
}

/** `next` with each row that says what it did in `last` the same object as then, so only what changed is drawn again. */
export function keepSame<T extends { readonly id: string }>(last: readonly T[], next: readonly T[]): readonly T[] {
	if (last.length === 0) return next;
	const was = new Map(last.map((row) => [row.id, row]));
	return next.map((row) => {
		const before = was.get(row.id);
		return before !== undefined && sameValue(before, row) ? before : row;
	});
}
