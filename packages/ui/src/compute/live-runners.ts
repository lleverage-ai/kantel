// When the Runners page reads again: soon after the account's live feed says a sandbox changed, as a runner's does when a
// job gets one and when it ends, and seldom otherwise.

import type { RunnersSource } from "./runners/runners.ts";

/** From one read to the next while something moves, or with no live feed to say so. */
export const MOVING_READ_MS = 10_000;

/** And otherwise, for what no sandbox's change tells: a job queued with no room for it, a webhook, another's setting. */
export const QUIET_READ_MS = 60_000;

export interface RunnersReads {
	/** A read began. What changes from now on, it may not have. */
	began(): void;
	/** It ended. `starting`: a runner is on its way to a job, which no sandbox's change says it has taken. */
	ended(starting: boolean): void;
	/** The page can be seen again, after a time when it read nothing. */
	seen(): void;
	stop(): void;
}

/** Calls `read` each time the page is due one, from the end of the last. */
export function followRunners(
	source: Pick<RunnersSource, "watch" | "following">,
	accountId: string,
	read: () => void,
): RunnersReads {
	/** Undefined while a read is under way. */
	let endedAt: number | undefined;
	let moving = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const next = () => {
		clearTimeout(timer);
		if (endedAt === undefined) return;
		const wait = moving || source.following?.(accountId) !== true ? MOVING_READ_MS : QUIET_READ_MS;
		timer = setTimeout(read, Math.max(0, endedAt + wait - Date.now()));
	};
	const unwatch = source.watch?.(accountId, () => {
		if (moving) return;
		moving = true;
		next();
	});
	return {
		began() {
			endedAt = undefined;
			moving = false;
			clearTimeout(timer);
		},
		ended(starting) {
			endedAt = Date.now();
			moving ||= starting;
			next();
		},
		seen() {
			if (endedAt !== undefined) read();
		},
		stop() {
			clearTimeout(timer);
			unwatch?.();
		},
	};
}
