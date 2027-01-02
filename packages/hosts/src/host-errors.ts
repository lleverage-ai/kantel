/**
 * Hosts' errors as Kantel's, and what is known of a call that failed beyond its code: whether its host answered it, was
 * there at all, or let go of the sandbox's memory.
 */
import { fileThere } from "@kantel/compute";
import { KantelError, placementError } from "@kantel/contracts";
import { HostCallError } from "./host-call-error.ts";

/** Refusals of a create because its sandbox is placed already, before anything was asked of a host (`refusedTaken`). */
export const takenErrors = new WeakSet<object>();

/** Whether a create was refused because its sandbox is placed already. */
export function refusedTaken(error: unknown): boolean {
	return error instanceof Object && takenErrors.has(error);
}

/** Kantel's errors for host calls that were sent and never answered (`HostCallError.unanswered`). */
export const unansweredErrors = new WeakSet<object>();

/**
 * Whether `error` is a host call that was sent and never answered: its link dropped, it timed out or was aborted, or the
 * replica holding the host lost it. The host may have carried it out, so nothing it would have changed is undone.
 */
export function unanswered(error: unknown): boolean {
	return typeof error === "object" && error !== null && unansweredErrors.has(error);
}

/**
 * A failure of this gateway's own (its store's, say) once a host had answered: the host's answer isn't undone by it, so
 * it is settled from what the host has, as one never answered is (`unanswered`).
 */
export function answerLost(error: unknown): KantelError {
	const why = error instanceof Error ? error.message : String(error);
	const lost = new KantelError("unavailable", `Its host answered, but that couldn't be recorded (${why})`);
	unansweredErrors.add(lost);
	return lost;
}

/** Kantel's errors for host calls whose host wasn't there to answer (`HostCallError.disconnected`). */
const awayErrors = new WeakSet<object>();

/**
 * Whether `error` is a host call whose host wasn't there, as this replica saw it: not connected, or gone while the call
 * waited. A peer replica's relay of the call doesn't carry it.
 */
export function hostWasAway(error: unknown): boolean {
	return typeof error === "object" && error !== null && awayErrors.has(error);
}

/** Kantel's errors for commands whose host said their sandbox was stopped keeping its memory as they ran. */
const suspendedErrors = new WeakSet<object>();

/**
 * Whether `error` is a host's answer that a command's call broke as its sandbox was stopped keeping its memory (a pause,
 * or a move to another host that keeps it): the command carries on in that memory (`HostErrorCode` `suspended`). It is
 * `unavailable` as Kantel's error, as it is to a control plane from before.
 */
export function suspendedOnHost(error: unknown): boolean {
	return typeof error === "object" && error !== null && suspendedErrors.has(error);
}

/** Kantel's errors for boots whose host said it let go of the sandbox's memory before they failed. */
const memoryDroppedErrors = new WeakSet<object>();

/**
 * Whether `error` is a host's answer that a failed start or resume let go of the memory the sandbox was stopped with
 * (`HostError.memoryDropped`, `HOST_FEATURES.startMemoryDropped`).
 */
export function memoryDroppedOnHost(error: unknown): boolean {
	return typeof error === "object" && error !== null && memoryDroppedErrors.has(error);
}

/** What the hosts that Kantel's errors for failed stops came from said they left (`HostError.left`). */
const leftErrors = new WeakMap<object, "stopped" | "paused">();

/** What a host said its failed stop left, its machine down: undefined where it may still run, or the host didn't say. */
export function leftOnHost(error: unknown): "stopped" | "paused" | undefined {
	return typeof error === "object" && error !== null ? leftErrors.get(error) : undefined;
}

/** A host's error as Kantel's: the codes line up where they can. */
export function kantelErrorFromHost(error: unknown): unknown {
	if (!(error instanceof HostCallError)) return error;
	const mapped = kantelCodeError(error);
	if (error.unanswered) unansweredErrors.add(mapped);
	if (error.disconnected) awayErrors.add(mapped);
	if (error.code === "suspended") suspendedErrors.add(mapped);
	if (error.memoryDropped) memoryDroppedErrors.add(mapped);
	if (error.left !== undefined) leftErrors.set(mapped, error.left);
	return mapped;
}

function kantelCodeError(error: HostCallError): KantelError {
	if (error.code === "exists") return fileThere(error.message);
	const code =
		error.code === "not_found" || error.code === "invalid" || error.code === "conflict"
			? error.code
			: error.code === "capacity"
				? "exhausted"
				: error.code === "unsupported"
					? "not_supported"
					: "unavailable";
	return code === "exhausted"
		? placementError(code, "insufficient_capacity", error.message)
		: new KantelError(code, error.message);
}
