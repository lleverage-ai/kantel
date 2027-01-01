/**
 * What a sandbox running, or in `error`, is owed by a sweep, in the order it is given: its move settled, what its memory
 * held let go, its egress and signing sent, and last its stop. Each is its own part's to do; nothing is kept here.
 */
import { DROPPED_SWEEP_MS } from "../commands/command-kills.ts";
import type { Commands } from "../commands/commands.ts";
import type { Stops } from "../stops.ts";
import type { Wakes } from "../wakes.ts";
import type { GatewayWork } from "../work.ts";
import type { DueStops, StartedStop } from "./due-stops.ts";
import type { OwedEgress } from "./owed-egress.ts";
import type { Scan } from "./scan.ts";
import type { Settling } from "./settling.ts";

export interface LiveSandboxesOptions {
	readonly work: Pick<GatewayWork, "keepGoing" | "pending">;
	readonly wakes: Pick<Wakes, "dueOf">;
	readonly commands: Pick<Commands, "killDroppedOf">;
	readonly stops: Pick<Stops, "finishOwedDelete">;
	readonly settling: Pick<Settling, "settleMove" | "settling">;
	readonly owedEgress: Pick<OwedEgress, "reconcileSigningIfDue" | "sendEgressIfBehind">;
	readonly dueStops: Pick<DueStops, "beginDueStop">;
}

export interface LiveSandboxes {
	sweepErrored(scan: Scan): Promise<readonly StartedStop[]>;
	sweepRunning(scan: Scan): Promise<readonly StartedStop[]>;
}

export function createLiveSandboxes(options: LiveSandboxesOptions): LiveSandboxes {
	const { keepGoing, pending } = options.work;
	const { dueOf } = options.wakes;
	const { killDroppedOf } = options.commands;
	const { finishOwedDelete } = options.stops;
	const { settleMove, settling } = options.settling;
	const { reconcileSigningIfDue, sendEgressIfBehind } = options.owedEgress;
	const { beginDueStop } = options.dueStops;

	/**
	 * What a sandbox in `error` is owed, a stop last. A running one's move whose sandbox exited meanwhile (its move left on
	 * it) and whose gateway has gone quiet is settled as one starting is, its record left as the exit left it. Answers the
	 * stops it began.
	 */
	async function sweepErrored(scan: Scan): Promise<readonly StartedStop[]> {
		const { at, byState, load } = scan;
		const startedStops: StartedStop[] = [];
		for (const summary of byState.error) {
			const due = dueOf(summary);
			if (due.settleMove <= at && !pending.has(summary.id) && !settling.has(summary.id)) {
				await settleMove(scan, summary.id);
			}
			// A delete whose host was away is retried once the host is connected again (#967).
			if (due.delete <= at && !pending.has(summary.id)) {
				const full = await load(summary.id);
				if (full !== undefined) keepGoing(finishOwedDelete(full), "owed-delete");
			}
			// A boot that failed after its backend let go of its memory, lately: as for a running one below, in case the
			// failure's own kill didn't finish.
			if (summary.memoryDroppedAt !== undefined && at - summary.memoryDroppedAt < DROPPED_SWEEP_MS) {
				const full = await load(summary.id);
				if (full !== undefined) keepGoing(killDroppedOf(full), "dropped-commands");
			}
			await sendEgressIfBehind(scan, summary);
			await reconcileSigningIfDue(scan, summary);
			startedStops.push(...(await beginDueStop(scan, summary)));
		}
		return startedStops;
	}

	/**
	 * What a running sandbox is owed, its stop last. The sweep alone stops a sandbox past its time, and only where its host
	 * is connected: one on a host that is away (or whose stop didn't get through, `beginStop`) stays running, and a later
	 * sweep, as on its host's reconnection, stops it. Answers the stops it began.
	 */
	async function sweepRunning(scan: Scan): Promise<readonly StartedStop[]> {
		const { at, byState, load } = scan;
		const startedStops: StartedStop[] = [];
		for (const summary of byState.running) {
			const due = dueOf(summary);
			// A running sandbox's move whose gateway has gone quiet, as for one starting (`settleStarting`).
			if (due.settleMove <= at && !pending.has(summary.id) && !settling.has(summary.id)) {
				await settleMove(scan, summary.id);
				continue;
			}
			// A boot let go of its memory lately: any of its commands still running from before are killed, saying why, in
			// case the boot's own kill failed (a read of one does the same). Only lately, as each pass lists its commands.
			if (summary.memoryDroppedAt !== undefined && at - summary.memoryDroppedAt < DROPPED_SWEEP_MS) {
				const full = await load(summary.id);
				if (full !== undefined) keepGoing(killDroppedOf(full), "dropped-commands");
			}
			await sendEgressIfBehind(scan, summary);
			await reconcileSigningIfDue(scan, summary);
			// Due: past its time, owed a stop (`stopFor`) whatever its time says, or gone its idle stop's time unused. A use
			// recorded before the stop moves it (`lastActiveAt`), or seen here and not yet stored, keeps it running:
			// `stopIfDue` asks again as it moves it.
			startedStops.push(...(await beginDueStop(scan, summary)));
		}
		return startedStops;
	}

	return { sweepErrored, sweepRunning };
}
