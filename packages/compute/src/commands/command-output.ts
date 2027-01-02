/**
 * How much of a command's output its record keeps: the start of each stream, up to `MAX_OUTPUT_CHARS`. A record is one
 * row of JSON, and the smallest limit on a row among the stores Kantel runs on is a Durable Object's: 8 MB. There a
 * character takes from one byte to six (an ANSI escape is `\u001b`), so output made mostly of those is cut sooner
 * (`MAX_STORED_BYTES`), or the write that records the command's end would be refused with it.
 *
 * Each stream has caps of its own, which nothing else in the record moves. What is kept of one therefore only ever
 * grows, and someone following it by offset never finds that what comes next was put before where they are.
 */
import { KantelError } from "@kantel/contracts";
import type { CommandOutputPart, CommandOutputRange } from "../backend.ts";
import type { StoredCommand } from "../store.ts";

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

/** The start of a stream that fits the caps. */
export function withinCaps(text: string): string {
	const start = text.slice(0, MAX_OUTPUT_CHARS);
	return start.length * WIDEST <= MAX_STORED_BYTES ? start : storedPrefix(start, MAX_STORED_BYTES).text;
}

const storedBytes = (text: string): number => storedPrefix(text, Number.POSITIVE_INFINITY).bytes;

export type CommandStream = "stdout" | "stderr";

/** A command without its output. */
export type CommandHead = Omit<StoredCommand, CommandStream | "truncated" | "cut">;

/** A command without its output, but with how much of each stream its record has (`cut`): all a check of it needs. */
export type SizedCommand = Omit<StoredCommand, CommandStream>;

/** The characters its record has of a command's output, as it said when they were written. */
export const recordedSize = ({ cut }: SizedCommand): number => (cut?.stdout?.length ?? 0) + (cut?.stderr?.length ?? 0);

/** Whether a failed read of a command's output says its sandbox keeps none, or none of this command's. */
export const outputUnkept = (error: unknown): boolean =>
	error instanceof KantelError && (error.code === "not_supported" || error.code === "not_found");

/** A command as a list has it: with only the end of each stream, and whether that left any out (`outputCut`). */
export type ListedCommand = CommandHead & Pick<StoredCommand, CommandStream | "truncated"> & { outputCut: boolean };

const isWithin = (byte: number | undefined): boolean => byte !== undefined && (byte & 0xc0) === 0x80;

/** The end of `text` that fits in `max` bytes of UTF-8, in whole characters. */
export function outputEnd(text: string, max: number): string {
	const bytes = new TextEncoder().encode(text);
	let from = Math.max(0, bytes.byteLength - max);
	if (from === 0) return text;
	while (isWithin(bytes[from])) from++;
	return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes.subarray(from));
}

/** A command read whole, as a list has it. */
export function listed(command: StoredCommand, outputBytes: number): ListedCommand {
	const { cut: _, ...rest } = command;
	const stdout = outputEnd(command.stdout, outputBytes);
	const stderr = outputEnd(command.stderr, outputBytes);
	return { ...rest, stdout, stderr, outputCut: stdout !== command.stdout || stderr !== command.stderr };
}

/** What a record keeps of a stream, and whether some of the stream was left out. */
interface Kept {
	readonly text: string;
	readonly cut: boolean;
}

/**
 * Whether a stream is as long as a backend, or an older gateway, keeps one: 1 MiB, less what is left of a character, or
 * more of it where bytes that weren't UTF-8 were replaced.
 */
const filled = (text: string): boolean =>
	text.length >= MAX_OUTPUT_CHARS || new TextEncoder().encode(text).byteLength > MAX_OUTPUT_CHARS - 4;

/**
 * What the record keeps of a stream that is `now` this long: its start, up to the caps, but never less than it has, as an
 * older gateway let more by. This alone judges whether it is cut, by what there is of it: `backendCut` says its backend
 * cut one of the command's streams before that.
 */
function kept(command: StoredCommand, stream: CommandStream, now: string, backendCut: boolean): Kept {
	const recorded = command[stream];
	const fits = withinCaps(now);
	const text = fits.length > recorded.length ? fits : recorded;
	// A reading from before what is recorded says nothing of its end.
	if (text === recorded && !now.startsWith(recorded)) return { text, cut: outputCut(command, stream) };
	return { text, cut: text.length < now.length || (backendCut && filled(now)) };
}

/**
 * A stream at its command's end. A real end's starts with what was recorded (its backend keeps the start of each stream).
 * Any other is an end Kantel made up, such as its result lost, which says why: what was recorded is kept whole, and the
 * reason follows it, past the caps if it must be, so it is never cut off and an attach that has shown what was recorded
 * shows it next.
 */
function ended(command: StoredCommand, stream: CommandStream, final: string, backendCut: boolean): Kept {
	const recorded = command[stream];
	if (final.startsWith(recorded)) return kept(command, stream, final, backendCut);
	const cut = outputCut(command, stream);
	if (final === "") return { text: recorded, cut };
	const reason = storedPrefix(final, Math.max(MAX_REASON_BYTES, MAX_STORED_BYTES - storedBytes(recorded))).text;
	const joined = recorded === "" || recorded.endsWith("\n") ? recorded + reason : `${recorded}\n${reason}`;
	return { text: joined, cut: cut || reason.length < final.length };
}

/** A command's output as its record keeps it: of one still running (`kept`), or at its end (`ended`). */
export function recordOutput(
	command: StoredCommand,
	now: { readonly stdout: string; readonly stderr: string; readonly truncated?: boolean },
	at: "running" | "end",
): Pick<StoredCommand, "stdout" | "stderr" | "truncated" | "cut"> {
	const running = at === "running";
	const backendCut = now.truncated === true;
	const judge = (stream: CommandStream) => {
		const { text, cut } = (running ? kept : ended)(command, stream, now[stream], backendCut);
		// Readings of a running command may come out of order, so what one has shown to be cut stays so until its end.
		return { text, said: { length: text.length, cut: cut || (running && command.cut?.[stream]?.cut === true) } };
	};
	const [stdout, stderr] = [judge("stdout"), judge("stderr")];
	// Said to be truncated before, and this isn't the whole of it at its end, to say otherwise.
	const whole = !running && now.stdout.startsWith(command.stdout) && now.stderr.startsWith(command.stderr);
	return {
		stdout: stdout.text,
		stderr: stderr.text,
		truncated: backendCut || stdout.said.cut || stderr.said.cut || (command.truncated && !whole),
		cut: { stdout: stdout.said, stderr: stderr.said },
	};
}

/** A command's stderr with `note`, which says why Kantel ended it, after all that is kept: past the caps if it must be. */
export function noted(command: StoredCommand, note: string): Pick<StoredCommand, "stderr" | "cut"> {
	const stderr = `${command.stderr}${note}`;
	return {
		stderr,
		cut: { ...command.cut, stderr: { length: stderr.length, cut: outputCut(command, "stderr") } },
	};
}

/**
 * Whether this stream of a command's was cut, rather than the other. Its record says (`StoredCommand.cut`). One longer
 * than that was said of, or of which nothing was, is an older gateway's: there, one as long as it or a backend keeps.
 */
export function outputCut(command: StoredCommand, stream: CommandStream): boolean {
	if (!command.truncated) return false;
	const said = command.cut?.[stream];
	if (said?.cut === true || said?.length === command[stream].length) return said.cut;
	return filled(command[stream]);
}

/**
 * A part of a command's stream as its record holds it (`stdout` or `stderr`): as much of its start as a record keeps
 * (`keptOutput`), and what followed it when Kantel ended the command.
 */
export function recordedOutput(
	command: StoredCommand,
	stream: "stdout" | "stderr",
	range: CommandOutputRange,
): CommandOutputPart {
	const text = command[stream];
	const bytes = new TextEncoder().encode(text);
	const tail = range.last !== undefined && range.last > 0;
	const offset = tail ? Math.max(0, bytes.byteLength - range.last) : Math.min(range.offset, bytes.byteLength);
	const end = tail ? bytes.byteLength : Math.min(offset + range.length, bytes.byteLength);
	const truncated = outputCut(command, stream);
	return {
		bytes: bytes.subarray(offset, end),
		offset,
		size: bytes.byteLength,
		ended: command.state !== "running",
		truncated,
		limit: truncated ? Math.min(MAX_OUTPUT_CHARS, bytes.byteLength) : MAX_OUTPUT_CHARS,
	};
}
