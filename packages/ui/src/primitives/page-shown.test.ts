import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { afterOnScreen, useOnScreenTimer } from "./page-shown.ts";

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
	page.visibilityState = "visible";
	told.clear();
	vi.useFakeTimers({ now: START });
	vi.stubGlobal("document", page);
	vi.stubGlobal("window", { ...listens, document: page, HTMLIFrameElement: class {} });
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const show = (visibilityState: string) => {
	page.visibilityState = visibilityState;
	for (const changed of [...told]) changed();
};

describe("afterOnScreen", () => {
	it("stops its timer while the tab is hidden, and runs at once on return if it came due", () => {
		const actFn = vi.fn();
		const stop = afterOnScreen(START + 10_000, actFn);
		vi.advanceTimersByTime(4_000);
		expect(actFn).not.toHaveBeenCalled();

		show("hidden");
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(60_000);
		expect(actFn).not.toHaveBeenCalled();

		show("visible");
		expect(actFn).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(told.size).toBe(0);
		stop();
	});

	it("waits only the time left on return when it has not come due yet", () => {
		const actFn = vi.fn();
		const stop = afterOnScreen(START + 10_000, actFn);
		vi.advanceTimersByTime(3_000);
		show("hidden");
		vi.advanceTimersByTime(4_000);
		show("visible");
		expect(actFn).not.toHaveBeenCalled();
		vi.advanceTimersByTime(2_999);
		expect(actFn).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(actFn).toHaveBeenCalledTimes(1);
		stop();
	});

	it("waits for the tab to be shown when started hidden and already due", () => {
		show("hidden");
		const actFn = vi.fn();
		const stop = afterOnScreen(0, actFn);
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(60_000);
		expect(actFn).not.toHaveBeenCalled();
		show("visible");
		expect(actFn).toHaveBeenCalledTimes(1);
		stop();
	});

	it("does nothing once stopped, and leaves no listeners behind", () => {
		const actFn = vi.fn();
		const stop = afterOnScreen(START + 10_000, actFn);
		show("hidden");
		stop();
		expect(told.size).toBe(0);
		vi.advanceTimersByTime(60_000);
		show("visible");
		expect(actFn).not.toHaveBeenCalled();
	});
});

function TimerProbe({ onDue, wait, since }: { onDue: () => void; wait: number | undefined; since: number }) {
	useOnScreenTimer(onDue, wait, since);
	return null;
}

describe("useOnScreenTimer", () => {
	it("pauses while hidden and fires on return only when due", async () => {
		const onDue = vi.fn();
		const root = createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: page } as unknown as Element);
		await act(async () => root.render(createElement(TimerProbe, { onDue, wait: 10_000, since: 1 })));

		await act(async () => {
			vi.advanceTimersByTime(3_000);
			show("hidden");
		});
		expect(vi.getTimerCount()).toBe(0);
		await act(async () => vi.advanceTimersByTimeAsync(2_000));
		await act(async () => show("visible"));
		expect(onDue).not.toHaveBeenCalled();

		await act(async () => {
			show("hidden");
			vi.advanceTimersByTime(20_000);
		});
		expect(onDue).not.toHaveBeenCalled();
		await act(async () => show("visible"));
		expect(onDue).toHaveBeenCalledTimes(1);

		await act(async () => root.unmount());
		expect(told.size).toBe(0);
	});
});
