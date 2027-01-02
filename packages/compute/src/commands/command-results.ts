/** Running commands brought up to date from their sandbox's backend: their output so far, and their ends. */
import { KantelError } from "@kantel/contracts";
import { type CommandProgress, isCommandProgress, type SandboxBackend } from "../backend.ts";
import type { ComputeStore, StoredCommand, StoredSandbox } from "../store.ts";
import { inTurns } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import type { CommandEnds } from "./command-ends.ts";
import { type CommandOutcome, mayHaveSucceeded, ranInGoneMemory, succeeded } from "./command-outcomes.ts";
import { type CommandHead, outputUnkept, recordOutput } from "./command-output.ts";

/** How often a foreground call whose follow can't say asks for its command's end: from the first to the second. */
export const EXEC_FOLLOW_MIN_MS = 1_000;
export const EXEC_FOLLOW_MAX_MS = 30_000;
/** The longest a stop, a delete or a list waits to bring in the ends of a sandbox's commands no gateway here follows. */
export const RECONCILE_MS = 5_000;
/** The longest a read, or a whole list, waits for a host to say how the commands of a machine that just ended did. */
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

/** How a command is brought up to date (`fetchedCommand`). */
export interface FetchHow {
	/**
	 * Given its output so far, by a held follow (`follow.ts`), to say whether to record it: one looks more often than the
	 * record needs writing, and has just read the command with its sandbox (`endedWithMemory`) itself.
	 */
	readonly progress?: (progress: CommandProgress) => boolean;
	/** Ends the wait for its backend, which leaves the command as it was. */
	readonly signal?: AbortSignal;
	/** Its sandbox as just read, if the caller has it. */
	readonly sandbox?: StoredSandbox;
	/** Its output so far isn't wanted, only its end. */
	readonly endOnly?: boolean;
	/** The caller is who ends the commands of a machine that has just ended, and waits for its host to say how each did. */
	readonly settles?: boolean;
	/**
	 * Asked by the stop or delete its sandbox is in: whether its host is still to be asked for that. An end that comes
	 * while it is, is the command's own.
	 */
	readonly beforeStop?: () => boolean;
	/** Ends the wait for a host whose machine has just ended: the whole list's, if the command is asked for with others. */
	readonly endedAsk?: () => AbortSignal;
}

/** How a list of them is (`reconciledCommands`). */
export interface ReconcileHow extends Pick<FetchHow, "sandbox" | "endOnly" | "settles"> {
	/** For a stop or delete whose host is asked for it next: an answer that comes later isn't taken as from before it. */
	readonly beforeStop?: boolean;
}

export interface CommandResults {
	fetchedCommand<C extends CommandHead>(command: C, how?: FetchHow): Promise<C | StoredCommand>;
	reconciledCommands<C extends CommandHead>(listed: readonly C[], how?: ReconcileHow): Promise<(C | StoredCommand)[]>;
	awaitedEnd(command: StoredCommand): Promise<StoredCommand>;
}

/** What a backend's refusal to say how a command did tells of it. */
function outcomeOfRefusal(error: unknown): CommandOutcome {
	if (error instanceof KantelError) {
		if (error.code === "not_found") return { kind: "not known" };
		if (error.code === "conflict" || error.code === "not_supported") return { kind: "can't say" };
	}
	return { kind: "no answer" };
}

/** What is recorded of a command its backend no longer knows. */
const LOST_RESULT = {
	exitCode: 1,
	stdout: "",
	stderr: "Kantel lost this command's result: its sandbox's host no longer knows it (it or the sandbox restarted)\n",
	timedOut: false,
};

export function createCommandResults(options: CommandResultsOptions): CommandResults {
	const { store, backend, now, running: runningCommands } = options;
	const { closed, pauseUnlessClosed } = options.work;
	const { endCommand, endedAsTold, heldForRerun, endingOf, endedWithMemory } = options.ends;

	/**
	 * A running command as its backend has it now: its output so far (what `attach` shows while it runs), and ended once
	 * the backend says so, as far as it may be (`endingOf`). One no gateway here is waiting for (the one that started it
	 * closed, or is another replica) is lost once the backend no longer knows it.
	 */
	async function fetchedCommand<C extends CommandHead>(command: C, how: FetchHow = {}): Promise<C | StoredCommand> {
		const { progress } = how;
		let { sandbox, signal } = how;
		// Nor is a lost sandbox's asked for: its record is all there is until its loss kills it.
		if (command.state !== "running" || sandbox?.state === "lost") return command;
		const told = await endedAsTold(command.id);
		if (told !== undefined) return told;
		if (progress === undefined) {
			try {
				sandbox ??= await store.sandboxes.get(command.sandboxId);
				// Its memory gone since it started: killed, saying why, never asked for.
				const gone = sandbox === undefined ? undefined : await endedWithMemory(command, sandbox);
				if (gone !== undefined) return gone;
				// Its machine has just ended, and its host may be gone too. Whoever ends the command next asks for longer: who
				// heard of the end, or a stop or delete.
				const endsIt = how.settles === true || how.beforeStop !== undefined;
				if (!endsIt && sandbox !== undefined && mayHaveSucceeded(command, sandbox, now())) {
					const soon = how.endedAsk?.() ?? AbortSignal.timeout(ENDED_ASK_MS);
					signal = signal === undefined ? soon : AbortSignal.any([signal, soon]);
				}
			} catch {
				return command;
			}
		}
		const followed = runningCommands.has(command.id);
		if (how.endOnly === true && (followed || (await stillRuns(command, signal)))) return command;
		const { outcome, soFar } = await askedOf(command, signal, how.beforeStop);
		// One a gateway here follows is left to that gateway to end: a foreground one always, as its answer has the whole of
		// its output, and a detached one unless its end has come. But a success is taken from whoever hears of it first, and
		// one whose memory has gone is waited for no longer.
		const waitedFor = followed && (command.detached !== true || outcome.kind !== "ended");
		const goneBefore = sandbox !== undefined && ranInGoneMemory(command, sandbox);
		if (waitedFor && !goneBefore && !succeeded(outcome) && outcome.kind !== "still runs") return command;
		const ending = await endingOf(command, outcome, { seen: sandbox, settles: how.settles });
		if (ending === "leave") {
			if (soFar === undefined || progress?.(soFar) === false) return command;
			return (await recordProgress(command.id, soFar)) ?? command;
		}
		if (ending === "unread") return command;
		if (ending !== "record") return ending.gone;
		if (outcome.kind !== "ended") return (await endCommand(command.id, LOST_RESULT)) ?? command;
		const { result } = outcome;
		// Its owner runs it again in the microVM its sandbox upgrades to, and records its end with that: seen, and left.
		if (heldForRerun(command, result, now())) {
			if (waitedFor || command.rerunPending !== undefined) return command;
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

	/** What a command's backend says of it, asked once, and its output so far where it says so. */
	async function askedOf(
		{ sandboxId, id }: CommandHead,
		signal?: AbortSignal,
		beforeStop?: () => boolean,
	): Promise<{ readonly outcome: CommandOutcome; readonly soFar?: CommandProgress }> {
		if (backend.keptCommands === undefined) return { outcome: { kind: "can't say" } };
		if (signal?.aborted === true) return { outcome: { kind: "no answer" } };
		try {
			const result = await backend.keptCommands.result(sandboxId, id, { signal });
			if (result === undefined) return { outcome: { kind: "still runs" } };
			if (isCommandProgress(result)) return { outcome: { kind: "still runs" }, soFar: result };
			return { outcome: { kind: "ended", result, beforeStop: beforeStop?.() === true } };
		} catch (error) {
			return { outcome: outcomeOfRefusal(error) };
		}
	}

	/**
	 * Whether a command's sandbox, asked for none of its output, says it still runs, or can't be asked now. Not where it
	 * has ended, or keeps no output to say so with: its result says then.
	 */
	async function stillRuns({ sandboxId, id }: CommandHead, signal?: AbortSignal): Promise<boolean> {
		if (backend.keptCommands === undefined) return false;
		if (signal?.aborted === true) return true;
		const none = { offset: Number.MAX_SAFE_INTEGER, length: 1 };
		try {
			return !(await backend.keptCommands.output(sandboxId, id, "stdout", none, signal)).ended;
		} catch (error) {
			return !outputUnkept(error);
		}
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
	 * A few are asked for at a time, and for at most RECONCILE_MS in all (ENDED_ASK_MS for those of a machine that has just
	 * ended), so a list, stop or delete never waits long on a host that doesn't answer: those not answered by then are as
	 * they were, and nothing goes on asking for them.
	 */
	async function reconciledCommands<C extends CommandHead>(
		listed: readonly C[],
		{ beforeStop = false, ...how }: ReconcileHow = {},
	): Promise<(C | StoredCommand)[]> {
		const over = new AbortController();
		const { signal } = over;
		const timesUp = new Promise<undefined>((resolve) => {
			signal.addEventListener("abort", () => resolve(undefined), { once: true });
		});
		const timer = setTimeout(() => over.abort(), RECONCILE_MS);
		let ended: AbortSignal | undefined;
		const asked: FetchHow = {
			...how,
			signal,
			endedAsk: () => (ended ??= AbortSignal.timeout(ENDED_ASK_MS)),
			...(beforeStop ? { beforeStop: () => !signal.aborted } : {}),
		};
		return inTurns(listed, RECONCILE_AT_ONCE, async (command) => {
			if (signal.aborted) return command;
			return (await Promise.race([fetchedCommand(command, asked).catch(() => command), timesUp])) ?? command;
		}).finally(() => clearTimeout(timer));
	}

	/**
	 * A foreground command's end, for a call whose follow of it read an end that can't be recorded yet (`endingOf`): its
	 * record read, and asked of its backend as a detached one is (`fetchedCommand`, which holds as `endingOf` does), from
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
