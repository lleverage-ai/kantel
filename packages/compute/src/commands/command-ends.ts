/** How a running command's record ends: once, by whichever gateway comes first, and only as the memory it ran in allows. */
import type { CommandProgress, ExecResult } from "../backend.ts";
import { isCommandProgress } from "../backend.ts";
import { mayHaveRun } from "../boot-outcomes.ts";
import type { ComputeStore, StoredCommand, StoredSandbox } from "../store.ts";
import { type CommandHead, noted, recordOutput } from "./command-output.ts";

/** How long a command's end that needs a microVM waits for its owner to record it with its run again. */
export const RERUN_CLAIM_MS = 10 * 60_000;

/**
 * Whether a command ran in a memory its sandbox has let go of since: nothing of it runs, so it has no end to ask for and
 * no kill to be sent. By generations its sandbox's record counts, never a gateway's clock.
 */
export const ranInGoneMemory = (
	{ memoryGeneration = 0 }: Pick<StoredCommand, "memoryGeneration">,
	{ memoryDropped }: Pick<StoredSandbox, "memoryDropped">,
): boolean => memoryGeneration < (memoryDropped?.generation ?? 0);

/**
 * How long after a machine ended its host may still be asked how the commands on it did (`memoryDropped.settlesAt`):
 * longer than the gateway that recorded the end takes to ask (`RECONCILE_MS`), and to write what it was told.
 */
export const ENDED_SETTLES_MS = 10_000;

/** Whether a command's machine has just ended, and its host may still say that the command had succeeded by then. */
export const mayHaveSucceeded = (
	command: Pick<StoredCommand, "memoryGeneration">,
	sandbox: Pick<StoredSandbox, "memoryDropped">,
	at: number,
): boolean => ranInGoneMemory(command, sandbox) && at < (sandbox.memoryDropped?.settlesAt ?? 0);

export interface CommandEndsOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	/** The commands this gateway is waiting for, and what ends each wait. */
	readonly running: Map<string, AbortController>;
	/** Tells the held follows of a command here that it has ended. */
	readonly wake: (commandId: string) => void;
}

export interface CommandEnds {
	endCommand(
		commandId: string,
		result: ExecResult,
		rerunAs?: string,
		owner?: boolean,
		expected?: StoredCommand,
	): Promise<StoredCommand | undefined>;
	settleCommand(
		commandId: string,
		change: (running: StoredCommand) => StoredCommand | undefined,
		expected?: StoredCommand,
		onSeen?: (latest: StoredCommand) => void,
	): Promise<StoredCommand | undefined>;
	heldForRerun(command: CommandHead, result: ExecResult | CommandProgress, at: number): boolean;
	endable<C extends CommandHead>(
		command: C,
		answered?: boolean,
		succeeded?: boolean,
		beforeStop?: boolean,
	): Promise<{ readonly gone: C | StoredCommand } | "hold" | "unknown" | "end">;
	endedWithMemory<C extends CommandHead>(
		command: C,
		sandbox?: StoredSandbox,
		told?: boolean,
	): Promise<C | StoredCommand | undefined>;
}

export function createCommandEnds(options: CommandEndsOptions): CommandEnds {
	const { store, now, running: runningCommands, wake } = options;

	/**
	 * Records a running command's end; one no longer `running` (a kill or a stop landed first) is kept as it is. Output
	 * already recorded while it ran is kept: a real end's output starts with it, and an end Kantel made up (its result
	 * lost, its host gone) adds its reason after it.
	 */
	async function endCommand(
		commandId: string,
		result: ExecResult,
		rerunAs?: string,
		/** Its owner, the call that ran it: the one that records an end its sandbox's upgrade runs again. */
		owner = false,
		expected?: StoredCommand,
	): Promise<StoredCommand | undefined> {
		const at = now();
		let seen: StoredCommand | undefined;
		const ended = await settleCommand(
			commandId,
			(latest) => {
				if (!owner && heldForRerun(latest, result, at)) return undefined;
				return {
					...latest,
					state: result.timedOut ? "timed_out" : "exited",
					exitCode: result.exitCode,
					...recordOutput(latest, result, "end"),
					endedAt: at,
					durationMs: at - latest.startedAt,
					...(result.needsMicrovm === undefined
						? {}
						: {
								needsMicrovm: {
									command: result.needsMicrovm.command,
									reason: result.needsMicrovm.reason,
									...(result.needsMicrovm.inferred === true ? { inferred: true } : {}),
								},
							}),
					...(result.terminated === undefined ? {} : { terminated: result.terminated }),
					...(rerunAs === undefined ? {} : { rerunAs }),
				};
			},
			expected,
			(latest) => {
				seen = latest;
			},
		);
		return ended ?? seen ?? (await store.commands.get(commandId));
	}

	/**
	 * Moves a command out of `running` with `change`, atomically: `undefined` when it was no longer running (another
	 * end, a kill or a stop got there first, on any gateway), which is then kept as it is.
	 */
	async function settleCommand(
		commandId: string,
		change: (running: StoredCommand) => StoredCommand | undefined,
		expected?: StoredCommand,
		onSeen?: (latest: StoredCommand) => void,
	): Promise<StoredCommand | undefined> {
		let won = false;
		const written = await store.commands.update(
			commandId,
			(latest) => {
				onSeen?.(latest);
				const next = latest.state === "running" ? change(latest) : undefined;
				won = next !== undefined;
				return next;
			},
			expected,
		);
		if (won) wake(commandId);
		return won ? written : undefined;
	}

	/**
	 * Whether a command's end, needing a microVM (as its runtime said, in a sandbox with `autoUpgrade`), is its owner's to
	 * record with its run again: until `RERUN_CLAIM_MS` after a reader first saw it (`rerunPending`), when its owner is
	 * taken to be gone and the end is recorded as it is. Until then so is any other end read of it: its microVM doesn't know
	 * it, which doesn't make it lost.
	 */
	const heldForRerun = (command: CommandHead, result: ExecResult | CommandProgress, at: number): boolean => {
		if (command.autoUpgrade !== true || isCommandProgress(result)) return false;
		if (command.rerunPending !== undefined) return at - command.rerunPending < RERUN_CLAIM_MS;
		return result.needsMicrovm !== undefined && result.needsMicrovm.inferred !== true;
	};

	/**
	 * What may be recorded of a running command once an end of it has been read (its backend's answer, or that its
	 * backend doesn't know it), checked after the read, against its sandbox as it is now:
	 * - `gone`: a boot has let go of its memory since it started, and it is killed, saying why (`endedWithMemory`);
	 * - `hold`: nothing, for now: its sandbox is booting fresh from paused, or being moved without its memory past where
	 *   anything ends in it (paused, or its source being stopped for the move, where only an answer from the source is
	 *   still a real end), and its publishing kills it, or a failed boot or a rollback leaves it running; or its sandbox is
	 *   being stopped or deleted, which kills it once its machine is down, or fails and leaves it running; or its call
	 *   failed as its sandbox was booted again (a recovery resets the machine), whose publishing says whether it ended, or
	 *   as its machine ended, whose host may still say how it did;
	 * - `unknown`: its sandbox or that kill couldn't be read or written, so whether its memory went isn't known: asked
	 *   again;
	 * - `end`: the end is its own, read from the memory it runs in (a boot that lets that memory go writes so before
	 *   any machine that doesn't know it can be asked).
	 */
	async function endable<C extends CommandHead>(
		command: C,
		/** The end is the backend's answer from where it ran, not a failure of its call (which its machine's stop makes). */
		answered = false,
		/** It succeeded, which is a real end, whatever has become of its machine or memory since. */
		succeeded = false,
		/** Read before the stop or delete its sandbox is in was asked of its host, so it can't be its machine going for that. */
		beforeStop = false,
	): Promise<{ readonly gone: C | StoredCommand } | "hold" | "unknown" | "end"> {
		let sandbox: StoredSandbox | undefined;
		try {
			sandbox = await store.sandboxes.get(command.sandboxId);
			const gone = succeeded ? undefined : await endedWithMemory(command, sandbox, answered);
			if (gone !== undefined) return { gone };
			// Its call failed as its machine ended, which says nothing of whether it had succeeded: its host may yet.
			if (!succeeded && sandbox !== undefined && mayHaveSucceeded(command, sandbox, now())) return "hold";
		} catch {
			return "unknown";
		}
		if (!succeeded && !beforeStop && (sandbox?.state === "stopping" || sandbox?.state === "deleting")) return "hold";
		// A boot from its disk under way that lets its paused memory go once it has booted fresh.
		if (sandbox?.memoryDropping !== undefined) return "hold";
		// A boot of a sandbox that ran under way: a failed call may be its machine reset, which its publishing ends it for.
		if (!answered && sandbox?.state === "starting" && mayHaveRun(sandbox.booting)) return "hold";
		// A move that lets its memory go: from paused, or from running once its source is being stopped. From then on a
		// failed call is its machine's stop, and its kill is the move's. While it is `stopping`, an answer its source gave
		// is still its real end (the source may not have stopped yet); from `final-copy` on, nothing ends there.
		const moving = sandbox?.moving;
		if (moving !== undefined && moving.keepMemory !== true) {
			if (moving.from === "paused") return "hold";
			if (moving.from === "running" && moving.phase !== "copying" && !(answered && moving.phase === "stopping")) {
				return "hold";
			}
		}
		return "end";
	}

	/**
	 * The one rule for a command whose memory went (`ranInGoneMemory`): one still `running` is killed, saying why
	 * (`memoryDropped.why`), never asked of its backend (whose machine now is a new one, which doesn't know it) nor taken
	 * as lost. Answers the command as it is then, or undefined where the rule doesn't apply. `sandbox`: its sandbox as
	 * just read, if the caller has it.
	 *
	 * Nor does it apply yet where its machine has just ended (`mayHaveSucceeded`), unless its host has `told` the caller
	 * how it ended: another may be asking, and a kill written first would lose the success it is told of.
	 */
	async function endedWithMemory<C extends CommandHead>(
		command: C,
		sandbox?: StoredSandbox,
		told = false,
	): Promise<C | StoredCommand | undefined> {
		if (command.state !== "running") return undefined;
		const ranIn = sandbox ?? (await store.sandboxes.get(command.sandboxId));
		const dropped = ranIn?.memoryDropped;
		if (ranIn === undefined || dropped === undefined || !ranInGoneMemory(command, ranIn)) return undefined;
		const at = now();
		if (!told && mayHaveSucceeded(command, ranIn, at)) return undefined;
		const killed = await settleCommand(command.id, (latest) =>
			(latest.memoryGeneration ?? 0) < dropped.generation
				? { ...latest, state: "killed", endedAt: at, durationMs: at - latest.startedAt, ...noted(latest, dropped.why) }
				: undefined,
		);
		if (killed !== undefined) {
			runningCommands.get(command.id)?.abort();
			runningCommands.delete(command.id);
		}
		return killed ?? (await store.commands.get(command.id)) ?? command;
	}

	return { endCommand, settleCommand, heldForRerun, endable, endedWithMemory };
}
