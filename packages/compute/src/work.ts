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
	/** Goes on with work in the background; its failure is its own to deal with. */
	keepGoing(work: Promise<unknown>): void;
	pauseUnlessClosed(ms: number): Promise<void>;
	track<T>(ids: readonly string[], work: () => Promise<T>): Promise<T>;
	/** Resolves once what is queued on a sandbox now has ended. */
	settledOn(id: string): Promise<void>;
	/** Resolves once everything queued or in the background, and all it goes on to begin, has ended. */
	idle(): Promise<void>;
	/** Aborts `closed`. */
	close(): void;
}

export function createGatewayWork(): GatewayWork {
	/** Each sandbox's queue of lifecycle work; settled promises, so a failure doesn't stop the next. */
	const pending = new Map<string, Promise<void>>();
	const background = new Set<Promise<unknown>>();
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

	const keepGoing = (work: Promise<unknown>) => {
		const tracked: Promise<unknown> = work.catch(() => undefined).finally(() => background.delete(tracked));
		background.add(tracked);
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
		pauseUnlessClosed,
		track,
		settledOn,
		idle,
		close: () => closed.abort(),
	};
}
