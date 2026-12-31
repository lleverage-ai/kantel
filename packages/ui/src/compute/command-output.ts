// Reading what a command printed: the end of each stream first, a page at a time from there, and what it adds while it
// runs. One page of each stream is ever held, however much there is, so none of it grows with the output.

import { gotNoAnswer } from "../primitives/load.ts";
import type {
	CommandEnd,
	CommandOutputPart,
	CommandOutputSource,
	CommandStream,
	OutputRange,
} from "./compute-model.ts";

/** The most of a stream read and shown at once, in bytes. */
export const OUTPUT_PAGE = 64 * 1024;
export const STREAMS: readonly CommandStream[] = ["stdout", "stderr"];
/** How long after a follow that failed, or said nothing new, the next is asked for. */
const AGAIN_MS = 5_000;
const IDLE_MS = 1_000;

/** Part of a stream as text: bytes `from` to `to` of the `size` there were when it was read. */
export interface OutputPage {
	readonly text: string;
	readonly from: number;
	readonly to: number;
	readonly size: number;
	readonly truncated: boolean;
}

export type OutputPages = { readonly [stream in CommandStream]?: OutputPage };

const goesOn = (byte: number | undefined): boolean => byte !== undefined && (byte & 0xc0) === 0x80;

/** A part's whole characters: a cut may fall inside one, at either end, and a running command may not have ended one. */
export function pageOf({ bytes, offset, size, truncated }: CommandOutputPart): OutputPage {
	let start = 0;
	if (offset > 0) while (start < 4 && goesOn(bytes[start])) start++;
	let end = bytes.length;
	let lead = end - 1;
	while (lead > end - 4 && goesOn(bytes[lead])) lead--;
	const first = bytes[lead] ?? 0;
	const width = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
	if (lead + width > end) end = Math.max(start, lead);
	const text = new TextDecoder().decode(bytes.subarray(start, end));
	return { text, from: offset + start, to: offset + end, size, truncated };
}

type Read = (stream: CommandStream, range: OutputRange) => Promise<CommandOutputPart>;

/** The page of a stream that ends at `to`. */
export async function pageBefore(read: Read, stream: CommandStream, to: number): Promise<OutputPage> {
	const offset = Math.max(0, to - OUTPUT_PAGE);
	return pageOf(await read(stream, { offset, length: Math.max(1, to - offset) }));
}

/** The page of a stream that starts at `from`. */
export const pageAfter = async (read: Read, stream: CommandStream, from: number): Promise<OutputPage> =>
	pageOf(await read(stream, { offset: from, length: OUTPUT_PAGE }));

/** A stream's last page. A gateway from before `last` answers its first instead, which says where the last is. */
export async function lastPage(read: Read, stream: CommandStream): Promise<OutputPage> {
	const part = await read(stream, { offset: 0, length: OUTPUT_PAGE, last: OUTPUT_PAGE });
	return part.offset + part.bytes.length < part.size ? pageBefore(read, stream, part.size) : pageOf(part);
}

/** Whether a page is the stream's last: all but, at most, the start of a character that was never ended. */
export const isLast = (page: OutputPage): boolean => page.size - page.to < 4;

/** A page with what came after it, no longer than one. */
export function joined(page: OutputPage, next: OutputPage): OutputPage {
	const { size, truncated } = next;
	const text = new TextEncoder().encode(page.text + next.text);
	const over = Math.max(0, text.length - OUTPUT_PAGE);
	return pageOf({ bytes: text.subarray(over), offset: next.to - (text.length - over), size, truncated });
}

const pause = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
		if (signal.aborted) done();
	});

/**
 * Follows a running command from the last page of what it has printed until it ends, giving `onPages` each stream's last
 * page as it changes. It answers how the command ended, or undefined once `signal` lets it go, and whether its pages are
 * the `whole` of what it printed: not where there is more before them, nor where the end came without a stream (it
 * couldn't be read then) or without all of it. A call that gets no answer is made again; one that is refused throws.
 */
export async function followOutput(
	source: CommandOutputSource,
	sandboxId: string,
	commandId: string,
	onPages: (pages: OutputPages) => void,
	signal: AbortSignal,
): Promise<{ readonly end: CommandEnd; readonly pages: OutputPages; readonly whole: boolean } | undefined> {
	const read: Read = (stream, range) => source.read(sandboxId, commandId, stream, range, signal);
	let pages: { [stream in CommandStream]?: OutputPage } = {};
	while (!signal.aborted) {
		try {
			await Promise.all(
				STREAMS.map(async (stream) => {
					pages[stream] ??= await lastPage(read, stream);
				}),
			);
			if (signal.aborted) return undefined;
			onPages({ ...pages });
			const from = { stdout: pages.stdout?.to ?? 0, stderr: pages.stderr?.to ?? 0 };
			const answer = await source.follow(sandboxId, commandId, from, signal);
			if (signal.aborted) return undefined;
			const running = answer.end.state === "running";
			let more = false;
			for (const stream of STREAMS) {
				const [page, part] = [pages[stream], answer[stream]];
				if (page === undefined || part === undefined) continue;
				const next = pageOf(part);
				more ||= next.to > page.to;
				// More than a page behind, it goes to the end rather than reading its way there.
				const behind = running && part.size - next.to > OUTPUT_PAGE;
				pages = { ...pages, [stream]: behind ? undefined : joined(page, next) };
			}
			if (!running) {
				const whole = STREAMS.every((stream) => {
					const page = pages[stream];
					return answer[stream] !== undefined && page !== undefined && page.from === 0 && isLast(page);
				});
				return { end: answer.end, pages, whole };
			}
			if (!more && STREAMS.some((stream) => answer[stream] !== undefined)) await pause(IDLE_MS, signal);
		} catch (error) {
			if (signal.aborted) return undefined;
			if (!gotNoAnswer(error)) throw error;
			await pause(AGAIN_MS, signal);
		}
	}
	return undefined;
}
