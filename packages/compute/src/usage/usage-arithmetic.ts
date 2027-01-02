/**
 * The arithmetic of usage: what an hour of running costs, how long runs lasted, and means and peaks made of kept
 * samples (`sandbox-samples.ts` merges and summarises those). Pure functions.
 */
import type { computeSchema } from "@kantel/api";
import { summarizeSamples } from "../sandbox-samples.ts";
import type { RunPeriod, StoredPeak, StoredSample, StoredSandbox, StoredSandboxSamples } from "../store.ts";
import { HOUR_MS } from "../util.ts";
import { ROLLUP_MS, type Rollup } from "./usage-series.ts";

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

/** The usage readings kept per sandbox: a day of 5-minute means. */
export const MAX_SAMPLES = 288;
/** The hourly means kept per sandbox before its day of 5-minute ones (`keptSamples`): six more days, a week in all. */
export const HOURLY_SAMPLES = 144;
/** How far apart readings are taken by running a command in a sandbox, for a host that doesn't send its own. */
export const FALLBACK_INTERVAL_MS = 60_000;
export const MIB = 1024 * 1024;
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

/**
 * What `runs` cost over `[from, to)`: each at its own rate where it has one (an upgraded isolate's run before its
 * upgrade, priced as the isolate it was), else at `rate`, its sandbox's now.
 */
export function runningCost(runs: readonly RunPeriod[], from: number, to: number, rate: number): number {
	let cost = 0;
	for (const run of runs) cost += (runningMs([run], from, to) / HOUR_MS) * (run.ratePerHour ?? rate);
	return cost;
}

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
 * Of `items`, those that may touch `[from, to)`, for spans asked for in order, oldest first: `startOf` is when one
 * begins, and `isOver` whether one has ended by a time. One pass over all of them where they are ordered by their start;
 * all of them each time where they aren't.
 */
function sweep<T>(
	items: readonly T[],
	startOf: (item: T) => number,
	isOver: (item: T, by: number) => boolean,
): (from: number, to: number) => readonly T[] {
	const ordered = items.every((item, index) => index === 0 || startOf(items[index - 1] as T) <= startOf(item));
	if (!ordered) return () => items;
	let first = 0;
	let end = 0;
	return (from, to) => {
		while (first < items.length && isOver(items[first] as T, from)) first += 1;
		while (end < items.length && startOf(items[end] as T) < to) end += 1;
		return items.slice(first, end);
	};
}

/** Usage points over `[start, at)`, one for each `intervalMs`: their running time and cost add up to the span's. */
export function usageBuckets(
	samples: readonly StoredSample[],
	runs: readonly RunPeriod[],
	rate: number,
	start: number,
	at: number,
	intervalMs: number,
): computeSchema.SandboxUsagePoint[] {
	const samplesIn = sweep(
		samples,
		(sample) => sample.at,
		// A single reading counts where it was taken; a mean, over the time it covers (`spanMean`).
		(sample, by) => (sample.readings === undefined ? sample.at < by : sample.at + (sample.spanMs ?? ROLLUP_MS) <= by),
	);
	const runsIn = sweep(
		runs,
		(run) => run.from,
		(run, by) => run.to !== undefined && run.to <= by,
	);
	const points: computeSchema.SandboxUsagePoint[] = [];
	for (let from = start; from < at; from += intervalMs) {
		const to = Math.min(from + intervalMs, at);
		const ran = runsIn(from, to);
		const mean = spanMean(samplesIn(from, to), from, to);
		points.push({
			at: from,
			cpu: Math.min(1, mean.cpu),
			memoryMb: round(mean.memoryMb),
			runningSeconds: round(runningMs(ran, from, to) / 1000),
			cost: round(runningCost(ran, from, to, rate)),
			measured: mean.measured,
			...(mean.cpuMax === undefined ? {} : { cpuMax: Math.min(1, mean.cpuMax) }),
			...(mean.memoryMbMax === undefined ? {} : { memoryMbMax: round(mean.memoryMbMax) }),
			...(mean.diskMb === undefined ? {} : { diskUsedBytes: Math.round(mean.diskMb * MIB) }),
			...(mean.io === undefined ? {} : { ioPressure: Math.min(1, mean.io) }),
		});
	}
	return points;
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

/** A sandbox's peak with a 5-minute mean's highest readings in it: `peak` itself where they are no higher. */
export function peakWith(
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

/**
 * `sandbox` with the summary of its samples as `stored`, and the highest of them in its peak: `sandbox` itself where
 * its summary is of these or later ones, which another gateway may have stored first.
 */
export function withSummaryOf(sandbox: StoredSandbox, stored: StoredSandboxSamples): StoredSandbox {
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
