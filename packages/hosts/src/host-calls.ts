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
import {
	type CallOptions,
	HostCallError,
	type HostHub,
	type OpenedFile,
	type PortSink,
	type PortStream,
	UNKNOWN_OPERATION,
} from "./hub.ts";
import { HostMethods, type HostSandbox } from "./protocol.ts";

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
}

/** What says whether a host is expected back. */
export interface HostSeen {
	readonly revoked: boolean;
	readonly lastSeenAt?: number;
}

export interface ReliableHub extends HostHub {
	call<T = unknown>(hostId: string, method: string, params: unknown, options?: HostCallOptions): Promise<T>;
	/** Whether a call to the host is worth making now: it is connected, or dropped moments ago and is expected back. */
	expected(hostId: string, seen: HostSeen): boolean;
	/** Whether the host is connected, waiting for one that is expected back. */
	reached(hostId: string, signal?: AbortSignal): Promise<boolean>;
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
		const wait = { wake: () => undefined as void, back: Promise.resolve(false) };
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

	const reached = async (hostId: string, signal?: AbortSignal): Promise<boolean> => {
		if (hub.connected(hostId)) return true;
		if (waitMs <= 0 || signal?.aborted) return false;
		if (signal === undefined) return returned(hostId);
		let stop: () => void = () => undefined;
		const aborted = new Promise<boolean>((resolve) => {
			stop = () => resolve(false);
			signal.addEventListener("abort", stop, { once: true });
		});
		return Promise.race([returned(hostId), aborted]).finally(() => signal.removeEventListener("abort", stop));
	};

	const isGone = (error: unknown): error is HostCallError => error instanceof HostCallError && error.disconnected;

	const call = async <T>(
		hostId: string,
		method: string,
		params: unknown,
		{ onAskAgain, ...callOptions }: HostCallOptions = {},
	): Promise<T> => {
		if (waitMs <= 0) return hub.call<T>(hostId, method, params, callOptions);
		const replay = replayOf(method);
		const operationId = replay === "operation" ? `op_${crypto.randomUUID()}` : undefined;
		const named = (params ?? {}) as Params;
		const { signal } = callOptions;
		const began = Date.now();
		const limit = callOptions.timeoutMs ?? options.callTimeoutMs;
		/** The first send that went unanswered: what the call fails with if nothing better is learnt of it. */
		let lost: HostCallError | undefined;
		let run: string | undefined;
		for (let unanswered = 0; ; ) {
			if (!hub.connected(hostId) && !(await reached(hostId, signal))) {
				if (lost !== undefined) throw lost;
				// The hub says why: not connected, or aborted.
			}
			if (lost !== undefined) {
				const wanted = (await onAskAgain?.()) ?? true;
				if (!wanted && run === undefined) throw lost;
			}
			try {
				return await hub.call<T>(hostId, method, params, {
					...callOptions,
					...(lost === undefined ? {} : { timeoutMs: Math.max(1, limit - (Date.now() - began)) }),
					...(operationId === undefined ? {} : { operationId }),
					...(run === undefined ? {} : { run }),
				});
			} catch (error) {
				if (!(error instanceof HostCallError)) throw error;
				if (lost !== undefined && !error.disconnected) {
					// The host can't say what came of it, or the wait ended before it was asked: unknown, as it was.
					if (error.code === UNKNOWN_OPERATION || (signal?.aborted && !error.unanswered)) throw lost;
					// A replica that took no part in it (one from before operations) refuses before it reaches the host.
					if (error.code === "unavailable" && run !== undefined && !error.unanswered) throw lost;
					if (method === HostMethods.snapshotDelete && error.code === "not_found") return {} as T;
					// A create or fork a host that keeps no operations had made already: what it has is the answer.
					if (run === undefined && error.code === "conflict") {
						const id =
							method === HostMethods.create ? named.sandboxId : method === HostMethods.fork ? named.newId : undefined;
						if (id !== undefined) {
							const made = await call<HostSandbox>(hostId, HostMethods.get, { sandboxId: id });
							if (made.state === "running") return made as T;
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
					if (!may || unanswered >= MAX_UNANSWERED || signal?.aborted) throw lost;
				}
				if (!(await reached(hostId, signal))) throw lost ?? error;
			}
		}
	};

	/**
	 * Opens a stream, again while its link drops as it opens: nothing has passed on it. What the host sends, or an end,
	 * before it is open waits for it, so a try that fails never ends the caller's sink.
	 */
	const open = async <S>(hostId: string, sink: PortSink, attempt: (sink: PortSink) => Promise<S>): Promise<S> => {
		for (let tries = 1; ; tries += 1) {
			await reached(hostId);
			let early: ((sink: PortSink) => void)[] | undefined = [];
			const pass = (deliver: (sink: PortSink) => void) => {
				if (early === undefined) deliver(sink);
				else early.push(deliver);
			};
			try {
				const opened = await attempt({
					data: (bytes) => pass((to) => to.data(bytes)),
					end: (reason) => pass((to) => to.end(reason)),
				});
				const waiting = early;
				early = undefined;
				for (const deliver of waiting) deliver(sink);
				return opened;
			} catch (error) {
				if (!isGone(error) || tries >= MAX_UNANSWERED || !(await reached(hostId))) throw error;
			}
		}
	};

	return {
		hub: {
			...hub,
			call,
			reached,
			expected: (hostId, seen) => hub.connected(hostId) || now() < until(hostId, seen),
			openPort: (hostId, sandboxId, port, sink): Promise<PortStream> =>
				open(hostId, sink, (each) => hub.openPort(hostId, sandboxId, port, each)),
			openFile: (hostId, params, sink): Promise<OpenedFile> =>
				open(hostId, sink, (each) => hub.openFile(hostId, params, each)),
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
