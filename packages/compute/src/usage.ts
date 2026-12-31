/**
 * What hosts and sandboxes use: hosts' usage ticks taken into series in this process's memory (`usage-series.ts`), their
 * 5-minute means and peaks kept in sandboxes' records, each tick claimed so one replica exports it, and what running
 * costs. The usage routes, and what the views and the metrics export ask of it.
 */
import { computeSchema, type RouteHandlers, type SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { accountById, type Principal, requireScope } from "./auth.ts";
import type { BackendHost, SandboxBackend } from "./backend.ts";
import type { Events } from "./events.ts";
import type { HostRegistry } from "./host-registry.ts";
import { delay } from "./not-running.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import {
	applyRollupToSamples,
	mergeSampleLists,
	rollupToSample,
	summarizeSamples,
	viewMeanCpu,
	viewSparklines,
} from "./sandbox-samples.ts";
import { LEGACY_SIZES } from "./shapes.ts";
import {
	type ComputeStore,
	type HostSandboxUsageInfo,
	type ListedSandbox,
	type OOMPending,
	type ReadSandbox,
	type RunPeriod,
	type SandboxRuns,
	type SandboxRunsCursor,
	type StoredAccount,
	type StoredPeak,
	type StoredSample,
	type StoredSandbox,
	type StoredSandboxSamples,
	type StoredUsageClaim,
	usageClaimId,
} from "./store.ts";
import type { TelemetryUsageSample } from "./telemetry.ts";
import {
	type BackendUsageReport,
	createUsageSeries,
	RAW_WINDOW_MS,
	type ReportedUsage,
	ROLLUP_MS,
	type Rollup,
	SPARKLINE_POINTS,
	USAGE_INTERVAL_MS,
} from "./usage-series.ts";
import { DAY_MS, HOUR_MS, inTurns, randomId } from "./util.ts";
import type { GatewayWork } from "./work.ts";

/** What an hour of running costs: a microVM by its vCPUs and memory, an isolate by its memory (its CPU is shared). */
export interface RateTable {
	/** ISO 4217. */
	readonly currency: string;
	readonly microvmPerVcpuHour: number;
	readonly microvmPerGbHour: number;
	readonly isolatePerGbHour: number;
}

/** What an hour of a sandbox of `type` with these resources costs at `rates`. */
export function hourlyRate(
	rates: RateTable,
	type: computeSchema.SandboxType,
	resources: { readonly vcpus: number; readonly memoryMb: number },
): number {
	const gb = resources.memoryMb / 1024;
	const rate =
		type === "isolate"
			? gb * rates.isolatePerGbHour
			: resources.vcpus * rates.microvmPerVcpuHour + gb * rates.microvmPerGbHour;
	return Math.round(rate * 1e6) / 1e6;
}

/** Limits on every account, where the deployment sets any. */
export interface ComputeLimits {
	readonly concurrentSandboxes?: number;
	/** Reported only; not enforced yet. */
	readonly startsPerMinute?: number;
	readonly savedSnapshots?: number;
}
/** How many sandboxes' running time is read at once for an account's usage. */
const ACCOUNT_USAGE_PAGE = 1_000;
/** The usage readings kept per sandbox: a day of 5-minute means. */
export const MAX_SAMPLES = 288;
/** The hourly means kept per sandbox before its day of 5-minute ones (`keptSamples`): six more days, a week in all. */
export const HOURLY_SAMPLES = 144;
/** How far apart readings are taken by running a command in a sandbox, for a host that doesn't send its own. */
export const FALLBACK_INTERVAL_MS = 60_000;
/** How often a read may run that command at most, per sandbox. */
export const FALLBACK_READ_GAP_MS = 15_000;
/** How often a host's tick also closes the 5-minute means of sandboxes that stopped reporting. */
const SETTLE_EVERY_MS = 60_000;
/** The most closed 5-minute means waiting in memory to be written: over half an hour of 1,000 sandboxes'. */
export const ROLLUPS_WAITING_MAX = 10_000;
/** How many of them are taken to be written at a time, and how many written at once (`writeRollups`). */
const ROLLUP_BATCH = 64;
const ROLLUP_CONCURRENCY = 8;
/** The longest a read of a sandbox's usage waits for closed means to be written. */
const ROLLUP_WAIT_MS = 1_000;
/** How far ahead of the control plane's a host's clock may be before its ticks are stamped on arrival instead. */
const MAX_CLOCK_SKEW_MS = 30_000;
/** The most numbered ticks held for a host while they can't be taken: its own backlog's bound (kantel-host's). */
export const MAX_HELD_USAGE = 120;
/** The runs of a host's sampler whose taken ticks are kept (`takenSeq`): a restart or two, and a late tick of the last. */
const MAX_RUNS_KEPT = 4;
/** Expired usage claims removed at once, and the pause between batches (`sweepUsageClaims`). */
const CLAIM_SWEEP_BATCH = 50;
const CLAIM_SWEEP_PAUSE_MS = 50;

/** A tick from a host with acknowledged ticks (`usage-acks`): its `seq` and `run` both there. */
type NumberedUsage = ReportedUsage & { readonly seq: number; readonly run: string };

/**
 * A numbered tick on its way in. `shared`: another replica passed it on. `exported`: whether this replica exports it,
 * once its claim (`claimUsage`) is settled; kept while it is held, so trying it again doesn't claim it again.
 */
interface HeldUsage {
	readonly report: NumberedUsage;
	readonly shared: boolean;
	exported?: boolean;
}
/** A sandbox's closed 5-minute mean, by the sandbox's ID. */
interface ClosedRollup {
	readonly key: string;
	readonly rollup: Rollup;
}
/** The closed 5-minute means not written yet: how many, and when the oldest's 5 minutes began. */
export interface WaitingSummaries {
	readonly count: number;
	readonly oldestAt?: number;
}
/** A host is reporting while its last tick came within this, or 3 of its intervals if longer. */
const REPORTING_WITHIN_MS = 15_000;
/** How far back the metrics export reaches for a sandbox it hasn't exported before. */
const EXPORT_LOOKBACK_MS = 5 * 60_000;

/**
 * The mean CPU and memory over `[from, to)` of a sandbox's kept samples, each weighted by how much of the span it
 * covers. A 5-minute mean (one with `readings`, what hosts' ticks are kept as) covers its 5 minutes, the one under way
 * included; a single reading (kept before ticks, a minute apart) counts for a minute when it falls in the span, wherever
 * it was taken. A response interval that isn't on a 5-minute boundary so gets the means it overlaps.
 */
export function spanMean(
	samples: readonly StoredSample[],
	from: number,
	to: number,
): {
	cpu: number;
	memoryMb: number;
	measured: boolean;
	cpuMax?: number;
	memoryMbMax?: number;
	diskMb?: number;
	io?: number;
} {
	let weight = 0;
	let cpu = 0;
	let memoryMb = 0;
	let cpuMax = 0;
	let memoryMbMax = 0;
	const disk = { weight: 0, sum: 0 };
	const io = { weight: 0, sum: 0 };
	for (const sample of samples) {
		const readings = sample.readings ?? 1;
		const covered =
			sample.readings !== undefined
				? Math.min(to, sample.at + (sample.spanMs ?? ROLLUP_MS)) - Math.max(from, sample.at)
				: sample.at >= from && sample.at < to
					? FALLBACK_INTERVAL_MS
					: 0;
		if (covered <= 0) continue;
		weight += covered;
		cpu += covered * sample.cpu;
		memoryMb += covered * sample.memoryMb;
		// The highest of any mean the span touches: a peak isn't spread over its neighbours.
		cpuMax = Math.max(cpuMax, sample.cpuMax ?? sample.cpu);
		memoryMbMax = Math.max(memoryMbMax, sample.memoryMbMax ?? sample.memoryMb);
		// Disk and IO count for the share of its readings that had them.
		if (sample.diskMb !== undefined) {
			const share = covered * (diskReadings(sample) / readings);
			disk.weight += share;
			disk.sum += share * sample.diskMb;
		}
		if (sample.io !== undefined) {
			const share = covered * (ioReadings(sample) / readings);
			io.weight += share;
			io.sum += share * sample.io;
		}
	}
	if (weight === 0) return { cpu: 0, memoryMb: 0, measured: false };
	return {
		cpu: cpu / weight,
		memoryMb: memoryMb / weight,
		measured: true,
		cpuMax,
		memoryMbMax,
		...(disk.weight === 0 ? {} : { diskMb: disk.sum / disk.weight }),
		...(io.weight === 0 ? {} : { io: io.sum / io.weight }),
	};
}

/**
 * A sandbox's samples with a new 5-minute mean in its place (`keepRollup`), at most a day of 5-minute means: older ones
 * are folded into hourly means, each the mean of the 5-minute means of one clock hour weighted by their readings and
 * covering from its first to the end of its last (`spanMs`), at most `HOURLY_SAMPLES` of them. Oldest first.
 */
export function keptSamples(samples: readonly StoredSample[]): StoredSample[] {
	const folded = samples.filter((sample) => sample.spanMs !== undefined);
	const fine = samples.filter((sample) => sample.spanMs === undefined);
	if (fine.length <= MAX_SAMPLES) return [...samples];
	const hourly = [...folded];
	for (const sample of fine.slice(0, fine.length - MAX_SAMPLES)) {
		const last = hourly[hourly.length - 1];
		const end = sample.at + (sample.readings === undefined ? FALLBACK_INTERVAL_MS : ROLLUP_MS);
		if (last !== undefined && Math.floor(last.at / HOUR_MS) === Math.floor(sample.at / HOUR_MS)) {
			hourly[hourly.length - 1] = foldSample(last, sample, end);
		} else {
			hourly.push({ ...sample, readings: sample.readings ?? 1, spanMs: end - sample.at });
		}
	}
	return [...hourly.slice(-HOURLY_SAMPLES), ...fine.slice(-MAX_SAMPLES)];
}

/** Of a sample's readings, those with a disk figure: all of them unless it says (`diskReadings`), none without one. */
const diskReadings = (sample: StoredSample): number =>
	sample.diskMb === undefined ? 0 : (sample.diskReadings ?? sample.readings ?? 1);
/** Of a sample's readings, those with IO pressure, likewise. */
const ioReadings = (sample: StoredSample): number =>
	sample.io === undefined ? 0 : (sample.ioReadings ?? sample.readings ?? 1);

/**
 * An hourly mean with one more 5-minute mean (or reading) in it, to `end`. CPU and memory are weighted by all their
 * readings; disk and IO only by those that had them, so a gap between two figures doesn't dilute either.
 */
function foldSample(into: StoredSample, sample: StoredSample, end: number): StoredSample {
	const a = into.readings ?? 1;
	const b = sample.readings ?? 1;
	const readings = a + b;
	const fold = (x: number | undefined, wx: number, y: number | undefined, wy: number) =>
		x === undefined || wx === 0 ? y : y === undefined || wy === 0 ? x : (x * wx + y * wy) / (wx + wy);
	const disks = diskReadings(into) + diskReadings(sample);
	const ios = ioReadings(into) + ioReadings(sample);
	const diskMb = fold(into.diskMb, diskReadings(into), sample.diskMb, diskReadings(sample));
	const io = fold(into.io, ioReadings(into), sample.io, ioReadings(sample));
	return {
		at: into.at,
		cpu: (into.cpu * a + sample.cpu * b) / readings,
		memoryMb: (into.memoryMb * a + sample.memoryMb * b) / readings,
		cpuMax: Math.max(into.cpuMax ?? into.cpu, sample.cpuMax ?? sample.cpu),
		memoryMbMax: Math.max(into.memoryMbMax ?? into.memoryMb, sample.memoryMbMax ?? sample.memoryMb),
		readings,
		spanMs: Math.max(into.at + (into.spanMs ?? ROLLUP_MS), end) - into.at,
		...(diskMb === undefined ? {} : { diskMb, ...(disks === readings ? {} : { diskReadings: disks }) }),
		...(io === undefined ? {} : { io, ...(ios === readings ? {} : { ioReadings: ios }) }),
	};
}
const MIB = 1024 * 1024;
/** What a host reports when it sends its own usage ticks (`HOST_FEATURES.usage` in @kantel/hosts). */
const USAGE_FEATURE = "usage";
export const round = (value: number) => Math.round(value * 1_000_000) / 1_000_000;

/** The milliseconds of `runs` inside `[from, to)`. */
export function runningMs(runs: readonly RunPeriod[], from: number, to: number): number {
	let total = 0;
	for (const run of runs) {
		const start = Math.max(run.from, from);
		const end = Math.min(run.to ?? to, to);
		if (end > start) total += end - start;
	}
	return total;
}

type UsageRoutes =
	| "getAccountUsage"
	| "getSandboxUsage"
	| "listSandboxUsage"
	| "getHostUsage"
	| "listHostUsage"
	| "getAccountHostUsage";

export type UsageHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, UsageRoutes>;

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

export interface Usage {
	readonly handlers: UsageHandlers;
	/** Takes a host's usage tick (`ComputeService.recordUsage`). */
	recordUsage(hostId: string, report: ReportedUsage, how?: { readonly shared?: boolean }): Promise<void>;
	/** The readings not exported yet (`ComputeService.sampleUsage`). */
	sampleUsage(accountIds?: ReadonlySet<string>): Promise<TelemetryUsageSample[]>;
	/** Takes the backend's own ticks since the last call (the stub's). */
	catchUpUsage(): Promise<boolean>;
	sweepUsageClaims(): void;
	/** The 5-minute means waiting to be written (`ComputeService.waitingSummaries`). */
	waitingSummaries(): WaitingSummaries;
	rateOf(sandbox: SandboxRuns): number;
	costOf(sandbox: SandboxRuns, from: number, to: number): number;
	meanCpu(sandbox: ListedSandbox, from?: number, to?: number, stored?: readonly StoredSample[]): number;
	sparklines(sandbox: ListedSandbox): { recentCpu: number[]; recentMemory: number[] };
	hostSparklines(hostId: string): computeSchema.UsageSparklines;
	guestMemoryView(sandboxId: string): { memory?: computeSchema.GuestMemory };
	peakOf(sandbox: ListedSandbox): StoredPeak | undefined;
	peakView(peak: StoredPeak | undefined): { peakMemoryBytes?: number; peakMemoryAt?: number; peakCpu?: number };
}

export function createUsage(options: UsageOptions): Usage {
	const { store, backend, now, rates, limits, emit } = options;
	const { closed, keepGoing } = options.work;
	const { mustGetSandbox, patchSandbox } = options.records;
	const { mayUse, readableOf, sandboxFor } = options.access;
	const { accountHostFor, ensureHosts, hostFor, requireAccountHosts } = options.hosts;

	/** Each sandbox's readings, and each host's, as they came (`recordUsage`); in this process's memory. */
	const sandboxSeries = createUsageSeries();
	/**
	 * Closed 5-minute means waiting to be written (`queueRollups`). This process's memory is the only place they are: the
	 * readings they are made of are nowhere else either, once their host is told they are in. So a process that ends
	 * without `close` loses these and the 5 minutes under way.
	 */
	const waitingRollups: ClosedRollup[] = [];
	/** Those being written now, by sandbox. */
	const writingRollups = new Map<string, ClosedRollup>();
	const hostSeries = createUsageSeries();
	/** When each sandbox was last read by running a command in it (the fallback, `readUsage`). */
	const fallbackReadAt = new Map<string, number>();
	/** The newest point of each sandbox's series the metrics export has looked at (taking those not passed on). */
	const exportedUntil = new Map<string, number>();
	/** Cached `accountId` for sandboxes in `sandboxSeries`, so `sampleUsage` skips other accounts without reading them. */
	const sandboxAccount = new Map<string, string>();
	/** When each host's last tick arrived, by this process's clock: whether it is reporting. */
	const tickArrivedAt = new Map<string, number>();
	/**
	 * The newest tick taken from each host that numbers them (`ReportedUsage.seq`, `usage-acks`), in each of its
	 * sampler's recent runs (`MAX_RUNS_KEPT`, newest last): one sent again after a reconnect, at or before it, is
	 * acknowledged without being taken twice. By run, so a late tick of a host's old run (passed on from another replica)
	 * never moves its new run's back. A run's ticks are taken in order (`ingestInTurn`), so every one at or before it is in.
	 */
	const takenSeq = new Map<string, Map<string, number>>();
	/**
	 * Each host's numbered ticks that couldn't be taken (the store failing), oldest first, with every numbered tick after
	 * them: taken in order before anything newer (`ingestInTurn`).
	 */
	const heldUsage = new Map<string, HeldUsage[]>();
	/** Up to when the backend's own ticks (the stub's) are in. */
	let pulledUntil = Number.NEGATIVE_INFINITY;
	/** The stub's past ticks being taken (`catchUpUsage`), if they are. */
	let replaying: Promise<void> | undefined;
	let settledAt = Number.NEGATIVE_INFINITY;
	/** This process, as the owner of the usage ticks it claims to export (`StoredUsageClaim.owner`). */
	const usageOwner = crypto.randomUUID();
	let claimsSweptAt = Number.NEGATIVE_INFINITY;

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

	// Usage: what hosts report every tick (`recordUsage`), kept in `sandboxSeries` and `hostSeries` (usage-series.ts).
	// A sandbox's 5-minute means go into its record's `samples`, which its sparkline and `points` are read from.

	/**
	 * Keeps a sandbox's closed 5-minute mean in its record, oldest first, a day of them and hourly means before it
	 * (`keptSamples`). Only a replica that took
	 * some of its readings itself keeps one: one that was only passed them on may have joined part way through. Of two
	 * for the same 5 minutes (the host moved replica within them, and each kept what it had), the one of more readings.
	 */
	async function keepRollup(sandboxId: string, rollup: Rollup): Promise<void> {
		if (!rollup.local) return;
		const [sandbox, firstSamples] = await Promise.all([
			store.sandboxes.get(sandboxId),
			store.sandboxSamples.get(sandboxId),
		]);
		if (sandbox === undefined) return;
		let written: StoredSandboxSamples | undefined;
		if (sandbox.state !== "deleted") {
			// Full sample history lives in `sandboxSamples` so sandbox metadata stays ~1 KiB. Any legacy inline samples
			// (from before upgrade or written by an older gateway during a rolling upgrade) merge in before applying `rollup`.
			const applyTo = (existing: readonly StoredSample[]) => {
				const combined = mergeSampleLists(existing, sandbox.samples);
				const applied = applyRollupToSamples(combined, rollup, keptSamples);
				if (!applied.changed && combined === existing) return undefined;
				return applied.samples;
			};
			for (let attempt = 0; attempt < 2; attempt += 1) {
				const existing = attempt === 0 ? firstSamples : await store.sandboxSamples.get(sandboxId);
				if (existing === undefined) {
					const nextSamples = applyTo([]);
					if (nextSamples === undefined) break;
					const created = { id: sandboxId, accountId: sandbox.accountId, samples: nextSamples, revision: 1 };
					if (await store.sandboxSamples.insert(created)) {
						written = created;
						break;
					}
					continue;
				}
				// Kept already, by a try whose write to the sandbox itself failed: that is made again from what is stored.
				let kept: StoredSandboxSamples | undefined;
				const updated = await store.sandboxSamples.update(
					sandboxId,
					(current) => {
						kept = current;
						const nextSamples = applyTo(current.samples);
						return nextSamples === undefined
							? undefined
							: { ...current, samples: nextSamples, revision: (current.revision ?? 0) + 1 };
					},
					existing,
				);
				written = updated ?? kept;
				break;
			}
		}
		// Exactly what `written` took in: what an older gateway has put on the sandbox since stays, for the next mean.
		const moved = new Set(written === undefined ? [] : sandbox.samples.map((sample) => JSON.stringify(sample)));
		await patchSandbox(
			sandboxId,
			(latest) => {
				const peak = peakWith(latest.peak, rollup);
				const peakChanged = peak !== latest.peak;
				// A deleted sandbox keeps no more means, but its last 5 minutes (closed once it stopped reporting) may hold its peak.
				if (latest.state === "deleted") return peakChanged ? { ...latest, peak } : undefined;
				const samples = latest.samples.filter((sample) => !moved.has(JSON.stringify(sample)));
				const kept = { ...latest, peak, samples };
				const summarized = written === undefined ? kept : withSummaryOf(kept, written);
				if (!peakChanged && summarized === kept && samples.length === latest.samples.length) return undefined;
				return summarized;
			},
			sandbox,
		);
	}

	/** The last pass over the means waiting (`writeRollups`), and the one yet to begin, if any: passes never overlap. */
	let rollupQueue: Promise<void> = Promise.resolve();
	let nextPass: Promise<void> | undefined;

	/**
	 * Has closed 5-minute means written after those waiting already, and answers once each has been tried. Past
	 * `ROLLUPS_WAITING_MAX` the oldest are given up, as the newest are what a sandbox's sparkline shows. They are charts
	 * and peaks alone: what running costs is from a sandbox's `runs`, never from these.
	 */
	function queueRollups(closed: readonly ClosedRollup[]): Promise<void> {
		waitingRollups.push(...closed);
		const over = waitingRollups.length - ROLLUPS_WAITING_MAX;
		if (over > 0) waitingRollups.sort((a, b) => a.rollup.at - b.rollup.at).splice(0, over);
		if (nextPass === undefined) {
			nextPass = rollupQueue.then(() => {
				nextPass = undefined;
				return writeRollups(waitingRollups.length);
			});
			rollupQueue = nextPass;
		}
		return nextPass;
	}

	/**
	 * Tries the first `left` means waiting, a few at a time, never two of one sandbox's at once. One that fails waits
	 * again behind the rest, for the next pass, so one that can't be written holds up no other. Where a whole batch fails
	 * the store is most likely away, and the rest are left for that pass too.
	 */
	async function writeRollups(left: number): Promise<void> {
		while (left > 0 && waitingRollups.length > 0) {
			for (const each of waitingRollups) {
				if (writingRollups.size === Math.min(ROLLUP_BATCH, left) || writingRollups.has(each.key)) break;
				writingRollups.set(each.key, each);
			}
			const batch = [...writingRollups.values()];
			waitingRollups.splice(0, batch.length);
			left -= batch.length;
			let failed = 0;
			await inTurns(batch, ROLLUP_CONCURRENCY, async (each) => {
				try {
					await keepRollup(each.key, each.rollup);
				} catch {
					failed += 1;
					waitingRollups.push(each);
				} finally {
					writingRollups.delete(each.key);
				}
			});
			if (failed === batch.length) return;
		}
	}

	/**
	 * `sandbox` with the summary of its samples as `stored`, and the highest of them in its peak: `sandbox` itself where
	 * its summary is of these or later ones, which another gateway may have stored first.
	 */
	function withSummaryOf(sandbox: StoredSandbox, stored: StoredSandboxSamples): StoredSandbox {
		if ((stored.revision ?? 0) <= (sandbox.sampleSummary?.revision ?? 0)) return sandbox;
		const peak = stored.samples.reduce<StoredPeak | undefined>(
			(highest, sample) =>
				peakWith(highest, {
					memMaxBytes: (sample.memoryMbMax ?? sample.memoryMb) * MIB,
					memMaxAt: sample.at,
					cpuMax: sample.cpuMax ?? sample.cpu,
				}),
			sandbox.peak,
		);
		return { ...sandbox, peak, sampleSummary: summarizeSamples(stored) };
	}

	/**
	 * Keeps the 5-minute means that ended with no point to close them (a sandbox that stopped), once every tick that
	 * could be in them is: the stub's are taken in first (`catchUpUsage`), and nothing is settled past the time they are
	 * in to (`settleTaken`), so a 5 minutes is never closed with its later ticks still to come. The one way to settle, but
	 * for the replay's own once its ticks are in (`replay`).
	 */
	async function settleUsage(): Promise<void> {
		await catchUpUsage();
		// A replay begun meanwhile settles when it ends.
		if (replaying !== undefined) return;
		await settleTaken();
	}

	/**
	 * Settles what the series hold, as of the time the backend's own ticks are in to (`pulledUntil`, for a backend that
	 * makes them; else now), however long taking them in took: a 5 minutes ending after that may have ticks still to
	 * fetch. Only after the stub's ticks are in (`settleUsage`, `replay`).
	 */
	async function settleTaken(): Promise<void> {
		settledAt = now();
		const asOf = backend.usageReports === undefined ? now() : Math.min(now(), pulledUntil);
		hostSeries.settle(asOf);
		const closed = sandboxSeries.settle(asOf);
		await queueRollups(closed);
		for (const [hostId, at] of tickArrivedAt) if (at < now() - RAW_WINDOW_MS) tickArrivedAt.delete(hostId);
		// A host's backlog is minutes long: an hour without a tick, none of what it would send again is still to come.
		for (const hostId of takenSeq.keys()) if (!tickArrivedAt.has(hostId)) takenSeq.delete(hostId);
		for (const hostId of heldUsage.keys()) if (!tickArrivedAt.has(hostId)) heldUsage.delete(hostId);
	}

	/**
	 * Takes a tick from `hostId`: its own readings, and those of its sandboxes it holds. Every reading goes into its
	 * series before anything is written, so a slow write can't let the next tick in ahead of this one; `recordUsage`
	 * takes a host's ticks one at a time. `settle`: close what stopped reporting, now and then (not while replaying the
	 * stub's past ticks, whose later ones would find their 5 minutes already closed). `shared`: it came from the replica
	 * holding the host, which exports it, so this one doesn't (`UsagePoint.shared`). `exports`, instead: asked whether this
	 * replica exports it (`claimUsage`), once nothing else can stop the tick going in. It throws only before any reading
	 * is in (the lookup of the host's sandboxes, or `exports`), so a tick that failed can be taken again whole.
	 */
	async function ingest(
		hostId: string,
		report: ReportedUsage,
		how: {
			readonly known?: ReadonlySet<string>;
			readonly settle?: boolean;
			readonly shared?: boolean;
		} = {},
	): Promise<void> {
		const meta = { intervalMs: report.intervalMs };
		// The host's own time, unless its clock runs ahead: a reading stamped in the future would hold back every one after
		// it (a series takes only newer points).
		const received = now();
		const at = report.at - received > MAX_CLOCK_SKEW_MS ? received : report.at;
		// Whether the host is reporting goes by when its ticks arrive, not by its clock.
		tickArrivedAt.set(hostId, received);
		// A host reports only its own sandboxes: one covering-index read for `(id, oomKills)`, never full sandbox JSON.
		// Read before any reading goes in, so a tick it fails for has none in.
		const records =
			report.sandboxes.length === 0 || how.known !== undefined ? undefined : await sandboxRecordsOn(hostId);
		const held = report.sandboxes.length === 0 ? new Set<string>() : (how.known ?? new Set(records?.keys()));
		const shared = how.shared === true;
		// Numbered ticks from this host carry claim metadata for export-time deduplication (`sampleUsage`), avoiding a
		// `usageClaims` write on every 5 s tick while staying exact across two gateways, crashes and rolling upgrades.
		const tickClaim =
			!shared && report.seq !== undefined && report.run !== undefined
				? {
						id: usageClaimId(hostId, report.run, report.seq),
						hostId,
						keepUntil: received + Math.max(HOUR_MS, 2 * MAX_HELD_USAGE * report.intervalMs),
					}
				: undefined;
		hostSeries.add(
			hostId,
			{
				at,
				cpu: report.host.cpu,
				memUsedBytes: report.host.memUsedBytes,
				diskUsedBytes: report.host.diskUsedBytes,
			},
			{ ...meta, memTotalBytes: report.host.memTotalBytes, diskTotalBytes: report.host.diskTotalBytes },
		);
		if (report.sandboxes.length > 0) {
			const closed: ClosedRollup[] = [];
			const oomCounts: { readonly id: string; readonly count: number; readonly limit: number }[] = [];
			for (const reading of report.sandboxes) {
				if (!held.has(reading.id)) continue;
				// The last disk size a reading had: one without (a guest that didn't answer in time) keeps it.
				const diskTotal = reading.diskTotalBytes ?? sandboxSeries.meta(reading.id)?.diskTotalBytes;
				// Whether the series takes it (only a point newer than its newest): an older one leaves the OOM count be.
				const before = sandboxSeries.latest(reading.id);
				const inOrder = Number.isFinite(at) && (before === undefined || Math.round(at) > before.at);
				const rollup = sandboxSeries.add(
					reading.id,
					{
						at,
						cpu: reading.cpu,
						memUsedBytes: reading.memUsedBytes,
						...(reading.diskUsedBytes === undefined
							? { diskUsedBytes: 0, noDisk: true }
							: { diskUsedBytes: reading.diskUsedBytes }),
						...(reading.ioPressure === undefined ? {} : { ioPressure: reading.ioPressure }),
						...guestMemoryOf(reading),
						...(shared ? { shared: true } : {}),
						...(tickClaim === undefined ? {} : { claim: tickClaim }),
					},
					{
						...meta,
						memLimitBytes: reading.memLimitBytes,
						...(diskTotal === undefined ? {} : { diskTotalBytes: diskTotal }),
					},
				);
				if (rollup !== undefined) closed.push({ key: reading.id, rollup });
				// Another replica's tick is that replica's to count. A count its record keeps already, as read for this tick,
				// needs nothing, unless an event for it is still to be stored.
				const count = reading.oomKills;
				const kept = records?.get(reading.id)?.oomKills;
				const due =
					records === undefined ||
					kept === undefined ||
					kept.pending !== undefined ||
					(kept.unreported ?? 0) > 0 ||
					(count !== kept.count && Math.round(at) > kept.at);
				if (inOrder && !shared && count !== undefined && due) {
					oomCounts.push({ id: reading.id, count, limit: reading.memLimitBytes });
				}
			}
			// Closed 5-minute chart history is made from already-acknowledged ticks and never fails a tick, so persist it
			// after the host's acknowledgement rather than stalling `usage.ack` and subsequent ticks behind it.
			if (closed.length > 0) keepGoing(queueRollups(closed), "usage.rollups");
			for (const each of oomCounts) {
				// Not taken: its record is as it was, so the next reading tries again.
				await takeOOMKills(each.id, each.count, Math.round(at), each.limit).catch(() => undefined);
			}
		}
		// The tick is in: settling runs in the background so it never holds up the host's acknowledgement.
		if (how.settle !== false && now() - settledAt >= SETTLE_EVERY_MS) {
			settledAt = now();
			keepGoing(settleUsage(), "usage.settle");
		}
	}

	/**
	 * Takes a sandbox's guest's OOM-kill count since boot, read at `at`, against the one its record keeps
	 * (`StoredSandbox.oomKills`), which every gateway shares: so a rise is counted once, whichever gateway the host is on
	 * and however its readings were passed between them. The first count it keeps is a starting point (kills before it are
	 * not new); one lower than kept means the VM booted again since, so all of it is new; a reading no newer than the one
	 * kept is left out.
	 *
	 * One path for every reading, in one write: a newer, different count moves the count on and adds its kills to
	 * `unreported` (a rise, or a reset's whole count), whatever is pending; then, with no event pending, what is
	 * unreported becomes a pending `sandbox.oom_kill`, with its event's ID and all it says. The pending event is then
	 * stored under that ID and cleared, and each later reading stores it again until it is (written over under its ID,
	 * never changed). So no reading's kills are dropped, an event once tried never says anything else on any gateway,
	 * and none is lost to a write that failed.
	 */
	async function takeOOMKills(sandboxId: string, count: number, at: number, memLimitBytes: number): Promise<void> {
		let record: StoredSandbox | undefined;
		let pending: OOMPending | undefined;
		const written = await store.sandboxes.update(sandboxId, (current) => {
			record = current;
			pending = undefined;
			if (current.state === "deleted" || current.state === "deleting") return undefined;
			const kept = current.oomKills;
			if (kept === undefined) return { ...current, oomKills: { count, at } };
			// 1. The reading, if newer and different: the count moves on, and the kills it adds are unreported.
			const moves = at > kept.at && count !== kept.count;
			const added = !moves ? 0 : count < kept.count ? count : count - kept.count;
			let unreported = (kept.unreported ?? 0) + added;
			// 2. With no event pending, what is unreported becomes one, never changed after.
			pending = kept.pending;
			if (pending === undefined && unreported > 0) {
				pending = { eventId: randomId("evt"), kills: unreported, memLimitBytes, at: moves ? at : kept.at };
				unreported = 0;
			}
			if (!moves && pending === kept.pending) return undefined;
			return {
				...current,
				oomKills: {
					count: moves ? count : kept.count,
					at: moves ? at : kept.at,
					...(unreported > 0 ? { unreported } : {}),
					...(pending === undefined ? {} : { pending }),
				},
			};
		});
		const sandbox = written ?? record;
		const due: OOMPending | undefined = pending;
		if (sandbox === undefined || due === undefined) return;
		const memory = due.memLimitBytes > 0 ? ` (${Math.round((due.memLimitBytes / 1024 ** 3) * 10) / 10} GB)` : "";
		const processes = due.kills === 1 ? "a process" : `${due.kills} processes`;
		await emit(
			"sandbox.oom_kill",
			sandbox.accountId,
			{
				sandbox,
				data: {
					oomKills: due.kills,
					reason: `It ran out of memory${memory}, and its kernel killed ${processes}. Give it more memory, or run less at once.`,
				},
			},
			due.eventId,
		);
		// Cleared once stored; kills unreported since stay, for the next reading to make an event of.
		await store.sandboxes.update(sandboxId, (current) => {
			const kept = current.oomKills;
			if (kept?.pending?.eventId !== due.eventId) return undefined;
			const { pending: _, ...rest } = kept;
			return { ...current, oomKills: rest };
		});
	}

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

	/** A reading's guest memory figures, those it has, for its series. */
	const guestMemoryOf = (reading: ReportedUsage["sandboxes"][number]) => ({
		...(reading.oomKills === undefined ? {} : { oomKills: reading.oomKills }),
		...(reading.memPressureSome === undefined ? {} : { memPressureSome: reading.memPressureSome }),
		...(reading.memPressureFull === undefined ? {} : { memPressureFull: reading.memPressureFull }),
	});

	/** Each host's tick being taken, so the next waits for it (`recordUsage`). */
	const ingesting = new Map<string, Promise<void>>();

	/**
	 * Whether a numbered tick is one already taken: its run's, at or before the newest taken. A series takes only newer
	 * points too, but a tick stamped with this process's clock (its host's ran ahead, `MAX_CLOCK_SKEW_MS`) would get a
	 * new time each time it came, and this doesn't depend on it.
	 */
	const takenAlready = (hostId: string, report: ReportedUsage): boolean => {
		if (report.seq === undefined || report.run === undefined) return false;
		const taken = takenSeq.get(hostId)?.get(report.run);
		return taken !== undefined && report.seq <= taken;
	};

	/** Notes a numbered tick as taken (`takenSeq`), its run as the host's newest. */
	const noteTaken = (hostId: string, report: NumberedUsage): void => {
		const runs = takenSeq.get(hostId) ?? new Map<string, number>();
		const taken = runs.get(report.run);
		if (taken !== undefined && taken >= report.seq) return;
		runs.delete(report.run);
		runs.set(report.run, report.seq);
		for (const run of runs.keys()) if (runs.size > MAX_RUNS_KEPT) runs.delete(run);
		takenSeq.set(hostId, runs);
	};

	/**
	 * Claims a numbered tick from its host for this process to export (`StoredUsageClaim`), and answers whether the claim
	 * is its own: made now, or by this process before (a claim written whose answer was lost, tried again). A claim of
	 * another's means that replica took the tick and exports it.
	 */
	async function claimUsageTick(tick: {
		readonly id: string;
		readonly hostId: string;
		readonly keepUntil: number;
	}): Promise<boolean> {
		const claim: StoredUsageClaim = { id: tick.id, hostId: tick.hostId, owner: usageOwner, keepUntil: tick.keepUntil };
		for (let attempt = 0; attempt < 2; attempt += 1) {
			if (await store.usageClaims.insert(claim)) return true;
			const current = await store.usageClaims.get(tick.id);
			// None any more (removed between the two, long past): claim it afresh.
			if (current !== undefined) return current.owner === usageOwner;
		}
		return false;
	}

	/**
	 * Removes the claims to ticks no host can send again, at most once an hour (`settleTaken`): in the background, so no
	 * tick and no export waits for it, a batch at a time, and stopped by `close`.
	 */
	function sweepUsageClaims(): void {
		if (now() - claimsSweptAt < HOUR_MS) return;
		claimsSweptAt = now();
		keepGoing(
			(async () => {
				while (!closed.aborted) {
					const removed = await store.pruneUsageClaims(now(), CLAIM_SWEEP_BATCH).catch(() => 0);
					if (removed < CLAIM_SWEEP_BATCH) break;
					await new Promise((resolve) => setTimeout(resolve, CLAIM_SWEEP_PAUSE_MS));
				}
			})(),
			"usage-claims",
		);
	}

	/**
	 * Takes a numbered tick unless it is taken already: exported here only if this process claims it (`claimUsage`),
	 * which it does once nothing else can stop the tick going in, so a claim made is a tick in.
	 */
	async function takeNumbered(hostId: string, entry: HeldUsage): Promise<void> {
		if (takenAlready(hostId, entry.report)) return;
		await ingest(hostId, entry.report, { shared: entry.shared });
		noteTaken(hostId, entry.report);
	}

	/** Takes the host's held ticks, oldest first; one that fails again stays, with every one after it. */
	async function takeHeld(hostId: string): Promise<void> {
		const held = heldUsage.get(hostId);
		while (held !== undefined && held.length > 0) {
			const [next] = held;
			if (next !== undefined) await takeNumbered(hostId, next);
			held.shift();
		}
		heldUsage.delete(hostId);
	}

	/** Holds a numbered tick that couldn't be taken, behind those held already, at most MAX_HELD_USAGE of them. */
	function hold(hostId: string, entry: HeldUsage): void {
		const held = heldUsage.get(hostId) ?? [];
		const { run, seq } = entry.report;
		if (held.some((each) => each.report.run === run && each.report.seq === seq)) return;
		held.push(entry);
		if (held.length > MAX_HELD_USAGE) held.splice(0, held.length - MAX_HELD_USAGE);
		heldUsage.set(hostId, held);
	}

	/**
	 * Takes a host's tick after the one before it from the same host. A numbered tick taken already isn't taken again,
	 * and one that can't be taken (the store failing) is held, with every numbered tick after it, until they can be, in
	 * order: so a tick's promise resolves only once it and every numbered tick before it from the host are in, which is
	 * what makes the hub's cumulative `usage.ack` true, and no later point gets into a series ahead of a held one (which
	 * the series would then refuse as older). The held ones are tried again before each tick and each export.
	 */
	function ingestInTurn(hostId: string, report: ReportedUsage, shared: boolean): Promise<void> {
		return inTurn(hostId, async () => {
			if (report.seq === undefined || report.run === undefined) {
				await ingest(hostId, report, { shared });
				return;
			}
			const entry: HeldUsage = { report: { ...report, seq: report.seq, run: report.run }, shared };
			try {
				await takeHeld(hostId);
				await takeNumbered(hostId, entry);
			} catch (error) {
				hold(hostId, entry);
				throw error;
			}
		});
	}

	/** Tries every host's held ticks again, each in its host's turn (before an export). */
	async function retryHeldUsage(): Promise<void> {
		await Promise.all(
			[...heldUsage.keys()].map((hostId) => inTurn(hostId, () => takeHeld(hostId)).catch(() => undefined)),
		);
	}

	/** Runs `work` after the host's tick before it, and before its next. */
	function inTurn(hostId: string, work: () => Promise<void>): Promise<void> {
		const before = ingesting.get(hostId) ?? Promise.resolve();
		const turn = before.then(work);
		const settled = turn.catch(() => undefined);
		ingesting.set(hostId, settled);
		void settled.then(() => {
			if (ingesting.get(hostId) === settled) ingesting.delete(hostId);
		});
		return turn;
	}

	/**
	 * Brings in the ticks a backend makes itself (the stub's), since the last time: at most once per tick's interval,
	 * on reads, so its graphs move with no timer running.
	 */
	async function catchUpUsage(): Promise<boolean> {
		const reportsOf = backend.usageReports;
		if (reportsOf === undefined) return false;
		// One at a time: a caller while one is under way waits for it, so none reads (or settles) half a replay.
		if (replaying !== undefined) {
			await replaying;
			return true;
		}
		const until = now();
		if (until - pulledUntil < USAGE_INTERVAL_MS) return false;
		const since = pulledUntil;
		pulledUntil = until;
		const run = replay(() => reportsOf(since, until)).finally(() => {
			if (replaying === run) replaying = undefined;
		});
		replaying = run;
		await run;
		return true;
	}

	/** Takes the stub's past ticks in order, then settles what they left closed. */
	async function replay(reportsOf: () => Promise<readonly BackendUsageReport[]>): Promise<void> {
		const reports = await reportsOf().catch(() => []);
		const held = new Map<string, ReadonlySet<string>>();
		for (const report of reports) {
			let known: ReadonlySet<string> | undefined;
			if (report.sandboxes.length > 0) {
				known = held.get(report.hostId);
				if (known === undefined) {
					known = await sandboxesOn(report.hostId).catch(() => new Set<string>());
					held.set(report.hostId, known);
				}
			}
			await ingest(report.hostId, report, { ...(known === undefined ? {} : { known }), settle: false }).catch(
				() => undefined,
			);
		}
		// Once every past tick is in: only now can a 5 minutes be closed for want of more.
		if (reports.length > 0 && now() - settledAt >= SETTLE_EVERY_MS) await settleTaken();
	}

	/**
	 * The sandboxes placed on a host and not deleted, by ID: projected `(id, oomKills)` via covering index on SQLite,
	 * never loading full sandbox JSON or deleted history.
	 */
	async function sandboxRecordsOn(hostId: string): Promise<ReadonlyMap<string, HostSandboxUsageInfo>> {
		return new Map((await store.listHostSandboxesForUsage(hostId)).map((sandbox) => [sandbox.id, sandbox]));
	}

	/** The sandboxes placed on a host and not deleted, read as `sandboxRecordsOn` reads them. */
	async function sandboxesOn(hostId: string): Promise<ReadonlySet<string>> {
		return new Set((await store.listHostSandboxesForUsage(hostId)).map((sandbox) => sandbox.id));
	}

	/** Whether a sandbox's host sends its readings: then none is read by running a command in the sandbox. */
	const hostReports = (hostId: string | undefined) => {
		const arrived = hostId === undefined ? undefined : tickArrivedAt.get(hostId);
		if (hostId === undefined || arrived === undefined) return false;
		const intervalMs = hostSeries.meta(hostId)?.intervalMs ?? USAGE_INTERVAL_MS;
		return now() - arrived <= Math.max(3 * intervalMs, REPORTING_WITHIN_MS);
	};

	/**
	 * The hosts the backend names, read once however many sandboxes ask (`readUsage`); `undefined` when they can't be read.
	 */
	function hostsOnce(): () => Promise<readonly BackendHost[] | undefined> {
		let hosts: Promise<readonly BackendHost[] | undefined> | undefined;
		return () => {
			hosts ??= backend.capabilities().then(
				(capabilities) => capabilities.hosts,
				() => undefined,
			);
			return hosts;
		};
	}

	/**
	 * The fallback for a host that doesn't send its readings (an older kantel-host): one reading by running a command in
	 * the sandbox, at most once per `minGapMs`, added to its series as a host's tick would be. Never for a host that says
	 * it sends them (`usage`), even while its ticks are late: they wait on the host while it can't reach the control plane
	 * and come when it can, and a reading here, stamped later than they are, would keep them out of the series (it takes
	 * only newer points). Nor when the hosts can't be read: the host may well be one that sends them. Answers whether it
	 * closed a 5-minute mean, which is written in the sandbox's record.
	 */
	async function readUsage(
		sandbox: ReadSandbox,
		minGapMs: number,
		hosts: () => Promise<readonly BackendHost[] | undefined> = hostsOnce(),
	): Promise<boolean> {
		if (sandbox.state !== "running" || hostReports(sandbox.hostId)) return false;
		const at = now();
		if (at - (fallbackReadAt.get(sandbox.id) ?? Number.NEGATIVE_INFINITY) < minGapMs) return false;
		fallbackReadAt.set(sandbox.id, at);
		const known = await hosts();
		if (known === undefined) return false;
		const host = known.find((each) => each.id === sandbox.hostId);
		if (host?.features?.includes(USAGE_FEATURE) === true) return false;
		const reading = await backend.usage(sandbox.id).catch(() => undefined);
		if (reading === undefined) return false;
		const limit = sandbox.resources?.memoryMb === undefined ? {} : { memLimitBytes: sandbox.resources.memoryMb * MIB };
		const closed = sandboxSeries.add(
			sandbox.id,
			{ at, cpu: reading.cpu, memUsedBytes: reading.memoryBytes, diskUsedBytes: 0, noDisk: true },
			{ intervalMs: FALLBACK_INTERVAL_MS, ...limit },
		);
		if (closed !== undefined) await queueRollups([{ key: sandbox.id, rollup: closed }]);
		return closed !== undefined;
	}

	/**
	 * A sandbox's sparklines: its kept 5-minute means and the one under way, the newest `SPARKLINE_POINTS`.
	 */
	function sparklines(sandbox: ListedSandbox): { recentCpu: number[]; recentMemory: number[] } {
		return viewSparklines(sandbox, sandbox.state === "deleted" ? undefined : sandboxSeries.partial(sandbox.id));
	}

	/** A sandbox's kept 5-minute means, and the one under way in this process's memory, if any. */
	function withPartial(sandbox: ReadSandbox, stored?: readonly StoredSample[]): readonly StoredSample[] {
		const base = stored === undefined ? sandbox.samples : mergeSampleLists(stored, sandbox.samples);
		const partial = sandbox.state === "deleted" ? undefined : sandboxSeries.partial(sandbox.id);
		const last = base[base.length - 1];
		if (partial === undefined || (last !== undefined && partial.at <= last.at)) return base;
		return [...base, rollupToSample(partial)];
	}

	/** A sandbox's readings after `since` as they came, and what they are out of: its memory and its disk. */
	function readingsView(
		sandbox: ReadSandbox,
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

	/** A sandbox's peak with a 5-minute mean's highest readings in it: `peak` itself where they are no higher. */
	function peakWith(
		peak: StoredPeak | undefined,
		rollup: Pick<Rollup, "memMaxBytes" | "memMaxAt" | "cpuMax">,
	): StoredPeak | undefined {
		const memory = peak === undefined || rollup.memMaxBytes > peak.memoryBytes;
		const cpu = peak === undefined || rollup.cpuMax > peak.cpu;
		if (!memory && !cpu) return peak;
		return {
			memoryBytes: memory ? rollup.memMaxBytes : peak.memoryBytes,
			memoryAt: memory ? rollup.memMaxAt : peak.memoryAt,
			cpu: cpu ? rollup.cpuMax : peak.cpu,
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
			// The 5 minutes just closed, once they are written, but not for long: other hosts' are in the same queue.
			const over = delay(ROLLUP_WAIT_MS);
			await Promise.race([rollupQueue, over.done]).finally(over.cancel);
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
		catchUpUsage,
		sweepUsageClaims,
		waitingSummaries() {
			const waiting = [...writingRollups.values(), ...waitingRollups];
			if (waiting.length === 0) return { count: 0 };
			const oldestAt = waiting.reduce((at, { rollup }) => Math.min(at, rollup.at), Number.POSITIVE_INFINITY);
			return { count: waiting.length, oldestAt };
		},
		rateOf,
		costOf,
		meanCpu,
		sparklines,
		hostSparklines,
		guestMemoryView,
		peakOf,
		peakView,

		async sampleUsage(accountIds) {
			await catchUpUsage();
			// Ticks held while the store failed go in first, so they are in this export, not left for a tick that may not come.
			await retryHeldUsage();
			if (accountIds !== undefined && accountIds.size === 0) {
				// Nobody is exporting metrics: still settle closed 5-minute means and advance cursors in memory without reading
				// sandboxes from the store.
				for (const id of sandboxSeries.keys()) {
					const from = exportedUntil.get(id) ?? now() - EXPORT_LOOKBACK_MS;
					const { points } = sandboxSeries.read(id, from);
					const last = points[points.length - 1];
					if (last !== undefined) exportedUntil.set(id, last.at);
				}
				await settleUsage();
				const kept = new Set(sandboxSeries.keys());
				for (const id of exportedUntil.keys()) if (!kept.has(id)) exportedUntil.delete(id);
				for (const id of sandboxAccount.keys()) if (!kept.has(id)) sandboxAccount.delete(id);
				return [];
			}
			const samples: TelemetryUsageSample[] = [];
			const running =
				accountIds === undefined
					? await store.sandboxes.list({ state: "running" })
					: await store.sandboxes.list({ state: "running" }, { accountId: [...accountIds] });
			// The export's own timer is the fallback's pace: one read per flush for a host that doesn't send its own.
			const hosts = hostsOnce();
			for (const sandbox of running) {
				sandboxAccount.set(sandbox.id, sandbox.accountId);
				await readUsage(sandbox, 0, hosts);
			}
			const byId = new Map(running.map((sandbox) => [sandbox.id, sandbox]));
			// Cache tick claim outcomes across sandboxes sharing the same host tick in this export pass.
			const claimedInPass = new Map<string, boolean>();
			// Every reading not yet taken, whatever the sandbox's state now: one that stopped since still sends what it had.
			for (const id of sandboxSeries.keys()) {
				// A sandbox the export hasn't taken from yet (this process just began exporting): its last few minutes, not
				// the hour kept.
				const from = exportedUntil.get(id) ?? now() - EXPORT_LOOKBACK_MS;
				const { points } = sandboxSeries.read(id, from);
				const last = points[points.length - 1];
				if (last === undefined) continue;
				// What another replica passed on, the one holding the host exports. A host that moved between replicas leaves
				// each its own points to send, and a newer passed-on point doesn't skip an older one taken here.
				const taken = points.filter((point) => point.shared !== true);
				if (taken.length === 0) {
					exportedUntil.set(id, last.at);
					continue;
				}
				const cachedAccount = byId.get(id)?.accountId ?? sandboxAccount.get(id);
				if (accountIds !== undefined && cachedAccount !== undefined && !accountIds.has(cachedAccount)) {
					exportedUntil.set(id, last.at);
					continue;
				}
				const sandbox = byId.get(id) ?? (await store.sandboxes.get(id));
				if (sandbox === undefined) {
					exportedUntil.set(id, last.at);
					continue;
				}
				sandboxAccount.set(id, sandbox.accountId);
				if (accountIds !== undefined && !accountIds.has(sandbox.accountId)) {
					exportedUntil.set(id, last.at);
					continue;
				}
				let until = last.at;
				for (const point of taken) {
					if (point.claim !== undefined) {
						// Not known whose it is, as the store failed: it and what follows are left for the next export.
						const mine =
							claimedInPass.get(point.claim.id) ?? (await claimUsageTick(point.claim).catch(() => undefined));
						if (mine === undefined) {
							until = point.at - 1;
							break;
						}
						claimedInPass.set(point.claim.id, mine);
						if (!mine) continue;
					}
					samples.push({
						accountId: sandbox.accountId,
						sandboxId: sandbox.id,
						sandboxType: sandbox.type,
						cpu: point.cpu,
						memoryBytes: point.memUsedBytes,
						runningSeconds: runningMs(sandbox.runs, 0, point.at) / 1000,
						at: point.at,
						startedAt: sandbox.startedAt,
					});
				}
				exportedUntil.set(id, until);
			}
			await settleUsage();
			if (claimedInPass.size > 0) sweepUsageClaims();
			// A cursor lasts as long as its series' points, so a sandbox resumed within the hour doesn't send them again.
			const kept = new Set(sandboxSeries.keys());
			for (const id of exportedUntil.keys()) if (!kept.has(id)) exportedUntil.delete(id);
			for (const id of sandboxAccount.keys()) if (!kept.has(id)) sandboxAccount.delete(id);
			for (const id of fallbackReadAt.keys()) if (!byId.has(id)) fallbackReadAt.delete(id);
			return samples;
		},

		recordUsage(hostId, report, how) {
			return ingestInTurn(hostId, report, how?.shared === true);
		},
	};
}
