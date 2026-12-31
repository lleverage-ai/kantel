/**
 * When telemetry is exported on the Worker: only while there is something to export, so it keeps no object awake.
 */
import type { ComputeApi } from "@kantel/compute";

/** How often telemetry is exported, while requests come. */
const TELEMETRY_INTERVAL_MS = 60_000;
/** How long after the last compute request the timers stop. */
export const IDLE_MS = 5 * 60_000;

/**
 * Runs the telemetry exporter's timer from a request or host usage tick until `IDLE_MS` after the last one, then
 * flushes what telemetry is queued so it never keeps the Durable Object awake on its own.
 */
export function whileBusy(
	api: Pick<ComputeApi, "exporter">,
	now: () => number,
): { touch(): void; touchUsage(): void; stop(): void } {
	let lastRequest = Number.NEGATIVE_INFINITY;
	let lastUsage = Number.NEGATIVE_INFINITY;
	let check: ReturnType<typeof setTimeout> | undefined;
	const idle = (since: number) => now() - since >= IDLE_MS;
	const stop = () => {
		if (check === undefined) return;
		clearTimeout(check);
		check = undefined;
		api.exporter.stop();
	};
	const watch = () => {
		check = setTimeout(() => {
			if (!idle(lastRequest) || !idle(lastUsage)) return watch();
			stop();
			api.exporter.flush().catch(() => undefined);
		}, IDLE_MS / 5);
	};
	const running = () => {
		api.exporter.start(TELEMETRY_INTERVAL_MS);
		if (check === undefined) watch();
	};
	return {
		touch() {
			lastRequest = now();
			running();
		},
		touchUsage() {
			lastUsage = now();
			running();
		},
		stop,
	};
}
