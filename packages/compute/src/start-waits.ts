/**
 * Waiting for a sandbox's start. However many calls on this gateway wait for one sandbox, it is read once for all of
 * them each time: as soon as it may have changed (a lifecycle change heard here or through the relay, or the end of work
 * queued on it here), and every `pollMs` besides, for a start that nothing here hears of.
 *
 * It says only what the sandbox has become. Who may use it, whether its host can be reached and what to answer are its
 * caller's to decide (`sandbox-access.ts`), each time it is told.
 */
import type { LiveFeed } from "./live.ts";
import { delay } from "./not-running.ts";
import type { StoredSandbox } from "./store.ts";
import type { GatewayWork } from "./work.ts";

export interface StartWaitsOptions {
	readonly pending: GatewayWork["pending"];
	readonly read: (sandboxId: string) => Promise<StoredSandbox>;
	/** How often a sandbox is read again when nothing is heard of it. */
	readonly pollMs: number;
	readonly live?: Pick<LiveFeed, "position" | "watch">;
}

/** One call's wait for a sandbox's start. */
export interface StartWait {
	/**
	 * The sandbox as read since this last answered, once there is such a read: starting still, or whatever it has become.
	 * Throws what reading it threw. `known` is the sandbox as its caller has it, answered again where `until` (ms since
	 * the epoch) comes first, for its caller to check once more before it gives up. Asked after `until`: "held", unless
	 * the sandbox has been read to be starting no longer.
	 */
	next(known: StoredSandbox, until: number): Promise<StoredSandbox | "held">;
	/** Lets go of it. The sandbox is read no more once every call waiting for it has. */
	end(): void;
}

export interface StartWaits {
	/** Nothing is read until the first `next`. */
	begin(sandbox: Pick<StoredSandbox, "id" | "accountId">): StartWait;
}

/** The reads of one starting sandbox, for every call here that waits for it. */
interface Reader {
	/** The calls that wait for it. */
	waiting: number;
	/** How many reads have ended, so a call can tell whether there is one it hasn't taken. */
	reads: number;
	latest?: StoredSandbox;
	/** What the last read threw. */
	failed?: { readonly error: unknown };
	/** It reads no more: the sandbox starts no longer, its read failed, or nobody waits. */
	ended: boolean;
	/** Wakes each call that sleeps until the next read. */
	readonly wakes: Set<() => void>;
	end(): void;
}

export function createStartWaits({ pending, read, pollMs, live }: StartWaitsOptions): StartWaits {
	const readers = new Map<string, Reader>();

	function startReader(sandboxId: string, accountId: string): Reader {
		/** Something was heard that the last read may have been too early for. */
		let heard = false;
		let wake = () => {};
		const hear = () => {
			heard = true;
			wake();
		};
		const stopWatching = live?.watch(
			accountId,
			{
				change: ({ change }) => {
					if (change.sandboxId === sandboxId) hear();
				},
				resync: hear,
				close: hear,
			},
			live.position(),
		).stop;
		const reader: Reader = {
			waiting: 0,
			reads: 0,
			ended: false,
			wakes: new Set(),
			end() {
				if (reader.ended) return;
				reader.ended = true;
				stopWatching?.();
				readers.delete(sandboxId);
				hear();
			},
		};
		const told = () => {
			reader.reads++;
			for (const wakeCall of [...reader.wakes]) wakeCall();
		};

		/** The queued work whose end is listened for: once each, as it may be listed still when it has ended. */
		let heardWork: Promise<unknown> | undefined;
		const hearWork = () => {
			const work = pending.get(sandboxId);
			if (work === undefined || work === heardWork) return;
			heardWork = work;
			void work.catch(() => undefined).then(hear);
		};

		async function readOn(): Promise<void> {
			while (!reader.ended) {
				hearWork();
				// What is heard while the sandbox is being read has it read again at once.
				if (!heard) {
					const poll = delay(pollMs);
					const woken = new Promise<void>((resolve) => {
						wake = resolve;
					});
					await Promise.race([woken, poll.done]);
					poll.cancel();
				}
				if (reader.ended) return;
				heard = false;
				const sandbox = await read(sandboxId);
				if (reader.ended) return;
				reader.latest = sandbox;
				if (sandbox.state !== "starting") reader.end();
				told();
			}
		}
		void readOn().catch((error: unknown) => {
			if (reader.ended) return;
			reader.failed = { error };
			reader.end();
			told();
		});
		readers.set(sandboxId, reader);
		return reader;
	}

	function begin({ id, accountId }: Pick<StoredSandbox, "id" | "accountId">): StartWait {
		let reader: Reader | undefined;
		let taken = 0;

		const end = () => {
			if (reader === undefined) return;
			reader.waiting--;
			if (reader.waiting === 0) reader.end();
			reader = undefined;
		};
		const join = (): Reader => {
			end();
			const joined = readers.get(id) ?? startReader(id, accountId);
			joined.waiting++;
			taken = 0;
			reader = joined;
			return joined;
		};

		async function next(known: StoredSandbox, until: number): Promise<StoredSandbox | "held"> {
			for (;;) {
				const held = Date.now() >= until;
				if (reader !== undefined && reader.reads !== taken) {
					taken = reader.reads;
					if (reader.failed !== undefined) throw reader.failed.error;
					const { latest } = reader;
					// Past its time, one starting still is no news: others' waits have it read on, which would put off this one's
					// end for good.
					if (latest !== undefined && !(held && latest.state === "starting")) return latest;
				}
				if (held) return "held";
				// One that has ended and been taken was of an earlier start: the sandbox starts again since.
				const current = reader === undefined || reader.ended ? join() : reader;
				if (current.reads !== taken) continue;
				const hold = delay(until - Date.now());
				let wake = () => {};
				const woken = new Promise<void>((resolve) => {
					wake = resolve;
				});
				current.wakes.add(wake);
				await Promise.race([woken, hold.done]);
				current.wakes.delete(wake);
				hold.cancel();
				if (current.reads === taken && Date.now() >= until) return known;
			}
		}

		return { next, end };
	}

	return { begin };
}
