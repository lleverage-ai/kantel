/** The first check of anything a host sent: that it is an object at all. */

/** A payload a host sent that is an object, which is all its type claims until it's checked further. */
export const isObject = <T>(value: T): value is NonNullable<T> & object => typeof value === "object" && value !== null;
