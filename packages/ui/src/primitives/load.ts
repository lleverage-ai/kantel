// One read, as a page shows it: loading, the value, or the error, and a way to read it again. For pages that read a
// few records from an API when they open (schedules, skills, memory); a feed that pages or polls has its own hook.

import {
	type DependencyList,
	startTransition,
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useOnScreenTimer } from "./page-shown.ts";

export type Loaded<T> =
	| { readonly status: "loading" }
	| { readonly status: "error"; readonly error: unknown }
	/**
	 * `partial`: read so far (`show`), with the rest on its way. `stale`: the last reload failed for want of an answer, so
	 * this is what an earlier read had, and why (`useStaleReads`).
	 */
	| {
			readonly status: "ready";
			readonly value: T;
			readonly partial?: true;
			readonly stale?: { readonly error: unknown };
	  };

/** How long after a reload got no answer it is tried again. */
const STALE_RETRY_MS = 15_000;

/**
 * Whether a read got no answer, rather than a refusal: the network failed, or the server did (or asked for a pause). It
 * says nothing against what was read before. A refusal does: it's gone, or no longer yours to see.
 */
export function gotNoAnswer(error: unknown): boolean {
	const { status, name } = (error ?? {}) as { status?: unknown; name?: unknown };
	if (typeof status === "number") return status === 429 || status === 408 || (status >= 500 && status !== 501);
	// What `fetch` throws with no network, and with a time limit passed.
	return error instanceof TypeError || name === "TimeoutError";
}

/**
 * Whether a change that failed may have been made all the same: its answer was lost, can't be read, or is a failure on the
 * way or in the server, which may come after it, or another try at it is still at work. Any other answer is a refusal, and
 * nothing was done.
 */
export function mayBeDone(error: unknown): boolean {
	const { status, details } = (error ?? {}) as { status?: unknown; details?: { idempotencyKey?: unknown } };
	if (details?.idempotencyKey === "in_progress") return true;
	if (typeof status === "number") return status === 408 || (status >= 500 && status !== 501);
	return gotNoAnswer(error) || error instanceof SyntaxError;
}

/** What shows once a read failed: a whole value already on screen stays when the read got no answer. */
export function afterFailure<T>(shown: Loaded<T>, error: unknown): Loaded<T> {
	return shown.status === "ready" && shown.partial !== true && gotNoAnswer(error)
		? { status: "ready", value: shown.value, stale: { error } }
		: { status: "error", error };
}

/** The reads on screen whose last reload got no answer: how to read each again, and its error. */
let staleReads: ReadonlyMap<() => void, unknown> = new Map();
const staleListeners = new Set<() => void>();
function setStale(reload: () => void, stale: { readonly error: unknown } | undefined): void {
	if (stale === undefined && !staleReads.has(reload)) return;
	const next = new Map(staleReads);
	if (stale === undefined) next.delete(reload);
	else next.set(reload, stale.error);
	staleReads = next;
	for (const listener of staleListeners) listener();
}
const onStaleReads = (listener: () => void) => {
	staleListeners.add(listener);
	return () => void staleListeners.delete(listener);
};

/**
 * What on screen is out of date because its last reload got no answer: why the first of them did, and how to read them
 * all again. Undefined with nothing that is. For the one notice an app shows about it, whichever page it is on.
 */
export function useStaleReads(): { readonly error: unknown; readonly refresh: () => void } | undefined {
	const reads = useSyncExternalStore(
		onStaleReads,
		() => staleReads,
		() => staleReads,
	);
	const [error] = reads.values();
	return reads.size === 0
		? undefined
		: {
				error,
				refresh: () => {
					for (const reload of reads.keys()) reload();
				},
			};
}

export interface UseLoadOptions<T> {
	/** Value already known when the hook mounts or `deps` change, avoiding a duplicate initial fetch. `reload()` still fetches. */
	readonly initial?: T | undefined;
	/** Do not run `load()` while true (for example, while the console shell renders before its source is ready). */
	readonly skip?: boolean;
	/** What an earlier read had (`lastRead`), to show at once in the skeleton's place while `load()` runs. */
	readonly last?: T | undefined;
}

/** The last whole read of each thing, by its source and what of it was read, for as long as the source is. */
const lastReads = new WeakMap<object, Map<string, unknown>>();

/** What `keepRead` last kept of `source` under `key`: a page someone comes back to shows it while it reads again. */
export const lastRead = <T>(source: object, key: string): T | undefined => lastReads.get(source)?.get(key) as T;

/** Keeps `value` for the next page that reads `key` of `source`. */
export function keepRead(source: object, key: string, value: unknown): void {
	const kept = lastReads.get(source) ?? new Map<string, unknown>();
	lastReads.set(source, kept.set(key, value));
}

/**
 * Reads `load()` when `deps` change and on `reload()`. A read that a newer one replaced, or that finishes after the
 * component unmounted, never touches the state. While a reload runs the last value stays on screen, and `pending`
 * says one is on its way, for a caller that polls and mustn't overtake it. A reload that gets no answer keeps that
 * value too, marked `stale`, and tries again after a while, once the page is on screen.
 *
 * A read that comes in parts passes `show` what it has so far, which shows until the whole does. Over a whole value
 * already on screen it shows nothing: a reload never makes a list shorter for a moment. `signal` aborts once nobody
 * wants the read: a newer one replaced it, or the page is gone.
 */
export function useLoad<T>(
	load: (show: (soFar: T) => void, signal: AbortSignal) => Promise<T>,
	deps: DependencyList,
	options?: UseLoadOptions<T>,
): { readonly state: Loaded<T>; readonly reload: () => void; readonly pending: boolean } {
	const initial = options?.initial;
	const skip = options?.skip === true;
	const last = options?.last;
	const [state, setState] = useState<Loaded<T>>(() => {
		const known = initial ?? last;
		return !skip && known !== undefined ? { status: "ready", value: known } : { status: "loading" };
	});
	const [pending, setPending] = useState(!skip && initial === undefined);
	const [generation, setGeneration] = useState(0);
	const latest = useRef(load);
	latest.current = load;
	const latestInitial = useRef(initial);
	latestInitial.current = initial;
	const latestLast = useRef(last);
	latestLast.current = last;
	const seen = useRef<number | undefined>(undefined);
	// `deps` are the caller's, as for useEffect; `generation` is reload.
	useEffect(() => {
		const reloading = seen.current !== undefined && seen.current !== generation;
		seen.current = generation;
		if (skip) {
			setState({ status: "loading" });
			setPending(false);
			return;
		}
		if (!reloading && latestInitial.current !== undefined) {
			setState({ status: "ready", value: latestInitial.current });
			setPending(false);
			return;
		}
		let live = true;
		const unwanted = new AbortController();
		// A change of what is read shows the skeleton again, or what was last read of it; a reload keeps the last value.
		if (!reloading) {
			const known = latestLast.current;
			setState(known === undefined ? { status: "loading" } : { status: "ready", value: known });
		}
		setPending(true);
		const show = (soFar: T) => {
			if (!live) return;
			setState((current) =>
				current.status === "ready" && current.partial !== true
					? current
					: { status: "ready", value: soFar, partial: true },
			);
		};
		latest.current(show, unwanted.signal).then(
			(value) => {
				if (!live) return;
				setState({ status: "ready", value });
				setPending(false);
			},
			(error: unknown) => {
				if (!live) return;
				setState((current) => afterFailure(current, error));
				setPending(false);
			},
		);
		return () => {
			live = false;
			unwanted.abort();
		};
	}, [...deps, generation, skip]);
	const reload = useCallback(() => setGeneration((value) => value + 1), []);
	const stale = state.status === "ready" ? state.stale : undefined;
	useEffect(() => {
		setStale(reload, stale);
		return () => setStale(reload, undefined);
	}, [reload, stale]);
	useOnScreenTimer(reload, stale !== undefined && !pending ? STALE_RETRY_MS : undefined, stale);
	return { state, reload, pending };
}

/**
 * Wraps `useLoad`'s `show` so the first incremental batch renders urgently (rows appear at once) and later batches
 * update inside `startTransition` to keep fetching and typing responsive.
 */
export function showInBatches<T>(show: (soFar: T) => void): (soFar: T) => void {
	let firstShown = false;
	return (soFar) => {
		if (!firstShown) {
			firstShown = true;
			show(soFar);
		} else {
			startTransition(() => show(soFar));
		}
	};
}

/**
 * Calls `reload` each time `key` changes after the first render, so a read that `useLoad` keeps on screen follows
 * something its deps don't name (a sandbox's newest snapshot, a parent's poll) without showing the skeleton again.
 * `later`: also that many milliseconds after each change, for what is written down only after the change shows.
 */
export function useReloadOn(key: unknown, reload: () => void, later: readonly number[] = []): void {
	const last = useRef(key);
	const latest = useRef(reload);
	latest.current = reload;
	const delays = useRef(later);
	delays.current = later;
	const forget = useRef<() => void>(undefined);
	useEffect(() => {
		if (Object.is(last.current, key)) return;
		last.current = key;
		forget.current?.();
		reload();
		forget.current = inAWhile(() => latest.current(), delays.current);
	}, [key, reload]);
	useEffect(() => () => forget.current?.(), []);
}

/** Calls `act` once after each of `delays`, until what it returns is called. */
export function inAWhile(act: () => void, delays: readonly number[]): () => void {
	const timers = delays.map((delay) => setTimeout(act, delay));
	return () => {
		for (const timer of timers) clearTimeout(timer);
	};
}
