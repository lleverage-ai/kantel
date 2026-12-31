/**
 * A sandbox's files: read and written whole, streamed, or in parts, listed, deleted, and unpacked from an archive. It
 * needs calls to the sandbox's host and its file streams, and keeps nothing between calls.
 */
import type { BackendFileEntry, BackendFileList, FileStream, SandboxBackend } from "@kantel/compute";
import { type ErrorCode, KantelError } from "@kantel/contracts";
import { type BackendCalls, fromBase64, toBase64 } from "./backend-calls.ts";
import { HOST_DISCONNECTED } from "./hub-connections.ts";
import { CLOSED_BY_CLIENT, type FileStreamHandle, type PortSink } from "./hub-streams.ts";
import {
	FILE_PART_CALL_MAX_BYTES,
	FILE_STREAM_ACK_BYTES,
	FILE_STREAM_FRAME_MAX_BYTES,
	FILE_STREAM_FRAMES_MAX,
	FILE_STREAM_WINDOW_BYTES,
	HOST_FEATURES,
	HOST_WRITE_FILE_MAX_BYTES,
	type HostFilePart,
	HostMethods,
} from "./protocol.ts";
import type { HostsService } from "./service.ts";

interface HostFileEntry {
	readonly name: string;
	readonly path: string;
	readonly type: string;
	readonly size: number;
	readonly modTimeMs?: number;
}

function fileEntry(entry: HostFileEntry): BackendFileEntry {
	return {
		name: entry.name,
		path: entry.path,
		kind: entry.type === "dir" ? "directory" : entry.type === "symlink" ? "symlink" : "file",
		size: entry.size,
		...(entry.modTimeMs === undefined ? {} : { modifiedAt: entry.modTimeMs }),
	};
}

/** What `sandbox.files.list` and `snapshot.tree` answer (`FileList` in proto/files.go). */
export interface HostFileList {
	readonly entries: readonly HostFileEntry[] | null;
	readonly next?: string;
	readonly paged?: boolean;
}

export const fileList = ({ entries, next, paged }: HostFileList): BackendFileList => ({
	entries: (entries ?? []).map(fileEntry),
	...(paged === true ? { paged } : {}),
	...(next === undefined ? {} : { next }),
});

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
 * error, with its code when it is one of Kantel's, else `unavailable`. Any other end (the host gone, the stream cut
 * short) is `unavailable`: the bytes didn't all arrive.
 */
export function fileStreamEnd(reason: string): { readonly size: number } | KantelError {
	const ok = /^ok (\d+)$/.exec(reason);
	if (ok?.[1] !== undefined) return { size: Number(ok[1]) };
	const failed = /^error ([^:\s]+): ?([\s\S]*)$/.exec(reason);
	if (failed?.[1] !== undefined) {
		const code = ERROR_CODES.has(failed[1]) ? (failed[1] as ErrorCode) : "unavailable";
		return new KantelError(code, failed[2] || "The sandbox's host couldn't stream the file");
	}
	return new KantelError("unavailable", `The file stream ended before it was done: ${reason}`);
}

/** A read's bytes queued for its reader: kept at most `FILE_STREAM_WINDOW_BYTES` by the host's window. */
interface ReadQueue {
	readonly chunks: Uint8Array[];
	end?: { readonly error?: Error };
	wake?: () => void;
}

/**
 * How many `sandbox.files.part` calls one `writeFilePart` keeps in flight at once: overlaps host round trips while
 * keeping gateway memory bounded (one 2 MiB fill buffer plus at most two 2 MiB chunks encoded in flight per part).
 */
const FILE_PART_IN_FLIGHT = 2;

export interface BackendFilesOptions {
	readonly hosts: Pick<HostsService, "sandboxes">;
	readonly now: () => number;
	readonly calls: Pick<BackendCalls, "call" | "featuresOf" | "tierOf">;
}

export type BackendFiles = Pick<
	SandboxBackend,
	| "abortFileParts"
	| "completeFileParts"
	| "deleteFile"
	| "extractArchive"
	| "listFiles"
	| "readFile"
	| "readFileStream"
	| "streamsFiles"
	| "writeFile"
	| "writeFilePart"
	| "writeFileStream"
>;

export function createBackendFiles({ hosts, now, calls }: BackendFilesOptions): BackendFiles {
	const { call, featuresOf, tierOf } = calls;

	/** The sandbox's host, where it streams the sandbox's files: a microVM's, on a host that can. */
	async function streamingHost(sandboxId: string): Promise<string | undefined> {
		const { tier, hostId } = await tierOf(sandboxId);
		return tier === "microvm" && (await featuresOf(hostId)).includes(HOST_FEATURES.fileStreams) ? hostId : undefined;
	}

	/** `streamingHost`, refused with `not_supported` where there is none, so callers don't look it up again. */
	async function requireStreamingHost(sandboxId: string): Promise<string> {
		const hostId = await streamingHost(sandboxId);
		if (hostId === undefined) throw new KantelError("not_supported", "This sandbox's host can't stream its files");
		return hostId;
	}

	/** Refuses a sandbox whose host doesn't take files in parts, returning its host ID so callers don't look it up again. */
	async function partsHost(sandboxId: string): Promise<string> {
		const { hostId } = await tierOf(sandboxId);
		if (!(await featuresOf(hostId)).includes(HOST_FEATURES.fileParts)) {
			throw new KantelError("not_supported", "This sandbox's host can't take files in parts; upgrade kantel-host");
		}
		return hostId;
	}

	return {
		async readFile(sandboxId, path, range) {
			const answer = await call<{ data: string; fileSize?: number }>(
				sandboxId,
				"sandbox.files.read",
				range === undefined ? { path } : { path, offset: range.offset, length: range.length },
			);
			// A kantel-host from before ranged reads answers the whole file, without its fileSize.
			if (answer.fileSize === undefined) {
				const bytes = fromBase64(answer.data);
				const size = bytes.byteLength;
				if (range === undefined) return { bytes, size };
				const start = Math.min(range.offset, size);
				return { bytes: bytes.subarray(start, Math.min(start + range.length, size)), size };
			}
			// Decode only if a caller reads `.bytes` (e.g. UTF-8); `encoding=base64` passes the host's base64 straight through.
			let decoded: Uint8Array | undefined;
			return {
				get bytes() {
					if (decoded === undefined) decoded = fromBase64(answer.data);
					return decoded;
				},
				base64: answer.data,
				size: answer.fileSize,
			};
		},
		async writeFile(sandboxId, path, content, mode, options) {
			// Past the host's message limit the host would drop its whole link, every sandbox's calls and streams on it.
			if (content.length > HOST_WRITE_FILE_MAX_BYTES) {
				throw new KantelError(
					"invalid",
					`This sandbox's host takes files of at most ${HOST_WRITE_FILE_MAX_BYTES} bytes in one write; it can't stream larger ones`,
				);
			}
			const answer = await call<{ readonly fenced?: boolean } | null>(sandboxId, "sandbox.files.write", {
				path,
				data: options?.base64 ?? toBase64(content),
				...(mode === undefined ? {} : { mode }),
				...(options?.fence === undefined ? {} : { fence: options.fence }),
			});
			return {
				name: path.split("/").pop() ?? path,
				path,
				kind: "file",
				size: content.length,
				modifiedAt: now(),
				...(answer?.fenced === true ? { fenced: true } : {}),
			};
		},
		streamsFiles: async (sandboxId) => (await streamingHost(sandboxId)) !== undefined,
		async readFileStream(sandboxId, path): Promise<FileStream> {
			const hostId = await requireStreamingHost(sandboxId);
			// The sink is made before the stream is opened: the host may send a small file whole before `openFile`
			// resolves. What arrives waits here until the reader takes it, and the reader's takings go back to the host
			// (`stream.ack`), which sends no more than FILE_STREAM_WINDOW_BYTES past them: a slow client holds the host
			// back, not the gateway's memory. That isn't left to the host, an account's own machine: a frame it sends once
			// the window is full, one larger than FILE_STREAM_FRAME_MAX_BYTES, or one more than FILE_STREAM_FRAMES_MAX waiting
			// ends the read and frees what it holds, so at most the window and one frame are ever kept.
			const queue: ReadQueue = { chunks: [] };
			let handle: FileStreamHandle | undefined;
			let cancelled = false;
			let received = 0;
			let taken = 0;
			let acked = 0;
			const ack = () => {
				if (handle === undefined || taken - acked < FILE_STREAM_ACK_BYTES) return;
				acked = taken;
				handle.ack(taken);
			};
			const body = new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						while (queue.chunks.length === 0 && queue.end === undefined) {
							await new Promise<void>((resolve) => {
								queue.wake = resolve;
							});
						}
						const chunk = queue.chunks.shift();
						if (chunk !== undefined) {
							taken += chunk.byteLength;
							controller.enqueue(chunk);
							ack();
							return;
						}
						if (queue.end?.error !== undefined) controller.error(queue.end.error);
						else controller.close();
					},
					cancel() {
						cancelled = true;
						queue.chunks.length = 0;
						handle?.close();
					},
				},
				// Nothing pulled ahead of the reader, so what it has taken is what was handed to it.
				{ highWaterMark: 0 },
			);
			let overran = false;
			let size: number | undefined;
			/**
			 * The host's link dropped before the reader had any of the file: read again from its start on the host's next one,
			 * as long as it is the size its reader was told. Once some of it is taken it can't be, as it may have changed.
			 */
			const readAgain = async (reason: string) => {
				queue.chunks.length = 0;
				received = 0;
				// What comes of it reaches the reader only once its size is known to be the one the reader was told.
				let early: ((to: PortSink) => void)[] | undefined = [];
				const pass = (deliver: (to: PortSink) => void) => {
					if (early === undefined) deliver(sink);
					else early.push(deliver);
				};
				try {
					const again = await hosts.sandboxes.openFile(
						sandboxId,
						{ path, op: "read" },
						{ data: (bytes) => pass((to) => to.data(bytes)), end: (why) => pass((to) => to.end(why)) },
					);
					if (again.size === size && !cancelled) {
						handle = again.stream;
						const waiting = early;
						early = undefined;
						for (const deliver of waiting) deliver(sink);
						return;
					}
					early = [];
					again.stream.close();
				} catch {
					// The host isn't back: it ends as its link did.
				}
				queue.end ??= { error: fileStreamEnd(reason) as KantelError };
				queue.wake?.();
			};
			const sink: PortSink = {
				data(bytes) {
					if (cancelled || queue.end !== undefined) return;
					// The host sends a frame only while less than its window is unacked: `acked` is the most it can know of.
					if (
						received - acked >= FILE_STREAM_WINDOW_BYTES ||
						bytes.byteLength > FILE_STREAM_FRAME_MAX_BYTES ||
						queue.chunks.length >= FILE_STREAM_FRAMES_MAX
					) {
						overran = true;
						queue.chunks.length = 0;
						queue.end = {
							error: new KantelError("unavailable", "The sandbox's host sent more of the file than it was asked for"),
						};
						handle?.close();
						queue.wake?.();
						return;
					}
					received += bytes.byteLength;
					queue.chunks.push(bytes);
					queue.wake?.();
				},
				end(reason) {
					if (cancelled || queue.end !== undefined) return;
					if (reason === HOST_DISCONNECTED && taken === 0 && handle !== undefined) {
						handle = undefined;
						void readAgain(reason);
						return;
					}
					const end = fileStreamEnd(reason);
					if (end instanceof KantelError) queue.end = { error: end };
					else if (end.size !== received) {
						queue.end = {
							error: new KantelError(
								"unavailable",
								`The host sent ${received} bytes of a file it says has ${end.size}`,
							),
						};
					} else queue.end = {};
					queue.wake?.();
				},
			};
			const opened = await hosts.sandboxes.openFile(sandboxId, { path, op: "read" }, sink, hostId);
			handle = opened.stream;
			size = opened.size;
			if (overran) handle.close();
			// What was taken before the handle came (nothing yet: no one had the body).
			ack();
			return { ...(size === undefined ? {} : { size }), body };
		},
		async extractArchive(sandboxId, archive, target) {
			const { hostId } = await tierOf(sandboxId);
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.filesExtract)) {
				throw new KantelError("not_supported", "This sandbox's host can't extract archives; upgrade kantel-host");
			}
			// As long as a large archive takes to write out.
			await call(sandboxId, HostMethods.fileExtract, { archive, target }, { timeoutMs: 30 * 60_000, hostId });
		},
		async writeFileStream(sandboxId, path, body, mode, signal) {
			const hostId = await requireStreamingHost(sandboxId);
			let settle: (reason: string) => void = () => undefined;
			const ended = new Promise<string>((resolve) => {
				settle = resolve;
			});
			let finished = false;
			// The host may end the stream first (an error): then the rest of the body isn't waited for. Its one end
			// handler cancels the body, which ends a read waiting on it, rather than each read racing the end: a race per
			// chunk would keep every chunk's reaction on `ended` until the transfer is over.
			let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
			let hostEnded = false;
			const { stream: handle } = await hosts.sandboxes.openFile(
				sandboxId,
				{ path, op: "write", ...(mode === undefined ? {} : { mode }) },
				{
					data: () => undefined,
					end: (reason) => {
						hostEnded = true;
						settle(reason);
						if (!finished) reader?.cancel().catch(() => undefined);
					},
				},
				hostId,
			);
			const source = body.getReader();
			reader = source;
			const send = async () => {
				try {
					for (;;) {
						const next = hostEnded ? undefined : await source.read();
						// Ended by the host (its end cancelled the read): not the body's own end, so nothing is finished.
						if (next === undefined || hostEnded) {
							source.cancel().catch(() => undefined);
							break;
						}
						if (next.done) {
							handle.finish();
							finished = true;
							break;
						}
						// Not more than the socket's buffer ahead of the host: a 500 MB body isn't held in memory.
						await handle.drained();
						handle.write(next.value);
					}
				} catch (error) {
					// The body failed (its client went away): nothing is moved into place.
					handle.close();
					throw error;
				}
				const end = fileStreamEnd(await ended);
				if (end instanceof KantelError) throw end;
				if (!finished)
					throw new KantelError("unavailable", "The sandbox's host ended the write before all of it arrived");
				return { size: end.size };
			};
			if (signal === undefined) return send();
			// Given up on: the host is told, and `send`, waiting on the host's window or its last word, ends too.
			let stop = (): void => undefined;
			const stopped = new Promise<never>((_, reject) => {
				stop = () => {
					handle.close();
					hostEnded = true;
					settle(CLOSED_BY_CLIENT);
					source.cancel(signal.reason).catch(() => undefined);
					reject(signal.reason);
				};
			});
			signal.addEventListener("abort", stop);
			if (signal.aborted) stop();
			try {
				return await Promise.race([send(), stopped]);
			} finally {
				signal.removeEventListener("abort", stop);
			}
		},
		async writeFilePart(sandboxId, path, upload, offset, body) {
			const hostId = await partsHost(sandboxId);
			// The host's binary file stream (`sandbox.files.open`) writes a whole file only (no upload ID or offset), so
			// parts stay on `sandbox.files.part` calls of at most FILE_PART_CALL_MAX_BYTES — relayed between replicas as any
			// call is — with the sandbox's host looked up once and up to FILE_PART_IN_FLIGHT calls under way at once.
			const buffer = new Uint8Array(FILE_PART_CALL_MAX_BYTES);
			let filled = 0;
			let sent = 0;
			let written = 0;
			let failed = false;
			let firstError: unknown;
			const inFlight = new Set<Promise<void>>();
			const reader = body.getReader();
			const dispatch = async () => {
				// Wait for a free slot before encoding or reading further so host backpressure bounds gateway memory.
				while (inFlight.size >= FILE_PART_IN_FLIGHT) await Promise.race(inFlight);
				if (failed) throw firstError;
				const size = filled;
				const at = offset + sent;
				sent += size;
				const params: HostFilePart = {
					sandboxId,
					path,
					upload,
					offset: at,
					data: toBase64(buffer.subarray(0, size)),
				};
				filled = 0;
				const pending = call<{ readonly size: number }>(sandboxId, HostMethods.filePart, params, { hostId })
					.then((answer) => {
						if (answer.size !== size) {
							throw new KantelError(
								"unavailable",
								`The sandbox's host wrote ${answer.size} bytes of a ${size}-byte part`,
							);
						}
						written += size;
					})
					.catch((error) => {
						if (!failed) {
							failed = true;
							firstError = error;
							// Wake any pending `reader.read()` immediately so a stalled client stream doesn't hold the failure.
							reader.cancel().catch(() => undefined);
						}
					})
					.finally(() => {
						inFlight.delete(pending);
					});
				inFlight.add(pending);
			};
			try {
				for (;;) {
					if (failed) throw firstError;
					const { value, done } = await reader.read();
					if (failed) throw firstError;
					if (done) break;
					let at = 0;
					while (at < value.byteLength) {
						const take = Math.min(value.byteLength - at, buffer.byteLength - filled);
						buffer.set(value.subarray(at, at + take), filled);
						filled += take;
						at += take;
						if (filled === buffer.byteLength) await dispatch();
					}
				}
				// An empty part still makes the upload (an empty file).
				if (filled > 0 || sent === 0) await dispatch();
				await Promise.all(inFlight);
				if (failed) throw firstError;
			} catch (error) {
				reader.cancel().catch(() => undefined);
				await Promise.allSettled(inFlight);
				throw failed ? firstError : error;
			}
			return { size: written };
		},
		async completeFileParts(sandboxId, path, upload, size, sha256, mode) {
			const hostId = await partsHost(sandboxId);
			const params: HostFilePart = { sandboxId, path, upload, size, sha256, ...(mode === undefined ? {} : { mode }) };
			// As long as reading a large file through for its SHA-256 takes.
			const answer = await call<{ readonly size: number }>(sandboxId, HostMethods.fileComplete, params, {
				timeoutMs: 30 * 60_000,
				hostId,
			});
			return { name: path.split("/").pop() ?? path, path, kind: "file", size: answer.size, modifiedAt: now() };
		},
		async abortFileParts(sandboxId, path, upload) {
			const hostId = await partsHost(sandboxId);
			const params: HostFilePart = { sandboxId, path, upload };
			await call(sandboxId, HostMethods.fileAbort, params, { hostId });
		},
		async deleteFile(sandboxId, path) {
			await call(sandboxId, "sandbox.files.delete", { path, recursive: true });
		},
		async listFiles(sandboxId, path, page) {
			return fileList(await call<HostFileList>(sandboxId, "sandbox.files.list", { path, ...page }));
		},
	};
}
