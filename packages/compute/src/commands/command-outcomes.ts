/**
 * What becomes of a running command's record, from what is known of how the command did. Nothing here reads or writes:
 * the rules are in one place for reads, lists, stops, deletes, moves, sweeps, boots and the end of a machine to go by,
 * and for `test/command-outcomes.test.ts` to go through one by one.
 */
import type { ExecResult } from "../backend.ts";
import { mayHaveRun } from "../boot-outcomes.ts";
import type { StoredCommand, StoredSandbox } from "../store.ts";

/** What is known of how a command did, and from whom. */
export type CommandOutcome =
	/** Its host said how it ended. `beforeStop`: before its host was asked for the stop or delete its sandbox is in. */
	| { readonly kind: "ended"; readonly result: ExecResult; readonly beforeStop?: boolean }
	/** The call that ran it failed, or followed it until its host no longer knew it: its machine's end makes that too. */
	| { readonly kind: "call failed" }
	/** Its host said that it still runs. */
	| { readonly kind: "still runs" }
	/** Its host doesn't know it. */
	| { readonly kind: "not known" }
	/** Its host answered that it can't say: none of the sandbox's machine runs there, or it keeps no command's end. */
	| { readonly kind: "can't say" }
	/** Nobody has said: its host wasn't asked, or didn't answer in time. */
	| { readonly kind: "no answer" };

/**
 * What is done with a command's record:
 * - `record`: it ended, as its outcome says (or, one its host doesn't know, with its result lost);
 * - `kill`: it is killed, saying why its memory went (`memoryDropped.why`);
 * - `leave`: nothing yet. It may still run, or something else is to say how it ended: whoever asks next, or the stop,
 *   boot or move its sandbox is in.
 */
export type CommandEnding = "record" | "kill" | "leave";

/** What of a command says how it may end. */
export type EndingCommand = Pick<StoredCommand, "memoryGeneration" | "startedAt">;

/** What of its sandbox does. */
export type EndsIn = Pick<StoredSandbox, "state" | "memoryDropped" | "memoryDropping" | "booting" | "moving">;

/** How long after its start a command its host doesn't know is taken as lost, not as not yet started. */
export const LOST_COMMAND_MS = 60_000;

/**
 * Whether a command ran in a memory its sandbox has let go of since: nothing of it runs, so no kill is to be sent. By
 * generations its sandbox's record counts, never a gateway's clock.
 */
export const ranInGoneMemory = (
	{ memoryGeneration = 0 }: Pick<StoredCommand, "memoryGeneration">,
	{ memoryDropped }: Pick<StoredSandbox, "memoryDropped">,
): boolean => memoryGeneration < (memoryDropped?.generation ?? 0);

/** Whether a command's machine has just ended, and its host may still say that the command had succeeded by then. */
export const mayHaveSucceeded = (
	command: Pick<StoredCommand, "memoryGeneration">,
	sandbox: Pick<StoredSandbox, "memoryDropped">,
	at: number,
): boolean => ranInGoneMemory(command, sandbox) && at < (sandbox.memoryDropped?.settlesAt ?? 0);

/** Whether a command succeeded, as its host says: its real end, whatever has become of its machine since. */
export const succeeded = (outcome: CommandOutcome): boolean =>
	outcome.kind === "ended" && outcome.result.exitCode === 0 && !outcome.result.timedOut;

/**
 * What becomes of a running command, by the first row that applies:
 *
 * | Its sandbox | Its outcome | Its record |
 * | --- | --- | --- |
 * | any | succeeded | `record` |
 * | let go of its memory, until `settlesAt` | failed; any answer of its host, to who ends them (`settles`) | `kill` |
 * | the same | any other | `leave` |
 * | let go of its memory, from `settlesAt` on | any | `kill` |
 * | any | still runs, can't say, no answer | `leave` |
 * | not running, or the command is under a minute old | not known | `leave` |
 * | being stopped or deleted | failed, unless before its host was asked to; its call failed | `leave` |
 * | booting from its disk, its paused memory to go | any | `leave` |
 * | booting, having run | its call failed | `leave` |
 * | moving from paused without its memory | any | `leave` |
 * | moving without its memory, its machine being stopped | its call failed | `leave` |
 * | the same, that machine stopped | any | `leave` |
 * | otherwise | failed, its call failed, not known | `record` |
 *
 * - A failure said once its memory went is the machine's end as likely as its own, and can't be told from it.
 * - Until `settlesAt`, a host that knows nothing of a command says little: whoever followed it on another gateway may
 *   have been told that it succeeded, and be writing that. Only the gateway that heard of the machine's end, and asks
 *   for it, takes that for the host's last word (`settles`), so that most are ended at once.
 * - What a stop, boot or move leaves running it ends once it is done: it kills it, or, having failed, leaves it running.
 *
 * `sandbox` is as it is now, read since the outcome came, but for a memory gone already as its host was asked.
 */
export function commandEnding(
	command: EndingCommand,
	outcome: CommandOutcome,
	sandbox: EndsIn | undefined,
	at: number,
	settles = false,
): CommandEnding {
	if (succeeded(outcome)) return "record";
	const { kind } = outcome;
	if (sandbox !== undefined && ranInGoneMemory(command, sandbox)) {
		const answered = kind === "still runs" || kind === "not known" || kind === "can't say";
		const lastWord = kind === "ended" || (settles && answered);
		return !lastWord && mayHaveSucceeded(command, sandbox, at) ? "leave" : "kill";
	}
	if (kind === "still runs" || kind === "can't say" || kind === "no answer") return "leave";
	// Not known yet, perhaps: a start its host hasn't recorded reads so too. And where its sandbox isn't running, its
	// commands are in a memory that whatever lets go of it kills them with.
	if (kind === "not known" && (sandbox?.state !== "running" || at - command.startedAt < LOST_COMMAND_MS)) {
		return "leave";
	}
	if (sandbox === undefined) return "record";
	const stopping = sandbox.state === "stopping" || sandbox.state === "deleting";
	if (stopping && !(outcome.kind === "ended" && outcome.beforeStop === true)) return "leave";
	if (sandbox.memoryDropping !== undefined) return "leave";
	// It may have failed as its machine was reset, which the boot's publishing ends it for.
	if (kind === "call failed" && sandbox.state === "starting" && mayHaveRun(sandbox.booting)) return "leave";
	const { moving } = sandbox;
	if (moving !== undefined && moving.keepMemory !== true) {
		if (moving.from === "paused") return "leave";
		// Its source may not have stopped yet, so what that says is still the command's own end.
		const ownEnd = kind === "ended" && moving.phase === "stopping";
		if (moving.from === "running" && moving.phase !== "copying" && !ownEnd) return "leave";
	}
	return "record";
}
