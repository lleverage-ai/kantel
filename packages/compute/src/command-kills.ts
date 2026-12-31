/** Commands killed: by a caller, with their sandbox's stop or delete, or as the memory they ran in goes. */
import { KantelError } from "@kantel/contracts";
import type { Activity } from "./activity.ts";
import type { SandboxBackend } from "./backend.ts";
import type { CommandEnds } from "./command-ends.ts";
import { noted } from "./command-output.ts";
import type { CommandResults } from "./command-results.ts";
import type { ComputeStore, StoredCommand, StoredSandbox } from "./store.ts";
import { messageOf } from "./util.ts";

/** How long after a boot let go of a sandbox's memory the sweep looks for its commands from before (`killDroppedOf`). */
export const DROPPED_SWEEP_MS = 60 * 60_000;

export interface CommandKillsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly activity: Pick<Activity, "noteActivity">;
	/** The commands this gateway is waiting for, and what ends each wait. */
	readonly running: Map<string, AbortController>;
	readonly ends: Pick<CommandEnds, "endedWithMemory" | "settleCommand">;
	readonly results: Pick<CommandResults, "fetchedCommand" | "reconciledCommands">;
}

export interface CommandKills {
	killStored(sandboxId: string, stored: StoredCommand): Promise<StoredCommand>;
	sendPendingKills(sandboxId: string): Promise<void>;
	/** What goes with a sandbox's machine: its commands that run, and those killed whose kill hasn't reached them. */
	unendedCommands(sandboxId: string): Promise<readonly StoredCommand[]>;
	killCommandsOf(
		sandboxId: string,
		how?: { readonly listed?: readonly StoredCommand[]; readonly note?: string; readonly reconcile?: boolean },
	): Promise<void>;
	killDroppedOf(sandbox: StoredSandbox): Promise<void>;
}

export function createCommandKills(options: CommandKillsOptions): CommandKills {
	const { store, backend, now, running: runningCommands } = options;
	const { noteActivity } = options.activity;
	const { endedWithMemory, settleCommand } = options.ends;
	const { fetchedCommand, reconciledCommands } = options.results;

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
	 * backend took it, or what it ran in has gone (`killCommandsOf`). One that failed stays pending, its stderr saying so,
	 * and the next kill of it, on any gateway, sends it again; so does a resume, but where its host can't stop a command at
	 * all (`killUnsupported`, an older one).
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
		const unsupported = failure instanceof KantelError && failure.code === "not_supported";
		const note = delivered
			? undefined
			: `Kantel marked this command killed but couldn't stop it, so it may still be running: ${messageOf(failure)}${
					unsupported ? "" : "; kill it again to retry"
				}\n`;
		// Only while it is still pending: once another attempt has delivered it, or its machine has gone, a late failure
		// changes nothing.
		const written = await store.commands.update(command.id, (latest) => {
			if (latest.state !== "killed" || latest.killPending !== true) return undefined;
			const next = note === undefined || latest.stderr.includes(note) ? latest : { ...latest, ...noted(latest, note) };
			const { killPending: _, killUnsupported: __, ...done } = next;
			return delivered ? done : { ...done, killPending: true, ...(unsupported ? { killUnsupported: true } : {}) };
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
			if (command?.killPending !== true || command.killUnsupported === true) continue;
			await deliverKill(sandboxId, command).catch(() => undefined);
		}
	}

	async function unendedCommands(sandboxId: string): Promise<readonly StoredCommand[]> {
		// One after the other: a command killed between the two reads is in both, where one killed between them the other
		// way round would be in neither.
		const running = await store.commands.list({ sandboxId, state: "running" });
		const pending = await store.pendingKills(sandboxId);
		const killed = await Promise.all(pending.map((id) => store.commands.get(id)));
		return [...running, ...killed.flatMap((command) => (command?.state === "killed" ? [command] : []))];
	}

	/**
	 * Marks a sandbox's running commands killed, and stops waiting for them, once what they ran in has gone: never as a
	 * stop or delete is only asked for, which may fail and leave them running. (A pause keeps them, as it keeps the rest
	 * of the sandbox's memory, until something lets that memory go.)
	 * `listed`: those to end (`unendedCommands`), fixed before its next machine was published (a command started on that
	 * machine is never one of them); else all of them now. `note`, added to each one's stderr, says why. Each is first asked of its
	 * backend, so one that ended keeps its end (`reconciledCommands`), unless `reconcile` is false: the sandbox's memory
	 * is gone, and the machine its backend would ask now is a new one, which doesn't know them. One killed already needs
	 * its kill to reach it no more.
	 */
	async function killCommandsOf(
		sandboxId: string,
		how: { readonly listed?: readonly StoredCommand[]; readonly note?: string; readonly reconcile?: boolean } = {},
	): Promise<void> {
		const { note } = how;
		/** Lets go of a kill that hadn't reached a command, in the memory it was listed in. */
		const letGo = (listed: StoredCommand) =>
			store.commands.update(listed.id, ({ killPending, killUnsupported: _, ...latest }) =>
				killPending === true && (latest.memoryGeneration ?? 0) === (listed.memoryGeneration ?? 0) ? latest : undefined,
			);
		const listed = how.listed ?? (await unendedCommands(sandboxId));
		const reconciled = how.reconcile === false ? listed : await reconciledCommands(sandboxId, listed);
		for (const command of reconciled) {
			if (command.state !== "running") {
				if (command.killPending === true) await letGo(command);
				continue;
			}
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
			if (killed === undefined) {
				// Ended since it was listed, perhaps by a kill of its own.
				await letGo(command);
				continue;
			}
			runningCommands.get(command.id)?.abort();
			runningCommands.delete(command.id);
		}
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

	return { killStored, sendPendingKills, unendedCommands, killCommandsOf, killDroppedOf };
}
