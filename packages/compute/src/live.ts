/**
 * Sandboxes' changes of state, live (`GET /v1/events/live`): what lets an open console follow a sandbox the CLI, the
 * API, an SDK, an auto-stop or a host moved, without reading again on a timer.
 *
 * - **One place publishes:** every change of a sandbox's state is a write of its record, so the service's store is
 *   wrapped (`watchSandboxes`): a write that moves a record to another state, makes one or deletes one publishes a
 *   change. Nothing that moves a sandbox can go round it, whoever asked.
 * - **The feed** (`createLiveFeed`) hands each change to the watchers of its account in this process, and to a relay
 *   (`LiveRelay`) where gateways share a database, which brings theirs here. A relay that may have missed some (it
 *   reconnected) says so, and each watcher is sent a `hello` again, which tells it to read again. A new watcher is handed
 *   the last few seconds' changes too: one made between its read of the list and its subscription is in neither else.
 * - **A watcher** (`watchResponse`) is server-sent events: a `hello`, then a `sandbox` frame per change it may be sent,
 *   a comment line every 25 s so proxies keep it open, and an end after 10 minutes, so a sign-in that has ended doesn't
 *   watch for long. What changes while it is being checked or read is owed it, one change per sandbox, the latest; past
 *   `LIVE_OWED` it is owed a `hello` instead, so a slow one holds no more than that. All it is owed is checked together
 *   just before it is sent (`mayWatch`): the watcher may still act in the account and may see each sandbox, as
 *   `listSandboxes` decides; one that may no longer watch at all is ended.
 *
 * A frame says which sandbox moved and to what state, nothing else: the console reads the sandbox through the API, as
 * it does anyway, so what it shows of one is always what the API answers it.
 */
import type { computeSchema } from "@kantel/api";
import type { Collection, StoredSandbox } from "./store.ts";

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

/** A change as a watcher gets it, with the sandbox's record. */
export interface PublishedChange {
	readonly change: SandboxChange;
	/**
	 * The record as the change left it (as it last was, for one deleted outright), or, for another gateway's change, as it
	 * is now, read once however many watch: undefined once it is gone. Rejects when it couldn't be read, which is not
	 * "gone": a watcher that can't tell whether it may see the sandbox is sent nothing of it.
	 */
	sandbox(): Promise<StoredSandbox | undefined>;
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
	/** Starts bringing theirs here: `receive` each, and `resync` when it may have missed some (it reconnected). */
	start(receive: (change: SandboxChange) => void, resync: () => void): void;
	stop(): Promise<void> | void;
}

export interface LiveFeed {
	/**
	 * Hands a change made here, with the record it left, to its account's watchers, here and (through the relay) on the
	 * other gateways.
	 */
	publish(change: SandboxChange, sandbox: StoredSandbox): void;
	/**
	 * Adds a watcher of `accountId`'s changes, handing it those of the last `LIVE_RECENT_MS`; answers a function that
	 * removes it.
	 */
	watch(accountId: string, watcher: LiveWatcher): () => void;
	/** How many watchers there are now, for tests. */
	readonly watchers: number;
	/** Ends every watcher and stops the relay. */
	close(): Promise<void>;
}

export interface LiveFeedOptions {
	/** Reads the record of a sandbox another gateway changed, for the watchers' checks. */
	readonly read: (sandboxId: string) => Promise<StoredSandbox | undefined>;
	readonly now: () => number;
	readonly relay?: LiveRelay;
}

/** How long before a watcher comes its list may have been read: longer than its stream takes to open beside that read. */
export const LIVE_RECENT_MS = 5_000;

export function createLiveFeed(options: LiveFeedOptions): LiveFeed {
	const byAccount = new Map<string, Set<LiveWatcher>>();
	let count = 0;
	/** Each sandbox's last change, by its ID, the newest last. */
	const recent = new Map<string, { readonly at: number; readonly published: PublishedChange }>();
	const forgetOld = () => {
		const since = options.now() - LIVE_RECENT_MS;
		for (const [sandboxId, { at }] of recent) {
			if (at > since) return;
			recent.delete(sandboxId);
		}
	};
	const deliver = (published: PublishedChange) => {
		const { sandboxId, accountId } = published.change;
		forgetOld();
		recent.delete(sandboxId);
		recent.set(sandboxId, { at: options.now(), published });
		for (const watcher of byAccount.get(accountId) ?? []) watcher.change(published);
	};
	const receive = (change: SandboxChange) => {
		let read: Promise<StoredSandbox | undefined> | undefined;
		deliver({
			change,
			sandbox: () => {
				read ??= options.read(change.sandboxId);
				return read;
			},
		});
	};
	const resync = () => {
		for (const watchers of byAccount.values()) for (const watcher of watchers) watcher.resync();
	};
	options.relay?.start(receive, resync);
	return {
		publish(change, sandbox) {
			deliver({ change, sandbox: async () => sandbox });
			options.relay?.send(change);
		},
		watch(accountId, watcher) {
			let watchers = byAccount.get(accountId);
			if (watchers === undefined) {
				watchers = new Set();
				byAccount.set(accountId, watchers);
			}
			watchers.add(watcher);
			count += 1;
			forgetOld();
			for (const { published } of recent.values()) {
				if (published.change.accountId === accountId) watcher.change(published);
			}
			let removed = false;
			return () => {
				if (removed) return;
				removed = true;
				count -= 1;
				const held = byAccount.get(accountId);
				held?.delete(watcher);
				if (held?.size === 0) byAccount.delete(accountId);
			};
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
	sandboxes: Collection<StoredSandbox>,
	/** Given each with the record it left, or, for a delete, as it last was. */
	publish: (change: SandboxChange, record: StoredSandbox) => void,
	now: () => number,
	/** Told of the same changes, with the whole record as it was written and as it was before (absent for a new one). */
	onRecord: (record: StoredSandbox, before: StoredSandbox | undefined) => void = () => {},
	/** Told of every write, whatever it changed. */
	onWrite: (record: StoredSandbox) => void = () => {},
): Collection<StoredSandbox> {
	const changed = (record: StoredSandbox, before: StoredSandbox | undefined) => {
		onWrite(record);
		if (
			before !== undefined &&
			before.state === record.state &&
			before.lifecycle === record.lifecycle &&
			before.health === record.health &&
			// A move beginning, going on a phase or ending (not its heartbeat): its API state and `move` change.
			before.moving?.operationId === record.moving?.operationId &&
			before.moving?.phase === record.moving?.phase &&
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
		async update(id, change, expected) {
			// `change` may run more than once: the last run is the one written.
			let before: StoredSandbox | undefined;
			const written = await sandboxes.update(
				id,
				(current) => {
					before = current;
					return change(current);
				},
				expected,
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
			const hello = () => eventText({ type: "hello", at: now() });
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
			const lifetime = setTimeout(() => end(), options.lifetimeMs ?? LIVE_LIFETIME_MS);
			const unwatch = feed.watch(accountId, {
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
			});
			function end() {
				if (ended) return;
				ended = true;
				clearInterval(keepAlive);
				clearTimeout(lifetime);
				unwatch();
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
			write(hello());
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
