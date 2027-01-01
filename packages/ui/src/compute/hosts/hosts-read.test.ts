import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostsRead } from "../console-access.ts";
import { useHosts } from "./hosts-read.ts";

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

const reload = vi.fn();
function Hosts() {
	useHosts({ state: READY, reload, pending: false }, () => {}, true);
	return null;
}
const READY = { status: "ready", value: [] } as HostsRead["state"];

it("reads the hosts again only on screen, and as the page is shown where a read was due", async () => {
	const root = createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: page } as unknown as Element);
	const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
	const show = (visibilityState: string) =>
		act(async () => {
			page.visibilityState = visibilityState;
			changed();
		});
	await act(async () => root.render(createElement(Hosts)));
	await pass(59_000);
	expect(reload).toHaveBeenCalledTimes(0);
	await show("hidden");
	await pass(600_000);
	expect(reload).toHaveBeenCalledTimes(0);
	await show("visible");
	await pass(1);
	expect(reload).toHaveBeenCalledTimes(1);
	await act(async () => root.unmount());
});
