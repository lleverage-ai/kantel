/** Waiting for a sandbox's start: whoever waits for one shares its reads, and each is let go on time. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveFeed } from "../src/live.ts";
import { createStartWaits } from "../src/start-waits.ts";
import type { StoredSandbox } from "../src/store.ts";

const POLL_MS = 1_000;
const starting = { id: "sbx_1", accountId: "acc_1", state: "starting" } as StoredSandbox;
const running = { ...starting, state: "running" } as StoredSandbox;

/** Waits whose reads each test answers itself, in the order they were made. */
function setup() {
	const reads: { answer(sandbox: StoredSandbox): void; fail(error: Error): void }[] = [];
	const pending = new Map<string, Promise<void>>();
	const live = createLiveFeed({ now: Date.now });
	const waits = createStartWaits({
		pending,
		pollMs: POLL_MS,
		live,
		read: () => new Promise((resolve, reject) => reads.push({ answer: resolve, fail: reject })),
	});
	/** A change of `sandboxId`'s state, as the store's watcher publishes it. */
	const change = (sandboxId: string) =>
		live.publish({ sandboxId, accountId: "acc_1", state: "running", at: Date.now() }, { ...running, id: sandboxId });
	return { reads, pending, live, waits, change };
}

/** Lets what is ready go on, and `ms` pass. */
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const inAMinute = () => Date.now() + 60_000;

describe("waiting for a sandbox's start", () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	it("reads the sandbox once for everyone who waits, and tells each what it has become", async () => {
		const { reads, waits } = setup();
		const calls = [waits.begin(starting), waits.begin(starting), waits.begin(starting)];
		const first = Promise.all(calls.map((call) => call.next(starting, inAMinute())));
		await pass(POLL_MS);
		expect(reads).toHaveLength(1);
		reads[0]?.answer(starting);
		expect(await first).toEqual([starting, starting, starting]);

		const second = Promise.all(calls.map((call) => call.next(starting, inAMinute())));
		await pass(POLL_MS);
		expect(reads).toHaveLength(2);
		reads[1]?.answer(running);
		expect(await second).toEqual([running, running, running]);
		await pass(10 * POLL_MS);
		expect(reads).toHaveLength(2);
	});

	it("tells one who comes late what was read last, without reading again", async () => {
		const { reads, waits } = setup();
		const first = waits.begin(starting).next(starting, inAMinute());
		await pass(POLL_MS);
		reads[0]?.answer(starting);
		await first;
		expect(await waits.begin(starting).next(starting, inAMinute())).toBe(starting);
		expect(reads).toHaveLength(1);
	});

	it("reads at once when the sandbox changes, and not for another's change", async () => {
		const { reads, waits, change } = setup();
		const told = waits.begin(starting).next(starting, inAMinute());
		change("sbx_2");
		await pass();
		expect(reads).toHaveLength(0);
		change(starting.id);
		await pass();
		expect(reads).toHaveLength(1);
		reads[0]?.answer(running);
		expect(await told).toBe(running);
	});

	it("reads again at once for a change, or an end of queued work, that comes during a read", async () => {
		const { reads, pending, waits, change } = setup();
		let endWork = () => {};
		pending.set(
			starting.id,
			new Promise((resolve) => {
				endWork = resolve;
			}),
		);
		const call = waits.begin(starting);
		const first = call.next(starting, inAMinute());
		await pass(POLL_MS);
		change(starting.id);
		reads[0]?.answer(starting);
		await first;
		await pass();
		expect(reads).toHaveLength(2);

		endWork();
		await pass();
		const second = call.next(starting, inAMinute());
		reads[1]?.answer(starting);
		await second;
		await pass();
		// Once for its end, though it is listed still.
		expect(reads).toHaveLength(3);
		reads[2]?.answer(starting);
		await pass(POLL_MS - 1);
		expect(reads).toHaveLength(3);
	});

	it("holds each for its own time, and reads on for the others", async () => {
		const { reads, waits } = setup();
		const short = waits.begin(starting);
		const long = waits.begin(starting);
		const shortTold = short.next(starting, Date.now() + 500);
		const longTold = long.next(starting, inAMinute());
		await pass(500);
		// To be checked once more, and then given up.
		expect(await shortTold).toBe(starting);
		expect(await short.next(starting, Date.now())).toBe("held");
		short.end();
		await pass(500);
		reads[0]?.answer(running);
		expect(await longTold).toBe(running);
	});

	it("past its time, takes what the sandbox has become and not that it is starting still", async () => {
		const { reads, waits } = setup();
		const until = Date.now() + 2 * POLL_MS + 500;
		const call = waits.begin(starting);
		const other = waits.begin(starting);
		const first = call.next(starting, until);
		void other.next(starting, inAMinute());
		await pass(POLL_MS);
		reads[0]?.answer(starting);
		expect(await first).toBe(starting);

		// Its caller is busy with that while the next two are read.
		await pass(POLL_MS);
		reads[1]?.answer(starting);
		await pass(POLL_MS);
		expect(await call.next(starting, until)).toBe("held");
		reads[2]?.answer(running);
		await pass();
		expect(await call.next(starting, until)).toBe(running);
	});

	it("tells everyone what a read threw, and reads afresh for who asks after", async () => {
		const { reads, waits } = setup();
		const calls = [waits.begin(starting), waits.begin(starting)];
		const told = Promise.allSettled(calls.map((call) => call.next(starting, inAMinute())));
		await pass(POLL_MS);
		const error = new Error("The store is away");
		reads[0]?.fail(error);
		expect(await told).toEqual([
			{ status: "rejected", reason: error },
			{ status: "rejected", reason: error },
		]);
		const after = waits.begin(starting).next(starting, inAMinute());
		await pass(POLL_MS);
		reads[1]?.answer(running);
		expect(await after).toBe(running);
	});

	it("waits for the next start of a sandbox whose last it has been told the end of", async () => {
		const { reads, waits } = setup();
		const call = waits.begin(starting);
		const first = call.next(starting, inAMinute());
		await pass(POLL_MS);
		reads[0]?.answer({ ...starting, state: "stopped" } as StoredSandbox);
		expect(await first).toMatchObject({ state: "stopped" });
		const second = call.next(starting, inAMinute());
		await pass(POLL_MS);
		reads[1]?.answer(running);
		expect(await second).toBe(running);
	});

	it("leaves nothing reading, listening or timed once everyone has let go", async () => {
		const { reads, live, waits } = setup();
		const calls = [waits.begin(starting), waits.begin(starting)];
		const told = calls.map((call) => call.next(starting, Date.now() + 500));
		expect(live.watchers).toBe(1);
		await pass(500);
		expect(await Promise.all(told)).toEqual([starting, starting]);
		calls[0]?.end();
		expect(live.watchers).toBe(1);
		calls[1]?.end();
		await pass();
		expect(live.watchers).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
		await pass(10 * POLL_MS);
		expect(reads).toHaveLength(0);
	});
});
