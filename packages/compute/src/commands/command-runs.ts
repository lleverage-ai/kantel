/** One run of a command in a running sandbox, from its record to its end. */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { AccountFence } from "../accounts/account-fence.ts";
import type { Activity } from "../activity.ts";
import type { Principal } from "../auth.ts";
import { type ExecResult, isDetachedWaitEnded, type SandboxBackend } from "../backend.ts";
import { ACTIVITY_WRITE_MS } from "../due.ts";
import type { LiveFeed } from "../live.ts";
import type { Makers } from "../makers.ts";
import { moveNote } from "../move-notes.ts";
import { delay } from "../not-running.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import type { ComputeStore, StoredCommand, StoredSandbox } from "../store.ts";
import { homeFor, messageOf, notFound, randomId, resolvePath } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import type { CommandEnds } from "./command-ends.ts";
import { type CommandResults, EXEC_FOLLOW_MAX_MS, EXEC_FOLLOW_MIN_MS } from "./command-results.ts";

/** A command's default time limit. */
const DEFAULT_TIMEOUT_MS = 30_000;
/** The longest a command's failed call waits for its sandbox's stop to settle before its failure is recorded. */
const STOP_SETTLE_MS = 120_000;
/** The longest between two reads of a sandbox whose stop is waited for: one made here is heard of at once. */
const STOP_POLL_MAX_MS = 5_000;
/** How long after a failed try a command that never ran is forgotten again: from the first, doubling, to the last. */
const FORGET_AGAIN_MIN_MS = 250;
const FORGET_AGAIN_MAX_MS = 32_000;

export interface CommandRunsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** How often a sandbox another gateway is changing is read again. */
	readonly startPollMs: number;
	/** Where changes of sandboxes are heard of, this gateway's and, with a relay, the others'. */
	readonly live: Pick<LiveFeed, "watch">;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing" | "pauseUnlessClosed">;
	readonly access: Pick<SandboxAccess, "requireRunning">;
	readonly makers: Pick<Makers, "actorOf">;
	readonly activity: Pick<Activity, "noteActivity">;
	readonly fence: Pick<AccountFence, "accountClosed" | "accountOpen">;
	/** The commands this gateway is waiting for, and what ends each wait. */
	readonly running: Map<string, AbortController>;
	readonly ends: Pick<CommandEnds, "endable" | "endCommand" | "settleCommand">;
	readonly results: Pick<CommandResults, "awaitedEnd">;
}

/** What a command is run with beyond its caller's request. */
export interface RunCommandHow {
	/** The command it runs again, in the microVM its isolate was just upgraded to (`autoUpgrade`). */
	readonly rerunOf?: string;
	/** Its ID, given beforehand (a run again's, `rerunStarting`). */
	readonly id?: string;
	/** Run as root (`ExecRequest.asRoot`): Kantel's own commands only, never a caller's. */
	readonly asRoot?: boolean;
	/** Told as it is sent: a call that fails before that has run nothing. */
	readonly sending?: () => void;
	/**
	 * What is done once its result is in and before it is recorded as ended, so a follower never sees it end without it
	 * (an upgrade and its run again), and what to add to its record.
	 */
	readonly beforeEnd?: (
		command: StoredCommand,
		result: ExecResult,
	) => Promise<{ readonly rerunAs?: string; readonly note?: string } | undefined>;
}

export interface CommandRuns {
	runCommandOnce(
		principal: Principal,
		sandbox: StoredSandbox,
		body: computeSchema.RunCommandBody,
		how?: RunCommandHow,
	): Promise<StoredCommand>;
}

/** A command that is running, and what its end needs. */
interface CommandRun {
	/** As it was first recorded. */
	readonly command: StoredCommand;
	/** As it was admitted: with the memory it runs in. */
	readonly admitted: StoredCommand;
	/** Ends its use of its sandbox. */
	readonly stopUsing: () => void;
	readonly beforeEnd: RunCommandHow["beforeEnd"];
}

export function createCommandRuns(options: CommandRunsOptions): CommandRuns {
	const { store, backend, now, startPollMs, live, running: runningCommands } = options;
	const { closed, keepGoing, pauseUnlessClosed } = options.work;
	const { requireRunning } = options.access;
	const { actorOf } = options.makers;
	const { noteActivity } = options.activity;
	const { accountClosed, accountOpen } = options.fence;
	const { endable, endCommand, settleCommand } = options.ends;
	const { awaitedEnd } = options.results;

	/** The waits for a sandbox's stop under way here (`stopSettled`), by its ID: one for all its commands. */
	const settling = new Map<string, Promise<void>>();

	/**
	 * Waits, for at most `STOP_SETTLE_MS`, while a sandbox is being stopped or deleted: that kills its commands once its
	 * machine is down (a pause doesn't, unless its host stops it cold), and leaves them running where it fails.
	 */
	function stopSettled(sandbox: Pick<StoredCommand, "sandboxId" | "accountId">): Promise<void> {
		const { sandboxId } = sandbox;
		const wait = settling.get(sandboxId) ?? untilStopSettled(sandbox).finally(() => settling.delete(sandboxId));
		settling.set(sandboxId, wait);
		return wait;
	}

	async function untilStopSettled({
		sandboxId,
		accountId,
	}: Pick<StoredCommand, "sandboxId" | "accountId">): Promise<void> {
		const until = Date.now() + STOP_SETTLE_MS;
		let wake = () => {};
		const { stop } = live.watch(accountId, {
			change: ({ change }) => {
				if (change.sandboxId === sandboxId) wake();
			},
			resync: () => wake(),
			close: () => wake(),
		});
		try {
			for (let wait = startPollMs; Date.now() < until; wait = Math.min(wait * 2, STOP_POLL_MAX_MS)) {
				// Listened for from before the read, so a change that lands as it is read is heard.
				const heard = new Promise<void>((resolve) => {
					wake = resolve;
				});
				const state = (await store.sandboxes.get(sandboxId).catch(() => undefined))?.state;
				if (state !== "stopping" && state !== "deleting") return;
				const poll = delay(wait);
				await Promise.race([heard, poll.done]);
				poll.cancel();
			}
		} finally {
			stop();
		}
	}

	/** The record of a command about to run in `current`, its sandbox as just read running. */
	function newCommand(
		principal: Principal,
		current: StoredSandbox,
		body: computeSchema.RunCommandBody,
		{ id, rerunOf }: RunCommandHow,
	): StoredCommand {
		return {
			id: id ?? randomId("cmd"),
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
			...(body.detached === true ? { detached: true } : {}),
			// The memory it runs in, as its sandbox was read running.
			...(current.memoryDropped === undefined ? {} : { memoryGeneration: current.memoryDropped.generation }),
		};
	}

	/**
	 * Records a command and checks it may still run: `runs`, with the memory it runs in on its record and the run that
	 * memory is of (`machineAt`), or not, as it was killed meanwhile. Throws, its record forgotten, where its account or
	 * sandbox no longer takes it. `current`: its sandbox as just read running, before it was recorded.
	 */
	async function admit(
		principal: Principal,
		current: StoredSandbox,
		command: StoredCommand,
	): Promise<{ readonly runs: boolean; readonly command: StoredCommand; readonly machineAt?: number }> {
		await store.commands.put(command);
		try {
			return await admitted(principal, current, command);
		} catch (error) {
			await forgetUnsent(command);
			throw error;
		}
	}

	/**
	 * Forgets a command that was recorded and never sent, as its call fails: nothing else would end it. A store that
	 * doesn't take it is asked again a few times, in the background.
	 */
	async function forgetUnsent({ id }: StoredCommand): Promise<void> {
		const forget = () => store.commands.delete(id);
		const again = async () => {
			for (let wait = FORGET_AGAIN_MIN_MS; ; wait *= 2) {
				await pauseUnlessClosed(wait);
				if (closed.aborted) return;
				try {
					await forget();
					return;
				} catch (error) {
					if (wait >= FORGET_AGAIN_MAX_MS) throw error;
				}
			}
		};
		await forget().catch(() => keepGoing(again(), "forgetting a command never run", id));
	}

	/** `admit`'s checks, of a command as it has just been stored. */
	async function admitted(
		principal: Principal,
		current: StoredSandbox,
		command: StoredCommand,
	): Promise<{ readonly runs: boolean; readonly command: StoredCommand; readonly machineAt?: number }> {
		// Checked once stored, as a create is: a command landing as its sandbox's account is deleted (its sandbox gone
		// or the account closed) is forgotten and never run, and the sandbox is read again right before sending so a boot
		// that dropped its memory or a stop that landed meanwhile is caught. Read together: one round trip.
		const [open, latestSandbox] = await Promise.all([
			accountOpen(command.accountId),
			store.sandboxes.get(command.sandboxId),
		]);
		if (!open) throw accountClosed();
		if (latestSandbox === undefined) throw notFound("sandbox");
		const running = await requireRunning(principal, latestSandbox, "exec", current);
		const generation = running.memoryDropped?.generation ?? 0;
		const written =
			generation > (command.memoryGeneration ?? 0)
				? await store.commands.update(
						command.id,
						(latest) =>
							latest.state === "running" && generation > (latest.memoryGeneration ?? 0)
								? { ...latest, memoryGeneration: generation }
								: undefined,
						command,
					)
				: undefined;
		const latest = written ?? (await store.commands.get(command.id));
		// Its record went with its sandbox's since: it isn't run, as nothing would record its end.
		if (latest === undefined) throw notFound("sandbox");
		return { runs: latest.state === "running", command: latest, machineAt: running.machineAt };
	}

	/**
	 * A run again starts only while the command it runs again still runs: one killed meanwhile (the kill found no run
	 * again recorded to reach, `killRerun`) has it killed before it starts, as one killed since is. Answers it as
	 * killed, or undefined where it may start. Where that can't be told it never starts.
	 */
	async function killedBeforeRerun(command: StoredCommand, rerunOf: string): Promise<StoredCommand | undefined> {
		const original = await store.commands.get(rerunOf);
		if (original?.state === "running") return undefined;
		const at = now();
		const unrun = await settleCommand(command.id, (latest) => ({
			...latest,
			state: "killed",
			exitCode: 137,
			stderr: "kantel: not run again: the command it runs again was killed while its sandbox upgraded\n",
			endedAt: at,
			durationMs: at - latest.startedAt,
		}));
		return unrun ?? (await store.commands.get(command.id)) ?? command;
	}

	/**
	 * A run again as it is, where it isn't to be sent: what it runs again was killed (`killedBeforeRerun`), or it was
	 * itself, here, while that was asked. Its kill may not have reached its host, which then wouldn't refuse it.
	 */
	async function unsentRerun(
		command: StoredCommand,
		rerunOf: string,
		signal: AbortSignal,
	): Promise<StoredCommand | undefined> {
		const killed = await killedBeforeRerun(command, rerunOf);
		if (killed !== undefined || !signal.aborted) return killed;
		const latest = await store.commands.get(command.id);
		if (latest !== undefined && latest.state !== "running") return latest;
		// No kill ended the wait for it, but this gateway closing.
		throw new KantelError("unavailable", "Kantel was restarting before it could start the command: run it again");
	}

	/**
	 * Counts a command as a use of its sandbox until the returned function is called. Someone waits on an attached
	 * command for as long as it runs, so a long build isn't stopped under them. A detached one counts only while it is
	 * followed (`getCommand`).
	 */
	function useWhileRunning({ sandboxId, detached }: StoredCommand): () => void {
		if (detached === true) return () => undefined;
		const using = setInterval(() => noteActivity(sandboxId), ACTIVITY_WRITE_MS);
		(using as { unref?: () => void }).unref?.();
		return () => clearInterval(using);
	}

	/**
	 * What of a command's end may be recorded (`endable`): its memory let go by a boot since it started (the end read is
	 * its new machine not knowing it), it is killed, saying why; a move that lets its memory go under way ("hold"), or
	 * what became of its memory not known ("unknown", only as this gateway closes), nothing yet.
	 * `memoryGeneration` never changes after admission, and any concurrent kill/progress is caught atomically by
	 * `settleCommand` (inside `endedWithMemory` and `endCommand`) or `awaitedEnd` (on `hold`), so no pre-read here.
	 */
	async function settledEndable(admitted: StoredCommand, answered: boolean, succeeded: boolean) {
		const read = async () => endable(admitted, answered, succeeded);
		let may = await read();
		// Its sandbox being stopped or deleted, which may be what ended it: whether that kills it is waited for.
		if (may === "hold") {
			await stopSettled(admitted);
			may = await read();
		}
		// Not known (its store not answering): asked again, the end it read kept, from 1 s doubling to 30 s apart, until
		// this gateway closes, which lets it go, left running for the next read.
		for (let wait = EXEC_FOLLOW_MIN_MS; may === "unknown"; wait = Math.min(wait * 2, EXEC_FOLLOW_MAX_MS)) {
			if (closed.aborted) return may;
			await pauseUnlessClosed(wait);
			may = await read();
		}
		return may;
	}

	/** Records a command's end from its backend's `result`, as far as it may be, and answers the command. */
	async function finish(
		{ admitted, stopUsing, beforeEnd }: CommandRun,
		result: ExecResult,
		/** Its backend's answer from where it ran: not a failure of its call made into an end (`failed`), nor one its
		 * backend made up as it no longer knows it (`ExecResult.unknown`). */
		answered = result.unknown !== true,
	): Promise<StoredCommand> {
		stopUsing();
		const may = await settledEndable(admitted, answered, answered && result.exitCode === 0);
		if (may !== "end") {
			runningCommands.delete(admitted.id);
			if (may !== "hold" && may !== "unknown") return may.gone;
			// Held, a detached one's follow lets it go, and a foreground call waits on for its end, as recorded or as its
			// backend says.
			if (may === "hold" && admitted.detached !== true) return awaitedEnd(admitted);
			return (await store.commands.get(admitted.id).catch(() => undefined)) ?? admitted;
		}
		const more = await beforeEnd?.(admitted, result).catch(() => undefined);
		runningCommands.delete(admitted.id);
		const said = more?.note === undefined ? result : { ...result, stderr: `${result.stderr}${more.note}` };
		// Pass the admitted copy when `beforeEnd` didn't touch the record so `update` writes in one statement if unchanged.
		return (
			(await endCommand(admitted.id, said, more?.rerunAs, true, more === undefined ? admitted : undefined)) ?? admitted
		);
	}

	/** Ends a command whose call to its backend failed, unless only the wait for it did. */
	async function finishFailed(run: CommandRun, error: unknown): Promise<StoredCommand> {
		const { id, sandboxId } = run.command;
		// Only the wait ended (this gateway closing), and the backend can still be asked for the command's end:
		// it runs on, and getCommand fetches its end. A foreground one too, on a backend that keeps it past its call.
		// This gateway's wait is over either way, so its use ends; following the command counts on its own.
		if (isDetachedWaitEnded(error)) {
			run.stopUsing();
			runningCommands.delete(id);
			return (await store.commands.get(id)) ?? run.command;
		}
		// Its call may have broken as its sandbox's move stopped it: said so, beside the failure. (Or as it was paused, by a
		// host that then stopped it cold instead: that stop's kill, saying so, is waited for by `finish`, and lands first.)
		const note = await moveNote(store, sandboxId);
		const stderr = `${messageOf(error)}\n${note ?? ""}`;
		return finish(run, { exitCode: 1, stdout: "", stderr, timedOut: false }, false);
	}

	/**
	 * Runs a command once in a running sandbox (`runCommand`), as its caller has just read it: recorded, run by its
	 * backend, and answered once it ends (detached: at once, its end recorded later).
	 */
	async function runCommandOnce(
		principal: Principal,
		sandbox: StoredSandbox,
		body: computeSchema.RunCommandBody,
		how: RunCommandHow = {},
	): Promise<StoredCommand> {
		const current = await requireRunning(principal, sandbox, "exec");
		if (!current.capabilities.exec) throw new KantelError("not_supported", "This sandbox runs no commands");
		const command = newCommand(principal, current, body, how);
		const admitted = await admit(principal, current, command);
		if (!admitted.runs) return admitted.command;
		const controller = new AbortController();
		runningCommands.set(command.id, controller);
		if (how.rerunOf !== undefined) {
			const unsent = await unsentRerun(command, how.rerunOf, controller.signal).catch(async (error: unknown) => {
				// Nothing follows it here any more, or no read would ever find it lost.
				runningCommands.delete(command.id);
				await forgetUnsent(command);
				throw error;
			});
			if (unsent !== undefined) {
				runningCommands.delete(command.id);
				return unsent;
			}
		}
		const detached = body.detached === true;
		const run: CommandRun = {
			command,
			admitted: admitted.command,
			stopUsing: useWhileRunning(command),
			beforeEnd: how.beforeEnd,
		};
		how.sending?.();
		const ended = backend
			.exec(current.id, {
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
				...(admitted.machineAt === undefined ? {} : { machineAt: admitted.machineAt }),
			})
			.then(
				(result) => finish(run, result),
				(error) => finishFailed(run, error),
			);
		if (detached) {
			keepGoing(ended, "command");
			return command;
		}
		return ended;
	}

	return { runCommandOnce };
}
