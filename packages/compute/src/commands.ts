/**
 * Commands: run, followed and killed, their output kept in their records, and each brought to its end whatever became of
 * the gateway that ran it or the memory it ran in.
 */
import { computeSchema, type RouteHandlers, type SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { AccountFence } from "./account-fence.ts";
import type { Activity } from "./activity.ts";
import { encodeGrantee, type Principal } from "./auth.ts";
import {
	type CommandOutputPart,
	type CommandProgress,
	type ExecResult,
	type FileRange,
	isCommandProgress,
	isDetachedWaitEnded,
	type SandboxBackend,
} from "./backend.ts";
import {
	type CommandHead,
	type ListedCommand,
	listed,
	MAX_OUTPUT_CHARS,
	noted,
	outputCut,
	outputUnkept,
	recordOutput,
} from "./command-output.ts";
import { ACTIVITY_WRITE_MS } from "./due.ts";
import { createCommandFollows } from "./follow.ts";
import { decodeUtf8, MAX_FILE_BYTES } from "./guest-calls.ts";
import type { Idempotency } from "./idempotency.ts";
import type { Makers } from "./makers.ts";
import { moveNote } from "./move-notes.ts";
import { delay } from "./not-running.ts";
import { encodeNewestCursor, parseNewestCursor } from "./paging.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { ComputeStore, StoredCommand, StoredSandbox } from "./store.ts";
import type { Upgrades } from "./upgrades.ts";
import { bytesToBase64, homeFor, inTurns, messageOf, notFound, randomId, resolvePath } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type MemberRole = computeSchema.MemberRole;

/** How long a command's end that needs a microVM waits for its owner to record it with its run again. */
export const RERUN_CLAIM_MS = 10 * 60_000;
/** A command's default time limit. */
export const DEFAULT_TIMEOUT_MS = 30_000;
/** How long after its start a detached command its backend doesn't know is taken as lost, not as not yet started. */
const LOST_COMMAND_MS = 60_000;
/** How often a foreground call whose follow can't say asks for its command's end: from the first to the second. */
const EXEC_FOLLOW_MIN_MS = 1_000;
const EXEC_FOLLOW_MAX_MS = 30_000;
/** The longest a command's failed call waits for its sandbox's stop to settle before its failure is recorded. */
const STOP_SETTLE_MS = 120_000;
/** The most a list of commands answers, in bytes of JSON, but for the command that takes it there. */
const LIST_MAX_BYTES = 4 * 1024 * 1024;
/** How many of a list's running commands their sandbox's host is asked about at once. */
const LIST_AT_ONCE = 8;
/** The longest a stop, a delete or a list waits to bring in the ends of a sandbox's commands no gateway here follows. */
const RECONCILE_MS = 5_000;
/** How long after a boot let go of a sandbox's memory the sweep looks for its commands from before (`killDroppedOf`). */
export const DROPPED_SWEEP_MS = 60 * 60_000;

/**
 * A part of a command's stream as its record holds it (`stdout` or `stderr`): as much of its start as a record keeps
 * (`keptOutput`), and what followed it when Kantel ended the command.
 */
function recordedOutput(command: StoredCommand, stream: "stdout" | "stderr", range: FileRange): CommandOutputPart {
	const text = command[stream];
	const bytes = new TextEncoder().encode(text);
	const offset = Math.min(range.offset, bytes.byteLength);
	const truncated = outputCut(command, stream);
	return {
		bytes: bytes.subarray(offset, Math.min(offset + range.length, bytes.byteLength)),
		offset,
		size: bytes.byteLength,
		ended: command.state !== "running",
		truncated,
		limit: truncated ? Math.min(MAX_OUTPUT_CHARS, bytes.byteLength) : MAX_OUTPUT_CHARS,
	};
}

type CommandRoutes =
	| "runCommand"
	| "listCommands"
	| "getCommand"
	| "readCommandOutput"
	| "followCommand"
	| "killCommand";

export type CommandHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, CommandRoutes>;

export interface CommandsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** How often a sandbox another gateway is changing is read again. */
	readonly startPollMs: number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing" | "pauseUnlessClosed">;
	readonly access: Pick<SandboxAccess, "mayUse" | "recordedFor" | "requireRunning" | "sandboxFor" | "sandboxStillFor">;
	readonly makers: Pick<Makers, "actorOf">;
	readonly activity: Pick<Activity, "noteActivity">;
	readonly fence: Pick<AccountFence, "accountClosed" | "accountOpen">;
	readonly once: Idempotency["once"];
}

export interface Commands {
	/**
	 * The routes. An isolate whose command needed a microVM is upgraded by `upgradeIsolate`, for the command to be run again
	 * there: handed over here, as upgrades need what boots need of commands.
	 */
	handlers(upgradeIsolate: Upgrades["upgradeIsolate"]): CommandHandlers;
	runCommandOnce(
		principal: Principal,
		sandbox: StoredSandbox,
		body: computeSchema.RunCommandBody,
		how?: {
			readonly rerunOf?: string;
			readonly id?: string;
			readonly asRoot?: boolean;
			readonly beforeEnd?: (
				command: StoredCommand,
				result: ExecResult,
			) => Promise<{ readonly rerunAs?: string; readonly note?: string } | undefined>;
		},
	): Promise<StoredCommand>;
	reconciledCommands(sandboxId: string, listed?: readonly StoredCommand[]): Promise<StoredCommand[]>;
	sendPendingKills(sandboxId: string): Promise<void>;
	killCommandsOf(
		sandboxId: string,
		how?: { readonly listed?: readonly StoredCommand[]; readonly note?: string; readonly reconcile?: boolean },
	): Promise<void>;
	killDroppedOf(sandbox: StoredSandbox): Promise<void>;
	/** Lets go of every wait for a command, as the service closes. */
	stopWaiting(): void;
}

export function createCommands(options: CommandsOptions): Commands {
	const { store, backend, now, startPollMs, once } = options;
	const { closed, keepGoing, pauseUnlessClosed } = options.work;
	const { mayUse, recordedFor, requireRunning, sandboxFor, sandboxStillFor } = options.access;
	const { actorOf } = options.makers;
	const { noteActivity } = options.activity;
	const { accountClosed, accountOpen } = options.fence;

	/** The commands this gateway is waiting for, and what ends each wait. */
	const runningCommands = new Map<string, AbortController>();

	/** The held follows of commands on this gateway (`followCommand`). */
	const follows = createCommandFollows({
		backend,
		closed,
		awaited: (commandId) => runningCommands.has(commandId),
		fetched: (command, progress, signal) => fetchedCommand(command, { progress, signal }),
		whole: (commandId) => store.commands.get(commandId),
		recorded: recordedOutput,
		now,
	});

	/**
	 * Whether someone is told who ran a command: they did, or may read the account's members and keys. A key let only run
	 * commands learns nobody's name from it.
	 */
	const showsMaker = ({ createdBy }: CommandHead, principal: Principal, role: MemberRole): boolean => {
		const self = actorOf(principal);
		return (createdBy?.kind === self.kind && createdBy.id === self.id) || mayUse(principal, "account:read", role);
	};

	const statusView = (
		command: CommandHead,
		principal: Principal,
		role: MemberRole,
	): Omit<computeSchema.Command, "stdout" | "stderr" | "truncated" | "outputCut"> => ({
		id: command.id,
		sandboxId: command.sandboxId,
		command: command.command,
		cwd: command.cwd,
		state: command.state,
		exitCode: command.exitCode,
		startedAt: command.startedAt,
		endedAt: command.endedAt,
		durationMs: command.durationMs,
		...(command.createdBy !== undefined && showsMaker(command, principal, role)
			? { createdBy: command.createdBy }
			: {}),
		...(command.needsMicrovm === undefined ? {} : { needsMicrovm: { ...command.needsMicrovm } }),
		...(command.terminated === undefined ? {} : { terminated: command.terminated }),
		...(command.rerunAs === undefined ? {} : { rerunAs: command.rerunAs }),
		...(command.rerunOf === undefined ? {} : { rerunOf: command.rerunOf }),
	});

	const commandView = (
		command: StoredCommand | ListedCommand,
		principal: Principal,
		role: MemberRole,
	): computeSchema.Command => ({
		...statusView(command, principal, role),
		stdout: command.stdout,
		stderr: command.stderr,
		truncated: command.truncated,
		...(command.outputCut === true ? { outputCut: true } : {}),
	});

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
		if (won) follows.wake(commandId);
		return won ? written : undefined;
	}

	/**
	 * Whether a command's end, needing a microVM (as its runtime said, in a sandbox with `autoUpgrade`), is its owner's to
	 * record with its run again: until `RERUN_CLAIM_MS` after a reader first saw it (`rerunPending`), when its owner is
	 * taken to be gone and the end is recorded as it is.
	 */
	const heldForRerun = (command: CommandHead, result: ExecResult | CommandProgress, at: number): boolean =>
		command.autoUpgrade === true &&
		!isCommandProgress(result) &&
		result.needsMicrovm !== undefined &&
		result.needsMicrovm.inferred !== true &&
		(command.rerunPending === undefined || at - command.rerunPending < RERUN_CLAIM_MS);

	/**
	 * A running command as its backend has it now: its output so far (what `attach` shows while it runs), and ended once
	 * the backend says so. One no gateway here is waiting for (the one that started it closed, or is another replica) is
	 * lost once the backend no longer knows it; one a gateway here follows is left to that gateway to end.
	 *
	 * `progress`, a held follow's (`follow.ts`), is given its output so far, and says whether to record it: it looks more
	 * often than the record needs writing, and has just read the command with its sandbox (`endedWithMemory`) itself.
	 * `signal` ends its wait for the backend, which leaves the command as it was. `sandbox`: its sandbox as just read, if
	 * the caller has it. `endOnly`: its output so far isn't wanted, only its end.
	 */
	async function fetchedCommand<C extends CommandHead>(
		command: C,
		how: {
			readonly progress?: (progress: CommandProgress) => boolean;
			readonly signal?: AbortSignal;
			readonly sandbox?: StoredSandbox;
			readonly endOnly?: boolean;
		} = {},
	): Promise<C | StoredCommand> {
		const { progress, signal, sandbox } = how;
		// Nor is a lost sandbox's asked for: its record is all there is until its loss kills it.
		if (command.state !== "running" || sandbox?.state === "lost") return command;
		// Its memory let go by a boot since it started: killed, saying why, never asked for.
		const gone = progress === undefined ? await endedWithMemory(command, sandbox).catch(() => command) : undefined;
		if (gone !== undefined) return gone;
		if (backend.commandResult === undefined) return command;
		const followed = runningCommands.has(command.id);
		if (how.endOnly === true && (followed || (await stillRuns(command, signal)))) return command;
		// A foreground one a gateway here waits for is ended by that wait, and only its output so far is recorded; one none
		// here does outlived its gateway (on a backend that runs commands on past their call) or is another replica's, and
		// is asked for as a detached one is.
		if (command.detached !== true && followed) return progressOf(command, progress, signal);
		let result: ExecResult | CommandProgress | undefined;
		// Made up here (its backend no longer knows it), not its backend's answer.
		let lost = false;
		try {
			result = await backend.commandResult(command.sandboxId, command.id, { signal });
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
		const may = await endable(command, !lost);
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
		if (backend.commandOutput === undefined) return false;
		const none = { offset: Number.MAX_SAFE_INTEGER, length: 1 };
		try {
			return !(await backend.commandOutput(sandboxId, id, "stdout", none, signal)).ended;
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
		const result = await backend.commandResult?.(command.sandboxId, command.id, { signal }).catch(() => undefined);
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
	 * `killCommand`: a running command marked killed and its kill sent to its backend; one ended is answered with its end.
	 * A command its sandbox's upgrade runs again (`autoUpgrade`) has its run again killed with it, whether the kill finds
	 * it running with its run again starting (`rerunStarting`), or ended naming its run again (`rerunAs`): a kill never
	 * leaves its run again running.
	 */
	async function killStored(sandboxId: string, stored: StoredCommand): Promise<StoredCommand> {
		// Killed before, but its kill never reached its backend: sent again.
		if (stored.state === "killed" && stored.killPending === true) {
			return reachRerun(sandboxId, await deliverKill(sandboxId, stored));
		}
		// One that ended where no gateway here saw it is answered with its end, not killed.
		const command = await fetchedCommand(stored);
		if (command.state !== "running") return reachRerun(sandboxId, command);
		noteActivity(sandboxId);
		const at = now();
		// Recorded first, so the end its process now comes to (137) isn't recorded as an exit; and only by the kill
		// that moved it out of running, so an end recorded meanwhile is kept, and its process isn't sent a kill. Its
		// kill is pending from then until its backend takes it, so a gateway that dies before sending it, or a send
		// that fails, leaves it for the next kill to send.
		const killed = await settleCommand(command.id, (latest) => ({
			...latest,
			state: "killed",
			exitCode: 137,
			endedAt: at,
			durationMs: at - latest.startedAt,
			...(backend.killCommand === undefined ? {} : { killPending: true }),
		}));
		if (killed === undefined) return reachRerun(sandboxId, (await store.commands.get(command.id)) ?? command);
		runningCommands.get(command.id)?.abort();
		runningCommands.delete(command.id);
		// Paused: its process is kept in its memory, where nothing reaches it, and its kill goes as it resumes from that
		// memory (`sendPendingKills`, after the resume is published, so one of the two sends it).
		if (killed.killPending === true && (await store.sandboxes.get(sandboxId))?.state === "paused") {
			return reachRerun(sandboxId, killed);
		}
		// Its process, which the gateway that started it may not be: the kill goes to its host whichever it is.
		return reachRerun(sandboxId, await deliverKill(sandboxId, killed));
	}

	/**
	 * A killed or ended command's run again (`autoUpgrade`), killed too while it runs. One whose run again isn't recorded
	 * yet is left to that run's start, which runs it only while this one still runs (`runCommandOnce`). A killed one gets
	 * the `rerunAs` its owner can no longer record.
	 */
	async function reachRerun(sandboxId: string, command: StoredCommand): Promise<StoredCommand> {
		const rerunId = command.rerunAs ?? (command.state === "killed" ? command.rerunStarting : undefined);
		if (rerunId === undefined) return command;
		const rerun = await store.commands.get(rerunId);
		if (rerun === undefined || rerun.sandboxId !== sandboxId) return command;
		if (rerun.state === "running" || (rerun.state === "killed" && rerun.killPending === true)) {
			await killStored(sandboxId, rerun);
		}
		if (command.rerunAs !== undefined) return command;
		return (
			(await store.commands.update(command.id, (latest) =>
				latest.rerunAs === undefined ? { ...latest, rerunAs: rerunId } : undefined,
			)) ?? command
		);
	}

	/**
	 * Sends a killed command's kill to its backend (`killCommand`), the record's `killPending` until it is done: the
	 * backend took it, or can't ever (`not_supported`, an older host). One that failed otherwise (its host out of reach)
	 * stays pending, its stderr saying so, and the next kill of it, on any gateway, sends it again.
	 */
	async function deliverKill(sandboxId: string, command: StoredCommand): Promise<StoredCommand> {
		if (backend.killCommand === undefined) return command;
		let failure: unknown;
		let delivered = false;
		try {
			await backend.killCommand(sandboxId, command.id);
			delivered = true;
		} catch (error) {
			failure = error;
		}
		const final = delivered || (failure instanceof KantelError && failure.code === "not_supported");
		const note = delivered
			? undefined
			: `Kantel marked this command killed but couldn't stop it, so it may still be running: ${messageOf(failure)}${
					final ? "" : "; kill it again to retry"
				}\n`;
		// Only while it is still pending: once another attempt has delivered it, a late failure changes nothing.
		const written = await store.commands.update(command.id, (latest) => {
			if (latest.state !== "killed" || latest.killPending !== true) return undefined;
			const next = note === undefined || latest.stderr.includes(note) ? latest : { ...latest, ...noted(latest, note) };
			if (!final) return { ...next, killPending: true };
			const { killPending: _, ...done } = next;
			return done;
		});
		return written ?? (await store.commands.get(command.id)) ?? command;
	}

	/**
	 * Sends again each kill of a sandbox's commands its backend hasn't taken yet (`killPending`): those made while it
	 * was paused, whose processes its memory kept, once it runs from that memory again.
	 */
	async function sendPendingKills(sandboxId: string): Promise<void> {
		for (const id of await store.pendingKills(sandboxId)) {
			const command = await store.commands.get(id);
			if (command?.killPending === true) await deliverKill(sandboxId, command).catch(() => undefined);
		}
	}

	/**
	 * A sandbox's running commands (`listed`, else all of them now) as its backend has them: one that ended where no
	 * gateway here saw it gets its end. Asked for all at once, for at most RECONCILE_MS in all, so a stop or delete never
	 * waits long on a host that doesn't answer; one not answered in time is as it was.
	 */
	async function reconciledCommands(sandboxId: string, listed?: readonly StoredCommand[]): Promise<StoredCommand[]> {
		const running = listed ?? (await store.commands.list({ sandboxId, state: "running" }));
		if (running.length === 0) return [];
		let timer: ReturnType<typeof setTimeout> | undefined;
		const budget = new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), RECONCILE_MS);
		});
		const reconciled = await Promise.all(
			running.map(
				async (listed) => (await Promise.race([fetchedCommand(listed).catch(() => listed), budget])) ?? listed,
			),
		);
		if (timer !== undefined) clearTimeout(timer);
		return reconciled;
	}

	/**
	 * Marks a sandbox's running commands killed, and stops waiting for them: its stop or delete ends their processes
	 * (a pause keeps them, as it keeps the rest of the sandbox's memory, until something lets that memory go).
	 * `listed`: those to kill, fixed before its next machine was published (a command started on that machine is never
	 * one of them); else all of them now. `note`, added to each one's stderr, says why. Each is first asked of its
	 * backend, so one that ended keeps its end (`reconciledCommands`), unless `reconcile` is false: the sandbox's memory
	 * is gone, and the machine its backend would ask now is a new one, which doesn't know them.
	 */
	async function killCommandsOf(
		sandboxId: string,
		how: { readonly listed?: readonly StoredCommand[]; readonly note?: string; readonly reconcile?: boolean } = {},
	): Promise<void> {
		const { note } = how;
		const reconciled =
			how.reconcile === false
				? (how.listed ?? (await store.commands.list({ sandboxId, state: "running" })))
				: await reconciledCommands(sandboxId, how.listed);
		for (const command of reconciled) {
			if (command.state !== "running") continue;
			const at = now();
			// Only in the memory it was listed in: one moved on to a later memory since (`runCommandOnce`, sent after its
			// sandbox's next boot) runs there, and isn't this kill's.
			const killed = await settleCommand(command.id, (latest) =>
				(latest.memoryGeneration ?? 0) !== (command.memoryGeneration ?? 0)
					? undefined
					: {
							...latest,
							state: "killed",
							endedAt: at,
							durationMs: at - latest.startedAt,
							...(note === undefined ? {} : noted(latest, note)),
						},
			);
			if (killed === undefined) continue;
			runningCommands.get(command.id)?.abort();
			runningCommands.delete(command.id);
		}
	}

	/**
	 * Waits, for at most `STOP_SETTLE_MS`, while a sandbox is `stopping`: a stop kills its commands before it begins, and
	 * a pause brings them up to date and leaves them running, unless its host stops it cold, which kills them once it
	 * says so.
	 */
	async function stopSettled(sandboxId: string): Promise<void> {
		const until = Date.now() + STOP_SETTLE_MS;
		while (Date.now() < until) {
			const state = (await store.sandboxes.get(sandboxId).catch(() => undefined))?.state;
			if (state !== "stopping") return;
			await delay(startPollMs).done;
		}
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

	/**
	 * What may be recorded of a running command once an end of it has been read (its backend's answer, or that its
	 * backend doesn't know it), checked after the read, against its sandbox as it is now:
	 * - `gone`: a boot has let go of its memory since it started, and it is killed, saying why (`endedWithMemory`);
	 * - `hold`: nothing, for now: its sandbox is booting fresh from paused, or being moved without its memory past where
	 *   anything ends in it (paused, or its source being stopped for the move, where only an answer from the source is
	 *   still a real end), and its publishing kills it, or a failed boot or a rollback leaves it running;
	 * - `unknown`: its sandbox or that kill couldn't be read or written, so whether its memory went isn't known: asked
	 *   again;
	 * - `end`: the end is its own, read from the memory it runs in (a boot that lets that memory go writes so before
	 *   any machine that doesn't know it can be asked).
	 */
	async function endable<C extends CommandHead>(
		command: C,
		/** The end is the backend's answer from where it ran, not a failure of its call (which its machine's stop makes). */
		answered = false,
	): Promise<{ readonly gone: C | StoredCommand } | "hold" | "unknown" | "end"> {
		let sandbox: StoredSandbox | undefined;
		try {
			sandbox = await store.sandboxes.get(command.sandboxId);
			const gone = await endedWithMemory(command, sandbox);
			if (gone !== undefined) return { gone };
		} catch {
			return "unknown";
		}
		// A boot from its disk under way that lets its paused memory go once it has booted fresh.
		if (sandbox?.memoryDropping !== undefined) return "hold";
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
	 * The one rule for a command whose memory went: one still `running` whose `memoryGeneration` is behind its
	 * sandbox's `memoryDropped.generation` ran in a memory a boot let go, so it is killed, saying why (`memoryDropped.why`),
	 * never asked of its backend (whose machine now is a new one, which doesn't know it) nor taken as lost. "Behind" is
	 * by generations its sandbox's record counts, never a gateway's clock. Answers the command as it is then, or
	 * undefined where the rule doesn't apply. `sandbox`: its sandbox as just read, if the caller has it.
	 */
	async function endedWithMemory<C extends CommandHead>(
		command: C,
		sandbox?: StoredSandbox,
	): Promise<C | StoredCommand | undefined> {
		if (command.state !== "running") return undefined;
		const dropped = (sandbox ?? (await store.sandboxes.get(command.sandboxId)))?.memoryDropped;
		if (dropped === undefined || (command.memoryGeneration ?? 0) >= dropped.generation) return undefined;
		const at = now();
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

	/**
	 * Each of a sandbox's commands whose memory went, killed (`endedWithMemory`): straight after the boot that let it go,
	 * and by the sweep after, in case that failed. One that fails is left for the next.
	 */
	async function killDroppedOf(sandbox: StoredSandbox): Promise<void> {
		const dropped = sandbox.memoryDropped;
		// Oldest first: the sweep no longer looks at those kept longer than it looks for.
		for (const [id, { at }] of cleared) {
			if (now() - at < DROPPED_SWEEP_MS) break;
			cleared.delete(id);
		}
		if (dropped === undefined || cleared.get(sandbox.id)?.generation === dropped.generation) return;
		let all = true;
		for (const command of await store.commands.list({ sandboxId: sandbox.id, state: "running" })) {
			const ended = await endedWithMemory(command, sandbox).catch(() => undefined);
			if (ended?.state === "running" && (ended.memoryGeneration ?? 0) < dropped.generation) all = false;
			if (ended === undefined && (command.memoryGeneration ?? 0) < dropped.generation) all = false;
		}
		// None left from before: this gateway's sweep looks no more, until its memory goes again.
		if (!all) return;
		cleared.delete(sandbox.id);
		cleared.set(sandbox.id, { generation: dropped.generation, at: now() });
	}

	/** The sandboxes whose commands from before their memory went this gateway has seen all ended, and when, in order. */
	const cleared = new Map<string, { readonly generation: number; readonly at: number }>();

	/** A command and its sandbox for a call held on them (`follows`), read and answered as its caller may see them each time. */
	function followedBy(
		principal: Principal,
		sandboxId: string,
		commandId: string,
		/** Just started and authorised by `runCommand`: used for the immediate first read while it still runs here. */
		initial?: { readonly sandbox: StoredSandbox; readonly role: MemberRole; readonly command: StoredCommand },
	) {
		let reader: { readonly principal: Principal; readonly role: MemberRole; readonly accountId: string } | undefined;
		let seed = initial;
		const check = async (): Promise<StoredSandbox> => {
			// Read again while the call is held, it is for the caller as they are now, as `watchEvents` checks: one whose
			// key or token was revoked or has run out, or whose sign-in has ended, is told no more.
			const { sandbox, ...current } =
				reader === undefined
					? { principal, ...(await sandboxFor(principal, sandboxId, "exec")) }
					: await sandboxStillFor(principal, { id: sandboxId, accountId: reader.accountId }, "exec");
			reader = { ...current, accountId: sandbox.accountId };
			return sandbox;
		};
		const read = async () => {
			const seeded = seed;
			seed = undefined;
			if (seeded !== undefined && runningCommands.has(commandId)) {
				reader = { principal, role: seeded.role, accountId: seeded.sandbox.accountId };
				noteActivity(seeded.sandbox.id);
				return { sandbox: seeded.sandbox, command: seeded.command };
			}
			const [sandbox, stored] = await Promise.all([check(), store.commandHead(commandId)]);
			if (stored === undefined || stored.sandboxId !== sandbox.id) throw notFound("command");
			const command = (await endedWithMemory(stored, sandbox).catch(() => undefined)) ?? stored;
			// Followed, it is a use of its sandbox for as long as the call is held, written no more often than any.
			if (command.state === "running") noteActivity(sandbox.id);
			return { sandbox, command };
		};
		/** Its answer, for the caller as they were last read. */
		const view = <V>(as: (principal: Principal, role: MemberRole) => V): V => {
			if (reader === undefined) throw notFound("command");
			return as(reader.principal, reader.role);
		};
		return { check, read, view };
	}

	/**
	 * Runs a command once in a running sandbox (`runCommand`), as its caller has just read it: recorded, run by its
	 * backend, and answered once it ends (detached: at once, its end recorded later). `rerunOf`: it is a command run again
	 * in the microVM its isolate was just upgraded to (`autoUpgrade`). `beforeEnd`: what is done once its result is in and
	 * before it is recorded as ended, so a follower never sees it end without it (an upgrade and its run again), and what
	 * to add to its record.
	 */
	async function runCommandOnce(
		principal: Principal,
		sandbox: StoredSandbox,
		body: computeSchema.RunCommandBody,
		how: {
			readonly rerunOf?: string;
			/** Its ID, given beforehand (a run again's, `rerunStarting`). */
			readonly id?: string;
			/** Run as root (`ExecRequest.asRoot`): Kantel's own commands only, never a caller's. */
			readonly asRoot?: boolean;
			readonly beforeEnd?: (
				command: StoredCommand,
				result: ExecResult,
			) => Promise<{ readonly rerunAs?: string; readonly note?: string } | undefined>;
		} = {},
	): Promise<StoredCommand> {
		const { rerunOf } = how;
		const current = await requireRunning(principal, sandbox);
		if (!current.capabilities.exec) throw new KantelError("not_supported", "This sandbox runs no commands");
		const detached = body.detached === true;
		const command: StoredCommand = {
			id: how.id ?? randomId("cmd"),
			sandboxId: current.id,
			accountId: current.accountId,
			command: body.command,
			...(rerunOf === undefined ? {} : { rerunOf }),
			...(current.type === "isolate" && current.autoUpgrade === true ? { autoUpgrade: true } : {}),
			cwd: resolvePath(body.cwd ?? homeFor(current.type), homeFor(current.type)),
			state: "running",
			stdout: "",
			stderr: "",
			truncated: false,
			startedAt: now(),
			createdBy: actorOf(principal),
			...(detached ? { detached: true } : {}),
			// The memory it runs in, as its sandbox was read running.
			...(current.memoryDropped === undefined ? {} : { memoryGeneration: current.memoryDropped.generation }),
		};
		const controller = new AbortController();
		runningCommands.set(command.id, controller);
		let currentCommand = command;
		let startedExec = false;
		try {
			await store.commands.put(command);
			// Checked once stored, as a create is: a command landing as its sandbox's account is deleted (its sandbox gone
			// or the account closed) is forgotten and never run, and the sandbox is read again right before sending so a boot
			// that dropped its memory or a stop that landed meanwhile is caught. Read together: one round trip.
			const [open, latestSandbox] = await Promise.all([
				accountOpen(current.accountId),
				store.sandboxes.get(current.id),
			]);
			if (!open) {
				await store.commands.delete(command.id);
				throw accountClosed();
			}
			let running: StoredSandbox;
			try {
				if (latestSandbox === undefined) throw notFound("sandbox");
				running = await requireRunning(principal, latestSandbox);
			} catch (error) {
				await store.commands.delete(command.id).catch(() => undefined);
				throw error;
			}
			const generation = running.memoryDropped?.generation ?? 0;
			if (generation > (command.memoryGeneration ?? 0)) {
				let admitted = false;
				let seen: StoredCommand | undefined;
				const updated = await store.commands.update(
					command.id,
					(latest) => {
						seen = latest;
						admitted = latest.state === "running";
						return admitted && generation > (latest.memoryGeneration ?? 0)
							? { ...latest, memoryGeneration: generation }
							: undefined;
					},
					command,
				);
				if (!admitted) return seen ?? (await store.commands.get(command.id)) ?? command;
				if (updated !== undefined) currentCommand = updated;
			} else if (controller.signal.aborted || running !== latestSandbox) {
				// Killed here during the checks (`controller.signal`), or `requireRunning` waited for a boot/queued work
				// (`running !== latestSandbox`) during which another gateway may have killed it.
				const latest = await store.commands.get(command.id);
				if (latest !== undefined && latest.state !== "running") return latest;
				if (latest !== undefined) currentCommand = latest;
			}
			// A run again starts only while the command it runs again still runs: one killed meanwhile (the kill found no run
			// again recorded to reach, `reachRerun`) has it killed before it starts, as one killed since is.
			if (rerunOf !== undefined) {
				const original = await store.commands.get(rerunOf);
				if (original?.state !== "running") {
					const at = now();
					const unrun = await settleCommand(command.id, (latest) => ({
						...latest,
						state: "killed",
						exitCode: 137,
						stderr: "kantel: not run again: the command it runs again was killed while its sandbox upgraded\n",
						endedAt: at,
						durationMs: at - latest.startedAt,
					}));
					// The kill found no run again to link (it wasn't recorded yet): link it now, leaving the original as it ended,
					// so the killed command still says which run again it had.
					if (original !== undefined) {
						await store.commands.update(original.id, (latest) =>
							latest.rerunAs === undefined && latest.sandboxId === command.sandboxId
								? { ...latest, rerunAs: command.id }
								: undefined,
						);
					}
					return unrun ?? (await store.commands.get(command.id)) ?? command;
				}
			}
			startedExec = true;
		} finally {
			if (!startedExec) runningCommands.delete(command.id);
		}
		// Someone waits on an attached command for as long as it runs: it is a use of the sandbox throughout, so a
		// long build isn't stopped under them. A detached one counts only while it is followed (`getCommand`).
		const using: ReturnType<typeof setInterval> | undefined = detached
			? undefined
			: setInterval(() => noteActivity(current.id), ACTIVITY_WRITE_MS);
		(using as { unref?: () => void } | undefined)?.unref?.();
		const stopUsing = (): void => {
			if (using !== undefined) clearInterval(using);
		};
		const finish = async (
			result: ExecResult,
			/** Its backend's answer from where it ran: not a failure of its call made into an end (`failed`), nor one its
			 * backend made up as it no longer knows it (`ExecResult.unknown`). */
			answered = result.unknown !== true,
		): Promise<StoredCommand> => {
			stopUsing();
			// What of its end may be recorded (`endable`): its memory let go by a boot since it started (the end read is its
			// new machine not knowing it), it is killed, saying why; a move that lets its memory go under way, or what
			// became of its memory not known, nothing yet: a detached one's follow lets it go, and a foreground call waits
			// on for its end, as recorded or as its backend says.
			// `memoryGeneration` never changes after admission, and any concurrent kill/progress is caught atomically by
			// `settleCommand` (inside `endedWithMemory` and `endCommand`) or `awaitedEnd` (on `hold`), so no pre-read here.
			const read = async () => endable(currentCommand, answered);
			let may = await read();
			// Not known (its store not answering): asked again, the end it read kept, from 1 s doubling to 30 s apart, until
			// this gateway closes, which lets it go, left running for the next read.
			for (let wait = EXEC_FOLLOW_MIN_MS; may === "unknown"; wait = Math.min(wait * 2, EXEC_FOLLOW_MAX_MS)) {
				if (closed.aborted) {
					runningCommands.delete(command.id);
					return (await store.commands.get(command.id).catch(() => undefined)) ?? currentCommand;
				}
				await pauseUnlessClosed(wait);
				may = await read();
			}
			if (may !== "end") {
				runningCommands.delete(command.id);
				if (may !== "hold") return may.gone;
				if (detached) return (await store.commands.get(command.id).catch(() => undefined)) ?? currentCommand;
				return awaitedEnd(currentCommand);
			}
			const more = await how.beforeEnd?.(currentCommand, result).catch(() => undefined);
			runningCommands.delete(command.id);
			const said = more?.note === undefined ? result : { ...result, stderr: `${result.stderr}${more.note}` };
			// Pass the admitted copy when `beforeEnd` didn't touch the record so `update` writes in one statement if unchanged.
			return (
				(await endCommand(command.id, said, more?.rerunAs, true, more === undefined ? currentCommand : undefined)) ??
				currentCommand
			);
		};
		const failed = async (error: unknown): Promise<StoredCommand> => {
			// Only the wait ended (this gateway closing), and the backend can still be asked for the command's end:
			// it runs on, and getCommand fetches its end. A foreground one too, on a backend that keeps it past its call.
			// This gateway's wait is over either way, so its use ends; following the command counts on its own.
			if (isDetachedWaitEnded(error)) {
				stopUsing();
				runningCommands.delete(command.id);
				return (await store.commands.get(command.id)) ?? command;
			}
			// Its call may have broken as its sandbox was paused, by a host that then stopped it cold instead: that stop's
			// kill, saying so, is waited for, and lands first.
			if ((await store.commands.get(command.id).catch(() => undefined))?.state === "running") {
				await stopSettled(current.id);
			}
			// Its call may have broken as its sandbox's move stopped it: said so, beside the failure.
			const note = await moveNote(store, current.id);
			return finish({ exitCode: 1, stdout: "", stderr: `${messageOf(error)}\n${note ?? ""}`, timedOut: false }, false);
		};
		const run = backend.exec(current.id, {
			command: body.command,
			cwd: command.cwd,
			env: { ...current.env, ...body.env },
			stdin: body.stdin,
			// A detached command has no limit unless the caller gave one.
			timeoutMs: detached ? body.timeoutMs : (body.timeoutMs ?? DEFAULT_TIMEOUT_MS),
			signal: controller.signal,
			commandId: command.id,
			...(detached ? { detached: true } : {}),
			...(how.asRoot === true ? { asRoot: true } : {}),
		});
		if (detached) {
			keepGoing(run.then(finish, failed), "command");
			return command;
		}
		return run.then(finish, failed);
	}

	const handlers = (upgradeIsolate: Upgrades["upgradeIsolate"]): CommandHandlers => ({
		runCommand: async (principal, { params, body, idempotencyKey }, request) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "exec");
			let startedCommand: StoredCommand | undefined;
			const started = await once(principal, "runCommand", { params, body, idempotencyKey }, async () => {
				let rerun: StoredCommand | undefined;
				// An isolate with `autoUpgrade` whose command needed a microVM: upgraded, and the command run again there,
				// once, where it ran (`/workspace` is the same files in the microVM), before the first is recorded as ended,
				// with the run again's ID (`rerunAs`). A detached one's run again is detached too, and followed by its ID.
				// Whichever command's upgrade made the microVM: one that ran in the isolate with it (`command.autoUpgrade`),
				// whose answer comes once another's upgrade has begun or ended, is run again in that microVM, still opted in.
				const beforeEnd = async (command: StoredCommand, result: ExecResult) => {
					// Only what the isolate's runtime says: an inferred one is text the command may have printed.
					if (result.needsMicrovm === undefined || result.needsMicrovm.inferred === true) return undefined;
					if (command.autoUpgrade !== true) return undefined;
					// Another command's upgrade under way (on another gateway, whose queue this one doesn't see): its outcome is
					// waited for as a command's is, start hold after start hold, for up to half the time a reader holds this
					// command's end for it (`RERUN_CLAIM_MS`), by the clock, then read again.
					const waitOutUpgrade = async () => {
						let latest = await store.sandboxes.get(sandbox.id);
						const until = Date.now() + RERUN_CLAIM_MS / 2;
						while (latest?.upgrading !== undefined && Date.now() < until) {
							await requireRunning(principal, latest).catch(() => delay(startPollMs).done);
							latest = await store.sandboxes.get(sandbox.id);
						}
						return latest;
					};
					const latest = await waitOutUpgrade();
					if (latest?.autoUpgrade !== true) return undefined;
					if (latest.type !== "isolate" && latest.upgradedFrom === undefined) return undefined;
					// Claimed before the upgrade, so another reader of its end leaves it to this one.
					const claimed = await store.commands.update(command.id, (stored) =>
						stored.state === "running" ? { ...stored, rerunPending: stored.rerunPending ?? now() } : undefined,
					);
					if (claimed === undefined) return undefined;
					try {
						// Into what it names, read afresh: a saved snapshot saved again under the name gives its newest.
						await upgradeIsolate(
							principal,
							role,
							sandbox.id,
							latest.autoUpgradeFrom === undefined ? {} : { from: latest.autoUpgradeFrom },
						);
					} catch (error) {
						// Another command's upgrade began between the read above and this one's (`conflict` while it starts): its
						// outcome is waited for, and its microVM, if it made one, runs this command again too, still opted in.
						const after =
							error instanceof KantelError && error.code === "conflict" ? await waitOutUpgrade() : undefined;
						if (after?.type === "isolate" || after?.upgradedFrom === undefined || after.autoUpgrade !== true) {
							// The isolate is as it was: the command's answer stands, saying why it wasn't upgraded.
							return { note: `kantel: the isolate couldn't be upgraded to a microVM: ${messageOf(error)}\n` };
						}
					}
					// Run again only if it wasn't killed while its sandbox upgraded (the upgrade stands either way): its run
					// again's ID is written first, while it still runs, so a kill from then on reaches that run too.
					const rerunId = randomId("cmd");
					const fenced = await store.commands.update(command.id, (stored) =>
						stored.state === "running" ? { ...stored, rerunStarting: rerunId } : undefined,
					);
					if (fenced?.rerunStarting !== rerunId) return undefined;
					rerun = await runCommandOnce(
						principal,
						// On its new machine's host, not the isolate's.
						(await store.sandboxes.get(sandbox.id)) ?? sandbox,
						{ ...body, cwd: command.cwd },
						{ rerunOf: command.id, id: rerunId },
					);
					return { rerunAs: rerun.id };
				};
				const first = await runCommandOnce(principal, sandbox, body, { beforeEnd });
				startedCommand = rerun ?? first;
				return commandView(startedCommand, principal, role);
			});
			if (started.state !== "running" || body.detached !== true || (body.waitMs ?? 0) === 0) return started;
			// Held only once its start is kept under its key, so a retry after a dropped connection waits for the same command.
			// Whatever keeps it from being held (too many are), it has started: its caller follows it.
			const following = followedBy(
				principal,
				sandbox.id,
				started.id,
				startedCommand === undefined ? undefined : { sandbox, role, command: startedCommand },
			);
			const held = await follows
				.follow({
					caller: encodeGrantee(principal),
					read: following.read,
					check: following.check,
					offsets: {},
					waitMs: body.waitMs ?? 0,
					signal: request.signal,
				})
				.catch(() => undefined);
			// Still running, nothing was asked for its output: it is as it was answered when it started.
			const whole = held !== undefined && "stdout" in held.command ? held.command : undefined;
			return whole === undefined ? started : following.view((...reader) => commandView(whole, ...reader));
		},

		listCommands: async (principal, { params, query }) => {
			const { sandbox, role } = await recordedFor(principal, params.sandboxId);
			const { size, after, offset } = await parseNewestCursor(query.limit, query.cursor, (id) =>
				store.seqOf("commands", id, { sandboxId: sandbox.id }),
			);
			const outputBytes = query.outputBytes ?? computeSchema.LIST_OUTPUT_DEFAULT_BYTES;
			const page = await store.listCommandsPage(sandbox.id, {
				limit: size,
				after,
				offset,
				since: query.since,
				also: query.also?.split(","),
				outputBytes,
				maxBytes: LIST_MAX_BYTES,
			});
			// A running command is brought up to date from its backend first, as getCommand does, or for a list without output
			// only its end is: a few at a time, and for at most RECONCILE_MS in all, those left then as their records are.
			const letGo = new AbortController();
			const over = new Promise<undefined>((resolve) => {
				letGo.signal.addEventListener("abort", () => resolve(undefined), { once: true });
			});
			const timer = setTimeout(() => letGo.abort(), RECONCILE_MS);
			const how = { sandbox, endOnly: outputBytes === 0, signal: letGo.signal };
			const items = await inTurns(page.items, LIST_AT_ONCE, async (item) => {
				const fetched = letGo.signal.aborted ? item : ((await Promise.race([fetchedCommand(item, how), over])) ?? item);
				return commandView(fetched === item ? item : listed(fetched, outputBytes), principal, role);
			}).finally(() => clearTimeout(timer));
			const last = page.next === undefined ? undefined : page.items.at(-1);
			return {
				items,
				...(last === undefined ? {} : { nextCursor: encodeNewestCursor({ at: last.startedAt, id: last.id }) }),
			};
		},
		getCommand: async (principal, { params }) => {
			const { sandbox, role } = await recordedFor(principal, params.sandboxId);
			const command = await store.commands.get(params.commandId);
			if (command === undefined || command.sandboxId !== sandbox.id) throw notFound("command");
			const fetched = await fetchedCommand(command, { sandbox });
			// Following a command that still runs (`kantel exec --attach`, an MCP client's `command_get`) is a use.
			if (fetched.state === "running" && sandbox.state !== "lost") noteActivity(sandbox.id);
			return commandView(fetched, principal, role);
		},

		readCommandOutput: async (principal, { params, query }) => {
			const [{ sandbox }, head] = await Promise.all([
				recordedFor(principal, params.sandboxId),
				store.commandHead(params.commandId),
			]);
			if (head === undefined || head.sandboxId !== sandbox.id) throw notFound("command");
			const stream = query.stream ?? "stdout";
			const encoding = query.encoding ?? "utf8";
			const range = { offset: query.offset ?? 0, length: Math.min(query.length ?? MAX_FILE_BYTES, MAX_FILE_BYTES) };
			const partOf = async (
				read: (range: FileRange) => CommandOutputPart | Promise<CommandOutputPart>,
			): Promise<CommandOutputPart> => {
				const { last } = query;
				if (last === undefined) return read(range);
				// Most streams are shorter than what is asked for: read from their start, that is all of them.
				const start = await read({ offset: 0, length: last });
				return start.size <= last ? start : read({ offset: start.size - last, length: last });
			};
			// Its sandbox may keep it all (a microVM's guest agent, on its disk), read while it runs, as files are: from there
			// whenever it can, so one reader's offsets stay the sandbox's bytes. Undefined where it keeps none (an older
			// kantel-host or guest agent), or none of this command (it ran on one).
			const read = sandbox.type === "isolate" ? undefined : backend.commandOutput?.bind(backend);
			const kept = async (): Promise<CommandOutputPart | undefined> => {
				if (read === undefined) return undefined;
				await requireRunning(principal, sandbox);
				try {
					return await partOf((part) => read(sandbox.id, head.id, stream, part));
				} catch (error) {
					if (outputUnkept(error)) return undefined;
					throw error;
				}
			};
			const running = sandbox.state === "running";
			const lost = sandbox.state === "lost";
			let part = running ? await kept() : undefined;
			if (part === undefined) {
				const stored = await store.commands.get(head.id);
				if (stored === undefined) throw notFound("command");
				const command = await fetchedCommand(stored, { sandbox });
				if (command.state === "running" && !lost) noteActivity(sandbox.id);
				// Stopped, the record answers for a command that exited (its end its backend's own) with none of it cut;
				// anything else needs the sandbox running. A record with U+FFFD may stand for bytes that weren't UTF-8 (its
				// host's JSON replaced them), so its offsets wouldn't be the sandbox's: it doesn't answer for it.
				const whole =
					(command.state === "exited" || command.state === "timed_out") &&
					!command.truncated &&
					!command.stdout.includes("\uFFFD") &&
					!command.stderr.includes("\uFFFD");
				// A lost one's record answers whatever it holds.
				if (!running && !whole && !lost) part = await kept();
				part ??= await partOf((range) => recordedOutput(command, stream, range));
			}
			return {
				commandId: head.id,
				stream,
				encoding,
				content: encoding === "base64" ? bytesToBase64(part.bytes) : decodeUtf8(part.bytes, `${head.id}'s ${stream}`),
				offset: part.offset,
				size: part.size,
				ended: part.ended,
				truncated: part.truncated,
				limit: part.limit,
			};
		},

		followCommand: async (principal, { params, query }, request) => {
			const following = followedBy(principal, params.sandboxId, params.commandId);
			const followed = await follows.follow({
				caller: encodeGrantee(principal),
				read: following.read,
				check: following.check,
				offsets: { stdout: query.stdoutOffset, stderr: query.stderrOffset },
				waitMs: query.waitMs ?? computeSchema.FOLLOW_DEFAULT_WAIT_MS,
				signal: request.signal,
			});
			return {
				command: following.view((...reader) => statusView(followed.command, ...reader)),
				...(followed.stdout === undefined ? {} : { stdout: followed.stdout }),
				...(followed.stderr === undefined ? {} : { stderr: followed.stderr }),
			};
		},

		killCommand: async (principal, { params }) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "exec");
			const stored = await store.commands.get(params.commandId);
			if (stored === undefined || stored.sandboxId !== sandbox.id) throw notFound("command");
			return commandView(await killStored(sandbox.id, stored), principal, role);
		},
	});

	function stopWaiting(): void {
		for (const controller of runningCommands.values()) controller.abort();
	}

	return {
		handlers,
		runCommandOnce,
		reconciledCommands,
		sendPendingKills,
		killCommandsOf,
		killDroppedOf,
		stopWaiting,
	};
}
