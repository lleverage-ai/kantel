/**
 * Closed 5-minute means, written into sandboxes' records: queued in memory, then kept a few at a time, each in its
 * sandbox's samples with the summary and peak on the sandbox itself. It needs the store, and keeps the means not
 * written yet.
 */
import type { SandboxRecords } from "./sandbox-records.ts";
import { applyRollupToSamples, mergeSampleLists } from "./sandbox-samples.ts";
import type { ComputeStore, StoredSample, StoredSandboxSamples } from "./store.ts";
import { keptSamples, peakWith, withSummaryOf } from "./usage-arithmetic.ts";
import type { Rollup } from "./usage-series.ts";

/** The most closed 5-minute means waiting in memory to be written: over half an hour of 1,000 sandboxes'. */
export const ROLLUPS_WAITING_MAX = 10_000;
/** How many of them are taken to be written at a time, and how many written at once (`writeRollups`). */
const ROLLUP_BATCH = 64;
const ROLLUP_CONCURRENCY = 8;

/** A sandbox's closed 5-minute mean, by the sandbox's ID. */
export interface ClosedRollup {
	readonly key: string;
	readonly rollup: Rollup;
}
/** The closed 5-minute means not written yet: how many, and when the oldest's 5 minutes began. */
export interface WaitingSummaries {
	readonly count: number;
	readonly oldestAt?: number;
}

export interface UsageRollupsOptions {
	readonly store: Pick<ComputeStore, "sandboxes" | "sandboxSamples">;
	readonly records: Pick<SandboxRecords, "patchSandbox">;
}

export interface UsageRollups {
	/** Has closed 5-minute means written, and answers once each has been tried. */
	queueRollups(closed: readonly ClosedRollup[]): Promise<void>;
	/** Resolves once the rollups queued by now (for `sandboxId` alone when named) have been tried. */
	rollupsTried(sandboxId?: string): Promise<void>;
	/** The 5-minute means waiting to be written (`ComputeService.waitingSummaries`). */
	waitingSummaries(): WaitingSummaries;
}

export function createUsageRollups(options: UsageRollupsOptions): UsageRollups {
	const { store } = options;
	const { patchSandbox } = options.records;

	/**
	 * Closed 5-minute means waiting to be written (`queueRollups`). This process's memory is the only place they are: the
	 * readings they are made of are nowhere else either, once their host is told they are in. So a process that ends
	 * without `close` loses these and the 5 minutes under way.
	 */
	const waitingRollups: ClosedRollup[] = [];
	/** Those being written now, by sandbox, and the promise settling each write. */
	const writingRollups = new Map<string, ClosedRollup>();
	const writingPromises = new Map<string, Promise<void>>();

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

	/** Writes one closed 5-minute mean, tracking it in `writingRollups` / `writingPromises`; re-queues it on failure. */
	async function tryOne(each: ClosedRollup): Promise<boolean> {
		let ok = true;
		const work = (async () => {
			try {
				await keepRollup(each.key, each.rollup);
			} catch {
				ok = false;
				waitingRollups.push(each);
			} finally {
				writingRollups.delete(each.key);
				writingPromises.delete(each.key);
			}
		})();
		writingRollups.set(each.key, each);
		writingPromises.set(each.key, work);
		await work;
		return ok;
	}

	/**
	 * Tries the first `left` means waiting, a few at a time, never two of one sandbox's at once. One that fails waits
	 * again behind the rest, for the next pass, so one that can't be written holds up no other. Where a whole batch fails
	 * the store is most likely away, and the rest are left for that pass too.
	 */
	async function writeRollups(left: number): Promise<void> {
		while (left > 0 && waitingRollups.length > 0) {
			let roundLeft = Math.min(ROLLUP_BATCH, left);
			let tried = 0;
			let failed = 0;
			const take = (): ClosedRollup | undefined => {
				if (roundLeft <= 0) return undefined;
				const index = waitingRollups.findIndex((each) => !writingRollups.has(each.key));
				if (index === -1) return undefined;
				roundLeft -= 1;
				left -= 1;
				return waitingRollups.splice(index, 1)[0];
			};
			const workers = Math.min(ROLLUP_CONCURRENCY, roundLeft);
			await Promise.all(
				Array.from({ length: workers }, async () => {
					for (let each = take(); each !== undefined; each = take()) {
						tried += 1;
						if (!(await tryOne(each))) failed += 1;
					}
				}),
			);
			if (tried === 0) {
				if (writingPromises.size === 0) return;
				await Promise.race(writingPromises.values());
				continue;
			}
			if (failed === tried) return;
		}
		if (writingPromises.size > 0) await Promise.all(writingPromises.values());
	}

	/**
	 * Resolves once every rollup queued by now for `sandboxId` (or across every sandbox when omitted) has been tried.
	 * When `sandboxId` is given, its own queued rollups run directly without waiting for other sandboxes in the queue.
	 */
	async function rollupsTried(sandboxId?: string): Promise<void> {
		if (sandboxId === undefined) return rollupQueue;
		const snapshot = new Set(waitingRollups.filter((each) => each.key === sandboxId));
		while (true) {
			const inFlight = writingPromises.get(sandboxId);
			if (inFlight !== undefined) {
				await inFlight;
				continue;
			}
			const index = waitingRollups.findIndex((each) => snapshot.has(each));
			if (index === -1) return;
			const [each] = waitingRollups.splice(index, 1);
			snapshot.delete(each!);
			if (!(await tryOne(each!))) return;
		}
	}

	return {
		queueRollups,
		rollupsTried,
		waitingSummaries() {
			const waiting = [...writingRollups.values(), ...waitingRollups];
			if (waiting.length === 0) return { count: 0 };
			const oldestAt = waiting.reduce((at, { rollup }) => Math.min(at, rollup.at), Number.POSITIVE_INFINITY);
			return { count: waiting.length, oldestAt };
		},
	};
}
