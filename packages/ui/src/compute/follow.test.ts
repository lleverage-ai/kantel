import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLoad } from "../primitives/load.ts";
import { useReadAgain } from "./follow.ts";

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
	const { state, reload, pending: reading } = useLoad(read, []);
	shown = state.status === "ready" ? state.value : undefined;
	useReadAgain(shown?.pending === true, reading, reload);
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
