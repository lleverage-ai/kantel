// The Sandboxes list's rows in groups (list-groups.ts), so a list of thousands draws and lays out only what it must:
// the first rows in view at once, more as the list is scrolled towards its end, and a group again only when something
// of its rows changes.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Sandbox } from "../compute-model.ts";
import { groupRows, type RowGroup, ticksOf } from "../list-groups.ts";
import type { RowCalls } from "./sandbox-row-actions.tsx";
import { failureOf } from "./sandbox-row-failure.tsx";

const NO_TICKS: ReadonlySet<string> = new Set();

/** How many rows a list mounts at first (several screens), how many each scroll step adds, and the small tail absorbed. */
export const FIRST_ROWS = 100;
export const MORE_ROWS = 150;
const MORE_SLACK = 20;

/** How many of `total` rows are mounted when `made` have been asked for: a tiny tail comes with the rest. */
export const visibleRowCount = (total: number, made: number): number =>
	total - made <= MORE_SLACK ? total : Math.min(total, made);

const ALL_NEAR = { has: () => true };

/** Whether the browser says when it lays out what it had skipped; where it doesn't, one IntersectionObserver watches instead. */
const saysNear = () =>
	typeof document !== "undefined" && "oncontentvisibilityautostatechange" in document.documentElement;

/**
 * Applies a batch of group visibility updates (`key -> near`) to `near` (`keepSeen = false`) or `seen`
 * (`keepSeen = true`), returning `current` unchanged when nothing moves so React skips a redraw.
 */
export function applyNearChanges(
	current: ReadonlySet<number>,
	changes: ReadonlyMap<number, boolean>,
	keepSeen: boolean,
): ReadonlySet<number> {
	let next: Set<number> | undefined;
	for (const [key, isNear] of changes) {
		const state = next ?? current;
		if (isNear) {
			if (!state.has(key)) {
				next ??= new Set(current);
				next.add(key);
			}
		} else if (!keepSeen && state.has(key)) {
			next ??= new Set(current);
			next.delete(key);
		}
	}
	return next ?? current;
}

/**
 * Watches `[data-group]` children of `list` through one shared IntersectionObserver (for browsers without
 * `contentvisibilityautostatechange`), recreating it only when `resize` or list growth changes which element scrolls
 * `list`. Call `sync()` as groups come and go to observe new ones and drop removed ones without recreating it.
 */
export function watchNearGroups(
	list: HTMLElement,
	onChange: (changes: ReadonlyMap<number, boolean>) => void,
): { readonly sync: () => void; readonly stop: () => void } {
	let observer: IntersectionObserver | undefined;
	let root: HTMLElement | null = null;
	const observed = new Set<Element>();

	const observeCurrent = () => {
		if (observer === undefined) return;
		const current = new Set(list.querySelectorAll("[data-group]"));
		for (const node of observed) {
			if (!current.has(node)) {
				observer.unobserve(node);
				observed.delete(node);
			}
		}
		for (const node of current) {
			if (!observed.has(node)) {
				observer.observe(node);
				observed.add(node);
			}
		}
	};

	const attach = () => {
		const scroller = scrollerOf(list);
		if (observer !== undefined && scroller === root) return;
		observer?.disconnect();
		observed.clear();
		root = scroller;
		observer = new IntersectionObserver(
			(entries) => {
				const changes = new Map<number, boolean>();
				for (const entry of entries) {
					const key = Number((entry.target as HTMLElement).dataset.group);
					if (!Number.isNaN(key)) changes.set(key, entry.isIntersecting);
				}
				if (changes.size > 0) onChange(changes);
			},
			{ root, rootMargin: SCROLL_AHEAD },
		);
		observeCurrent();
	};

	const sync = () => {
		if (observer === undefined) return;
		if (scrollerOf(list) !== root) {
			attach();
			return;
		}
		observeCurrent();
	};

	attach();
	window.addEventListener("resize", attach, { passive: true });
	return {
		sync,
		stop: () => {
			observer?.disconnect();
			observed.clear();
			observer = undefined;
			window.removeEventListener("resize", attach);
		},
	};
}

/**
 * The groups of rows in view or near it, those that have been, by key (`data-group`), and the ref for what holds them.
 * One that has been keeps its rows whole: one that scrolled away may have a dialog open or a name half typed.
 */
function useNearGroups(
	groups: readonly RowGroup<Sandbox>[],
): readonly [
	Pick<ReadonlySet<number>, "has">,
	Pick<ReadonlySet<number>, "has">,
	(list: HTMLElement | null) => (() => void) | undefined,
] {
	const [near, setNear] = useState<ReadonlySet<number>>(new Set());
	const [seen, setSeen] = useState<ReadonlySet<number>>(new Set());
	const [list, setList] = useState<HTMLElement | null>(null);
	const watcher = useRef<ReturnType<typeof watchNearGroups> | null>(null);

	const watch = useCallback((node: HTMLElement | null) => {
		if (saysNear()) {
			if (node === null) return undefined;
			const onChange = (event: Event) => {
				const { skipped } = event as Event & { readonly skipped?: boolean };
				const key = Number((event.target as HTMLElement).dataset.group);
				if (Number.isNaN(key)) return;
				const changes = new Map([[key, skipped !== true]]);
				setNear((current) => applyNearChanges(current, changes, false));
				if (skipped !== true) setSeen((current) => applyNearChanges(current, changes, true));
			};
			node.addEventListener("contentvisibilityautostatechange", onChange, true);
			return () => node.removeEventListener("contentvisibilityautostatechange", onChange, true);
		}
		setList(node);
		return undefined;
	}, []);

	useEffect(() => {
		if (saysNear() || list === null || typeof IntersectionObserver === "undefined") return;
		const active = watchNearGroups(list, (changes) => {
			setNear((current) => applyNearChanges(current, changes, false));
			setSeen((current) => applyNearChanges(current, changes, true));
		});
		watcher.current = active;
		return () => {
			watcher.current = null;
			active.stop();
		};
	}, [list]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `groups` changes which `[data-group]` children exist
	useEffect(() => {
		watcher.current?.sync();
	}, [groups]);

	const tracks = saysNear() || typeof IntersectionObserver !== "undefined";
	return tracks ? [near, seen, watch] : [ALL_NEAR, ALL_NEAR, watch];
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

/** How far before the end of the mounted rows scrolling asks for more, so scrolling feels continuous. */
const SCROLL_AHEAD = "800px 0px";

/** What scrolls `node` up and down as it is laid out now, or null for the window: a table whose page scrolls has none of its own. */
function scrollerOf(node: HTMLElement): HTMLElement | null {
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
function useScrollMore(active: boolean, made: number, onNear: () => void): (node: HTMLElement | null) => void {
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
 * What each group of `sandboxes` has, with what they all do (`every`), the ref for what holds them, and the controls
 * for mounting further rows as someone scrolls. A group's are as they were until something of its own rows changes,
 * for `memo`. `live`: the time moves, as it doesn't in a story. `resetKey`: changing it (a new search or filter)
 * returns to `FIRST_ROWS` immediately so clearing a search never mounts thousands of rows in one frame.
 */
export function useRowGroups(
	sandboxes: readonly Sandbox[],
	ticked: ReadonlySet<string>,
	now: number,
	live: boolean,
	every: Pick<RowsProps, "calls" | "onTick" | "creatorOf">,
	resetKey: string,
): {
	readonly groups: readonly RowsProps[];
	readonly watchGroups: ReturnType<typeof useNearGroups>[2];
	readonly shownCount: number;
	readonly hasMore: boolean;
	readonly showMore: () => void;
	readonly sentinelRef: (node: HTMLElement | null) => void;
} {
	const [step, setStep] = useState({ key: resetKey, made: FIRST_ROWS });
	const made = step.key === resetKey ? step.made : FIRST_ROWS;
	if (step.key !== resetKey && step.made !== FIRST_ROWS) setStep({ key: resetKey, made: FIRST_ROWS });

	const shownCount = visibleRowCount(sandboxes.length, made);
	const hasMore = shownCount < sandboxes.length;
	const showMore = useCallback(() => {
		setStep((current) => ({
			key: resetKey,
			made: (current.key === resetKey ? current.made : FIRST_ROWS) + MORE_ROWS,
		}));
	}, [resetKey]);
	const sentinelRef = useScrollMore(hasMore, shownCount, showMore);

	const groupOf = useRef(new Map<string, number>()).current;
	const lastGroups = useRef<readonly RowGroup<Sandbox>[]>([]);
	const groups = useMemo(() => {
		const rows = shownCount < sandboxes.length ? sandboxes.slice(0, shownCount) : sandboxes;
		lastGroups.current = groupRows(rows, groupOf, lastGroups.current);
		return lastGroups.current;
	}, [sandboxes, shownCount, groupOf]);
	const [near, seen, watchGroups] = useNearGroups(groups);
	const lastTicks = useRef<ReadonlyMap<number, ReadonlySet<string>>>(new Map());
	const ticks = useMemo(() => {
		lastTicks.current = ticksOf(groups, ticked, lastTicks.current);
		return lastTicks.current;
	}, [groups, ticked]);
	// The time each group was last drawn at: one out of view keeps it, so the clock draws only what can be seen.
	const drawnAt = useRef(new Map<number, number>()).current;
	const rows = groups.map((group, at) => {
		// The groups beside one in view are ready before the keyboard gets to them.
		const ready = at === 0 || [groups[at - 1], group, groups[at + 1]].some((each) => each && seen.has(each.key));
		if (near.has(group.key) || !drawnAt.has(group.key)) drawnAt.set(group.key, now);
		return {
			...every,
			group,
			ready,
			ticking: live && near.has(group.key),
			now: drawnAt.get(group.key) ?? now,
			ticked: ticks.get(group.key) ?? NO_TICKS,
		};
	});
	return { groups: rows, watchGroups, shownCount, hasMore, showMore, sentinelRef };
}
