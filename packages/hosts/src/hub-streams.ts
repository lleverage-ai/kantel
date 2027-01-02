/**
 * Streams over hosts' connections: to a port of a sandbox, and carrying a file of one.
 *
 * A file stream (`openFile`) is a port stream carrying a file of a sandbox's: the host sends a read's bytes and ends it
 * with a `stream.close` whose reason says how it went; a write's bytes go the other way, then an empty frame for the
 * end of them. Either way the receiver's `stream.ack`s say how much it has taken, and the sender keeps only
 * `FILE_STREAM_WINDOW_BYTES` ahead of them: the host's of a write, Kantel's reader's of a read (`ack`). A port's client
 * is kept to a window too (`HOST_FEATURES.portAcks`), and all of a link's streams to one together (stream-window.ts).
 */
import { HostCallError } from "./host-call-error.ts";
import type { HostHub } from "./hub.ts";
import { type Connection, type HubConnections, send } from "./hub-connections.ts";
import { isObject } from "./is-object.ts";
import { encodeStreamFrame, FILE_STREAM_WINDOW_BYTES, type HostFileOpen, HostMethods } from "./protocol.ts";
import type { SentFor } from "./send-rules.ts";
import { createPortWriter, FILE_LEAST_BYTES } from "./stream-window.ts";

/** How long a stream may take to open. */
export interface OpenOptions {
	/** Default `OPEN_TIMEOUT_MS`. */
	readonly timeoutMs?: number;
	/** Ends the wait for it, as `CallOptions.signal` does. */
	readonly signal?: AbortSignal;
	/** As `CallOptions.sentFor`. */
	readonly sentFor?: SentFor;
}

/** One end of a port stream: bytes from the sandbox's port arrive at `data`. */
export interface PortSink {
	data(bytes: Uint8Array): void;
	/** The sandbox's side ended. */
	end(reason: string): void;
	/** Of a file's write: the sandbox has taken more of it (the host's `stream.ack`). */
	taken?(): void;
	/**
	 * Whoever takes the bytes says how much it has taken (`PortStream.ack`), so the host stays within
	 * `FILE_STREAM_WINDOW_BYTES` of that rather than sending all the port has: for a reader that may be slower than the
	 * port, whose bytes would otherwise pile up here. A host from before it could sends as fast as it can.
	 */
	readonly acks?: boolean;
}

/** The other end: bytes written go to the sandbox's port. */
export interface PortStream {
	readonly stream: number;
	/**
	 * Sent as the sandbox takes what was sent before (`HOST_FEATURES.portAcks`; at once to a host from before it). A
	 * client too far ahead of its sandbox has the stream ended, its sink told, rather than fill the memory here.
	 */
	write(bytes: Uint8Array): void;
	/** Closes the stream both ways, once what was written has been sent. */
	close(): void;
	/** With the sink's `acks`: its reader has taken `taken` bytes of the port's in all. Absent where it can't be told. */
	ack?(taken: number): void;
}

/** `sandbox.files.open`'s params but the stream, which the hub picks. */
export interface FileOpenParams {
	readonly sandboxId: string;
	readonly path: string;
	readonly op: "read" | "write";
	/** For a write: the file's permissions, such as 0o644. */
	readonly mode?: number;
	/** For a write: only where nothing is (`HostFileOpen.ifAbsent`). */
	readonly ifAbsent?: boolean;
}

/** Kantel's end of a file stream: a port stream, and what a write needs on top. */
export interface FileStreamHandle extends PortStream {
	/** The end of a write's bytes: an empty frame, which the host reads as the end of input. */
	finish(): void;
	/**
	 * Resolves once the sandbox has taken all but `FILE_STREAM_WINDOW_BYTES` of what was written (the host's
	 * `stream.ack`), and the host's socket has less than `FILE_STREAM_BUFFER_BYTES` waiting to go out, so a writer
	 * doesn't pile a whole file into memory; at once when the stream has ended.
	 */
	drained(): Promise<void>;
	/**
	 * A read's reader has taken `taken` bytes of it in all: a `stream.ack` to the host, which sends no more than
	 * `FILE_STREAM_WINDOW_BYTES` past what it was last told.
	 */
	ack(taken: number): void;
}

/** A file stream once the host has opened it: the size it answered for a read. */
export interface OpenedFile {
	readonly stream: FileStreamHandle;
	readonly size?: number;
}

/** How much a file stream's writer lets wait in the host's socket before it waits too. */
export const FILE_STREAM_BUFFER_BYTES = 8 * 1024 * 1024;
// How far a file stream's writer may get ahead of what the sandbox has taken (the host's `stream.ack`) is
// `FILE_STREAM_WINDOW_BYTES`. The socket's own count isn't enough: under Bun, ws's `bufferedAmount` never comes down
// again, and a send past its backpressure limit is queued and may be sent twice. Kept well under that limit (16 MiB),
// so a write never reaches it.
/** How often a writer waiting for the socket alone looks at it again, as nothing says when it empties. */
const DRAIN_POLL_MS = 10;
/** How long opening a stream may take. */
export const OPEN_TIMEOUT_MS = 20_000;

export const CLOSED_BY_CLIENT = "closed by the client";
const GIVEN_UP = "given up on before it was open";

export interface HubStreams extends Pick<HostHub, "openFile" | "openPort"> {
	/** A stream is over, or its sender is: nothing more goes either way. Its sink, if it was still open. */
	drop(connection: Connection, stream: number): PortSink | undefined;
	/** Ends a stream from here, its host told why. */
	endStream(connection: Connection, stream: number, reason: string): void;
}

export function createHubStreams({ current }: Pick<HubConnections, "current">): HubStreams {
	let nextStream = 0;

	/** A new stream on `connection`, its frames from the host going to `sink`. */
	const register = (connection: Connection, sink: PortSink): number => {
		nextStream = (nextStream % 0x7fff_ffff) + 1;
		connection.streams.set(nextStream, sink);
		return nextStream;
	};

	const drop = (connection: Connection, stream: number): PortSink | undefined => {
		const sink = connection.streams.get(stream);
		connection.streams.delete(stream);
		connection.senders.get(stream)?.end();
		connection.senders.delete(stream);
		return sink;
	};

	const endStream = (connection: Connection, stream: number, reason: string) => {
		const abandon = connection.senders.get(stream)?.abandon;
		if (abandon === undefined) {
			if (drop(connection, stream) === undefined) return;
		} else {
			if (!connection.streams.delete(stream)) return;
			abandon();
		}
		send(connection, { type: "stream.close", stream, reason });
	};

	/**
	 * Forgets a stream whose opening failed. Where its host never answered (it took too long, or its caller has gone), it
	 * may be opening it still, or have it open by now, and would wait for a reader it will never have: it is told. A host
	 * from before it heeded that for one it is still opening does so once it is open, as far as it ever did.
	 */
	const giveUp = (connection: Connection, stream: number, error: unknown) => {
		connection.streams.delete(stream);
		if (!(error instanceof HostCallError) || !error.unanswered || connection.closed) return;
		send(connection, { type: "stream.close", stream, reason: GIVEN_UP });
	};

	/** Kantel's end of a port's stream the host opened. */
	const portStream = (connection: Connection, stream: number, sink: PortSink): PortStream => {
		const open = () => !connection.closed && connection.streams.has(stream);
		const sendFrame = (bytes: Uint8Array) => {
			// One stream's end as the link goes leaves room for the next to send.
			if (!connection.closed) connection.socket.sendBinary(encodeStreamFrame(stream, bytes));
		};
		const tooSlow = () => {
			const why = "The sandbox takes what it is sent too slowly";
			endStream(connection, stream, why);
			sink.end(why);
		};
		// Its host may have ended it as it opened.
		const writer =
			connection.portAcks && open()
				? createPortWriter(connection.window, sendFrame, () => connection.senders.delete(stream), tooSlow)
				: undefined;
		if (writer !== undefined) connection.senders.set(stream, writer);
		return {
			stream,
			write(bytes) {
				if (bytes.byteLength === 0 || !open()) return;
				if (writer === undefined) return sendFrame(bytes);
				if (!writer.write(bytes)) tooSlow();
			},
			close() {
				if (writer === undefined) return endStream(connection, stream, CLOSED_BY_CLIENT);
				if (!connection.streams.delete(stream)) return;
				writer.close(() => send(connection, { type: "stream.close", stream, reason: CLOSED_BY_CLIENT }));
			},
			ack(bytes) {
				if (sink.acks === true && open()) send(connection, { type: "stream.ack", stream, acked: bytes });
			},
		};
	};

	return {
		drop,
		endStream,
		async openPort(this: HostHub, hostId, sandboxId, port, sink, opening) {
			const connection = current(hostId);
			const stream = register(connection, sink);
			try {
				const params = { sandboxId, port, stream, ...(sink.acks === true ? { acks: true } : {}) };
				await this.call(hostId, HostMethods.portOpen, params, { timeoutMs: OPEN_TIMEOUT_MS, ...opening });
			} catch (error) {
				giveUp(connection, stream, error);
				throw error;
			}
			return portStream(connection, stream, sink);
		},
		async openFile(this: HostHub, hostId, params, sink, opening) {
			const connection = current(hostId);
			// Registered before the call: a read's bytes may follow its answer before the caller has the stream.
			const stream = register(connection, sink);
			let opened: unknown;
			try {
				// A read says its reader acks (`handle.ack`), so the host keeps within its window; one from an older Kantel,
				// which doesn't, is sent as fast as the host can.
				const call: HostFileOpen = { ...params, stream, ...(params.op === "read" ? { acks: true } : {}) };
				opened = await this.call(hostId, HostMethods.fileOpen, call, { timeoutMs: OPEN_TIMEOUT_MS, ...opening });
			} catch (error) {
				giveUp(connection, stream, error);
				throw error;
			}
			const size = isObject(opened) ? (opened as { readonly size?: unknown }).size : undefined;
			const open = () => !connection.closed && connection.streams.has(stream);
			// A write's part of the link's window: its bytes sent, less those the host says the sandbox has taken.
			// File reads send no outbound bytes, so they allocate no send window.
			const window =
				params.op === "write" && open()
					? connection.window.open(FILE_LEAST_BYTES, FILE_STREAM_WINDOW_BYTES)
					: undefined;
			/** The writers that wait (`drained`), each to look again: on every ack, and once the stream is over. */
			const draining = new Set<() => void>();
			const wake = () => {
				for (const look of [...draining]) look();
			};
			if (window !== undefined) {
				connection.senders.set(stream, {
					taken(bytes) {
						if (window.taken(bytes)) sink.taken?.();
						wake();
					},
					end() {
						window.end();
						wake();
					},
				});
			}
			const handle: FileStreamHandle = {
				stream,
				write(bytes) {
					if (bytes.byteLength === 0 || !open()) return;
					window?.sent(bytes.byteLength);
					connection.socket.sendBinary(encodeStreamFrame(stream, bytes));
				},
				finish() {
					// Its own send: `write` drops an empty chunk, which would otherwise read as the end.
					if (open()) connection.socket.sendBinary(encodeStreamFrame(stream, new Uint8Array(0)));
				},
				// Aborted: what the host still has of it goes with it.
				close: () => endStream(connection, stream, CLOSED_BY_CLIENT),
				ack(bytes) {
					if (params.op === "read" && open()) send(connection, { type: "stream.ack", stream, acked: bytes });
				},
				drained() {
					const windowFull = () => window !== undefined && window.room() <= 0;
					const socketFull = () => (connection.socket.bufferedAmount?.() ?? 0) >= FILE_STREAM_BUFFER_BYTES;
					return new Promise<void>((resolve) => {
						let timer: ReturnType<typeof setTimeout> | undefined;
						const look = () => {
							if (timer !== undefined) clearTimeout(timer);
							if (open() && windowFull()) return;
							if (open() && socketFull()) {
								timer = setTimeout(look, DRAIN_POLL_MS);
								return;
							}
							draining.delete(look);
							resolve();
						};
						draining.add(look);
						look();
					});
				},
			};
			return {
				stream: handle,
				...(typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
			};
		},
	};
}
