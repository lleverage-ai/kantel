/**
 * Closed 5-minute means, written into sandboxes' records: queued in memory, then kept a few sandboxes at a time, all a
 * sandbox has waiting in one write of its samples, with the summary and peak on the sandbox itself. It needs the store,
 * and keeps the means not written yet.
 */
import { loggedAs } from "@kantel/contracts/failure-log";
import type { SandboxRecords } from "../sandbox-records.ts";
import { applyRollupToSamples, mergeSampleLists } from "../sandbox-samples.ts";
import type { ComputeStore, StoredSample, StoredSandbox, StoredSandboxSamples } from "../store.ts";
import { inTurns } from "../util.ts";
import { keptSamples, peakWith, withSummaryOf } from "./usage-arithmetic.ts";
import type { Rollup } from "./usage-series.ts";

/** The most closed 5-minute means waiting in memory to be written: over half an hour of 1,000 sandboxes'. */
export const ROLLUPS_WAITING_MAX = 10_000;
/** How many sandboxes' are taken to be written at a time, and how many sandboxes' written at once (`writeRollups`). */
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
	readonly store: Pick<ComputeStore, "sandboxes" | "sandboxSamples" | "loadRollupBatch">;
	readonly records: Pick<SandboxRecords, "patchSandbox">;
}

export interface UsageRollups {
	/** Has closed 5-minute means written, and answers once each has been tried. */
	queueRollups(closed: readonly ClosedRollup[]): Promise<void>;
	/** Resolves once those queued by now have been tried, or at once where none of them is this sandbox's. */
	rollupsTried(sandboxId: string): Promise<void>;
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
	/** Those being written now, by sandbox. */
	const writingRollups = new Map<string, ClosedRollup[]>();

	/**
	 * Keeps a sandbox's closed 5-minute means in its record, oldest first, a day of them and hourly means before it
	 * (`keptSamples`). Only a replica that took some of one's readings itself keeps it: one that was only passed them on may
	 * have joined part way through. Of two for the same 5 minutes (the host moved replica within them, and each kept what it
	 * had), the one of more readings.
	 */
	async function keepRollups(
		sandboxId: string,
		closed: readonly ClosedRollup[],
		prefetched: { readonly sandbox: StoredSandbox | undefined; readonly samples: StoredSandboxSamples | undefined },
	): Promise<void> {
		const rollups = closed.flatMap(({ rollup }) => (rollup.local ? [rollup] : []));
		if (rollups.length === 0) return;
		const { sandbox, samples: firstSamples } = prefetched;
		if (sandbox === undefined) return;
		let written: StoredSandboxSamples | undefined;
		if (sandbox.state !== "deleted") {
			// Full sample history lives in `sandboxSamples` so sandbox metadata stays ~1 KiB. Any legacy inline samples
			// (from before upgrade or written by an older gateway during a rolling upgrade) merge in before applying `rollups`.
			const applyTo = (existing: readonly StoredSample[]) => {
				let samples = mergeSampleLists(existing, sandbox.samples);
				for (const rollup of rollups) samples = applyRollupToSamples(samples, rollup, keptSamples).samples;
				return samples === existing ? undefined : samples;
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
				const peak = rollups.reduce(peakWith, latest.peak);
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
	 * Tries the first `left` means waiting, a few sandboxes at a time, all each has among them together. A sandbox's that
	 * fail wait again behind the rest, for the next pass, so one that can't be written holds up no other. Where a whole
	 * batch fails the store is most likely away, and the rest are left for that pass too.
	 */
	async function writeRollups(left: number): Promise<void> {
		while (left > 0 && waitingRollups.length > 0) {
			const others: ClosedRollup[] = [];
			for (const each of waitingRollups.splice(0, left)) {
				const own = writingRollups.get(each.key);
				if (own !== undefined) own.push(each);
				else if (writingRollups.size < ROLLUP_BATCH) writingRollups.set(each.key, [each]);
				else others.push(each);
			}
			waitingRollups.unshift(...others);
			left = others.length;
			const batch = [...writingRollups];
			const localIds = batch.flatMap(([sandboxId, closed]) =>
				closed.some(({ rollup }) => rollup.local) ? [sandboxId] : [],
			);
			let prefetched: Awaited<ReturnType<typeof store.loadRollupBatch>>;
			try {
				prefetched =
					localIds.length === 0 ? { sandboxes: new Map(), samples: new Map() } : await store.loadRollupBatch(localIds);
			} catch (error) {
				loggedAs("usage rollups")(error);
				for (const [sandboxId, closed] of batch) {
					waitingRollups.push(...closed);
					writingRollups.delete(sandboxId);
				}
				return;
			}
			let failed = 0;
			await inTurns(batch, ROLLUP_CONCURRENCY, async ([sandboxId, closed]) => {
				try {
					await keepRollups(sandboxId, closed, {
						sandbox: prefetched.sandboxes.get(sandboxId),
						samples: prefetched.samples.get(sandboxId),
					});
				} catch (error) {
					loggedAs("usage rollups", sandboxId)(error);
					failed += 1;
					waitingRollups.push(...closed);
				} finally {
					writingRollups.delete(sandboxId);
				}
			});
			if (failed === batch.length) return;
		}
	}

	return {
		queueRollups,
		rollupsTried: (sandboxId) =>
			writingRollups.has(sandboxId) || waitingRollups.some(({ key }) => key === sandboxId)
				? rollupQueue
				: Promise.resolve(),
		waitingSummaries() {
			const waiting = [...[...writingRollups.values()].flat(), ...waitingRollups];
			if (waiting.length === 0) return { count: 0 };
			const oldestAt = waiting.reduce((at, { rollup }) => Math.min(at, rollup.at), Number.POSITIVE_INFINITY);
			return { count: waiting.length, oldestAt };
		},
	};
}
