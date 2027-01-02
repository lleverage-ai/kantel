/**
 * What became of a create, a boot or a stop that failed or was never answered: how its error says it, and how a lost one
 * is settled.
 */
import { KantelError } from "@kantel/contracts";
import type { Placement } from "./lifecycle.ts";

/** What a backend's create whose outcome isn't known was refused with (`createOutcomeUnknown`). */
const unknownCreates = new WeakSet<KantelError>();

/**
 * A create whose outcome isn't known: its host was sent it and never answered (its connection dropped, or the call
 * timed out), so it may have made the machine. Marks `error` and answers it. Neither made nor failed: the caller keeps
 * the sandbox `starting` until `BackendSettling.create` says which, from what the host reports.
 */
export function createOutcomeUnknown(error: KantelError): KantelError {
	unknownCreates.add(error);
	return error;
}

/** Whether `error` is `createOutcomeUnknown`'s. */
export function isCreateOutcomeUnknown(error: unknown): boolean {
	return error instanceof KantelError && unknownCreates.has(error);
}

/**
 * A create's outcome as `BackendSettling.create` answers it, from what its host reported since its answer was lost: made and
 * running (its placement); made and ended since (its placement, and the host's word on why); not made (`lost`, why);
 * `pending` while the host hasn't said; `unplaced` where no host was given this attempt, which its gateway may be about to
 * do. `reportedAt` is when its host's report was taken.
 */
export type CreateOutcome =
	| { readonly state: "running"; readonly placement: Placement; readonly reportedAt: number }
	| { readonly state: "ended"; readonly placement: Placement; readonly reason: string; readonly reportedAt: number }
	| { readonly state: "lost"; readonly reason: string; readonly reportedAt: number }
	| { readonly state: "unplaced" }
	| { readonly state: "pending" };

/** What is known of the gateway making a create or fork (`BackendSettling.create`). */
export interface CreateGateway {
	/** When it last said it was at it. */
	readonly lastAt: number;
	/** Whether it has gone quiet since, so a host that hasn't said is asked: nothing more is on its way there. */
	readonly gone: boolean;
}

/**
 * What a backend's start, resume or recovery whose outcome isn't known was refused with (`startOutcomeUnknown`), and
 * whether it is known all the same that its machine was booted from its disk.
 */
const unknownStarts = new WeakMap<KantelError, boolean>();

/**
 * A start, resume or recovery whose outcome isn't known: its host was sent it and never answered (its connection
 * dropped, or the call timed out), so it may have booted the machine, and may have let go of the memory it was paused
 * with. Marks `error` and answers it. Neither booted nor failed: the caller keeps the sandbox `starting` until
 * `BackendSettling.start` says which, from what the host has. One its host did answer, whose placement couldn't be read
 * since, is settled so too: `bootedCold` is what that answer said of its memory, as `Placement.bootedCold`.
 */
export function startOutcomeUnknown(error: KantelError, bootedCold = false): KantelError {
	unknownStarts.set(error, bootedCold);
	return error;
}

/** Whether `error` is `startOutcomeUnknown`'s. */
export function isStartOutcomeUnknown(error: unknown): boolean {
	return error instanceof KantelError && unknownStarts.has(error);
}

/** Whether `error` is `startOutcomeUnknown`'s of a machine known to have been booted from its disk. */
export function isStartedCold(error: unknown): boolean {
	return error instanceof KantelError && unknownStarts.get(error) === true;
}

/**
 * What became of a start, resume or recovery whose gateway went quiet (its publish failed, its answer was lost, or the
 * gateway itself went), as `BackendSettling.start` answers it from what its host has now: its machine running (its placement);
 * not running (`stopped`, or `error` there), with whether the host still holds the memory it was paused with (`memory`:
 * `held` where the host has checked its memory image is there to resume, so a stopped one is paused there still;
 * `gone` where it has none; `unknown` where the host can't say, so neither is assumed) and the host's word on why;
 * `pending` while the host is still at it (starting or stopping it).
 */
export type StartOutcome =
	| { readonly state: "running"; readonly placement: Placement }
	| {
			readonly state: "ended";
			readonly hostState: "stopped" | "error";
			readonly memory: "held" | "gone" | "unknown";
			readonly reason: string;
	  }
	| { readonly state: "pending" };

/** What became of a create or a boot whose answer, or whose gateway, was lost: what its host says, never guessed. */
export interface BackendSettling {
	/**
	 * The outcome of create (or fork) attempt `attempt` (`SandboxSpec.attempt`), from what its host has reported since
	 * about that attempt (its hello's sandboxes once it reconnects, or an event), never from word on another. `lost` only
	 * from what was said after `gateway.lastAt`, and only once nothing the gateway asked before then can still make it.
	 * Rejects while the host it is on can't be asked.
	 */
	create(sandboxId: string, attempt: number, gateway: CreateGateway): Promise<CreateOutcome>;
	/**
	 * What became of a placed sandbox's start, resume or recovery, from what its host says of the machine now
	 * (`sandbox.get`). Rejects while its host can't be asked (away, or not answering).
	 */
	start(sandboxId: string): Promise<StartOutcome>;
}

/** What a backend's boot that failed after letting go of the sandbox's memory was refused with (`bootDroppedMemory`). */
const memoryDroppedBoots = new WeakSet<KantelError>();

/**
 * A start or resume that failed after its backend let go of the memory the sandbox was paused with (a host's rebase
 * clears it before it boots, and a machine that wrote on its disks has left it behind). Marks `error` and answers it. Its
 * commands, which ran in that memory, end with it, as after a boot that published.
 */
export function bootDroppedMemory(error: KantelError): KantelError {
	memoryDroppedBoots.add(error);
	return error;
}

/** Whether `error` is `bootDroppedMemory`'s. */
export function isBootDroppedMemory(error: unknown): boolean {
	return error instanceof KantelError && memoryDroppedBoots.has(error);
}

/** What the stops that failed with their machine down left (`stopLeft`). */
const leftByStops = new WeakMap<KantelError, "stopped" | "paused">();

/**
 * A stop that failed once its machine was down (its snapshot couldn't be saved, say), as its backend says: `stopped`, or
 * `paused` where its memory is kept to resume. Marks `error` and answers it. The sandbox is recorded as what it left, not
 * in `error`, which says nothing of its machine.
 */
export function stopLeft(error: KantelError, left: "stopped" | "paused"): KantelError {
	leftByStops.set(error, left);
	return error;
}

/** What a failed stop left, as `stopLeft` marked it: undefined where its machine may still run. */
export function leftByStop(error: unknown): "stopped" | "paused" | undefined {
	return error instanceof KantelError ? leftByStops.get(error) : undefined;
}

/** What the calls about a sandbox its host no longer has were refused with (`goneFromHost`). */
const goneErrors = new WeakSet<KantelError>();

/**
 * A call about a sandbox whose host last said that it has nothing of it, refused before the host is sent any of what is
 * the sandbox's. It is `not_found`, as the host's own answer would be. Once the host says it has it, calls go there again.
 */
export function goneFromHost(): KantelError {
	const error = new KantelError("not_found", "The sandbox's host no longer has it");
	goneErrors.add(error);
	return error;
}

/** Whether `error` is `goneFromHost`'s. */
export function isGoneFromHost(error: unknown): boolean {
	return error instanceof KantelError && goneErrors.has(error);
}
