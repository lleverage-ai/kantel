// The stack object's compute timers: a request runs the telemetry export, and the sweep where no host keeps one going,
// until it has been idle a while; a host's usage tick keeps only the export going, as the metrics are fed from the ticks.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDLE_MS, whileBusy } from "../src/compute.ts";

function fakeApi() {
	const state = { exporting: false, flushes: 0 };
	const api = {
		exporter: {
			start: () => {
				state.exporting = true;
			},
			stop: () => {
				state.exporting = false;
			},
			flush: async () => {
				state.flushes += 1;
			},
		},
	} as unknown as Parameters<typeof whileBusy>[0];
	return { api, state };
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("whileBusy", () => {
	it("stops the export after a request once idle, and flushes what's queued", () => {
		const { api, state } = fakeApi();
		const timers = whileBusy(api, () => Date.now());
		timers.touch();
		expect(state.exporting).toBe(true);
		vi.advanceTimersByTime(IDLE_MS + IDLE_MS / 5);
		expect(state).toEqual({ exporting: false, flushes: 1 });
	});

	it("keeps the export going while ticks come, with no request, and not the sweep", () => {
		const { api, state } = fakeApi();
		let sweeps = 0;
		const timers = whileBusy(api, () => Date.now(), { sweep: () => void sweeps++, sweepIntervalMs: 10_000 });
		for (let elapsed = 0; elapsed < 3 * IDLE_MS; elapsed += 5000) {
			timers.touchUsage();
			vi.advanceTimersByTime(5000);
		}
		expect(state).toEqual({ exporting: true, flushes: 0 });
		expect(sweeps).toBe(0);
		// Ticks stop: it does too.
		vi.advanceTimersByTime(IDLE_MS + IDLE_MS / 5);
		expect(state).toEqual({ exporting: false, flushes: 1 });
	});

	it("runs the sweep timer while requests come, and stops it on idle", () => {
		const { api } = fakeApi();
		let sweeps = 0;
		const timers = whileBusy(api, () => Date.now(), {
			sweep: () => {
				sweeps += 1;
			},
			sweepIntervalMs: 10_000,
		});
		timers.touch();
		expect(sweeps).toBe(0);
		vi.advanceTimersByTime(25_000);
		expect(sweeps).toBe(2);
		vi.advanceTimersByTime(IDLE_MS + IDLE_MS / 5);
		const afterIdle = sweeps;
		// Once idle, no more sweeps run until another request arrives.
		vi.advanceTimersByTime(60_000);
		expect(sweeps).toBe(afterIdle);
	});
});
