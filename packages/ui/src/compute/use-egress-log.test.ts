import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EgressLogEntry, EgressLogPage, EgressSource, ReadNewerEgress } from "./compute-model.ts";
import { ALL_EGRESS, type EgressLogFilters, egressShown, sameEgressFilters } from "./egress/egress-filters.ts";
import { type EgressLogRead, joinedLog, useEgressLog } from "./use-egress-log.ts";

const entry = (id: string, at: number, over: Partial<EgressLogEntry> = {}): EgressLogEntry => ({
	id,
	at,
	method: "GET",
	host: "api.github.com",
	port: 443,
	path: "/user",
	decision: "allowed",
	swapped: [],
	inspected: true,
	bytesUp: 0,
	bytesDown: 0,
	sandboxId: "sbx_1",
	sandboxName: "one",
	...over,
});

describe("a log read in parts", () => {
	it("has each entry once, newest first, one that came late in its place", () => {
		const page = [entry("c", 30), entry("a", 10)];
		// What follows answers in no order, and may answer one again.
		const newer = [entry("late", 20), entry("d", 40), entry("c", 30)];
		expect(joinedLog(newer, page, [entry("a", 10), entry("z", 1)]).map(({ id }) => id)).toEqual([
			"d",
			"c",
			"late",
			"a",
			"z",
		]);
	});
});

describe("the log's filters", () => {
	it("leave what Kantel's API leaves for them", () => {
		const denied = entry("x", 1, { decision: "denied", host: "Example.com", port: 8443 });
		expect(egressShown(denied, ALL_EGRESS)).toBe(true);
		expect(egressShown(denied, { ...ALL_EGRESS, show: "swapped" })).toBe(false);
		expect(egressShown(denied, { show: "denied", sandbox: "sbx_1", search: " example.COM:8443/us " })).toBe(true);
		expect(egressShown(denied, { ...ALL_EGRESS, sandbox: "sbx_2" })).toBe(false);
		// The scheme's own port isn't written.
		expect(egressShown(entry("y", 1), { ...ALL_EGRESS, search: "443" })).toBe(false);
		expect(sameEgressFilters(ALL_EGRESS, { ...ALL_EGRESS, search: "  " })).toBe(true);
	});
});

function LogProbe({
	source,
	accountId,
	filters,
	following,
	onRender,
}: {
	source: Pick<EgressSource, "log">;
	accountId: string;
	filters: EgressLogFilters;
	following: boolean;
	onRender: (read: EgressLogRead) => void;
}) {
	onRender(useEgressLog(source, accountId, filters, following));
	return null;
}

describe("useEgressLog", () => {
	const listens = { addEventListener: () => {}, removeEventListener: () => {} };
	const page = { ...listens, nodeType: 9, activeElement: null, visibilityState: "visible" };
	const mount = () =>
		createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: page } as unknown as Element);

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

	it("avoids extra renders on empty Follow polls while advancing the follow cursor", async () => {
		let polls = 0;
		let renders = 0;
		let latest: EgressLogRead | undefined;
		const seenCursors: number[] = [];
		const makeNewer =
			(cursor: number): ReadNewerEgress =>
			async () => {
				seenCursors.push(cursor);
				polls += 1;
				return {
					items: polls === 4 ? [entry("arrived", 99)] : [],
					newer: makeNewer(cursor + 1),
				};
			};
		const source: Pick<EgressSource, "log"> = {
			log: async () => ({ items: [entry("initial", 10)], newer: makeNewer(0), whole: true }),
		};
		const root = mount();
		await act(async () =>
			root.render(
				createElement(LogProbe, {
					source,
					accountId: "acc_1",
					filters: ALL_EGRESS,
					following: true,
					onRender: (read) => {
						renders += 1;
						latest = read;
					},
				}),
			),
		);
		const afterInitial = renders;
		// Three empty 5-second Follow polls advance the cursor without re-rendering.
		for (let i = 0; i < 3; i += 1) {
			await act(async () => vi.advanceTimersByTimeAsync(5_000));
		}
		expect(seenCursors).toEqual([0, 1, 2]);
		expect(renders).toBe(afterInitial);

		// The fourth poll brings a new entry and renders once.
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(seenCursors).toEqual([0, 1, 2, 3]);
		expect(renders).toBe(afterInitial + 1);
		expect(latest?.entries?.map(({ id }) => id)).toEqual(["arrived", "initial"]);
		await act(async () => root.unmount());
	});

	it("filters a sandbox's whole log locally without refetching, but fetches when switching sandbox", async () => {
		const log = vi.fn<EgressSource["log"]>(async (_accountId, filters) => ({
			items:
				filters.sandbox === ""
					? [entry("a", 20, { sandboxId: "sbx_1" }), entry("b", 10, { sandboxId: "sbx_2" })]
					: [entry(`${filters.sandbox}_1`, 20, { sandboxId: filters.sandbox })],
			whole: true,
		}));
		const source: Pick<EgressSource, "log"> = { log };
		let latest: EgressLogRead | undefined;
		const root = mount();
		const renderWith = (filters: EgressLogFilters) =>
			act(async () =>
				root.render(
					createElement(LogProbe, {
						source,
						accountId: "acc_1",
						filters,
						following: false,
						onRender: (read) => {
							latest = read;
						},
					}),
				),
			);

		await renderWith({ show: "all", sandbox: "sbx_1", search: "" });
		expect(log).toHaveBeenCalledTimes(1);
		expect(latest?.whole).toBe(true);

		// Changing show or search within the same sandbox does not re-fetch.
		await renderWith({ show: "denied", sandbox: "sbx_1", search: "github" });
		await act(async () => vi.advanceTimersByTimeAsync(500));
		expect(log).toHaveBeenCalledTimes(1);
		expect(latest?.whole).toBe(true);

		// Switching to another sandbox or all sandboxes must fetch.
		await renderWith({ show: "all", sandbox: "sbx_2", search: "" });
		await act(async () => vi.advanceTimersByTimeAsync(50));
		expect(log).toHaveBeenCalledTimes(2);
		expect(latest?.entries?.map(({ sandboxId }) => sandboxId)).toEqual(["sbx_2"]);

		await renderWith(ALL_EGRESS);
		await act(async () => vi.advanceTimersByTimeAsync(50));
		expect(log).toHaveBeenCalledTimes(3);
		expect(latest?.entries?.map(({ id }) => id)).toEqual(["a", "b"]);

		// Once the whole account's log is loaded, narrowing to one sandbox needs no fetch.
		await renderWith({ show: "all", sandbox: "sbx_1", search: "" });
		await act(async () => vi.advanceTimersByTimeAsync(50));
		expect(log).toHaveBeenCalledTimes(3);

		await act(async () => root.unmount());
	});

	it("keeps what it read of one log, or under one filter, as that alone while another is asked for", async () => {
		const answers: ((page: EgressLogPage) => void)[] = [];
		const source: Pick<EgressSource, "log"> = { log: () => new Promise((resolve) => answers.push(resolve)) };
		const shown = (filters: EgressLogFilters, onRender: (read: EgressLogRead) => void = () => {}) =>
			createElement(LogProbe, { source, accountId: "acc_1", filters, following: false, onRender });
		const sandbox = (id: string, show: EgressLogFilters["show"] = "all") => ({ show, sandbox: id, search: "" });
		const root = mount();
		/** What someone who comes to a log then sees first. */
		const first = async (filters: EgressLogFilters) => {
			let read: EgressLogRead | undefined;
			const visit = mount();
			await act(async () => visit.render(shown(filters, (now) => (read ??= now))));
			await act(async () => visit.unmount());
			return read?.entries?.map(({ id }) => id);
		};
		await act(async () => root.render(shown(sandbox("sbx_1"))));
		await act(async () => answers[0]?.({ items: [entry("one", 10)] }));
		// Another sandbox, on the same page, whose answer is still to come.
		await act(async () => root.render(shown(sandbox("sbx_2"))));
		await act(async () => vi.advanceTimersByTime(1));
		expect(await first(sandbox("sbx_2"))).toBeUndefined();
		expect(await first(sandbox("sbx_1"))).toEqual(["one"]);
		// Its denials alone, then all of it again: the denials aren't taken for all there is.
		await act(async () => root.render(shown(sandbox("sbx_3", "denied"))));
		await act(async () => vi.advanceTimersByTime(1));
		await act(async () =>
			answers.at(-1)?.({ items: [entry("denied", 10, { sandboxId: "sbx_3", decision: "denied" })] }),
		);
		await act(async () => root.render(shown(sandbox("sbx_3"))));
		await act(async () => vi.advanceTimersByTime(1));
		expect(await first(sandbox("sbx_3"))).toBeUndefined();
		await act(async () => root.unmount());
	});

	it("scopes the cached last read by sandbox so logs do not bleed across sandboxes or account view", async () => {
		let resolveNext: ((page: EgressLogPage) => void) | undefined;
		let call = 0;
		const source: Pick<EgressSource, "log"> = {
			log: (_accountId, filters) => {
				call += 1;
				if (call === 1) {
					return Promise.resolve({
						items: [entry("sbx1_entry", 10, { sandboxId: filters.sandbox })],
						whole: true,
					});
				}
				return new Promise((resolve) => {
					resolveNext = resolve;
				});
			},
		};
		// Visit sbx_1 first so its log is cached.
		const root1 = mount();
		await act(async () =>
			root1.render(
				createElement(LogProbe, {
					source,
					accountId: "acc_1",
					filters: { show: "all", sandbox: "sbx_1", search: "" },
					following: false,
					onRender: () => {},
				}),
			),
		);
		await act(async () => root1.unmount());

		// Opening sbx_2 while its fetch is still pending must not show sbx_1's cached entries.
		let sbx2Initial: EgressLogRead | undefined;
		const root2 = mount();
		await act(async () =>
			root2.render(
				createElement(LogProbe, {
					source,
					accountId: "acc_1",
					filters: { show: "all", sandbox: "sbx_2", search: "" },
					following: false,
					onRender: (read) => {
						sbx2Initial ??= read;
					},
				}),
			),
		);
		expect(sbx2Initial?.entries).toBeUndefined();
		await act(async () => resolveNext?.({ items: [entry("sbx2_entry", 20, { sandboxId: "sbx_2" })], whole: true }));
		await act(async () => root2.unmount());

		// Opening the account log while pending must also not show sbx_1's or sbx_2's cached entries.
		let accountInitial: EgressLogRead | undefined;
		const root3 = mount();
		await act(async () =>
			root3.render(
				createElement(LogProbe, {
					source,
					accountId: "acc_1",
					filters: ALL_EGRESS,
					following: false,
					onRender: (read) => {
						accountInitial ??= read;
					},
				}),
			),
		);
		expect(accountInitial?.entries).toBeUndefined();
		await act(async () => resolveNext?.({ items: [], whole: true }));
		await act(async () => root3.unmount());
	});

	it("aborts in-flight log, more-page and Follow requests when filters, account or unmount supersede them", async () => {
		const logSignals: (AbortSignal | undefined)[] = [];
		const moreSignals: (AbortSignal | undefined)[] = [];
		const newerSignals: (AbortSignal | undefined)[] = [];
		const resolvers: ((page: EgressLogPage) => void)[] = [];
		const source: Pick<EgressSource, "log"> = {
			log: (_accountId, _filters, signal?: AbortSignal) => {
				logSignals.push(signal);
				return new Promise((resolve) => {
					resolvers.push(resolve);
				});
			},
		};
		let latest: EgressLogRead | undefined;
		const root = mount();
		const renderWith = (accountId: string, filters: EgressLogFilters, following = false) =>
			act(async () =>
				root.render(
					createElement(LogProbe, {
						source,
						accountId,
						filters,
						following,
						onRender: (read) => {
							latest = read;
						},
					}),
				),
			);

		// 1. Filter change aborts the superseded log request.
		await renderWith("acc_1", ALL_EGRESS);
		expect(logSignals).toHaveLength(1);
		expect(logSignals[0]).toBeInstanceOf(AbortSignal);
		expect(logSignals[0]?.aborted).toBe(false);

		await renderWith("acc_1", { ...ALL_EGRESS, show: "denied" });
		await act(async () => vi.advanceTimersByTimeAsync(10));
		expect(logSignals).toHaveLength(2);
		expect(logSignals[0]?.aborted).toBe(true);
		expect(logSignals[1]?.aborted).toBe(false);

		// 2. Resolve page 1 with `more` and `newer`, trigger `more` and Follow poll, then switch account -> both abort.
		await act(async () => {
			resolvers[1]?.({
				items: [entry("one", 10)],
				more: (signal) => {
					moreSignals.push(signal);
					return new Promise(() => {});
				},
				newer: (signal) => {
					newerSignals.push(signal);
					return new Promise(() => {});
				},
			});
		});
		await renderWith("acc_1", { ...ALL_EGRESS, show: "denied" }, true);
		await act(async () => {
			latest?.more?.();
		});
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(moreSignals).toHaveLength(1);
		expect(moreSignals[0]).toBeInstanceOf(AbortSignal);
		expect(moreSignals[0]?.aborted).toBe(false);
		expect(newerSignals).toHaveLength(1);
		expect(newerSignals[0]).toBeInstanceOf(AbortSignal);
		expect(newerSignals[0]?.aborted).toBe(false);

		// Switching account aborts the in-flight `more` page and Follow poll; unmounting aborts the new account's log read.
		await renderWith("acc_2", { ...ALL_EGRESS, show: "denied" }, true);
		expect(moreSignals[0]?.aborted).toBe(true);
		expect(newerSignals[0]?.aborted).toBe(true);
		expect(logSignals[2]?.aborted).toBe(false);

		await act(async () => root.unmount());
		expect(logSignals[2]?.aborted).toBe(true);
	});
});
