// A long list's rows in groups of about fifty, for the browser to lay out only the groups near the window
// (`content-visibility`, which skips a block, never a table's row) while every row stays in the page for its search, a
// screen reader and Tab. A row keeps its group whatever comes and goes around it: moving it to another would make it
// again, and lose the name being typed in it or its open dialog.

import { useCallback, useEffect, useRef, useState } from "react";

/** How many rows a group starts with. */
export const GROUP_ROWS = 50;

/** How many rows a list mounts at first (several screens), how many each scroll step adds, and the small tail absorbed. */
export const FIRST_ROWS = 100;
export const MORE_ROWS = 150;
const MORE_SLACK = 20;

/** How far before the end of the mounted rows scrolling asks for more, so scrolling feels continuous. */
export const SCROLL_AHEAD = "800px 0px";

/** How many of `total` rows are mounted when `made` have been asked for: a tiny tail comes with the rest. */
export const visibleRowCount = (total: number, made: number): number =>
	total - made <= MORE_SLACK ? total : Math.min(total, made);

/** What scrolls `node` up and down as it is laid out now, or null for the window: a table whose page scrolls has none of its own. */
export function scrollerOf(node: HTMLElement): HTMLElement | null {
	for (let box = node.parentElement; box !== null && box !== document.documentElement; box = box.parentElement) {
		// A pixel of slack, as zoom and fractional sizes leave the scroll size a rounding over.
		if (box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY)) return box;
	}
	return null;
}

/**
 * Calls `onNear` whenever the element the returned ref is on comes within `SCROLL_AHEAD` of the bottom of what scrolls
 * it, while `active` is true. `made`, what is mounted so far: once it changes, the element is looked at afresh.
 */
export function useScrollMore(active: boolean, made: number, onNear: () => void): (node: HTMLElement | null) => void {
	const [node, setNode] = useState<HTMLElement | null>(null);
	const latest = useRef(onNear);
	latest.current = onNear;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `made` has the element looked at again
	useEffect(() => {
		if (!active || node === null || typeof IntersectionObserver === "undefined") return;
		let observer: IntersectionObserver | undefined;
		let root: HTMLElement | null = null;
		// The table scrolls, or under a short window its page does (`kt-table-fill`, base.css), so a resize can change which.
		const watch = () => {
			const scroller = scrollerOf(node);
			if (observer !== undefined && scroller === root) return;
			observer?.disconnect();
			root = scroller;
			observer = new IntersectionObserver(
				(entries) => {
					if (entries.some((entry) => entry.isIntersecting)) latest.current();
				},
				{ root, rootMargin: SCROLL_AHEAD },
			);
			observer.observe(node);
		};
		watch();
		window.addEventListener("resize", watch, { passive: true });
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", watch);
		};
	}, [active, made, node]);
	return setNode;
}

/**
 * How many of `total` rows a long list mounts now, growing by `MORE_ROWS` as the sentinel nears the scroll edge or on
 * `showMore`. Changing `resetKey` (a new search, filter or account) returns to `FIRST_ROWS` immediately so clearing a
 * search never mounts thousands of rows in one frame.
 */
export function useRowWindow(
	total: number,
	resetKey: string,
): {
	readonly shownCount: number;
	readonly hasMore: boolean;
	readonly showMore: () => void;
	readonly sentinelRef: (node: HTMLElement | null) => void;
} {
	const [step, setStep] = useState({ key: resetKey, made: FIRST_ROWS });
	const made = step.key === resetKey ? step.made : FIRST_ROWS;
	if (step.key !== resetKey && step.made !== FIRST_ROWS) setStep({ key: resetKey, made: FIRST_ROWS });

	const shownCount = visibleRowCount(total, made);
	const hasMore = shownCount < total;
	const showMore = useCallback(() => {
		setStep((current) => ({
			key: resetKey,
			made: (current.key === resetKey ? current.made : FIRST_ROWS) + MORE_ROWS,
		}));
	}, [resetKey]);
	const sentinelRef = useScrollMore(hasMore, shownCount, showMore);
	return { shownCount, hasMore, showMore, sentinelRef };
}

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
