import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followRunners, MOVING_READ_MS, QUIET_READ_MS } from "./live-runners.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const READ_TAKES_MS = 200;

/** A page over a feed the test drives: when it read, in ms from its first read's end. */
function page({ feed = true, starting = () => false }: { feed?: boolean; starting?: () => boolean } = {}) {
	const reads: number[] = [];
	const start = Date.now();
	let changed = () => {};
	const unwatch = vi.fn();
	const read = () => {
		reads.push(Date.now() - start);
		following.began();
		setTimeout(() => following.ended(starting()), READ_TAKES_MS);
	};
	const following = followRunners(
		{
			watch: (_accountId, tell) => {
				changed = () => tell("sbx_1");
				return unwatch;
			},
			following: () => feed,
		},
		"acc_1",
		read,
	);
	following.ended(starting());
	return { reads, following, unwatch, changed: () => changed() };
}

describe("when the Runners page reads again", () => {
	it("is each minute with nothing changing, and as often as ever with no feed to say so", () => {
		const [followed, alone] = [page(), page({ feed: false })];
		vi.advanceTimersByTime(10 * 60_000);
		expect(followed.reads).toHaveLength(9);
		expect(alone.reads).toHaveLength(58);
	});

	it("is at once for a change a while after the last read, and never within ten seconds of it", () => {
		const { reads, changed } = page();
		vi.advanceTimersByTime(30_000);
		changed();
		vi.advanceTimersByTime(READ_TAKES_MS + 1_000);
		expect(reads).toEqual([30_000]);
		// A burst of them, and one more as that read is under way, which it may not have.
		for (let at = 0; at < 20; at++) changed();
		vi.advanceTimersByTime(MOVING_READ_MS - 1_000);
		changed();
		vi.advanceTimersByTime(QUIET_READ_MS - 1);
		const [second, third] = [30_000 + READ_TAKES_MS + MOVING_READ_MS, 30_000 + 2 * (READ_TAKES_MS + MOVING_READ_MS)];
		expect(reads).toEqual([30_000, second, third]);
	});

	it("stays every ten seconds while a runner starts, as taking its job changes no sandbox", () => {
		let starting = true;
		const { reads } = page({ starting: () => starting });
		vi.advanceTimersByTime(3 * (MOVING_READ_MS + READ_TAKES_MS));
		expect(reads).toHaveLength(3);
		starting = false;
		vi.advanceTimersByTime(MOVING_READ_MS + READ_TAKES_MS + QUIET_READ_MS - 1);
		expect(reads).toHaveLength(4);
	});

	it("is as the page is seen again, but not over a read under way, and never once stopped", () => {
		const { reads, following, unwatch, changed } = page();
		vi.advanceTimersByTime(5_000);
		following.seen();
		following.seen();
		expect(reads).toEqual([5_000]);
		vi.advanceTimersByTime(READ_TAKES_MS);
		changed();
		following.stop();
		vi.advanceTimersByTime(QUIET_READ_MS * 2);
		expect(reads).toHaveLength(1);
		expect(unwatch).toHaveBeenCalledOnce();
	});
});
