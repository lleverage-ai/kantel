// IDs and secrets for what is made while the samples are open.

let counter = 0;
export const nextId = (prefix: string): string => {
	counter += 1;
	const tail = (Date.now() + counter * 7_919).toString(36).slice(-8);
	return `${prefix}_${tail}${counter.toString(36)}`;
};

/** A secret the fixtures hand out once: not a real credential. */
export const fakeSecret = (prefix: string): string =>
	`${prefix}${Array.from({ length: 32 }, (_, at) => "abcdefghjkmnpqrstuvwxyz23456789"[(at * 7 + counter * 3) % 31]).join("")}`;
