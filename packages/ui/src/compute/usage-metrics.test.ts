import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOUR, MINUTE } from "../primitives/format.ts";
import type { Sandbox, SandboxesSource, UsageSeries } from "./compute-model.ts";
import { API_SERVER, SCRATCH } from "./fixtures.ts";
import {
	chartSegments,
	historyRead,
	latestOf,
	measuredIn,
	type ProcessesRead,
	ProcessesSection,
	ProcessTable,
	peakMemoryOf,
	peakOf,
	percentText,
	shareAt,
	ticksOf,
	UsageSparkline,
	usePolled,
} from "./usage-metrics.tsx";
import { stubUsage } from "./usage-stub.ts";

const GB = 1024 ** 3;

const series = (points: UsageSeries["points"], extra: Partial<UsageSeries> = {}): UsageSeries => ({
	intervalMs: 5_000,
	memLimitBytes: 4 * GB,
	points,
	...extra,
});

describe("a sandbox's metrics", () => {
	it("reads each metric as a share of what it has, and leaves out what isn't measured", () => {
		const point = { at: 0, cpu: 0.25, memUsedBytes: GB, diskUsedBytes: 5 * GB, ioPressure: 0.1 };
		const full = series([point], { diskTotalBytes: 20 * GB });
		expect(shareAt("cpu", point, full)).toBe(0.25);
		expect(shareAt("memory", point, full)).toBe(0.25);
		expect(shareAt("disk", point, full)).toBe(0.25);
		expect(shareAt("io", point, full)).toBe(0.1);
		// An older host: CPU and memory, no disk size and no IO.
		const old = series([{ at: 0, cpu: 0.5, memUsedBytes: GB }]);
		expect(shareAt("disk", { at: 0, cpu: 0.5, memUsedBytes: GB }, old)).toBeUndefined();
		expect([...measuredIn(old)].sort()).toEqual(["cpu", "memory"]);
		expect([...measuredIn(full)].sort()).toEqual(["cpu", "disk", "io", "memory"]);
		expect(measuredIn(undefined).size).toBe(0);
	});

	it("keeps each metric's newest reading and its peak", () => {
		const read = series([
			{ at: 0, cpu: 0.9, memUsedBytes: GB, ioPressure: 0.2 },
			{ at: 5_000, cpu: 0.1, memUsedBytes: 2 * GB },
		]);
		const latest = latestOf(read);
		expect(latest.cpu?.share).toBe(0.1);
		expect(latest.memory?.share).toBe(0.5);
		// The newest point has no IO reading, so the one before it is the newest IO.
		expect(latest.io?.point.at).toBe(0);
		expect(peakOf("cpu", read)).toBe(0.9);
		expect(peakMemoryOf(read)).toBe(2 * GB);
		// A mean's peak is its interval's highest reading, not the mean.
		const means = series([
			{ at: 0, cpu: 0.2, cpuMax: 1, memUsedBytes: GB, memMaxBytes: 3 * GB },
			{ at: 300_000, cpu: 0.3, memUsedBytes: 2 * GB },
		]);
		expect(peakOf("cpu", means)).toBe(1);
		expect(peakOf("memory", means)).toBe(0.75);
		expect(peakMemoryOf(means)).toBe(3 * GB);
		expect(latestOf(means).memory?.share).toBe(0.5);
		expect(percentText(0.004)).toBe("<1%");
		expect(percentText(0)).toBe("0%");
		expect(percentText(0.456)).toBe("46%");
	});

	it("breaks the chart's line where readings stop, and keeps a lone reading visible", () => {
		const read = series([
			{ at: 0, cpu: 0.5, memUsedBytes: 0 },
			{ at: 5_000, cpu: 0.5, memUsedBytes: 0 },
			// A minute with none.
			{ at: 65_000, cpu: 1, memUsedBytes: 0 },
		]);
		const segments = chartSegments(read, "cpu", 0, 100_000);
		expect(segments).toHaveLength(2);
		expect(segments[0]).toHaveLength(2);
		// The lone point is drawn as a short stroke, not dropped.
		expect(segments[1]).toHaveLength(2);
		expect(segments[1]?.[1]?.[1]).toBe(0);
	});

	it("marks an hour every 10 minutes and a week each midnight", () => {
		const to = new Date(2026, 10, 5, 14, 37).getTime();
		const hour = ticksOf("1h", to - HOUR, to);
		expect(hour).toHaveLength(6);
		for (const at of hour) expect(new Date(at).getMinutes() % 10).toBe(0);
		const week = ticksOf("1w", to - 7 * 24 * HOUR, to);
		expect(week).toHaveLength(7);
		for (const at of week) expect(new Date(at).getHours()).toBe(0);
	});

	it("says what each line is in its accessible name, and that a click opens the dialog", () => {
		const read = stubUsage("sbx_test", {
			since: 0,
			now: 10 * MINUTE,
			memLimitBytes: 4 * GB,
			diskTotalBytes: 20 * GB,
			io: true,
		});
		const html = renderToStaticMarkup(createElement(UsageSparkline, { name: "api", series: read, onOpen: () => {} }));
		expect(html).toMatch(/aria-label="Metrics of api: CPU \d+%, Memory \d+%, Disk \d+%, IO (<1|\d+)%"/);
		expect(html).toContain('aria-haspopup="dialog"');
		const stopped = renderToStaticMarkup(
			createElement(UsageSparkline, { name: "api", series: undefined, running: false }),
		);
		expect(stopped).toContain("Metrics of api: not running");
	});

	it("lists processes by their command line, CPU and memory in MB", () => {
		const html = renderToStaticMarkup(
			createElement(ProcessTable, {
				processes: [{ pid: 1, command: "node server.js", cpuPercent: 12.345, memoryBytes: 300 * 1024 ** 2 }],
			}),
		);
		expect(html).toContain("node server.js");
		expect(html).toContain(">12.3<");
		expect(html).toContain(">300<");
	});

	it("says why it has no processes to list: stopped, an isolate, or a host or guest agent that can't list them", () => {
		const reload = () => undefined;
		const running = API_SERVER;
		const isolate = SCRATCH;
		expect([running.kind, running.state, isolate.kind, isolate.state]).toEqual([
			"microvm",
			"running",
			"isolate",
			"running",
		]);
		const stopped = { ...running, state: "stopped" as const };
		const html = (sandbox: Sandbox, listed: boolean, read: ProcessesRead) =>
			renderToStaticMarkup(createElement(ProcessesSection, { sandbox, listed, read }));
		const rows = [{ pid: 812, command: "yes", cpuPercent: 99.5, memoryBytes: 1024 ** 2 }];
		const ready = { status: "ready", value: rows, reload } as const;

		expect(html(stopped, true, ready)).toContain("It isn&#x27;t running, so it has no processes.");
		const isolated = html(isolate, false, { status: "loading", reload });
		expect(isolated).toContain("Not listed for an isolate");
		expect(isolated).not.toContain("can&#x27;t list");
		// No read in the source, or one that answered that this sandbox's host or guest agent can't list them.
		const unlisted = "This sandbox&#x27;s host can&#x27;t list its processes yet.";
		expect(html(running, false, { status: "loading", reload })).toContain(unlisted);
		const older = html(running, true, { status: "ready", value: null, reload });
		expect(older).toContain(unlisted);
		expect(older).not.toContain("Read the processes again");
		// While it reads, if it fails before any answer, with none, and with some.
		expect(html(running, true, { status: "loading", reload })).toContain('aria-busy="true"');
		expect(html(running, true, { status: "error", error: new Error("The host went away"), reload })).toContain(
			"The host went away",
		);
		expect(html(running, true, { status: "ready", value: [], reload })).toContain("No processes");
		const listed = html(running, true, ready);
		expect(listed).toContain(">yes<");
		expect(listed).toContain(">99.5<");
		expect(listed).toContain("Read the processes again");
		// A failed read again keeps the last answer.
		expect(html(running, true, { status: "error", error: new Error("gone"), value: rows, reload })).toContain(">yes<");
	});
});

/** Something read as the dialog's parts are, `null` its last answer. */
function Polls(props: {
	load: (last: number | null | undefined) => Promise<number | null>;
	pollMs: number | undefined;
}) {
	usePolled(props.load, "sbx", props.pollMs, (value) => value === null);
	return null;
}

describe("what the open dialog asks for", () => {
	const at = (...times: number[]) => series(times.map((time) => ({ at: time, cpu: 0.1, memUsedBytes: GB })));

	it("reads an hour whole once, then what is newer, and a day whole each time", async () => {
		const now = Date.now();
		const history = vi.fn(async () => at(now - 2_000, now - 1_000));
		const live = vi.fn(async () => at(now));
		const source = { usageHistory: history, usageSeries: live } as unknown as SandboxesSource;
		const hour = historyRead(source, API_SERVER, "1h");
		const first = await hour?.(undefined);
		expect((await hour?.(first))?.points.map((point) => point.at)).toEqual([now - 2_000, now - 1_000, now]);
		expect(history).toHaveBeenCalledTimes(1);
		expect(live).toHaveBeenCalledWith(API_SERVER.id, now - 1_000, API_SERVER.accountId);
		await historyRead(source, API_SERVER, "24h")?.(first);
		expect(history).toHaveBeenCalledTimes(2);
		// Nothing read yet, or a source with no live read: whole again.
		await hour?.(at());
		await historyRead({ usageHistory: history } as unknown as SandboxesSource, API_SERVER, "1h")?.(first);
		expect(history).toHaveBeenCalledTimes(4);
		expect(live).toHaveBeenCalledTimes(1);
	});

	it("lets go of what has left the hour, though nothing newer came", async () => {
		const now = Date.now();
		const source = { usageSeries: async () => at() } as unknown as SandboxesSource;
		const kept = await historyRead(source, API_SERVER, "1h")?.(at(now - HOUR - 1_000, now - HOUR / 2));
		expect(kept?.points.map((point) => point.at)).toEqual([now - HOUR / 2]);
	});

	describe("again", () => {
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
		/** How many reads there are in a minute of a dialog's. */
		const inAMinute = async (pollMs: number | undefined, answers: (number | null)[]) => {
			const given: unknown[] = [];
			const load = async (last: number | null | undefined) => {
				given.push(last);
				return answers[Math.min(given.length, answers.length) - 1] ?? null;
			};
			const root = createRoot({
				...listens,
				nodeType: 1,
				tagName: "DIV",
				ownerDocument: page,
			} as unknown as Element);
			await act(async () => root.render(createElement(Polls, { load, pollMs })));
			await act(async () => vi.advanceTimersByTimeAsync(59_000));
			await act(async () => root.unmount());
			return given;
		};

		it("reads on, given the last answer, until one is the last", async () => {
			expect(await inAMinute(10_000, [1, 2, 3])).toEqual([undefined, 1, 2, 3, 3, 3]);
			expect(await inAMinute(10_000, [1, null])).toEqual([undefined, 1]);
		});

		it("reads once of a sandbox that has nothing more to come", async () => {
			expect(await inAMinute(undefined, [1])).toEqual([undefined]);
		});

		it("stops its timer while the tab is hidden, and reads at once on return if one came due", async () => {
			const load = vi.fn(async (last: number | null | undefined) => (last ?? 0) + 1);
			const root = createRoot({
				...listens,
				nodeType: 1,
				tagName: "DIV",
				ownerDocument: page,
			} as unknown as Element);
			await act(async () => root.render(createElement(Polls, { load, pollMs: 60_000 })));
			expect(load).toHaveBeenCalledTimes(1);

			await show("hidden");
			expect(vi.getTimerCount()).toBe(0);
			await act(async () => vi.advanceTimersByTimeAsync(180_000));
			expect(load).toHaveBeenCalledTimes(1);

			await show("visible");
			expect(load).toHaveBeenCalledTimes(2);
			await act(async () => root.unmount());
			expect(told.size).toBe(0);
		});
	});
});
