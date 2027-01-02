/** A sandbox's file as a stream, over a file stream of its host's (`sandbox.files.open`). */
import type { FileStream } from "@kantel/compute";
import { type ErrorCode, KantelError } from "@kantel/contracts";
import { HostCallError } from "./host-call-error.ts";
import { kantelErrorFromHost } from "./host-errors.ts";
import { HOST_DISCONNECTED } from "./hub-connections.ts";
import type { FileStreamHandle, PortSink } from "./hub-streams.ts";
import type { SandboxAt } from "./placement-records.ts";
import {
	FILE_STREAM_ACK_BYTES,
	FILE_STREAM_FRAME_MAX_BYTES,
	FILE_STREAM_FRAMES_MAX,
	FILE_STREAM_WINDOW_BYTES,
} from "./protocol.ts";
import type { HostsService } from "./service.ts";

const ERROR_CODES: ReadonlySet<string> = new Set<ErrorCode>([
	"invalid",
	"not_found",
	"forbidden",
	"conflict",
	"expired",
	"refused",
	"exhausted",
	"unavailable",
	"aborted",
	"not_supported",
]);

/**
 * How a file stream ended, from the host's `stream.close` reason: `ok <size>`, the size; `error <code>: <message>`, the
 * error, its code as a call's answer from a host has it (`kantelErrorFromHost`). Any other end (the host gone, the stream cut
 * short) is `unavailable`: the bytes didn't all arrive.
 */
export function fileStreamEnd(reason: string): { readonly size: number } | KantelError {
	const ok = /^ok (\d+)$/.exec(reason);
	if (ok?.[1] !== undefined) return { size: Number(ok[1]) };
	const failed = /^error ([^:\s]+): ?([\s\S]*)$/.exec(reason);
	if (failed?.[1] !== undefined) {
		const code = failed[1];
		const message = failed[2] || "The sandbox's host couldn't stream the file";
		if (ERROR_CODES.has(code)) return new KantelError(code as ErrorCode, message);
		return kantelErrorFromHost(new HostCallError({ code, message })) as KantelError;
	}
	return new KantelError("unavailable", `The file stream ended before it was done: ${reason}`);
}

/**
 * Opens the file where the sandbox was found (`at`), and nowhere else. What arrives waits in one queue until the reader
 * takes it, and the reader's takings go back to the host (`stream.ack`), which sends no more than
 * FILE_STREAM_WINDOW_BYTES past them: a slow client holds the host back, not the gateway's memory. That isn't left to
 * the host, an account's own machine: a frame it sends once the window is full, one larger than
 * FILE_STREAM_FRAME_MAX_BYTES, or one more than FILE_STREAM_FRAMES_MAX waiting ends the read and frees what it holds.
 * `openFile` holds what comes before the stream is open to the same.
 */
export async function openFileRead(
	sandboxes: Pick<HostsService["sandboxes"], "openFile">,
	sandboxId: string,
	path: string,
	at: SandboxAt,
): Promise<FileStream> {
	const chunks: Uint8Array[] = [];
	let end: { readonly error?: Error } | undefined;
	let wake: () => void = () => undefined;
	let handle: FileStreamHandle | undefined;
	/** Its reader has gone, or its host overran: a stream still opening is closed once it is open. */
	let dropped = false;
	/** Opening again: the reader is handed nothing until the file is known to be the size it was told. */
	let reopening = false;
	let received = 0;
	let taken = 0;
	let acked = 0;

	const drop = (error?: Error) => {
		dropped = true;
		chunks.length = 0;
		end = error === undefined ? {} : { error };
		handle?.close();
	};
	const body = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				while (reopening || (chunks.length === 0 && end === undefined)) {
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
				}
				const chunk = chunks.shift();
				if (chunk !== undefined) {
					taken += chunk.byteLength;
					controller.enqueue(chunk);
					if (handle === undefined || taken - acked < FILE_STREAM_ACK_BYTES) return;
					acked = taken;
					handle.ack(taken);
					return;
				}
				if (end?.error !== undefined) controller.error(end.error);
				else controller.close();
			},
			cancel: () => drop(),
		},
		// Nothing pulled ahead of the reader, so what it has taken is what was handed to it.
		{ highWaterMark: 0 },
	);
	const sink: PortSink = {
		data(bytes) {
			if (end !== undefined) return;
			// The host sends a frame only while less than its window is unacked: `acked` is the most it can know of.
			if (
				received - acked >= FILE_STREAM_WINDOW_BYTES ||
				bytes.byteLength > FILE_STREAM_FRAME_MAX_BYTES ||
				chunks.length >= FILE_STREAM_FRAMES_MAX
			) {
				drop(new KantelError("unavailable", "The sandbox's host sent more of the file than it was asked for"));
				wake();
				return;
			}
			received += bytes.byteLength;
			chunks.push(bytes);
			wake();
		},
		end(reason) {
			if (end !== undefined) return;
			if (reason === HOST_DISCONNECTED && taken === 0 && handle !== undefined) {
				void readAgain(reason);
				return;
			}
			const said = fileStreamEnd(reason);
			if (said instanceof KantelError) end = { error: said };
			else if (said.size === received) end = {};
			else {
				const error = `The host sent ${received} bytes of a file it says has ${said.size}`;
				end = { error: new KantelError("unavailable", error) };
			}
			wake();
		},
	};
	/**
	 * The host's link dropped before the reader had any of the file: read again from its start on the host's next one,
	 * as long as it is the size its reader was told. Once some of it is taken it can't be, as it may have changed.
	 */
	const readAgain = async (reason: string) => {
		handle = undefined;
		chunks.length = 0;
		received = 0;
		reopening = true;
		const waited = { ...at, waited: true };
		const again = await sandboxes.openFile(sandboxId, { path, op: "read" }, sink, waited).catch(() => undefined);
		reopening = false;
		if (!dropped && again?.size === size) handle = again?.stream;
		else again?.stream.close();
		// The host isn't back, or has another file there: it ends as its link did.
		if (!dropped && handle === undefined) drop(fileStreamEnd(reason) as KantelError);
		wake();
	};

	const { stream, size } = await sandboxes.openFile(sandboxId, { path, op: "read" }, sink, at);
	handle = stream;
	if (dropped) stream.close();
	return { ...(size === undefined ? {} : { size }), body };
}
