/** A command as the API answers it. */
import type { computeSchema } from "@kantel/api";
import type { Principal } from "../auth.ts";
import type { Makers } from "../makers.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import type { ComputeStore, StoredCommand, StoredSandbox } from "../store.ts";
import { ranInGoneMemory } from "./command-outcomes.ts";
import type { CommandHead, ListedCommand } from "./command-output.ts";

type MemberRole = computeSchema.MemberRole;

/** What of a command's sandbox says whether a kill that hasn't reached it still matters. */
export type KilledIn = Pick<StoredSandbox, "state" | "memoryDropped">;

/**
 * Whether a killed command may still run: its kill hasn't reached it (`killPending`, which goes with its machine), and its
 * sandbox isn't gone or booted since without the memory it ran in.
 */
export function mayBeRunning(command: CommandHead, sandbox: KilledIn): boolean {
	return (
		command.state === "killed" &&
		command.killPending === true &&
		sandbox.state !== "stopped" &&
		sandbox.state !== "lost" &&
		!ranInGoneMemory(command, sandbox)
	);
}

export interface CommandViewsOptions {
	readonly store: Pick<ComputeStore, "commandHead">;
	readonly access: Pick<SandboxAccess, "mayUse">;
	readonly makers: Pick<Makers, "actorOf">;
}

export interface CommandViews {
	/** It without its output. */
	statusView(
		command: CommandHead,
		sandbox: KilledIn,
		principal: Principal,
		role: MemberRole,
	): Promise<Omit<computeSchema.Command, "stdout" | "stderr" | "truncated" | "outputCut">>;
	commandView(
		command: StoredCommand | ListedCommand,
		sandbox: KilledIn,
		principal: Principal,
		role: MemberRole,
	): Promise<computeSchema.Command>;
}

export function createCommandViews(options: CommandViewsOptions): CommandViews {
	const { store } = options;
	const { mayUse } = options.access;
	const { actorOf } = options.makers;

	/**
	 * Whether someone is told who ran a command: they did, or may read the account's members and keys. A key let only run
	 * commands learns nobody's name from it.
	 */
	const showsMaker = ({ createdBy }: CommandHead, principal: Principal, role: MemberRole): boolean => {
		const self = actorOf(principal);
		return (createdBy?.kind === self.kind && createdBy.id === self.id) || mayUse(principal, "account:read", role);
	};

	/**
	 * What an ended command was run again as: as its end says (`rerunAs`), or, where the call that ran it went before it
	 * could say so, as it was to be (`rerunStarting`), if that was ever recorded.
	 */
	const rerunOf = async (command: CommandHead): Promise<CommandHead | undefined> => {
		const rerunId = command.rerunAs ?? command.rerunStarting;
		return command.state === "running" || rerunId === undefined ? undefined : store.commandHead(rerunId);
	};

	/**
	 * Whether a kill of a command may have left it running: itself, or its run again, which a kill of it kills too
	 * (`killStored`), and which may not have been told, or not even be recorded killed.
	 */
	const killedMayRun = (command: CommandHead, rerun: CommandHead | undefined, sandbox: KilledIn): boolean =>
		mayBeRunning(command, sandbox) ||
		(rerun !== undefined &&
			(mayBeRunning(rerun, sandbox) || (command.state === "killed" && rerun.state === "running")));

	const statusView: CommandViews["statusView"] = async (command, sandbox, principal, role) => {
		const rerun = await rerunOf(command);
		const rerunAs = command.rerunAs ?? rerun?.id;
		return {
			id: command.id,
			sandboxId: command.sandboxId,
			command: command.command,
			cwd: command.cwd,
			state: command.state,
			exitCode: command.exitCode,
			...(killedMayRun(command, rerun, sandbox) ? { mayBeRunning: true as const } : {}),
			startedAt: command.startedAt,
			endedAt: command.endedAt,
			durationMs: command.durationMs,
			...(command.createdBy !== undefined && showsMaker(command, principal, role)
				? { createdBy: command.createdBy }
				: {}),
			...(command.needsMicrovm === undefined ? {} : { needsMicrovm: { ...command.needsMicrovm } }),
			...(command.terminated === undefined ? {} : { terminated: command.terminated }),
			...(rerunAs === undefined ? {} : { rerunAs }),
			...(command.rerunOf === undefined ? {} : { rerunOf: command.rerunOf }),
		};
	};

	const commandView: CommandViews["commandView"] = async (command, sandbox, principal, role) => ({
		...(await statusView(command, sandbox, principal, role)),
		stdout: command.stdout,
		stderr: command.stderr,
		truncated: command.truncated,
		...(command.outputCut === true ? { outputCut: true } : {}),
	});

	return { statusView, commandView };
}
