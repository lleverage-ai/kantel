/** What the memory store's parts share. */

/** A record copied in or out, so that what its caller does with it never changes what is kept. */
export const copy = <T>(value: T): T => structuredClone(value);
