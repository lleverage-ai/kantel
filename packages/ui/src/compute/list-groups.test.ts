import { afterEach, describe, expect, it, vi } from "vitest";
import { GROUP_ROWS, groupRows, keepSame, ticksOf } from "./list-groups.ts";
import {
	applyNearChanges,
	FIRST_ROWS,
	MORE_ROWS,
	visibleRowCount,
	watchNearGroups,
} from "./sandboxes/sandboxes-groups.ts";

const row = (id: number) => ({ id: `r${id}` });
const rowsTo = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => row(from + at));

describe("a long list's groups", () => {
	it("keep each row where it was as others come, go and are filtered out, all in order", () => {
		const groupOf = new Map<string, number>();
		const rows = rowsTo(1, 120);
		const first = groupRows(rows, groupOf);
		expect(first.map((group) => group.rows.length)).toEqual([GROUP_ROWS, GROUP_ROWS, 20]);
		const was = new Map(groupOf);
		const stays = (shown: readonly { id: string }[]) => {
			const groups = groupRows(shown, groupOf);
			expect(groups.flatMap((group) => group.rows)).toEqual(shown);
			expect(new Set(groups.map((group) => group.key)).size).toBe(groups.length);
			for (const [id, key] of was) expect(groupOf.get(id)).toBe(key);
			return groups;
		};
		stays([row(-1), row(0), ...rows]);
		stays(rows.filter((_, at) => at % 7 === 0));
		stays([row(-1), row(0), ...rows.filter((_, at) => at !== 60), ...rowsTo(121, 300)]);
	});

	it("are the same objects while their rows are, so only the one that changed is drawn again", () => {
		const groupOf = new Map<string, number>();
		const rows = rowsTo(1, 150);
		const last = groupRows(rows, groupOf);
		const next = groupRows(
			rows.map((each, at) => (at === 70 ? { ...each } : each)),
			groupOf,
			last,
		);
		expect(next.map((group, at) => group === last[at])).toEqual([true, false, true]);
	});

	it("share no key when a group's rows come apart", () => {
		const groupOf = new Map<string, number>();
		const [a, b, c] = [row(1), row(2), row(3)];
		groupRows([a, b, c, ...rowsTo(4, 60)], groupOf);
		const groups = groupRows([a, ...rowsTo(51, 60), b], groupOf);
		expect(new Set(groups.map((group) => group.key)).size).toBe(groups.length);
	});
});

describe("a list read again", () => {
	it("keeps the rows that say what they did, however deep, and takes the ones that don't", () => {
		const last = [
			{ id: "a", labels: { team: "x" }, usage: [1, 2] },
			{ id: "b", labels: { team: "x" }, usage: [1, 2] },
			{ id: "c", labels: { team: "x" }, usage: [] },
		];
		const next = [
			{ id: "c", labels: { team: "x" }, usage: [], stopsAt: undefined },
			{ id: "b", labels: { team: "y" }, usage: [1, 2] },
			{ id: "a", labels: { team: "x" }, usage: [1, 2] },
		];
		const kept = keepSame<{ id: string }>(last, next);
		expect(kept.map((each, at) => each === next[at])).toEqual([true, true, false]);
		expect(kept[2]).toBe(last[0]);
	});
});

describe("the ticks of a long list's groups", () => {
	it("are the same set for every group but the one whose row was ticked", () => {
		const groups = groupRows(rowsTo(1, 120), new Map());
		const before = ticksOf(groups, new Set(["r1"]), new Map());
		const after = ticksOf(groups, new Set(["r1", "r60"]), before);
		const same = groups.map(({ key }) => after.get(key) === before.get(key));
		expect(same).toEqual([true, false, true]);
		expect(groups.map(({ key }) => [...(after.get(key) ?? [])])).toEqual([["r1"], ["r60"], []]);
		// Unticked again, and only that one.
		const undone = ticksOf(groups, new Set(["r60"]), after);
		expect(groups.map(({ key }) => undone.get(key) === after.get(key))).toEqual([false, true, true]);
	});
});

describe("how many rows a long list mounts at first", () => {
	it("stops at the current step when many remain, and absorbs a tiny tail rather than offering Show more for a handful", () => {
		expect(visibleRowCount(60, FIRST_ROWS)).toBe(60);
		expect(visibleRowCount(FIRST_ROWS, FIRST_ROWS)).toBe(FIRST_ROWS);
		expect(visibleRowCount(FIRST_ROWS + 20, FIRST_ROWS)).toBe(FIRST_ROWS + 20);
		expect(visibleRowCount(FIRST_ROWS + 21, FIRST_ROWS)).toBe(FIRST_ROWS);
		expect(visibleRowCount(5_000, FIRST_ROWS)).toBe(FIRST_ROWS);
		expect(visibleRowCount(5_000, FIRST_ROWS + MORE_ROWS)).toBe(FIRST_ROWS + MORE_ROWS);
	});
});

describe("near-group fallback without contentvisibilityautostatechange", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("updates near and keeps seen, returning the same set when nothing changes", () => {
		const initial = new Set<number>([1]);
		const noop = applyNearChanges(initial, new Map([[1, true]]), false);
		expect(noop).toBe(initial);

		const entered = applyNearChanges(initial, new Map([[2, true]]), false);
		expect([...entered]).toEqual([1, 2]);

		const left = applyNearChanges(entered, new Map([[1, false]]), false);
		expect([...left]).toEqual([2]);

		// `seen` never drops a group once it has been near.
		const keptSeen = applyNearChanges(entered, new Map([[1, false]]), true);
		expect(keptSeen).toBe(entered);

		const addedSeen = applyNearChanges(
			entered,
			new Map([
				[1, false],
				[3, true],
			]),
			true,
		);
		expect([...addedSeen]).toEqual([1, 2, 3]);
	});

	it("watches every group with one shared IntersectionObserver and follows group and scroller changes", () => {
		type ObserverRecord = {
			readonly root: Element | Document | null;
			readonly rootMargin: string;
			readonly observed: Set<Element>;
			disconnected: boolean;
			fire: (entries: { target: Element; isIntersecting: boolean }[]) => void;
		};
		const created: ObserverRecord[] = [];
		class FakeIntersectionObserver {
			readonly root: Element | Document | null;
			readonly rootMargin: string;
			readonly thresholds = [0];
			private readonly record: ObserverRecord;
			constructor(cb: IntersectionObserverCallback, options?: IntersectionObserverInit) {
				this.root = options?.root ?? null;
				this.rootMargin = options?.rootMargin ?? "0px";
				this.record = {
					root: this.root,
					rootMargin: this.rootMargin,
					observed: new Set(),
					disconnected: false,
					fire: (entries) =>
						cb(entries as unknown as IntersectionObserverEntry[], this as unknown as IntersectionObserver),
				};
				created.push(this.record);
			}
			observe(el: Element): void {
				this.record.observed.add(el);
			}
			unobserve(el: Element): void {
				this.record.observed.delete(el);
			}
			disconnect(): void {
				this.record.disconnected = true;
				this.record.observed.clear();
			}
			takeRecords(): IntersectionObserverEntry[] {
				return [];
			}
		}

		const resizeListeners = new Set<() => void>();
		const docEl = { tagName: "HTML" } as unknown as HTMLElement;
		let scrollerOverflows = false;
		const scroller = {
			parentElement: docEl,
			get scrollHeight() {
				return scrollerOverflows ? 2_000 : 400;
			},
			clientHeight: 500,
		} as unknown as HTMLElement;

		vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
		vi.stubGlobal("document", { documentElement: docEl });
		vi.stubGlobal("getComputedStyle", () => ({ overflowY: "auto" }));
		vi.stubGlobal("window", {
			addEventListener: (_type: string, fn: () => void) => resizeListeners.add(fn),
			removeEventListener: (_type: string, fn: () => void) => resizeListeners.delete(fn),
		});

		const groupEl = (key: number) => ({ dataset: { group: String(key) } }) as unknown as HTMLElement;
		let children = [groupEl(1), groupEl(2), groupEl(3)];
		const list = {
			parentElement: scroller,
			querySelectorAll: () => children,
		} as unknown as HTMLElement;

		const received: ReadonlyMap<number, boolean>[] = [];
		const watcher = watchNearGroups(list, (changes) => received.push(changes));

		// One shared observer watches all three initial groups.
		expect(created).toHaveLength(1);
		expect(created[0]?.root).toBeNull();
		expect(created[0]?.rootMargin).toBe("800px 0px");
		expect(created[0]?.observed.size).toBe(3);

		// Adding and removing groups updates observed targets without creating another observer.
		const g4 = groupEl(4);
		children = [children[0]!, children[2]!, g4];
		watcher.sync();
		expect(created).toHaveLength(1);
		expect([...(created[0]?.observed ?? [])]).toEqual(children);

		// Entries are batched into one callback.
		created[0]?.fire([
			{ target: children[0]!, isIntersecting: true },
			{ target: children[1]!, isIntersecting: false },
			{ target: g4, isIntersecting: false },
		]);
		expect(received).toHaveLength(1);
		expect([...(received[0] ?? [])]).toEqual([
			[1, true],
			[3, false],
			[4, false],
		]);

		// When the list grows past its container height, sync switches to the scroll container root.
		scrollerOverflows = true;
		watcher.sync();
		expect(created).toHaveLength(2);
		expect(created[0]?.disconnected).toBe(true);
		expect(created[1]?.root).toBe(scroller);
		expect(created[1]?.observed.size).toBe(3);

		// Resize with the same scroller does not recreate the observer.
		for (const listener of resizeListeners) listener();
		expect(created).toHaveLength(2);

		// Stop disconnects and removes the resize listener.
		watcher.stop();
		expect(created[1]?.disconnected).toBe(true);
		expect(resizeListeners.size).toBe(0);
	});
});
