import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageRead, UsageSeries } from "./compute-model.ts";
import {
	gbText,
	type LastReading,
	lineOf,
	mergeSeries,
	ofGb,
	seriesOf,
	untilNextRead,
	usageText,
	useLastReading,
	useLiveUsage,
} from "./live-usage.ts";
import { linePoints, lineSegments } from "./parts.tsx";
import { STUB_INTERVAL_MS, stubUsage } from "./usage-stub.ts";

const series = (ats: readonly number[], extra: Partial<UsageSeries> = {}): UsageSeries => ({
	intervalMs: 5_000,
	points: ats.map((at) => ({ at, cpu: at / 100_000, memUsedBytes: at })),
	...extra,
});

describe("live usage", () => {
	it("reads every graph at the same moments, whenever each one's last read ended", () => {
		const nextAt = (now: number) => now + untilNextRead(5_000, now);
		expect([12_001, 13_500, 14_999].map(nextAt)).toEqual([15_000, 15_000, 15_000]);
		expect(nextAt(15_000)).toBe(20_000);
	});

	it("adds a read's new points after the ones it has, each once, oldest first", () => {
		const merged = mergeSeries(series([5_000, 10_000]), series([10_000, 15_000]), 60_000);
		expect(merged.points.map((point) => point.at)).toEqual([5_000, 10_000, 15_000]);
	});

	it("keeps only the window before the newest point, whatever this browser's clock says", () => {
		const merged = mergeSeries(series([0, 5_000, 10_000]), series([15_000, 20_000]), 10_000);
		expect(merged.points.map((point) => point.at)).toEqual([15_000, 20_000]);
	});

	it("keeps the limits from an earlier read when a later one leaves them out", () => {
		const first = series([5_000], { memLimitBytes: 8, diskTotalBytes: 9 });
		const merged = mergeSeries(first, series([10_000]), 60_000);
		expect(merged.memLimitBytes).toBe(8);
		expect(merged.diskTotalBytes).toBe(9);
		expect(mergeSeries(first, series([10_000], { memLimitBytes: 16 }), 60_000).memLimitBytes).toBe(16);
	});

	it("starts from nothing", () => {
		expect(mergeSeries(undefined, series([]), 60_000).points).toEqual([]);
	});

	it("keeps the same series object when a poll brings no new points and changes nothing else", () => {
		const current = series([5_000, 10_000], { memLimitBytes: 8, diskTotalBytes: 9 });
		expect(mergeSeries(current, series([]), 60_000)).toBe(current);
		expect(mergeSeries(current, series([], { memLimitBytes: 8, diskTotalBytes: 9 }), 60_000)).toBe(current);
		// A changed limit, interval, new point or shorter window still makes a new series.
		expect(mergeSeries(current, series([], { memLimitBytes: 16 }), 60_000)).not.toBe(current);
		expect(mergeSeries(current, series([], { intervalMs: 15_000 }), 60_000)).not.toBe(current);
		expect(mergeSeries(current, series([15_000]), 60_000)).not.toBe(current);
		expect(mergeSeries(current, series([]), 4_000).points.map((point) => point.at)).toEqual([10_000]);
	});

	it("says GB with a decimal under 10 and none above", () => {
		expect(gbText(0.4 * 1024 ** 3)).toBe("0.4");
		expect(gbText(3.25 * 1024 ** 3)).toBe("3.3");
		expect(gbText(141.2 * 1024 ** 3)).toBe("141");
		expect(gbText(1_210 * 1024 ** 3)).toBe("1,210");
	});

	it("says memory in MB where there is under a GB of it", () => {
		const mb = 1024 ** 2;
		expect(ofGb(12 * mb, 256 * mb)).toBe("12 of 256 MB");
		expect(ofGb(12 * mb, 2048 * mb)).toBe("0 of 2 GB");
		expect(usageText(12 * mb, 256 * mb)).toBe("12 MB");
		expect(usageText(512 * mb, 2048 * mb)).toBe("0.5 GB");
		expect(usageText(512 * mb)).toBe("512 MB");
	});
});

describe("the stub usage", () => {
	const options = { memLimitBytes: 8 * 1024 ** 3, diskTotalBytes: 100 * 1024 ** 3 };

	it("gives a point every 5 seconds after `since`, up to now", () => {
		const now = 1_000_000_000_000;
		const read = stubUsage("sbx_1", { ...options, since: now - 60_000, now });
		expect(read.intervalMs).toBe(STUB_INTERVAL_MS);
		expect(read.points).toHaveLength(12);
		expect(read.points.every((point) => point.at > now - 60_000 && point.at <= now)).toBe(true);
	});

	it("answers the same for the same id and time, so a read again only adds at the end", () => {
		const now = 1_000_000_000_000;
		const first = stubUsage("host_a", { ...options, since: now - 60_000, now });
		const again = stubUsage("host_a", { ...options, since: now - 30_000, now: now + 10_000 });
		const shared = again.points.filter((point) => point.at <= now);
		expect(shared).toEqual(first.points.filter((point) => point.at > now - 30_000));
		expect(again.points.at(-1)?.at).toBe(now + 10_000);
	});

	it("stays within what there is", () => {
		const now = 1_000_000_000_000;
		const read = stubUsage("busy", { ...options, since: now - 3_600_000, now, busy: 0.9 });
		for (const point of read.points) {
			expect(point.cpu).toBeGreaterThan(0);
			expect(point.cpu).toBeLessThanOrEqual(1);
			expect(point.memUsedBytes).toBeLessThan(options.memLimitBytes);
			expect(point.diskUsedBytes).toBeLessThanOrEqual(options.diskTotalBytes);
		}
	});
});

describe("a graph's line", () => {
	it("ends at the right edge when it has fewer values than slots, so it grows from the right", () => {
		const points = linePoints([0, 1], { width: 100, height: 11, slots: 11 });
		expect(points).toEqual([
			[90, 10],
			[100, 1],
		]);
	});

	it("spreads across the width without slots", () => {
		expect(linePoints([0, 0.5, 1], { width: 100, height: 11 }).map(([x]) => x)).toEqual([0, 50, 100]);
	});

	it("puts live readings where their times are, the newest at the right, whatever their cadence", () => {
		// An older host's fallback: a reading every 15 seconds, though it says 60.
		const newest = 1_000_000_000_000;
		const points = Array.from({ length: 60 }, (_, index) => ({
			at: newest - (59 - index) * 15_000,
			cpu: 0.5,
			memUsedBytes: 0,
		}));
		const line = lineOf({ intervalMs: 60_000, points }, (point) => point.cpu, 600_000);
		// 10 minutes of them, not the last 10 because 60-second slots fit 10.
		expect(line.values).toHaveLength(41);
		const [segment] = lineSegments(line.values, { width: 600, height: 11, timed: line.timed });
		expect(segment?.map(([x]) => x)).toEqual(Array.from({ length: 41 }, (_, index) => index * 15));
	});

	it("breaks the line where readings are missing", () => {
		const times = [0, 5_000, 10_000, 60_000, 65_000, 120_000];
		const segments = lineSegments([0, 0, 0, 1, 1, 1], {
			width: 120,
			height: 11,
			timed: { times, spanMs: 120_000, gapMs: 15_000 },
		});
		expect(segments.map((segment) => segment.map(([x]) => x))).toEqual([
			[0, 5, 10],
			[60, 65],
			[119, 120],
		]);
	});

	it("leaves out readings older than its span before the newest", () => {
		const times = [0, 50_000, 100_000, 110_000, 120_000];
		const line = lineOf(
			{ intervalMs: 5_000, points: times.map((at) => ({ at, cpu: 0, memUsedBytes: 0 })) },
			(point) => point.cpu,
			30_000,
		);
		expect(line.timed.times).toEqual([100_000, 110_000, 120_000]);
	});

	it("draws against a limit and never past it", () => {
		const [half, over] = linePoints([4, 12], { width: 10, height: 11, max: 8 });
		expect(half?.[1]).toBeCloseTo(5.5);
		expect(over?.[1]).toBe(1);
	});
});

function LiveUsageProbe({
	read,
	onRender,
}: {
	read: UsageRead;
	onRender?: (state: ReturnType<typeof useLiveUsage>) => void;
}) {
	const state = useLiveUsage(read, "sbx_1", { pollMs: 5_000 });
	onRender?.(state);
	return null;
}

function LastReadingProbe({ read, onRender }: { read: UsageRead; onRender: (last: LastReading | undefined) => void }) {
	onRender(useLastReading(seriesOf(useLiveUsage(read, "sbx_1"))));
	return null;
}

describe("useLiveUsage", () => {
	const listens = { addEventListener: () => {}, removeEventListener: () => {} };
	const told = new Set<() => void>();
	const page = {
		...listens,
		nodeType: 9,
		activeElement: null,
		visibilityState: "visible",
		addEventListener: (type: string, changed: () => void) => type === "visibilitychange" && told.add(changed),
		removeEventListener: (_: string, changed: () => void) => told.delete(changed),
	};
	const show = (visibilityState: string) =>
		act(async () => {
			page.visibilityState = visibilityState;
			for (const changed of [...told]) changed();
		});
	beforeEach(() => {
		page.visibilityState = "visible";
		told.clear();
		vi.useFakeTimers();
		vi.stubGlobal("document", page);
		vi.stubGlobal("window", { ...listens, document: page, HTMLIFrameElement: class {} });
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it("pauses while hidden and reads at once on return when due", async () => {
		const read = vi.fn<UsageRead>(async () => series([Date.now()]));
		const root = createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: page } as unknown as Element);
		await act(async () => root.render(createElement(LiveUsageProbe, { read })));
		expect(read).toHaveBeenCalledTimes(1);

		await show("hidden");
		expect(vi.getTimerCount()).toBe(0);
		await act(async () => vi.advanceTimersByTimeAsync(30_000));
		expect(read).toHaveBeenCalledTimes(1);

		await show("visible");
		expect(read).toHaveBeenCalledTimes(2);
		await act(async () => root.unmount());
		expect(told.size).toBe(0);
	});

	it("doesn't render again on a poll with no new points, and still clears an error on one", async () => {
		let renders = 0;
		let last: ReturnType<typeof useLiveUsage> | undefined;
		const onRender = (state: ReturnType<typeof useLiveUsage>) => {
			renders += 1;
			last = state;
		};
		let answer: () => Promise<UsageSeries> = async () => series([10_000]);
		const read = vi.fn<UsageRead>(() => answer());
		const root = createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: page } as unknown as Element);
		await act(async () => root.render(createElement(LiveUsageProbe, { read, onRender })));
		expect(last?.status).toBe("ready");
		const afterFirst = renders;

		// Repeated empty polls change nothing: no extra renders.
		answer = async () => series([]);
		for (let poll = 0; poll < 4; poll += 1) {
			await act(async () => vi.advanceTimersByTimeAsync(5_000));
		}
		expect(read).toHaveBeenCalledTimes(5);
		expect(renders).toBe(afterFirst);

		// A new point renders once.
		answer = async () => series([15_000]);
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(renders).toBe(afterFirst + 1);
		expect(last?.status === "ready" && last.series.points.map((point) => point.at)).toEqual([10_000, 15_000]);

		// A failed read surfaces the error, and an empty recovery poll returns to ready.
		answer = async () => Promise.reject(new Error("down"));
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(last?.status).toBe("error");
		answer = async () => series([]);
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(last?.status).toBe("ready");

		await act(async () => root.unmount());
	});

	describe("says when the last reading was once they stop", () => {
		/** A graph whose host's clock is `behind`: `stop` ends its readings, and `last` is what it says of them. */
		async function graph({ behind = 0, stoppedFor }: { behind?: number; stoppedFor?: number } = {}) {
			let last: LastReading | undefined;
			let newest = stoppedFor === undefined ? undefined : Date.now() - stoppedFor;
			let fails = false;
			const read: UsageRead = async (_id, since) => {
				if (fails) throw new Error("down");
				const at = (newest ?? Date.now()) - behind;
				return series(at > since ? [at] : []);
			};
			const onRender = (said: LastReading | undefined) => {
				last = said;
				renders += 1;
			};
			let renders = 0;
			const root = createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: page } as unknown as Element);
			await act(async () => root.render(createElement(LastReadingProbe, { read, onRender })));
			return {
				last: () => last,
				renders: () => renders,
				stop: () => {
					newest = Date.now();
				},
				fail: () => {
					fails = true;
				},
				pass: (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms)),
				close: () => act(async () => root.unmount()),
			};
		}

		it.each(["stop", "fail"] as const)("as empty reads (stop) or failed ones (fail) go by: %s", async (how) => {
			const live = await graph();
			await live.pass(60_000);
			expect(live.last()).toBeUndefined();
			live[how]();
			await live.pass(50_000);
			expect(live.last()).toBeUndefined();
			await live.pass(5 * 60_000);
			expect(live.last()).toEqual({ from: "15m ago", at: "5m ago" });
			await live.close();
		});

		it("at once, where they stopped before the page opened", async () => {
			const live = await graph({ stoppedFor: 5 * 60_000 });
			expect(live.last()?.at).toBe("5m ago");
			await live.pass(60_000);
			expect(live.last()?.at).toBe("6m ago");
			await live.close();
		});

		it("not for a host whose clock is behind, until they do stop, and then by this browser's clock", async () => {
			const live = await graph({ behind: 3 * 60_000 });
			await live.pass(60_000);
			expect(live.last()).toBeUndefined();
			live.stop();
			await live.pass(2 * 60_000 + 10_000);
			expect(live.last()?.at).toBe("2m ago");
			await live.close();
		});

		it.each([0, 10_000])("as the page is back, where they stopped while it was hidden %i ms in", async (shownFor) => {
			const live = await graph();
			await live.pass(shownFor);
			await show("hidden");
			await live.pass(60_000);
			live.stop();
			await live.pass(10 * 60_000);
			await show("visible");
			expect(live.last()?.at).toBe("10m ago");
			await live.pass(60_000);
			expect(live.last()?.at).toBe("11m ago");
			await live.close();
		});

		it("becomes stale by browser time when a host's clock is ahead and stops after its first reading", async () => {
			const live = await graph({ behind: -10 * 60_000 });
			expect(live.last()).toBeUndefined();
			live.stop();
			await live.pass(50_000);
			expect(live.last()).toBeUndefined();
			await live.pass(10_000);
			expect(live.last()).toEqual({ from: "11m ago", at: "1m ago" });
			await live.pass(4 * 60_000);
			expect(live.last()).toEqual({ from: "15m ago", at: "5m ago" });
			await live.close();
		});

		it("does not re-render on a 5-second clock while live or stopped, waking only when the label changes", async () => {
			const live = await graph();
			const beforeLive = live.renders();
			// 5 minutes of live 5-second readings: 60 data updates, 0 extra clock ticks from useLastReading.
			for (let i = 0; i < 60; i += 1) await live.pass(5_000);
			const liveRenders = live.renders() - beforeLive;
			expect(liveRenders).toBe(60);

			live.stop();
			const beforeStopped = live.renders();
			// 5 minutes with no new readings: renders only at 1m, 2m, 3m, 4m, 5m (not every 5s).
			for (let i = 0; i < 60; i += 1) await live.pass(5_000);
			const stoppedRenders = live.renders() - beforeStopped;
			expect(stoppedRenders).toBe(5);
			expect(live.last()).toEqual({ from: "15m ago", at: "5m ago" });
			await live.close();
		});

		it("updates immediately on tab return when readings stopped before the tab was hidden", async () => {
			const live = await graph();
			live.stop();
			await live.pass(10_000);
			expect(live.last()).toBeUndefined();
			await show("hidden");
			expect(vi.getTimerCount()).toBe(0);
			await live.pass(10 * 60_000);
			await show("visible");
			expect(live.last()?.at).toBe("10m ago");
			await live.close();
		});
	});
});
