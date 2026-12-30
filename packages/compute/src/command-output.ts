/**
 * How much of a command's output its record keeps: the start of each stream, up to `MAX_OUTPUT_CHARS`. A record is one
 * row of JSON, and the smallest limit on a row among the stores Kantel runs on is a Durable Object's: 8 MB. There a
 * character takes from one byte to six (an ANSI escape is `\u001b`), so output made mostly of those is cut sooner
 * (`MAX_STORED_BYTES`), or the write that records the command's end would be refused with it.
 *
 * Each stream has caps of its own, which nothing else in the record moves. What is kept of one therefore only ever
 * grows, and someone following it by offset never finds that what comes next was put before where they are.
 */
import type { StoredCommand } from "./store.ts";

/** The most of each stream a record keeps. */
export const MAX_OUTPUT_CHARS = 1024 * 1024;
/** The most either stream takes as stored: both, with the rest of the record, fit in a Durable Object's row. */
export const MAX_STORED_BYTES = 3_500_000;
/** The most an end's own words take as stored, after a stream that is full already. */
const MAX_REASON_BYTES = 16 * 1024;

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

/** What a record keeps of a stream: its start, up to the caps. */
export function keptOutput(text: string): { text: string; truncated: boolean } {
	const start = text.slice(0, MAX_OUTPUT_CHARS);
	const kept = start.length * WIDEST <= MAX_STORED_BYTES ? start : storedPrefix(start, MAX_STORED_BYTES).text;
	return { text: kept, truncated: kept.length < text.length };
}

const storedBytes = (text: string): number => storedPrefix(text, Number.POSITIVE_INFINITY).bytes;

/**
 * A command's stream at its end, from what was recorded while it ran and its end's. A real end's starts with what was
 * recorded (its backend keeps the start of each stream), and is kept to the caps, but never to less than was recorded:
 * an older gateway let more by. Any other is an end Kantel made up, such as its result lost, which says why: what was
 * recorded is kept whole, and the reason follows it, past the caps if it must be, so it is never cut off and an attach
 * that has shown what was recorded shows it next.
 */
export function endStream(recorded: string, final: string): { text: string; truncated: boolean } {
	if (final.startsWith(recorded)) {
		const kept = keptOutput(final);
		return kept.text.length >= recorded.length ? kept : { text: recorded, truncated: final.length > recorded.length };
	}
	if (final === "") return { text: recorded, truncated: false };
	const reason = storedPrefix(final, Math.max(MAX_REASON_BYTES, MAX_STORED_BYTES - storedBytes(recorded))).text;
	return {
		text: recorded === "" || recorded.endsWith("\n") ? recorded + reason : `${recorded}\n${reason}`,
		truncated: reason.length < final.length,
	};
}

/** The streams of a command its record has cut (`StoredCommand.cut`), with those `now` cut as well. */
export function cutWith(
	{ cut = [] }: StoredCommand,
	now: { readonly stdout: boolean; readonly stderr: boolean },
): Pick<StoredCommand, "cut"> {
	const all = (["stdout", "stderr"] as const).filter((stream) => now[stream] || cut.includes(stream));
	return all.length === 0 ? {} : { cut: all };
}

/**
 * Whether this stream of a command's was cut, rather than the other: its record says so, or, where its backend or an
 * older gateway cut it, it has as much as they keep (within a character).
 */
export function outputCut(command: StoredCommand, stream: "stdout" | "stderr", utf8Bytes: number): boolean {
	if (!command.truncated) return false;
	return (
		command.cut?.includes(stream) === true ||
		command[stream].length >= MAX_OUTPUT_CHARS ||
		utf8Bytes > MAX_OUTPUT_CHARS - 4
	);
}
