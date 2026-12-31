import { useSyncExternalStore } from "react";

const subscribe = (changed: () => void) => {
	document.addEventListener("visibilitychange", changed);
	return () => document.removeEventListener("visibilitychange", changed);
};
const shown = () => document.visibilityState !== "hidden";

/** Whether the browser's tab is on screen, for what shouldn't go on reading while it isn't. */
export const usePageShown = (): boolean => useSyncExternalStore(subscribe, shown, () => true);
