// The stack object's compute timers: a request or host usage tick runs the telemetry export until it has been idle a
// while, then flushes what is queued and stops it. Duties run on the Durable Object alarm, never on a busy timer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDLE_MS, whileBusy } from "../src/exporting.ts";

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

	it("keeps the export going while ticks come with no request, and stops once ticks stop", () => {
		const { api, state } = fakeApi();
		const timers = whileBusy(api, () => Date.now());
		for (let elapsed = 0; elapsed < 3 * IDLE_MS; elapsed += 5000) {
			timers.touchUsage();
			vi.advanceTimersByTime(5000);
		}
		expect(state).toEqual({ exporting: true, flushes: 0 });
		// Ticks stop: it does too.
		vi.advanceTimersByTime(IDLE_MS + IDLE_MS / 5);
		expect(state).toEqual({ exporting: false, flushes: 1 });
	});
});
