// SavedList cancellation and incremental batch delivery: switching account or leaving aborts the in-flight read.

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComputeAccount, SavedSnapshot, SnapshotsSource } from "../compute-model.ts";
import { SavedList } from "./saved-snapshots.tsx";

const account = (id: string): ComputeAccount => ({ id, name: id, kind: "personal", role: "owner" });

const savedItem = (id: string, accountId: string): SavedSnapshot => ({
	id,
	name: id,
	accountId,
	sandboxName: "box",
	kind: "isolate",
	createdAt: 1000,
	sizeBytes: 1024,
	uses: 0,
	memory: false,
});

describe("SavedList", () => {
	const listens = { addEventListener: () => {}, removeEventListener: () => {} };
	const makeNode = (tagName: string) => ({
		...listens,
		nodeType: 1,
		tagName: tagName.toUpperCase(),
		style: {},
		children: [] as unknown[],
		childNodes: [] as unknown[],
		setAttribute: () => {},
		removeAttribute: () => {},
		appendChild(child: unknown) {
			this.childNodes.push(child);
			return child;
		},
		removeChild(child: unknown) {
			const idx = this.childNodes.indexOf(child);
			if (idx >= 0) this.childNodes.splice(idx, 1);
			return child;
		},
		insertBefore(child: unknown) {
			this.childNodes.push(child);
			return child;
		},
		querySelector: () => null,
		querySelectorAll: () => [],
		getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }),
	});
	const page = {
		...listens,
		nodeType: 9,
		activeElement: null,
		visibilityState: "visible",
		createElement: (tag: string) => ({ ...makeNode(tag), ownerDocument: page }),
		createElementNS: (_ns: string, tag: string) => ({ ...makeNode(tag), ownerDocument: page }),
		createTextNode: (text: string) => ({ nodeType: 3, nodeValue: text, ownerDocument: page }),
		createComment: (text: string) => ({ nodeType: 8, nodeValue: text, ownerDocument: page }),
	};
	const mount = () => createRoot({ ...makeNode("div"), ownerDocument: page } as unknown as Element);

	beforeEach(() => {
		class NoopObserver {
			observe() {}
			unobserve() {}
			disconnect() {}
		}
		vi.stubGlobal("document", page);
		vi.stubGlobal("window", { ...listens, document: page, HTMLIFrameElement: class {} });
		vi.stubGlobal("getComputedStyle", () => ({ overflowX: "visible" }));
		vi.stubGlobal("ResizeObserver", NoopObserver);
		vi.stubGlobal("MutationObserver", NoopObserver);
		vi.stubGlobal("IntersectionObserver", NoopObserver);
		vi.stubGlobal("requestAnimationFrame", () => 0);
		vi.stubGlobal("cancelAnimationFrame", () => {});
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("forwards AbortSignal to source.saved and aborts it on account switch and unmount", async () => {
		const signals: (AbortSignal | undefined)[] = [];
		const shows: (((soFar: readonly SavedSnapshot[]) => void) | undefined)[] = [];
		const source = {
			saved: (
				_accountId: string,
				show?: (soFar: readonly SavedSnapshot[]) => void,
				signal?: AbortSignal,
			): Promise<readonly SavedSnapshot[]> => {
				shows.push(show);
				signals.push(signal);
				return new Promise(() => {});
			},
			removeSaved: async () => {},
		} as unknown as SnapshotsSource;

		const root = mount();
		const renderFor = (acc: ComputeAccount) =>
			act(async () =>
				root.render(
					createElement(SavedList, {
						source,
						account: acc,
						now: 2000,
						onBrowse: () => {},
						say: () => {},
						search: "",
						onSearch: () => {},
						narrow: false,
					}),
				),
			);

		await renderFor(account("acc_1"));
		expect(signals).toHaveLength(1);
		expect(signals[0]).toBeInstanceOf(AbortSignal);
		expect(signals[0]?.aborted).toBe(false);

		// Incremental batch shows before the final promise resolves.
		await act(async () => {
			shows[0]?.([savedItem("snap_1", "acc_1")]);
		});

		// Switching account aborts the first account's read and starts a fresh signal for the second.
		await renderFor(account("acc_2"));
		expect(signals).toHaveLength(2);
		expect(signals[0]?.aborted).toBe(true);
		expect(signals[1]).toBeInstanceOf(AbortSignal);
		expect(signals[1]?.aborted).toBe(false);

		// Leaving the page aborts the active read.
		await act(async () => root.unmount());
		expect(signals[1]?.aborted).toBe(true);
	});
});
