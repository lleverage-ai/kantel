/**
 * Sandboxes' changes of state, live (`GET /v1/events/live`): what lets an open console follow a sandbox the CLI, the
 * API, an SDK, an auto-stop or a host moved, without reading again on a timer.
 *
 * - **One place publishes:** every change of a sandbox's state is a write of its record, so the service's store is
 *   wrapped (`watchSandboxes`): a write that moves a record to another state, makes one or deletes one publishes a
 *   change. Nothing that moves a sandbox can go round it, whoever asked.
 * - **The feed** (`createLiveFeed`) hands each change to the watchers of its account in this process, and to a relay
 *   (`LiveRelay`) where gateways share a database, which brings theirs here. A new watcher is handed the last few
 *   seconds' changes too: one made between its read of the list and its subscription is in neither else.
 * - **A watcher** (`watchResponse`) is server-sent events: a `hello`, then a `sandbox` frame per change it may be sent,
 *   a comment line every 25 s so proxies keep it open and the watcher knows it is, and an end after 10 minutes, so a
 *   sign-in that has ended doesn't watch for long. What changes while it is being checked or read is owed it, one change
 *   per sandbox, the latest; past `LIVE_OWED` it is owed a `hello` instead, so a slow one holds no more than that. All it
 *   is owed is checked together just before it is sent (`mayWatch`): the watcher may still act in the account and may see
 *   each sandbox, as `listSandboxes` decides; one that may no longer watch at all is ended.
 *
 * **What a watcher is promised:** it is sent every change it may see, or told that it may have missed some. The promise
 * is of what a frame says, a sandbox's state, health, host and move; the rest of a record (its name, labels, usage, stop
 * times) changes without a word. Where the feed can't keep it, or can't know, the watcher gets a `hello`:
 *
 * - the first of every stream, but one that says `resumed`: the stream goes on from the last one's `end`, whose position
 *   only the same feed can answer for, while it still holds every change since. After a restart, a deploy or an eviction,
 *   at another gateway, or later than `LIVE_RECENT_MS`, it doesn't say so;
 * - one more when the relay missed something, or may have (`LiveRelay.start`), or this watcher fell too far behind.
 *
 * **What a watcher does:** read all it shows on each `hello` that isn't `resumed` (but the first, if it read as it
 * began to watch), and what a `sandbox` frame names. When nothing has come for well over a keep-alive, the promise
 * is off without a word: drop the stream, open another, and read on a timer until its `hello`.
 *
 * A frame says which sandbox moved and to what state, nothing else: the console reads the sandbox through the API, as
 * it does anyway, so what it shows of one is always what the API answers it.
 */
import type { computeSchema } from "@kantel/api";
import type { SandboxCollection, SeenSandbox, StoredSandbox } from "./store.ts";

type SandboxState = computeSchema.SandboxState;

/** A sandbox's change of state: what a watcher is sent. */
export interface SandboxChange {
	readonly sandboxId: string;
	readonly accountId: string;
	readonly state: SandboxState;
	/** Absent for one just made. */
	readonly previousState?: SandboxState;
	readonly at: number;
}

/** A change as a watcher gets it. Who may see the sandbox is asked of its record as it is when the change is sent. */
export interface PublishedChange {
	readonly change: SandboxChange;
	/** The record as a change made here left it, or as it last was, for one deleted outright, which has no other. */
	readonly last?: SeenSandbox;
}

/** One watcher of an account, as the feed holds it. */
export interface LiveWatcher {
	change(published: PublishedChange): void;
	/** The feed may have missed changes (its relay reconnected): read again. */
	resync(): void;
	/** The feed is closing. */
	close(): void;
}

/**
 * Carries changes between gateways that share a database (Postgres's NOTIFY on a self-hosted install with replicas).
 * One process alone (the Cloudflare stack object, a gateway in memory) needs none.
 */
export interface LiveRelay {
	/** Passes a change made here to the other gateways. It must not come back here. */
	send(change: SandboxChange): void;
	/**
	 * Starts bringing theirs here: `receive` each, and `resync` whenever it missed some, or can't know that it didn't.
	 * `watching`, when given, reports whether any watcher is currently listening on this gateway.
	 */
	start(receive: (change: SandboxChange) => void, resync: () => void, watching?: () => boolean): void;
	stop(): Promise<void> | void;
}

export interface LiveFeed {
	/**
	 * Hands a change made here, with the record it left, to its account's watchers, here and (through the relay) on the
	 * other gateways.
	 */
	publish(change: SandboxChange, sandbox: SeenSandbox): void;
	/**
	 * Adds a watcher of `accountId`'s changes, handing it those of the last `LIVE_RECENT_MS`, or, `resumed`, those since
	 * `position` alone, where that is all it could have missed.
	 */
	watch(
		accountId: string,
		watcher: LiveWatcher,
		position?: string,
	): { readonly resumed: boolean /** Removes it. */; readonly stop: () => void };
	/** Where this feed is now, for a watcher sent everything until now to go on from. */
	position(): string;
	/** How many watchers there are now, for tests. */
	readonly watchers: number;
	/** Ends every watcher and stops the relay. */
	close(): Promise<void>;
}

export interface LiveFeedOptions {
	readonly now: () => number;
	readonly relay?: LiveRelay;
}

/**
 * How long before a watcher comes its list may have been read, or its last stream have ended: longer than a stream takes
 * to open.
 */
export const LIVE_RECENT_MS = 5_000;

export function createLiveFeed(options: LiveFeedOptions): LiveFeed {
	const byAccount = new Map<string, Set<LiveWatcher>>();
	let count = 0;
	/** Each sandbox's last change, by its ID, the newest last. */
	const recent = new Map<string, { readonly at: number; readonly published: PublishedChange }>();
	const id = crypto.randomUUID();
	let latest = 0;
	/** The time, never earlier than it last was: no change comes before a position given out already. */
	const tick = () => {
		latest = Math.max(latest, options.now());
		return latest;
	};
	let resyncedAt = Number.NEGATIVE_INFINITY;
	/** The time `position` is of, if it is this feed's and every change since is still held. */
	const heldSince = (position: string | undefined): number | undefined => {
		const [feed, time] = position?.split("_") ?? [];
		const at = Number(time);
		return feed === id && at > tick() - LIVE_RECENT_MS && at > resyncedAt ? at : undefined;
	};
	const forgetOld = () => {
		const since = tick() - LIVE_RECENT_MS;
		for (const [sandboxId, { at }] of recent) {
			if (at > since) return;
			recent.delete(sandboxId);
		}
	};
	const deliver = (published: PublishedChange) => {
		const { sandboxId, accountId } = published.change;
		forgetOld();
		recent.delete(sandboxId);
		recent.set(sandboxId, { at: tick(), published });
		for (const watcher of byAccount.get(accountId) ?? []) watcher.change(published);
	};
	const resync = () => {
		resyncedAt = tick();
		for (const watchers of byAccount.values()) for (const watcher of watchers) watcher.resync();
	};
	options.relay?.start(
		(change) => deliver({ change }),
		resync,
		() => count > 0,
	);
	return {
		publish(change, sandbox) {
			deliver({ change, last: sandbox });
			options.relay?.send(change);
		},
		position: () => `${id}_${tick()}`,
		watch(accountId, watcher, position) {
			let watchers = byAccount.get(accountId);
			if (watchers === undefined) {
				watchers = new Set();
				byAccount.set(accountId, watchers);
			}
			watchers.add(watcher);
			count += 1;
			forgetOld();
			const since = heldSince(position);
			for (const { at, published } of recent.values()) {
				if (published.change.accountId === accountId && at >= (since ?? 0)) watcher.change(published);
			}
			// What the relay missed since this watcher's read is in neither.
			if (since === undefined && resyncedAt > tick() - LIVE_RECENT_MS) watcher.resync();
			let removed = false;
			const stop = () => {
				if (removed) return;
				removed = true;
				count -= 1;
				const held = byAccount.get(accountId);
				held?.delete(watcher);
				if (held?.size === 0) byAccount.delete(accountId);
			};
			return { resumed: since !== undefined, stop };
		},
		get watchers() {
			return count;
		},
		async close() {
			const all = [...byAccount.values()].flatMap((watchers) => [...watchers]);
			byAccount.clear();
			recent.clear();
			count = 0;
			for (const watcher of all) watcher.close();
			await options.relay?.stop();
		},
	};
}

/**
 * The sandboxes' collection, publishing each change of a record's state to `publish`: an update that moves a record to
 * another state (or another step of its lifecycle), or that changes its health (its guest agent stopping or starting to
 * answer, `ComputeService.reportHealth`) or, while it doesn't, the reason why, a put or an insert (a new sandbox), and a delete. Reads, and updates that
 * leave the state and health as they were (usage, ports, labels), publish nothing.
 */
export function watchSandboxes(
	sandboxes: SandboxCollection,
	/** Given each with the record it left, or, for a delete, as it last was. */
	publish: (change: SandboxChange, record: StoredSandbox) => void,
	now: () => number,
	/** Told of the same changes, with the whole record as it was written and as it was before (absent for a new one). */
	onRecord: (record: StoredSandbox, before: StoredSandbox | undefined) => void = () => {},
	/** Told of every write, whatever it changed. */
	onWrite: (record: StoredSandbox) => void = () => {},
): SandboxCollection {
	const changed = (record: StoredSandbox, before: StoredSandbox | undefined) => {
		onWrite(record);
		if (
			before !== undefined &&
			before.state === record.state &&
			before.lifecycle === record.lifecycle &&
			before.health === record.health &&
			// A move beginning, being given its host, going on a phase or ending (not its heartbeat): its API state and `move` change.
			before.moving?.operationId === record.moving?.operationId &&
			before.moving?.phase === record.moving?.phase &&
			before.moving?.to === record.moving?.to &&
			// What an unresponsive one says of why (out of memory now, say), which the console shows.
			(record.health !== "unresponsive" || before.reason === record.reason)
		) {
			return;
		}
		publish(
			{
				sandboxId: record.id,
				accountId: record.accountId,
				state: record.state,
				...(before === undefined ? {} : { previousState: before.state }),
				at: now(),
			},
			record,
		);
		onRecord(record, before);
	};
	const gone = (before: StoredSandbox) =>
		publish(
			{
				sandboxId: before.id,
				accountId: before.accountId,
				state: "deleted",
				previousState: before.state,
				at: now(),
			},
			before,
		);
	return {
		get: (id) => sandboxes.get(id),
		list: (where, anyOf) => sandboxes.list(where, anyOf),
		hasAny: (where, options) => sandboxes.hasAny(where, options),
		count: (where, options) => sandboxes.count(where, options),
		listNewest: (where, options) => sandboxes.listNewest(where, options),
		// A put is how a sandbox is made (a create, a fork, each with a new ID): it is published as made, without reading
		// first, which a create would pay for in a statement. Changes go through `update`.
		async put(record) {
			await sandboxes.put(record);
			changed(record, undefined);
		},
		async insert(record) {
			const inserted = await sandboxes.insert(record);
			if (inserted) changed(record, undefined);
			return inserted;
		},
		async update(id, change, expected, says) {
			// `change` may run more than once: the last run is the one written.
			let before: StoredSandbox | undefined;
			const written = await sandboxes.update(
				id,
				(current) => {
					before = current;
					return change(current);
				},
				expected,
				says,
			);
			if (written !== undefined) changed(written, before);
			return written;
		},
		async delete(id) {
			const before = await sandboxes.get(id);
			const deleted = await sandboxes.delete(id);
			if (deleted && before !== undefined) gone(before);
			return deleted;
		},
		async deleteIf(id, should) {
			let before: StoredSandbox | undefined;
			const deleted = await sandboxes.deleteIf(id, (current) => {
				before = current;
				return should(current);
			});
			if (deleted && before !== undefined) gone(before);
			return deleted;
		},
	};
}

export interface WatchOptions {
	readonly feed: LiveFeed;
	readonly accountId: string;
	/**
	 * Those of `changes` this watcher may be sent now, or undefined once it may watch no more. Asked before anything is
	 * sent, with none for a `hello` alone. Rejects when it can't tell.
	 */
	readonly mayWatch: (changes: readonly PublishedChange[]) => Promise<readonly PublishedChange[] | undefined>;
	/** Where the watcher's last stream ended (its `end`), to go on from there if the feed still can. */
	readonly position?: string;
	/** The request's signal: the stream ends with its connection. */
	readonly signal?: AbortSignal;
	readonly now: () => number;
	/** Between keep-alive comments. Default 25 s, inside the 100 s a proxy (Cloudflare's) lets a quiet answer be. */
	readonly keepAliveMs?: number;
	/** How long before the server ends it, for the client to sign in again. Default 10 minutes. */
	readonly lifetimeMs?: number;
}

export const LIVE_KEEP_ALIVE_MS = 25_000;
export const LIVE_LIFETIME_MS = 10 * 60_000;
/** The most sandboxes whose changes a watcher is owed at once; with more, it is told to read again. */
export const LIVE_OWED = 100;
/** A watcher that has taken nothing by this many keep-alives in a row has stalled for good. */
export const LIVE_STALLED_BEATS = 3;

const encoder = new TextEncoder();

/** One frame as a server-sent event, named after its type. */
export const eventText = (frame: computeSchema.LiveFrame): string =>
	`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`;

const changeText = ({ change }: PublishedChange): string =>
	eventText({
		type: "sandbox",
		sandboxId: change.sandboxId,
		accountId: change.accountId,
		state: change.state,
		...(change.previousState === undefined ? {} : { previousState: change.previousState }),
		at: change.at,
	});

/** `later` as a watcher that hasn't been sent `earlier` gets it: from the state it last knew, if any. */
function merged(earlier: PublishedChange, later: PublishedChange): PublishedChange {
	const { previousState: _between, ...change } = later.change;
	const { previousState } = earlier.change;
	return { ...later, change: previousState === undefined ? change : { ...change, previousState } };
}

/** A watcher of an account's changes, answered as server-sent events. */
export function watchResponse(options: WatchOptions): Response {
	const { feed, accountId, now } = options;
	let stop: (() => void) | undefined;
	let taken: (() => void) | undefined;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			let ended = false;
			/** Each changed sandbox's latest change not sent yet; none while `behind`. */
			const owed = new Map<string, PublishedChange>();
			/** Owed a `hello`, which covers every change until it is sent. */
			let behind = false;
			let sending = false;
			let untaken = 0;
			const write = (text: string) => {
				if (ended) return;
				try {
					controller.enqueue(encoder.encode(text));
				} catch {
					end();
				}
			};
			/** Whether what was last written still waits for the reader. */
			const full = () => (controller.desiredSize ?? 0) <= 0;
			const hello = (resumed = false) => eventText({ type: "hello", at: now(), ...(resumed ? { resumed } : {}) });
			const fallBehind = () => {
				owed.clear();
				behind = true;
			};
			const send = async () => {
				if (sending) return;
				sending = true;
				while (!ended && !full() && (behind || owed.size > 0)) {
					const changes = [...owed.values()];
					const resync = behind;
					owed.clear();
					behind = false;
					try {
						const allowed = await options.mayWatch(changes);
						if (allowed === undefined) end();
						else if (resync) write(hello());
						else if (allowed.length > 0) write(allowed.map(changeText).join(""));
					} catch {
						// Not known: sent nothing, and told to read again once it is, with the next change or keep-alive.
						fallBehind();
						break;
					}
				}
				sending = false;
			};
			const keepAlive = setInterval(() => {
				if (full()) {
					untaken += 1;
					if (untaken >= LIVE_STALLED_BEATS) end();
					return;
				}
				write(": keep-alive\n\n");
				void send();
			}, options.keepAliveMs ?? LIVE_KEEP_ALIVE_MS);
			const lifetime = setTimeout(() => {
				// One still owed something isn't told where it got to: its next stream's `hello` has it read again.
				if (!sending && !behind && owed.size === 0) write(eventText({ type: "end", position: feed.position() }));
				end();
			}, options.lifetimeMs ?? LIVE_LIFETIME_MS);
			const watching = feed.watch(
				accountId,
				{
					change(published) {
						if (behind) return void send();
						const { sandboxId } = published.change;
						const earlier = owed.get(sandboxId);
						owed.set(sandboxId, earlier === undefined ? published : merged(earlier, published));
						if (owed.size > LIVE_OWED) fallBehind();
						void send();
					},
					resync() {
						fallBehind();
						void send();
					},
					close: () => end(),
				},
				options.position,
			);
			function end() {
				if (ended) return;
				ended = true;
				clearInterval(keepAlive);
				clearTimeout(lifetime);
				watching.stop();
				options.signal?.removeEventListener("abort", end);
				try {
					controller.close();
				} catch {
					// Cancelled already.
				}
			}
			stop = end;
			taken = () => {
				untaken = 0;
				void send();
			};
			if (options.signal?.aborted === true) return end();
			options.signal?.addEventListener("abort", end, { once: true });
			write(hello(watching.resumed));
		},
		pull() {
			taken?.();
		},
		cancel() {
			stop?.();
		},
	});
	return new Response(body, {
		status: 200,
		headers: {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-store",
			// nginx and its kind: send each event as it is written, not when a buffer fills.
			"x-accel-buffering": "no",
		},
	});
}
