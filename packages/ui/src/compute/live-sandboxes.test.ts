import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Sandbox, SandboxesSource } from "./compute-model.ts";
import {
	followSandboxes,
	forgetSandbox,
	keepSandboxes,
	ListKeeper,
	lastSandboxes,
	READ_EACH,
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

describe("ListKeeper", () => {
	/** A list whose reads the test ends. */
	function list() {
		const ends: { id: string; end: (error?: Error) => void }[] = [];
		const readList = vi.fn();
		const gone = vi.fn();
		const read = (id: string) =>
			new Promise<void>((resolve, reject) => {
				ends.push({ id, end: (error) => (error === undefined ? resolve() : reject(error)) });
			});
		return { keeper: new ListKeeper({ readList, read, gone }), readList, gone, ends };
	}
	const settle = () => vi.advanceTimersByTimeAsync(0);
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

	it("reads the list once for many, for anything, and for one that can't be read", async () => {
		const { keeper, readList, ends } = list();
		keeper.changed(changed(...Array.from({ length: READ_EACH + 1 }, (_, at) => `sbx_${at}`)));
		keeper.changed();
		expect([readList.mock.calls.length, ends.length]).toEqual([1, 0]);
		keeper.reading(true);
		keeper.reading(false);
		expect(readList).toHaveBeenCalledTimes(2);
		keeper.reading(false);
		keeper.changed(changed("sbx_1"));
		ends[0]?.end(new Error("not found"));
		await settle();
		expect(readList).toHaveBeenCalledTimes(3);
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
