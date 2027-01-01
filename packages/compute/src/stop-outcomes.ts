/**
 * What a stop or a pause is recorded as, from what was asked and what came of it. Nothing here reads or writes: the rules
 * are in one place for `stops.ts` to carry out, and for `test/stop-outcomes.test.ts` to go through one by one.
 */
import { isKantelError, KantelError } from "@kantel/contracts";
import type { TakenSnapshot } from "./backend.ts";
import { stoppedBecause } from "./not-running.ts";
import { pausedMemoryGone } from "./sandbox-records.ts";
import type { StoredSandbox } from "./store.ts";
import { messageOf } from "./util.ts";

/** Why a pause's commands were killed when its host stopped the sandbox instead, without its memory. */
const PAUSE_STOPPED_COLD =
	"kantel: killed: the sandbox's host couldn't pause it keeping its memory, so it stopped it, which ended its processes\n";

/** What a stop adds to the commands it ends: nothing, as whoever asked for it knows. */
const STOPPED_WITH_IT = "";

export interface StopAsked {
	/** The sandbox as its move to `stopping` found it. */
	readonly was: Pick<StoredSandbox, "state" | "idleStopMinutes">;
	/** A pause. */
	readonly keepMemory: boolean;
	/** Why Kantel stopped it (its auto-stop time, a rule); none for a stop someone asked for. */
	readonly reason: string | undefined;
}

/** What came of a stop once the machine is down: what memory was kept, and why no snapshot of it was, where none was. */
export type StopDone = Pick<TakenSnapshot, "memory" | "memoryKept"> & { readonly unsaved?: KantelError };

export interface StopOutcome {
	/** `paused` only where the memory is kept: a host that couldn't pause the machine stops it cold, and says so. */
	readonly state: "paused" | "stopped";
	/** What its commands, whose memory went, are killed saying. None: they are kept in it, and carry on once it runs. */
	readonly killedSaying: string | undefined;
	readonly reason: string | undefined;
	/** What whoever asked is told, though it is stopped, such as a restart that needs its disk saved first. */
	readonly error: KantelError | undefined;
}

/** What a stop is recorded as once its host has taken the machine down. */
export function stopOutcome({ was, keepMemory, reason }: StopAsked, done: StopDone): StopOutcome {
	const kept = keepMemory && (done.memory !== false || done.memoryKept === true);
	const state = kept ? "paused" : "stopped";
	const ended =
		was.state === "paused" ? pausedMemoryGone("stopped") : keepMemory ? PAUSE_STOPPED_COLD : STOPPED_WITH_IT;
	const recorded = { state, killedSaying: kept ? undefined : ended } as const;
	if (done.unsaved === undefined) return { ...recorded, reason, error: undefined };
	const { code, details } = done.unsaved;
	const unfinished = `but the stop couldn't be finished: ${messageOf(done.unsaved)}`;
	// Shown after its state, which the error's reader has nothing else to say.
	const unsaved = `Its disk is kept on its host, ${unfinished}`;
	return {
		...recorded,
		reason: reason === undefined ? unsaved : `${inWords({ was, state, reason })}. ${unsaved}`,
		error: new KantelError(code, `It is ${state}, its disk kept on its host, ${unfinished}`, details),
	};
}

/** Why Kantel stopped it as the start of a sentence, for more to come after: a code (`auto-stop`) with more is neither. */
function inWords({ was, state, reason }: Pick<StopAsked, "was" | "reason"> & Pick<StopOutcome, "state">): string {
	const why = stoppedBecause({ state, reason, idleStopMinutes: was.idleStopMinutes });
	return `${why.charAt(0).toUpperCase()}${why.slice(1)}`;
}

export interface StopFailed {
	/** Whether its host was asked, or it failed before (its commands couldn't be read, say). */
	readonly asked: boolean;
	readonly error: unknown;
	/** Whether it is the sweep's to make again, whoever began it. */
	readonly owed: boolean;
}

/**
 * Where a stop that wasn't carried out, as far as is known, leaves its sandbox.
 *
 * One that is owed and that its host didn't answer (its commands couldn't be read, its host was away, no answer came in
 * time) is handed back, for a later sweep to stop, its machine perhaps running still: to `error` where it was in that,
 * whatever its host said, as nothing has become of it, and else to `running`. One that was paused isn't said to run: it
 * is left `stopping`, its claim on it, for the sweep to take up once that lapses. It goes by the failure, not by whether
 * the host is connected by now, which a reconnection or a stale view could answer either way.
 */
export function failedStopOutcome(
	{ was }: Pick<StopAsked, "was">,
	{ asked, error, owed }: StopFailed,
): "error" | "handed back" | "stopping" {
	// What the host itself refused is an answer; any other failure to ask it (a read of where it is placed, say) isn't.
	const refused = asked && isKantelError(error) && error.code !== "unavailable";
	if (!owed || (refused && was.state !== "error")) return "error";
	return was.state === "paused" ? "stopping" : "handed back";
}

/** Whether a stop failed because its host has no such sandbox: no machine of it is left, so none is owed a stop. */
export const nothingToStop = ({ asked, error }: Omit<StopFailed, "owed">): boolean =>
	asked && isKantelError(error) && error.code === "not_found";
