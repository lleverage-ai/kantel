// Live usage for the compute pages' graphs: one hook that reads a sandbox's or a host's points every few seconds while
// the page is visible, asks only for what's newer than the newest it has, and keeps a window of them. Every graph reads
// through it, and every source reads through a `UsageRead`, so the sample data and the API differ only in that read.

import { useEffect, useRef, useState } from "react";
import { agoText, DAY, HOUR, MINUTE } from "../primitives/format.ts";
import { afterOnScreen } from "../primitives/page-shown.ts";
import type { UsagePoint, UsageRead, UsageSeries } from "./compute-model.ts";
import type { TimedLine } from "./parts.tsx";

/** How often the graphs read again: the hosts sample every 5 seconds. */
export const USAGE_POLL_MS = 5_000;

/** How much a sandbox's or host's page keeps: 10 minutes at 5 seconds. */
export const USAGE_KEEP_MS = 10 * 60_000;

/** How much a row's sparkline draws: 2 minutes. */
export const ROW_SPAN_MS = 2 * 60_000;

/** One measure of a series, as a graph draws it: its values in the span, and their times. */
export interface UsageLine {
	readonly values: readonly number[];
	readonly timed: TimedLine;
}

/**
 * `pick` of each of `series`'s points in the `spanMs` up to the newest, with their times, so a graph puts each where
 * its time is. A point `pick` has nothing for is left out. Three intervals without a reading break the line.
 */
export function lineOf(
	series: UsageSeries | undefined,
	pick: (point: UsagePoint) => number | undefined,
	spanMs: number,
): UsageLine {
	const points = series?.points ?? [];
	const from = (points.at(-1)?.at ?? 0) - spanMs;
	const values: number[] = [];
	const times: number[] = [];
	for (const point of points) {
		const value = pick(point);
		if (value === undefined || point.at < from) continue;
		values.push(value);
		times.push(point.at);
	}
	const gapMs = 3 * Math.max(series?.intervalMs ?? USAGE_POLL_MS, USAGE_POLL_MS);
	return { values, timed: { times, spanMs, gapMs } };
}

export type LiveUsage =
	/** Nothing to read: no live source, or it isn't running. */
	| { readonly status: "off" }
	| { readonly status: "loading" }
	| { readonly status: "ready"; readonly series: UsageSeries }
	/** A read failed: the last points stay, and the next read tries again. */
	| { readonly status: "error"; readonly error: unknown; readonly series?: UsageSeries };

/**
 * `next`'s points after `current`'s, each time once, and none older than `keepMs` before the newest: the window a
 * graph draws. The newest point sets the window, not this browser's clock, so a clock that's off doesn't empty it.
 */
export function mergeSeries(current: UsageSeries | undefined, next: UsageSeries, keepMs: number): UsageSeries {
	if (
		current !== undefined &&
		next.points.length === 0 &&
		next.intervalMs === current.intervalMs &&
		(next.memLimitBytes === undefined || next.memLimitBytes === current.memLimitBytes) &&
		(next.diskTotalBytes === undefined || next.diskTotalBytes === current.diskTotalBytes)
	) {
		const newest = current.points.at(-1)?.at;
		const oldest = current.points[0]?.at;
		if (newest === undefined || oldest === undefined || oldest > newest - keepMs) return current;
	}
	const byAt = new Map<number, UsagePoint>();
	for (const point of current?.points ?? []) byAt.set(point.at, point);
	for (const point of next.points) byAt.set(point.at, point);
	const points = [...byAt.values()].sort((a, b) => a.at - b.at);
	const newest = points.at(-1)?.at;
	const kept = newest === undefined ? points : points.filter((point) => point.at > newest - keepMs);
	return {
		intervalMs: next.intervalMs,
		...(next.memLimitBytes === undefined
			? current?.memLimitBytes === undefined
				? {}
				: { memLimitBytes: current.memLimitBytes }
			: { memLimitBytes: next.memLimitBytes }),
		...(next.diskTotalBytes === undefined
			? current?.diskTotalBytes === undefined
				? {}
				: { diskTotalBytes: current.diskTotalBytes }
			: { diskTotalBytes: next.diskTotalBytes }),
		points: kept,
	};
}

/** The series a graph draws, from a hook's state: the last points read, even after a failed read. */
export const seriesOf = (live: LiveUsage): UsageSeries | undefined =>
	live.status === "ready" || live.status === "error" ? live.series : undefined;

/**
 * How long until the next read, at `now` on the page's own clock: every graph on it reads at the same moments, so a
 * source can answer them all with one call. The clock starts as the page loads, so tabs don't all read together.
 */
export const untilNextRead = (pollMs: number, now = performance.now()): number => pollMs - (now % pollMs);

/**
 * `id`'s usage, read through `read` now and then every `pollMs` while the page is visible: the first read asks for the
 * last `keepMs`, each one after for what's newer than the newest point. A hidden tab reads nothing, nor does a graph
 * scrolled out of view (`shown` false), which keeps what it has; each reads at once when it's shown again if one is due.
 * `read` undefined (no live source, or nothing running) is `off`.
 */
export function useLiveUsage(
	read: UsageRead | undefined,
	id: string,
	{
		pollMs = USAGE_POLL_MS,
		keepMs = USAGE_KEEP_MS,
		shown = true,
		accountId,
	}: { pollMs?: number; keepMs?: number; shown?: boolean; accountId?: string } = {},
): LiveUsage {
	const [state, setState] = useState<LiveUsage>(read === undefined ? { status: "off" } : { status: "loading" });
	// The latest `read`, so a source rebuilt on every render doesn't start the loop again.
	const reader = useRef(read);
	reader.current = read;
	const on = read !== undefined;
	// What it has of which ID, kept while it's out of view.
	const kept = useRef<{ readonly id: string; readonly series: UsageSeries }>(undefined);

	useEffect(() => {
		if (!on) {
			setState({ status: "off" });
			return;
		}
		if (!shown) return;
		let stopped = false;
		let cancel: (() => void) | undefined;
		let series = kept.current?.id === id ? kept.current.series : undefined;
		let ready = series !== undefined;
		setState(series === undefined ? { status: "loading" } : { status: "ready", series });

		const tick = async () => {
			const current = reader.current;
			if (stopped || current === undefined) return;
			const since = series?.points.at(-1)?.at ?? Date.now() - keepMs;
			try {
				const next = await current(id, since, accountId);
				if (stopped) return;
				const merged = mergeSeries(series, next, keepMs);
				const changed = merged !== series;
				series = merged;
				if (changed || kept.current?.id !== id) kept.current = { id, series };
				if (!ready || changed) {
					ready = true;
					setState({ status: "ready", series });
				}
			} catch (error) {
				if (stopped) return;
				ready = false;
				setState(series === undefined ? { status: "error", error } : { status: "error", error, series });
			}
			if (!stopped) cancel = afterOnScreen(Date.now() + untilNextRead(pollMs), () => void tick());
		};

		cancel = afterOnScreen(0, () => void tick());
		return () => {
			stopped = true;
			cancel?.();
		};
	}, [on, id, pollMs, keepMs, shown, accountId]);

	return state;
}

/** When a series that has stopped had its last reading, "5m ago", and where the `USAGE_KEEP_MS` before it begin. */
export interface LastReading {
	readonly from: string;
	readonly at: string;
}

/** How long without a reading is stopped: a minute, or the three intervals that break its line where those are longer. */
const stoppedAfter = (series: UsageSeries): number => Math.max(MINUTE, 3 * series.intervalMs);

/** When `agoText(at, now)` next says something else. */
function nextAgeChange(at: number, now: number): number {
	const age = Math.max(0, now - at);
	const step = age < HOUR ? MINUTE : age < DAY ? HOUR : age < 7 * DAY ? DAY : 7 * DAY;
	return at + (Math.floor(age / step) + 1) * step;
}

/**
 * `series`'s last reading once its readings have stopped (`stoppedAfter`). Undefined while they come. `behind` is how
 * far the readings' clock is behind this one; `seenAt`, when given, bounds the reading's time by when this browser saw
 * it, so a host whose clock is ahead still becomes stale after `stoppedAfter`.
 */
export function lastReading(
	series: UsageSeries | undefined,
	behind: number,
	now: number,
	seenAt?: number,
): LastReading | undefined {
	const newest = series?.points.at(-1)?.at;
	if (series === undefined || newest === undefined) return undefined;
	const at = seenAt === undefined ? newest + behind : Math.min(newest + behind, seenAt);
	if (now - at < stoppedAfter(series)) return undefined;
	return { from: agoText(at - USAGE_KEEP_MS, now), at: agoText(at, now) };
}

/**
 * `lastReading` of a live series as the time moves: schedules one wakeup for when it becomes stale, and once stale
 * wakes only when its displayed age changes (once a minute under an hour, then slower), pausing while the tab is
 * hidden. Readings have their host's time, which may be minutes off: as newer ones come, the least any was behind this
 * browser's clock is taken for that, and a first reading from a host ahead of this browser is bounded by when it was
 * seen.
 */
export function useLastReading(series: UsageSeries | undefined): LastReading | undefined {
	const newest = series?.points.at(-1)?.at;
	const [tick, setTick] = useState(0);
	const now = Date.now();
	const seen = useRef<{ readonly newest: number | undefined; readonly at: number; readonly behind?: number }>({
		newest,
		at: now,
	});
	if (seen.current.newest !== newest) {
		const { newest: before, at, behind } = seen.current;
		const came =
			series !== undefined && newest !== undefined && before !== undefined && now - at <= stoppedAfter(series);
		// With none, it is another series, or none yet: what was learnt of the last one's clock goes.
		const least = came
			? Math.min(behind ?? Number.POSITIVE_INFINITY, now - newest)
			: newest === undefined
				? undefined
				: behind;
		seen.current = { newest, at: now, ...(least === undefined ? {} : { behind: least }) };
	}
	const behind = seen.current.behind ?? 0;
	const at = series === undefined || newest === undefined ? undefined : Math.min(newest + behind, seen.current.at);
	const staleAt = series === undefined || at === undefined ? undefined : at + stoppedAfter(series);
	const dueAt =
		staleAt === undefined || at === undefined
			? undefined
			: now < staleAt
				? staleAt
				: Math.min(nextAgeChange(at, now), nextAgeChange(at - USAGE_KEEP_MS, now));
	// `tick` re-arms if a browser timer wakes a millisecond early before `dueAt` advances.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `tick` intentionally re-arms early wakeups.
	useEffect(() => {
		if (dueAt === undefined) return;
		return afterOnScreen(dueAt, () => setTick((value) => value + 1));
	}, [dueAt, tick]);
	return lastReading(series, behind, now, seen.current.at);
}

const GB = 1024 ** 3;

/** Bytes as GB with one decimal under 10 and none above: "0.4", "3.2", "41". */
export function gbText(bytes: number): string {
	const gb = bytes / GB;
	return gb < 10 ? (Math.round(gb * 10) / 10).toString() : Math.round(gb).toLocaleString("en-GB");
}

/** "3.2 GB", or in MB where `total` (itself, when not known) is under a GB (an isolate's memory). */
export const usageText = (bytes: number, total = bytes): string =>
	total < GB ? `${Math.round(bytes / 1024 ** 2)} MB` : `${gbText(bytes)} GB`;

/** "2.0 of 7.8 GB", "12 of 256 MB": memory or disk in use of what there is, in `usageText`'s unit for that. */
export const ofGb = (used: number, total: number): string =>
	total < GB ? `${Math.round(used / 1024 ** 2)} of ${usageText(total)}` : `${gbText(used)} of ${usageText(total)}`;

/** GB as bytes, for a limit the source didn't send. */
export const gbBytes = (gb: number): number => gb * GB;
