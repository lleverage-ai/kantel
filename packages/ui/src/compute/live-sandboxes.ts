// Following sandboxes live: the list and a sandbox's page read again as soon as the source says a sandbox changed
// (`SandboxesSource.watch`), whoever changed it, rather than only after their own changes. The source says which sandbox
// moved, or none when it reconnects and anything may have; the page reads that sandbox again through the source as it
// always does, so what it shows is the source's answer, never the feed's.

import { useEffect, useRef } from "react";
import { gotNoAnswer, keepRead, lastRead } from "../primitives/load.ts";
import { afterOnScreen } from "../primitives/page-shown.ts";
import { FOLLOWED_POLL_MS, type Sandbox, type SandboxesSource } from "./compute-model.ts";

/** How long a burst of changes (a bulk stop, starting then running) is gathered into one read. */
export const WATCH_SETTLE_MS = 150;

/** Whether an ID is a new sandbox's until its create answers with its own (`placeholderId`). */
export const isPlaceholder = (id: string): boolean => id.startsWith("pending_");

export const placeholderId = (): string => `pending_${Date.now().toString(36)}`;

const listKey = (accountId: string): string => `sandboxes ${accountId}`;

/** A list as it last was: `partial` where someone left before all of it was read. */
export interface LastSandboxes {
	readonly sandboxes: readonly Sandbox[];
	readonly partial: boolean;
}

/** An account's sandboxes as the list last had them, to show at once when someone comes back to it. */
export const lastSandboxes = (source: SandboxesSource, accountId: string): LastSandboxes | undefined =>
	lastRead(source, listKey(accountId));

/** Keeps the list for the next visit, without those whose create hasn't answered. */
export function keepSandboxes(source: SandboxesSource, accountId: string, { sandboxes, partial }: LastSandboxes): void {
	const made = sandboxes.filter((box) => !isPlaceholder(box.id));
	keepRead(source, listKey(accountId), { sandboxes: made, partial });
}

/** Deleted on its own page: the list someone goes back to no longer has it. */
export function forgetSandbox(source: SandboxesSource, { id, accountId }: Pick<Sandbox, "id" | "accountId">): void {
	const last = lastSandboxes(source, accountId);
	if (last === undefined) return;
	keepSandboxes(source, accountId, { ...last, sandboxes: last.sandboxes.filter((box) => box.id !== id) });
}

/** The sandboxes that changed, by ID, each with whether it was deleted; none given, any may have. */
export type SandboxChanges = ReadonlyMap<string, boolean>;

export interface FollowOptions {
	/** Only this sandbox's changes, and every reconnection; absent, every change of the account's. */
	readonly sandboxId?: string;
	/** With `sandboxId`: called at once when that sandbox is deleted, which a read would only answer as not found. */
	readonly onDeleted?: () => void;
	readonly settleMs?: number;
}

/**
 * Watches `accountId`'s sandboxes through `source` and calls `changed` once per burst of changes it cares about, with
 * what changed.
 * Answers a function that stops. Nothing happens without `source.watch`.
 */
export function followSandboxes(
	source: Pick<SandboxesSource, "watch">,
	accountId: string,
	changed: (changes?: SandboxChanges) => void,
	options: FollowOptions = {},
): () => void {
	if (source.watch === undefined) return () => {};
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	let changes: Map<string, boolean> | undefined = new Map();
	const stopWatching = source.watch(accountId, (sandboxId, deleted) => {
		if (stopped) return;
		if (options.sandboxId !== undefined && sandboxId !== undefined && sandboxId !== options.sandboxId) return;
		if (deleted === true && options.sandboxId !== undefined && options.onDeleted !== undefined) {
			options.onDeleted();
			return;
		}
		if (sandboxId === undefined) changes = undefined;
		else changes?.set(sandboxId, deleted === true);
		if (timer !== undefined) return;
		timer = setTimeout(() => {
			timer = undefined;
			const burst = changes;
			changes = new Map();
			if (!stopped) changed(burst);
		}, options.settleMs ?? WATCH_SETTLE_MS);
	});
	return () => {
		stopped = true;
		if (timer !== undefined) clearTimeout(timer);
		stopWatching();
	};
}

/**
 * `followSandboxes` for a page: `reload` while it shows `accountId` (and `sandboxId`, on a sandbox's page, with
 * `onDeleted` once it is deleted).
 */
export function useFollowSandboxes(
	source: SandboxesSource,
	accountId: string | undefined,
	reload: (changes?: SandboxChanges) => void,
	sandbox?: { readonly id: string; readonly onDeleted: () => void },
): void {
	const latest = useRef({ reload, onDeleted: sandbox?.onDeleted });
	latest.current = { reload, onDeleted: sandbox?.onDeleted };
	const sandboxId = sandbox?.id;
	useEffect(() => {
		if (accountId === undefined) return;
		return followSandboxes(
			source,
			accountId,
			(changes) => latest.current.reload(changes),
			sandboxId === undefined ? {} : { sandboxId, onDeleted: () => latest.current.onDeleted?.() },
		);
	}, [source, accountId, sandboxId]);
}

export interface TimedRead {
	/** How long from one read to the next where the feed can't be relied on (`sandboxesPollMs`). */
	readonly wait: number;
	/** How long from the last read while the feed is alive; defaults to `FOLLOWED_POLL_MS`. */
	readonly followedWait?: number;
	/** When what the page shows was read. */
	readonly readAt: number;
	/**
	 * It shows a sandbox between states as a call answered it, not as a read did: the feed may have said where it got to
	 * before that answer came.
	 */
	readonly answered: boolean;
}

/**
 * Reads the page again on a timer, once: `wait` from now, or, while the source's feed is alive and says what changes,
 * `followedWait` (default `FOLLOWED_POLL_MS`) from the last read. A feed that dies meanwhile is noticed within `wait`.
 * Pauses while the tab is hidden, and reads at once on return if one came due. Answers a function that stops.
 */
export function readOnTimer(
	source: Pick<SandboxesSource, "following">,
	accountId: string,
	reload: () => void,
	{ wait, followedWait = FOLLOWED_POLL_MS, readAt, answered }: TimedRead,
): () => void {
	const due = () => answered || source.following?.(accountId) !== true || Date.now() >= readAt + followedWait;
	let active: (() => void) | undefined;
	const schedule = (at: number) => {
		active = undefined;
		const stop = afterOnScreen(at, () => {
			if (due()) reload();
			else schedule(Date.now() + wait);
		});
		active ??= stop;
	};
	schedule(Math.max(Date.now(), readAt) + wait);
	return () => active?.();
}

/** `readOnTimer` for a page, after each `read` of what it shows; never without a `wait`. */
export function useReadOnTimer(
	source: SandboxesSource,
	accountId: string | undefined,
	reload: () => void,
	{
		wait,
		followedWait,
		read,
		answered,
	}: {
		readonly wait: number | undefined;
		readonly followedWait?: number;
		readonly read: unknown;
		readonly answered: boolean;
	},
): void {
	const last = useRef({ read, at: Date.now() });
	if (last.current.read !== read) last.current = { read, at: Date.now() };
	// biome-ignore lint/correctness/useExhaustiveDependencies: each read schedules the next.
	useEffect(() => {
		if (accountId === undefined || wait === undefined) return;
		return readOnTimer(source, accountId, reload, {
			wait,
			...(followedWait === undefined ? {} : { followedWait }),
			readAt: last.current.at,
			answered,
		});
	}, [source, accountId, reload, wait, followedWait, answered, read]);
}

/** A sandbox made or changed on the page (null: deleted), and the list's read that was the latest begun then. */
export interface LocalChange {
	readonly box: Sandbox | null;
	readonly read: number;
}

/**
 * The page's own changes left once `listed`, from the list's read numbered `read`, is on screen (`partial`: with more of
 * it to come). One made since that read began stays, as what was read may be from before it. Any other is forgotten once
 * the read has its sandbox, or ends without it: but for a delete the list hasn't caught up with, and a new one's
 * placeholder, which goes as its create answers.
 */
export function localLeft(
	local: ReadonlyMap<string, LocalChange>,
	listed: readonly Sandbox[],
	partial: boolean,
	read: number,
): ReadonlyMap<string, LocalChange> {
	const older = [...local].filter(([id, change]) => change.read < read && !isPlaceholder(id));
	if (older.length === 0) return local;
	const has = new Set(listed.map((box) => box.id));
	const next = new Map(local);
	for (const [id, { box }] of older) if (has.has(id) ? box !== null : !partial) next.delete(id);
	return next.size === local.size ? local : next;
}

/** The fewest changed sandboxes always read one by one, even on a single-page list. */
export const READ_EACH_MIN = 10;

/** The most changed sandboxes read one by one; more are read with the list. */
export const READ_EACH = 50;

/** How many changed sandboxes are read side by side: what a browser sends one server at once. */
export const READ_AT_ONCE = 6;

/** How many sandboxes one API list page holds, for weighing per-sandbox reads against reloading the list. */
const LIST_PAGE_ROWS = 500;

/** How long one that got no answer is left before it is read again. */
export const READ_AGAIN_MS = 5_000;

export interface ListKeeperCalls {
	readList(): void;
	read(sandboxId: string): Promise<void>;
	gone(sandboxId: string): void;
	/** How many sandboxes the list holds now, so a small list reloads in one page rather than dozens of reads. */
	listSize?(): number;
}

/**
 * Keeps a list up with its account: what changes while something is being read waits for that to end, then has one read
 * of its own, of the sandboxes that changed (a few at a time) or, where they are many or anything may have, of the list.
 * Deletes apply at once with no request. However fast changes come, a read under way is never begun again, and one
 * follows another. One that has gone is taken from the list, and one that got no answer is read again by itself.
 */
export class ListKeeper {
	readonly #calls: ListKeeperCalls;
	/** What changed since the last read began; undefined, anything may have. */
	#owed: Map<string, boolean> | undefined = new Map();
	#listing = false;
	#reading = false;
	/** Those that got no answer, and whether a timer is set to read them again. */
	readonly #unanswered = new Set<string>();
	#waiting = false;

	constructor(calls: ListKeeperCalls) {
		this.#calls = calls;
	}

	/** These changed; none given, any may have. */
	changed(changes?: SandboxChanges): void {
		if (changes === undefined) this.#owed = undefined;
		else for (const [id, deleted] of changes) this.#owed?.set(id, deleted);
		this.#next();
	}

	/** The list is being read, or no longer is. For a page that is left, it is for good: nothing more is read. */
	reading(on: boolean): void {
		this.#listing = on;
		this.#next();
	}

	/** Most non-deleted changes worth reading individually before reloading all list pages is cheaper. */
	#eachLimit(): number {
		const size = this.#calls.listSize?.();
		if (size === undefined) return READ_EACH;
		const pages = Math.max(1, Math.ceil(size / LIST_PAGE_ROWS));
		return Math.min(READ_EACH, Math.max(READ_EACH_MIN, pages * READ_AT_ONCE));
	}

	/** Whether queued non-deleted changes already exceed what individual reads should handle. */
	#needsList(owed: ReadonlyMap<string, boolean>): boolean {
		const limit = this.#eachLimit();
		if (owed.size <= limit) return false;
		let reads = 0;
		for (const deleted of owed.values()) {
			if (!deleted && ++reads > limit) return true;
		}
		return false;
	}

	#readList(): void {
		// A full list reload refreshes every sandbox, so any earlier unanswered IDs are covered by it.
		this.#unanswered.clear();
		this.#listing = true;
		this.#calls.readList();
	}

	#next(): void {
		const owed = this.#owed;
		if (this.#listing || this.#reading || owed?.size === 0) return;
		this.#owed = new Map();
		if (owed === undefined) {
			this.#readList();
			return;
		}
		const toRead: string[] = [];
		for (const [id, deleted] of owed) {
			if (deleted) this.#calls.gone(id);
			else toRead.push(id);
		}
		if (toRead.length === 0) return;
		if (toRead.length > this.#eachLimit()) {
			this.#readList();
			return;
		}
		this.#reading = true;
		let nextIndex = 0;
		const worker = async () => {
			while (nextIndex < toRead.length) {
				// Stop starting further per-sandbox requests if the page was left or a full list reload is already owed.
				if (this.#listing || this.#owed === undefined || this.#needsList(this.#owed)) return;
				const id = toRead[nextIndex];
				nextIndex += 1;
				if (id === undefined) return;
				// Skip one that has since been deleted; its delete will apply on the next pass.
				if (this.#owed.get(id) === true) continue;
				try {
					await this.#calls.read(id);
				} catch (error) {
					if ((error as { status?: unknown } | undefined)?.status === 404) this.#calls.gone(id);
					else if (gotNoAnswer(error)) this.#unanswered.add(id);
					// Refused some other way: the list says what is still theirs to see.
					else this.#owed = undefined;
				}
			}
		};
		const workers = Math.min(READ_AT_ONCE, toRead.length);
		void Promise.all(Array.from({ length: workers }, worker)).then(() => {
			this.#reading = false;
			this.#next();
			if (this.#listing || this.#waiting || this.#unanswered.size === 0) return;
			this.#waiting = true;
			afterOnScreen(Date.now() + READ_AGAIN_MS, () => {
				this.#waiting = false;
				const again = new Map([...this.#unanswered].map((id) => [id, false]));
				this.#unanswered.clear();
				this.changed(again);
			});
		});
	}
}
