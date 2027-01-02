/**
 * When each sandbox was last used, for its idle stop: noted in memory on every use, and written as the sandbox's
 * `lastActiveAt` no more than once each `ACTIVITY_WRITE_MS`.
 */
import { ACTIVITY_WRITE_MS } from "./due.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";
import type { GatewayWork } from "./work.ts";

export interface ActivityOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing">;
}

export interface Activity {
	/** Counts a use of a sandbox (`ComputeService.noteActivity`), taking a freshly read record when the caller holds one. */
	noteActivity(sandboxId: string, known?: StoredSandbox): void;
	seenActivity(sandboxId: string): number | undefined;
	flushActivity(): Promise<void>;
	/** Lets the next flush go, as the service closes. */
	stopFlushing(): void;
}

/** Keeps the newer of two sandbox records for `expected` so an older caller never overwrites a fresher write. */
function preferExpected(
	current: StoredSandbox | undefined,
	candidate: StoredSandbox | undefined,
): StoredSandbox | undefined {
	if (candidate === undefined) return current;
	if (current === undefined) return candidate;
	const candidateAt = candidate.lastActiveAt ?? Number.NEGATIVE_INFINITY;
	const currentAt = current.lastActiveAt ?? Number.NEGATIVE_INFINITY;
	return candidateAt >= currentAt ? candidate : current;
}

interface SeenActivity {
	latest: number;
	persisted: number;
	tried: number;
	expected?: StoredSandbox;
	writing?: Promise<void>;
}

export function createActivity(options: ActivityOptions): Activity {
	const { store, now } = options;
	const { closed, keepGoing } = options.work;

	/**
	 * Each sandbox's use this gateway has seen (`noteActivity`): its latest use, the latest the store has taken, when it
	 * last tried a write (the throttle's window), the last known record for conditional `UPDATE_IF_SAME`, and the write
	 * on its way. A use stays here until a write of it succeeds, so one held back, in flight or failed still counts for
	 * the sweep's idle stop, and a failed one is tried again.
	 */
	const activity = new Map<string, SeenActivity>();
	/** One-shot timer flushing held `lastActiveAt` writes after `ACTIVITY_WRITE_MS` when no frequent sweep is running. */
	let activityFlushTimer: ReturnType<typeof setTimeout> | undefined;

	function scheduleActivityFlush(delayMs = ACTIVITY_WRITE_MS): void {
		if (closed.aborted || activityFlushTimer !== undefined) return;
		activityFlushTimer = setTimeout(
			() => {
				activityFlushTimer = undefined;
				if (closed.aborted) return;
				keepGoing(
					flushActivity().then(() => {
						if (activity.size > 0) scheduleActivityFlush();
					}),
					"activity",
				);
			},
			Math.max(0, delayMs),
		);
		(activityFlushTimer as { unref?: () => void }).unref?.();
	}

	/**
	 * Writes `at` as the sandbox's `lastActiveAt`, while it runs with an idle stop and has no later use recorded: `ok`
	 * once the store has it (or doesn't need it), `false` if the write failed, plus the written record when it landed.
	 */
	const writeActivity = (
		sandboxId: string,
		at: number,
		expected?: StoredSandbox,
	): Promise<{ readonly ok: boolean; readonly updated?: StoredSandbox }> => {
		const canExpect =
			expected !== undefined &&
			expected.id === sandboxId &&
			expected.state === "running" &&
			expected.idleStopMinutes !== undefined &&
			expected.idleStopMinutes !== null &&
			(expected.lastActiveAt ?? Number.NEGATIVE_INFINITY) < at;
		return store.sandboxes
			.update(
				sandboxId,
				(current) =>
					current.state !== "running" ||
					current.idleStopMinutes === undefined ||
					current.idleStopMinutes === null ||
					(current.lastActiveAt ?? Number.NEGATIVE_INFINITY) >= at
						? undefined
						: { ...current, lastActiveAt: at },
				canExpect ? expected : undefined,
			)
			.then(
				(updated) => ({ ok: true, ...(updated === undefined ? {} : { updated }) }),
				() => ({ ok: false }),
			);
	};

	/** Writes a sandbox's latest use, marking it taken only once the write succeeds. */
	function persistActivity(sandboxId: string, seen: SeenActivity) {
		const at = seen.latest;
		const expected = seen.expected;
		seen.expected = undefined;
		seen.tried = now();
		const writing = writeActivity(sandboxId, at, expected).then(({ ok, updated }) => {
			if (ok) seen.persisted = Math.max(seen.persisted, at);
			if (updated !== undefined) seen.expected = preferExpected(seen.expected, updated);
			if (seen.writing === writing) seen.writing = undefined;
		});
		seen.writing = writing;
		return writing;
	}

	function noteActivity(sandboxId: string, known?: StoredSandbox): void {
		const record = known !== undefined && known.id === sandboxId ? known : undefined;
		// Sandboxes without an idle stop never record `lastActiveAt`; enabling `idleStopMinutes` sets `lastActiveAt`
		// itself (`PATCH /v1/sandboxes/:id`), so a caller holding a record with no idle stop skips scheduling a read.
		if (record !== undefined && (record.idleStopMinutes === undefined || record.idleStopMinutes === null)) return;
		const at = now();
		let seen = activity.get(sandboxId);
		if (
			record !== undefined &&
			record.state === "running" &&
			record.lastActiveAt !== undefined &&
			record.lastActiveAt >= at
		) {
			if (seen !== undefined) {
				seen.persisted = Math.max(seen.persisted, record.lastActiveAt);
				seen.expected = preferExpected(seen.expected, record);
			}
			return;
		}
		if (seen === undefined) {
			seen = { latest: at, persisted: Number.NEGATIVE_INFINITY, tried: Number.NEGATIVE_INFINITY };
			activity.set(sandboxId, seen);
		} else seen.latest = Math.max(seen.latest, at);
		if (record !== undefined && record.state === "running") {
			seen.expected = preferExpected(seen.expected, record);
		}
		// Within the window, or with a write on its way, hold it and flush once the window ends.
		if (seen.writing !== undefined || at - seen.tried < ACTIVITY_WRITE_MS) {
			scheduleActivityFlush(Math.max(0, seen.tried + ACTIVITY_WRITE_MS - at));
			return;
		}
		keepGoing(persistActivity(sandboxId, seen), "activity");
	}

	/** The latest use this gateway saw of a sandbox, stored or not, for the sweep's idle stop. */
	const seenActivity = (sandboxId: string): number | undefined => activity.get(sandboxId)?.latest;

	/**
	 * Writes the use held back (or whose write failed) once its window has passed, and forgets sandboxes whose latest use
	 * is stored and that were quiet for a window. A write still on its way is left to finish: the sweep counts its use
	 * from here meanwhile (`seenActivity`), so a slow store doesn't hold the sweep up.
	 */
	async function flushActivity(): Promise<void> {
		const at = now();
		const writes: Promise<unknown>[] = [];
		for (const [sandboxId, seen] of activity) {
			if (seen.writing !== undefined || at - seen.tried < ACTIVITY_WRITE_MS) continue;
			if (seen.latest <= seen.persisted) {
				activity.delete(sandboxId);
				continue;
			}
			writes.push(persistActivity(sandboxId, seen));
		}
		await Promise.all(writes);
	}

	function stopFlushing(): void {
		if (activityFlushTimer !== undefined) {
			clearTimeout(activityFlushTimer);
			activityFlushTimer = undefined;
		}
	}

	return { noteActivity, seenActivity, flushActivity, stopFlushing };
}
