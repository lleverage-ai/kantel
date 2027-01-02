/**
 * A key for one change asked of Kantel (its `Idempotency-Key`): sent again with the same change, that is done once.
 *
 * Not `crypto.randomUUID`, which a page served over plain HTTP (a self-hosted install's) doesn't have.
 */
export const newRequestKey = (): string =>
	Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
