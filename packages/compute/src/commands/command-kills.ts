/** Commands killed: by a caller, with their sandbox's stop or delete, or as the memory they ran in goes. */
import { KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import type { Activity } from "../activity.ts";
import type { Placement, SandboxBackend } from "../backend.ts";
import { memoryLetGo } from "../boot-outcomes.ts";
import { delay } from "../not-running.ts";
import type { ComputeStore, StoredCommand, StoredSandbox } from "../store.ts";
import { inTurns, messageOf } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import type { CommandEnds } from "./command-ends.ts";
import { ranInGoneMemory } from "./command-outcomes.ts";
import { type CommandHead, noted } from "./command-output.ts";
import type { CommandResults } from "./command-results.ts";

/** How long after a boot let go of a sandbox's memory the sweep looks for its commands from before (`killDroppedOf`). */
export const DROPPED_SWEEP_MS = 60 * 60_000;

/** How many of a resumed sandbox's pending kills go at once, and how long its boot waits for them in all. */
const KILLS_AT_ONCE = 8;
const KILLS_HOLD_MS = 5_000;

export interface CommandKillsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly activity: Pick<Activity, "noteActivity">;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly ends: Pick<CommandEnds, "endedWithMemory" | "killCommand">;
	readonly results: Pick<CommandResults, "fetchedCommand" | "reconciledCommands">;
}

export interface CommandKills {
	killStored(sandboxId: string, stored: StoredCommand): Promise<StoredCommand>;
	sendPendingKills(sandbox: StoredSandbox, placement: Placement): Promise<void>;
	killCommandsOf(
		sandboxId: string,
		how?: {
			readonly listed?: readonly CommandHead[];
			readonly note?: string;
			readonly reconcile?: boolean;
		},
	): Promise<void>;
	endCommandsOf(sandbox: StoredSandbox): Promise<void>;
	killDroppedOf(sandbox: StoredSandbox): Promise<void>;
}

export function createCommandKills(options: CommandKillsOptions): CommandKills {
	const { store, backend, now } = options;
	const { noteActivity } = options.activity;
	const { keepGoing } = options.work;
	const { endedWithMemory, killCommand } = options.ends;
	const { fetchedCommand, reconciledCommands } = options.results;

	/**
	 * Kills a command for a caller (`killCommand`), by the state the kill finds the command in:
	 *
	 * | Command | What the kill does |
	 * | --- | --- |
	 * | running | marks it killed, then sends the kill to its backend |
	 * | running, its sandbox paused | marks it killed; the sandbox's resume sends the kill |
	 * | killed, its kill not taken (`killPending`) | sends the kill again |
	 * | ended | nothing: the caller is answered with its end |
	 *
	 * A command that an upgrade runs again (`autoUpgrade`) has its rerun killed too, in every state (`reachRerun`).
	 */
	async function killStored(sandboxId: string, stored: StoredCommand): Promise<StoredCommand> {
		if (stored.state === "killed" && stored.killPending === true) {
			return reachRerun(sandboxId, await deliverKill(sandboxId, stored));
		}
		// The command may have ended without any gateway seeing it.
		const command = await fetchedCommand(stored);
		if (command.state !== "running") return reachRerun(sandboxId, command);
		noteActivity(sandboxId);
		const at = now();
		// The record is marked killed before the kill is sent, so the process's exit code from the kill (137) isn't recorded
		// as an ordinary exit. Only the kill that moves the record out of `running` goes on: an end recorded meanwhile
		// stands, and no kill is sent. `killPending` stays until the backend takes the kill, so if this gateway dies or the
		// send fails, the next kill sends it.
		const killed = await killCommand(command.id, (latest) => ({
			...latest,
			state: "killed",
			exitCode: 137,
			endedAt: at,
			durationMs: at - latest.startedAt,
			killPending: true,
		}));
		if (killed === undefined) return reachRerun(sandboxId, (await store.commands.get(command.id)) ?? command);
		// Told here meanwhile that it had succeeded.
		if (killed.state !== "killed") return reachRerun(sandboxId, killed);
		// Paused: its process is kept in its memory, where nothing reaches it, and its kill goes as the sandbox resumes from
		// that memory (`sendPendingKills`). One of the two sends it: this kill is recorded before the state is read here,
		// and a resume moves the state on before it reads the kills.
		if ((await store.sandboxes.get(sandboxId))?.state === "paused") {
			return reachRerun(sandboxId, killed);
		}
		// The kill goes to the sandbox's host, so it works from any gateway, not only the one that started the command.
		return reachRerun(sandboxId, await deliverKill(sandboxId, killed));
	}

	/**
	 * Kills the rerun of a killed or ended command (`autoUpgrade`), where the rerun may still run. A rerun not recorded yet
	 * needs no kill: it starts only while the original command still runs (`runCommandOnce`). The original is given its
	 * `rerunAs` here if the kill came first, as the call that ran it then no longer records one.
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
	 * Sends a killed command's kill to its backend, and clears the record's `killPending` once the backend takes it. After
	 * a failed send the kill stays pending and the command's stderr says so. The next kill of the command, on any gateway,
	 * or the sandbox's next resume sends it again. A resume skips a command whose host can't stop commands at all
	 * (`killUnsupported`, an older host).
	 */
	async function deliverKill<C extends CommandHead>(sandboxId: string, command: C): Promise<C | StoredCommand> {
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
		// A late answer changes nothing once another attempt has delivered the kill, or the command's machine has gone.
		const written = await store.commands.update(command.id, (latest) => {
			if (latest.state !== "killed" || latest.killPending !== true) return undefined;
			const next = note === undefined || latest.stderr.includes(note) ? latest : { ...latest, ...noted(latest, note) };
			const { killPending: _, killUnsupported: __, ...done } = next;
			return delivered ? done : { ...done, killPending: true, ...(unsupported ? { killUnsupported: true } : {}) };
		});
		return written ?? (await store.commands.get(command.id)) ?? command;
	}

	/**
	 * Sends again each kill a sandbox's backend hasn't taken yet (`killPending`), once its machine runs (`placement`) and
	 * before it is published running: those made while it was paused, whose processes its memory kept. Before, so nobody
	 * can start anew a program they stopped while the old one still holds its port. That is worth KILLS_HOLD_MS in all, not
	 * a host's silence for each: a few go at once, and those not taken by then go on in the background. None is sent for
	 * a memory that has gone, which the publishing lets go of (`killDroppedOf`).
	 */
	async function sendPendingKills(sandbox: StoredSandbox, placement: Placement): Promise<void> {
		if (memoryLetGo(sandbox, placement) !== undefined) return;
		const owed = (await store.unendedCommands(sandbox.id)).filter(
			(command) => command.state === "killed" && command.killUnsupported !== true && !ranInGoneMemory(command, sandbox),
		);
		if (owed.length === 0) return;
		const sending = inTurns(owed, KILLS_AT_ONCE, (command) =>
			deliverKill(sandbox.id, command).catch(loggedAs("pending kills", command.id)),
		);
		keepGoing(sending, "pending-kills");
		const held = delay(KILLS_HOLD_MS);
		await Promise.race([sending, held.done]);
		held.cancel();
	}

	/** Lets go of a kill that hadn't reached a command, in the memory it was listed in: nothing is left for it to reach. */
	const letGoOfKill = (listed: CommandHead) =>
		store.commands.update(listed.id, ({ killPending, killUnsupported: _, ...latest }) =>
			killPending === true && (latest.memoryGeneration ?? 0) === (listed.memoryGeneration ?? 0) ? latest : undefined,
		);

	/**
	 * Ends a sandbox's commands once the machine they ran on has gone. Call it after the machine is down, never when a stop
	 * or delete is only asked for: that may fail and leave the commands running. A pause ends no commands.
	 *
	 * | Command | What becomes of it |
	 * | --- | --- |
	 * | ended, as its backend says | keeps its own end |
	 * | running | killed, and this gateway stops waiting for it |
	 * | killed before, its kill not taken | its pending kill is cleared: there is nothing left to stop |
	 *
	 * - `listed`: the commands to end, read before the sandbox's next machine is published, so that a command started on
	 *   the next machine is never among them. Absent: the sandbox's unended commands now.
	 * - `note`: why, added to each killed command's stderr.
	 * - `reconcile`: false where the backend can't be asked how the commands ended, because the sandbox's memory is gone
	 *   and any machine it has now doesn't know them.
	 */
	async function killCommandsOf(
		sandboxId: string,
		how: {
			readonly listed?: readonly CommandHead[];
			readonly note?: string;
			readonly reconcile?: boolean;
		} = {},
	): Promise<void> {
		const { note } = how;
		const listed = how.listed ?? (await store.unendedCommands(sandboxId));
		const reconciled = how.reconcile === false ? listed : await reconciledCommands(listed);
		for (const command of reconciled) {
			if (command.state !== "running") {
				if (command.killPending === true) await letGoOfKill(command);
				continue;
			}
			const at = now();
			// A command listed before it was sent may have moved on to the sandbox's next memory since (`runCommandOnce`): it
			// runs there, and isn't ended here.
			const killed = await killCommand(command.id, (latest) =>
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
				await letGoOfKill(command);
			}
		}
	}

	/**
	 * Ends the commands of a machine that has just ended (`sandbox`, as that was recorded), once their host has been asked
	 * how each did: with its success, or killed, where the host says anything else of it. One the host didn't answer for,
	 * or whose end couldn't be stored, is left: until `settlesAt` for whoever asks next, and from then on for a read of it
	 * or the sweep to kill (`killDroppedOf`).
	 */
	async function endCommandsOf(sandbox: StoredSandbox): Promise<void> {
		const listed = (await store.unendedCommands(sandbox.id)).filter((command) => ranInGoneMemory(command, sandbox));
		for (const command of listed) {
			if (command.state === "killed") await letGoOfKill(command).catch(loggedAs("letting go of a kill", command.id));
		}
		await reconciledCommands(listed, { sandbox, settles: true });
	}

	/**
	 * Has nothing left to tell each of a sandbox's commands whose memory went (`ranInGoneMemory`): one running is killed
	 * (`endedWithMemory`), and one killed already needs its kill sent no more. Straight after the boot that let that memory
	 * go, and by the sweep after, in case that failed. One that fails is left for the next, as are those whose host may
	 * still say how they ended (`settlesAt`).
	 */
	async function killDroppedOf(sandbox: StoredSandbox): Promise<void> {
		const dropped = sandbox.memoryDropped;
		// Oldest first: the sweep no longer looks at those kept longer than it looks for.
		for (const [id, { at }] of cleared) {
			if (now() - at < DROPPED_SWEEP_MS) break;
			cleared.delete(id);
		}
		if (dropped === undefined || cleared.get(sandbox.id)?.generation === dropped.generation) return;
		if (now() < (dropped.settlesAt ?? 0)) return;
		let all = true;
		for (const command of await store.unendedCommands(sandbox.id)) {
			if (!ranInGoneMemory(command, sandbox)) continue;
			try {
				if (command.state === "killed") await letGoOfKill(command);
				else {
					const ended = await endedWithMemory(command, sandbox);
					if (ended?.state === "running" && ranInGoneMemory(ended, sandbox)) all = false;
				}
			} catch (error) {
				loggedAs("ending commands whose memory went", command.id)(error);
				all = false;
			}
		}
		// None left from before: this gateway's sweep looks no more, until its memory goes again.
		if (!all) return;
		cleared.delete(sandbox.id);
		cleared.set(sandbox.id, { generation: dropped.generation, at: now() });
	}

	/** The sandboxes whose commands from before their memory went this gateway has seen all ended, and when, in order. */
	const cleared = new Map<string, { readonly generation: number; readonly at: number }>();

	return {
		killStored,
		sendPendingKills: (sandbox, placement) =>
			sendPendingKills(sandbox, placement).catch(loggedAs("pending kills", sandbox.id)),
		killCommandsOf,
		endCommandsOf,
		killDroppedOf,
	};
}
