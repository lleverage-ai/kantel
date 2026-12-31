/**
 * How long a value from a host's message would be as JSON, for counting what waits (`createPump`): never less than it
 * is, but for a string that isn't the base64 it should be (`BASE64`), and without making the text, which for a
 * command's output is as much again to allocate as the output.
 */

/** A command's output, in an `exec.output` event: base64, so nothing in it is escaped, and its length is enough. */
const BASE64: ReadonlySet<string> = new Set(["stdout", "stderr"]);
/** The longest a number is, such as -1.2345678901234567e-308. */
const LONGEST_NUMBER = 25;
/** What JSON escapes, at most as six characters: quotes, backslashes, control characters and halves of a pair. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is looked for.
const ESCAPED = /["\\\u0000-\u001f\ud800-\udfff]/;

function textSize(text: string): number {
	let size = text.length + 2;
	if (!ESCAPED.test(text)) return size;
	for (let at = 0; at < text.length; at += 1) if (ESCAPED.test(text.charAt(at))) size += 5;
	return size;
}

function numberSize(value: number): number {
	if (!Number.isInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) return LONGEST_NUMBER;
	// One more digit than its logarithm says, whose last bit may be wrong.
	return value < 10 ? 1 : Math.floor(Math.log10(value)) + 2;
}

export function jsonSize(value: unknown): number {
	if (typeof value === "string") return textSize(value);
	if (typeof value === "number") return numberSize(value);
	// `false`, and more than `true` or `null`.
	if (typeof value !== "object" || value === null) return 5;
	let size = 2;
	if (Array.isArray(value)) {
		for (const each of value) size += jsonSize(each) + 1;
		return size;
	}
	const fields = value as { readonly [key: string]: unknown };
	for (const key in fields) {
		const each = fields[key];
		size += textSize(key) + 2 + (typeof each === "string" && BASE64.has(key) ? each.length + 2 : jsonSize(each));
	}
	return size;
}
