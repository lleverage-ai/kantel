import type { KantelClient, LiveFrame, StreamHandlers } from "@kantel/api/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HIDDEN_MS, liveSandboxes, QUIET_MS, SURE_MS } from "./live-sandboxes.ts";

interface Opened {
	readonly account: string | undefined;
	readonly position: string | undefined;
	readonly handlers: StreamHandlers<LiveFrame>;
	closed: boolean;
}

/** An API whose streams the test drives. */
function harness() {
	const opened: Opened[] = [];
	const api: Pick<KantelClient, "watchEvents"> = {
		watchEvents(handlers, query) {
			const stream: Opened = { account: query?.account, position: query?.position, handlers, closed: false };
			opened.push(stream);
			return {
				cursor: undefined,
				close() {
					stream.closed = true;
				},
			};
		},
	};
	return { opened, live: liveSandboxes(api) };
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

const hello: LiveFrame = { type: "hello", at: 1 };
const sandbox = (sandboxId: string, state: "running" | "stopped" | "deleted"): LiveFrame => ({
	type: "sandbox",
	sandboxId,
	accountId: "acc_1",
	state,
	at: 2,
});

describe("liveSandboxes", () => {
	it("opens one stream per account however many watch it, and closes it with the last", () => {
		const { opened, live } = harness();
		const seen: string[] = [];
		const stopA = live.watch("acc_1", (id) => seen.push(`a:${id ?? "all"}`));
		const stopB = live.watch("acc_1", (id) => seen.push(`b:${id ?? "all"}`));
		const stopC = live.watch("acc_2", (id) => seen.push(`c:${id ?? "all"}`));
		expect(opened.map((stream) => stream.account)).toEqual(["acc_1", "acc_2"]);

		opened[0]?.handlers.onFrames([hello, sandbox("sbx_1", "running")]);
		// The first hello says nothing: whoever watches read as it began.
		expect(seen).toEqual(["a:sbx_1", "b:sbx_1"]);

		stopA();
		stopA();
		expect(opened[0]?.closed).toBe(false);
		stopB();
		expect(opened[0]?.closed).toBe(true);
		expect(opened[1]?.closed).toBe(false);
		stopC();
		expect(opened[1]?.closed).toBe(true);
	});

	it("has them read again when the first stream was long in opening, as the gateway holds only the last few seconds", () => {
		const { opened, live } = harness();
		const seen: string[] = [];
		live.watch("acc_1", (id) => seen.push(id ?? "all"));
		vi.advanceTimersByTime(SURE_MS);
		opened[0]?.handlers.onFrames([hello]);
		expect(seen).toEqual([]);

		live.watch("acc_2", (id) => seen.push(id ?? "all"));
		vi.advanceTimersByTime(SURE_MS + 1);
		// Someone else comes to it meanwhile: it is still from the first that it may lack something.
		live.watch("acc_2", (id) => seen.push(id ?? "all"));
		opened[1]?.handlers.onFrames([hello]);
		expect(seen).toEqual(["all", "all"]);
	});

	it("has them read again on a hello over an open stream, when the gateway may have missed some", () => {
		const { opened, live } = harness();
		const seen: (string | undefined)[] = [];
		live.watch("acc_1", (id) => seen.push(id));
		opened[0]?.handlers.onFrames([hello, sandbox("sbx_1", "running")]);
		opened[0]?.handlers.onFrames([hello]);
		expect(seen).toEqual(["sbx_1", undefined]);
		expect(opened).toHaveLength(1);
	});

	it("says which sandbox was deleted", () => {
		const { opened, live } = harness();
		const seen: [string | undefined, boolean | undefined][] = [];
		live.watch("acc_1", (id, deleted) => seen.push([id, deleted]));
		opened[0]?.handlers.onFrames([sandbox("sbx_1", "stopped"), sandbox("sbx_1", "deleted")]);
		expect(seen).toEqual([
			["sbx_1", false],
			["sbx_1", true],
		]);
	});

	it("opens a dropped stream again, after a pause that grows while it keeps failing, and reads again on its hello", () => {
		const { opened, live } = harness();
		const seen: (string | undefined)[] = [];
		live.watch("acc_1", (id) => seen.push(id));
		/** The next stream comes after `ms`, no sooner. */
		const opensAfter = (ms: number) => {
			const before = opened.length;
			vi.advanceTimersByTime(ms - 1);
			expect(opened).toHaveLength(before);
			vi.advanceTimersByTime(1);
			expect(opened).toHaveLength(before + 1);
		};

		opened[0]?.handlers.onClose?.({ code: 1006, reason: "down" });
		opensAfter(1_000);
		opened[1]?.handlers.onClose?.({ code: 1006, reason: "down" });
		opensAfter(2_000);
		expect(live.following("acc_1")).toBe(false);

		// It opens: its hello tells the watcher to read again, for what it missed.
		opened[2]?.handlers.onFrames([hello]);
		expect(seen).toEqual([undefined]);
		expect(live.following("acc_1")).toBe(true);

		// One that had opened is opened again almost at once, and the pauses start over.
		opened[2]?.handlers.onClose?.({ code: 1000, reason: "The server ended the stream" });
		expect(live.following("acc_1")).toBe(false);
		opensAfter(250);
		opened[3]?.handlers.onClose?.({ code: 1006, reason: "down" });
		opensAfter(1_000);
	});

	it("goes on from where the gateway ended a stream, reading nothing, unless the gateway can't say so", () => {
		const { opened, live } = harness();
		const seen: (string | undefined)[] = [];
		live.watch("acc_1", (id) => seen.push(id));
		opened[0]?.handlers.onFrames([hello, { type: "end", position: "feed_1" }]);
		opened[0]?.handlers.onClose?.({ code: 1000, reason: "The server ended the stream" });
		expect(opened).toHaveLength(2);
		expect(opened[1]?.position).toBe("feed_1");
		opened[1]?.handlers.onFrames([{ ...hello, resumed: true }, sandbox("sbx_1", "stopped")]);
		expect(seen).toEqual(["sbx_1"]);

		// Another gateway, or an older one, says a plain hello.
		opened[1]?.handlers.onFrames([{ type: "end", position: "feed_2" }]);
		opened[1]?.handlers.onClose?.({ code: 1000, reason: "The server ended the stream" });
		opened[2]?.handlers.onFrames([hello]);
		expect(seen).toEqual(["sbx_1", undefined]);
		// A position is good for one stream.
		opened[2]?.handlers.onClose?.({ code: 1006, reason: "down" });
		vi.advanceTimersByTime(250);
		expect(opened[3]?.position).toBeUndefined();
	});

	it("takes a stream that goes quiet for dead, and opens another", () => {
		const { opened, live } = harness();
		const seen: (string | undefined)[] = [];
		live.watch("acc_1", (id) => seen.push(id));
		opened[0]?.handlers.onFrames([hello]);
		// Keep-alives alone keep it.
		for (let at = 0; at < 10; at++) {
			vi.advanceTimersByTime(25_000);
			opened[0]?.handlers.onHeard?.();
		}
		expect(live.following("acc_1")).toBe(true);
		vi.advanceTimersByTime(QUIET_MS);
		expect(opened[0]?.closed).toBe(true);
		expect(live.following("acc_1")).toBe(false);
		vi.advanceTimersByTime(250);
		opened[1]?.handlers.onFrames([hello]);
		expect(seen).toEqual([undefined]);
	});

	it("ignores a stream it has left, and stops reconnecting once nobody watches", () => {
		const { opened, live } = harness();
		const seen: (string | undefined)[] = [];
		const stop = live.watch("acc_1", (id) => seen.push(id));
		opened[0]?.handlers.onClose?.({ code: 1006, reason: "down" });
		stop();
		vi.runAllTimers();
		expect(opened).toHaveLength(1);
		opened[0]?.handlers.onFrames([hello, sandbox("sbx_1", "running")]);
		expect(seen).toEqual([]);

		// A new watcher gets a stream of its own, and the old one's frames still go nowhere.
		live.watch("acc_1", (id) => seen.push(id));
		expect(opened).toHaveLength(2);
		opened[0]?.handlers.onFrames([sandbox("sbx_old", "running")]);
		opened[1]?.handlers.onFrames([sandbox("sbx_new", "running")]);
		expect(seen).toEqual(["sbx_new"]);
	});

	describe("in a tab that is hidden", () => {
		const told = new Set<() => void>();
		const page = {
			visibilityState: "visible",
			addEventListener: (_: string, changed: () => void) => told.add(changed),
			removeEventListener: (_: string, changed: () => void) => told.delete(changed),
		};
		const show = (visibilityState: "visible" | "hidden") => {
			page.visibilityState = visibilityState;
			for (const changed of [...told]) changed();
		};
		/** Time passing with the stream's keep-alives coming. */
		const pass = (ms: number, stream: Opened | undefined) => {
			for (let at = 0; at < ms; at += 25_000) {
				stream?.handlers.onHeard?.();
				vi.advanceTimersByTime(Math.min(25_000, ms - at));
			}
		};
		beforeEach(() => {
			page.visibilityState = "visible";
			vi.stubGlobal("document", page);
		});
		afterEach(() => {
			vi.unstubAllGlobals();
			expect(told.size).toBe(0);
		});

		it("keeps its stream through a glance away, closes it after, and reads again once shown", () => {
			const { opened, live } = harness();
			const seen: (string | undefined)[] = [];
			const stop = live.watch("acc_1", (id) => seen.push(id));
			opened[0]?.handlers.onFrames([hello]);
			show("hidden");
			pass(HIDDEN_MS - 1, opened[0]);
			show("visible");
			pass(HIDDEN_MS, opened[0]);
			expect(opened).toHaveLength(1);
			expect(live.following("acc_1")).toBe(true);

			show("hidden");
			pass(HIDDEN_MS, opened[0]);
			expect(opened[0]?.closed).toBe(true);
			expect(live.following("acc_1")).toBe(false);
			vi.advanceTimersByTime(3_600_000);
			expect(opened).toHaveLength(1);
			expect(seen).toEqual([]);

			show("visible");
			expect(opened).toHaveLength(2);
			opened[1]?.handlers.onFrames([hello]);
			expect(seen).toEqual([undefined]);
			stop();
		});

		it("gives up opening one that fails, and has none left once nobody watches", () => {
			const { opened, live } = harness();
			const stop = live.watch("acc_1", () => {});
			show("hidden");
			opened[0]?.handlers.onClose?.({ code: 1006, reason: "down" });
			vi.advanceTimersByTime(1_000);
			pass(HIDDEN_MS - 1_000, opened[1]);
			expect(opened.map((stream) => stream.closed)).toEqual([false, true]);
			vi.advanceTimersByTime(3_600_000);
			expect(opened).toHaveLength(2);
			stop();
			show("visible");
			expect(opened).toHaveLength(2);
		});

		it("holds a newly watched account at rest while the tab is already rested, and opens it once shown", () => {
			const { opened, live } = harness();
			const seenA: (string | undefined)[] = [];
			const seenB: (string | undefined)[] = [];
			const stopA = live.watch("acc_1", (id) => seenA.push(id));
			opened[0]?.handlers.onFrames([hello]);
			show("hidden");
			pass(HIDDEN_MS, opened[0]);
			expect(opened[0]?.closed).toBe(true);

			// Another account watched while the tab is already at rest opens no stream until the tab returns.
			const stopB = live.watch("acc_2", (id) => seenB.push(id));
			const stopC = live.watch("acc_3", () => {});
			expect(opened).toHaveLength(1);
			expect(live.following("acc_2")).toBe(false);
			// One unwatched before the tab returns never opens a stream at all.
			stopC();
			vi.advanceTimersByTime(SURE_MS + 1);
			expect(opened).toHaveLength(1);

			show("visible");
			expect(opened.map((stream) => stream.account)).toEqual(["acc_1", "acc_1", "acc_2"]);
			opened[1]?.handlers.onFrames([hello]);
			opened[2]?.handlers.onFrames([hello]);
			expect(seenA).toEqual([undefined]);
			expect(seenB).toEqual([undefined]);

			// Once every watcher leaves while rested, a fresh watch after the tab comes back isn't stuck at rest.
			show("hidden");
			pass(HIDDEN_MS, opened[1]);
			stopA();
			stopB();
			show("visible");
			const stopD = live.watch("acc_4", () => {});
			expect(opened.at(-1)?.account).toBe("acc_4");
			stopD();
		});
	});
});
