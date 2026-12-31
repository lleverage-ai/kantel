/**
 * Idempotent calls' keys and first answers (`IdempotencyStore`), in memory here and in SQL in `idempotency-sql.ts`.
 */
import type { Collection } from "./collection.ts";
import { type MemoryTable, removeSome } from "./memory.ts";

/**
 * An idempotent call's key, claimed (`insert`) before the call does its work, and then its first answer; its ID is
 * `<caller>:<operation>:<key>`.
 */
export interface StoredIdempotency {
	readonly id: string;
	/**
	 * The answer's JSON, once the first call has answered; absent while it is still working. For an answer that holds a
	 * secret, the JSON of the answer sealed (`secret: "sealed"`), or `null` when it wasn't kept (`"withheld"`).
	 */
	readonly body?: string;
	/** The answer held a secret: kept sealed with the deployment's secrets key, or, with none, not kept. */
	readonly secret?: "sealed" | "withheld";
	/** The SHA-256 of the request it was for (path parameters, query and body); absent on keys kept before. */
	readonly fingerprint?: string;
	readonly createdAt: number;
	/** While it is working: who holds the claim (a random ID), so only the holder renews it. */
	readonly claim?: string;
	/**
	 * While it is working: when the claim lapses unless the holder renews it, so a gateway that died mid-call doesn't
	 * hold the key for ever; another call may then take the claim over.
	 */
	readonly claimExpiresAt?: number;
}

/** The idempotency keys. */
export interface IdempotencyStore {
	readonly idempotency: Collection<StoredIdempotency>;
	/**
	 * Deletes up to `limit` idempotency records whose ID starts with `prefix` directly in the database without loading
	 * the deployment's idempotency records into memory; answers how many rows were removed.
	 */
	deleteIdempotencyByPrefix(prefix: string, limit: number): Promise<number>;
}

/** `IdempotencyStore` over a memory table. */
export const memoryIdempotency = (idempotency: MemoryTable<StoredIdempotency>): IdempotencyStore => ({
	idempotency: idempotency.collection,
	deleteIdempotencyByPrefix: async (prefix, limit) =>
		removeSome(idempotency, limit, (record) => record.id.startsWith(prefix)),
});
