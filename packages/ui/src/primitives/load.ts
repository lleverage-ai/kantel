// One read, as a page shows it: loading, the value, or the error, and a way to read it again. For pages that read a
// few records from an API when they open (schedules, skills, memory); a feed that pages or polls has its own hook.

import { type DependencyList, useCallback, useEffect, useRef, useState } from "react";

export type Loaded<T> =
	| { readonly status: "loading" }
	| { readonly status: "error"; readonly error: unknown }
	/** `partial`: read so far (`show`), with the rest on its way. */
	| { readonly status: "ready"; readonly value: T; readonly partial?: true };

export interface UseLoadOptions<T> {
	/** Value already known when the hook mounts or `deps` change, avoiding a duplicate initial fetch. `reload()` still fetches. */
	readonly initial?: T | undefined;
	/** Do not run `load()` while true (for example, while the console shell renders before its source is ready). */
	readonly skip?: boolean;
}

/**
 * Reads `load()` when `deps` change and on `reload()`. A read that a newer one replaced, or that finishes after the
 * component unmounted, never touches the state. While a reload runs the last value stays on screen, and `pending`
 * says one is on its way, for a caller that polls and mustn't overtake it.
 *
 * A read that comes in parts passes `show` what it has so far, which shows until the whole does. Over a whole value
 * already on screen it shows nothing: a reload never makes a list shorter for a moment.
 */
export function useLoad<T>(
	load: (show: (soFar: T) => void) => Promise<T>,
	deps: DependencyList,
	options?: UseLoadOptions<T>,
): { readonly state: Loaded<T>; readonly reload: () => void; readonly pending: boolean } {
	const initial = options?.initial;
	const skip = options?.skip === true;
	const [state, setState] = useState<Loaded<T>>(() =>
		!skip && initial !== undefined ? { status: "ready", value: initial } : { status: "loading" },
	);
	const [pending, setPending] = useState(!skip && initial === undefined);
	const [generation, setGeneration] = useState(0);
	const latest = useRef(load);
	latest.current = load;
	const latestInitial = useRef(initial);
	latestInitial.current = initial;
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
		// A change of what is read shows the skeleton again; a reload of the same thing keeps the last value.
		if (!reloading) setState({ status: "loading" });
		setPending(true);
		const show = (soFar: T) => {
			if (!live) return;
			setState((current) =>
				current.status === "ready" && current.partial !== true
					? current
					: { status: "ready", value: soFar, partial: true },
			);
		};
		latest.current(show).then(
			(value) => {
				if (!live) return;
				setState({ status: "ready", value });
				setPending(false);
			},
			(error: unknown) => {
				if (!live) return;
				setState({ status: "error", error });
				setPending(false);
			},
		);
		return () => {
			live = false;
		};
	}, [...deps, generation, skip]);
	const reload = useCallback(() => setGeneration((value) => value + 1), []);
	return { state, reload, pending };
}

/**
 * Calls `reload` each time `key` changes after the first render, so a read that `useLoad` keeps on screen follows
 * something its deps don't name (a sandbox's newest snapshot, a parent's poll) without showing the skeleton again.
 */
export function useReloadOn(key: unknown, reload: () => void): void {
	const last = useRef(key);
	useEffect(() => {
		if (Object.is(last.current, key)) return;
		last.current = key;
		reload();
	}, [key, reload]);
}
