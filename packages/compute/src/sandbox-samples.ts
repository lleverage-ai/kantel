/**
 * Pure helpers for a sandbox's separated metric samples (`StoredSandboxSamples`), its compact view summary
 * (`StoredSampleSummary`) kept on `StoredSandbox`, and rolling-upgrade merging with legacy `StoredSandbox.samples`.
 *
 * A day of 5-minute means plus six days of hourly means is ~45–70 KiB of JSON, whereas the sandbox record itself is
 * ~1 KiB. Keeping the full history in `kind = 'sandboxSamples'` keeps every sandbox mutation and list read tiny while
 * leaving `StoredSandbox.samples` as `[]` so older gateways during a rolling upgrade or rollback never crash and any
 * rollups an older gateway writes into `StoredSandbox.samples` merge cleanly when read or updated by a newer one.
 */
import type { StoredSample, StoredSampleSummary, StoredSandbox, StoredSandboxSamples } from "./store.ts";
import { ROLLUP_MS, type Rollup, SPARKLINE_POINTS } from "./usage/usage-series.ts";

const MIB = 1024 * 1024;
const FALLBACK_INTERVAL_MS = 60_000;

/** A single 5-minute mean as stored (`StoredSample`). */
export function rollupToSample(rollup: Rollup): StoredSample {
	return {
		at: rollup.at,
		cpu: rollup.cpu,
		memoryMb: rollup.memUsedBytes / MIB,
		cpuMax: rollup.cpuMax,
		memoryMbMax: rollup.memMaxBytes / MIB,
		...(rollup.noDisk === true ? {} : { diskMb: rollup.diskUsedBytes / MIB }),
		...(rollup.ioPressure === undefined ? {} : { io: rollup.ioPressure }),
		readings: rollup.readings,
		...(rollup.noDisk === true || rollup.diskReadings === rollup.readings ? {} : { diskReadings: rollup.diskReadings }),
		...(rollup.ioPressure === undefined || rollup.ioReadings === rollup.readings
			? {}
			: { ioReadings: rollup.ioReadings }),
	};
}

/** `mean` with the higher of `a`'s and `b`'s highest CPU and memory (a mean stands for its own where it has none). */
export function sampleWithHighest(mean: StoredSample, a: StoredSample, b: StoredSample): StoredSample {
	const cpuMax = Math.max(a.cpuMax ?? a.cpu, b.cpuMax ?? b.cpu);
	const memoryMbMax = Math.max(a.memoryMbMax ?? a.memoryMb, b.memoryMbMax ?? b.memoryMb);
	if (mean.cpuMax === cpuMax && mean.memoryMbMax === memoryMbMax) return mean;
	return { ...mean, cpuMax, memoryMbMax };
}

/** Merges two samples sharing the same `at`: keeps the fuller mean with the highest peaks of both. */
function mergeSameAt(existing: StoredSample, incoming: StoredSample): StoredSample {
	const existingReadings = existing.readings ?? Number.POSITIVE_INFINITY;
	const incomingReadings = incoming.readings ?? Number.POSITIVE_INFINITY;
	const fuller = existingReadings >= incomingReadings ? existing : incoming;
	return sampleWithHighest(fuller, existing, incoming);
}

/**
 * Merges `incoming` samples into `base` (oldest first), deduplicating equal `at` entries by keeping the fuller mean
 * with the highest peaks of both. Used to combine separated `sandboxSamples` with any legacy `sandbox.samples` written
 * before upgrade or by an older replica during a rolling upgrade.
 */
export function mergeSampleLists(
	base: readonly StoredSample[],
	incoming: readonly StoredSample[],
): readonly StoredSample[] {
	if (incoming.length === 0) return base;
	if (base.length === 0) return incoming;
	const byAt = new Map<number, StoredSample>();
	for (const sample of base) byAt.set(sample.at, sample);
	for (const sample of incoming) {
		const there = byAt.get(sample.at);
		byAt.set(sample.at, there === undefined ? sample : mergeSameAt(there, sample));
	}
	return [...byAt.values()].sort((a, b) => a.at - b.at);
}

/**
 * Inserts or merges a closed 5-minute `rollup` into `existing`, in its place by time (one written late, its first write
 * having failed, comes after later ones), applying `fold` to one added. Answers whether anything changed so callers skip
 * redundant writes. One whose time an hourly mean covers already changes nothing.
 */
export function applyRollupToSamples(
	existing: readonly StoredSample[],
	rollup: Rollup,
	fold: (samples: readonly StoredSample[]) => StoredSample[],
): { readonly samples: readonly StoredSample[]; readonly changed: boolean } {
	const sample = rollupToSample(rollup);
	const index = existing.findIndex((each) => each.at >= rollup.at);
	if (index === -1) return { samples: fold([...existing, sample]), changed: true };
	const there = existing[index];
	if (there?.at !== rollup.at) {
		const before = existing[index - 1];
		if (before?.spanMs !== undefined && before.at + before.spanMs > rollup.at) {
			return { samples: existing, changed: false };
		}
		return { samples: fold([...existing.slice(0, index), sample, ...existing.slice(index)]), changed: true };
	}
	const merged = mergeSameAt(there, sample);
	if (merged === there) return { samples: existing, changed: false };
	return {
		samples: existing.map((each, at) => (at === index ? merged : each)),
		changed: true,
	};
}

/** Duration a closed stored sample covers in `spanMean(samples, 0, now)` once closed. */
function sampleWeightMs(sample: StoredSample): number {
	return sample.readings !== undefined ? (sample.spanMs ?? ROLLUP_MS) : FALLBACK_INTERVAL_MS;
}

/** Compact summary kept on `StoredSandbox` so `sandboxView` renders sparklines and `cpuSeconds` without loading full samples. */
export function summarizeSamples({
	samples,
	revision,
}: Pick<StoredSandboxSamples, "samples" | "revision">): StoredSampleSummary | undefined {
	const last = samples[samples.length - 1];
	if (last === undefined) return undefined;
	let weightMs = 0;
	let cpuWeighted = 0;
	for (const sample of samples) {
		const w = sampleWeightMs(sample);
		weightMs += w;
		cpuWeighted += w * sample.cpu;
	}
	const recent = samples.slice(-SPARKLINE_POINTS).map((sample) => ({
		at: sample.at,
		cpu: sample.cpu,
		memoryMb: sample.memoryMb,
	}));
	return { cpuWeighted, weightMs, recent, lastAt: last.at, ...(revision === undefined ? {} : { revision }) };
}

/** Sparklines from `sampleSummary` (plus any newer legacy `sandbox.samples` and the live in-memory partial rollup). */
export function viewSparklines(
	sandbox: Pick<StoredSandbox, "samples" | "sampleSummary">,
	partial: Rollup | undefined,
): { readonly recentCpu: number[]; readonly recentMemory: number[] } {
	const summary = sandbox.sampleSummary;
	const base: { readonly at: number; readonly cpu: number; readonly memoryMb: number }[] =
		summary === undefined
			? sandbox.samples.slice(-SPARKLINE_POINTS)
			: sandbox.samples.length === 0
				? [...summary.recent]
				: [...summary.recent, ...sandbox.samples.filter((sample) => sample.at > summary.lastAt)].slice(
						-SPARKLINE_POINTS,
					);
	const last = base[base.length - 1];
	const points =
		partial !== undefined && (last === undefined || partial.at > last.at)
			? [...base, { at: partial.at, cpu: partial.cpu, memoryMb: partial.memUsedBytes / MIB }].slice(-SPARKLINE_POINTS)
			: base;
	return {
		recentCpu: points.map((sample) => sample.cpu),
		recentMemory: points.map((sample) => Math.round(sample.memoryMb * MIB)),
	};
}

/** Mean CPU over `[0, to)` from `sampleSummary` + any newer legacy `sandbox.samples` + the live partial rollup. */
export function viewMeanCpu(
	sandbox: Pick<StoredSandbox, "samples" | "sampleSummary">,
	partial: Rollup | undefined,
	to: number,
): number {
	const summary = sandbox.sampleSummary;
	let weightMs = summary?.weightMs ?? 0;
	let cpuWeighted = summary?.cpuWeighted ?? 0;
	let lastAt = summary?.lastAt ?? Number.NEGATIVE_INFINITY;
	const extras =
		summary === undefined ? sandbox.samples : sandbox.samples.filter((sample) => sample.at > summary.lastAt);
	for (const sample of extras) {
		const covered =
			sample.readings !== undefined
				? Math.min(to, sample.at + (sample.spanMs ?? ROLLUP_MS)) - Math.max(0, sample.at)
				: sample.at >= 0 && sample.at < to
					? FALLBACK_INTERVAL_MS
					: 0;
		if (covered <= 0) continue;
		weightMs += covered;
		cpuWeighted += covered * sample.cpu;
		if (sample.at > lastAt) lastAt = sample.at;
	}
	if (partial !== undefined && partial.at > lastAt) {
		const covered = Math.min(to, partial.at + ROLLUP_MS) - Math.max(0, partial.at);
		if (covered > 0) {
			weightMs += covered;
			cpuWeighted += covered * partial.cpu;
		}
	}
	return weightMs === 0 ? 0 : cpuWeighted / weightMs;
}
