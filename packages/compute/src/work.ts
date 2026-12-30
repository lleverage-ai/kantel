import { isKantelError } from "@kantel/contracts";

/** At most one logged failure per background work name within this window. */
export const BACKGROUND_ERROR_LOG_MS = 60_000;

export interface GatewayWorkOptions {
	readonly now?: () => number;
	/** Called when a `keepGoing` promise rejects, rate-limited per name. Default `console.error`. */
	readonly onError?: (line: string) => void;
}

export interface CapturedWork {
	/**
	 * Waits for every background promise started via `keepGoing` since `capture()` was called (and any further work
	 * they start while waiting), up to `limitMs`. Returns once all captured work finishes, the service closes, or the
	 * bound elapses; never throws.
	 */
	settle(limitMs: number): Promise<void>;
}

/**
 * The work under way on this gateway beyond the call that began it: each sandbox's lifecycle work, queued one after
 * another, and what goes on in the background. All of it is waited for as the service closes (`idle`), and waits that
 * may be let go then watch `closed`.
 */
export interface GatewayWork {
	/** The last of the work queued on each sandbox, while any is. */
	readonly pending: ReadonlyMap<string, Promise<void>>;
	/** Aborted once the service closes. */
	readonly closed: AbortSignal;
	/** Goes on with work in the background; logs unexpected rejections rate-limited by `name`. */
	keepGoing(work: Promise<unknown>, name?: string): void;
	/** Captures background promises started from now until `settle(limitMs)` finishes. */
	capture(): CapturedWork;
	pauseUnlessClosed(ms: number): Promise<void>;
	track<T>(ids: readonly string[], work: () => Promise<T>): Promise<T>;
	/** Resolves once what is queued on a sandbox now has ended. */
	settledOn(id: string): Promise<void>;
	/** Resolves once everything queued or in the background, and all it goes on to begin, has ended. */
	idle(): Promise<void>;
	/** Aborts `closed`. */
	close(): void;
}

/** Short, secret-free error label for background failure logs (never raw message, stack, URLs, or IDs). */
function errorKind(error: unknown): string {
	if (isKantelError(error)) return error.code;
	if (error instanceof Error) return error.name || "Error";
	return typeof error;
}

export function createGatewayWork(options: GatewayWorkOptions = {}): GatewayWork {
	const now = options.now ?? (() => Date.now());
	const onError = options.onError ?? ((line: string) => console.error(line));
	/** Each sandbox's queue of lifecycle work; settled promises, so a failure doesn't stop the next. */
	const pending = new Map<string, Promise<void>>();
	const background = new Set<Promise<unknown>>();
	const captures = new Set<Set<Promise<unknown>>>();
	const logged = new Map<string, { at: number; suppressed: number }>();
	/** Aborted by `close`: a wait on a command's end here (`awaitedEnd`, `finish`'s retries) is let go. */
	const closed = new AbortController();
	/** Waits `ms`, or until `close`. */
	const pauseUnlessClosed = (ms: number): Promise<void> =>
		new Promise<void>((resolve) => {
			if (closed.signal.aborted) return resolve();
			const done = () => {
				clearTimeout(timer);
				closed.signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			closed.signal.addEventListener("abort", done, { once: true });
		});

	const reportFailure = (name: string, error: unknown) => {
		if (closed.signal.aborted) return;
		const at = now();
		const previous = logged.get(name);
		if (previous !== undefined && at - previous.at < BACKGROUND_ERROR_LOG_MS) {
			previous.suppressed += 1;
			return;
		}
		const suppressed = previous?.suppressed ?? 0;
		logged.set(name, { at, suppressed: 0 });
		const suffix = suppressed > 0 ? `; ${suppressed} earlier suppressed` : "";
		onError(`kantel: background work "${name}" failed (${errorKind(error)}${suffix})`);
	};

	const keepGoing = (work: Promise<unknown>, name = "background") => {
		const tracked: Promise<unknown> = work
			.catch((error) => {
				reportFailure(name, error);
			})
			.finally(() => background.delete(tracked));
		background.add(tracked);
		for (const bucket of captures) bucket.add(tracked);
	};

	const capture = (): CapturedWork => {
		const bucket = new Set<Promise<unknown>>();
		captures.add(bucket);
		return {
			async settle(limitMs: number): Promise<void> {
				if (limitMs <= 0 || closed.signal.aborted) {
					captures.delete(bucket);
					return;
				}
				const drain = (async () => {
					while (bucket.size > 0) {
						const batch = [...bucket];
						bucket.clear();
						await Promise.all(batch);
					}
				})();
				let timer: ReturnType<typeof setTimeout> | undefined;
				let onAbort: (() => void) | undefined;
				try {
					await Promise.race([
						drain,
						new Promise<void>((resolve) => {
							if (closed.signal.aborted) return resolve();
							onAbort = () => resolve();
							closed.signal.addEventListener("abort", onAbort, { once: true });
							timer = setTimeout(resolve, limitMs);
							const unref = (timer as { unref?: () => void }).unref;
							if (typeof unref === "function") unref.call(timer);
						}),
					]);
				} finally {
					if (timer !== undefined) clearTimeout(timer);
					if (onAbort !== undefined) closed.signal.removeEventListener("abort", onAbort);
					captures.delete(bucket);
				}
			},
		};
	};

	/** Runs `work` after every operation already queued on the sandboxes, and answers its promise. */
	function track<T>(ids: readonly string[], work: () => Promise<T>): Promise<T> {
		const previous = Promise.all(ids.map((id) => pending.get(id) ?? Promise.resolve()));
		const next = previous.then(work);
		const settled: Promise<void> = next
			.then(
				() => undefined,
				() => undefined,
			)
			.finally(() => {
				for (const id of ids) if (pending.get(id) === settled) pending.delete(id);
			});
		for (const id of ids) pending.set(id, settled);
		return next;
	}
	const settledOn = async (id: string) => {
		await pending.get(id);
	};

	async function idle(): Promise<void> {
		for (;;) {
			const waiting = [...pending.values(), ...background];
			if (waiting.length === 0) return;
			await Promise.all(waiting);
		}
	}

	return {
		pending,
		closed: closed.signal,
		keepGoing,
		capture,
		pauseUnlessClosed,
		track,
		settledOn,
		idle,
		close: () => closed.abort(),
	};
}
