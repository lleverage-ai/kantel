/** What a call to a host fails with, and a host's own error made safe to throw as one. */
import { isObject } from "./is-object.ts";
import type { HostError } from "./protocol.ts";

/** A call the host answered with an error, or that never got an answer. */
export class HostCallError extends Error {
	readonly code: string;
	/**
	 * The host wasn't there to answer: not connected, or gone while the call waited. A host's own refusal or failure,
	 * and a timeout, isn't this.
	 */
	readonly disconnected: boolean;
	/**
	 * Sent, and never answered: whether the host carried it out is unknown (`HostError.unanswered`). A call that never
	 * left (not connected) is `disconnected` only; one whose host went while it waited is both.
	 */
	readonly unanswered: boolean;
	/** The host said its failed boot let go of the sandbox's memory (`HostError.memoryDropped`). */
	readonly memoryDropped: boolean;
	/** What the host said its failed stop left, its machine down (`HostError.left`). */
	readonly left?: HostError["left"];
	/** The host said it hasn't the snapshot asked for (`HostError.noSnapshot`). */
	readonly noSnapshot: boolean;
	/**
	 * For an operation (`CallOptions.operationId`) whose link dropped: the run of the host it was sent to, which can be
	 * asked again what came of it. Absent from a host that keeps no operations.
	 */
	readonly run?: string;
	constructor(error: HostError, how: { readonly disconnected?: boolean; readonly run?: string } = {}) {
		super(error.message);
		this.name = "HostCallError";
		this.code = error.code;
		this.disconnected = how.disconnected === true;
		this.unanswered = error.unanswered === true;
		this.memoryDropped = error.memoryDropped === true;
		if (error.left !== undefined) this.left = error.left;
		this.noSnapshot = error.noSnapshot === true;
		if (how.run !== undefined) this.run = how.run;
	}
}

/** A host error as it came, made safe to throw: its code and message strings, or plain ones in their place. */
export function hostError(error: unknown): HostError {
	if (!isObject(error)) return { code: "internal", message: `The host's call failed: ${typeof error}` };
	const { code, message, memoryDropped, left, noSnapshot } = error as { readonly [key in keyof HostError]?: unknown };
	return {
		code: typeof code === "string" ? code : "internal",
		message: typeof message === "string" ? message : "The host's call failed",
		...(memoryDropped === true ? { memoryDropped: true } : {}),
		...(left === "stopped" || left === "paused" ? { left } : {}),
		...(noSnapshot === true ? { noSnapshot: true } : {}),
	};
}
