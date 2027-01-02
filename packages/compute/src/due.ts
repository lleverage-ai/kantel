/**
 * What the control plane owes, and when: the one place that says so. The sweep (`ComputeService.sweep`) acts on what is
 * due by now, and a deployment that sleeps is woken for the soonest of the rest (`ComputeService.runDuties`), from the
 * same times, so nothing is due to one and unknown to the other.
 *
 * A time is `NEVER` with nothing owed, and `ANY_TIME` for what waits only on a gateway to look: it is due at every sweep.
 */
import type { StoredEvacuation, SweepSandboxSummary } from "./store.ts";

export const NEVER = Number.POSITIVE_INFINITY;
export const ANY_TIME = 0;

/**
 * How long an upgrade may go without saying so before the sweep settles it with its backend. An ordinary boot's lease
 * (`booting.heartbeatAt`), which its gateway moves on as often, goes quiet after as long.
 */
export const UPGRADE_STALE_MS = 2 * 60_000;
/**
 * How long a stop's claim (`stopClaimedAt`), or an owed delete's, lasts unless its gateway moves it on: past it the
 * gateway is taken to be gone, and the sweep makes it again.
 */
export const STOP_LEASE_MS = 5 * 60_000;
/**
 * How often a gateway writes a sandbox's `lastActiveAt` while it is used: at once for the first use after a quiet spell,
 * then at most once in this long, the rest held until this long has passed (a timer of its own writes it, or a sweep
 * before that). So a sandbox's recorded use is at most about this behind, and a busy port costs a write per sandbox per
 * window, not one per request or frame.
 */
export const ACTIVITY_WRITE_MS = 15_000;
/**
 * How long past its idle time a sandbox's idle stop waits before it is due: longer than any gateway takes to store a use
 * it saw (held for up to `ACTIVITY_WRITE_MS`, then written whether or not a sweep runs). So a use seen only by another
 * gateway, whose record of it is held back or on its way, has landed before this gateway's sweep can claim the stop;
 * its own unstored use counts directly (`sandboxDue`'s `seenAt`). It delays only the idle stop, never an auto-stop or a
 * stop a sandbox is owed.
 */
export const IDLE_STOP_GRACE_MS = 2 * ACTIVITY_WRITE_MS;

/**
 * How long after a machine ended its host may still be asked how the commands on it did (`memoryDropped.settlesAt`):
 * longer than the gateway that recorded the end takes to ask (`RECONCILE_MS`), and to write what it was told.
 */
export const ENDED_SETTLES_MS = 10_000;

/** How long after a sandbox's memory went the sweep goes on looking for commands it left running, until none is left. */
export const DROPPED_SWEEP_MS = 60 * 60_000;

/** When each thing a sandbox may be owed falls due. */
export interface SandboxDue {
	/** A running one's stop: one it is owed (`stopFor`), its auto-stop, or its idle stop. One in `error`'s that it is owed. */
	readonly stop: number;
	/** A stop whose gateway went before carrying it out, or before it was begun (`starting`): it is made again. */
	readonly remakeStop: number;
	/** A boot, stop or delete with no lease, begun by a gateway from before they were kept: given one, to go quiet in its turn. */
	readonly lease: number;
	/** A create whose answer, or whose gateway, may be lost, settled from what its host reports. */
	readonly settleCreate: number;
	/** Its making again on another host (`recreating`), tried again. */
	readonly recreate: number;
	readonly settleStart: number;
	readonly settleMove: number;
	readonly settleUpgrade: number;
	/** The delete it is owed (`deleteOwed`). */
	readonly delete: number;
	/** The end of the commands that ran in a memory it has let go of (`memoryDropped`), once their host has had its say. */
	readonly endCommands: number;
}

const NOTHING: SandboxDue = {
	stop: NEVER,
	remakeStop: NEVER,
	lease: NEVER,
	settleCreate: NEVER,
	recreate: NEVER,
	settleStart: NEVER,
	settleMove: NEVER,
	settleUpgrade: NEVER,
	delete: NEVER,
	endCommands: NEVER,
};

const after = (since: number | undefined, wait: number): number => (since === undefined ? NEVER : since + wait);

/**
 * When a running sandbox's idle stop is due: once it has gone its time without use since it was last used (else since it
 * started), and `IDLE_STOP_GRACE_MS` more. `seenAt` is a later use this gateway saw that may not be stored yet (its
 * write held back, in flight or failed): it counts too.
 */
function idleStopAt(
	{ idleStopMinutes, lastActiveAt, startedAt }: SweepSandboxSummary,
	seenAt: number | undefined,
): number {
	if (idleStopMinutes === undefined || idleStopMinutes === null) return NEVER;
	const last = Math.max(lastActiveAt ?? startedAt ?? 0, seenAt ?? 0);
	return last === 0 ? NEVER : last + idleStopMinutes * 60_000 + IDLE_STOP_GRACE_MS;
}

/** What `sandbox` is owed. `settles`: its backend can say what became of a create or a boot whose answer was lost. */
export function sandboxDue(
	sandbox: SweepSandboxSummary,
	context: {
		readonly seenAt: number | undefined;
		readonly settles: boolean;
		readonly now: number;
	},
): SandboxDue {
	const settleMove = after(sandbox.movingHeartbeatAt, UPGRADE_STALE_MS);
	const moving = sandbox.movingHeartbeatAt !== undefined;
	const deletes =
		sandbox.deleteOwedAt !== undefined && !moving && sandbox.hasLosing !== true && sandbox.hasLostEvent !== true;
	const { memoryDroppedAt = Number.NEGATIVE_INFINITY } = sandbox;
	const endCommands = context.now - memoryDroppedAt < DROPPED_SWEEP_MS ? memoryDroppedAt + ENDED_SETTLES_MS : NEVER;
	switch (sandbox.state) {
		case "running":
			// Not while it moves: its move stops it on its old host and starts it on its new, where it is stopped once due.
			if (moving) return { ...NOTHING, settleMove, endCommands };
			return {
				...NOTHING,
				endCommands,
				stop:
					sandbox.stopFor !== undefined
						? ANY_TIME
						: Math.min(sandbox.stopsAt ?? NEVER, idleStopAt(sandbox, context.seenAt)),
			};
		case "starting": {
			const settleUpgrade = after(sandbox.upgradingHeartbeatAt, UPGRADE_STALE_MS);
			// A stop one is owed as it moves or upgrades waits for that to end: handed back before, it would run as it was.
			if (moving || sandbox.upgradingHeartbeatAt !== undefined) return { ...NOTHING, settleMove, settleUpgrade };
			if (sandbox.stopFor !== undefined) return { ...NOTHING, remakeStop: after(sandbox.stopsAt, STOP_LEASE_MS) };
			// Never placed: a create, as far as anyone knows.
			if (sandbox.hostId === undefined && sandbox.latestSnapshotId === undefined) {
				const leased = sandbox.bootingHeartbeatAt !== undefined || sandbox.recreatingHeartbeatAt !== undefined;
				return {
					...NOTHING,
					lease: context.settles && !leased ? ANY_TIME : NEVER,
					settleCreate: context.settles ? ANY_TIME : NEVER,
					recreate: after(sandbox.recreatingHeartbeatAt, UPGRADE_STALE_MS),
				};
			}
			if (!context.settles) return NOTHING;
			return sandbox.bootingHeartbeatAt === undefined
				? { ...NOTHING, lease: ANY_TIME }
				: { ...NOTHING, settleStart: sandbox.bootingHeartbeatAt + UPGRADE_STALE_MS };
		}
		case "stopping":
			return sandbox.stopClaimedAt === undefined
				? { ...NOTHING, lease: ANY_TIME }
				: { ...NOTHING, remakeStop: sandbox.stopClaimedAt + STOP_LEASE_MS };
		case "error":
			return {
				...NOTHING,
				endCommands,
				// A running one's move whose sandbox exited meanwhile is settled as one starting is.
				settleMove,
				// Its machine may still run. Tried once a claim's time: its host may refuse it, and leave it as it is, for long.
				stop:
					sandbox.stopFor === undefined ||
					sandbox.hostId === undefined ||
					sandbox.deleteOwedAt !== undefined ||
					sandbox.upgradingHeartbeatAt !== undefined ||
					sandbox.hasLosing === true ||
					moving
						? NEVER
						: sandbox.stopClaimedAt === undefined
							? ANY_TIME
							: sandbox.stopClaimedAt + STOP_LEASE_MS,
				delete: deletes ? ANY_TIME : NEVER,
			};
		case "deleting":
			return {
				...NOTHING,
				lease: sandbox.deleteOwedAt === undefined ? ANY_TIME : NEVER,
				delete: !deletes
					? NEVER
					: sandbox.deleteOwedClaimedAt === undefined
						? ANY_TIME
						: sandbox.deleteOwedClaimedAt + STOP_LEASE_MS,
			};
		default:
			return NOTHING;
	}
}

/** How long the sweep leaves what is still due after it (a stop whose host is away, say) before it wakes for it again. */
export const SWEEP_AGAIN_MS = 60_000;

/** When an evacuation is to be carried on, or, ended with sandboxes still moving, settled. */
export function evacuationDue(evacuation: Pick<StoredEvacuation, "state" | "lease" | "sandboxes">): number {
	if (evacuation.state === "running") return evacuation.lease?.until ?? ANY_TIME;
	return evacuation.sandboxes.some((item) => item.state === "moving") ? ANY_TIME : NEVER;
}

/** One thing the control plane does as it falls due. */
export interface Duty {
	readonly name: string;
	/**
	 * Does what is due by now and answers when it next has something to do (a past time included; `NEVER` with nothing
	 * owed). Two at once must be safe: a wake may come while an earlier one is still at it.
	 */
	run(): Promise<number>;
	/** How long what is still due after its turn (its host away, say) is left before the next. */
	readonly againMs: number;
}

/** The longest a wake waits for a duty's turn (and for its deadline query); the work itself goes on. */
export const TURN_MS = 10_000;

/**
 * How the control plane schedules its duties (`ComputeServiceOptions.duties`):
 * - `manual`: nothing runs on a timer; callers invoke `sweep()` or `runDuties()` directly (the default, for tests).
 * - `alarm`: an external alarm (`wakeAt`, such as a Durable Object's) wakes the deployment to call `runDuties()`.
 * - `timer`: this process keeps one timer armed for the soonest due duty, calling `runDuties()` when it fires; with
 *   `reconcileMs` (self-hosted, where another replica may leave work in the shared database), it also checks at least
 *   every `reconcileMs`.
 */
export type DutySchedule =
	| { readonly mode: "manual" }
	| { readonly mode: "alarm"; readonly wakeAt: (at: number) => Promise<void> | void }
	| { readonly mode: "timer"; readonly reconcileMs?: number };

/** When to wake for what is due at `dueAt`: what is overdue is left `againMs`, never tried again at once for ever. */
export const wakeFor = (dueAt: number, againMs: number, now: number): number => (dueAt > now ? dueAt : now + againMs);

/**
 * When to wake for the soonest of several times (`NEVER` with none). Each has `wakeFor`'s wait of its own, before they
 * are compared: something overdue that can't be done yet would otherwise hide what falls due before it is tried again.
 */
export function soonestWake(dueAts: Iterable<number>, againMs: number, now: number): number {
	let next = NEVER;
	for (const dueAt of dueAts) next = Math.min(next, wakeFor(dueAt, againMs, now));
	return next;
}

/**
 * Runs `work` bounded by `turnMs`: settles with `{ timedOut: true }` if it hasn't settled in time, and then hands its
 * answer or its failure, once there is one, to `late`.
 */
export function bounded<T>(
	work: () => Promise<T>,
	turnMs: number,
	late?: { readonly value: (value: T) => void; readonly error: (error: unknown) => void },
): Promise<{ readonly timedOut: true } | { readonly timedOut: false; readonly value: T }> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const over = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolve({ timedOut: true });
		}, turnMs);
		(over as { unref?: () => void }).unref?.();
		Promise.resolve()
			.then(work)
			.then(
				(value) => {
					clearTimeout(over);
					if (settled) {
						late?.value(value);
						return;
					}
					settled = true;
					resolve({ timedOut: false, value });
				},
				(error: unknown) => {
					clearTimeout(over);
					if (settled) {
						late?.error(error);
						return;
					}
					settled = true;
					reject(error);
				},
			);
	});
}

/**
 * Gives every duty its turn, all at once, and answers when to wake next (undefined with nothing owed). None waits for
 * another, and one whose work fails or takes longer than `turnMs` holds up nothing but itself, falling back to
 * `now() + againMs` so the alarm is never dropped. One that ends after its turn may know of something sooner: when to
 * wake for that goes to `wakeAt`, as the answer here has been given.
 */
export async function runDuties(
	duties: readonly Duty[],
	now: () => number,
	{ turnMs = TURN_MS, wakeAt }: { readonly turnMs?: number; readonly wakeAt?: (at: number) => void } = {},
): Promise<number | undefined> {
	const wakes = await Promise.all(
		duties.map(async ({ name, run, againMs }) => {
			const failed = (error: unknown) => console.error(`kantel: ${name} failed`, error);
			try {
				const answer = await bounded(run, turnMs, {
					value: (dueAt) => {
						const at = wakeFor(dueAt, againMs, now());
						if (at !== NEVER) wakeAt?.(at);
					},
					error: failed,
				});
				if (answer.timedOut) {
					console.error(`kantel: ${name} timed out after ${turnMs} ms`);
					return now() + againMs;
				}
				return wakeFor(answer.value, againMs, now());
			} catch (error) {
				failed(error);
				return now() + againMs;
			}
		}),
	);
	const next = Math.min(...wakes);
	return next === NEVER ? undefined : next;
}

/**
 * In-process timer driver for `DutySchedule` `{ mode: "timer" }`: keeps a single `setTimeout` armed for the soonest
 * requested wake (or `reconcileMs`, when configured for multi-replica self-hosted), invokes `run()`, and re-arms from
 * the next due time `run()` answers.
 */
export interface DutyTimer {
	/** Arms the timer for `at`, unless one is already armed sooner. */
	wakeAt(at: number): void;
	/** Starts the optional periodic reconcile check, if configured. */
	start(): void;
	/** Stops any armed timer; no more runs start after this. */
	stop(): void;
}

/** The longest delay `setTimeout` takes. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How soon after it starts a process with a periodic check makes its first. */
const FIRST_CHECK_MS = 5_000;

export function createDutyTimer(options: {
	readonly run: () => Promise<number | undefined>;
	readonly now: () => number;
	readonly reconcileMs?: number;
}): DutyTimer {
	const { run, now, reconcileMs } = options;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let armedAt = NEVER;
	let running = false;
	let pendingAt = NEVER;
	let stopped = false;

	const arm = (at: number) => {
		if (stopped || !Number.isFinite(at)) return;
		if (running) {
			if (at < pendingAt) pendingAt = at;
			return;
		}
		if (at >= armedAt) return;
		if (timer !== undefined) clearTimeout(timer);
		armedAt = at;
		timer = setTimeout(
			() => {
				timer = undefined;
				armedAt = NEVER;
				void tick();
			},
			// A longer one than a timer takes would fire at once: this one asks again then.
			Math.min(MAX_TIMER_MS, Math.max(0, at - now())),
		);
		(timer as { unref?: () => void }).unref?.();
	};

	const tick = async () => {
		if (stopped || running) return;
		running = true;
		pendingAt = NEVER;
		let next: number | undefined;
		try {
			next = await run();
		} catch (error) {
			console.error("kantel: duty run failed", error);
			next = now() + (reconcileMs ?? 60_000);
		} finally {
			running = false;
		}
		if (stopped) return;
		const floor = reconcileMs === undefined ? NEVER : now() + reconcileMs;
		const soonestWake = Math.min(next ?? NEVER, pendingAt, floor);
		if (soonestWake !== NEVER) arm(soonestWake);
	};

	return {
		wakeAt: arm,
		start() {
			if (stopped || reconcileMs === undefined) return;
			// Soon: what fell due while no gateway ran has waited already.
			arm(now() + Math.min(reconcileMs, FIRST_CHECK_MS));
		},
		stop() {
			stopped = true;
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
			armedAt = NEVER;
			pendingAt = NEVER;
		},
	};
}
