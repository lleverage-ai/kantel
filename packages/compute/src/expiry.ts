/**
 * What is removed once nothing can read it (`ExpiryWrites`): idempotency keys past any client's retries, finished webhook
 * deliveries past what the API shows, expired signed file URLs, and deleted sandboxes' commands with their output.
 * Without it the store would keep them for ever.
 */
import { IDEMPOTENCY_TTL_MS } from "./idempotency.ts";
import type { ComputeStore } from "./store.ts";
import { HOUR_MS } from "./util.ts";
import { DELIVERY_RETENTION_MS } from "./webhooks.ts";
import type { GatewayWork } from "./work.ts";

/** How long a deleted sandbox's commands are kept, from its last run's end. */
const DELETED_COMMANDS_KEPT_MS = 24 * HOUR_MS;
/** How many expired file URLs are removed at a time. */
const FILE_URLS_BATCH = 100;
/** Between two batches, for the calls waiting meanwhile. */
const PAUSE_MS = 50;

export interface Expiry {
	/**
	 * Removes what is past its time, at most once an hour, in the background: batch after batch until none is left, one
	 * kind's failure left to the next hour. Two gateways at it at once remove the same records, which does no harm.
	 */
	sweepExpired(): void;
}

export function createExpiry(options: {
	readonly store: Pick<ComputeStore, "expiry" | "pruneExpiredFileUrls">;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing" | "pauseUnlessClosed">;
}): Expiry {
	const { now } = options;
	const { store } = options;
	const { expiry } = store;
	const { closed, keepGoing, pauseUnlessClosed } = options.work;
	let sweptAt = Number.NEGATIVE_INFINITY;
	let sweeping = false;

	async function untilDone<At>(
		first: At,
		batch: (at: At) => Promise<{ readonly removed: number; readonly next?: At }>,
	): Promise<number> {
		let removed = 0;
		for (let at: At | undefined = first; at !== undefined && !closed.aborted; ) {
			const done: { readonly removed: number; readonly next?: At } = await batch(at);
			removed += done.removed;
			at = done.next;
			if (at !== undefined) await pauseUnlessClosed(PAUSE_MS);
		}
		return removed;
	}

	const kinds: readonly (readonly [string, () => Promise<number>])[] = [
		["idempotency keys", () => untilDone(0, (at) => expiry.pruneOldest("idempotency", at, now() - IDEMPOTENCY_TTL_MS))],
		[
			"finished deliveries",
			() => untilDone(0, (at) => expiry.pruneOldest("deliveries", at, now() - DELIVERY_RETENTION_MS)),
		],
		["expired join tokens", () => untilDone(0, (at) => expiry.pruneExpiredJoinTokens(at, now()))],
		[
			"expired file URLs",
			() =>
				untilDone(now(), async (before) => {
					const removed = await store.pruneExpiredFileUrls(before, FILE_URLS_BATCH);
					return { removed, ...(removed < FILE_URLS_BATCH ? {} : { next: before }) };
				}),
		],
		[
			"commands of deleted sandboxes",
			() => untilDone("", (at) => expiry.pruneCommandsOfDeleted(at, now() - DELETED_COMMANDS_KEPT_MS)),
		],
	];

	async function sweep(): Promise<void> {
		for (const [what, prune] of kinds) {
			try {
				const removed = await prune();
				if (removed > 0) console.log(`kantel: removed ${removed} ${what} past their time`);
			} catch (error) {
				console.error(`kantel: could not remove ${what} past their time`, error);
			}
		}
	}

	return {
		sweepExpired() {
			if (sweeping || now() - sweptAt < HOUR_MS) return;
			sweeping = true;
			sweptAt = now();
			keepGoing(
				sweep().finally(() => {
					sweeping = false;
				}),
				"expiry",
			);
		},
	};
}
