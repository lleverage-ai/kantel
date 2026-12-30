/**
 * How much of a command's output its record keeps. A record is one row of JSON, and the smallest limit on a row among
 * the stores Kantel runs on is a Durable Object's: 8 MB. So a stream is measured as it is stored there, where a
 * character takes from one byte to six (an ANSI escape is `\u001b`), not in characters.
 *
 * Each stream has a cap of its own, which nothing else in the record moves. What is kept of one therefore only ever
 * grows, and someone following it by offset never finds that what comes next was put before where they are.
 */
import type { StoredCommand } from "./store.ts";

/** The most of each stream a record keeps, in bytes as stored: for plain text, as many characters. */
export const MAX_OUTPUT_BYTES = 1024 * 1024;

/** The most bytes one character takes as stored. */
const WIDEST = 6;

/** The bytes the character at `at` takes in JSON as UTF-8. A surrogate pair is counted at its first half, as one. */
function storedWidth(text: string, at: number): number {
	const code = text.charCodeAt(at);
	if (code < 0x20) return code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
	if (code < 0x80) return code === 0x22 || code === 0x5c ? 2 : 1;
	if (code < 0x800) return 2;
	if (code < 0xd800 || code > 0xdfff) return 3;
	return isPair(text, at) ? 4 : 6;
}

const isPair = (text: string, at: number): boolean => {
	const [high, low] = [text.charCodeAt(at), text.charCodeAt(at + 1)];
	return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
};

/** The start of `text` that takes at most `max` bytes as stored, never half a surrogate pair, and how many it takes. */
export function storedPrefix(text: string, max: number): { readonly text: string; readonly bytes: number } {
	let bytes = 0;
	for (let at = 0; at < text.length; ) {
		const width = storedWidth(text, at);
		if (bytes + width > max) return { text: text.slice(0, at), bytes };
		bytes += width;
		at += width === 4 ? 2 : 1;
	}
	return { text, bytes };
}

/** What a record keeps of a stream: its start, up to the cap. */
export function keptOutput(text: string): { text: string; truncated: boolean } {
	if (text.length * WIDEST <= MAX_OUTPUT_BYTES) return { text, truncated: false };
	const kept = storedPrefix(text, MAX_OUTPUT_BYTES).text;
	return { text: kept, truncated: kept.length < text.length };
}

/** Whether this stream of a command's is one its record cut, rather than the other: it filled its cap. */
export const outputCut = (command: StoredCommand, stream: "stdout" | "stderr"): boolean =>
	command.truncated && storedPrefix(command[stream], Number.POSITIVE_INFINITY).bytes > MAX_OUTPUT_BYTES - WIDEST;
