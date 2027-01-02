/**
 * Commands run in a sandbox, followed, killed and their output read by Kantel's ID.
 */

/**
 * `sandbox.exec`'s params (the Go side's `ExecParams`). The host fills in `sandboxId`; `stdin` is base64. With no
 * `timeoutMs` a foreground command has the tier's default limit (the guest's 120 s, an isolate's 30 s).
 */
export interface HostExecParams {
	readonly command: string;
	readonly cwd?: string;
	readonly env?: { readonly [name: string]: string };
	readonly stdin?: string;
	readonly timeoutMs?: number;
	/** Kantel's command ID (`execControl`): what `sandbox.exec.kill` and `sandbox.exec.get` name it by. */
	readonly commandId?: string;
	/**
	 * With `commandId` (`execControl`): answered at once with a `HostExecStatus` (`running`); the command runs with no
	 * limit but `timeoutMs` (an isolate's has its default), and its result is `sandbox.exec.get`'s once it ends.
	 */
	readonly detached?: boolean;
	/**
	 * The guest account it runs as (the Go side's `ExecParams.User`, which every host has passed to the guest agent since
	 * the first): absent, the sandbox's default user, `user` where its image has one, else root.
	 */
	readonly user?: string;
	/**
	 * The run it was admitted to (`Placement.machineAt`): a microVM booted from its disk since (`HostSandbox.bootedAt`)
	 * refuses it (`conflict`), as Kantel ends the commands of the memory that boot replaced. An older host ignores it.
	 */
	readonly machineAt?: number;
	/** The placement it is for (`PlacementRecord.admission`), as `sandbox.files.write` takes it (`HostMethods.fileWrite`). */
	readonly admission?: string;
}

/** What a command ended with: `sandbox.exec`'s answer, and an ended `HostExecStatus`'s `result`. */
export interface HostExecResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly truncated?: boolean;
	readonly timedOut?: boolean;
	readonly durationMs?: number;
	/**
	 * From an isolate: it failed because it ran something an isolate doesn't have. `inferred`: the host read it from the
	 * shell's answer (exit 127 and its message), the runtime didn't say it; a hint only, never acted on (`autoUpgrade`).
	 */
	readonly needsMicrovm?: { readonly command: string; readonly reason: string; readonly inferred?: boolean };
	/** From an isolate: its runtime stopped it, for `cpu`, `memory` or `wall` time. */
	readonly terminated?: string;
}

/** `sandbox.exec.get`'s and `sandbox.exec.kill`'s params: a command by Kantel's ID. */
export interface HostExecRef {
	readonly commandId: string;
	/** For a get: hold the answer up to this long (at most `HOST_EXEC_MAX_WAIT_MS`) for a running command to end. */
	readonly waitMs?: number;
	/**
	 * For a get that waits: the call is told how much output there is (`HOST_EVENT_EXEC_MORE`), at once and then as more
	 * comes, once a second at most. A host or sandbox that can't say (an isolate, a guest agent from before) tells it
	 * nothing, which is how Kantel knows.
	 */
	readonly tell?: boolean;
}

/** The event of a `sandbox.exec.get`'s call with `tell`: `HostEvent.stdoutBytes` and `stderrBytes`, never the output. */
export const HOST_EVENT_EXEC_MORE = "exec.more";

/**
 * `sandbox.exec.output`'s params: at most `length` bytes (at most `HOST_EXEC_OUTPUT_MAX_READ`) of a stream from
 * `offset`, or when `last` is given (`HOST_FEATURES.execOutputTail`), the stream's last `last` bytes.
 */
export interface HostExecOutputParams {
	readonly commandId: string;
	readonly stream: "stdout" | "stderr";
	readonly offset?: number;
	readonly length?: number;
	readonly last?: number;
}

/** The most of a stream one `sandbox.exec.output` answers (the Go side's `ExecOutputMaxRead`). */
export const HOST_EXEC_OUTPUT_MAX_READ = 1024 * 1024;

/**
 * `sandbox.exec.output`'s answer: `data` (base64) from `offset` (the offset asked for, or `size` when that is past it).
 * `size` is how much of the stream is kept now, which only grows while the command runs; `ended` says it has ended;
 * `truncated` says the stream went past `limit`, and the rest was dropped.
 */
export interface HostExecOutput {
	readonly data: string;
	readonly offset: number;
	readonly size: number;
	readonly ended?: boolean;
	readonly truncated?: boolean;
	readonly limit: number;
}

/** The longest a host holds a `sandbox.exec.get` for its command to end (the Go side's `ExecMaxWaitMs`). */
export const HOST_EXEC_MAX_WAIT_MS = 60_000;

/** A command by its ID: a detached `sandbox.exec`'s answer, and `sandbox.exec.get`'s. */
export interface HostExecStatus {
	readonly commandId: string;
	readonly state: "running" | "exited";
	readonly pid?: number;
	/** Once it has ended. */
	readonly result?: HostExecResult;
	/**
	 * While it runs, from a host whose sandbox keeps it (the guest's start of each stream, to its cap): its output so far.
	 * Only ever more of the same. Absent from an older host, or one that keeps no output until a command ends.
	 */
	readonly stdout?: string;
	readonly stderr?: string;
	/** With `stdout`: the cap cut a stream. */
	readonly truncated?: boolean;
	/**
	 * On a detached start: the sandbox didn't answer it, so whether the command started is unknown. Kantel follows it by
	 * its ID as any; `sandbox.exec.get`'s `not_found` then means it never started.
	 */
	readonly unconfirmed?: boolean;
}
