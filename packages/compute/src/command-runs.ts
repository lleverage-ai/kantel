/** One run of a command in a running sandbox, from its record to its end. */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { AccountFence } from "./account-fence.ts";
import type { Activity } from "./activity.ts";
import type { Principal } from "./auth.ts";
import { type ExecResult, isDetachedWaitEnded, type SandboxBackend } from "./backend.ts";
import type { CommandEnds } from "./command-ends.ts";
import { type CommandResults, EXEC_FOLLOW_MAX_MS, EXEC_FOLLOW_MIN_MS } from "./command-results.ts";
import { ACTIVITY_WRITE_MS } from "./due.ts";
import type { Makers } from "./makers.ts";
import { moveNote } from "./move-notes.ts";
import { delay } from "./not-running.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { ComputeStore, StoredCommand, StoredSandbox } from "./store.ts";
import { homeFor, messageOf, notFound, randomId, resolvePath } from "./util.ts";
import type { GatewayWork } from "./work.ts";

/** A command's default time limit. */
const DEFAULT_TIMEOUT_MS = 30_000;
/** The longest a command's failed call waits for its sandbox's stop to settle before its failure is recorded. */
const STOP_SETTLE_MS = 120_000;

export interface CommandRunsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** How often a sandbox another gateway is changing is read again. */
	readonly startPollMs: number;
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

export interface CommandRuns {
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
}

export function createCommandRuns(options: CommandRunsOptions): CommandRuns {
	const { store, backend, now, startPollMs, running: runningCommands } = options;
	const { closed, keepGoing, pauseUnlessClosed } = options.work;
	const { requireRunning } = options.access;
	const { actorOf } = options.makers;
	const { noteActivity } = options.activity;
	const { accountClosed, accountOpen } = options.fence;
	const { endable, endCommand, settleCommand } = options.ends;
	const { awaitedEnd } = options.results;

	/**
	 * Waits, for at most `STOP_SETTLE_MS`, while a sandbox is being stopped or deleted: that kills its commands once its
	 * machine is down (a pause doesn't, unless its host stops it cold), and leaves them running where it fails.
	 */
	async function stopSettled(sandboxId: string): Promise<void> {
		const until = Date.now() + STOP_SETTLE_MS;
		while (Date.now() < until) {
			const state = (await store.sandboxes.get(sandboxId).catch(() => undefined))?.state;
			if (state !== "stopping" && state !== "deleting") return;
			await delay(startPollMs).done;
		}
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
		await store.commands.put(command);
		// Checked once stored, as a create is: a command landing as its sandbox's account is deleted (its sandbox gone
		// or the account closed) is forgotten and never run, and the sandbox is read again right before sending so a boot
		// that dropped its memory or a stop that landed meanwhile is caught. Read together: one round trip.
		const [open, latestSandbox] = await Promise.all([accountOpen(current.accountId), store.sandboxes.get(current.id)]);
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
		let currentCommand = command;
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
		} else {
			const latest = await store.commands.get(command.id);
			if (latest !== undefined && latest.state !== "running") return latest;
			if (latest !== undefined) currentCommand = latest;
		}
		const controller = new AbortController();
		runningCommands.set(command.id, controller);
		// A run again starts only while the command it runs again still runs: one killed meanwhile (the kill found no run
		// again recorded to reach, `reachRerun`) has it killed before it starts, as one killed since is.
		if (rerunOf !== undefined) {
			const original = await store.commands.get(rerunOf);
			if (original?.state !== "running") {
				runningCommands.delete(command.id);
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
			const read = async () => endable(currentCommand, answered, answered && result.exitCode === 0);
			let may = await read();
			// Its sandbox being stopped or deleted, which may be what ended it: whether that kills it is waited for.
			if (may === "hold") {
				await stopSettled(current.id);
				may = await read();
			}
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

	return { runCommandOnce };
}
