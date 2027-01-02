/**
 * Calls sent to hosts: each given an ID, waited for on its connection, and settled once, by its answer, its timeout or
 * its caller's signal, or by its connection's end (`hub-connections.ts`).
 */
import { HostCallError } from "./host-call-error.ts";
import { type Connection, send } from "./hub-connections.ts";
import type { HostEvent } from "./protocol.ts";
import type { SentFor } from "./send-rules.ts";

/**
 * What `work` answers, unless `signal` aborts first: for a wait before a call is sent (finding the replica that holds its
 * host, signing it), so one whose caller has gone or whose time is up by then never is.
 */
export function beforeSend<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (signal === undefined) return work;
	return new Promise((resolve, reject) => {
		const stop = () => reject(new HostCallError({ code: "timeout", message: "The call ended before it was sent" }));
		if (signal.aborted) return stop();
		signal.addEventListener("abort", stop, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
	});
}

export interface CallOptions {
	/** Default `HostHubOptions.callTimeoutMs`. */
	readonly timeoutMs?: number;
	/** Progress the host sends on the call (a streamed command's output). */
	readonly onEvent?: (event: HostEvent) => void;
	/**
	 * Told as the host's answer comes, or its error, before anything that waits for it goes on: which of all the frames
	 * from hosts it was (`HostHubOptions.onEvent`). Never where another gateway has the host.
	 */
	readonly onAnswer?: (frame: number) => void;
	/**
	 * Ends the wait for the answer, which is then dropped; the host is told nothing. What stops a command is its own call,
	 * `sandbox.exec.kill` (`HOST_FEATURES.execControl`).
	 */
	readonly signal?: AbortSignal;
	/** Names a call that changes something, so its host carries it out once (`HOST_FEATURES.operations`). */
	readonly operationId?: string;
	/**
	 * With `operationId`, for a call asked again: the run of the host it was first sent to (`HostCallError.run`). It is
	 * sent only to that run, and is `unknown_operation` on any other, which can't say what came of it.
	 */
	readonly run?: string;
	/**
	 * What must still hold of the sandbox it is for. Judged where another gateway has the host's link, by that one and as
	 * it sends the call: it refuses with the `KantelError` its caller would have had here. For a host of its own, the
	 * gateway asked has judged it already (`HostCallOptions.onSend`).
	 */
	readonly sentFor?: SentFor;
	/**
	 * Told by another gateway that has the host's link, before the answer goes on: that one has seen to recording what the
	 * answer says of its sandbox (`stated-calls.ts`). Never told by a gateway from before that.
	 */
	readonly onRecorded?: () => void;
}

/** What an operation its host can't speak for is answered with (`HostErrorCode`). */
export const UNKNOWN_OPERATION = "unknown_operation";

export const DEFAULT_CALL_TIMEOUT_MS = 120_000;

export interface HubCallsOptions {
	/** Default 120 s: a cold boot and a template build are slow. */
	readonly callTimeoutMs?: number;
	/** Called when a host RPC settles (answer, error, timeout or disconnect), with its duration in ms and method name. */
	readonly onCallDone?: (durationMs: number, method: string) => void;
}

export interface HubCalls {
	/** Sends a call on `connection`, whether or not it is connected yet (`onFence`'s calls are, before it is). */
	callOn<T>(connection: Connection, method: string, params: unknown, callOptions?: CallOptions): Promise<T>;
}

export function createHubCalls(options: HubCallsOptions): HubCalls {
	let nextCall = 0;
	const callTimeout = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;

	const callOn = <T>(connection: Connection, method: string, params: unknown, callOptions: CallOptions = {}) => {
		const onCallDone = options.onCallDone;
		const started = onCallDone === undefined ? 0 : performance.now();
		const pendingCall = new Promise<T>((resolve, reject) => {
			if (connection.closed) {
				reject(
					new HostCallError(
						{ code: "unavailable", message: `Host ${connection.hostId} is not connected` },
						{ disconnected: true },
					),
				);
				return;
			}
			// Aborted before it was sent: never sent (its abort event has been and gone).
			if (callOptions.signal?.aborted === true) {
				reject(new HostCallError({ code: "timeout", message: `${method} was aborted` }));
				return;
			}
			const { operationId, run } = callOptions;
			if (run !== undefined && run !== connection.run) {
				const message = `Host ${connection.hostId} restarted before it answered ${method}`;
				reject(new HostCallError({ code: UNKNOWN_OPERATION, message, unanswered: true }));
				return;
			}
			nextCall += 1;
			const id = `c${nextCall}`;
			const timeoutMs = callOptions.timeoutMs ?? callTimeout;
			const signal = callOptions.signal;
			const onAbort = () => {
				if (!connection.pending.delete(id)) return;
				clearTimeout(timer);
				reject(new HostCallError({ code: "timeout", message: `${method} was aborted`, unanswered: true }));
			};
			// However it settles, its listener goes: a signal shared by many calls (a detached command's every poll)
			// would otherwise keep one per call, and the connection each closes over.
			const settled =
				<A>(settle: (value: A) => void) =>
				(value: A) => {
					signal?.removeEventListener("abort", onAbort);
					settle(value);
				};
			const timer = setTimeout(() => {
				connection.pending.delete(id);
				settled(reject)(
					new HostCallError({
						code: "timeout",
						message: `${method} took longer than ${timeoutMs} ms`,
						unanswered: true,
					}),
				);
			}, timeoutMs);
			connection.pending.set(id, {
				resolve: settled(resolve as (value: unknown) => void),
				reject: settled(reject),
				timer,
				operation: operationId !== undefined,
				...(callOptions.onEvent === undefined ? {} : { onEvent: callOptions.onEvent }),
				...(callOptions.onAnswer === undefined ? {} : { onAnswer: callOptions.onAnswer }),
			});
			signal?.addEventListener("abort", onAbort, { once: true });
			send(connection, {
				type: "call",
				id,
				method,
				params,
				...(operationId === undefined ? {} : { operationId, ...(run === undefined ? {} : { run }) }),
			});
		});
		if (onCallDone === undefined) return pendingCall;
		return pendingCall.finally(() => {
			try {
				onCallDone(performance.now() - started, method);
			} catch {
				// Timing hook errors must never alter a host call's outcome.
			}
		});
	};

	return { callOn };
}
