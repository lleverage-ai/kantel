/**
 * Calls to hosts that outlast a dropped link. A host's connection goes now and then (its network, the object or replica
 * holding it moved), and the host is back within seconds with its sandboxes as they were. So the hub every caller uses
 * (`createReliableHub`) waits a little for a host that has just gone, and asks again what its link lost, by what the
 * call does (`replayOf`):
 *
 * - a call that never left is sent once the host is back, whatever it is;
 * - `again`: one that only reads, or that done twice is as done once, is asked again;
 * - `operation`: one that changes something carries an operation ID (`HOST_FEATURES.operations`), which its host carries
 *   out once and answers again. A host from before keeps none: a create, fork, start or resume is still asked again,
 *   as the host itself tells one already done (it has the sandbox, or runs it), and any other fails as it did;
 * - `once`: never asked again (the host's own update).
 *
 * What fails after a send that went unanswered says so (`HostCallError.unanswered`), as it does without this: whether it
 * was carried out isn't known. Nothing here is Node-only.
 */
import { isKantelError } from "@kantel/contracts";
import { HostCallError } from "./host-call-error.ts";
import type { HostHub } from "./hub.ts";
import { beforeSend, type CallOptions, UNKNOWN_OPERATION } from "./hub-calls.ts";
import {
	type FileOpenParams,
	OPEN_TIMEOUT_MS,
	type OpenedFile,
	type OpenOptions,
	type PortSink,
	type PortStream,
} from "./hub-streams.ts";
import {
	FILE_STREAM_FRAME_MAX_BYTES,
	FILE_STREAM_FRAMES_MAX,
	FILE_STREAM_WINDOW_BYTES,
	HostMethods,
	type HostSandbox,
} from "./protocol.ts";

/**
 * How long calls wait for a host whose link dropped, from when it did: past a host's first tries to connect again (1 to
 * 1.5 s after the drop, then 2 to 3 s after that), and no longer, so a host that is really gone holds up nobody.
 */
export const HOST_RETURN_WAIT_MS = 10_000;
/**
 * A host last seen this long before this process started is expected back as if its link had dropped then: it was
 * connected to the process this one replaced.
 */
const SEEN_BEFORE_START_MS = 2 * 60_000;
const POLL_MS = 50;
/** The longest between tries against a host still said to be connected that answers as gone. */
const MAX_PACE_MS = 1_000;
/** The most a host may send on a stream before it is open: a file's window, and the frame that fills it. */
const MAX_EARLY_BYTES = FILE_STREAM_WINDOW_BYTES + FILE_STREAM_FRAME_MAX_BYTES;
/** How many times one call may be sent and go unanswered: a link that drops under every try is given up on. */
const MAX_UNANSWERED = 4;

export type Replay = "again" | "operation" | "once";

/** Calls that read, or that done twice are as done once: each names the version, ID or offset it sets. */
const AGAIN: ReadonlySet<string> = new Set([
	HostMethods.get,
	HostMethods.list,
	HostMethods.delete,
	HostMethods.execGet,
	HostMethods.execKill,
	HostMethods.execOutput,
	HostMethods.fileRead,
	HostMethods.fileList,
	HostMethods.filePart,
	HostMethods.fileComplete,
	HostMethods.fileAbort,
	HostMethods.processes,
	HostMethods.snapshotList,
	HostMethods.snapshotDelete,
	HostMethods.snapshotTree,
	HostMethods.snapshotRead,
	HostMethods.hostImages,
	HostMethods.legacyPools,
	HostMethods.stickyDelete,
	HostMethods.secrets,
	HostMethods.env,
	HostMethods.signing,
	HostMethods.mountsRefresh,
	HostMethods.upgradeFreeze,
	HostMethods.upgradeThaw,
	HostMethods.upgradeSettle,
	HostMethods.diskFetch,
	HostMethods.templateDelete,
	HostMethods.sandboxExport,
	HostMethods.sandboxExportDelete,
	HostMethods.sandboxImport,
	HostMethods.sandboxImportCancel,
	HostMethods.sandboxMemory,
]);

const OPERATIONS: ReadonlySet<string> = new Set([
	HostMethods.create,
	HostMethods.fork,
	HostMethods.start,
	HostMethods.resume,
	HostMethods.stop,
	HostMethods.exec,
	HostMethods.fileWrite,
	HostMethods.fileDelete,
	HostMethods.fileExtract,
	HostMethods.snapshotSave,
	HostMethods.snapshotKeep,
	HostMethods.stickyCommit,
	HostMethods.upgrade,
	HostMethods.templateBuild,
	// Ordered by its revision only where it has one, so one without isn't sent twice to a host that keeps no operations.
	HostMethods.egress,
]);

/** What may be done with a call whose answer its link lost. */
export function replayOf(method: string): Replay {
	return AGAIN.has(method) ? "again" : OPERATIONS.has(method) ? "operation" : "once";
}

type Params = {
	readonly sandboxId?: string;
	readonly newId?: string;
	readonly reset?: boolean;
	readonly rebase?: boolean;
	readonly revision?: number;
};

/**
 * Whether an operation is asked again of a host that keeps none: a create or fork, which it refuses once it has the
 * sandbox; a start or resume, which it answers as it is once the sandbox runs, but not one that resets the machine or
 * moves its base, which would do it again; and an egress it orders by revision.
 */
function repeatable(method: string, params: Params): boolean {
	switch (method) {
		case HostMethods.create:
		case HostMethods.fork:
			return true;
		case HostMethods.start:
		case HostMethods.resume:
			return params.reset !== true && params.rebase !== true;
		case HostMethods.egress:
			return params.revision !== undefined;
		default:
			return false;
	}
}

export interface HostCallOptions extends CallOptions {
	/**
	 * Before the call is asked again after going unanswered: what its caller keeps of it is put right (a placement the
	 * host's hello called lost). False: it is no longer wanted, and is asked again only for what became of it.
	 */
	readonly onAskAgain?: () => Promise<boolean>;
	/**
	 * Right before each send, which it refuses by throwing: `waited` where the host may have said hello since the call was
	 * made, as what its caller read before then may no longer hold; `again` where it was sent before, and went unanswered.
	 */
	readonly onSend?: (waited: boolean, again: boolean) => Promise<void>;
	/** Sent now or never, and never asked again: a call that must not reach its host once its caller has let go of it. */
	readonly once?: true;
}

/** As `HostCallOptions.onSend`, before each try at opening a stream, and `CallOptions.sentFor`. */
export interface HostOpenOptions extends Pick<OpenOptions, "sentFor"> {
	readonly onSend?: HostCallOptions["onSend"];
}

/** What says whether a host is expected back. */
export interface HostSeen {
	readonly revoked: boolean;
	readonly lastSeenAt?: number;
}

export interface ReliableHub extends Omit<HostHub, "openPort" | "openFile"> {
	openPort(
		hostId: string,
		sandboxId: string,
		port: number,
		sink: PortSink,
		opening?: HostOpenOptions,
	): Promise<PortStream>;
	openFile(hostId: string, params: FileOpenParams, sink: PortSink, opening?: HostOpenOptions): Promise<OpenedFile>;
	call<T = unknown>(hostId: string, method: string, params: unknown, options?: HostCallOptions): Promise<T>;
	/** Whether a call to the host is worth making now: it is connected, or dropped moments ago and is expected back. */
	expected(hostId: string, seen: HostSeen): boolean;
	/** Whether the host is connected, waiting for one that is expected back. */
	reached(hostId: string): Promise<boolean>;
}

export interface ReliableHubOptions {
	/** Default `HOST_RETURN_WAIT_MS`; 0 waits for nothing and asks nothing again. */
	readonly waitMs?: number;
	/** What the registry has of a host. */
	readonly host: (hostId: string) => Promise<HostSeen | undefined>;
	readonly now: () => number;
	readonly callTimeoutMs: number;
	/** Ends every wait (the service closing). */
	readonly closing: AbortSignal;
}

export function createReliableHub(
	hub: HostHub,
	options: ReliableHubOptions,
): { readonly hub: ReliableHub; dropped(hostId: string): void; welcomed(hostId: string): void } {
	const waitMs = options.waitMs ?? HOST_RETURN_WAIT_MS;
	const { now, closing } = options;
	const startedAt = now();
	/** When each host's link here dropped, until it is back. */
	const drops = new Map<string, number>();
	/** One wait per host, whoever waits; `wake` has it look again at once. */
	const waits = new Map<string, { readonly back: Promise<boolean>; wake: () => void }>();

	/** Until when the host is expected back. */
	const until = (hostId: string, seen: HostSeen): number => {
		if (waitMs <= 0 || seen.revoked) return 0;
		const dropped = drops.get(hostId);
		if (dropped !== undefined) return dropped + waitMs;
		// Never connected here: to the process before this one, or to another replica, as last recorded.
		const last = seen.lastSeenAt;
		if (last === undefined) return 0;
		return Math.max(last, last >= startedAt - SEEN_BEFORE_START_MS ? startedAt : 0) + waitMs;
	};

	const returned = (hostId: string): Promise<boolean> => {
		const known = waits.get(hostId);
		if (known !== undefined) return known.back;
		const wait: { back: Promise<boolean>; wake: () => void } = { back: Promise.resolve(false), wake: () => undefined };
		wait.back = (async () => {
			const seen = await options.host(hostId).catch(() => undefined);
			if (seen === undefined) return hub.connected(hostId);
			const began = Date.now();
			const end = until(hostId, seen);
			while (!hub.connected(hostId)) {
				// By the service's clock, and by the machine's, which no test holds still.
				if (closing.aborted || now() >= end || Date.now() - began >= waitMs) return false;
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, POLL_MS);
					wait.wake = () => {
						clearTimeout(timer);
						resolve();
					};
				});
			}
			return true;
		})().finally(() => waits.delete(hostId));
		waits.set(hostId, wait);
		return wait.back;
	};

	/** `returned`, but no longer than `ms`, nor once `signal` aborts. */
	const reached = async (hostId: string, signal?: AbortSignal, ms = waitMs): Promise<boolean> => {
		if (hub.connected(hostId)) return true;
		if (waitMs <= 0 || ms <= 0 || signal?.aborted) return false;
		let stop: () => void = () => undefined;
		const stopped = new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => stop(), ms);
			stop = () => {
				clearTimeout(timer);
				resolve(false);
			};
			signal?.addEventListener("abort", stop, { once: true });
		});
		return Promise.race([returned(hostId), stopped]).finally(() => {
			stop();
			signal?.removeEventListener("abort", stop);
		});
	};

	/**
	 * Waits between one call's or opening's tries. A try that found its host gone says more than `connected`, which for a
	 * host another replica holds is as that replica was last read: while it still says connected, the next try is paced,
	 * and given up on once the host has been gone for the wait.
	 */
	const between = (hostId: string, deadline: number, signal?: AbortSignal) => {
		let goneAt: number | undefined;
		let pace = POLL_MS;
		return async (reachedIt: boolean): Promise<boolean> => {
			if (goneAt === undefined || reachedIt) {
				goneAt = Date.now();
				pace = POLL_MS;
			}
			const end = Math.min(deadline, goneAt + waitMs);
			if (hub.connected(hostId)) {
				await new Promise<void>((resolve) => {
					const done = () => {
						clearTimeout(timer);
						signal?.removeEventListener("abort", done);
						resolve();
					};
					const timer = setTimeout(done, Math.max(0, Math.min(pace, end - Date.now())));
					signal?.addEventListener("abort", done, { once: true });
				});
				pace = Math.min(pace * 2, MAX_PACE_MS);
			}
			if (Date.now() >= end || signal?.aborted || closing.aborted) return false;
			return reached(hostId, signal, end - Date.now());
		};
	};

	/** What `work` answers; undefined once it fails, the deadline passes or `signal` aborts, whichever is first. */
	const within = <A>(work: Promise<A>, deadline: number, signal?: AbortSignal): Promise<A | undefined> =>
		new Promise((resolve) => {
			const settle = (value?: A) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", stop);
				resolve(value);
			};
			const stop = () => settle();
			const timer = setTimeout(stop, Math.max(0, deadline - Date.now()));
			signal?.addEventListener("abort", stop, { once: true });
			if (signal?.aborted) stop();
			work.then(settle, stop);
		});

	/**
	 * A call's or an opening's time limit and its caller's wait, as one signal: whatever is waited for on its behalf, here
	 * or in what sends it, ends with that. `of` holds even for what doesn't: it lets go of `work` once the signal aborts,
	 * the turn after, in which whatever does end with it says whether it had been sent (if nothing does, it may have been).
	 */
	const limited = (what: string, limit: number, caller?: AbortSignal) => {
		const ending = new AbortController();
		const { signal } = ending;
		const stop = () => ending.abort();
		const timer = setTimeout(stop, limit);
		caller?.addEventListener("abort", stop, { once: true });
		if (caller?.aborted) stop();
		const over = (unanswered: boolean) => {
			const message = `${what} ${caller?.aborted ? "was aborted" : `took longer than ${limit} ms`}`;
			return new HostCallError({ code: "timeout", message, ...(unanswered ? { unanswered } : {}) });
		};
		return {
			signal,
			over,
			of: <A>(work: Promise<A>): Promise<A> =>
				new Promise((resolve, reject) => {
					const letGo = () => setTimeout(() => reject(over(true)), 0);
					signal.addEventListener("abort", letGo, { once: true });
					if (signal.aborted) letGo();
					work
						.then(resolve, (error: unknown) => {
							// Said alike whoever noticed first, the timer here or one of what sent it.
							const ended = signal.aborted && error instanceof HostCallError && error.code === "timeout";
							reject(ended ? over(error.unanswered) : error);
						})
						.finally(() => signal.removeEventListener("abort", letGo));
				}),
			done() {
				clearTimeout(timer);
				caller?.removeEventListener("abort", stop);
			},
		};
	};

	const isGone = (error: unknown): error is HostCallError => error instanceof HostCallError && error.disconnected;

	const call = async <T>(
		hostId: string,
		method: string,
		params: unknown,
		{ onAskAgain, onSend, once, ...callOptions }: HostCallOptions = {},
	): Promise<T> => {
		if (waitMs <= 0 || once === true) {
			if (onSend !== undefined) await beforeSend(onSend(false, false), callOptions.signal);
			return hub.call<T>(hostId, method, params, callOptions);
		}
		const replay = replayOf(method);
		const operationId = replay === "operation" ? `op_${crypto.randomUUID()}` : undefined;
		const named = (params ?? {}) as Params;
		// One time limit for all of it: the waits, every send, and what is asked of a host about a send it lost.
		const limit = callOptions.timeoutMs ?? options.callTimeoutMs;
		const deadline = Date.now() + limit;
		const ends = limited(method, limit, callOptions.signal);
		const { signal } = ends;
		const again = between(hostId, deadline, signal);
		/** The first send that went unanswered: what the call fails with if nothing better is learnt of it. */
		let lost: HostCallError | undefined;
		let run: string | undefined;
		let waited = false;
		try {
			if (!hub.connected(hostId)) {
				waited = true;
				// Not back: the hub says why, not connected or aborted.
				await reached(hostId, signal, limit);
			}
			for (let unanswered = 0; ; ) {
				if (lost !== undefined) {
					// A failure here says nothing of the call, which the host may be carrying out.
					const wanted = onAskAgain === undefined ? true : await within(onAskAgain(), deadline, signal);
					if (wanted === undefined || (!wanted && run === undefined)) throw lost;
				}
				if (onSend !== undefined) {
					await beforeSend(onSend(waited, lost !== undefined), signal).catch((error: unknown) => {
						throw lost ?? (signal.aborted ? ends.over(false) : error);
					});
				}
				waited = true;
				const left = deadline - Date.now();
				if (left <= 0 || signal.aborted) throw lost ?? ends.over(false);
				try {
					return await ends.of(
						hub.call<T>(hostId, method, params, {
							...callOptions,
							signal,
							timeoutMs: left,
							...(operationId === undefined ? {} : { operationId }),
							...(run === undefined ? {} : { run }),
						}),
					);
				} catch (error) {
					// Refused by the gateway with the host's link (`CallOptions.sentFor`): this send never left, and the one before may
					// have been done.
					if (isKantelError(error)) throw lost ?? error;
					if (!(error instanceof HostCallError)) throw error;
					if (lost !== undefined && !error.disconnected) {
						// The host can't say what came of it, or the wait ended before it was asked: unknown, as it was.
						if (error.code === UNKNOWN_OPERATION || (signal.aborted && !error.unanswered)) throw lost;
						// A host back as a version that can't do it says nothing of the one that was sent it.
						if (error.code === "unsupported") throw lost;
						// A replica that took no part in it (one from before operations) refuses before it reaches the host.
						if (error.code === "unavailable" && run !== undefined && !error.unanswered) throw lost;
						if (method === HostMethods.snapshotDelete && error.code === "not_found") return {} as T;
						// A create or fork a host that keeps no operations had made already: what it has is the answer.
						if (run === undefined && error.code === "conflict") {
							const id =
								method === HostMethods.create ? named.sandboxId : method === HostMethods.fork ? named.newId : undefined;
							if (id !== undefined) {
								const made = await call<HostSandbox>(
									hostId,
									HostMethods.get,
									{ sandboxId: id },
									{ timeoutMs: Math.max(0, deadline - Date.now()), signal },
								).catch(() => undefined);
								if (made?.state === "running") return made as T;
								throw lost;
							}
						}
					}
					if (!error.disconnected) throw error;
					if (error.unanswered) {
						unanswered += 1;
						lost ??= error;
						run ??= error.run;
						const may =
							replay === "again" || run !== undefined || (operationId !== undefined && repeatable(method, named));
						if (!may || unanswered >= MAX_UNANSWERED || signal.aborted) throw lost;
					}
					if (!(await again(error.unanswered))) throw lost ?? error;
				}
			}
		} finally {
			ends.done();
		}
	};

	/**
	 * Opens a stream, again while its link drops as it opens: nothing has passed on it. What the host sends, or an end,
	 * before it is open waits for it, so a try that fails never ends the caller's sink. A host sends no more than a file's
	 * window by then, so one that does has the opening refused and the stream dropped, rather than fill the memory here.
	 */
	const open = async <S>(
		hostId: string,
		sink: PortSink,
		{ onSend, sentFor }: HostOpenOptions,
		attempt: (sink: PortSink, opening: OpenOptions) => Promise<S>,
		close: (opened: S) => void,
	): Promise<S> => {
		const deadline = Date.now() + OPEN_TIMEOUT_MS;
		const ends = limited("Opening the stream", OPEN_TIMEOUT_MS);
		const { signal } = ends;
		const again = between(hostId, deadline, signal);
		let waited = !hub.connected(hostId);
		try {
			await reached(hostId, signal, OPEN_TIMEOUT_MS);
			for (let unanswered = 0; ; waited = true) {
				if (onSend !== undefined) {
					await beforeSend(onSend(waited, unanswered > 0), signal).catch((error: unknown) => {
						throw signal.aborted ? ends.over(false) : error;
					});
				}
				const left = deadline - Date.now();
				if (left <= 0 || signal.aborted) throw ends.over(false);
				let early: ((sink: PortSink) => void)[] | undefined = [];
				let bytes = 0;
				let refuse: (error: HostCallError) => void = () => undefined;
				let refused = false;
				const tooMuch = new Promise<never>((_, reject) => {
					refuse = reject;
				});
				let frames = 0;
				const pass = (size: number | undefined, deliver: (sink: PortSink) => void) => {
					// Dropped: a sink never throws at whoever delivers to it, which may be a socket's callback.
					if (refused) return;
					if (early === undefined) return deliver(sink);
					if (size !== undefined) frames += 1;
					bytes += size ?? 0;
					if ((size ?? 0) > FILE_STREAM_FRAME_MAX_BYTES || bytes > MAX_EARLY_BYTES || frames > FILE_STREAM_FRAMES_MAX) {
						early = [];
						refused = true;
						refuse(
							new HostCallError({ code: "unavailable", message: "The host sent too much before the stream opened" }),
						);
						return;
					}
					early.push(deliver);
				};
				const opening = attempt(
					{
						...sink,
						data: (data) => pass(data.byteLength, (to) => to.data(data)),
						end: (reason) => pass(undefined, (to) => to.end(reason)),
					},
					{ timeoutMs: left, signal, ...(sentFor === undefined ? {} : { sentFor }) },
				);
				try {
					const opened = await Promise.race([ends.of(opening), tooMuch]);
					const waiting = early;
					early = undefined;
					for (const deliver of waiting) deliver(sink);
					return opened;
				} catch (error) {
					// Given up on while it was still opening: closed if it opens yet, and nothing more of it is passed on.
					if (refused || signal.aborted) {
						refused = true;
						void opening.then(close, () => undefined);
					}
					if (!isGone(error)) throw error;
					if (error.unanswered) unanswered += 1;
					if (unanswered >= MAX_UNANSWERED || !(await again(error.unanswered))) throw error;
				}
			}
		} finally {
			ends.done();
		}
	};

	return {
		hub: {
			...hub,
			call,
			reached: (hostId) => reached(hostId),
			expected: (hostId, seen) => hub.connected(hostId) || now() < until(hostId, seen),
			openPort: (hostId, sandboxId, port, sink, how = {}) =>
				open<PortStream>(
					hostId,
					sink,
					how,
					(each, opening) => hub.openPort(hostId, sandboxId, port, each, opening),
					(opened) => opened.close(),
				),
			openFile: (hostId, params, sink, how = {}) =>
				open<OpenedFile>(
					hostId,
					sink,
					how,
					(each, opening) => hub.openFile(hostId, params, each, opening),
					(opened) => opened.stream.close(),
				),
		},
		dropped(hostId) {
			drops.set(hostId, now());
		},
		welcomed(hostId) {
			drops.delete(hostId);
			waits.get(hostId)?.wake();
		},
	};
}
