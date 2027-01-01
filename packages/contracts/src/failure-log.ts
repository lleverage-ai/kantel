// What a log line says of a failure nobody expected: its kind, and where in the code it was thrown. Never its message,
// which can hold what a request or a record did.

import { isKantelError } from "./common.ts";

/** How many of a failure's frames are logged, from where it was thrown. */
const FRAMES = 6;

/** What kind of failure it is: a KantelError's code, a driver's (`23505`, `ECONNRESET`), or its class. */
export function failureKind(error: unknown): string {
	if (isKantelError(error)) return error.code;
	if (!(error instanceof Error)) return typeof error;
	const { code } = error as { readonly code?: unknown };
	const name = error.name || "Error";
	return typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code) ? `${name} ${code}` : name;
}

/** Where it was thrown, as " at f (file.ts:1:2) < g (…)": files by name alone. Empty when it doesn't say. */
export function failurePlace(error: unknown): string {
	if (!(error instanceof Error) || typeof error.stack !== "string") return "";
	// After its message, which a stack starts with, and which may be of several lines.
	const frames = error.stack
		.slice(Math.max(0, error.stack.indexOf(error.message)) + error.message.length)
		.split("\n")
		.map((line) => /^\s*at (?:async )?(?:([\w$.<>#[\] ]+) \()?(?:.*[/\\])?([^/\\()]+:\d+:\d+)\)?$/.exec(line))
		.flatMap((frame) => (frame === null ? [] : [frame[1] === undefined ? frame[2] : `${frame[1]} (${frame[2]})`]))
		.slice(0, FRAMES);
	return frames.length === 0 ? "" : ` at ${frames.join(" < ")}`;
}

/** A reference to log under what a caller isn't told, and to tell them. */
export const failureReference = (): string => `err_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;

/** Logs a failure of `what` that nobody expected, and answers the reference it is logged under, for its caller. */
export function logFailure(what: string, error: unknown): string {
	const reference = failureReference();
	console.error(`kantel: ${what} failed, ${reference}: ${failureKind(error)}${failurePlace(error)}`);
	return reference;
}
