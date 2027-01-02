/** A sandbox's files, whole and in parts, their signed URLs and archives. */
import { DEFAULT_FILE_URL_TTL_SECONDS, MAX_FILE_URL_TTL_SECONDS } from "@kantel/contracts/mounts";
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { cursor, limit, nextCursor } from "./common.ts";

export const FileEncoding = Type.Union([Type.Literal("utf8"), Type.Literal("base64")], { title: "FileEncoding" });

export const FilePathQuery = Type.Object(
	{
		path: Type.String({
			minLength: 1,
			description: "An absolute path, or one relative to a microVM's `/home/user` or an isolate's `/workspace`.",
		}),
	},
	{ title: "FilePathQuery" },
);

export const ReadFileQuery = Type.Object(
	{
		path: Type.String({ minLength: 1 }),
		encoding: Type.Optional(FileEncoding),
		offset: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"Read from this byte (default 0). With `offset` or `length`, a file of any size is read a part at a time.",
			}),
		),
		length: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 1024 * 1024,
				description: "Read at most this many bytes: default, and at most, 1 MiB (1048576).",
			}),
		),
	},
	{ title: "ReadFileQuery" },
);

export const ReadSnapshotFileQuery = Type.Object(
	{
		path: Type.String({ minLength: 1 }),
		encoding: Type.Optional(FileEncoding),
	},
	{ title: "ReadSnapshotFileQuery" },
);

export const FileContent = Type.Object(
	{
		path: Type.String(),
		encoding: FileEncoding,
		content: Type.String({ description: "The file, or with `offset` or `length`, the part read." }),
		size: Type.Integer({ description: "The whole file's size in bytes." }),
		offset: Type.Optional(
			Type.Integer({ description: "With `offset` or `length`: the byte `content` starts at. At `size`, it's empty." }),
		),
	},
	{
		title: "FileContent",
		description:
			"A file of at most 1 MiB, or a part of at most 1 MiB of a larger one, read with `offset` and `length`.",
	},
);

export const WriteFileBody = Type.Object(
	{
		path: Type.String({ minLength: 1 }),
		content: Type.String(),
		encoding: Type.Optional(FileEncoding),
		mode: Type.Optional(Type.String({ description: "Octal permissions, such as `0755`." })),
		ifAbsent: Type.Optional(
			Type.Boolean({
				description:
					"Write only where nothing is, decided in one step as the file is put in place. What is there stays, and the " +
					"call is `conflict`: with `details.reason` `file_exists` for a file or a symbolic link (wherever it leads), " +
					"and without it for a directory. `not_supported`, with nothing written, where the sandbox's host or image is " +
					"too old. A Kantel from before this field ignores it, and replaces what is there.",
			}),
		),
	},
	{ title: "WriteFileBody" },
);

export const FileEntry = Type.Object(
	{
		name: Type.String(),
		path: Type.String(),
		kind: Type.Union([Type.Literal("file"), Type.Literal("directory"), Type.Literal("symlink")]),
		size: Type.Integer(),
		modifiedAt: Type.Optional(Timestamp),
	},
	{ title: "FileEntry" },
);

export const FileList = Type.Object(
	{ path: Type.String(), items: Type.Array(FileEntry), nextCursor },
	{ title: "FileList" },
);

export const ListFilesQuery = Type.Object(
	{
		path: Type.Optional(
			Type.String({ description: "Default: a microVM's `/home/user` or an isolate's `/workspace`." }),
		),
		limit,
		cursor,
	},
	{ title: "ListFilesQuery" },
);

const fileUrlBody = {
	path: Type.String({
		minLength: 1,
		maxLength: 4096,
		description: "An absolute path, or one relative to a microVM's `/home/user` or an isolate's `/workspace`.",
	}),
	ttlSeconds: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: MAX_FILE_URL_TTL_SECONDS,
			description: `How long the URL may be used: default ${DEFAULT_FILE_URL_TTL_SECONDS} (15 minutes), at most ${MAX_FILE_URL_TTL_SECONDS}.`,
		}),
	),
};

export const FileUrlBody = Type.Object(fileUrlBody, { title: "FileUrlBody" });

export const UploadUrlBody = Type.Object(
	{
		...fileUrlBody,
		mode: Type.Optional(
			Type.String({
				description: "The file's octal permissions, such as `0755` (default `0644`); not `0000`.",
			}),
		),
		ifAbsent: Type.Optional(
			Type.Boolean({
				description:
					"The upload writes only where nothing is, as a file write's `ifAbsent` does: one that finds something there " +
					"is `conflict`, asked as it begins and again as the file is put in place. `not_supported` where the " +
					"sandbox's host or image is too old. The answer says it was heeded.",
			}),
		),
	},
	{ title: "UploadUrlBody" },
);

export const FileUrl = Type.Object(
	{
		url: Type.String({
			description:
				"The signed URL. Send the request straight to it, with no `Authorization` header. Treat it as a secret until " +
				"it expires.",
		}),
		method: Type.Union([Type.Literal("GET"), Type.Literal("PUT")], {
			description: "`GET` downloads the file. `PUT` uploads the request's raw body as the file.",
		}),
		path: Type.String({ description: "The absolute path the URL is bound to." }),
		mode: Type.Optional(
			Type.String({
				description:
					"The `mode` an upload was asked for with, such as `0755`. Absent from a Kantel from before it took one, whose " +
					"upload would be `0644`.",
			}),
		),
		ifAbsent: Type.Optional(
			Type.Boolean({
				description:
					"True where an upload was asked for with `ifAbsent`. Absent from a Kantel from before it took that, whose " +
					"upload would replace what is there.",
			}),
		),
		expiresAt: Timestamp,
	},
	{
		title: "FileUrl",
		description:
			"A short-lived URL for one file of one sandbox, streamed to or from the sandbox's host, so a file of any " +
			"size moves without base64.",
	},
);

export const ExtractArchiveQuery = Type.Object(
	{
		path: Type.String({
			minLength: 1,
			maxLength: 4096,
			description:
				"The directory to extract into, made if missing: absolute, or relative to a microVM's `/home/user`. Not in " +
				"or over a mount.",
		}),
	},
	{ title: "ExtractArchiveQuery" },
);

export const ExtractedArchive = Type.Object(
	{
		path: Type.String({ description: "The absolute directory it was extracted into." }),
		files: Type.Integer({ description: "Files written." }),
		directories: Type.Integer({ description: "Directories made." }),
		symlinks: Type.Integer({ description: "Symbolic links made." }),
		bytes: Type.Integer({ description: "Bytes of the files written." }),
	},
	{ title: "ExtractedArchive" },
);

/** The most one part of a file written in parts carries: 64 MiB. */
export const MAX_FILE_PART_BYTES = 64 * 1024 * 1024;

/** The largest file written in parts: 64 GiB, and no more than the sandbox's disk has free. */
export const MAX_FILE_PARTS_BYTES = 64 * 1024 * 1024 * 1024;

const uploadId = Type.String({
	pattern: "^[A-Za-z0-9_-]{8,64}$",
	description:
		"Your name for this upload, 8 to 64 letters, digits, `-` or `_`, such as a UUID: the same on each of its parts " +
		"and its completion. A new one for each upload.",
});

const filePartsPath = Type.String({
	minLength: 1,
	maxLength: 4096,
	description: "The file's path: absolute, or relative to a microVM's `/home/user`. Not in or over a mount.",
});

export const FilePartsQuery = Type.Object({ path: filePartsPath, upload: uploadId }, { title: "FilePartsQuery" });

export const WriteFilePartQuery = Type.Object(
	{
		path: filePartsPath,
		upload: uploadId,
		offset: Type.Integer({
			minimum: 0,
			maximum: MAX_FILE_PARTS_BYTES,
			description: "The byte of the file this part starts at.",
		}),
	},
	{ title: "WriteFilePartQuery" },
);

export const FilePart = Type.Object(
	{
		path: Type.String({ description: "The file's absolute path." }),
		upload: Type.String(),
		offset: Type.Integer(),
		size: Type.Integer({ description: "The bytes of this part written." }),
	},
	{ title: "FilePart", description: "A part written. Nothing is at `path` until the upload is completed." },
);

export const CompleteFilePartsBody = Type.Object(
	{
		path: filePartsPath,
		upload: uploadId,
		size: Type.Integer({ minimum: 0, maximum: MAX_FILE_PARTS_BYTES, description: "The whole file's size in bytes." }),
		sha256: Type.String({
			pattern: "^[0-9a-fA-F]{64}$",
			description: "The whole file's SHA-256, in hex.",
		}),
		mode: Type.Optional(
			Type.String({ description: "Octal permissions, such as `0755` (default `0644`); not `0000`." }),
		),
	},
	{ title: "CompleteFilePartsBody" },
);

export type FileUrl = Static<typeof FileUrl>;
export type ExtractedArchive = Static<typeof ExtractedArchive>;
export type FilePartsQuery = Static<typeof FilePartsQuery>;
export type WriteFilePartQuery = Static<typeof WriteFilePartQuery>;
export type FilePart = Static<typeof FilePart>;
export type CompleteFilePartsBody = Static<typeof CompleteFilePartsBody>;
export type FileEntry = Static<typeof FileEntry>;
