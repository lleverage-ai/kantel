/** Running commands brought up to date from their sandbox's backend: their output so far, and their ends. */
import { KantelError } from "@kantel/contracts";
import { type CommandProgress, type ExecResult, isCommandProgress, type SandboxBackend } from "../backend.ts";
import type { ComputeStore, StoredCommand, StoredSandbox } from "../store.ts";
import { inTurns } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import { type CommandEnds, mayHaveSucceeded } from "./command-ends.ts";
import { type CommandHead, outputUnkept, recordOutput } from "./command-output.ts";

/** How long after its start a detached command its backend doesn't know is taken as lost, not as not yet started. */
const LOST_COMMAND_MS = 60_000;
/** How often a foreground call whose follow can't say asks for its command's end: from the first to the second. */
export const EXEC_FOLLOW_MIN_MS = 1_000;
export const EXEC_FOLLOW_MAX_MS = 30_000;
/** The longest a stop, a delete or a list waits to bring in the ends of a sandbox's commands no gateway here follows. */
export const RECONCILE_MS = 5_000;
/** The longest a read or a list waits for a host whose machine has just ended to say how a command on it did. */
const ENDED_ASK_MS = 1_000;
/** How many of a sandbox's running commands its host is asked about at once. */
const RECONCILE_AT_ONCE = 8;

export interface CommandResultsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "closed" | "pauseUnlessClosed">;
	/** The commands this gateway is waiting for, and what ends each wait. */
	readonly running: Map<string, AbortController>;
	readonly ends: CommandEnds;
}

export interface CommandResults {
	fetchedCommand<C extends CommandHead>(
		command: C,
		how?: {
			readonly progress?: (progress: CommandProgress) => boolean;
			readonly signal?: AbortSignal;
			readonly sandbox?: StoredSandbox;
			readonly endOnly?: boolean;
			readonly settles?: boolean;
			readonly beforeStop?: () => boolean;
		},
	): Promise<C | StoredCommand>;
	reconciledCommands<C extends CommandHead>(
		listed: readonly C[],
		how?: {
			readonly beforeStop?: boolean;
			readonly sandbox?: StoredSandbox;
			readonly endOnly?: boolean;
			readonly settles?: boolean;
		},
	): Promise<(C | StoredCommand)[]>;
	awaitedEnd(command: StoredCommand): Promise<StoredCommand>;
}

export function createCommandResults(options: CommandResultsOptions): CommandResults {
	const { store, backend, now, running: runningCommands } = options;
	const { closed, pauseUnlessClosed } = options.work;
	const { endCommand, heldForRerun, endable, endedWithMemory } = options.ends;

	/**
	 * A running command as its backend has it now: its output so far (what `attach` shows while it runs), and ended once
	 * the backend says so. One no gateway here is waiting for (the one that started it closed, or is another replica) is
	 * lost once the backend no longer knows it; one a gateway here follows is left to that gateway to end.
	 *
	 * `progress`, a held follow's (`follow.ts`), is given its output so far, and says whether to record it: it looks more
	 * often than the record needs writing, and has just read the command with its sandbox (`endedWithMemory`) itself.
	 * `signal` ends its wait for the backend, which leaves the command as it was. `sandbox`: its sandbox as just read, if
	 * the caller has it. `settles`: the caller ends the command itself, whatever its host says or doesn't. `endOnly`: its
	 * output so far isn't wanted, only its end. `beforeStop`: asked by the stop or delete its sandbox is in, and whether
	 * its host is still to be asked for that: an end that comes while it is, is the command's own.
	 */
	async function fetchedCommand<C extends CommandHead>(
		command: C,
		how: {
			readonly progress?: (progress: CommandProgress) => boolean;
			readonly signal?: AbortSignal;
			readonly sandbox?: StoredSandbox;
			readonly endOnly?: boolean;
			readonly settles?: boolean;
			readonly beforeStop?: () => boolean;
		} = {},
	): Promise<C | StoredCommand> {
		const { progress } = how;
		let { signal } = how;
		// Nor is a lost sandbox's asked for: its record is all there is until its loss kills it.
		if (command.state !== "running" || how.sandbox?.state === "lost") return command;
		if (progress === undefined) {
			try {
				const sandbox = how.sandbox ?? (await store.sandboxes.get(command.sandboxId));
				// Its memory gone since it started: killed, saying why, never asked for.
				const gone = sandbox === undefined ? undefined : await endedWithMemory(command, sandbox);
				if (gone !== undefined) return gone;
				// Its machine has just ended, and its host may be gone too. Whoever ends the command next asks for longer: who
				// heard of the end, or a stop or delete.
				const endsIt = how.settles === true || how.beforeStop !== undefined;
				if (!endsIt && sandbox !== undefined && mayHaveSucceeded(command, sandbox, now())) {
					const soon = AbortSignal.timeout(ENDED_ASK_MS);
					signal = signal === undefined ? soon : AbortSignal.any([signal, soon]);
				}
			} catch {
				return command;
			}
		}
		if (backend.keptCommands === undefined) return command;
		const followed = runningCommands.has(command.id);
		if (how.endOnly === true && (followed || (await stillRuns(command, signal)))) return command;
		// A foreground one a gateway here waits for is ended by that wait, and only its output so far is recorded; one none
		// here does outlived its gateway (on a backend that runs commands on past their call) or is another replica's, and
		// is asked for as a detached one is.
		if (command.detached !== true && followed) return progressOf(command, progress, signal);
		let result: ExecResult | CommandProgress | undefined;
		// Made up here (its backend no longer knows it), not its backend's answer.
		let lost = false;
		let own = false;
		try {
			result = await backend.keptCommands.result(command.sandboxId, command.id, { signal });
			own = how.beforeStop?.() === true;
		} catch (error) {
			// Not just started (a start the backend hasn't recorded yet reads as unknown too).
			// Nor while its sandbox isn't running: paused, its commands run on in its memory; starting, they are its
			// machine before's, which whatever lets that machine go kills, saying why, before it runs again.
			if (
				followed ||
				!(error instanceof KantelError && error.code === "not_found") ||
				now() - command.startedAt < LOST_COMMAND_MS ||
				(await store.sandboxes.get(command.sandboxId).catch(() => undefined))?.state !== "running"
			) {
				return command;
			}
			lost = true;
			result = {
				exitCode: 1,
				stdout: "",
				stderr:
					"Kantel lost this command's result: its sandbox's host no longer knows it (it or the sandbox restarted)\n",
				timedOut: false,
			};
		}
		if (result === undefined) return command;
		if (isCommandProgress(result)) {
			if (progress?.(result) === false) return command;
			return (await recordProgress(command.id, result)) ?? command;
		}
		// Checked again now it has been read: a boot may have let go of its memory meanwhile.
		const may = await endable(command, !lost, !lost && result.exitCode === 0, !lost && own);
		if (may === "hold" || may === "unknown") return command;
		if (may !== "end") return may.gone;
		// Its owner runs it again in the microVM its sandbox upgrades to, and records its end with that: seen, and left.
		if (heldForRerun(command, result, now())) {
			if (command.rerunPending !== undefined) return command;
			return (
				(await store.commands.update(command.id, (latest) =>
					latest.state === "running" && latest.rerunPending === undefined
						? { ...latest, rerunPending: now() }
						: undefined,
				)) ?? command
			);
		}
		return (await endCommand(command.id, result)) ?? command;
	}

	/**
	 * Whether a command's sandbox, asked for none of its output, says it still runs, or can't be asked now. Not where it
	 * has ended, or keeps no output to say so with: its result says then.
	 */
	async function stillRuns({ sandboxId, id }: CommandHead, signal?: AbortSignal): Promise<boolean> {
		if (backend.keptCommands === undefined) return false;
		const none = { offset: Number.MAX_SAFE_INTEGER, length: 1 };
		try {
			return !(await backend.keptCommands.output(sandboxId, id, "stdout", none, signal)).ended;
		} catch (error) {
			return !outputUnkept(error);
		}
	}

	/**
	 * A running foreground command's output so far, from its backend, for one a gateway here waits for: recorded, while
	 * its end is left to that wait (the backend's answer to it has the whole of its output). A backend that can't say
	 * leaves it as it is.
	 */
	async function progressOf<C extends CommandHead>(
		command: C,
		progress?: (progress: CommandProgress) => boolean,
		signal?: AbortSignal,
	): Promise<C | StoredCommand> {
		const result = await backend.keptCommands?.result(command.sandboxId, command.id, { signal }).catch(() => undefined);
		if (result === undefined || !isCommandProgress(result)) return command;
		if (progress?.(result) === false) return command;
		return (await recordProgress(command.id, result)) ?? command;
	}

	/**
	 * A running command's output so far, written while it is still running and only when it has more than is recorded
	 * (its backend keeps the start of each stream, so it only grows).
	 */
	async function recordProgress(commandId: string, progress: CommandProgress): Promise<StoredCommand | undefined> {
		let seen: StoredCommand | undefined;
		return store.commands
			.update(commandId, (latest) => {
				seen = latest;
				if (latest.state !== "running") return undefined;
				const output = recordOutput(latest, progress, "running");
				// Nothing new of it: most of a full command's readings.
				const same =
					output.stdout === latest.stdout &&
					output.stderr === latest.stderr &&
					output.truncated === latest.truncated &&
					(["stdout", "stderr"] as const).every(
						(stream) => output.cut?.[stream]?.cut === (latest.cut?.[stream]?.cut ?? false),
					);
				return same ? undefined : { ...latest, ...output };
			})
			.then((written) => written ?? seen);
	}

	/**
	 * A sandbox's commands (`listed`) as its backend has them: one that ended where no gateway here saw it gets its end.
	 * A few are asked for at a time, and for at most RECONCILE_MS in all, so a list, stop or delete never waits long on a
	 * host that doesn't answer: those not answered by then are as they were, and nothing goes on asking for them.
	 * `beforeStop`: for a stop or delete whose host is asked for it next, so an answer that comes later isn't taken as
	 * from before it. `sandbox`, `endOnly` and `settles` are `fetchedCommand`'s.
	 */
	async function reconciledCommands<C extends CommandHead>(
		listed: readonly C[],
		{
			beforeStop = false,
			...how
		}: {
			readonly beforeStop?: boolean;
			readonly sandbox?: StoredSandbox;
			readonly endOnly?: boolean;
			readonly settles?: boolean;
		} = {},
	): Promise<(C | StoredCommand)[]> {
		const over = new AbortController();
		const { signal } = over;
		const timesUp = new Promise<undefined>((resolve) => {
			signal.addEventListener("abort", () => resolve(undefined), { once: true });
		});
		const timer = setTimeout(() => over.abort(), RECONCILE_MS);
		const asked = { ...how, signal, ...(beforeStop ? { beforeStop: () => !signal.aborted } : {}) };
		return inTurns(listed, RECONCILE_AT_ONCE, async (command) => {
			if (signal.aborted) return command;
			return (await Promise.race([fetchedCommand(command, asked).catch(() => command), timesUp])) ?? command;
		}).finally(() => clearTimeout(timer));
	}

	/**
	 * A foreground command's end, for a call whose follow of it read an end that can't be recorded yet (`endable`): its
	 * record read, and asked of its backend as a detached one is (`fetchedCommand`, which holds as `endable` does), from
	 * 1 s doubling to 30 s apart, until it ends: killed by the move's commit, or its own end once the move is over.
	 */
	async function awaitedEnd(command: StoredCommand): Promise<StoredCommand> {
		let wait = EXEC_FOLLOW_MIN_MS;
		for (;;) {
			const stored = await store.commands.get(command.id).catch(() => undefined);
			if (stored !== undefined && stored.state !== "running") return stored;
			if (stored !== undefined) {
				const fetched = await fetchedCommand(stored).catch(() => stored);
				if (fetched.state !== "running") return fetched;
			}
			// This gateway closing: the wait is let go, the command left running for the next read, as a closing gateway
			// leaves any it follows.
			if (closed.aborted) return stored ?? command;
			await pauseUnlessClosed(wait);
			wait = Math.min(wait * 2, EXEC_FOLLOW_MAX_MS);
		}
	}

	return { fetchedCommand, reconciledCommands, awaitedEnd };
}
