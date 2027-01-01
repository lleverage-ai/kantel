// Follow, as a log's switch turns it on: what is new is read every few seconds, while the page is on screen, and the log
// is read whole again when that fails or there is too much of it.

import { type DependencyList, useEffect, useRef } from "react";
import { usePageShown } from "../primitives/page-shown.ts";

/** How often Follow reads what is new, in milliseconds. */
export const FOLLOW_MS = 5000;
/** Follow starts again from the newest page once it has added this many, so a tab left open doesn't grow for ever. */
export const FOLLOWED_MAX = 200;

/** How long after a read of something unfinished ends it is read again. */
const AGAIN_MS = 3000;

/**
 * Reads what a page shows again, a while after each read ends, while `on`: it shows something unfinished that changes
 * with nothing to say so. Not while `reading`, which it would overtake, nor while the page is off screen.
 */
export function useReadAgain(on: boolean, reading: boolean, reload: () => void): void {
	const shown = usePageShown();
	useEffect(() => {
		if (!on || reading || !shown) return;
		const timer = setTimeout(reload, AGAIN_MS);
		return () => clearTimeout(timer);
	}, [on, reading, shown, reload]);
}

/**
 * Reads what is new while `on` and the page is on screen: `FOLLOW_MS` after each read began, the first of them the log's
 * own as it opened, and at once where that is past. `take` has each answer; `again` is called in its place when there
 * was none to have, or the read failed, and turns `on` off while the log is read. `deps`: what is followed.
 */
export function useFollow<T>(
	on: boolean,
	{ read, take, again }: { read: () => Promise<T | undefined>; take: (newer: T) => void; again: () => void },
	deps: DependencyList,
): void {
	const shown = usePageShown();
	const latest = useRef({ read, take, again });
	latest.current = { read, take, again };
	const readAt = useRef(Date.now());
	// `deps` are the caller's, as for useEffect.
	useEffect(() => {
		if (!on || !shown) return;
		let live = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const next = () => {
			timer = setTimeout(tick, Math.max(0, readAt.current + FOLLOW_MS - Date.now()));
		};
		const tick = async () => {
			readAt.current = Date.now();
			const newer = await latest.current.read().catch(() => undefined);
			if (!live) return;
			if (newer === undefined) latest.current.again();
			else latest.current.take(newer);
			// `again` turns `on` off, which clears this; it goes on where the log was read before that showed.
			next();
		};
		next();
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [on, shown, ...deps]);
}
