// Follow, as a log's switch turns it on: what is new is read every few seconds, while the page is on screen, and the log
// is read whole again when that fails or there is too much of it.

import { type DependencyList, useEffect, useRef } from "react";
import type { useLoad } from "../primitives/load.ts";
import { afterOnScreen, useOnScreenTimer } from "../primitives/page-shown.ts";

/** How often Follow reads what is new, in milliseconds. */
export const FOLLOW_MS = 5000;
/** Follow starts again from the newest page once it has added this many, so a tab left open doesn't grow for ever. */
export const FOLLOWED_MAX = 200;

/** How long after a read of something unfinished ends it is read again. */
const AGAIN_MS = 3000;

/**
 * Reads what a page shows again, a while after each read ends, while `on`: it shows something unfinished that changes
 * with nothing to say so. Not while a read is under way, which it would overtake, nor while the page is off screen (it reads at
 * once on return if one came due).
 */
export function useReadAgain(
	on: boolean,
	{ state, pending, reload }: Pick<ReturnType<typeof useLoad>, "state" | "pending" | "reload">,
): void {
	// From the read, which is another each time: one that ends before React draws it under way never shows as `pending`.
	useOnScreenTimer(reload, on && !pending ? AGAIN_MS : undefined, state);
}

/**
 * Reads what is new while `on` and the page is on screen: `FOLLOW_MS` after each read began, the first of them the log's
 * own as it opened, and at once where that is past. `take` has each answer; `again` is called in its place when there
 * was none to have, or the read failed, and turns `on` off while the log is read. `deps`: what is followed.
 */
export function useFollow<T>(
	on: boolean,
	{
		read,
		take,
		again,
	}: { read: (signal: AbortSignal) => Promise<T | undefined>; take: (newer: T) => void; again: () => void },
	deps: DependencyList,
): void {
	const latest = useRef({ read, take, again });
	latest.current = { read, take, again };
	const readAt = useRef(Date.now());
	// `deps` are the caller's, as for useEffect.
	useEffect(() => {
		if (!on) return;
		let live = true;
		let cancel: (() => void) | undefined;
		const unwanted = new AbortController();
		const next = () => {
			cancel = afterOnScreen(readAt.current + FOLLOW_MS, () => void tick());
		};
		const tick = async () => {
			readAt.current = Date.now();
			const newer = await latest.current.read(unwanted.signal).catch(() => undefined);
			if (!live) return;
			if (newer === undefined) latest.current.again();
			else latest.current.take(newer);
			// `again` turns `on` off, which clears this; it goes on where the log was read before that showed.
			next();
		};
		next();
		return () => {
			live = false;
			cancel?.();
			unwanted.abort();
		};
	}, [on, ...deps]);
}
