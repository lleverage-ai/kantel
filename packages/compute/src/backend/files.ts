/**
 * A sandbox's files: read, listed, streamed and written in parts.
 */

/** A file being read as a stream: its size, when known up front, and its bytes. */
export interface FileStream {
	readonly size?: number;
	readonly body: ReadableStream<Uint8Array>;
}

/** A part of a file: at most `length` bytes from `offset`. */
export interface FileRange {
	readonly offset: number;
	readonly length: number;
}

/** What a read answers: the bytes read, and the whole file's size. */
export interface FileRead {
	readonly bytes: Uint8Array;
	/** Canonical standard base64 of `bytes`, when the backend already has it (e.g. a host RPC). */
	readonly base64?: string;
	readonly size: number;
}

/** One entry of a directory. */
export interface BackendFileEntry {
	readonly name: string;
	/** Absolute. */
	readonly path: string;
	readonly kind: "file" | "directory" | "symlink";
	readonly size: number;
	readonly modifiedAt?: number;
	/**
	 * A fenced write (an environment set-up's) the host dropped, because a newer set-up's write of the same path had
	 * landed: nothing was written, and the path holds the newer content.
	 */
	readonly fenced?: boolean;
}

/**
 * The part of a folder a list is asked for: at most `limit` entries, by name in the order of its bytes, from the first
 * past `after` (a name's bytes in base64, whether or not that file is still there).
 */
export interface FilesPage {
	readonly limit: number;
	readonly after?: string;
}

/**
 * A folder's entries. `paged`: they are the `FilesPage` asked for, and `next` is the `after` of the one that follows,
 * absent from the last. Without it they are the whole folder, for the caller to cut (`filesPage`).
 */
export interface BackendFileList {
	readonly entries: readonly BackendFileEntry[];
	readonly paged?: boolean;
	readonly next?: string;
}

/** Files streamed in and out of sandboxes, whatever their size (signed file URLs, archives). */
export interface BackendFileStreams {
	/** Whether a sandbox's files can be streamed, as it is placed now: with `ifAbsent`, written so only where none is. */
	available(sandboxId: string, ifAbsent?: boolean): Promise<boolean>;
	/** Streams a file out of a running sandbox. `not_supported` where the sandbox's host can't. */
	read(sandboxId: string, path: string): Promise<FileStream>;
	/** The size of a file `read` would stream now, opening no stream; rejects where that would. */
	size(sandboxId: string, path: string): Promise<number>;
	/**
	 * Streams `body` into a file, making its directories, replacing what was there only once the whole body has arrived.
	 * `not_supported`, with none of `body` read, where the sandbox's host can't. Once `signal` aborts it rejects
	 * (`aborted`), whatever it was waiting for, and what was there stays. One that stops moving is ended the same
	 * (`unavailable`). `ifAbsent` is `SandboxBackend.writeFile`'s, refused before `body` is read where something is there.
	 */
	write(
		sandboxId: string,
		path: string,
		body: ReadableStream<Uint8Array>,
		mode?: number,
		signal?: AbortSignal,
		ifAbsent?: boolean,
	): Promise<{ readonly size: number }>;
	/**
	 * Extracts the tar at `archive` (written there by `write`, already checked: see `TarCheck`) into the directory
	 * `target`, making it, then deletes the tar. The sandbox's own programs, shell and environment have no part in it, so a
	 * caller with only `files` runs nothing in the sandbox (`PUT /sandboxes/{id}/files/archive`). `not_supported` where the
	 * sandbox's host can't.
	 */
	extractArchive(sandboxId: string, archive: string, target: string): Promise<void>;
}

/** A large file written in parts, each sent again alone should it fail. `not_supported` where the host or image can't. */
export interface BackendFileParts {
	/**
	 * Writes `body` at `offset` into the staged file of upload `upload` of `path`, making its directories; nothing is at
	 * `path` until `complete`. Answers the bytes written. `signal` aborts once its sender has gone.
	 */
	write(
		sandboxId: string,
		path: string,
		upload: string,
		offset: number,
		body: ReadableStream<Uint8Array>,
		signal?: AbortSignal,
	): Promise<{ readonly size: number }>;
	/**
	 * Moves upload `upload`'s staged file over `path` once it is `size` bytes with SHA-256 `sha256` (hex), with `mode`
	 * (default 0o644), owned by the sandbox's user. A failed check is `invalid` and discards the upload; one unknown is
	 * `conflict`, unless `path` already has that size and SHA-256 (a repeat).
	 */
	complete(
		sandboxId: string,
		path: string,
		upload: string,
		size: number,
		sha256: string,
		mode?: number,
	): Promise<BackendFileEntry>;
	/** Discards upload `upload` of `path`; one unknown is fine. */
	abort(sandboxId: string, path: string, upload: string): Promise<void>;
}
