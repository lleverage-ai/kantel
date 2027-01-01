import { useEffect, useRef, useSyncExternalStore } from "react";

/** Calls `changed` as the browser's tab is shown or hidden. Answers a function that stops. */
export const onPageShown = (changed: () => void) => {
	if (typeof document === "undefined") return () => {};
	document.addEventListener("visibilitychange", changed);
	return () => document.removeEventListener("visibilitychange", changed);
};
export const pageShown = () => typeof document === "undefined" || document.visibilityState !== "hidden";

/** Whether the browser's tab is on screen, for what shouldn't go on reading while it isn't. */
export const usePageShown = (): boolean => useSyncExternalStore(onPageShown, pageShown, () => true);

/**
 * Calls `act` once, at `dueAt` (ms since the epoch) or at once when the tab is shown again after it has passed.
 * Runs no timer while the tab is hidden. Answers a function that stops.
 */
export function afterOnScreen(dueAt: number, act: () => void): () => void {
	if (pageShown() && dueAt <= Date.now()) {
		act();
		return () => {};
	}
	let live = true;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stop = () => {
		live = false;
		clearTimeout(timer);
		timer = undefined;
		unfollow();
	};
	const fire = () => {
		if (!live) return;
		stop();
		act();
	};
	const sync = () => {
		clearTimeout(timer);
		timer = undefined;
		if (!live || !pageShown()) return;
		const left = dueAt - Date.now();
		if (left <= 0) fire();
		else timer = setTimeout(fire, left);
	};
	const unfollow = onPageShown(sync);
	sync();
	return stop;
}

/**
 * Calls `act` `wait` ms after `since` last changed (never when `wait` is undefined), only while the tab is on screen:
 * pauses while hidden, and calls `act` at once on return if it came due meanwhile.
 */
export function useOnScreenTimer(act: () => void, wait: number | undefined, since: unknown): void {
	const latest = useRef(act);
	latest.current = act;
	const last = useRef({ since, at: Date.now() });
	if (!Object.is(last.current.since, since)) last.current = { since, at: Date.now() };
	// biome-ignore lint/correctness/useExhaustiveDependencies: `since` moves `last.current.at` and restarts the wait.
	useEffect(() => {
		if (wait === undefined) return;
		return afterOnScreen(last.current.at + wait, () => latest.current());
	}, [wait, since]);
}
