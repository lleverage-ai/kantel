/**
 * When the deployment is next asked to wake (`ComputeServiceOptions.wakeAt`): for what a sandbox is owed as it is
 * written, and for whatever another part says falls due. It hears of each write from the store, needs the use of each
 * sandbox this gateway has seen, which puts off its idle stop, and keeps nothing.
 */
import type { Activity } from "./activity.ts";
import type { SandboxBackend } from "./backend.ts";
import { NEVER, type SandboxDue, SWEEP_AGAIN_MS, sandboxDue, soonestWake } from "./due.ts";
import { takenUpDue } from "./environments/pending-set-up.ts";
import type { ComputeServiceOptions } from "./service-types.ts";
import { type StoredSandbox, type SweepSandboxSummary, sweepSummaryOf } from "./store.ts";
import type { WatchedStore } from "./watched-store.ts";

export interface WakesOptions extends Pick<ComputeServiceOptions, "wakeAt"> {
	readonly backend: Pick<SandboxBackend, "settling">;
	readonly now: () => number;
	readonly sandboxes: Pick<WatchedStore, "onWrite">;
	readonly activity: Pick<Activity, "seenActivity">;
}

export interface Wakes {
	dueOf(summary: SweepSandboxSummary): SandboxDue;
	wakeLater(at: number): void;
	wake(at: number): Promise<void>;
}

export function createWakes(options: WakesOptions): Wakes {
	const { backend, now } = options;
	const { seenActivity } = options.activity;

	/** What a sandbox is owed (`sandboxDue`), as this gateway knows it. */
	const dueOf = (summary: SweepSandboxSummary) =>
		sandboxDue(summary, {
			seenAt: seenActivity(summary.id),
			settles: backend.settling !== undefined,
			now: now(),
		});

	/**
	 * Arms the deployment's alarm (`wakeAt`) for the soonest of what a sandbox is owed, on every write of it, without
	 * holding up the caller. What is overdue already waits its retry's time, never woken for at once: a sweep's own failed
	 * stop is written back overdue, and would otherwise have the alarm sweep again straight away, for as long as its host
	 * fails.
	 */
	function wakeForSandbox(sandbox: StoredSandbox): void {
		if (options.wakeAt === undefined) return;
		const owed = [...Object.values(dueOf(sweepSummaryOf(sandbox))), takenUpDue(sandbox)];
		wakeLater(soonestWake(owed, SWEEP_AGAIN_MS, now()));
	}

	/** Asks for a wake at `at`, if there is one to ask for, without waiting for it. */
	function wakeLater(at: number): void {
		if (at === NEVER) return;
		wake(at).catch((error: unknown) => console.error("kantel: could not schedule a wake", error));
	}

	/** Asks the deployment to wake at `at` (`ComputeServiceOptions.wakeAt`), and waits: a failure is the caller's. */
	async function wake(at: number): Promise<void> {
		await options.wakeAt?.(at);
	}

	options.sandboxes.onWrite(wakeForSandbox);

	return { dueOf, wakeLater, wake };
}
