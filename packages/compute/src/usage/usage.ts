/**
 * What hosts and sandboxes use: hosts' usage ticks taken into series in this process's memory (`usage-series.ts`), their
 * 5-minute means and peaks kept in sandboxes' records, each tick claimed so one replica exports it, and what running
 * costs. The usage routes, and what the views and the metrics export ask of it.
 *
 * This module puts usage together from its parts: `usage-ticks.ts` (hosts' ticks, taken once each and in order),
 * `usage-oom.ts` (the OOM kills they count), `usage-fallback.ts` (a reading of a sandbox whose host sends none),
 * `usage-rollups.ts` (5-minute means into the store), `usage-readings.ts` (the routes and what the views show),
 * `usage-export.ts` (the metrics export's) and `usage-arithmetic.ts` (means, peaks and rates).
 */
import type { SandboxBackend } from "../backend.ts";
import type { Events } from "../events.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { ComputeStore } from "../store.ts";
import type { GatewayWork } from "../work.ts";
import type { RateTable } from "./usage-arithmetic.ts";
import { createUsageExport, type UsageExport } from "./usage-export.ts";
import { createUsageFallback } from "./usage-fallback.ts";
import { createOOMKills } from "./usage-oom.ts";
import { type ComputeLimits, createUsageReadings, type UsageReadings } from "./usage-readings.ts";
import { createUsageRollups, type UsageRollups } from "./usage-rollups.ts";
import { createUsageSeries } from "./usage-series.ts";
import { createUsageTicks, type UsageTicks } from "./usage-ticks.ts";

export {
	FALLBACK_INTERVAL_MS,
	HOURLY_SAMPLES,
	hourlyRate,
	keptSamples,
	MAX_SAMPLES,
	type RateTable,
	round,
	runningMs,
	spanMean,
} from "./usage-arithmetic.ts";
export { FALLBACK_READ_GAP_MS } from "./usage-fallback.ts";
export type { ComputeLimits, UsageHandlers } from "./usage-readings.ts";
export { ROLLUPS_WAITING_MAX, type WaitingSummaries } from "./usage-rollups.ts";
export { MAX_HELD_USAGE } from "./usage-ticks.ts";

export interface UsageOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly rates: RateTable;
	readonly limits: ComputeLimits;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing">;
	readonly records: Pick<SandboxRecords, "mustGetSandbox" | "patchSandbox">;
	readonly access: Pick<SandboxAccess, "mayUse" | "readableOf" | "sandboxFor">;
	readonly emit: Events["emit"];
	readonly hosts: Pick<HostRegistry, "accountHostFor" | "ensureHosts" | "hostFor" | "requireAccountHosts">;
}

export interface Usage
	extends UsageReadings,
		UsageExport,
		Pick<UsageRollups, "waitingSummaries">,
		Pick<UsageTicks, "catchUpUsage" | "recordUsage"> {}

export function createUsage(options: UsageOptions): Usage {
	const { store, backend, now, rates, limits, work, records, access, emit, hosts } = options;

	// Usage: what hosts report every tick (`recordUsage`), kept in `sandboxSeries` and `hostSeries` (usage-series.ts).
	// A sandbox's 5-minute means go into its record's `samples`, which its sparkline and `points` are read from.

	/** Each sandbox's readings, and each host's, as they came (`recordUsage`); in this process's memory. */
	const sandboxSeries = createUsageSeries();
	const hostSeries = createUsageSeries();

	const rollups = createUsageRollups({ store, records });
	const oomKills = createOOMKills({ store, emit });
	const ticks = createUsageTicks({ store, backend, now, work, sandboxSeries, hostSeries, rollups, oomKills });
	const fallback = createUsageFallback({ backend, now, sandboxSeries, rollups, ticks });
	const readings = createUsageReadings({
		store,
		now,
		rates,
		limits,
		work,
		records,
		access,
		hosts,
		sandboxSeries,
		hostSeries,
		rollups,
		ticks,
		fallback,
	});
	const exported = createUsageExport({ store, now, work, sandboxSeries, ticks, fallback });
	const { waitingSummaries } = rollups;
	const { catchUpUsage, recordUsage } = ticks;

	return { ...readings, ...exported, waitingSummaries, catchUpUsage, recordUsage };
}
