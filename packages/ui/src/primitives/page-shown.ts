import { useSyncExternalStore } from "react";

/** Calls `changed` as the browser's tab is shown or hidden. Answers a function that stops. */
export const onPageShown = (changed: () => void) => {
	document.addEventListener("visibilitychange", changed);
	return () => document.removeEventListener("visibilitychange", changed);
};
export const pageShown = () => document.visibilityState !== "hidden";

/** Whether the browser's tab is on screen, for what shouldn't go on reading while it isn't. */
export const usePageShown = (): boolean => useSyncExternalStore(onPageShown, pageShown, () => true);
