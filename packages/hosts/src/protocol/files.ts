/**
 * A sandbox's files: streamed, written in parts, or in one message, and the bounds of each.
 */
import { HOST_MESSAGE_LIMIT_BYTES } from "./link.ts";

/**
 * How far either end of a file stream may get ahead of the other's `stream.ack`: a write's sender (Kantel) of what
 * the sandbox has taken, a read's sender (the host) of what Kantel's reader has taken. The host's
 * `proto.FileStreamWindowBytes`.
 */
export const FILE_STREAM_WINDOW_BYTES = 4 * 1024 * 1024;
/** How often a file stream's receiver acknowledges what it has taken: each this many bytes. */
export const FILE_STREAM_ACK_BYTES = 1024 * 1024;
/**
 * The largest frame of a file a read's host sends (the host's are at most 256 KiB, `fileFrameBytes`). With the window,
 * what Kantel holds of a read for its reader is bounded however the host behaves: a host is an account's own machine, so
 * a frame past this, or one sent once `FILE_STREAM_WINDOW_BYTES` are unacked, ends the read rather than being kept.
 */
export const FILE_STREAM_FRAME_MAX_BYTES = 1024 * 1024;
/**
 * The most frames of a read kept for its reader. Each costs memory of its own however few bytes it carries, so a window
 * of tiny ones would hold many times its size; a host's window is 16 frames, or 128 from one before it sent larger ones.
 */
export const FILE_STREAM_FRAMES_MAX = 16 * 1024;

/**
 * `sandbox.files.open`'s params: a file of a sandbox on a port stream (`HOST_FEATURES.fileStreams`). `read`: the host
 * answers `{ size }`, sends the file's bytes on the stream and closes it. `write`: Kantel sends the bytes, then an
 * empty frame for the end; the host writes them beside the file, moves them over it once all have arrived, and closes
 * the stream with a reason of `ok <size>`, or `error <code>: <message>` (nothing is moved then).
 *
 * Both ways the receiver sends `stream.ack`s of how much it has taken, and the sender stays within
 * `FILE_STREAM_WINDOW_BYTES` of them, so neither end buffers a file whatever the other's speed.
 */
export interface HostFileOpen {
	readonly sandboxId: string;
	readonly stream: number;
	readonly path: string;
	readonly op: "read" | "write";
	/** For a write: the file's permissions, such as 0o644 (the default). */
	readonly mode?: number;
	/** For a write: only where nothing is (`HOST_FEATURES.fileIfAbsent`), asked before the bytes and as they are put there. */
	readonly ifAbsent?: boolean;
	/**
	 * For a read: Kantel acks what its reader takes (`stream.ack`), so the host stays within `FILE_STREAM_WINDOW_BYTES`
	 * of it. Absent (an older Kantel), the host sends as fast as it can.
	 */
	readonly acks?: boolean;
}

/** A file part call's (`sandbox.files.part`) most bytes, decoded: well inside a replica's relayed call (4 MiB). */
export const FILE_PART_CALL_MAX_BYTES = 2 * 1024 * 1024;

/** `sandbox.files.part`'s, `.complete`'s and `.abort`'s params (`HOST_FEATURES.fileParts`). */
export interface HostFilePart {
	readonly sandboxId: string;
	readonly path: string;
	readonly upload: string;
	readonly offset?: number;
	readonly data?: string;
	readonly size?: number;
	readonly sha256?: string;
	readonly mode?: number;
	/** The placement it is for, as `sandbox.files.write` takes it (`HostMethods.fileWrite`). */
	readonly admission?: string;
}

/**
 * The largest file `sandbox.files.write` takes, whose bytes go in its message as base64 (four bytes for each three):
 * what fits HOST_MESSAGE_LIMIT_BYTES with a mebibyte to spare for the rest of the message. A larger one needs the host
 * to stream files (`file-streams`).
 */
export const HOST_WRITE_FILE_MAX_BYTES = Math.floor(((HOST_MESSAGE_LIMIT_BYTES - 1024 * 1024) * 3) / 4);
