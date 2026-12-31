import { describe, expect, it } from "vitest";
import { GROUP_ROWS, groupRows, keepSame } from "./list-groups.ts";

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
