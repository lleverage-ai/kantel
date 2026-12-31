// Folders and files, a running sandbox's and a snapshot's: a path, an entry, a part of a file, and refusing one.

import { type FileEntry, KantelApiError } from "@kantel/api/sdk";
import { FilesRefusedError, type SnapshotsSource } from "@kantel/ui";

type UiSnapshotEntry = Awaited<ReturnType<SnapshotsSource["list"]>>["entries"][number];

/**
 * A read whose refusal (a path outside what the sandbox has, such as anything but an isolate's /workspace, or one that
 * isn't there) is the UI's refusal, which it shows as a line and never offers to try again. Anything else (the host
 * unreachable) is as it was, for Try again.
 */
export async function refusing<T>(read: () => Promise<T>): Promise<T> {
	try {
		return await read();
	} catch (error) {
		if (refusedPath(error)) throw new FilesRefusedError(error.message);
		throw error;
	}
}

/** The API's codes for a path a sandbox won't read: `invalid` outside it, `not_found` absent. */
export const refusedPath = (error: unknown): error is KantelApiError =>
	error instanceof KantelApiError && (error.code === "invalid" || error.code === "not_found");

/** Standard base64 (the API's `content`) as bytes. */
function fromBase64(text: string): Uint8Array {
	const binary = atob(text);
	const out = new Uint8Array(binary.length);
	for (let at = 0; at < binary.length; at++) out[at] = binary.charCodeAt(at);
	return out;
}

/** A file's content as the API answered it, as bytes. */
export function contentBytes(file: { readonly encoding: "utf8" | "base64"; readonly content: string }): Uint8Array {
	return file.encoding === "base64" ? fromBase64(file.content) : new TextEncoder().encode(file.content);
}

export function entryOf(entry: FileEntry): UiSnapshotEntry {
	return {
		name: entry.name,
		// The API's paths are absolute; the UI's start at the root with no slash.
		path: entry.path.replace(/^\/+/, ""),
		// The UI has no symlinks: one shows as a file.
		kind: entry.kind === "directory" ? "folder" : "file",
		...(entry.kind === "directory" ? {} : { sizeBytes: entry.size }),
		...(entry.modifiedAt === undefined ? {} : { modifiedAt: entry.modifiedAt }),
	};
}

/** Folders first, then files, by name. */
export const foldersFirst = (a: UiSnapshotEntry, b: UiSnapshotEntry): number =>
	a.kind === b.kind ? a.name.localeCompare(b.name, "en-GB") : a.kind === "folder" ? -1 : 1;

/** A UI path (from the root, no leading slash) as the API's absolute one. */
export const absolute = (path: string): string => `/${path.replace(/^\/+/, "")}`;
