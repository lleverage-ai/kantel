import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLoad } from "../primitives/load.ts";
import { useOnScreenTimer } from "../primitives/page-shown.ts";
import { useReadAgain } from "./follow.ts";
import { useHistory } from "./history.tsx";

// The hook runs in React itself, in a page that needs no more than somewhere to listen for events.
const listens = { addEventListener: () => {}, removeEventListener: () => {} };
let changed = () => {};
const page = {
	...listens,
	nodeType: 9,
	activeElement: null,
	visibilityState: "visible",
	addEventListener: (type: string, told: () => void) => {
		if (type === "visibilitychange") changed = told;
	},
};
beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("document", page);
	vi.stubGlobal("window", { ...listens, document: page, HTMLIFrameElement: class {} });
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

let shown: { pending: boolean } | undefined;
function Page({ read }: { read: () => Promise<{ pending: boolean }> }) {
	const loaded = useLoad(read, []);
	const { state } = loaded;
	shown = state.status === "ready" ? state.value : undefined;
	useReadAgain(shown?.pending === true, loaded);
	return null;
}

it("reads something unfinished again, on screen and one read at a time, until it is done", async () => {
	let pending = true;
	let slow: Promise<void> | undefined;
	const read = vi.fn(async () => {
		await slow;
		return { pending };
	});
	const root = createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: page } as unknown as Element);
	const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
	const show = (visibilityState: string) =>
		act(async () => {
			page.visibilityState = visibilityState;
			changed();
		});
	await act(async () => root.render(createElement(Page, { read })));
	expect([read.mock.calls.length, shown]).toEqual([1, { pending: true }]);
	await show("hidden");
	await pass(600_000);
	expect(read).toHaveBeenCalledTimes(1);

	let answer = () => {};
	slow = new Promise((resolve) => {
		answer = resolve;
	});
	await show("visible");
	await pass(60_000);
	expect(read).toHaveBeenCalledTimes(2);

	pending = false;
	await act(async () => answer());
	expect(shown).toEqual({ pending: false });
	await pass(600_000);
	expect(read).toHaveBeenCalledTimes(2);
	await act(async () => root.unmount());
});

/** A history read a minute after each read, as Logs reads its events. */
let drawn: boolean[] = [];
function Events({ read }: { read: () => Promise<{ items: { id: string }[] }> }) {
	const { reload, pending, lastRead } = useHistory(read, []);
	drawn.push(pending);
	useOnScreenTimer(reload, pending ? undefined : 60_000, lastRead);
	return null;
}

it("goes on reading a history whose reads end before they are drawn under way, and after one that failed", async () => {
	let fails = false;
	// Ends as soon as it is listened to, before React draws anything.
	class Ended extends Promise<{ items: { id: string }[] }> {
		// biome-ignore lint/suspicious/noThenProperty: a read that ends at once, which a real promise can't.
		override then(...[done, failed]: Parameters<Promise<{ items: { id: string }[] }>["then"]>) {
			if (fails) failed?.(new TypeError("no answer"));
			else done?.({ items: [{ id: "evt_1" }] });
			return Promise.resolve() as never;
		}
	}
	const read = vi.fn(() => new Ended(() => {}));
	const root = createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: page } as unknown as Element);
	await act(async () => root.render(createElement(Events, { read })));
	expect(read).toHaveBeenCalledTimes(1);
	drawn = [];
	const minute = () => act(async () => vi.advanceTimersByTimeAsync(60_000));
	await minute();
	await minute();
	expect(read).toHaveBeenCalledTimes(3);
	fails = true;
	await minute();
	fails = false;
	await minute();
	expect(read.mock.calls.length).toBeGreaterThanOrEqual(5);
	expect(drawn).not.toContain(true);
	await act(async () => root.unmount());
});
