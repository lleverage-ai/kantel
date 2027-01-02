/**
 * Commands run in a sandbox, and what it keeps of them.
 */
import type { FileRange } from "./files.ts";

/** Where a backend has a sandbox: on that host, and as what it was placed there, by what it was admitted as. */
export interface BackendPlaced {
	readonly hostId: string;
	readonly createdAt: number;
	readonly admission?: string;
}

export interface ExecRequest {
	readonly command: string;
	/** Absolute. Default the sandbox user's home. */
	readonly cwd?: string;
	readonly env?: { readonly [name: string]: string };
	readonly stdin?: string;
	/** Kill it after this long; absent, no limit. */
	readonly timeoutMs?: number;
	/**
	 * Stops waiting for it when aborted. Whether the command itself stops too is the backend's: `killCommand` is what
	 * stops it, and a backend with one may leave a detached command running.
	 */
	readonly signal?: AbortSignal;
	/** The compute API's ID for it, which `killCommand` and `keptCommands` name it by. */
	readonly commandId?: string;
	/** The host the sandbox is on, where the backend routing the call has just read it: not looked up again. */
	readonly hostId?: string;
	/** What it read to say so, as the backend answered it (`RoutedBackendOptions.hostOf`): the call is for that alone. */
	readonly placed?: BackendPlaced;
	/**
	 * Started to run in the background, so its end, not one call, is what `exec` waits for: it runs with no limit but
	 * `timeoutMs`, and `keptCommands.result` can fetch its result later, from any gateway, where the backend keeps it.
	 */
	readonly detached?: boolean;
	/**
	 * Run as root, not the sandbox's default user (`user` where its image has one): only Kantel's own commands, such as a
	 * GitHub runner pool's `beforeCommit`, never a caller's. A backend whose sandboxes run commands as root already
	 * may ignore it.
	 */
	readonly asRoot?: boolean;
	/**
	 * The run it was admitted to (`Placement.machineAt`). A backend that knows refuses it once the sandbox has been booted
	 * from its disk since: its record ends with the memory that boot replaced, so it must never run in the new one.
	 */
	readonly machineAt?: number;
}

export interface ExecResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
	/**
	 * Its backend cut a stream at its own cap, so `stdout` or `stderr` holds only the start of it: said even when what is
	 * left fits the compute API's own cap (a microVM's guest keeps 1 MiB of bytes, which is 1 MiB of characters too).
	 */
	readonly truncated?: boolean;
	/** In an isolate: it failed because it ran something an isolate doesn't have (`Command.needsMicrovm`). */
	readonly needsMicrovm?: {
		readonly command: string;
		readonly reason: string;
		/** Read from the shell's answer, not said by the isolate's runtime: a hint, never acted on (`autoUpgrade`). */
		readonly inferred?: true;
	};
	/** In an isolate: its runtime stopped it for using too much CPU time, memory or wall time. */
	readonly terminated?: "cpu" | "memory" | "wall";
	/**
	 * Made up by the backend, not where the command ran: its sandbox's host no longer knows it (it, or the sandbox,
	 * restarted), so its result is lost, as `stderr` says.
	 */
	readonly unknown?: true;
}

/**
 * What a backend's `exec` of a detached command rejects with when its `signal` ended the wait while the command runs
 * on where `keptCommands.result` can fetch it: the compute API then leaves it `running`, for `getCommand` to fetch its end,
 * rather than recording a failure. Any other rejection is the command's end.
 */
export class DetachedWaitEnded extends Error {
	constructor() {
		super("Kantel stopped waiting for the command; it runs on, and its end can be fetched");
		this.name = "DetachedWaitEnded";
	}
}

export function isDetachedWaitEnded(error: unknown): boolean {
	return error instanceof Error && error.name === "DetachedWaitEnded";
}

/**
 * A running command's output so far, as its backend keeps it: `BackendKeptCommands.result`'s answer while it runs, from a backend
 * that keeps it. Only ever more of the same output: what it keeps is the start of each stream, up to its cap.
 */
export interface CommandProgress {
	readonly running: true;
	readonly stdout: string;
	readonly stderr: string;
	/** The backend's cap cut a stream. */
	readonly truncated?: boolean;
}

export function isCommandProgress(answer: ExecResult | CommandProgress): answer is CommandProgress {
	return (answer as CommandProgress).running === true;
}

/**
 * A part of a command's stream as its sandbox keeps it: its bytes from `offset`, how much is kept now (`size`, which only
 * grows while the command runs), whether the command has ended, whether the stream went past `limit` (`truncated`),
 * and the most of a stream the sandbox keeps.
 */
export interface CommandOutputPart {
	readonly bytes: Uint8Array;
	/** Canonical standard base64 of `bytes`, when the backend already has it (e.g. a host RPC). */
	readonly base64?: string;
	readonly offset: number;
	readonly size: number;
	readonly ended: boolean;
	readonly truncated: boolean;
	readonly limit: number;
}

/** A byte range of a command's kept output; with `last`, reads the last `last` bytes (or all of a shorter stream). */
export interface CommandOutputRange extends FileRange {
	readonly last?: number;
}

/** What sandboxes keep of the commands they ran, whichever gateway started them. */
export interface BackendKeptCommands {
	/**
	 * A detached command's result once it has ended; while it runs, its output so far (`CommandProgress`) where the
	 * backend keeps it, else `undefined`; `not_found` once the backend no longer knows it. `not_supported`: its result is
	 * only what its `exec` answers. With `waitMs`, a running command's answer is held up to that long for it to end, where
	 * the backend can, and `onOutput` is told meanwhile how many bytes of each stream there are to read, at once and as
	 * they grow: not called where the backend can't say. `signal` ends the wait for the answer.
	 */
	result(
		sandboxId: string,
		commandId: string,
		how?: {
			readonly waitMs?: number;
			readonly signal?: AbortSignal;
			readonly onOutput?: (sizes: { readonly stdout: number; readonly stderr: number }) => void;
			/** As `ExecRequest.hostId`. */
			readonly hostId?: string;
			/** As `ExecRequest.placed`. */
			readonly placed?: BackendPlaced;
		},
	): Promise<ExecResult | CommandProgress | undefined>;
	/**
	 * At most `range.length` bytes of a command's stream from `range.offset` (or, when `range.last` is set and the
	 * backend supports tail reads, the last `range.last` bytes), as its sandbox keeps it, past what its result holds.
	 * `not_supported` where the sandbox keeps none (an isolate, a host or guest agent too old), and `not_found` for a
	 * command whose output it doesn't keep. `signal` ends the wait for the answer.
	 */
	output(
		sandboxId: string,
		commandId: string,
		stream: "stdout" | "stderr",
		range: CommandOutputRange,
		signal?: AbortSignal,
	): Promise<CommandOutputPart>;
}
