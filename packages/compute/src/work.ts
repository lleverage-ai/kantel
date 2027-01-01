import { failureKind, failurePlace } from "@kantel/contracts/failure-log";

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
	/**
	 * Goes on with work in the background; logs unexpected rejections rate-limited by `name`, what the work is, with
	 * `about`, the IDs of what it was on.
	 */
	keepGoing(work: Promise<unknown>, name: string, about?: string): void;
	/** Captures background promises started from now until `settle(limitMs)` finishes. */
	capture(): CapturedWork;
	pauseUnlessClosed(ms: number): Promise<void>;
	/** Waits for `work` for at most `ms`, or until the service closes, and then lets it go on: undefined. */
	atMost<T>(work: Promise<T>, ms: number): Promise<T | undefined>;
	track<T>(ids: readonly string[], work: () => Promise<T>): Promise<T>;
	/** Resolves once what is queued on a sandbox now has ended. */
	settledOn(id: string): Promise<void>;
	/** Does part of a sandbox's queued work that gives way: aborted for as long as anything is `aheadOf` it. */
	givingWay<T>(id: string, work: (cut: AbortSignal) => Promise<T>): Promise<T>;
	/** Does what waits for a sandbox's queue to take its machine down, cutting off what gives way there meanwhile. */
	aheadOf<T>(id: string, wait: () => Promise<T>): Promise<T>;
	/** Resolves once everything queued or in the background, and all it goes on to begin, has ended. */
	idle(): Promise<void>;
	/** Aborts `closed`. */
	close(): void;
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

	const atMost = <T>(work: Promise<T>, ms: number): Promise<T | undefined> =>
		new Promise<T | undefined>((resolve, reject) => {
			if (closed.signal.aborted) return resolve(undefined);
			const letGo = () => {
				done();
				resolve(undefined);
			};
			const timer = setTimeout(letGo, ms);
			const unref = (timer as { unref?: () => void }).unref;
			if (typeof unref === "function") unref.call(timer);
			const done = () => {
				clearTimeout(timer);
				closed.signal.removeEventListener("abort", letGo);
			};
			closed.signal.addEventListener("abort", letGo, { once: true });
			work.finally(done).then(resolve, reject);
		});

	const reportFailure = (name: string, error: unknown, about?: string) => {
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
		const on = about === undefined ? "" : ` for ${about}`;
		onError(`kantel: background work "${name}" failed${on} (${failureKind(error)}${suffix})${failurePlace(error)}`);
	};

	const keepGoing = (work: Promise<unknown>, name: string, about?: string) => {
		const tracked: Promise<unknown> = work
			.catch((error) => {
				reportFailure(name, error, about);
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
				try {
					await atMost(drain, limitMs);
				} finally {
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

	/** How many wait `aheadOf` each sandbox's queue, while any do: what gives way may not have begun yet. */
	const ahead = new Map<string, number>();
	/** What is giving way on each sandbox: one thing at a time, as its queue is. */
	const giving = new Map<string, AbortController>();
	async function givingWay<T>(id: string, work: (cut: AbortSignal) => Promise<T>): Promise<T> {
		const cut = new AbortController();
		if (ahead.has(id)) cut.abort();
		giving.set(id, cut);
		try {
			return await work(cut.signal);
		} finally {
			if (giving.get(id) === cut) giving.delete(id);
		}
	}
	async function aheadOf<T>(id: string, wait: () => Promise<T>): Promise<T> {
		ahead.set(id, (ahead.get(id) ?? 0) + 1);
		giving.get(id)?.abort();
		try {
			return await wait();
		} finally {
			const left = (ahead.get(id) ?? 1) - 1;
			if (left > 0) ahead.set(id, left);
			else ahead.delete(id);
		}
	}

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
		atMost,
		track,
		settledOn,
		givingWay,
		aheadOf,
		idle,
		close: () => closed.abort(),
	};
}
