/**
 * A sandbox's files: read and written whole, streamed, or in parts, listed, deleted, and unpacked from an archive. It
 * needs calls to the sandbox's host and its file streams, and keeps nothing between calls.
 */
import type {
	BackendFileEntry,
	BackendFileList,
	FileRange,
	FileRead,
	FileStream,
	SandboxBackend,
} from "@kantel/compute";
import { KantelError } from "@kantel/contracts";
import { type BackendCallOptions, type BackendCalls, fromBase64, type SandboxRead, toBase64 } from "./backend-calls.ts";
import { fileStreamEnd, openFileRead } from "./file-reads.ts";
import { FILE_IDLE_MS, type FileWatch, moving, watched } from "./file-watch.ts";
import { CLOSED_BY_CLIENT } from "./hub-streams.ts";
import {
	FILE_PART_CALL_MAX_BYTES,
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

/** How many `sandbox.files.part` calls one `fileParts.write` keeps in flight at once, as it fills the next: overlaps host round trips. */
const FILE_PART_IN_FLIGHT = 2;
/** How much one ranged read of a file read in parts asks for: as much as the API's own answers. */
const READ_PART_BYTES = 1024 * 1024;
/** How many of those are asked for at once, or wait for the file's reader: what a file read in parts holds here. */
const READ_PARTS_AT_ONCE = 3;

/** What a file on its way holds here: a stream its window, and each call of a part sent in calls what it carries. */
export type FileHeld = "stream" | "part";

/** How the deployment bounds the files that pass through it. */
export interface FileTransferLimits {
	/**
	 * Takes room for what a transfer of the sandbox's holds, waiting for it until `signal` aborts, or refuses it
	 * (`exhausted`); answers what gives it back. Default: any amount.
	 */
	readonly place?: (sandboxId: string, held: FileHeld, signal?: AbortSignal) => Promise<() => void>;
	/** How long one may go with none of it moving before it is ended; default `FILE_IDLE_MS`. */
	readonly idleMs?: number;
}

export interface BackendFilesOptions {
	readonly hosts: Pick<HostsService, "sandboxes">;
	readonly now: () => number;
	readonly calls: Pick<BackendCalls, "call" | "featuresOf" | "tierOf">;
	readonly limits?: FileTransferLimits;
}

export type BackendFiles = Pick<
	Required<SandboxBackend>,
	"deleteFile" | "fileParts" | "fileStreams" | "listFiles" | "readFile" | "writeFile"
>;

/** Where a sandbox was found, for what is then sent there. */
type FoundAt = Pick<SandboxRead, "hostId" | "placed">;

export function createBackendFiles({ hosts, now, calls, limits = {} }: BackendFilesOptions): BackendFiles {
	const { call, featuresOf, tierOf } = calls;
	const { place = async () => () => undefined, idleMs = FILE_IDLE_MS } = limits;

	/** Buffers that calls of parts were filled in, for the next ones while any part is written: new ones would be garbage by the 2 MiB. */
	const buffers: Uint8Array[] = [];
	let partsUnderWay = 0;

	/** Where the sandbox is, where its host streams its files: a microVM's, on a host that can. */
	async function streamingHost(sandboxId: string): Promise<FoundAt | undefined> {
		const { tier, hostId, placed } = await tierOf(sandboxId);
		if (tier !== "microvm" || !(await featuresOf(hostId)).includes(HOST_FEATURES.fileStreams)) return undefined;
		return { hostId, placed };
	}

	/** `streamingHost`, refused with `not_supported` where there is none, so callers don't look it up again. */
	async function requireStreamingHost(sandboxId: string): Promise<FoundAt> {
		const at = await streamingHost(sandboxId);
		if (at === undefined) throw new KantelError("not_supported", "This sandbox's host can't stream its files");
		return at;
	}

	/** Refuses a sandbox whose host doesn't take files in parts, returning where it is so callers don't look it up again. */
	async function partsHost(sandboxId: string): Promise<FoundAt> {
		const { hostId, placed } = await tierOf(sandboxId);
		if (!(await featuresOf(hostId)).includes(HOST_FEATURES.fileParts)) {
			throw new KantelError("not_supported", "This sandbox's host can't take files in parts; upgrade kantel-host");
		}
		return { hostId, placed };
	}

	/** Where the sandbox is, where its host writes a file only if there is none; refused else, as it would replace one. */
	async function ifAbsentHost(sandboxId: string): Promise<FoundAt> {
		const { hostId, placed } = await tierOf(sandboxId);
		if (!(await featuresOf(hostId)).includes(HOST_FEATURES.fileIfAbsent)) {
			throw new KantelError(
				"not_supported",
				"This sandbox's host can't write a file only where there is none; upgrade kantel-host",
			);
		}
		return { hostId, placed };
	}

	/** With what a ranged read says it is of (`revision`), from a host and guest agent that do. */
	const readRange = async (
		sandboxId: string,
		path: string,
		range?: FileRange,
		options?: BackendCallOptions,
	): Promise<FileRead & { readonly revision?: string }> => {
		const answer = await call<{ data: string; fileSize?: number; revision?: string }>(
			sandboxId,
			"sandbox.files.read",
			range === undefined ? { path } : { path, offset: range.offset, length: range.length },
			options,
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
			...(answer.revision === undefined ? {} : { revision: answer.revision }),
		};
	};

	/**
	 * Refuses a file that would take several ranged reads and says no revision: each opens the path again, and only that
	 * tells one file from another of its size put in its place.
	 */
	function requireTellable({
		size,
		revision,
	}: {
		readonly size: number;
		readonly revision?: string | undefined;
	}): void {
		if (size <= READ_PART_BYTES || revision !== undefined) return;
		throw new KantelError(
			"not_supported",
			"This sandbox's file can't be streamed by this gateway: its host's agent or image is too old. Read it in parts",
		);
	}

	/**
	 * The file in ranged reads, the next few asked for as its reader takes one: a call each, which any host and replica
	 * carries, asked only while the sandbox is still where it was `found`. Those nobody is to read any more, the reader gone
	 * or one of them failed, aren't waited for.
	 */
	async function readInParts(sandboxId: string, path: string, found: FoundAt): Promise<FileStream> {
		let ahead = new AbortController();
		const part = async (offset: number) => {
			const range = { offset, length: READ_PART_BYTES };
			const how = { ...found, waited: true, signal: ahead.signal };
			const { bytes, size, revision } = await readRange(sandboxId, path, range, how);
			return { bytes, size, revision };
		};
		// Read before it is answered, so a file that can't be is refused, not cut short.
		const first = await part(0);
		const { size, revision } = first;
		requireTellable(first);
		const parts = [Promise.resolve(first)];
		let at = 0;
		let asked = READ_PART_BYTES;
		const drop = () => {
			parts.length = 0;
			ahead.abort();
		};
		const body = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					if (at >= size) return controller.close();
					for (; parts.length < READ_PARTS_AT_ONCE && asked < size; asked += READ_PART_BYTES) {
						const reading = part(asked);
						// Its failure is told as its turn comes, if it does.
						reading.catch(() => undefined);
						parts.push(reading);
					}
					const read = await (parts.shift() ?? part(at)).catch((error: unknown) => {
						drop();
						throw error;
					});
					const { bytes } = read;
					if (read.size !== size || read.revision !== revision || bytes.byteLength === 0) {
						drop();
						throw new KantelError("conflict", "The file changed while it was read");
					}
					at += bytes.byteLength;
					// Less than was asked for: the rest is read from there, a part at a time.
					if (at < size && at % READ_PART_BYTES !== 0) {
						drop();
						ahead = new AbortController();
						asked = size;
					}
					controller.enqueue(bytes);
				},
				cancel: drop,
			},
			{ highWaterMark: 0 },
		);
		return { size, body };
	}

	async function sendFile(
		sandboxId: string,
		path: string,
		body: ReadableStream<Uint8Array>,
		{ mode, ifAbsent }: { readonly mode: number | undefined; readonly ifAbsent: boolean },
		{ signal, moved }: FileWatch,
	): Promise<{ readonly size: number }> {
		const at = await requireStreamingHost(sandboxId);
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
			{ path, op: "write", ...(mode === undefined ? {} : { mode }), ...(ifAbsent ? { ifAbsent } : {}) },
			{
				data: () => undefined,
				taken: moved,
				end: (reason) => {
					hostEnded = true;
					settle(reason);
					if (!finished) reader?.cancel().catch(() => undefined);
				},
			},
			at,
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
					moved();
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
	}

	return {
		readFile: (sandboxId, path, range) => readRange(sandboxId, path, range),
		async writeFile(sandboxId, path, content, mode, options) {
			// Past the host's message limit the host would drop its whole link, every sandbox's calls and streams on it.
			if (content.length > HOST_WRITE_FILE_MAX_BYTES) {
				throw new KantelError(
					"invalid",
					`This sandbox's host takes files of at most ${HOST_WRITE_FILE_MAX_BYTES} bytes in one write; it can't stream larger ones`,
				);
			}
			// Whoever holds the host's link checks that it can (`needsOf`), but one from before that doesn't know to.
			const at = options?.ifAbsent === true ? await ifAbsentHost(sandboxId) : {};
			const params = {
				path,
				data: options?.base64 ?? toBase64(content),
				...(mode === undefined ? {} : { mode }),
				...(options?.fence === undefined ? {} : { fence: options.fence }),
				...(options?.piece === undefined ? {} : { piece: options.piece }),
				...(options?.ifAbsent === true ? { ifAbsent: true } : {}),
			};
			const answer = await call<{ readonly fenced?: boolean } | null>(sandboxId, "sandbox.files.write", params, at);
			return {
				name: path.split("/").pop() ?? path,
				path,
				kind: "file",
				size: content.length,
				modifiedAt: now(),
				...(answer?.fenced === true ? { fenced: true } : {}),
			};
		},
		fileStreams: {
			async available(sandboxId, ifAbsent = false) {
				const at = await streamingHost(sandboxId);
				return at !== undefined && (!ifAbsent || (await featuresOf(at.hostId)).includes(HOST_FEATURES.fileIfAbsent));
			},
			async read(sandboxId, path) {
				const leave = await place(sandboxId, "stream");
				try {
					const at = await requireStreamingHost(sandboxId);
					const file = await openFileRead(hosts.sandboxes, sandboxId, path, at).catch((error: unknown) => {
						// Its host's link is another replica's, which relays calls and no file streams.
						if (error instanceof KantelError && error.code === "not_supported") return readInParts(sandboxId, path, at);
						throw error;
					});
					const watch = watched(idleMs);
					const over = () => {
						watch.stop();
						leave();
					};
					return { ...file, body: moving(file.body, watch, over) };
				} catch (error) {
					leave();
					throw error;
				}
			},
			async size(sandboxId, path) {
				const leave = await place(sandboxId, "stream");
				try {
					const at = await requireStreamingHost(sandboxId);
					// A byte of it: a host takes a length of 0 for the whole file.
					const read = await readRange(sandboxId, path, { offset: 0, length: 1 }, at);
					if (!hosts.sandboxes.streamsHere(at.hostId)) requireTellable(read);
					return read.size;
				} finally {
					leave();
				}
			},
			async extractArchive(sandboxId, archive, target) {
				const { hostId, placed } = await tierOf(sandboxId);
				if (!(await featuresOf(hostId)).includes(HOST_FEATURES.filesExtract)) {
					throw new KantelError("not_supported", "This sandbox's host can't extract archives; upgrade kantel-host");
				}
				// As long as a large archive takes to write out.
				await call(sandboxId, HostMethods.fileExtract, { archive, target }, { timeoutMs: 30 * 60_000, placed });
			},
			async write(sandboxId, path, body, mode, signal, ifAbsent = false) {
				const leave = await place(sandboxId, "stream", signal);
				// Until the host has said how it ended: it may stop taking the file, or never say it has all of it.
				const watch = watched(idleMs, signal);
				try {
					return await sendFile(sandboxId, path, body, { mode, ifAbsent }, watch);
				} finally {
					watch.stop();
					leave();
				}
			},
		},
		fileParts: {
			async write(sandboxId, path, upload, offset, body, signal) {
				const at = await partsHost(sandboxId);
				// The host's binary file stream (`sandbox.files.open`) writes a whole file only (no upload ID or offset), so
				// parts stay on `sandbox.files.part` calls of at most FILE_PART_CALL_MAX_BYTES — relayed between replicas as any
				// call is — with up to FILE_PART_IN_FLIGHT calls under way at once, each only while the sandbox is still where it was as
				// the part began: its bytes may have been waited for since, for as long as their sender took. Each
				// has its place from before its bytes are kept until its host has them, so what parts hold is what is counted.
				let filling: { readonly buffer: Uint8Array; readonly leave: () => void } | undefined;
				let filled = 0;
				let sent = 0;
				let written = 0;
				const inFlight = new Set<Promise<void>>();
				const reader = body.getReader();
				partsUnderWay += 1;
				const watch = watched(idleMs, signal);
				/** Aborts with the first failure, which ends whatever the part waits for: its sender, or a place. */
				const over = new AbortController();
				const fail = (error: unknown) => {
					if (over.signal.aborted) return;
					over.abort(error);
					reader.cancel().catch(() => undefined);
				};
				const ended = () => fail(watch.signal.reason);
				watch.signal.addEventListener("abort", ended);
				if (watch.signal.aborted) ended();
				const toFill = async () => {
					if (filling === undefined) {
						const leave = await place(sandboxId, "part", over.signal);
						watch.moved();
						filling = { buffer: buffers.pop() ?? new Uint8Array(FILE_PART_CALL_MAX_BYTES), leave };
						filled = 0;
					}
					return filling;
				};
				const dispatch = async () => {
					const { buffer, leave } = await toFill();
					while (inFlight.size >= FILE_PART_IN_FLIGHT) await Promise.race(inFlight);
					over.signal.throwIfAborted();
					const size = filled;
					const params: HostFilePart = {
						sandboxId,
						path,
						upload,
						offset: offset + sent,
						data: toBase64(buffer.subarray(0, size)),
					};
					sent += size;
					buffers.push(buffer);
					filling = undefined;
					const pending = call<{ readonly size: number }>(sandboxId, HostMethods.filePart, params, {
						...at,
						waited: true,
						signal: watch.signal,
					})
						.then((answer) => {
							if (answer.size !== size) {
								throw new KantelError(
									"unavailable",
									`The sandbox's host wrote ${answer.size} bytes of a ${size}-byte part`,
								);
							}
							written += size;
							watch.moved();
						})
						.catch(fail)
						.finally(() => {
							leave();
							inFlight.delete(pending);
						});
					inFlight.add(pending);
				};
				try {
					for (;;) {
						over.signal.throwIfAborted();
						const { value, done } = await reader.read();
						over.signal.throwIfAborted();
						if (done) break;
						watch.moved();
						for (let at = 0; at < value.byteLength; ) {
							const { buffer } = await toFill();
							const take = Math.min(value.byteLength - at, buffer.byteLength - filled);
							buffer.set(value.subarray(at, at + take), filled);
							filled += take;
							at += take;
							if (filled === buffer.byteLength) await dispatch();
						}
					}
					// An empty part still makes the upload (an empty file).
					if (filling !== undefined || sent === 0) await dispatch();
					await Promise.all(inFlight);
					over.signal.throwIfAborted();
				} catch (error) {
					fail(error);
					await Promise.allSettled(inFlight);
					throw over.signal.reason;
				} finally {
					filling?.leave();
					partsUnderWay -= 1;
					if (partsUnderWay === 0) buffers.length = 0;
					watch.signal.removeEventListener("abort", ended);
					watch.stop();
				}
				return { size: written };
			},
			async complete(sandboxId, path, upload, size, sha256, mode) {
				const at = await partsHost(sandboxId);
				const params: HostFilePart = { sandboxId, path, upload, size, sha256, ...(mode === undefined ? {} : { mode }) };
				// As long as reading a large file through for its SHA-256 takes.
				const answer = await call<{ readonly size: number }>(sandboxId, HostMethods.fileComplete, params, {
					timeoutMs: 30 * 60_000,
					...at,
				});
				return { name: path.split("/").pop() ?? path, path, kind: "file", size: answer.size, modifiedAt: now() };
			},
			async abort(sandboxId, path, upload) {
				const at = await partsHost(sandboxId);
				const params: HostFilePart = { sandboxId, path, upload };
				await call(sandboxId, HostMethods.fileAbort, params, at);
			},
		},
		async deleteFile(sandboxId, path) {
			await call(sandboxId, "sandbox.files.delete", { path, recursive: true });
		},
		async listFiles(sandboxId, path, page) {
			return fileList(await call<HostFileList>(sandboxId, "sandbox.files.list", { path, ...page }));
		},
	};
}
