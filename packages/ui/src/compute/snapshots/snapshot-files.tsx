// A sandbox's or a snapshot's files as a file browser (compute console): one folder at a time in dense rows, folders
// first, with the path as breadcrumbs and Up over them, and the file picked in the preview beside the list (in its
// place on a phone). Where the browser is (the folder, and the file open in it) is the host's to keep, in the address
// on the console, so Back, Forward and links work.
//
// Everything is read on demand through the `source` the host binds: a folder's first entries when it opens, the next on
// Show more, and a file's first part only when it's picked, the next on Load more. Nothing is read ahead, and a file the
// preview can't show (a binary, by its name or its bytes) is read no further. Stories bind the source to fixtures.
//
// A running sandbox's files change (`live`): Refresh, and coming back to the tab, read the folder again, as much of it as
// was shown, and the open file where the folder says it has changed.
//
// Where it may go depends on the sandbox (`filesRoot`): an isolate has only /workspace, so the browser starts there and
// never goes above it; a microVM's opens at its person's home, /home/user, and may go up to /.

import { type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FilePreview, type FilePreviewBody } from "../../preview/file-preview.tsx";
import { Breadcrumbs, type Crumb } from "../../primitives/breadcrumbs.tsx";
import { Button, IconButton } from "../../primitives/button.tsx";
import { fileTypeIcon } from "../../primitives/file-icons.ts";
import { PageHeader } from "../../primitives/form-layout.tsx";
import { compactAge } from "../../primitives/format.ts";
import { useReloadOn } from "../../primitives/load.ts";
import { FolderUpIcon, LucideFolderIcon, ReconnectIcon } from "../../primitives/lucide.tsx";
import { CommandBlock } from "../../primitives/one-time-secret.tsx";
import { usePageShown } from "../../primitives/page-shown.ts";
import { plainClick } from "../../primitives/plain-click.ts";
import { Skeleton } from "../../primitives/spinner.tsx";
import { Notice } from "../../primitives/surface.tsx";
import {
	bytesText,
	cliCopyOutCommand,
	type FilePart,
	type FileRange,
	FilesRefusedError,
	FileTooLargeError,
	type HistoryPage,
	type SandboxKind,
	type SnapshotEntry,
} from "../compute-model.ts";
import { ShowMore, useFolder } from "../history.tsx";
import { messageOf, None, table, tableFrame, td, th } from "../parts.tsx";
import { DropFiles, UploadButton } from "../sandboxes/drop-files.tsx";
import type { Dropped } from "../sandboxes/uploads.ts";

/** Where the browser is: the open folder and its open file. */
export interface FilesAt {
	/**
	 * The folder from the filesystem's root, with no leading slash ("" is /). Absent: where the browser starts, its
	 * root's `start`.
	 */
	readonly path?: string;
	/** The name of the file open in the preview, in that folder. */
	readonly file?: string;
}

/** What the browser reads, on demand. */
export interface FilesSource {
	/** A folder's entries, a part at a time: the browser puts what it has of them in order. */
	list(id: string, path: string): Promise<HistoryPage<SnapshotEntry>>;
	/** A part of a file. */
	read(id: string, path: string, range: FileRange): Promise<FilePart>;
	/** The largest file `read` gives: a snapshot's source has one, a sandbox's reads a file of any size in parts. */
	readonly maxFileBytes?: number;
	/** A link the browser downloads a file from as it is, of any size. Absent, or undefined: Download reads it in parts. */
	downloadLink?(id: string, path: string): Promise<string | undefined>;
}

/** Where a file browser may go, and where it starts. Paths are from the filesystem's root, with no leading slash. */
export interface FilesRoot {
	/** The highest folder it goes to: "" for /. */
	readonly top: string;
	/** What the top's crumb says. */
	readonly label: string;
	/** Where it opens when the address names no folder: the top or a folder in it. */
	readonly start: string;
}

/** An isolate's files are its workspace and nothing else: the host refuses any path outside /workspace. */
export const ISOLATE_ROOT: FilesRoot = { top: "workspace", label: "workspace", start: "workspace" };
/**
 * A microVM is a whole machine: the browser opens at its person's home, /home/user (where the API's paths and commands
 * start, and where its files are), and may go up to /.
 */
export const MICROVM_ROOT: FilesRoot = { top: "", label: "Root", start: "home/user" };
/** Where the kind of sandbox isn't known: the whole filesystem, from /. */
export const WHOLE_ROOT: FilesRoot = { top: "", label: "Root", start: "" };

/** Where the browser may go in a sandbox of this kind, or in one whose kind isn't known. */
export const filesRoot = (kind: SandboxKind | undefined): FilesRoot =>
	kind === "isolate" ? ISOLATE_ROOT : kind === "microvm" ? MICROVM_ROOT : WHOLE_ROOT;

/** Whether `path` is `top` or a folder in it. */
export const within = (path: string, top: string): boolean => top === "" || path === top || path.startsWith(`${top}/`);

/**
 * The folder the browser shows for an address's: its start where the address names none, and the top where it names
 * one above or beside the top (`?path=/` on an isolate), which is never asked for.
 */
export const folderIn = (root: FilesRoot, path: string | undefined): string =>
	path === undefined ? root.start : within(path, root.top) ? path : root.top;

/** The folders from the top down to `path` (in it), each by its path: none at the top itself. */
export function foldersBelow(root: FilesRoot, path: string): string[] {
	if (path === root.top || !within(path, root.top)) return [];
	const below = (root.top === "" ? path : path.slice(root.top.length + 1)).split("/");
	return below.map((_, index) => join(root.top, below.slice(0, index + 1).join("/")));
}

/** A start folder that a read of it found refused: by the source and sandbox or snapshot it was read from. */
interface MissingStart {
	readonly source: FilesSource;
	readonly snapshotId: string;
	readonly start: string;
}

export interface SnapshotFilesProps {
	readonly source: FilesSource;
	/** Where it may go and where it starts: by the kind of sandbox the files are of. The whole filesystem without. */
	readonly root?: FilesRoot;
	/** The snapshot's ID, or a running sandbox's. */
	readonly snapshotId: string;
	/**
	 * What the snapshot is called, as the heading: a saved snapshot's name, or a sandbox's and when it was taken. None
	 * under a sandbox page's tabs, where the page says whose files they are.
	 */
	readonly label?: string;
	/** The line under the heading. */
	readonly lede?: string;
	readonly at: FilesAt;
	readonly now: number;
	/** Says where the back button goes: "Back to saved snapshots". No back button without `onBack`. */
	readonly backLabel?: string;
	readonly onBack?: () => void;
	/** They can change, as a running sandbox's do and a snapshot's don't: Refresh, and read again as the tab is shown. */
	readonly live?: boolean;
	/** Puts files in the open folder: Upload, and dropping them on it. Absent: neither. */
	readonly onUpload?: ((folder: string, files: readonly Dropped[]) => void) | undefined;
	/** Moves on as the folder may have changed, to read it again: for `onUpload`'s files. */
	readonly changed?: number | undefined;
	/** A folder was read, all of it that shows, in a read begun when `changed` was `at`. */
	readonly onRead?: ((folder: string, at: number) => void) | undefined;
	/** Opens a folder, or a file in the preview, or closes it. */
	readonly onNavigate: (at: FilesAt) => void;
	/** The address of a place in the browser, so its folders and files are links. */
	readonly href?: (at: FilesAt) => string;
}

/** How much of a file the preview reads at a time, and the most it reads before leaving the rest to Download. */
export const PREVIEW_PART_BYTES = 256 * 1024;
export const PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
/** With no link to one, Download reads a file in parts of the API's largest, a few at a time, up to this much. */
const DOWNLOAD_PART_BYTES = 1024 * 1024;
const DOWNLOAD_AT_ONCE = 4;
export const DOWNLOAD_MAX_BYTES = 64 * 1024 * 1024;

/** Files the preview doesn't read at all: images, archives, media, fonts, binaries and databases. */
const BINARY_EXTENSIONS = new Set(
	(
		"png jpg jpeg gif webp bmp ico tif tiff avif heic psd pdf zip gz tgz bz2 xz zst 7z rar tar jar war whl deb rpm " +
		"wasm so dylib dll exe bin o a class pyc node mp3 mp4 m4a mov avi mkv webm wav flac ogg ttf otf woff woff2 " +
		"sqlite sqlite3 db iso dmg img qcow2 raw"
	).split(" "),
);

/** A file the preview leaves alone by its name. */
export function binaryByName(name: string): boolean {
	const dot = name.lastIndexOf(".");
	return dot > 0 && BINARY_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

/**
 * The text of a file's first bytes, or undefined for a binary (a NUL, or bytes that aren't UTF-8). Short of the whole
 * file, a character cut off at the end waits for the next part.
 */
export function textOf(bytes: Uint8Array, whole: boolean): string | undefined {
	if (bytes.includes(0)) return undefined;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: !whole });
	} catch {
		return undefined;
	}
}

const byName = new Intl.Collator("en-GB");

/**
 * Folders first, then files, by name. Each once, as it was last read: an older gateway's next part can repeat an entry
 * where files were made meanwhile.
 */
export function sortEntries(entries: readonly SnapshotEntry[]): SnapshotEntry[] {
	return [...new Map(entries.map((entry) => [entry.path, entry])).values()].sort((a, b) =>
		a.kind === b.kind ? byName.compare(a.name, b.name) : a.kind === "folder" ? -1 : 1,
	);
}

/** The folder above `path`; the root's is itself. */
export const parentOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));

const join = (folder: string, name: string): string => (folder === "" ? name : `${folder}/${name}`);

/** A primary click on a link the browser follows itself; any other is left to the browser (a new tab). */
const follow = (event: MouseEvent, go: () => void) => {
	if (!plainClick(event) || event.altKey) return;
	event.preventDefault();
	go();
};

export function SnapshotFiles({
	source,
	snapshotId,
	root = WHOLE_ROOT,
	label,
	lede = "The files as they were when this snapshot was taken.",
	at: asked,
	now,
	backLabel,
	onBack,
	live = false,
	onUpload,
	changed,
	onRead,
	onNavigate,
	href,
}: SnapshotFilesProps) {
	// A start that isn't there (a microVM with no /home/user) opens at the top instead: known only from that sandbox's or
	// snapshot's own read of its start, never from another folder's.
	const [missingStart, setMissingStart] = useState<MissingStart | undefined>(undefined);
	const startMissing =
		missingStart !== undefined &&
		missingStart.source === source &&
		missingStart.snapshotId === snapshotId &&
		missingStart.start === root.start;
	const path = asked.path === undefined && startMissing ? root.top : folderIn(root, asked.path);
	// Whether or not the address names it, so opening a file in it, which does, doesn't read it again.
	const readingStart = path === root.start && root.start !== root.top;
	// A file named beside a folder that isn't shown isn't opened.
	const at: FilesAt =
		asked.file === undefined || (asked.path !== undefined && asked.path !== path)
			? { path }
			: { path, file: asked.file };
	const list = () => {
		const first = source.list(snapshotId, path);
		if (!readingStart) return first;
		// What this read was of, as it was asked: its refusal is about this start and nothing shown since.
		const of: MissingStart = { source, snapshotId, start: path };
		return first.catch((error: unknown) => {
			if (error instanceof FilesRefusedError) setMissingStart(of);
			throw error;
		});
	};
	const read = useFolder(list, [source, snapshotId, path, readingStart], () => () => {
		if (changed !== undefined) onRead?.(path, changed);
	});
	const { state, reload } = read;
	const onScreen = usePageShown();
	useReloadOn(onScreen, () => {
		if (live && onScreen) reload();
	});
	useReloadOn(changed, reload);
	const listed = state.status === "ready" ? state.value : undefined;
	const entries = useMemo(() => (listed === undefined ? undefined : sortEntries(listed)), [listed]);
	const openEntry =
		at.file === undefined ? undefined : entries?.find((entry) => entry.kind === "file" && entry.name === at.file);
	// A file named in the address opens at once, before its folder is read (and where the folder doesn't list it).
	const open: SnapshotEntry | undefined =
		at.file === undefined ? undefined : (openEntry ?? { name: at.file, path: join(path, at.file), kind: "file" });

	const folders = foldersBelow(root, path);
	const place = (to: string) => ({
		key: to,
		...(href === undefined ? {} : { href: href({ path: to }) }),
		onSelect: () => onNavigate({ path: to }),
	});
	const nameOf = (folder: string) => folder.slice(folder.lastIndexOf("/") + 1);
	const parents: Crumb[] =
		folders.length === 0
			? []
			: [
					{ ...place(root.top), label: root.label },
					...folders.slice(0, -1).map((folder) => ({ ...place(folder), label: nameOf(folder) })),
				];
	const current = folders.at(-1);

	const opened = open !== undefined;
	// Into a folder that is there: what shows has been read.
	const upload =
		onUpload === undefined || entries === undefined ? undefined : (files: readonly Dropped[]) => onUpload(path, files);
	return (
		<>
			{onBack === undefined ? null : (
				<div>
					<button
						type="button"
						onClick={onBack}
						className="kt-focusable m-0 cursor-pointer rounded-xs border-0 bg-transparent p-0 text-sm text-muted hover:text-fg hover:underline"
					>
						{backLabel ?? "Back"}
					</button>
				</div>
			)}
			{label === undefined ? null : <PageHeader title={label} lede={lede} />}
			<div className="grid min-w-0 items-start gap-3 lg:grid-cols-2">
				<DropFiles
					folder={path}
					onDrop={upload}
					className={`flex min-w-0 flex-col gap-2 ${opened ? "max-lg:hidden" : "lg:col-span-2"}`}
				>
					<div className="flex min-h-control-md min-w-0 items-center gap-1.5">
						<IconButton
							variant="ghost"
							size="sm"
							label="Up"
							title="Up a folder"
							icon={<FolderUpIcon />}
							disabled={current === undefined}
							onClick={() => onNavigate({ path: parentOf(path) })}
							className="-ml-1"
						/>
						{live ? (
							<IconButton
								variant="ghost"
								size="sm"
								label="Refresh"
								icon={<ReconnectIcon />}
								busy={read.pending && entries !== undefined}
								onClick={reload}
							/>
						) : null}
						<Breadcrumbs
							label="Folder"
							parents={parents}
							current={<span className="truncate">{current === undefined ? root.label : nameOf(current)}</span>}
						/>
						{onUpload === undefined ? null : <UploadButton onFiles={upload} />}
					</div>
					{state.status === "error" && state.error instanceof FilesRefusedError ? (
						// A refusal stays a refusal: a line, and the way back to the top, never Try again.
						<div className="flex min-w-0 items-center justify-between gap-3 px-3 py-1">
							<p className="m-0 min-w-0 text-sm text-muted">{state.error.message}</p>
							{path === root.top ? null : (
								<Button size="xs" variant="ghost" onClick={() => onNavigate({ path: root.top })}>
									{root.top === "" ? "Go to the root" : `Go to ${root.label}`}
								</Button>
							)}
						</div>
					) : state.status === "error" ? (
						<Notice
							level="error"
							action={
								<Button size="xs" onClick={reload}>
									Try again
								</Button>
							}
						>
							{messageOf(state.error, "Kantel couldn't read this folder.")}
						</Notice>
					) : entries === undefined ? (
						<div className="px-3 py-2" aria-busy="true">
							<span className="kt-sr-only">Loading the folder</span>
							<Skeleton width="40%" />
						</div>
					) : entries.length === 0 ? (
						<p className="m-0 px-3 py-2 text-sm text-muted">Empty folder.</p>
					) : (
						<EntryList
							entries={entries}
							open={open?.name}
							now={now}
							href={href === undefined ? undefined : (entry) => href(atOf(entry))}
							onOpen={(entry) => onNavigate(atOf(entry))}
						/>
					)}
					<ShowMore of={read} />
				</DropFiles>
				{open === undefined ? null : (
					<FileView
						key={`${snapshotId}:${open.path}`}
						entry={open}
						source={source}
						snapshotId={snapshotId}
						onClose={() => onNavigate({ path })}
					/>
				)}
			</div>
		</>
	);
}

/** Where opening an entry goes: into a folder, or its file in the preview. */
const atOf = (entry: SnapshotEntry): FilesAt =>
	entry.kind === "folder" ? { path: entry.path } : { path: parentOf(entry.path), file: entry.name };

/**
 * The folder's entries as dense rows in the console's table style: the icon and name, the size and when it changed.
 * One line each at any width; on a phone the time folds away, and the size sits beside the name. Never cards.
 */
function EntryList({
	entries,
	open,
	now,
	href,
	onOpen,
}: {
	entries: readonly SnapshotEntry[];
	open: string | undefined;
	now: number;
	href: ((entry: SnapshotEntry) => string) | undefined;
	onOpen: (entry: SnapshotEntry) => void;
}) {
	return (
		<div className={tableFrame}>
			<table className={`${table} table-fixed`}>
				<thead>
					<tr>
						<th className={th} scope="col">
							Name
						</th>
						<th className={`${th} w-20 text-right`} scope="col">
							Size
						</th>
						<th className={`${th} w-24 text-right max-sm:hidden`} scope="col">
							Modified
						</th>
					</tr>
				</thead>
				<tbody>
					{entries.map((entry) => {
						const current = entry.kind === "file" && entry.name === open;
						const Icon = entry.kind === "folder" ? LucideFolderIcon : fileTypeIcon({ name: entry.name, type: "" });
						const name: ReactNode = (
							<>
								<span className="flex flex-none text-muted">
									<Icon size="sm" />
								</span>
								<span className="min-w-0 truncate">{entry.name}</span>
							</>
						);
						// The name covers its row, so the whole row opens it.
						const opener =
							"kt-focusable flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-xs text-left text-fg no-underline before:absolute before:inset-0";
						return (
							<tr
								key={entry.path}
								className={`relative ${current ? "bg-selected" : "hover:bg-hover"}`}
								data-entry={entry.path}
								data-row={current ? "selected" : undefined}
							>
								<td className={`${td} max-w-0 py-1`}>
									{href === undefined ? (
										<button
											type="button"
											className={opener}
											onClick={() => onOpen(entry)}
											{...(entry.kind === "file" ? { "aria-pressed": current } : {})}
										>
											{name}
										</button>
									) : (
										<a
											className={opener}
											href={href(entry)}
											onClick={(event) => follow(event, () => onOpen(entry))}
											{...(current ? { "aria-current": "true" } : {})}
										>
											{name}
										</a>
									)}
								</td>
								<td className={`${td} py-1 text-right text-muted tabular-nums`}>
									{entry.sizeBytes === undefined || entry.kind === "folder" ? <None /> : bytesText(entry.sizeBytes)}
								</td>
								<td className={`${td} py-1 text-right text-muted tabular-nums max-sm:hidden`}>
									{entry.modifiedAt === undefined ? <None /> : compactAge(entry.modifiedAt, now)}
								</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</div>
	);
}

type Reading =
	| { readonly status: "loading" }
	| { readonly status: "error"; readonly error: unknown }
	/** No preview: a binary, or a file too big to read here (`tooLarge`: nor to download). */
	| { readonly status: "none"; readonly size?: number; readonly tooLarge?: boolean }
	| {
			readonly status: "text";
			readonly bytes: Uint8Array;
			readonly text: string;
			readonly size: number;
			readonly more: "idle" | "loading" | "done";
			/** Why the next part couldn't be read; Load more tries again. */
			readonly failed?: unknown;
	  };

/**
 * A file's preview, read a part at a time: the first when it opens, the next on Load more, up to PREVIEW_MAX_BYTES.
 * A file that turns out not to be text is read no further, and one known to be larger than the source gives not at all.
 */
export function useFileReading(
	source: Pick<FilesSource, "read" | "maxFileBytes">,
	id: string,
	entry: Pick<SnapshotEntry, "name" | "path" | "sizeBytes" | "modifiedAt">,
) {
	const [reading, setReading] = useState<Reading>({ status: "loading" });
	const [attempt, setAttempt] = useState(0);
	const latest = useRef(reading);
	latest.current = reading;
	const live = useRef(true);
	useEffect(() => {
		live.current = true;
		return () => {
			live.current = false;
		};
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is Try again.
	useEffect(() => {
		let current = true;
		if (binaryByName(entry.name) || (entry.sizeBytes ?? 0) > (source.maxFileBytes ?? Number.POSITIVE_INFINITY)) {
			setReading({ status: "none", ...(entry.sizeBytes === undefined ? {} : { size: entry.sizeBytes }) });
			return;
		}
		setReading({ status: "loading" });
		source.read(id, entry.path, { offset: 0, length: PREVIEW_PART_BYTES }).then(
			(part) => {
				if (current) setReading(readingOf(part.bytes, part.size));
			},
			(error: unknown) => {
				if (!current) return;
				if (error instanceof FileTooLargeError) {
					const size = error.size ?? entry.sizeBytes;
					setReading({ status: "none", tooLarge: true, ...(size === undefined ? {} : { size }) });
				} else setReading({ status: "error", error });
			},
		);
		return () => {
			current = false;
		};
	}, [source, id, entry.path, entry.name, attempt]);

	// What its folder says of it, once that is read: a change means that what shows is of an older one.
	const said = entry.sizeBytes === undefined ? undefined : `${entry.sizeBytes} ${entry.modifiedAt}`;
	const readAs = useRef(said);
	useEffect(() => {
		const before = readAs.current;
		readAs.current = said ?? before;
		if (said === undefined || before === undefined || said === before) return;
		if (latest.current.status !== "text") {
			setAttempt((value) => value + 1);
			return;
		}
		let current = true;
		// In place of what shows, all at once and as far as it did, so the preview stays where it was scrolled to.
		// A part `more` has on its way goes on from the bytes this replaces, so it does nothing when it comes, or fails.
		const shown = () => {
			const now = latest.current;
			return now.status !== "text" ? 0 : now.bytes.byteLength + (now.more === "loading" ? PREVIEW_PART_BYTES : 0);
		};
		readStart(source, id, entry.path, shown).then(
			({ bytes, size }) => {
				if (current) setReading(readingOf(bytes, size));
			},
			(error: unknown) => {
				if (current) setReading({ status: "error", error });
			},
		);
		return () => {
			current = false;
		};
	}, [source, id, entry.path, said]);

	const more = useCallback(() => {
		const now = latest.current;
		if (now.status !== "text" || now.more !== "idle") return;
		const { failed: _, ...shown } = now;
		setReading({ ...shown, more: "loading" });
		// Whether this still goes on from what shows, however it ends: not once that was read again, or another came.
		const current = () => live.current && latest.current.status === "text" && latest.current.bytes === now.bytes;
		source.read(id, entry.path, { offset: now.bytes.byteLength, length: PREVIEW_PART_BYTES }).then(
			(part) => {
				if (!current()) return;
				// A file that shrank since its first part (a log rotated or truncated): what's shown is no longer its start.
				if (changedUnder(now.bytes.byteLength, now.size, part)) {
					setReading({ status: "error", error: new Error(FILE_CHANGED) });
					return;
				}
				const next = readingOf(joinBytes(now.bytes, part.bytes), part.size);
				// Text that stops being text further on: what was shown stays, and no more is read.
				setReading(next.status === "text" ? next : { ...now, more: "done" });
			},
			(failed: unknown) => {
				if (current()) setReading({ ...shown, more: "idle", failed });
			},
		);
	}, [source, id, entry.path]);

	return { reading, more, retry: () => setAttempt((value) => value + 1) };
}

function joinBytes(first: Uint8Array, rest: Uint8Array): Uint8Array {
	const bytes = new Uint8Array(first.byteLength + rest.byteLength);
	bytes.set(first);
	bytes.set(rest, first.byteLength);
	return bytes;
}

/** A file from its start, in parts as large as a download's, until `enough` bytes of it are read, or all of it. */
export async function readStart(
	source: Pick<FilesSource, "read">,
	id: string,
	path: string,
	enough: () => number,
): Promise<FilePart> {
	const wanted = (read: number) => Math.min(DOWNLOAD_PART_BYTES, Math.max(PREVIEW_PART_BYTES, enough() - read));
	let { bytes, size } = await source.read(id, path, { offset: 0, length: wanted(0) });
	while (bytes.byteLength < size && bytes.byteLength < enough()) {
		const part = await source.read(id, path, { offset: bytes.byteLength, length: wanted(bytes.byteLength) });
		if (changedUnder(bytes.byteLength, size, part)) throw new Error(FILE_CHANGED);
		bytes = joinBytes(bytes, part.bytes);
		size = part.size;
	}
	return { bytes, size };
}

const FILE_CHANGED = "This file changed while Kantel was reading it.";

/**
 * Whether a file changed under a read of its parts: it's now shorter than it was, or than what was read of it, or it
 * ended before the size it says. A file that grew is read on (a log written to as it's read).
 */
export function changedUnder(read: number, size: number, part: FilePart): boolean {
	return part.size < size || part.size < read || (part.bytes.byteLength === 0 && read < part.size);
}

function readingOf(bytes: Uint8Array, size: number): Reading {
	const whole = bytes.byteLength >= size;
	const text = textOf(bytes, whole);
	if (text === undefined) return { status: "none", size };
	return {
		status: "text",
		bytes,
		text,
		size,
		more: whole || bytes.byteLength >= PREVIEW_MAX_BYTES ? "done" : "idle",
	};
}

/**
 * A whole file as Download saves it, at most DOWNLOAD_MAX_BYTES, read a few parts at a time. It is the file as long as it
 * was at the first part: one that grows meanwhile (a log) is saved to there, and one that shrinks or ends early fails.
 */
export async function readWhole(source: Pick<FilesSource, "read">, id: string, path: string): Promise<Uint8Array> {
	const { bytes: first, size } = await source.read(id, path, { offset: 0, length: DOWNLOAD_PART_BYTES });
	if (size > DOWNLOAD_MAX_BYTES) throw new FileTooLargeError(size);
	if (first.byteLength >= size) return first;
	const whole = new Uint8Array(size);
	whole.set(first);
	let next = first.byteLength;
	const readOn = async () => {
		while (next < size) {
			let at = next;
			const end = Math.min(at + DOWNLOAD_PART_BYTES, size);
			next = end;
			while (at < end) {
				const part = await source.read(id, path, { offset: at, length: end - at });
				if (changedUnder(at, size, part)) throw new Error(FILE_CHANGED);
				whole.set(part.bytes.subarray(0, end - at), at);
				at += part.bytes.byteLength;
			}
		}
	};
	try {
		await Promise.all(Array.from({ length: DOWNLOAD_AT_ONCE }, readOn));
	} finally {
		// After a failure, the others read no more.
		next = size;
	}
	return whole;
}

/** Has the browser download what's at `href`. */
function save(href: string, name: string): void {
	const link = document.createElement("a");
	link.href = href;
	link.download = name;
	link.rel = "noopener";
	document.body.append(link);
	link.click();
	link.remove();
}

function saveBytes(bytes: Uint8Array, name: string): void {
	const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>]));
	save(url, name);
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** The file picked, in the preview. */
function FileView({
	entry,
	source,
	snapshotId,
	onClose,
}: {
	entry: SnapshotEntry;
	source: FilesSource;
	snapshotId: string;
	onClose: () => void;
}) {
	const { reading, more, retry } = useFileReading(source, snapshotId, entry);
	// `too-big`: asked for, it has no link, and is too big to read in parts.
	const [downloading, setDownloading] = useState<"idle" | "busy" | "too-big" | Error>("idle");
	const size = entry.sizeBytes ?? (reading.status === "text" || reading.status === "none" ? reading.size : undefined);
	const tooLong = size !== undefined && size > (source.maxFileBytes ?? DOWNLOAD_MAX_BYTES);
	const download = async () => {
		setDownloading("busy");
		try {
			const link = await source.downloadLink?.(snapshotId, entry.path);
			if (link !== undefined) save(link, entry.name);
			else if (tooLong) throw new FileTooLargeError(size);
			else saveBytes(await readWhole(source, snapshotId, entry.path), entry.name);
			setDownloading("idle");
		} catch (error) {
			if (error instanceof FileTooLargeError) setDownloading("too-big");
			else setDownloading(error instanceof Error ? error : new Error("Kantel couldn't download this file."));
		}
	};
	const body: FilePreviewBody =
		downloading instanceof Error
			? { status: "error", message: downloading.message, onRetry: () => void download() }
			: reading.status === "loading"
				? { status: "loading" }
				: reading.status === "error" && reading.error instanceof FilesRefusedError
					? { status: "error", message: reading.error.message }
					: reading.status === "error"
						? {
								status: "error",
								message: messageOf(reading.error, "Kantel couldn't read this file."),
								onRetry: retry,
							}
						: reading.status === "none"
							? { status: "none" }
							: {
									status: "text",
									text: reading.text,
									shown: reading.bytes.byteLength,
									size: reading.size,
									...(reading.more === "done" ? {} : { onMore: more, loadingMore: reading.more === "loading" }),
									...(reading.failed === undefined
										? {}
										: { moreFailed: messageOf(reading.failed, "Kantel couldn't read more.") }),
								};
	const tooBig =
		downloading === "too-big" ||
		(source.downloadLink === undefined && (tooLong || (reading.status === "none" && reading.tooLarge === true)));
	return (
		<FilePreview
			name={entry.name}
			path={`/${entry.path}`}
			{...(size === undefined ? {} : { size })}
			body={body}
			{...(!tooBig
				? { onDownload: () => void download(), downloading: downloading === "busy" }
				: source.maxFileBytes === undefined
					? {
							note: (
								<CommandBlock
									label="Too big to download here. Copy it with the CLI:"
									command={cliCopyOutCommand(snapshotId, `/${entry.path}`)}
									copyLabel="Copy"
									prompt
								/>
							),
						}
					: { note: `Snapshots only give files up to ${source.maxFileBytes / 1024 ** 2} MB.` })}
			onClose={onClose}
			onBack={onClose}
			className="max-h-160 lg:sticky lg:top-0"
		/>
	);
}
