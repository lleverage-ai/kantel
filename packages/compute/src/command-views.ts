/** A command as the API answers it. */
import type { computeSchema } from "@kantel/api";
import type { Principal } from "./auth.ts";
import type { CommandHead, ListedCommand } from "./command-output.ts";
import type { Makers } from "./makers.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { StoredCommand } from "./store.ts";

type MemberRole = computeSchema.MemberRole;

export interface CommandViewsOptions {
	readonly access: Pick<SandboxAccess, "mayUse">;
	readonly makers: Pick<Makers, "actorOf">;
}

export interface CommandViews {
	/** It without its output. */
	statusView(
		command: CommandHead,
		principal: Principal,
		role: MemberRole,
	): Omit<computeSchema.Command, "stdout" | "stderr" | "truncated" | "outputCut">;
	commandView(command: StoredCommand | ListedCommand, principal: Principal, role: MemberRole): computeSchema.Command;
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

	return { statusView, commandView };
}
