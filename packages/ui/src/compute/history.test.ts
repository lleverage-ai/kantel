import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoryPage, SnapshotEntry } from "./compute-model.ts";
import { type HistoryRead, joinHistory, useFolder } from "./history.tsx";
import { historiesShown, sandboxTimeline } from "./sandboxes/logs-timeline.ts";
import { sortEntries } from "./snapshots/snapshot-files.tsx";

const page = (ids: string, more = true): HistoryPage<{ readonly id: string }> => ({
	items: [...ids].map((id) => ({ id })),
	...(more ? { more: async () => page("") } : {}),
});
const ids = (history: HistoryPage<{ readonly id: string }>) => history.items.map((item) => item.id).join("");

describe("a history read again", () => {
	it("keeps what was read past its newest page, takes in what's new and drops what was deleted", () => {
		const read = page("cbaXYZ", false);
		const joined = joinHistory(page("edca"), read);
		expect(ids(joined)).toBe("edcaXYZ");
		// Where it had ended, it still has.
		expect(joined.more).toBeUndefined();
	});

	it("starts over where the two have nothing in common, so another sandbox's isn't added to it", () => {
		expect(ids(joinHistory(page("fed"), page("cba")))).toBe("fed");
		expect(ids(joinHistory(page("fed"), undefined))).toBe("fed");
	});
});

/** What the hook gives for the folder that shows. */
let folderShown: HistoryRead<SnapshotEntry> | undefined;
function Folder({ first, name }: { first: HistoryPage<SnapshotEntry>; name: string }) {
	folderShown = useFolder(async () => first, [name]);
	return null;
}

describe("a folder read in parts", () => {
	// The hook runs in React itself, in a page that needs no more than somewhere to listen for events.
	const listens = { addEventListener: () => {}, removeEventListener: () => {} };
	beforeEach(() => {
		const document = { ...listens, nodeType: 9, activeElement: null };
		vi.stubGlobal("window", { ...listens, document, HTMLIFrameElement: class {} });
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	});
	afterEach(() => vi.unstubAllGlobals());

	const part = (names: string, sizeBytes: number, more?: HistoryPage<SnapshotEntry>): HistoryPage<SnapshotEntry> => ({
		items: [...names].map((name) => ({ name, path: name, kind: "file", sizeBytes })),
		...(more === undefined ? {} : { more: async () => more }),
	});

	it("shows every entry of every part, new ones before a repeated one too, and none of another folder's", async () => {
		// Files made before the second and third reads push entries already read into them.
		const folders = {
			one: part("bdf", 1, part("efh", 2, part("ghk", 3))),
			two: part("xz", 1),
		};
		const shown = () =>
			folderShown?.state.status === "ready"
				? sortEntries(folderShown.state.value)
						.map((entry) => `${entry.name}${entry.sizeBytes}`)
						.join(" ")
				: folderShown?.state.status;
		const { document } = window;
		const root = createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: document } as unknown as Element);
		await act(async () => root.render(createElement(Folder, { name: "one", first: folders.one })));
		expect(shown()).toBe("b1 d1 f1");
		await act(async () => folderShown?.more?.());
		expect(shown()).toBe("b1 d1 e2 f2 h2");
		await act(async () => folderShown?.more?.());
		expect(shown()).toBe("b1 d1 e2 f2 g3 h3 k3");
		expect(folderShown?.more).toBeUndefined();
		await act(async () => root.render(createElement(Folder, { name: "two", first: folders.two })));
		expect(shown()).toBe("x1 z1");
		await act(async () => root.unmount());
	});
});

function Live({ load, begins }: { load: () => Promise<HistoryPage<SnapshotEntry>>; begins?: () => () => void }) {
	folderShown = useFolder(load, [load], begins);
	return null;
}

describe("a folder read again", () => {
	const listens = { addEventListener: () => {}, removeEventListener: () => {} };
	beforeEach(() => {
		const document = { ...listens, nodeType: 9, activeElement: null };
		vi.stubGlobal("window", { ...listens, document, HTMLIFrameElement: class {} });
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	});
	afterEach(() => vi.unstubAllGlobals());

	/** A folder of `names`, two a part, as it is at each part's read; `gate` holds a part back. */
	function folder(names: { now: string }, gate: (from: number) => Promise<unknown> = async () => {}) {
		const part = async (from: number): Promise<HistoryPage<SnapshotEntry>> => {
			await gate(from);
			const items = [...names.now].slice(from, from + 2).map((name) => ({ name, path: name, kind: "file" as const }));
			return { items, ...(from + 2 < names.now.length ? { more: () => part(from + 2) } : {}) };
		};
		return () => part(0);
	}
	const shown = () =>
		folderShown?.state.status === "ready" ? folderShown.state.value.map(({ name }) => name).join("") : undefined;
	async function open(load: () => Promise<HistoryPage<SnapshotEntry>>, begins?: () => () => void) {
		const { document } = window;
		const root = createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: document } as unknown as Element);
		await act(async () => root.render(createElement(Live, { load, ...(begins === undefined ? {} : { begins }) })));
		return () => act(async () => root.unmount());
	}

	it("reads as many parts as were shown, taking in what's new and dropping what has gone, and goes on from there", async () => {
		const names = { now: "abcdefgh" };
		const close = await open(folder(names));
		await act(async () => folderShown?.more?.());
		expect(shown()).toBe("abcd");
		names.now = "aXcdefgh";
		await act(async () => folderShown?.reload());
		expect(shown()).toBe("aXcd");
		await act(async () => folderShown?.more?.());
		expect(shown()).toBe("aXcdef");
		// Shorter than was shown: all there is.
		names.now = "aX";
		await act(async () => folderShown?.reload());
		expect(shown()).toBe("aX");
		expect(folderShown?.more).toBeUndefined();
		await close();
	});

	it("says a read is over once it has every part, and never of one that failed or that a newer one replaced", async () => {
		const names = { now: "abcdef" };
		let failing = false;
		let holding: (() => void)[] | undefined;
		const gate = async (from: number) => {
			if (from === 2 && failing) throw new TypeError("Failed to fetch");
			if (from === 2 && holding !== undefined) await new Promise<void>((resolve) => holding?.push(resolve));
		};
		let begun = 0;
		const over: number[] = [];
		const close = await open(folder(names, gate), () => {
			const read = ++begun;
			return () => void over.push(read);
		});
		await act(async () => folderShown?.more?.());
		expect(over).toEqual([1]);
		failing = true;
		await act(async () => folderShown?.reload());
		failing = false;
		expect([begun, over]).toEqual([2, [1]]);
		holding = [];
		await act(async () => folderShown?.reload());
		await act(async () => folderShown?.reload());
		await act(async () => {
			for (const go of holding ?? []) go();
		});
		expect([begun, over]).toEqual([4, [1, 4]]);
		await close();
	});

	it("has the part that was asked for as it was read again, whichever of the two comes first", async () => {
		const names = { now: "abcdef" };
		let letGo = () => {};
		let held = false;
		const close = await open(
			folder(names, async (from) => {
				// Only the first ask for the second part: the read again has its own.
				if (from !== 2 || held) return;
				held = true;
				await new Promise<void>((resolve) => {
					letGo = resolve;
				});
			}),
		);
		await act(async () => folderShown?.more?.());
		names.now = "Xbcdef";
		await act(async () => folderShown?.reload());
		expect(shown()).toBe("Xbcd");
		await act(async () => letGo());
		expect(shown()).toBe("Xbcd");
		expect(folderShown?.reading).toBe(false);
		await close();
	});
});

describe("a sandbox's timeline read in parts", () => {
	it("shows nothing from before the time both its commands and its snapshots are read back to", () => {
		const command = (at: number) => ({
			...{ id: `cmd_${at}`, command: "true", startedAt: at, by: "", state: "exited" as const },
			...{ stdout: "", stderr: "", outputCut: false },
		});
		const snapshot = (at: number) => ({
			id: `snap_${at}`,
			sandboxId: "sbx_1",
			takenAt: at,
			reason: "manual" as const,
			sizeBytes: 1,
			expiresAt: 100,
		});
		const box = { id: "sbx_1", createdAt: 1, createdBy: "Tom" };
		const at = (from?: number) =>
			sandboxTimeline(box, [command(30), command(20)], [snapshot(25), snapshot(5)], [], from).map((entry) => entry.at);
		expect(at(20)).toEqual([30, 25, 20]);
		expect(at()).toEqual([30, 25, 20, 5, 1]);
	});
});

describe("what each of a sandbox's Logs' filters is read back to", () => {
	const history = <T>(value: readonly T[], more?: () => void) => ({
		state: { status: "ready" as const, value },
		reload: () => {},
		pending: false,
		lastRead: undefined,
		reading: false,
		...(more === undefined ? {} : { more }),
	});
	const none = history<{ at: number }>([]);
	const commands = [{ startedAt: 9 }, { startedAt: 3 }];
	const snapshots = [{ takenAt: 30 }, { takenAt: 20 }];

	it("goes by its own history, so a page of recent snapshots hides no command read, nor commands a snapshot", () => {
		const pressed: string[] = [];
		const ran = history(commands, () => pressed.push("commands"));
		const taken = history(snapshots, () => pressed.push("snapshots"));
		expect(historiesShown("commands", ran, taken, none).from).toBe(3);
		expect(historiesShown("events", ran, taken, none).from).toBe(20);
		expect(historiesShown("all", ran, taken, none).from).toBe(20);
		historiesShown("commands", ran, taken, none).more?.();
		historiesShown("events", ran, taken, none).more?.();
		// Together, the one that is read back less far.
		historiesShown("all", ran, taken, none).more?.();
		expect(pressed).toEqual(["commands", "snapshots", "snapshots"]);
	});

	it("has no more to read, nor a failure to say, of a history it doesn't show", () => {
		const ran = history(commands);
		const taken = { ...history(snapshots, () => {}), reading: true, failed: new Error("no") };
		expect(historiesShown("commands", ran, taken, none)).toEqual({ from: 0, reading: false });
		expect(historiesShown("events", ran, taken, none)).toMatchObject({
			from: 20,
			reading: true,
			failed: new Error("no"),
		});
	});
});
