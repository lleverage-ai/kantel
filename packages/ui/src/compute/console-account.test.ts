// Create and Join are loaded when asked for. The hook runs in React itself, in a page that draws nothing.
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAccountDialog } from "./console-account.ts";
import { forgetMissed, MissedChanges } from "./missed-changes.tsx";
import { type ChunkModules, computeChunks } from "./page-chunks.ts";

let root: Root;
let dialogs: ReturnType<typeof useAccountDialog>;
function Page() {
	dialogs = useAccountDialog(undefined);
	return null;
}

beforeEach(async () => {
	const listens = { addEventListener: () => {}, removeEventListener: () => {} };
	const document = { ...listens, nodeType: 9, activeElement: null };
	vi.stubGlobal("window", { ...listens, document, HTMLIFrameElement: class {} });
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	root = createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: document } as unknown as Element);
	await act(async () => root.render(createElement(StrictMode, null, createElement(Page))));
});
afterEach(async () => {
	await act(async () => root.unmount());
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("says when they can't be loaded, and loads them again when asked again, whichever was", async () => {
	const said = "Kantel couldn't open that. Check your connection and try again.";
	const console = () => renderToStaticMarkup(createElement(MissedChanges)).replaceAll("&#x27;", "'");
	let answer = { load: (_: ChunkModules["account-dialogs"]) => {}, fail: (_: Error) => {} };
	let loaded: ChunkModules["account-dialogs"] | undefined;
	const load = vi.spyOn(computeChunks, "load").mockImplementation(
		() =>
			new Promise((resolve, reject) => {
				answer = { load: resolve as typeof answer.load, fail: reject };
			}) as never,
	);
	vi.spyOn(computeChunks, "get").mockImplementation(() => loaded as never);

	for (const ask of ["onCreate", "onJoin"] as const) {
		load.mockClear();
		await act(async () => dialogs[ask]());
		expect(load).toHaveBeenCalled();
		expect(dialogs.dialog).toBe(ask === "onCreate" ? "create" : "join");
		expect(console()).not.toContain(said);
		await act(async () => answer.fail(new Error("offline")));
		expect(dialogs.dialog).toBeUndefined();
		expect(console()).toContain(said);
		await act(async () => forgetMissed(said));
	}

	await act(async () => dialogs.onCreate());
	loaded = {} as ChunkModules["account-dialogs"];
	await act(async () => answer.load(loaded as ChunkModules["account-dialogs"]));
	expect(dialogs.dialog).toBe("create");
	expect(dialogs.dialogs).toBe(loaded);
});
