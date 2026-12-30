import { KantelApiError, type SandboxNotRunning } from "@kantel/api/sdk";

/** A failure the CLI reports as `kantel: <message>` on stderr, exiting with `exitCode` (1 unless said otherwise). */
export class CliError extends Error {
	readonly exitCode: number;
	constructor(message: string, exitCode = 1) {
		super(message);
		this.name = "CliError";
		this.exitCode = exitCode;
	}
}

/** Kantel out of reach: its connection refused or dropped before it answered. */
export class UnreachableError extends CliError {
	constructor(message: string) {
		super(message);
		this.name = "UnreachableError";
	}
}

/** A usage mistake: a missing argument, an unknown flag, a bad value. Exits 2, with the command's usage line. */
export class UsageError extends CliError {
	constructor(message: string) {
		super(message, 2);
		this.name = "UsageError";
	}
}

/**
 * The `SandboxNotRunning` details of a `conflict` that refused a call because its sandbox isn't running (stopped,
 * paused, in error, or still starting once the call's wait ran out), or undefined for any other error.
 */
export function notRunningOf(error: KantelApiError): SandboxNotRunning | undefined {
	const details = error.details;
	if (error.code !== "conflict" || details === undefined) return undefined;
	const { code, sandboxId, state, hint } = details;
	if (typeof code !== "string" || !code.startsWith("sandbox_")) return undefined;
	if (typeof sandboxId !== "string" || typeof state !== "string" || typeof hint !== "string") return undefined;
	return details as unknown as SandboxNotRunning;
}

/**
 * Whether `followCommand` was refused for want of it, so the command is looked at with `getCommand` instead: a gateway
 * from before it answers 404, as it does for an unknown command (which `getCommand` then says), and one with too many
 * held already 429.
 */
export function cantHold(error: unknown): boolean {
	return error instanceof KantelApiError && [404, 405, 429, 501].includes(error.status);
}
