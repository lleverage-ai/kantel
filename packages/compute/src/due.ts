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
 * then at most once in this long, the rest held until the sweep after it. So a sandbox's recorded use is at most about
 * this (and a sweep) behind, and a busy port costs a write per sandbox per window, not one per request or frame.
 */
export const ACTIVITY_WRITE_MS = 15_000;
/**
 * How long past its idle time a sandbox's idle stop waits before it is due: longer than any gateway takes to store a use
 * it saw (held for up to `ACTIVITY_WRITE_MS`, then written at its next sweep, every 5 s on a self-hosted gateway). So a
 * use seen only by another gateway, whose record of it is held back or on its way, has landed before this gateway's
 * sweep can claim the stop; its own unstored use counts directly (`sandboxDue`'s `seenAt`). It delays only the idle
 * stop, never an auto-stop or a stop a sandbox is owed.
 */
export const IDLE_STOP_GRACE_MS = 2 * ACTIVITY_WRITE_MS;

/** When each thing a sandbox may be owed falls due. */
export interface SandboxDue {
	/** A running one's stop: one it is owed (`stopFor`), its auto-stop, or its idle stop. */
	readonly stop: number;
	/** A stop whose gateway went before carrying it out, or before it was begun (`starting`): it is made again. */
	readonly remakeStop: number;
	/** A boot or stop with no lease, begun by a gateway from before they were kept: given one, to go quiet in its turn. */
	readonly lease: number;
	/** A create whose answer may be lost, settled from what its host reports. */
	readonly settleCreate: number;
	/** Its making again on another host (`recreating`), tried again. */
	readonly recreate: number;
	readonly settleStart: number;
	readonly settleMove: number;
	readonly settleUpgrade: number;
	/** The delete it is owed (`deleteOwed`). */
	readonly delete: number;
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

/** What `sandbox` is owed. `settles` is what its backend can say of a create and of a boot whose answer was lost. */
export function sandboxDue(
	sandbox: SweepSandboxSummary,
	context: {
		readonly seenAt: number | undefined;
		readonly settles: { readonly create: boolean; readonly start: boolean };
	},
): SandboxDue {
	const settleMove = after(sandbox.movingHeartbeatAt, UPGRADE_STALE_MS);
	const moving = sandbox.movingHeartbeatAt !== undefined;
	const deletes =
		sandbox.deleteOwedAt !== undefined && !moving && sandbox.hasLosing !== true && sandbox.hasLostEvent !== true;
	switch (sandbox.state) {
		case "running":
			// Not while it moves: its move stops it on its old host and starts it on its new, where it is stopped once due.
			if (moving) return { ...NOTHING, settleMove };
			return {
				...NOTHING,
				stop:
					sandbox.stopFor !== undefined
						? ANY_TIME
						: Math.min(sandbox.stopsAt ?? NEVER, idleStopAt(sandbox, context.seenAt)),
			};
		case "starting": {
			const settleUpgrade = after(sandbox.upgradingHeartbeatAt, UPGRADE_STALE_MS);
			if (sandbox.stopFor !== undefined) {
				return { ...NOTHING, settleMove, settleUpgrade, remakeStop: after(sandbox.stopsAt, STOP_LEASE_MS) };
			}
			if (moving || sandbox.upgradingHeartbeatAt !== undefined) return { ...NOTHING, settleMove, settleUpgrade };
			// Never placed: a create, as far as anyone knows.
			if (sandbox.hostId === undefined && sandbox.latestSnapshotId === undefined) {
				return {
					...NOTHING,
					settleCreate: context.settles.create ? ANY_TIME : NEVER,
					recreate: after(sandbox.recreatingHeartbeatAt, UPGRADE_STALE_MS),
				};
			}
			if (!context.settles.start) return NOTHING;
			return sandbox.bootingHeartbeatAt === undefined
				? { ...NOTHING, lease: ANY_TIME }
				: { ...NOTHING, settleStart: sandbox.bootingHeartbeatAt + UPGRADE_STALE_MS };
		}
		case "stopping":
			return sandbox.stopClaimedAt === undefined
				? { ...NOTHING, lease: ANY_TIME }
				: { ...NOTHING, remakeStop: sandbox.stopClaimedAt + STOP_LEASE_MS };
		case "error":
			// A running one's move whose sandbox exited meanwhile is settled as one starting is.
			return { ...NOTHING, settleMove, delete: deletes ? ANY_TIME : NEVER };
		case "deleting":
			return {
				...NOTHING,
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

/** The soonest of what a sandbox is owed. */
export const soonest = (due: SandboxDue): number => Math.min(...Object.values(due));

/** When an evacuation is to be carried on, or, ended with sandboxes still moving, settled. */
export function evacuationDue(evacuation: Pick<StoredEvacuation, "state" | "lease" | "sandboxes">): number {
	if (evacuation.state === "running") return evacuation.lease?.until ?? ANY_TIME;
	return evacuation.sandboxes.some((item) => item.state === "moving") ? ANY_TIME : NEVER;
}

/** One thing the control plane does as it falls due. */
export interface Duty {
	readonly name: string;
	/** Does what is due by now. Two at once must be safe: a wake may come while an earlier one is still at it. */
	run(): Promise<unknown>;
	/** When it next has something to do, a past time included; `NEVER` with nothing owed. */
	dueAt(): Promise<number>;
	/** How long what is still due after its turn (its host away, say) is left before the next. */
	readonly againMs: number;
}

/** The longest a wake waits for a duty's turn; the duty itself goes on. */
export const TURN_MS = 10_000;

/** When to wake for what is due at `dueAt`: what is overdue is left `againMs`, never tried again at once for ever. */
export const wakeFor = (dueAt: number, againMs: number, now: number): number => (dueAt > now ? dueAt : now + againMs);

/**
 * Gives every duty its turn, all at once, and answers when to wake next (undefined with nothing owed). None waits for
 * another, and one that fails or takes longer than `turnMs` holds up nothing but itself.
 */
export async function runDuties(
	duties: readonly Duty[],
	now: () => number,
	turnMs = TURN_MS,
): Promise<number | undefined> {
	const wakes = await Promise.all(
		duties.map(async ({ name, run, dueAt, againMs }) => {
			const failed = (error: unknown) => console.error(`kantel: ${name} failed`, error);
			await new Promise<void>((resolve) => {
				const over = setTimeout(resolve, turnMs);
				run()
					.catch(failed)
					.finally(() => {
						clearTimeout(over);
						resolve();
					});
			});
			try {
				return wakeFor(await dueAt(), againMs, now());
			} catch (error) {
				failed(error);
				return now() + againMs;
			}
		}),
	);
	const next = Math.min(...wakes);
	return next === NEVER ? undefined : next;
}
