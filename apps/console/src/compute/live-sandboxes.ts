// The console's live feed of sandboxes' changes (`GET /v1/events/live`, server-sent events), behind
// `SandboxesSource.watch`. One stream per account however many pages watch it, opened while any does and closed when
// the last stops. What the gateway promises over it, and what is done here when it can't, is in @kantel/compute's
// live.ts. A dropped stream is opened again after a pause that grows while it keeps failing, and one that has gone quiet
// is dropped. A `hello` tells the watchers to read again, but for two: the first stream's first, as the watchers read as
// they began, at the same moment, and what changed between the two follows it, unless it was long in coming (`SURE_MS`);
// and one that goes on from where the last stream ended (`resumed`), which the gateway ends every 10 minutes and which is opened again at once.
// A tab long hidden has none: each costs the gateway for as long as it is open, and each change a read nobody sees.

import type { KantelClient, LiveFrame, StreamHandle } from "@kantel/api/sdk";
import { onPageShown, pageShown } from "@kantel/ui";

/** What a watcher is told: a sandbox's ID (and whether it was deleted), or none for "read everything again". */
export type SandboxChanged = (sandboxId?: string, deleted?: boolean) => void;

export interface LiveSandboxes {
	watch(accountId: string, changed: SandboxChanged): () => void;
	/** Whether the account's stream is open and heard from, so its watchers are told of every change. */
	following(accountId: string): boolean;
}

/** 1 s, 2 s, 5 s, 10 s, then every 30 s. */
export const RETRY_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 30_000];

/** The pause after a stream that had opened ended without saying where it got to: just enough not to spin. */
const AFTER_END_MS = 250;

/** How long a stream may say nothing before it is taken for dead: two of the gateway's keep-alives (25 s) and some. */
export const QUIET_MS = 60_000;

/**
 * How long the first stream may take to open and still have everything since the watchers read: the gateway sends what
 * changed in the 5 s before it (`LIVE_RECENT_MS`), and the two clocks start a little apart.
 */
export const SURE_MS = 3_000;

/** How long a tab is hidden before its streams are closed: past the glance at another tab that reading again would slow. */
export const HIDDEN_MS = 5 * 60_000;

interface Feed {
	/** When its first watcher came, and read. */
	readonly since: number;
	readonly watchers: Set<SandboxChanged>;
	handle?: StreamHandle;
	/** The next opening while there is no stream, or while there is one, its end should it go quiet. */
	timer?: ReturnType<typeof setTimeout>;
	/** The stream has had its `hello`. */
	open: boolean;
	/** Where the last stream ended, until the next one's `hello`. */
	position?: string;
	/** Failed attempts in a row. */
	failures: number;
	/** It has had a `hello`, or a stream of it closed without one: the next says something may have been missed. */
	begun: boolean;
	/** Its stream is closed until the tab is shown. */
	resting: boolean;
}

export function liveSandboxes(api: Pick<KantelClient, "watchEvents">): LiveSandboxes {
	const feeds = new Map<string, Feed>();

	const tell = (feed: Feed, sandboxId?: string, deleted?: boolean) => {
		for (const changed of [...feed.watchers]) changed(sandboxId, deleted);
	};

	const open = (accountId: string, feed: Feed) => {
		const current = () => feeds.get(accountId) === feed && feed.handle === handle;
		const closed = () => {
			// The gateway ended it in its own time, and said where: the next goes on from there while it still can.
			const wait = !feed.open
				? (RETRY_MS[Math.min(feed.failures, RETRY_MS.length - 1)] ?? AFTER_END_MS)
				: feed.position === undefined
					? AFTER_END_MS
					: 0;
			if (!feed.open) feed.failures += 1;
			feed.handle = undefined;
			feed.open = false;
			feed.begun = true;
			clearTimeout(feed.timer);
			if (wait === 0) return open(accountId, feed);
			feed.timer = setTimeout(() => {
				if (feeds.get(accountId) === feed) open(accountId, feed);
			}, wait);
		};
		const heard = () => {
			clearTimeout(feed.timer);
			feed.timer = setTimeout(() => {
				if (!current()) return;
				handle.close();
				closed();
			}, QUIET_MS);
		};
		const handle = api.watchEvents(
			{
				onHeard() {
					if (current()) heard();
				},
				onFrames(frames: readonly LiveFrame[]) {
					if (!current()) return;
					for (const frame of frames) {
						if (frame.type === "hello") {
							feed.open = true;
							feed.failures = 0;
							feed.position = undefined;
							const late = Date.now() - feed.since > SURE_MS;
							if ((feed.begun || late) && frame.resumed !== true) tell(feed);
							feed.begun = true;
						} else if (frame.type === "end") feed.position = frame.position;
						else if (frame.type === "sandbox") tell(feed, frame.sandboxId, frame.state === "deleted");
					}
				},
				onClose() {
					if (current()) closed();
				},
			},
			{ account: accountId, ...(feed.position === undefined ? {} : { position: feed.position }) },
		);
		feed.handle = handle;
		heard();
	};

	let hidden: ReturnType<typeof setTimeout> | undefined;
	/** Whether the tab has been hidden past `HIDDEN_MS`, so a newly watched account waits until it is shown again. */
	let rested = false;
	const rest = () => {
		rested = true;
		for (const feed of feeds.values()) {
			const { handle } = feed;
			clearTimeout(feed.timer);
			// As after any stream that ended without saying where: the next one's `hello` has the watchers read again.
			Object.assign(feed, { resting: true, open: false, begun: true, handle: undefined, position: undefined });
			handle?.close();
		}
	};
	const shownOrHidden = () => {
		clearTimeout(hidden);
		if (!pageShown()) {
			if (!rested) hidden = setTimeout(rest, HIDDEN_MS);
			return;
		}
		rested = false;
		for (const [accountId, feed] of feeds) {
			if (!feed.resting) continue;
			feed.resting = false;
			open(accountId, feed);
		}
	};
	let unfollow: (() => void) | undefined;

	return {
		watch(accountId, changed) {
			if (unfollow === undefined) {
				unfollow = onPageShown(shownOrHidden);
				shownOrHidden();
			}
			let feed = feeds.get(accountId);
			if (feed === undefined) {
				feed = { since: Date.now(), watchers: new Set(), open: false, failures: 0, begun: false, resting: rested };
				feeds.set(accountId, feed);
				feed.watchers.add(changed);
				if (!rested) open(accountId, feed);
			} else feed.watchers.add(changed);
			const held = feed;
			let stopped = false;
			return () => {
				if (stopped) return;
				stopped = true;
				held.watchers.delete(changed);
				if (held.watchers.size > 0 || feeds.get(accountId) !== held) return;
				feeds.delete(accountId);
				clearTimeout(held.timer);
				const handle = held.handle;
				held.handle = undefined;
				handle?.close();
				if (feeds.size > 0) return;
				clearTimeout(hidden);
				rested = false;
				unfollow?.();
				unfollow = undefined;
			};
		},
		following: (accountId) => feeds.get(accountId)?.open === true,
	};
}
