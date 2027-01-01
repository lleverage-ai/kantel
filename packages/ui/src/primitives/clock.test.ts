import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useNow } from "./clock.ts";

// The hook runs in React itself, in a page that needs no more than somewhere to listen for events.
const listens = { addEventListener: () => {}, removeEventListener: () => {} };
const told = new Set<() => void>();
const page = {
	...listens,
	nodeType: 9,
	activeElement: null,
	visibilityState: "visible",
	addEventListener: (type: string, changed: () => void) => type === "visibilitychange" && told.add(changed),
	removeEventListener: (_: string, changed: () => void) => told.delete(changed),
};
const START = 1_000_000;
beforeEach(() => {
	vi.useFakeTimers({ now: START });
	vi.stubGlobal("document", page);
	vi.stubGlobal("window", { ...listens, document: page, HTMLIFrameElement: class {} });
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const show = (visibilityState: string) =>
	act(async () => {
		page.visibilityState = visibilityState;
		for (const changed of [...told]) changed();
	});

function Clock({ period, drawn }: { period: number; drawn: number[] }) {
	drawn.push(useNow(period) - START);
	return null;
}

/** Something that shows the time each `period`: what it drew, each time it did, since `START`. */
async function shows(period: number) {
	const drawn: number[] = [];
	const root = createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: page } as unknown as Element);
	await act(async () => root.render(createElement(Clock, { period, drawn })));
	return { drawn, leave: () => act(async () => root.unmount()) };
}

it("doesn't tick while the tab is hidden, and is right at once when it is shown again", async () => {
	const { drawn, leave } = await shows(1000);
	await pass(2000);
	expect(drawn).toEqual([0, 1000, 2000]);
	await show("hidden");
	expect(vi.getTimerCount()).toBe(0);
	await pass(60_500);
	expect(drawn).toHaveLength(3);
	await show("visible");
	expect(drawn.slice(3)).toEqual([62_500]);
	await pass(1000);
	expect(drawn.slice(4)).toEqual([63_500]);
	await leave();
	expect(vi.getTimerCount()).toBe(0);
	expect(told.size).toBe(0);
});

it("waits for the tab to be shown where it starts hidden", async () => {
	await show("hidden");
	const { drawn, leave } = await shows(2000);
	await pass(10_000);
	expect(drawn).toEqual([0]);
	await show("visible");
	expect(drawn).toEqual([0, 10_000]);
	await leave();
});

it("draws once as it opens, at the right time, however long ago something last listened", async () => {
	const first = await shows(30_000);
	await first.leave();
	await pass(100_000);
	const again = await shows(30_000);
	expect(again.drawn).toEqual([100_000]);
	await again.leave();
});
