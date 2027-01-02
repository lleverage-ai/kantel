/**
 * What removes records in bulk, by their age or with their account (`ExpiryStore`), in memory here and in SQL in
 * `expiry-sql.ts`.
 */
import type { StoredCommand } from "./commands.ts";
import type { StoredEgressEntry } from "./egress.ts";
import type { StoredEvent, StoredEventOutbox } from "./events.ts";
import type { StoredJoinToken } from "./hosts.ts";
import type { StoredIdempotency } from "./idempotency.ts";
import { type MemoryTable, removeSome } from "./memory.ts";
import type { StoredSandbox } from "./sandboxes.ts";
import type { StoredSandboxSamples } from "./usage.ts";
import type { StoredDelivery } from "./webhooks.ts";

/**
 * Removes records nothing can read any more, a small batch at a time, by the indexes the store has for its reads: it has
 * none of its own, as each would cost every write of these busy kinds. Each answers where the next batch begins, or no
 * `next` once there is nothing more to remove for now.
 */
export interface ExpiryWrites {
	/**
	 * Of the oldest records after `afterSeq`, those made before `before` and no longer under way: idempotency keys whose
	 * call was answered or whose claim lapsed before then too, or deliveries no longer `pending`. Records go in as they
	 * are made, so it ends at the first one that is newer.
	 */
	pruneOldest(
		kind: "idempotency" | "deliveries",
		afterSeq: number,
		before: number,
	): Promise<{ readonly removed: number; readonly next?: number }>;
	/**
	 * Unused join tokens after `afterSeq` whose `expiresAt` is at or before `before`. Spent tokens (those with `usedAt`
	 * or `hostId`) are always kept, as host enrolment reads them (`enrolmentOf`).
	 */
	pruneExpiredJoinTokens(
		afterSeq: number,
		before: number,
	): Promise<{ readonly removed: number; readonly next?: number }>;
	/**
	 * The commands, with their output, of the next sandboxes after `afterSandboxId` (`""`: the first) that have any, those
	 * deleted that last ran before `before`, or whose record is gone. A deleted sandbox's commands can't be read.
	 */
	pruneCommandsOfDeleted(
		afterSandboxId: string,
		before: number,
	): Promise<{ readonly removed: number; readonly next?: string }>;
}

/** Removes what would otherwise be kept for ever, and an account's history as it closes. */
export interface ExpiryStore {
	/** Removes what would otherwise be kept for ever (`../expiry.ts`). */
	readonly expiry: ExpiryWrites;
	/**
	 * Deletes up to `limit` records of an account's history collection (`deliveries`, `events`, `eventOutbox`,
	 * `egress` or `sandboxSamples`) directly in the database without loading them into memory; answers how many rows were removed.
	 */
	deleteAccountHistory(
		kind: "deliveries" | "events" | "eventOutbox" | "egress" | "sandboxSamples",
		accountId: string,
		limit: number,
	): Promise<number>;
}

/** `ExpiryWrites` in memory: all there is to remove in one batch. */
function memoryExpiryWrites(
	oldest: { readonly idempotency: MemoryTable<StoredIdempotency>; readonly deliveries: MemoryTable<StoredDelivery> },
	joinTokens: MemoryTable<StoredJoinToken>,
	commands: MemoryTable<StoredCommand>,
	sandboxes: MemoryTable<StoredSandbox>,
): ExpiryWrites {
	return {
		async pruneOldest(kind, afterSeq, before) {
			let removed = 0;
			for (const { seq, record } of oldest[kind].entries()) {
				if (seq <= afterSeq) continue;
				if (record.createdAt >= before) break;
				if ("state" in record ? record.state === "pending" : (record.claimExpiresAt ?? 0) >= before) continue;
				if (oldest[kind].remove(record.id)) removed++;
			}
			return { removed };
		},
		async pruneExpiredJoinTokens(afterSeq, before) {
			let removed = 0;
			for (const { seq, record } of joinTokens.entries()) {
				if (seq <= afterSeq) continue;
				if (record.usedAt !== undefined || record.hostId !== undefined || record.expiresAt > before) continue;
				if (joinTokens.remove(record.id)) removed++;
			}
			return { removed };
		},
		async pruneCommandsOfDeleted(afterSandboxId, before) {
			let removed = 0;
			for (const { record } of commands.entries()) {
				if (record.sandboxId <= afterSandboxId) continue;
				const sandbox = sandboxes.records.get(record.sandboxId);
				const kept =
					sandbox !== undefined &&
					(sandbox.state !== "deleted" || (sandbox.runs.at(-1)?.to ?? sandbox.createdAt) >= before);
				if (!kept && commands.remove(record.id)) removed++;
			}
			return { removed };
		},
	};
}

/** `ExpiryStore` over memory tables: those `expiry` removes from, and those of an account's history. */
export function memoryExpiry({
	commands,
	sandboxes,
	idempotency,
	joinTokens,
	...history
}: {
	readonly commands: MemoryTable<StoredCommand>;
	readonly sandboxes: MemoryTable<StoredSandbox>;
	readonly idempotency: MemoryTable<StoredIdempotency>;
	readonly joinTokens: MemoryTable<StoredJoinToken>;
	readonly deliveries: MemoryTable<StoredDelivery>;
	readonly events: MemoryTable<StoredEvent>;
	readonly eventOutbox: MemoryTable<StoredEventOutbox>;
	readonly egress: MemoryTable<StoredEgressEntry>;
	readonly sandboxSamples: MemoryTable<StoredSandboxSamples>;
}): ExpiryStore {
	return {
		expiry: memoryExpiryWrites({ idempotency, deliveries: history.deliveries }, joinTokens, commands, sandboxes),
		async deleteAccountHistory(kind, accountId, limit) {
			const table: MemoryTable<{ readonly id: string; readonly accountId: string }> = history[kind];
			return removeSome(table, limit, (record) => record.accountId === accountId);
		},
	};
}
