/** A command as the API answers it. */
import type { computeSchema } from "@kantel/api";
import type { Principal } from "./auth.ts";
import type { CommandHead, ListedCommand } from "./command-output.ts";
import type { Makers } from "./makers.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { StoredCommand, StoredSandbox } from "./store.ts";

type MemberRole = computeSchema.MemberRole;

/** What of a command's sandbox says whether a kill that hasn't reached it still matters. */
export type KilledIn = Pick<StoredSandbox, "state" | "stoppedAt" | "memoryDropped">;

/**
 * Whether a killed command may still run: its kill hasn't reached its backend, and what it ran in hasn't gone since. A
 * stop and a pause both move `stoppedAt` on (`startedAt` moves for a stop that failed too, whose machine runs on); after
 * a pause the kill is tried again as it resumes, which `killFailedAt` says if that failed.
 */
export function mayBeRunning(command: CommandHead, { state, stoppedAt = 0, memoryDropped }: KilledIn): boolean {
	return (
		command.state === "killed" &&
		command.killPending === true &&
		state !== "stopped" &&
		state !== "lost" &&
		(command.memoryGeneration ?? 0) >= (memoryDropped?.generation ?? 0) &&
		stoppedAt <= Math.max(command.endedAt ?? 0, command.killFailedAt ?? 0)
	);
}

export interface CommandViewsOptions {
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
	): Omit<computeSchema.Command, "stdout" | "stderr" | "truncated" | "outputCut">;
	commandView(
		command: StoredCommand | ListedCommand,
		sandbox: KilledIn,
		principal: Principal,
		role: MemberRole,
	): computeSchema.Command;
}

export function createCommandViews(options: CommandViewsOptions): CommandViews {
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

	const statusView = (
		command: CommandHead,
		sandbox: KilledIn,
		principal: Principal,
		role: MemberRole,
	): Omit<computeSchema.Command, "stdout" | "stderr" | "truncated" | "outputCut"> => ({
		id: command.id,
		sandboxId: command.sandboxId,
		command: command.command,
		cwd: command.cwd,
		state: command.state,
		exitCode: command.exitCode,
		...(mayBeRunning(command, sandbox) ? { mayBeRunning: true as const } : {}),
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
		sandbox: KilledIn,
		principal: Principal,
		role: MemberRole,
	): computeSchema.Command => ({
		...statusView(command, sandbox, principal, role),
		stdout: command.stdout,
		stderr: command.stderr,
		truncated: command.truncated,
		...(command.outputCut === true ? { outputCut: true } : {}),
	});

	return { statusView, commandView };
}
