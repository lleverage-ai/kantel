/** What the memory store's parts share. */

/**
 * Copies a record on its way in or out of the store. Without that, a caller that changed the record it holds would
 * change what the store keeps.
 */
export const copy = <T>(value: T): T => structuredClone(value);
