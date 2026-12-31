/**
 * When each sandbox was last used, for its idle stop: noted in memory on every use, and written as the sandbox's
 * `lastActiveAt` no more than once each `ACTIVITY_WRITE_MS`.
 */
import { ACTIVITY_WRITE_MS } from "./due.ts";
import type { ComputeStore } from "./store.ts";
import type { GatewayWork } from "./work.ts";

export interface ActivityOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing">;
}

export interface Activity {
	/** Counts a use of a sandbox (`ComputeService.noteActivity`). */
	noteActivity(sandboxId: string): void;
	seenActivity(sandboxId: string): number | undefined;
	flushActivity(): Promise<void>;
	/** Lets the next flush go, as the service closes. */
	stopFlushing(): void;
}

export function createActivity(options: ActivityOptions): Activity {
	const { store, now } = options;
	const { closed, keepGoing } = options.work;

	/**
	 * Each sandbox's use this gateway has seen (`noteActivity`): its latest use, the latest the store has taken, when it
	 * last tried a write (the throttle's window) and the write on its way. A use stays here until a write of it succeeds,
	 * so one held back, in flight or failed still counts for the sweep's idle stop, and a failed one is tried again.
	 */
	const activity = new Map<string, { latest: number; persisted: number; tried: number; writing?: Promise<void> }>();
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
	 * Writes `at` as the sandbox's `lastActiveAt`, while it runs with an idle stop and has no later use recorded: true
	 * once the store has it (or doesn't need it), false if the write failed.
	 */
	const writeActivity = (sandboxId: string, at: number): Promise<boolean> =>
		store.sandboxes
			.update(sandboxId, (current) =>
				current.state !== "running" ||
				current.idleStopMinutes === undefined ||
				current.idleStopMinutes === null ||
				(current.lastActiveAt ?? Number.NEGATIVE_INFINITY) >= at
					? undefined
					: { ...current, lastActiveAt: at },
			)
			.then(
				() => true,
				() => false,
			);

	/** Writes a sandbox's latest use, marking it taken only once the write succeeds. */
	function persistActivity(
		sandboxId: string,
		seen: { latest: number; persisted: number; tried: number; writing?: Promise<void> },
	) {
		const at = seen.latest;
		seen.tried = now();
		const writing = writeActivity(sandboxId, at).then((ok) => {
			if (ok) seen.persisted = Math.max(seen.persisted, at);
			if (seen.writing === writing) seen.writing = undefined;
		});
		seen.writing = writing;
		return writing;
	}

	function noteActivity(sandboxId: string): void {
		const at = now();
		let seen = activity.get(sandboxId);
		if (seen === undefined) {
			seen = { latest: at, persisted: Number.NEGATIVE_INFINITY, tried: Number.NEGATIVE_INFINITY };
			activity.set(sandboxId, seen);
		} else seen.latest = Math.max(seen.latest, at);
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
