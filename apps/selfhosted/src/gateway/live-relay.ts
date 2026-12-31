// Sandboxes' live changes between gateway replicas over one database (`LiveRelay`, @kantel/compute's live.ts), on
// Postgres's LISTEN/NOTIFY: a change one replica makes is NOTIFY'd on the schema's channel, and every other replica,
// LISTENing on a connection of its own, hands it to the consoles watching it. Nothing new to run or open: the database
// the replicas share carries it. A change that came from this replica is left alone when it comes back (it was handed
// over here already).
//
// NOTIFY keeps nothing for a listener that wasn't there, and one that is refused reaches nobody, so a relay says when it
// may have missed some (`resync`), and the consoles read again:
// - its listening connection was opened again after a drop;
// - a replica's changes are numbered, and one is missing. Each replica says its latest number every `BEAT_MS`, so the
//   last of them going missing shows too;
// - a replica fell silent without a word: it may have written a change it never sent.
// Its own beat coming back is how it knows its listening connection still hears: one that doesn't is opened again.
import { createHash, randomUUID } from "node:crypto";
import type { LiveRelay, SandboxChange } from "@kantel/compute";
import type pg from "pg";

/** The pauses before each reconnection of the listener while it keeps failing; the last repeats. */
const RETRY_MS = [500, 1_000, 2_000, 5_000, 10_000];

/** The channel for a schema: a database may hold several deployments, one schema each, and each hears only its own. */
export function liveChannel(schema: string): string {
	return `kantel_live_${createHash("sha256").update(schema).digest("hex").slice(0, 16)}`;
}

/** How often a replica says how many changes it has sent. */
export const BEAT_MS = 10_000;

/** A replica not heard for this many beats has gone. */
const SILENT_BEATS = 3;

interface Notice {
	readonly origin: string;
	/** The change's number among its replica's, from 1; the latest's, without a change. Absent from an older gateway. */
	readonly seq?: number;
	/** Absent: a beat. */
	readonly change?: SandboxChange;
}

/** A notice another replica sent, or undefined for anything else. */
export function noticeOf(payload: string | undefined): Notice | undefined {
	if (payload === undefined) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(payload);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const notice = value as {
		origin?: unknown;
		seq?: unknown;
		change?: Partial<Record<keyof SandboxChange, unknown>>;
	};
	const { origin, seq, change } = notice;
	if (typeof origin !== "string" || (seq !== undefined && typeof seq !== "number")) return undefined;
	if (change === undefined) return seq === undefined ? undefined : { origin, seq };
	if (typeof change !== "object" || change === null) return undefined;
	if (typeof change.sandboxId !== "string" || typeof change.accountId !== "string") return undefined;
	if (typeof change.state !== "string" || typeof change.at !== "number") return undefined;
	if (change.previousState !== undefined && typeof change.previousState !== "string") return undefined;
	return {
		origin,
		...(seq === undefined ? {} : { seq }),
		change: {
			sandboxId: change.sandboxId,
			accountId: change.accountId,
			state: change.state as SandboxChange["state"],
			...(change.previousState === undefined ? {} : { previousState: change.previousState as SandboxChange["state"] }),
			at: change.at,
		},
	};
}

export interface PostgresLiveRelayOptions {
	readonly schema: string;
	/** Sends one statement on the pool the gateway already has. */
	readonly query: (text: string, values: readonly unknown[]) => Promise<unknown>;
	/** A new connection of its own, for LISTEN (a pooled one would be handed to others). */
	readonly connect: () => pg.Client;
	readonly log: (message: string) => void;
	readonly retryMs?: readonly number[];
	/** Whether another gateway replica is live now; absent, assumes one may be. */
	readonly hasPeers?: () => boolean;
}

export function postgresLiveRelay(options: PostgresLiveRelayOptions): LiveRelay {
	const channel = liveChannel(options.schema);
	const origin = randomUUID();
	const retry = options.retryMs ?? RETRY_MS;
	let client: pg.Client | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let beats: ReturnType<typeof setInterval> | undefined;
	let stopped = false;
	let failures = 0;
	/** The changes sent so far: the latest's number. */
	let sent = 0;
	let waiting: string[] = [];
	let sending = false;
	/** Sends what waits, a statement at a time: two at once could arrive in either order, and read as a gap. */
	const flush = async () => {
		if (sending) return;
		sending = true;
		while (!stopped && waiting.length > 0) {
			const payloads = waiting;
			waiting = [];
			try {
				await options.query("SELECT pg_notify($1, payload) FROM unnest($2::text[]) AS payload", [channel, payloads]);
			} catch (error) {
				// Lost, and not sent again: the next beat's number tells the others.
				options.log(`[gateway] live: NOTIFY failed: ${(error as Error).message}`);
			}
		}
		sending = false;
	};
	const notify = (notice: Omit<Notice, "origin">) => {
		waiting.push(JSON.stringify({ origin, ...notice } satisfies Notice));
		void flush();
	};
	return {
		send(change) {
			if (stopped) return;
			sent += 1;
			notify({ seq: sent, change });
		},
		start(receive, resync, watching) {
			/** Each other replica's latest number heard, and when. */
			const heard = new Map<string, { readonly seq: number; readonly at: number }>();
			/** Drops the listening connection, for another; absent while none listens. */
			let deaf: (() => void) | undefined;
			/** A beat sent while it was listening hasn't come back. */
			let unheard = false;
			const take = (notice: Notice) => {
				if (notice.origin === origin) {
					if (notice.change === undefined) unheard = false;
					return;
				}
				const { seq, change } = notice;
				if (change !== undefined) receive(change);
				if (seq === undefined) return;
				// One not heard before may have sent some that never came, unless this is its first.
				const last = heard.get(notice.origin)?.seq ?? 0;
				heard.set(notice.origin, { seq, at: performance.now() });
				if (seq !== (change === undefined ? last : last + 1)) resync();
			};
			beats = setInterval(() => {
				// Skip periodic beats when nobody is watching here and no other replica is live or recently heard.
				const needed = (watching?.() ?? true) || (options.hasPeers?.() ?? true) || heard.size > 0;
				if (!needed) {
					unheard = false;
					return;
				}
				if (unheard) deaf?.();
				unheard = deaf !== undefined;
				notify({ seq: sent });
				if (deaf === undefined) return;
				const gone = [...heard].filter(([, { at }]) => at < performance.now() - SILENT_BEATS * BEAT_MS);
				for (const [replica] of gone) heard.delete(replica);
				if (gone.length > 0) resync();
			}, BEAT_MS);
			beats.unref?.();
			const listen = async () => {
				if (stopped) return;
				const own = options.connect();
				client = own;
				let dropped = false;
				const drop = (why: string) => {
					if (dropped) return;
					dropped = true;
					if (client === own) client = undefined;
					deaf = undefined;
					unheard = false;
					void own.end().catch(() => undefined);
					if (stopped) return;
					const wait = retry[Math.min(failures, retry.length - 1)] ?? 1_000;
					failures += 1;
					options.log(`[gateway] live: the listening connection ${why}; again in ${wait} ms`);
					timer = setTimeout(() => {
						timer = undefined;
						void listen();
					}, wait);
					timer.unref?.();
				};
				own.on("error", (error) => drop(`failed (${error.message})`));
				own.on("end", () => drop("closed"));
				own.on("notification", (message) => {
					if (message.channel !== channel) return;
					const notice = noticeOf(message.payload);
					if (notice !== undefined) take(notice);
				});
				try {
					await own.connect();
					await own.query(`LISTEN ${channel}`);
				} catch (error) {
					drop(`didn't open (${(error as Error).message})`);
					return;
				}
				if (stopped) {
					void own.end().catch(() => undefined);
					return;
				}
				failures = 0;
				deaf = () => drop("no longer hears");
				// Those it couldn't hear meanwhile weren't silent: the next beat of each says whether it missed any.
				for (const [replica, { seq }] of heard) heard.set(replica, { seq, at: performance.now() });
				// What came while nobody was listening is lost: the watchers read again. The first LISTEN too, as watchers may
				// have come while it failed to open; with none yet, it tells nobody anything.
				resync();
			};
			void listen();
		},
		async stop() {
			stopped = true;
			if (timer !== undefined) clearTimeout(timer);
			if (beats !== undefined) clearInterval(beats);
			const own = client;
			client = undefined;
			await own?.end().catch(() => undefined);
		},
	};
}
