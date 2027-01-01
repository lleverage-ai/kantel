/**
 * What hosts and sandboxes use, as it is answered: the usage routes, what an account's running cost, and the figures
 * the views show. It reads the series, the records and the store, and keeps nothing.
 */
import { computeSchema, type RouteHandlers, type SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { accountById, type Principal, requireScope } from "../auth.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import { delay } from "../not-running.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import { mergeSampleLists, rollupToSample, viewMeanCpu, viewSparklines } from "../sandbox-samples.ts";
import { LEGACY_SIZES } from "../shapes.ts";
import type {
	ComputeStore,
	ListedSandbox,
	ReadSandbox,
	SandboxRuns,
	SandboxRunsCursor,
	StoredAccount,
	StoredPeak,
	StoredSample,
} from "../store.ts";
import { DAY_MS } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import {
	FALLBACK_INTERVAL_MS,
	hourlyRate,
	MIB,
	peakWith,
	type RateTable,
	round,
	runningMs,
	spanMean,
	withSummaryOf,
} from "./usage-arithmetic.ts";
import { FALLBACK_READ_GAP_MS, type UsageFallback } from "./usage-fallback.ts";
import type { UsageRollups } from "./usage-rollups.ts";
import { SPARKLINE_POINTS, USAGE_INTERVAL_MS, type UsageSeries } from "./usage-series.ts";
import type { UsageTicks } from "./usage-ticks.ts";

/** Limits on every account, where the deployment sets any. */
export interface ComputeLimits {
	readonly concurrentSandboxes?: number;
	/** Reported only; not enforced yet. */
	readonly startsPerMinute?: number;
	readonly savedSnapshots?: number;
}
/** How many sandboxes' running time is read at once for an account's usage. */
const ACCOUNT_USAGE_PAGE = 1_000;
/** The longest a read of a sandbox's usage waits for closed means to be written. */
const ROLLUP_WAIT_MS = 1_000;

type UsageRoutes =
	| "getAccountUsage"
	| "getSandboxUsage"
	| "listSandboxUsage"
	| "getHostUsage"
	| "listHostUsage"
	| "getAccountHostUsage";

export type UsageHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, UsageRoutes>;

export interface UsageReadingsOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly rates: RateTable;
	readonly limits: ComputeLimits;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "mustGetSandbox" | "patchSandbox">;
	readonly access: Pick<SandboxAccess, "mayUse" | "readableOf" | "sandboxFor">;
	readonly hosts: Pick<HostRegistry, "accountHostFor" | "ensureHosts" | "hostFor" | "requireAccountHosts">;
	readonly sandboxSeries: UsageSeries;
	readonly hostSeries: UsageSeries;
	readonly rollups: Pick<UsageRollups, "rollupsTried">;
	readonly ticks: Pick<UsageTicks, "catchUpUsage" | "hostReports">;
	readonly fallback: Pick<UsageFallback, "hostsOnce" | "readUsage">;
}

export interface UsageReadings {
	readonly handlers: UsageHandlers;
	rateOf(sandbox: SandboxRuns): number;
	costOf(sandbox: SandboxRuns, from: number, to: number): number;
	meanCpu(sandbox: ListedSandbox, from?: number, to?: number, stored?: readonly StoredSample[]): number;
	sparklines(sandbox: ListedSandbox): { recentCpu: number[]; recentMemory: number[] };
	hostSparklines(hostId: string): computeSchema.UsageSparklines;
	guestMemoryView(sandboxId: string): { memory?: computeSchema.GuestMemory };
	peakOf(sandbox: ListedSandbox): StoredPeak | undefined;
	peakView(peak: StoredPeak | undefined): { peakMemoryBytes?: number; peakMemoryAt?: number; peakCpu?: number };
}

export function createUsageReadings(options: UsageReadingsOptions): UsageReadings {
	const { store, now, rates, limits, sandboxSeries, hostSeries } = options;
	const { keepGoing } = options.work;
	const { mustGetSandbox, patchSandbox } = options.records;
	const { mayUse, readableOf, sandboxFor } = options.access;
	const { accountHostFor, ensureHosts, hostFor, requireAccountHosts } = options.hosts;
	const { rollupsTried } = options.rollups;
	const { catchUpUsage, hostReports } = options.ticks;
	const { hostsOnce, readUsage } = options.fallback;

	/**
	 * What an hour of it costs: by what its host gave it, else what it asked for, else its named size (an isolate made
	 * before shapes counts as the default 256 MB).
	 */
	const rateOf = (sandbox: SandboxRuns) => {
		const resources =
			sandbox.resources ??
			sandbox.shape ??
			(sandbox.type === "isolate"
				? { vcpus: 0, memoryMb: computeSchema.ISOLATE_MEMORY_MB.default }
				: (LEGACY_SIZES[sandbox.size ?? "default"] ?? LEGACY_SIZES.default));
		return hourlyRate(rates, sandbox.type, resources);
	};

	/**
	 * What a sandbox's runs over `[from, to)` cost: each at its own rate where it has one (an upgraded isolate's run before
	 * its upgrade, priced as the isolate it was), else at the sandbox's rate now.
	 */
	const costOf = (sandbox: SandboxRuns, from: number, to: number): number => {
		const rate = rateOf(sandbox);
		let cost = 0;
		for (const run of sandbox.runs) cost += (runningMs([run], from, to) / 3_600_000) * (run.ratePerHour ?? rate);
		return cost;
	};

	/**
	 * A sandbox's mean CPU over `[from, to)` (all it has kept, without): its kept means and the one under way, each
	 * weighted by the time it covers, so an hourly mean counts for its hour and one outside the span not at all.
	 */
	const meanCpu = (sandbox: ListedSandbox, from = 0, to = now(), stored?: readonly StoredSample[]) =>
		stored !== undefined
			? spanMean(withPartial(sandbox, stored), from, to).cpu
			: from === 0
				? viewMeanCpu(sandbox, sandbox.state === "deleted" ? undefined : sandboxSeries.partial(sandbox.id), to)
				: spanMean(withPartial(sandbox), from, to).cpu;

	/**
	 * A sandbox's guest's newest memory figures (`GuestMemory`): from the newest point of its series that has any, so a
	 * tick its agent missed doesn't hide them. None without one.
	 */
	function guestMemoryView(sandboxId: string): { memory?: computeSchema.GuestMemory } {
		// Most often the newest point has them: no copy of the series for each sandbox a list shows.
		const newest = sandboxSeries.latest(sandboxId);
		if (newest === undefined) return {};
		const { points } =
			newest.oomKills === undefined && newest.memPressureSome === undefined
				? sandboxSeries.read(sandboxId)
				: { points: [newest] };
		for (let index = points.length - 1; index >= 0; index -= 1) {
			const point = points[index];
			if (point === undefined) continue;
			const { oomKills, memPressureSome, memPressureFull } = point;
			if (oomKills === undefined && memPressureSome === undefined && memPressureFull === undefined) continue;
			return {
				memory: {
					at: point.at,
					...(oomKills === undefined ? {} : { oomKills }),
					...(memPressureSome === undefined ? {} : { pressureSome: memPressureSome }),
					...(memPressureFull === undefined ? {} : { pressureFull: memPressureFull }),
				},
			};
		}
		return {};
	}

	/**
	 * A sandbox's sparklines: its kept 5-minute means and the one under way, the newest `SPARKLINE_POINTS`.
	 */
	function sparklines(sandbox: ListedSandbox): { recentCpu: number[]; recentMemory: number[] } {
		return viewSparklines(sandbox, sandbox.state === "deleted" ? undefined : sandboxSeries.partial(sandbox.id));
	}

	/** A sandbox's kept 5-minute means, and the one under way in this process's memory, if any. */
	function withPartial(
		sandbox: Pick<ReadSandbox, "id" | "state"> & { readonly samples?: readonly StoredSample[] },
		stored?: readonly StoredSample[],
	): readonly StoredSample[] {
		const inline = sandbox.samples ?? [];
		const base = stored === undefined ? inline : mergeSampleLists(stored, inline);
		const partial = sandbox.state === "deleted" ? undefined : sandboxSeries.partial(sandbox.id);
		const last = base[base.length - 1];
		if (partial === undefined || (last !== undefined && partial.at <= last.at)) return base;
		return [...base, rollupToSample(partial)];
	}

	/** A sandbox's readings after `since` as they came, and what they are out of: its memory and its disk. */
	function readingsView(
		sandbox: ReadSandbox & { readonly samples?: readonly StoredSample[] },
		since: number | undefined,
		stored?: readonly StoredSample[],
	): Pick<computeSchema.SandboxReadings, "memLimitBytes" | "diskTotalBytes" | "series"> {
		const { meta, points } = sandboxSeries.read(sandbox.id, since);
		const { memoryMb, diskGb } = sandbox.resources ?? {};
		const memLimit = meta?.memLimitBytes ?? (memoryMb === undefined ? undefined : memoryMb * MIB);
		// The disk's size as its guest last counted it; else, where it has disk figures kept from before this process
		// started, its size's.
		const diskTotal =
			meta?.diskTotalBytes ??
			(diskGb !== undefined && withPartial(sandbox, stored).some((sample) => sample.diskMb !== undefined)
				? diskGb * 1024 * MIB
				: undefined);
		return {
			...(memLimit === undefined ? {} : { memLimitBytes: Math.round(memLimit) }),
			...(diskTotal === undefined ? {} : { diskTotalBytes: diskTotal }),
			series: {
				intervalMs: meta?.intervalMs ?? (hostReports(sandbox.hostId) ? USAGE_INTERVAL_MS : FALLBACK_INTERVAL_MS),
				points: points.map((point) => ({
					at: point.at,
					cpu: point.cpu,
					memUsedBytes: point.memUsedBytes,
					...(point.noDisk === true ? {} : { diskUsedBytes: point.diskUsedBytes }),
					...(point.ioPressure === undefined ? {} : { ioPressure: point.ioPressure }),
					...(point.oomKills === undefined ? {} : { oomKills: point.oomKills }),
					...(point.memPressureSome === undefined ? {} : { memPressureSome: point.memPressureSome }),
					...(point.memPressureFull === undefined ? {} : { memPressureFull: point.memPressureFull }),
				})),
			},
		};
	}

	/** A sandbox's peak, with the 5-minute mean under way in this process's memory, if any. */
	function peakOf(sandbox: ListedSandbox): StoredPeak | undefined {
		// A deleted one's too: its last 5 minutes are still settled into its record (`keepRollup`).
		const partial = sandboxSeries.partial(sandbox.id);
		return partial === undefined ? sandbox.peak : peakWith(sandbox.peak, partial);
	}

	/** A peak as the API answers it, in `Sandbox.usage` and `SandboxUsage`. */
	function peakView(peak: StoredPeak | undefined): {
		peakMemoryBytes?: number;
		peakMemoryAt?: number;
		peakCpu?: number;
	} {
		if (peak === undefined) return {};
		return {
			peakMemoryBytes: Math.round(peak.memoryBytes),
			peakMemoryAt: peak.memoryAt,
			peakCpu: Math.min(1, peak.cpu),
		};
	}

	function hostSparklines(hostId: string): computeSchema.UsageSparklines {
		const recent = hostSeries.rollups(hostId, SPARKLINE_POINTS);
		return { recentCpu: recent.map((point) => point.cpu), recentMemory: recent.map((point) => point.memUsedBytes) };
	}

	/** A host's readings after `since`, as this process has them: `catchUpUsage` first. */
	function hostUsage(hostId: string, since: number | undefined): computeSchema.HostUsage {
		const { meta, points } = hostSeries.read(hostId, since);
		return {
			hostId,
			intervalMs: meta?.intervalMs ?? USAGE_INTERVAL_MS,
			memTotalBytes: Math.round(meta?.memTotalBytes ?? 0),
			diskTotalBytes: Math.round(meta?.diskTotalBytes ?? 0),
			points: points.map((point) => ({
				at: point.at,
				cpu: point.cpu,
				memUsedBytes: point.memUsedBytes,
				diskUsedBytes: point.diskUsedBytes,
			})),
		};
	}

	/** The cost and running time of an account's sandboxes since `since`. */
	async function accountUsage(account: StoredAccount, since: number) {
		const at = now();
		let seconds = 0;
		let total = 0;
		let running = 0;
		// Each once: one deleted between the read of the undeleted ones and that of the deleted ones is in both.
		const counted = new Set<string>();
		const count = (sandbox: SandboxRuns) => {
			if (counted.has(sandbox.id)) return;
			counted.add(sandbox.id);
			seconds += runningMs(sandbox.runs, since, at) / 1000;
			total += costOf(sandbox, since, at);
			if (sandbox.state === "running") running++;
		};
		let after: SandboxRunsCursor | undefined;
		do {
			const page = await store.sandboxRuns(account.id, since, { limit: ACCOUNT_USAGE_PAGE, after });
			for (const sandbox of page.items) count(sandbox);
			after = page.next;
		} while (after !== undefined);
		const hasLimits =
			limits.concurrentSandboxes !== undefined ||
			limits.startsPerMinute !== undefined ||
			limits.savedSnapshots !== undefined;
		return {
			accountId: account.id,
			since,
			running,
			runningSeconds: round(seconds),
			cost: { currency: rates.currency, total: round(total), ratePerHour: 0 },
			limits: hasLimits ? { ...limits } : undefined,
		};
	}

	const handlers: UsageHandlers = {
		getAccountUsage: async (principal, { params, query }) => {
			const { account, role } = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:read", role);
			return accountUsage(account, query.since ?? now() - DAY_MS);
		},

		getSandboxUsage: async (principal, { params, query }) => {
			await catchUpUsage();
			// The 5 minutes just closed, once they are written, but not for long: other hosts' are in the same queue. With none
			// of its own there, not at all.
			const over = delay(ROLLUP_WAIT_MS);
			await Promise.race([rollupsTried(params.sandboxId), over.done]).finally(over.cancel);
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "sandboxes:read", true);
			// Its record moves only when the fallback's reading closed a 5-minute mean, which is kept in it.
			const read = (await readUsage(sandbox, FALLBACK_READ_GAP_MS)) ? await mustGetSandbox(sandbox.id) : sandbox;
			const stored = await store.sandboxSamples.get(read.id);
			const storedSamples = stored?.samples ?? [];
			// Its samples written and its summary of them not (`keepRollup` cut off between the two), which nothing puts right
			// for one that has stopped: put right here, so its row in the list never goes on saying other than its chart.
			const current = stored === undefined ? read : withSummaryOf(read, stored);
			if (stored !== undefined && current !== read) {
				keepGoing(
					patchSandbox(
						read.id,
						(latest) => {
							const summarized = withSummaryOf(latest, stored);
							return summarized === latest ? undefined : summarized;
						},
						read,
					),
					"usage-summary",
				);
			}
			const kept = withPartial(current, storedSamples);
			const at = now();
			const intervalMs = (query.intervalSeconds ?? 300) * 1000;
			const since = Math.max(query.since ?? at - DAY_MS, current.createdAt - intervalMs);
			const rate = rateOf(current);
			const start = Math.max(since, at - 1000 * intervalMs);
			const points: computeSchema.SandboxUsagePoint[] = [];
			for (let from = start; from < at; from += intervalMs) {
				const to = Math.min(from + intervalMs, at);
				const seconds = runningMs(current.runs, from, to) / 1000;
				const mean = spanMean(kept, from, to);
				points.push({
					at: from,
					cpu: Math.min(1, mean.cpu),
					memoryMb: round(mean.memoryMb),
					runningSeconds: round(seconds),
					cost: round(costOf(current, from, to)),
					measured: mean.measured,
					...(mean.cpuMax === undefined ? {} : { cpuMax: Math.min(1, mean.cpuMax) }),
					...(mean.memoryMbMax === undefined ? {} : { memoryMbMax: round(mean.memoryMbMax) }),
					...(mean.diskMb === undefined ? {} : { diskUsedBytes: Math.round(mean.diskMb * MIB) }),
					...(mean.io === undefined ? {} : { ioPressure: Math.min(1, mean.io) }),
				});
			}
			const seconds = runningMs(current.runs, since, at) / 1000;
			return {
				sandboxId: current.id,
				intervalSeconds: intervalMs / 1000,
				points,
				totals: {
					runningSeconds: round(seconds),
					cpuSeconds: round(seconds * meanCpu(current, since, at, storedSamples)),
					cost: { currency: rates.currency, total: round(costOf(current, since, at)), ratePerHour: rate },
				},
				...peakView(peakOf(current)),
				...readingsView(current, query.since, storedSamples),
				...guestMemoryView(current.id),
			};
		},

		listSandboxUsage: async (principal, { query }) => {
			requireScope(principal, "sandboxes:read");
			await catchUpUsage();
			const hosts = hostsOnce();
			const readable = await readableOf(principal, Object.keys(query.since), "sandboxes:read");
			return {
				items: Object.entries(query.since).flatMap(([id, since]) => {
					const sandbox = readable.get(id);
					if (sandbox === undefined) return [];
					// The fallback's reading runs a command in the sandbox: the next poll has it, so one slow sandbox holds up none.
					keepGoing(readUsage(sandbox, FALLBACK_READ_GAP_MS, hosts), "usage-read");
					return [{ sandboxId: sandbox.id, ...readingsView(sandbox, since) }];
				}),
			};
		},

		getHostUsage: async (principal, { params, query }) => {
			const host = await hostFor(principal, params.hostId);
			await catchUpUsage();
			return hostUsage(host.id, query.since);
		},

		getAccountHostUsage: async (principal, { params, query }) => {
			const { host } = await accountHostFor(principal, params.hostId, "account:read");
			await catchUpUsage();
			return hostUsage(host.id, query.since);
		},

		// Those the caller may see, of each asked about, as the reads of one decide it (`hostFor`, `accountHostFor`): the
		// hosts read once for them all, and the caller's place in an account once however many of them it has.
		listHostUsage: async (principal, { query }) => {
			const anyHost = mayUse(principal, "hosts:admin", "member");
			if (!anyHost) requireScope(principal, "account:read");
			const asked = Object.entries(query.since);
			if (asked.length === 0) return { items: [] };
			if (!anyHost) requireAccountHosts();
			const hosts = new Map((await ensureHosts()).map((host) => [host.id, host]));
			const maySee = new Map<string, Promise<boolean>>();
			const seen = (accountId: string | undefined) => {
				if (anyHost || accountId === undefined) return anyHost;
				const reading =
					maySee.get(accountId) ??
					accountById(store, principal, accountId).then(
						({ role }) => mayUse(principal, "account:read", role),
						(error: unknown) => {
							if (error instanceof KantelError && error.code === "not_found") return false;
							throw error;
						},
					);
				maySee.set(accountId, reading);
				return reading;
			};
			await catchUpUsage();
			const items = await Promise.all(
				asked.map(async ([id, since]) => {
					const host = hosts.get(id);
					return host !== undefined && (await seen(host.accountId)) ? [hostUsage(id, since)] : [];
				}),
			);
			return { items: items.flat() };
		},
	};

	return {
		handlers,
		rateOf,
		costOf,
		meanCpu,
		sparklines,
		hostSparklines,
		guestMemoryView,
		peakOf,
		peakView,
	};
}
