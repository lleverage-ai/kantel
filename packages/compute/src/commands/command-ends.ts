/** How a running command's record ends: once, by whichever gateway comes first, as `command-outcomes.ts` has it. */
import type { CommandProgress, ExecResult } from "../backend.ts";
import { isCommandProgress } from "../backend.ts";
import type { ComputeStore, StoredCommand, StoredSandbox } from "../store.ts";
import type { GatewayWork } from "../work.ts";
import { type CommandOutcome, commandEnding, LOST_COMMAND_MS, succeeded } from "./command-outcomes.ts";
import { type CommandHead, noted, recordOutput } from "./command-output.ts";

/** How long a command's end that needs a microVM waits for its owner to record it with its run again. */
export const RERUN_CLAIM_MS = 10 * 60_000;

/**
 * How long after a machine ended its host may still be asked how the commands on it did (`memoryDropped.settlesAt`):
 * longer than the gateway that recorded the end takes to ask (`RECONCILE_MS`), and to write what it was told.
 */
export const ENDED_SETTLES_MS = 10_000;

/** How long an end that the store wouldn't take is written again, and how far apart: from the first, doubling. */
const STORE_FOR_MS = 2 * 60_000;
const STORE_AGAIN_MIN_MS = 250;
const STORE_AGAIN_MAX_MS = 15_000;

export interface CommandEndsOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing" | "pauseUnlessClosed">;
	/** The commands this gateway is waiting for, and what ends each wait. */
	readonly running: Map<string, AbortController>;
	/** Tells the held follows of a command here that it has ended. */
	readonly wake: (commandId: string) => void;
}

/** How a command's end is recorded (`endCommand`). */
export interface EndCommandHow {
	/** By its owner, the call that ran it: the one that records an end its sandbox's upgrade runs again. */
	readonly owner?: boolean;
	readonly rerunAs?: string;
	/** Its record as last read, for the store to write in one statement where it is that still. */
	readonly expected?: StoredCommand;
	/** Waits for a store that won't take it now, rather than fail. */
	readonly waits?: boolean;
}

export interface CommandEnds {
	endCommand(commandId: string, result: ExecResult, how?: EndCommandHow): Promise<StoredCommand | undefined>;
	endedAsTold(commandId: string): Promise<StoredCommand | undefined>;
	settleCommand(
		commandId: string,
		change: (running: StoredCommand) => StoredCommand | undefined,
	): Promise<StoredCommand | undefined>;
	killCommand(
		commandId: string,
		killed: (running: StoredCommand) => StoredCommand | undefined,
	): Promise<StoredCommand | undefined>;
	heldForRerun(command: CommandHead, result: ExecResult | CommandProgress, at: number): boolean;
	endingOf<C extends CommandHead>(
		command: C,
		outcome: CommandOutcome,
		how?: { readonly seen?: StoredSandbox; readonly settles?: boolean },
	): Promise<{ readonly gone: C | StoredCommand } | "record" | "leave" | "unread">;
	endedWithMemory<C extends CommandHead>(
		command: C,
		sandbox?: StoredSandbox,
		outcome?: CommandOutcome,
		settles?: boolean,
	): Promise<C | StoredCommand | undefined>;
}

export function createCommandEnds(options: CommandEndsOptions): CommandEnds {
	const { store, now, running: runningCommands, wake } = options;
	const { closed, keepGoing, pauseUnlessClosed } = options.work;

	/**
	 * The commands this gateway was told had succeeded, until that is stored: what each one's record becomes. Whatever
	 * would end one here otherwise meanwhile, killed or its result lost, records that instead (`settle`).
	 */
	const told = new Map<string, (running: StoredCommand) => StoredCommand | undefined>();

	/**
	 * Records a running command's end; one no longer `running` (a kill or a stop landed first) is kept as it is. Output
	 * already recorded while it ran is kept: a real end's output starts with it, and an end Kantel made up (its result
	 * lost, its host gone) adds its reason after it.
	 *
	 * A success the store doesn't take at once is written again in the background (`untilStored`), though the caller is
	 * told that it failed: its host may have let go of it by the time anyone asks again.
	 */
	async function endCommand(
		commandId: string,
		result: ExecResult,
		{ owner = false, rerunAs, expected, waits = false }: EndCommandHow = {},
	): Promise<StoredCommand | undefined> {
		const at = now();
		const end = (latest: StoredCommand): StoredCommand => ({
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
		});
		const ended = (latest: StoredCommand) => (!owner && heldForRerun(latest, result, at) ? undefined : end(latest));
		const write = async (): Promise<StoredCommand | undefined> => {
			let seen: StoredCommand | undefined;
			const written = await settle(commandId, ended, expected, (latest) => {
				seen = latest;
			});
			return written ?? seen ?? (await store.commands.get(commandId));
		};
		const success = succeeded({ kind: "ended", result });
		if (success && !told.has(commandId)) told.set(commandId, ended);
		try {
			const written = await write();
			letGoOf(commandId, ended);
			return written;
		} catch (error) {
			if (!waits && !success) throw error;
			const stored = untilStored(write, error).finally(() => letGoOf(commandId, ended));
			if (waits) return stored;
			keepGoing(stored, "command-end", commandId);
			throw error;
		}
	}

	/** Keeps a success (`told`) no longer, if it is that one. */
	const letGoOf = (commandId: string, ended: (running: StoredCommand) => StoredCommand | undefined) => {
		if (told.get(commandId) === ended) told.delete(commandId);
	};

	/**
	 * Records the success this gateway was told of a command and hasn't stored yet, if there is one: undefined where there
	 * is none, or the store still won't take it. So nobody need ask its host again, which may have let go of it.
	 */
	async function endedAsTold(commandId: string): Promise<StoredCommand | undefined> {
		if (!told.has(commandId)) return undefined;
		return settle(commandId, () => undefined).catch(() => undefined);
	}

	/** Writes again what the store wouldn't take (`failure`), for up to `STORE_FOR_MS` or until this gateway closes. */
	async function untilStored<T>(write: () => Promise<T>, failure: unknown): Promise<T> {
		let last = failure;
		const until = Date.now() + STORE_FOR_MS;
		for (let wait = STORE_AGAIN_MIN_MS; Date.now() < until; wait = Math.min(wait * 2, STORE_AGAIN_MAX_MS)) {
			await pauseUnlessClosed(wait);
			if (closed.aborted) break;
			try {
				return await write();
			} catch (error) {
				last = error;
			}
		}
		throw last;
	}

	/**
	 * Moves a command out of `running` with `change`, atomically: `undefined` when it was no longer running (another
	 * end, a kill or a stop got there first, on any gateway), which is then kept as it is. Every end written here goes by
	 * this: one that this gateway was told had succeeded (`told`) ends with that, whatever `change` is.
	 */
	async function settle(
		commandId: string,
		change: (running: StoredCommand) => StoredCommand | undefined,
		expected?: StoredCommand,
		onSeen?: (latest: StoredCommand) => void,
	): Promise<StoredCommand | undefined> {
		let won = false;
		let kept: ReturnType<typeof told.get>;
		const written = await store.commands.update(
			commandId,
			(latest) => {
				onSeen?.(latest);
				kept = told.get(commandId);
				const next = latest.state === "running" ? (kept?.(latest) ?? change(latest)) : undefined;
				won = next !== undefined;
				return next;
			},
			expected,
		);
		// Written, or ended otherwise already: there is nothing more to keep it for.
		if (kept !== undefined) letGoOf(commandId, kept);
		if (won) wake(commandId);
		return won ? written : undefined;
	}

	/**
	 * Kills a command (`settle`, with its record as `killed` makes it) and ends this gateway's wait for it. Every kill goes
	 * by here, a caller's and Kantel's own. One this gateway was told had succeeded ends with that instead, so look at the
	 * state of what is answered.
	 */
	async function killCommand(
		commandId: string,
		killed: (running: StoredCommand) => StoredCommand | undefined,
	): Promise<StoredCommand | undefined> {
		const ended = await settle(commandId, killed);
		if (ended !== undefined) {
			runningCommands.get(commandId)?.abort();
			runningCommands.delete(commandId);
		}
		return ended;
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
	 * What may be done with a running command whose `outcome` has come (`commandEnding`), by its sandbox as it is now, read
	 * here where that matters. To be killed, it has been (`gone`: as it is now). `unread`: its sandbox or that kill
	 * couldn't be read or written, so what may be done isn't known, and is asked again.
	 *
	 * `seen` is its sandbox as read before its host was asked, if the caller has it: a memory gone by then is gone still.
	 * `settles`: the caller is who ends the commands of a machine that has just ended.
	 */
	async function endingOf<C extends CommandHead>(
		command: C,
		outcome: CommandOutcome,
		{ seen, settles }: { readonly seen?: StoredSandbox; readonly settles?: boolean } = {},
	): Promise<{ readonly gone: C | StoredCommand } | "record" | "leave" | "unread"> {
		const { kind } = outcome;
		if (succeeded(outcome)) return "record";
		try {
			const goneBefore = seen && (await endedWithMemory(command, seen, outcome, settles));
			if (goneBefore !== undefined) return { gone: goneBefore };
			if (kind === "still runs" || kind === "can't say" || kind === "no answer") return "leave";
			if (kind === "not known" && now() - command.startedAt < LOST_COMMAND_MS) return "leave";
			const sandbox = await store.sandboxes.get(command.sandboxId);
			const gone = sandbox && (await endedWithMemory(command, sandbox, outcome, settles));
			if (gone !== undefined) return { gone };
			return commandEnding(command, outcome, sandbox, now()) === "record" ? "record" : "leave";
		} catch {
			return "unread";
		}
	}

	/**
	 * Kills a running command whose memory went, saying why (`memoryDropped.why`), where that is what becomes of it
	 * (`commandEnding`): never asked of its backend again, whose machine now is a new one, nor taken as lost. Answers the
	 * command as it is then, or undefined where it isn't to be killed. `sandbox`: its sandbox as just read, if the caller
	 * has it. `outcome`: what the caller was told of it, if it asked.
	 */
	async function endedWithMemory<C extends CommandHead>(
		command: C,
		sandbox?: StoredSandbox,
		outcome: CommandOutcome = { kind: "no answer" },
		settles = false,
	): Promise<C | StoredCommand | undefined> {
		if (command.state !== "running") return undefined;
		const ranIn = sandbox ?? (await store.sandboxes.get(command.sandboxId));
		const dropped = ranIn?.memoryDropped;
		if (dropped === undefined || commandEnding(command, outcome, ranIn, now(), settles) !== "kill") return undefined;
		const at = now();
		const killed = await killCommand(command.id, (latest) =>
			(latest.memoryGeneration ?? 0) < dropped.generation
				? { ...latest, state: "killed", endedAt: at, durationMs: at - latest.startedAt, ...noted(latest, dropped.why) }
				: undefined,
		);
		return killed ?? (await store.commands.get(command.id)) ?? command;
	}

	const settleCommand: CommandEnds["settleCommand"] = (commandId, change) => settle(commandId, change);

	return { endCommand, endedAsTold, settleCommand, killCommand, heldForRerun, endingOf, endedWithMemory };
}
