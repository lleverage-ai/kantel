/**
 * Files, whole and in parts (any size, without base64), and by signed URL; and archives, with mounts (experimental, behind
 * the deployment's KANTEL_MOUNTS switch).
 */
import {
	CompleteFilePartsBody,
	ExtractArchiveQuery,
	ExtractedArchive,
	FileContent,
	FileEntry,
	FileList,
	FilePart,
	FilePartsQuery,
	FilePathQuery,
	FileUrl,
	FileUrlBody,
	ListFilesQuery,
	ReadFileQuery,
	SandboxPath,
	UploadUrlBody,
	WriteFileBody,
	WriteFilePartQuery,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { describe, MOUNTS, scope } from "./common.ts";

/** Where file URLs are refused. */
const STREAMED =
	"microVMs only: `not_supported` for an isolate, a stand-in sandbox, and one whose host is too old to stream files.";

export const readFile = defineRoute({
	operationId: "readFile",
	method: "GET",
	path: "/sandboxes/{sandboxId}/files",
	tag: "files",
	summary: "Read a file",
	description: describe(
		"A file of up to 1 MiB, as UTF-8 text unless `encoding` asks for base64. A larger file is read in parts of up " +
			"to 1 MiB with `offset` and `length`; `size` in the answer is the whole file's. Use base64 for a part of a " +
			"binary file, or of a text file cut mid-character.",
		scope("files"),
	),
	params: SandboxPath,
	query: ReadFileQuery,
	answer: { status: 200, description: "The file.", schema: FileContent },
	errors: ["invalid", "forbidden", "not_found", "conflict"],
});

export const writeFile = defineRoute({
	operationId: "writeFile",
	method: "PUT",
	path: "/sandboxes/{sandboxId}/files",
	tag: "files",
	summary: "Write a file",
	description: describe(
		"Writes a file, making its directories, replacing what was there. `createFile` writes one only where nothing is.",
		scope("files"),
	),
	params: SandboxPath,
	body: WriteFileBody,
	answer: { status: 200, description: "The file written.", schema: FileEntry },
	errors: ["invalid", "forbidden", "not_found", "conflict"],
});

// A route of its own, and not a field of a write: a Kantel from before it refuses it, where it would drop a field it
// doesn't know and replace what is there.
export const createFile = defineRoute({
	operationId: "createFile",
	method: "POST",
	path: "/sandboxes/{sandboxId}/files",
	tag: "files",
	summary: "Create a file",
	description: describe(
		"Writes a file only where nothing is, making its directories: decided in one step as the file is put in place, so",
		"of several at once one is made. What is there stays, and the call is `conflict`: with `details.reason`",
		"`file_exists` for a file or a symbolic link (wherever it leads), and without it for a directory. `not_supported`,",
		"with nothing written, where the sandbox's host or image is too old. A Kantel from before this call answers 405,",
		"with nothing written.",
		scope("files"),
	),
	params: SandboxPath,
	body: WriteFileBody,
	answer: { status: 201, description: "The file written.", schema: FileEntry },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported"],
});

export const deleteFile = defineRoute({
	operationId: "deleteFile",
	method: "DELETE",
	path: "/sandboxes/{sandboxId}/files",
	tag: "files",
	summary: "Delete a file",
	description: describe("Deletes a file, or a directory and everything in it.", scope("files")),
	params: SandboxPath,
	query: FilePathQuery,
	answer: { status: 204, description: "Deleted." },
	errors: ["invalid", "forbidden", "not_found", "conflict"],
});

export const listFiles = defineRoute({
	operationId: "listFiles",
	method: "GET",
	path: "/sandboxes/{sandboxId}/files/list",
	tag: "files",
	summary: "List a directory",
	description: describe(scope("files")),
	params: SandboxPath,
	query: ListFilesQuery,
	answer: { status: 200, description: "The directory's entries.", schema: FileList },
	errors: ["invalid", "forbidden", "not_found", "conflict"],
});

export const createUploadUrl = defineRoute({
	operationId: "createUploadUrl",
	method: "POST",
	path: "/sandboxes/{sandboxId}/files/upload-url",
	tag: "files",
	summary: "Get an upload URL for a file",
	description: describe(
		"A short-lived URL on the API, streamed straight to the sandbox's host: `PUT` the file to it as the raw request",
		"body, of any size, with no `Authorization` header; the answer is `{ path, size }`, with the `mode` it was given if you asked for one. Missing directories are made, and a file already there is replaced only once the upload",
		"is complete, or with `ifAbsent` not at all. The URL is bound to this sandbox and path, and expires after `ttlSeconds`. A path in a read-only",
		"mount is refused (`conflict`). The sandbox must be running when the URL is used. Treat it as a secret. A proxy in",
		"front of Kantel may take less in one request than your file: send it in parts (`writeFilePart`) then.",
		STREAMED,
		scope("files"),
	),
	params: SandboxPath,
	body: UploadUrlBody,
	answer: { status: 200, description: "The URL.", schema: FileUrl },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported"],
});

export const createDownloadUrl = defineRoute({
	operationId: "createDownloadUrl",
	method: "POST",
	path: "/sandboxes/{sandboxId}/files/download-url",
	tag: "files",
	summary: "Get a download URL for a file",
	description: describe(
		"A short-lived URL on the API, streamed straight from the sandbox's host: `GET` it, with no `Authorization`",
		"header, for the file's bytes as they are when it is fetched, whatever its size (`HEAD` for its size alone). The URL is bound to this sandbox and path, and expires",
		"after `ttlSeconds`. The sandbox must be running when the URL is used. Treat it as a secret.",
		STREAMED,
		scope("files"),
	),
	params: SandboxPath,
	body: FileUrlBody,
	answer: { status: 200, description: "The URL.", schema: FileUrl },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported"],
});

export const extractArchive = defineRoute({
	operationId: "extractArchive",
	method: "PUT",
	path: "/sandboxes/{sandboxId}/files/archive",
	tag: "files",
	summary: "Extract an archive into a directory",
	description: describe(
		"Writes every file, directory and symbolic link of a tar (or a gzipped tar) into `path`, in one call. An entry",
		"whose name is absolute or climbs out of `path` (`..`), a link that points out of it, an entry under such a link,",
		"and hard links, devices and FIFOs are refused (`invalid`) before anything is written. A `path` in a read-only",
		"mount, or with one under it, is refused (`conflict`). Files are owned by the sandbox's user, with their modes",
		"from the tar.",
		scope("files"),
		MOUNTS,
	),
	params: SandboxPath,
	query: ExtractArchiveQuery,
	rawBody: {
		media: ["application/x-tar", "application/gzip"],
		description: "The archive: a tar (POSIX or GNU), gzipped or not.",
	},
	answer: { status: 200, description: "What was extracted.", schema: ExtractedArchive },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported", "unavailable"],
});

const PARTS =
	"A file goes up in parts, in any order and at once if you like, each the raw bytes from its `offset`, under an " +
	"`upload` ID of yours; then one completion with its size and SHA-256. Nothing is at `path` until the completion " +
	"has checked both, and then the file replaces what was there in one step. microVMs only.";

export const writeFilePart = defineRoute({
	operationId: "writeFilePart",
	method: "PUT",
	path: "/sandboxes/{sandboxId}/files/parts",
	tag: "files",
	summary: "Write a part of a file",
	description: describe(
		PARTS,
		"A part is the request's raw body, at most 64 MiB (67108864 bytes); the file is at most 64 GiB, and no more than",
		"the sandbox's disk has free (`exhausted`). Sending a part again writes it again. The parts are kept beside the",
		"file, on the sandbox's disk, until the upload is completed or aborted; an upload with no part for an hour, and",
		"every upload of a sandbox that stops without its memory, is discarded.",
		scope("files"),
	),
	params: SandboxPath,
	query: WriteFilePartQuery,
	rawBody: { media: ["application/octet-stream"], description: "The part's bytes, at most 64 MiB." },
	answer: { status: 200, description: "The part written.", schema: FilePart },
	errors: ["invalid", "forbidden", "not_found", "conflict", "exhausted", "not_supported", "unavailable"],
});

export const completeFileParts = defineRoute({
	operationId: "completeFileParts",
	method: "POST",
	path: "/sandboxes/{sandboxId}/files/parts/complete",
	tag: "files",
	summary: "Complete a file written in parts",
	description: describe(
		"Checks that the parts written come to `size` bytes with the SHA-256 `sha256`, then moves the file into place",
		"with `mode` (default `0644`), owned by the sandbox's user, replacing what was at `path`. A check that fails is",
		"`invalid`, and the upload is discarded with nothing at `path`: send it again under a new `upload` ID. Completing",
		"again answers as the first time while `path` still has that size and SHA-256, so a lost answer can be asked",
		"for again; an upload that isn't known is `conflict`.",
		scope("files"),
	),
	params: SandboxPath,
	body: CompleteFilePartsBody,
	answer: { status: 200, description: "The file written.", schema: FileEntry },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported", "unavailable"],
});

export const abortFileParts = defineRoute({
	operationId: "abortFileParts",
	method: "DELETE",
	path: "/sandboxes/{sandboxId}/files/parts",
	tag: "files",
	summary: "Abort a file written in parts",
	description: describe(
		"Discards an upload's parts. What is at `path` is untouched. An upload that isn't known is fine too.",
		scope("files"),
	),
	params: SandboxPath,
	query: FilePartsQuery,
	answer: { status: 204, description: "Discarded." },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported", "unavailable"],
});

export const fileRoutes = {
	readFile,
	writeFile,
	createFile,
	deleteFile,
	listFiles,
	writeFilePart,
	completeFileParts,
	abortFileParts,
	createUploadUrl,
	createDownloadUrl,
	extractArchive,
} as const;
