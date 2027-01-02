import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	FOLLOWED_LIST_POLL_MS,
	FOLLOWED_POLL_MS,
	HOST_CHECK_POLL_MS,
	type Sandbox,
	type SandboxesSource,
} from "./compute-model.ts";
import {
	followSandboxes,
	forgetSandbox,
	keepSandboxes,
	ListKeeper,
	type LocalChange,
	lastSandboxes,
	localLeft,
	READ_AGAIN_MS,
	READ_AT_ONCE,
	READ_EACH,
	READ_EACH_MIN,
	readOnTimer,
	WATCH_SETTLE_MS,
} from "./live-sandboxes.ts";

type Changed = (sandboxId?: string, deleted?: boolean) => void;

/** A source whose feed the test drives. */
function source() {
	const watchers = new Map<Changed, string>();
	const watched: Pick<SandboxesSource, "watch"> = {
		watch(accountId, changed) {
			watchers.set(changed, accountId);
			return () => watchers.delete(changed);
		},
	};
	const send = (sandboxId?: string, deleted?: boolean) => {
		for (const changed of [...watchers.keys()]) changed(sandboxId, deleted);
	};
	return { watched, watchers, send };
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("followSandboxes", () => {
	it("reads again once per burst of the account's changes", () => {
		const { watched, watchers, send } = source();
		const reload = vi.fn();
		const stop = followSandboxes(watched, "acc_1", reload);
		expect([...watchers.values()]).toEqual(["acc_1"]);

		send("sbx_1");
		send("sbx_2");
		send("sbx_1");
		expect(reload).not.toHaveBeenCalled();
		vi.advanceTimersByTime(WATCH_SETTLE_MS);
		expect(reload.mock.calls).toEqual([
			[
				new Map([
					["sbx_1", false],
					["sbx_2", false],
				]),
			],
		]);

		send("sbx_3", true);
		vi.advanceTimersByTime(WATCH_SETTLE_MS);
		expect(reload).toHaveBeenLastCalledWith(new Map([["sbx_3", true]]));

		// A reconnection says none, whatever else changed with it: anything may have.
		send("sbx_1");
		send();
		send("sbx_2");
		vi.advanceTimersByTime(WATCH_SETTLE_MS);
		expect(reload).toHaveBeenLastCalledWith(undefined);
		expect(reload).toHaveBeenCalledTimes(3);

		stop();
		expect(watchers.size).toBe(0);
	});

	it("reads again on a (re)connection, which says no sandbox", () => {
		const { watched, send } = source();
		const reload = vi.fn();
		followSandboxes(watched, "acc_1", reload, { sandboxId: "sbx_1" });
		send();
		vi.advanceTimersByTime(WATCH_SETTLE_MS);
		expect(reload).toHaveBeenCalledTimes(1);
	});

	it("on a sandbox's page, minds only that sandbox, and says at once when it was deleted", () => {
		const { watched, send } = source();
		const reload = vi.fn();
		const onDeleted = vi.fn();
		followSandboxes(watched, "acc_1", reload, { sandboxId: "sbx_1", onDeleted });
		send("sbx_2");
		send("sbx_2", true);
		vi.advanceTimersByTime(WATCH_SETTLE_MS);
		expect(reload).not.toHaveBeenCalled();
		expect(onDeleted).not.toHaveBeenCalled();

		send("sbx_1");
		vi.advanceTimersByTime(WATCH_SETTLE_MS);
		expect(reload).toHaveBeenCalledTimes(1);
		send("sbx_1", true);
		expect(onDeleted).toHaveBeenCalledTimes(1);
	});

	it("on the list, a deletion is a change like any other", () => {
		const { watched, send } = source();
		const reload = vi.fn();
		followSandboxes(watched, "acc_1", reload);
		send("sbx_1", true);
		vi.advanceTimersByTime(WATCH_SETTLE_MS);
		expect(reload).toHaveBeenCalledTimes(1);
	});

	it("reads nothing once stopped, even for a burst that had begun", () => {
		const { watched, send } = source();
		const reload = vi.fn();
		const stop = followSandboxes(watched, "acc_1", reload);
		send("sbx_1");
		stop();
		vi.advanceTimersByTime(WATCH_SETTLE_MS * 2);
		send("sbx_1");
		vi.advanceTimersByTime(WATCH_SETTLE_MS * 2);
		expect(reload).not.toHaveBeenCalled();
	});

	it("does nothing with a source that can't watch", () => {
		const reload = vi.fn();
		const stop = followSandboxes({}, "acc_1", reload);
		vi.advanceTimersByTime(WATCH_SETTLE_MS);
		stop();
		expect(reload).not.toHaveBeenCalled();
	});
});

describe("readOnTimer", () => {
	/** How long until it reads, with a feed as `following` has it. */
	const readsAfter = (
		following: (() => boolean) | undefined,
		options: { answered?: boolean; readAt?: number; followedWait?: number } = {},
	) => {
		const reload = vi.fn();
		const start = Date.now();
		const stop = readOnTimer(following === undefined ? {} : { following }, "acc_1", reload, {
			wait: HOST_CHECK_POLL_MS,
			...(options.followedWait === undefined ? {} : { followedWait: options.followedWait }),
			readAt: options.readAt ?? start,
			answered: options.answered === true,
		});
		while (reload.mock.calls.length === 0) vi.advanceTimersByTime(1_000);
		stop();
		return Date.now() - start;
	};

	it("reads rarely while the feed is alive, and as often as ever without one, or with a dead one", () => {
		expect(readsAfter(() => true)).toBe(FOLLOWED_POLL_MS);
		expect(readsAfter(() => true, { followedWait: FOLLOWED_LIST_POLL_MS })).toBe(FOLLOWED_LIST_POLL_MS);
		expect(readsAfter(() => false, { followedWait: FOLLOWED_LIST_POLL_MS })).toBe(HOST_CHECK_POLL_MS);
		expect(readsAfter(() => false)).toBe(HOST_CHECK_POLL_MS);
		expect(readsAfter(undefined)).toBe(HOST_CHECK_POLL_MS);
	});

	it("notices a feed that dies", () => {
		const diesAt = Date.now() + 40_000;
		expect(readsAfter(() => Date.now() < diesAt)).toBe(45_000);
	});

	it("reads soon what a call answered between states, which the feed may have been ahead of", () => {
		expect(readsAfter(() => true, { answered: true })).toBe(HOST_CHECK_POLL_MS);
	});

	it("counts from the last read, however often the timer is started again", () => {
		expect(readsAfter(() => true, { readAt: Date.now() - FOLLOWED_POLL_MS + 20_000 })).toBe(30_000);
	});

	it("reads nothing once stopped", () => {
		const reload = vi.fn();
		readOnTimer({ following: () => true }, "acc_1", reload, { wait: 1_000, readAt: Date.now(), answered: false })();
		vi.advanceTimersByTime(FOLLOWED_POLL_MS * 2);
		expect(reload).not.toHaveBeenCalled();
	});

	it("pauses while the tab is hidden, and reads at once on return only when one came due", () => {
		const told = new Set<() => void>();
		const page = {
			visibilityState: "visible",
			addEventListener: (type: string, changed: () => void) => type === "visibilitychange" && told.add(changed),
			removeEventListener: (_: string, changed: () => void) => told.delete(changed),
		};
		const show = (visibilityState: string) => {
			page.visibilityState = visibilityState;
			for (const changed of [...told]) changed();
		};
		vi.stubGlobal("document", page);
		try {
			// Followed: silent while hidden, no spurious read when returning early, immediate read once FOLLOWED_POLL_MS passed.
			const reload = vi.fn();
			let alive = true;
			const stop = readOnTimer({ following: () => alive }, "acc_1", reload, {
				wait: HOST_CHECK_POLL_MS,
				readAt: Date.now(),
				answered: false,
			});
			show("hidden");
			expect(vi.getTimerCount()).toBe(0);
			vi.advanceTimersByTime(HOST_CHECK_POLL_MS * 3);
			expect(reload).not.toHaveBeenCalled();
			show("visible");
			expect(reload).not.toHaveBeenCalled();

			// Hidden past FOLLOWED_POLL_MS: reads at once on return.
			show("hidden");
			vi.advanceTimersByTime(FOLLOWED_POLL_MS);
			expect(reload).not.toHaveBeenCalled();
			show("visible");
			expect(reload).toHaveBeenCalledTimes(1);
			stop();

			// Feed dies while hidden: silent until return, then reads at once.
			const reloadDead = vi.fn();
			alive = true;
			const stopDead = readOnTimer({ following: () => alive }, "acc_1", reloadDead, {
				wait: HOST_CHECK_POLL_MS,
				readAt: Date.now(),
				answered: false,
			});
			show("hidden");
			alive = false;
			vi.advanceTimersByTime(HOST_CHECK_POLL_MS * 2);
			expect(reloadDead).not.toHaveBeenCalled();
			show("visible");
			expect(reloadDead).toHaveBeenCalledTimes(1);
			stopDead();
			expect(told.size).toBe(0);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("ListKeeper", () => {
	/** A list whose reads the test ends. */
	function list(listSize?: () => number) {
		const ends: { id: string; end: (error?: Error) => void }[] = [];
		let inFlight = 0;
		let peakInFlight = 0;
		const readList = vi.fn();
		const gone = vi.fn();
		const read = (id: string) => {
			inFlight += 1;
			peakInFlight = Math.max(peakInFlight, inFlight);
			return new Promise<void>((resolve, reject) => {
				ends.push({
					id,
					end: (error) => {
						inFlight -= 1;
						if (error === undefined) resolve();
						else reject(error);
					},
				});
			});
		};
		return {
			keeper: new ListKeeper({ readList, read, gone, ...(listSize === undefined ? {} : { listSize }) }),
			readList,
			gone,
			ends,
			peakInFlight: () => peakInFlight,
		};
	}
	const settle = () => vi.advanceTimersByTimeAsync(0);
	const refusal = (status: number) => Object.assign(new Error("refused"), { status });
	const changed = (...ids: string[]) => new Map(ids.map((id) => [id, false]));

	it("never begins a list's read again for what changes during it, and reads that once after", async () => {
		const { keeper, readList, gone, ends } = list();
		keeper.reading(true);
		for (let at = 0; at < 50; at += 1) keeper.changed(changed("sbx_1", "sbx_2"));
		keeper.changed(new Map([["sbx_2", true]]));
		await settle();
		expect([readList.mock.calls.length, ends.length]).toEqual([0, 0]);
		keeper.reading(false);
		expect(ends.map(({ id }) => id)).toEqual(["sbx_1"]);
		expect(gone.mock.calls).toEqual([["sbx_2"]]);

		// And so on: what changes while that one is read waits for it.
		keeper.changed(changed("sbx_1"));
		keeper.changed(changed("sbx_1", "sbx_3"));
		expect(ends).toHaveLength(1);
		ends[0]?.end();
		await settle();
		expect(ends.map(({ id }) => id)).toEqual(["sbx_1", "sbx_1", "sbx_3"]);
		expect(readList).not.toHaveBeenCalled();
	});

	it("reads the list once for many, for anything, and for one it is refused", async () => {
		const { keeper, readList, ends } = list();
		keeper.changed(changed(...Array.from({ length: READ_EACH + 1 }, (_, at) => `sbx_${at}`)));
		keeper.changed();
		expect([readList.mock.calls.length, ends.length]).toEqual([1, 0]);
		keeper.reading(true);
		keeper.reading(false);
		expect(readList).toHaveBeenCalledTimes(2);
		keeper.reading(false);
		keeper.changed(changed("sbx_1"));
		ends[0]?.end(refusal(403));
		await settle();
		expect(readList).toHaveBeenCalledTimes(3);
	});

	it("takes one that has gone from the list, and reads one that got no answer again by itself, never the list", async () => {
		const { keeper, readList, gone, ends } = list();
		keeper.changed(changed("sbx_gone", "sbx_away"));
		ends[0]?.end(refusal(404));
		ends[1]?.end(refusal(502));
		await settle();
		expect(gone.mock.calls).toEqual([["sbx_gone"]]);
		expect(ends).toHaveLength(2);
		// Another's change is read meanwhile, without it.
		keeper.changed(changed("sbx_1"));
		ends[2]?.end();
		await vi.advanceTimersByTimeAsync(READ_AGAIN_MS);
		expect(ends.map(({ id }) => id)).toEqual(["sbx_gone", "sbx_away", "sbx_1", "sbx_away"]);
		ends[3]?.end();
		await vi.advanceTimersByTimeAsync(READ_AGAIN_MS * 3);
		expect(ends).toHaveLength(4);
		expect(readList).not.toHaveBeenCalled();
	});

	it("reads nothing more once the page is left, whatever its last reads answer", async () => {
		const { keeper, readList, ends } = list();
		keeper.changed(changed("sbx_1", "sbx_2"));
		keeper.changed(changed("sbx_3"));
		keeper.reading(true);
		ends[0]?.end(refusal(502));
		ends[1]?.end(refusal(403));
		await vi.advanceTimersByTimeAsync(READ_AGAIN_MS * 3);
		expect(ends).toHaveLength(2);
		expect(readList).not.toHaveBeenCalled();
	});

	it("reads a medium burst up to READ_EACH at bounded concurrency, and applies deletes with no request", async () => {
		const { keeper, readList, gone, ends, peakInFlight } = list(() => 5_000);
		// 500 deletes apply immediately without reading the list or any sandbox.
		const deletes = new Map(Array.from({ length: 500 }, (_, at) => [`gone_${at}`, true] as const));
		keeper.changed(deletes);
		expect(gone).toHaveBeenCalledTimes(500);
		expect(readList).not.toHaveBeenCalled();
		expect(ends).toHaveLength(0);

		// A burst of 50 updates on a 5,000-sandbox list reads individually, capped at READ_AT_ONCE in flight.
		const burst = changed(...Array.from({ length: READ_EACH }, (_, at) => `sbx_${at}`));
		keeper.changed(burst);
		expect(readList).not.toHaveBeenCalled();
		expect(ends).toHaveLength(READ_AT_ONCE);
		expect(peakInFlight()).toBe(READ_AT_ONCE);

		let done = 0;
		while (done < ends.length) {
			ends[done]?.end();
			done += 1;
			await settle();
		}
		expect(ends).toHaveLength(READ_EACH);
		expect(peakInFlight()).toBe(READ_AT_ONCE);
		expect(readList).not.toHaveBeenCalled();
	});

	it("scales the individual-read threshold to the list size so a one-page account reloads in one request", () => {
		const { keeper, readList, ends } = list(() => 200);
		keeper.changed(changed(...Array.from({ length: READ_EACH_MIN + 1 }, (_, at) => `sbx_${at}`)));
		expect(readList).toHaveBeenCalledTimes(1);
		expect(ends).toHaveLength(0);
	});

	it("stops starting queued reads once the page is left or a reconnect/large burst queues a list reload", async () => {
		const { keeper, readList, ends } = list(() => 5_000);
		keeper.changed(changed(...Array.from({ length: 20 }, (_, at) => `sbx_${at}`)));
		expect(ends).toHaveLength(READ_AT_ONCE);
		// Reconnection arrives mid-burst: drain the 6 in-flight reads without starting the remaining 14, then read the list.
		keeper.changed();
		for (let at = 0; at < READ_AT_ONCE; at += 1) ends[at]?.end(at === 0 ? refusal(502) : undefined);
		await settle();
		expect(ends).toHaveLength(READ_AT_ONCE);
		expect(readList).toHaveBeenCalledTimes(1);

		// Earlier 502 was covered by readList(), so no stale retry fires later.
		keeper.reading(false);
		await vi.advanceTimersByTimeAsync(READ_AGAIN_MS * 2);
		expect(ends).toHaveLength(READ_AT_ONCE);

		// Leaving the page mid-burst also stops starting queued reads.
		keeper.changed(changed(...Array.from({ length: 20 }, (_, at) => `other_${at}`)));
		expect(ends).toHaveLength(READ_AT_ONCE * 2);
		keeper.reading(true);
		for (let at = READ_AT_ONCE; at < READ_AT_ONCE * 2; at += 1) ends[at]?.end();
		await settle();
		expect(ends).toHaveLength(READ_AT_ONCE * 2);
	});
});

describe("what the page changed itself", () => {
	const box = (id: string, state = "running") => ({ id, state }) as Sandbox;
	const local = (...changes: [string, Sandbox | null, number][]): ReadonlyMap<string, LocalChange> =>
		new Map(changes.map(([id, changed, read]) => [id, { box: changed, read }]));

	it("stays while later pages of the read it was made during come, and after it, until one begun since has it", () => {
		const stopped = local(["sbx_1", box("sbx_1", "stopped"), 1]);
		const pages = [box("sbx_1"), box("sbx_2")];
		expect(localLeft(stopped, pages, true, 1)).toBe(stopped);
		expect(localLeft(stopped, pages, false, 1)).toBe(stopped);
		// The next read's first page doesn't have it yet.
		expect(localLeft(stopped, [box("sbx_0")], true, 2)).toBe(stopped);
		expect(localLeft(stopped, pages, true, 2).size).toBe(0);
	});

	it("goes when a whole read since no longer has it, but for a placeholder, and a delete stays until then", () => {
		const changes = local(["sbx_1", box("sbx_1"), 1], ["sbx_2", null, 1], ["pending_1", box("pending_1"), 1]);
		expect([...localLeft(changes, [box("sbx_2")], true, 2).keys()]).toEqual(["sbx_1", "sbx_2", "pending_1"]);
		expect([...localLeft(changes, [box("sbx_2")], false, 2).keys()]).toEqual(["sbx_2", "pending_1"]);
		expect([...localLeft(changes, [], false, 2).keys()]).toEqual(["pending_1"]);
	});
});

describe("the list someone comes back to", () => {
	it("is the account's last one, without a sandbox still being made or one deleted on its own page", () => {
		const kept = {} as SandboxesSource;
		const box = (id: string) => ({ id, accountId: "org_a" }) as Sandbox;
		expect(lastSandboxes(kept, "org_a")).toBeUndefined();
		keepSandboxes(kept, "org_a", { sandboxes: [box("pending_1"), box("sbx_1"), box("sbx_2")], partial: true });
		forgetSandbox(kept, box("sbx_1"));
		expect(lastSandboxes(kept, "org_a")).toEqual({ sandboxes: [box("sbx_2")], partial: true });
		expect(lastSandboxes(kept, "org_b")).toBeUndefined();
		expect(lastSandboxes({} as SandboxesSource, "org_a")).toBeUndefined();
	});
});
