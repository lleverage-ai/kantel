// The Sandboxes list's rows in groups (list-groups.ts), so a list of thousands draws and lays out only what it must: the
// rows in view first and the rest as the browser has time, and a group again only when something of its rows changes.

import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Sandbox } from "./compute-model.ts";
import { groupRows, type RowGroup, ticksOf } from "./list-groups.ts";
import type { RowCalls } from "./sandbox-row-actions.tsx";
import { failureOf } from "./sandbox-row-failure.tsx";

const NO_TICKS: ReadonlySet<string> = new Set();

/** How many rows a list makes at once, more than a window has, and how many more each time after. */
const FIRST_ROWS = 100;
const MORE_ROWS = 250;

const ALL_NEAR = { has: () => true };

/** Whether the browser says when it lays out what it had skipped; where it doesn't, every row is made whole. */
const SAYS_NEAR = typeof document !== "undefined" && "oncontentvisibilityautostatechange" in document.documentElement;

/**
 * The groups of rows in view or near it, those that have been, by key (`data-group`), and the ref for what holds them.
 * One that has been keeps its rows whole: one that scrolled away may have a dialog open or a name half typed.
 */
function useNearGroups(): readonly [
	Pick<ReadonlySet<number>, "has">,
	Pick<ReadonlySet<number>, "has">,
	(list: HTMLElement | null) => (() => void) | undefined,
] {
	const [near, setNear] = useState<ReadonlySet<number>>(new Set());
	const [seen, setSeen] = useState<ReadonlySet<number>>(new Set());
	const watch = useCallback((list: HTMLElement | null) => {
		if (list === null) return undefined;
		const onChange = (event: Event) => {
			const { skipped } = event as Event & { readonly skipped?: boolean };
			const key = Number((event.target as HTMLElement).dataset.group);
			if (skipped === true) {
				setNear((current) => (current.has(key) ? new Set([...current].filter((other) => other !== key)) : current));
				return;
			}
			const withKey = (current: ReadonlySet<number>) => (current.has(key) ? current : new Set(current).add(key));
			setNear(withKey);
			setSeen(withKey);
		};
		list.addEventListener("contentvisibilityautostatechange", onChange, true);
		return () => list.removeEventListener("contentvisibilityautostatechange", onChange, true);
	}, []);
	return SAYS_NEAR ? [near, seen, watch] : [ALL_NEAR, ALL_NEAR, watch];
}

/** What a group of rows has, on either width. */
export type RowsProps = {
	group: RowGroup<Sandbox>;
	/** Near the window: its rows have their charts, menus and countdowns, which one that can't be seen has no use for. */
	ready: boolean;
	/** In view or nearly, and the time moves: its countdowns do. */
	ticking: boolean;
	now: number;
	calls: RowCalls;
	/** Its rows that are ticked. */
	ticked: ReadonlySet<string>;
	onTick: (id: string, on: boolean) => void;
	/** Who made a sandbox, as its row says it; undefined, rows don't say. */
	creatorOf: ((box: Sandbox) => string) | undefined;
};

/**
 * What the browser skips laying out while it's away from the window. It keeps the room its rows take, near enough that
 * the list doesn't move as they are laid out: `row` each, and `failure` more for one that says what went wrong, in
 * steps of the spacing scale.
 */
export const skipped = ({ key, rows }: RowGroup<Sandbox>, row: number, failure: number) => {
	const failed = rows.filter((box) => failureOf(box) !== undefined).length;
	const room = `calc(var(--kt-spacing) * ${row * rows.length + failure * failed})`;
	return {
		"data-group": key,
		style: { contentVisibility: "auto", containIntrinsicBlockSize: `auto ${room}` } as const,
	};
};

/**
 * What each group of `sandboxes` has, with what they all do (`every`), and the ref for what holds them. A group's are as
 * they were until something of its own rows changes, for `memo`. `live`: the time moves, as it doesn't in a story.
 */
export function useRowGroups(
	sandboxes: readonly Sandbox[],
	ticked: ReadonlySet<string>,
	now: number,
	live: boolean,
	every: Pick<RowsProps, "calls" | "onTick" | "creatorOf">,
): readonly [readonly RowsProps[], ReturnType<typeof useNearGroups>[2]] {
	// The rows in view are made at once, and the rest of a long list a step at a time, as the browser has time.
	const [made, setMade] = useState(FIRST_ROWS);
	const wanted = Math.max(sandboxes.length, FIRST_ROWS);
	useEffect(() => {
		if (made !== wanted) startTransition(() => setMade(Math.min(made + MORE_ROWS, wanted)));
	}, [made, wanted]);
	const groupOf = useRef(new Map<string, number>()).current;
	const lastGroups = useRef<readonly RowGroup<Sandbox>[]>([]);
	const groups = useMemo(() => {
		// The last few come with the rest, so one made at the top never takes one off the end for a moment.
		const rows = sandboxes.length - made > MORE_ROWS ? sandboxes.slice(0, made) : sandboxes;
		lastGroups.current = groupRows(rows, groupOf, lastGroups.current);
		return lastGroups.current;
	}, [sandboxes, made, groupOf]);
	const [near, seen, watchGroups] = useNearGroups();
	const lastTicks = useRef<ReadonlyMap<number, ReadonlySet<string>>>(new Map());
	const ticks = useMemo(() => {
		lastTicks.current = ticksOf(groups, ticked, lastTicks.current);
		return lastTicks.current;
	}, [groups, ticked]);
	const [opened] = useState(now);
	const rows = groups.map((group, at) => {
		// The groups beside one in view are ready before the keyboard gets to them.
		const ready = at === 0 || [groups[at - 1], group, groups[at + 1]].some((each) => each && seen.has(each.key));
		return {
			...every,
			group,
			ready,
			ticking: live && near.has(group.key),
			// One nobody has seen keeps the times it was made with, so the clock draws only what can be seen.
			now: ready ? now : opened,
			ticked: ticks.get(group.key) ?? NO_TICKS,
		};
	});
	return [rows, watchGroups];
}
