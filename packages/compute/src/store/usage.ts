/**
 * What sandboxes use: their readings and runs as they are kept, and which gateway exports a host's tick
 * (`UsageStore`), in memory here and in SQL in `usage-sql.ts`.
 */
import type { Collection } from "./collection.ts";
import { type MemoryTable, memoryTable, removeSome } from "./memory.ts";
import { PLACED_SANDBOX_STATES, type StoredSandbox } from "./sandboxes.ts";

/** Compact per-sandbox summary kept on `StoredSandbox` so list/get views render sparklines without loading full samples. */
export interface StoredSampleSummary {
	readonly cpuWeighted: number;
	readonly weightMs: number;
	readonly recent: readonly { readonly at: number; readonly cpu: number; readonly memoryMb: number }[];
	readonly lastAt: number;
	/** The `revision` of the samples it is of (`StoredSandboxSamples`). */
	readonly revision?: number;
}

/** A sandbox's full kept metric samples, stored in its own record (`kind = 'sandboxSamples'`, keyed by sandbox ID). */
export interface StoredSandboxSamples {
	readonly id: string;
	readonly accountId: string;
	readonly samples: readonly StoredSample[];
	/** One more each time `samples` is written, so summaries of them are kept in order. Absent from an older record. */
	readonly revision?: number;
}

/** Lightweight projection of a host's placed sandbox for 5 s usage tick ingestion (`listHostSandboxesForUsage`). */
export interface HostSandboxUsageInfo {
	readonly id: string;
	readonly oomKills?: StoredSandbox["oomKills"];
}

/** Lightweight projection of a sandbox for OTLP usage export (`listUsageExportSandboxes`). */
export type UsageExportSandbox = Pick<
	StoredSandbox,
	"id" | "accountId" | "state" | "type" | "hostId" | "resources" | "runs" | "startedAt"
>;

/** A period a sandbox ran: from a start or resume to a stop, pause, error or delete. */
export interface RunPeriod {
	readonly from: number;
	readonly to?: number;
	/**
	 * What an hour of it cost, where that isn't the sandbox's rate now: an upgraded sandbox's isolate run, priced as the
	 * isolate it was. Absent: the sandbox's rate.
	 */
	readonly ratePerHour?: number;
}

/** A CPU and memory reading of a running sandbox. */
export interface StoredSample {
	readonly at: number;
	readonly cpu: number;
	readonly memoryMb: number;
	/**
	 * The highest reading of its span, where it is a mean: CPU 0 to 1, memory in MiB. Absent on a single reading and on a
	 * mean kept before peaks were, whose highest is taken as its mean.
	 */
	readonly cpuMax?: number;
	readonly memoryMbMax?: number;
	/**
	 * A 5-minute mean's (what hosts' ticks are kept as, `at` its start): how many readings it is the mean of. Absent on a
	 * single reading, as samples were kept before hosts sent ticks.
	 */
	readonly readings?: number;
	/**
	 * A mean of 5-minute means folded together once they are a day old (`keptSamples`): the time from `at` it covers,
	 * up to an hour. Absent on a 5-minute mean (it covers `ROLLUP_MS`) and a single reading.
	 */
	readonly spanMs?: number;
	/** The sandbox's own disk in use, in MiB, from a host that sends it; absent from one that doesn't. */
	readonly diskMb?: number;
	/** IO pressure, 0 to 1, from a guest with the figures. */
	readonly io?: number;
	/**
	 * Of `readings`, how many had a disk figure and how many IO pressure, where not all of them did (a guest that
	 * didn't answer in time, one restored from an older snapshot): `diskMb` and `io` are the means of those alone.
	 */
	readonly diskReadings?: number;
	readonly ioReadings?: number;
}

/** A sandbox's highest readings (`StoredSandbox.peak`). */
export interface StoredPeak {
	readonly memoryBytes: number;
	readonly memoryAt: number;
	readonly cpu: number;
}

/**
 * A gateway replica's claim to export one numbered usage tick: its ID is `usageClaimId` of the host, the tick's `run`
 * and its `seq`. A replica taking a tick straight from its host claims it (`insert`) once nothing can stop the tick
 * going into its series, and exports it only if the claim is its own (`owner`, that process's): a tick the host sends
 * again to another replica after a reconnect, which the first claimed, is only drawn there. So each tick is exported
 * once however the replicas pass ticks on to each other, and a claim whose answer was lost is still known as its own.
 * Removed once `keepUntil` has passed, when the host can no longer send it again.
 */
export interface StoredUsageClaim {
	readonly id: string;
	readonly hostId: string;
	readonly owner: string;
	readonly keepUntil: number;
}

/** The ID of the claim to tick `seq` of `run` from `hostId` (`StoredUsageClaim`). */
export const usageClaimId = (hostId: string, run: string, seq: number): string => `${hostId}:${run}:${seq}`;

/** Usage ticks' claims, sandboxes' samples, and what a tick reads of its host's sandboxes. */
export interface UsageStore {
	/** Which replica exports each numbered usage tick (`StoredUsageClaim`). */
	readonly usageClaims: Collection<StoredUsageClaim>;
	/**
	 * Claims a batch of numbered usage ticks for their `owner`, returning the IDs owned by that owner (newly claimed now,
	 * or already held by the same owner from a retried write).
	 */
	claimUsageTicks(claims: readonly StoredUsageClaim[]): Promise<ReadonlySet<string>>;
	/**
	 * Deletes up to `limit` expired `usageClaims` (`keepUntil < before`) in the database without loading them into
	 * memory; answers how many rows were removed.
	 */
	pruneUsageClaims(before: number, limit: number): Promise<number>;
	/** Each sandbox's full kept metric samples (`StoredSandboxSamples`), keyed by sandbox ID. */
	readonly sandboxSamples: Collection<StoredSandboxSamples>;
	/**
	 * Both records a 5-minute rollup flush needs for each sandbox in a batch (`sandboxes` and `sandboxSamples`), read
	 * together in one statement while writes stay conditional on the records as read.
	 */
	loadRollupBatch(ids: readonly string[]): Promise<{
		readonly sandboxes: ReadonlyMap<string, StoredSandbox>;
		readonly samples: ReadonlyMap<string, StoredSandboxSamples>;
	}>;
	/**
	 * Projects `(id, oomKills)` for sandboxes placed on `hostId` in `PLACED_SANDBOX_STATES`, scoped to `sandboxIds` when
	 * provided, without reading or parsing full sandbox records.
	 */
	listHostSandboxesForUsage(hostId: string, sandboxIds?: readonly string[]): Promise<readonly HostSandboxUsageInfo[]>;
	/**
	 * Projects only the fields OTLP usage export needs (`UsageExportSandbox`), either for running sandboxes (optionally
	 * scoped to `accountIds`) or for specific sandbox IDs, avoiding full sandbox payloads (`templateBoot`, `env`).
	 */
	listUsageExportSandboxes(
		filter:
			| { readonly state: "running"; readonly accountIds?: readonly string[] }
			| { readonly ids: readonly string[] },
	): Promise<UsageExportSandbox[]>;
}

const usageExportOf = (record: StoredSandbox): UsageExportSandbox => ({
	id: record.id,
	accountId: record.accountId,
	state: record.state,
	type: record.type,
	...(record.hostId === undefined ? {} : { hostId: record.hostId }),
	...(record.resources === undefined ? {} : { resources: structuredClone(record.resources) }),
	runs: structuredClone(record.runs),
	...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
});

/** `UsageStore` over memory tables. */
export function memoryUsage(
	sandboxes: MemoryTable<StoredSandbox>,
	sandboxSamples: MemoryTable<StoredSandboxSamples>,
): UsageStore {
	const usageClaims = memoryTable<StoredUsageClaim>();
	return {
		usageClaims: usageClaims.collection,
		async claimUsageTicks(claims) {
			const owned = new Set<string>();
			for (const claim of claims) {
				const existing = usageClaims.records.get(claim.id);
				if (existing === undefined) {
					usageClaims.set(claim);
					owned.add(claim.id);
				} else if (existing.owner === claim.owner) {
					owned.add(claim.id);
				}
			}
			return owned;
		},
		pruneUsageClaims: async (before, limit) => removeSome(usageClaims, limit, (claim) => claim.keepUntil < before),
		sandboxSamples: sandboxSamples.collection,
		async loadRollupBatch(ids) {
			const foundSandboxes = new Map<string, StoredSandbox>();
			const foundSamples = new Map<string, StoredSandboxSamples>();
			for (const id of new Set(ids)) {
				const sandbox = sandboxes.records.get(id);
				if (sandbox !== undefined) foundSandboxes.set(id, structuredClone(sandbox));
				const sample = sandboxSamples.records.get(id);
				if (sample !== undefined) foundSamples.set(id, structuredClone(sample));
			}
			return { sandboxes: foundSandboxes, samples: foundSamples };
		},
		async listHostSandboxesForUsage(hostId, sandboxIds) {
			const placed = new Set<string>(PLACED_SANDBOX_STATES);
			const project = (record: StoredSandbox): HostSandboxUsageInfo => ({
				id: record.id,
				...(record.oomKills === undefined ? {} : { oomKills: structuredClone(record.oomKills) }),
			});
			if (sandboxIds !== undefined) {
				if (sandboxIds.length === 0) return [];
				const found: HostSandboxUsageInfo[] = [];
				for (const id of new Set(sandboxIds)) {
					const record = sandboxes.records.get(id);
					if (record !== undefined && record.hostId === hostId && placed.has(record.state)) found.push(project(record));
				}
				return found;
			}
			return sandboxes
				.entries()
				.filter(({ record }) => record.hostId === hostId && placed.has(record.state))
				.map(({ record }) => project(record));
		},
		async listUsageExportSandboxes(filter) {
			if ("ids" in filter) {
				return [...new Set(filter.ids)].flatMap((id) => {
					const record = sandboxes.records.get(id);
					return record === undefined ? [] : [usageExportOf(record)];
				});
			}
			if (filter.accountIds !== undefined && filter.accountIds.length === 0) return [];
			const accounts = filter.accountIds === undefined ? undefined : new Set(filter.accountIds);
			return sandboxes
				.entries()
				.filter(
					({ record }) => record.state === filter.state && (accounts === undefined || accounts.has(record.accountId)),
				)
				.map(({ record }) => usageExportOf(record));
		},
	};
}
