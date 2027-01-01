/**
 * An isolate's `/workspace` copied into a microVM on another host, by way of the control plane: listed, read, and
 * extracted there as one tar, its links made to point at the same files.
 */
import { TAR_END_BYTES, tarFileBytes, tarHead, UPGRADE_WORKSPACE } from "@kantel/compute";
import { base64ToBytes, bytesToBase64, KantelError } from "@kantel/contracts";
import type { FileTransferLimits } from "./backend-files.ts";
import { DISK_COPY_TIMEOUT_MS, type OnHost } from "./checked-calls.ts";
import { FILE_PART_CALL_MAX_BYTES, type HostExecResult, HostMethods } from "./protocol.ts";

/**
 * Where an upgrade's tar is put in the microVM before its host extracts it (and deletes it): a place of each copy's own,
 * so an extraction that comes late finds nothing in another's microVM, on a host from before it refuses one (`MoveTo`).
 */
const stagingOf = (admission: string | undefined): string =>
	admission === undefined ? "/tmp/.kantel-upgrade.tar" : `/tmp/.kantel-upgrade-${admission}.tar`;
/** How many pieces of the tar are on their way at once, each at most a file part's call (`FILE_PART_CALL_MAX_BYTES`). */
const UPGRADE_PIECES = 2;
/** How many of an isolate's files are read at once for one piece. */
const UPGRADE_READS = 8;
/** How many of an isolate's directories are listed at once. */
const UPGRADE_LISTS = 8;

/** An entry of an isolate's `/workspace` as an upgrade to another host lists it, before its files are read. */
export type WorkspaceEntry =
	| { readonly kind: "directory"; readonly name: string }
	| { readonly kind: "symlink"; readonly name: string; readonly target: string }
	| {
			readonly kind: "file";
			readonly name: string;
			readonly path: string;
			readonly size: number;
			readonly mode: number;
	  };

/**
 * The target a link at `name` (relative to `/workspace`) gets in an upgrade's tar, as kantel-host's own upgrade makes
 * it (`workspaceLink` in apps/host/internal/isolate/upgrade.go): one to `/workspace` or a path under it, which the
 * isolate resolves in its workspace, made relative to the link's directory (the rest of the path as it was, `..` and
 * all), so it points at the same file in the microVM and the host's extractor, which refuses an absolute link, takes
 * it. Any other is left as it was: one out of the workspace is refused there.
 */
const workspaceLink = (name: string, target: string): string => {
	const top = "/workspace";
	if (target !== top && !target.startsWith(`${top}/`)) return target;
	const rest = target.slice(top.length).replace(/^\/+/, "");
	const up = "../".repeat(name.split("/").length - 1);
	if (rest === "") return up === "" ? "." : up.slice(0, -1);
	return up + rest;
};

/**
 * Whether `target`, read as text from a link at `name` (relative to `/workspace`), stays in the workspace: the microVM's
 * extractor's test (`linkInside` in apps/host/internal/guest/extract.go), which never reads through the links it names.
 */
const linkStaysInside = (name: string, target: string): boolean => {
	if (target === "" || target.startsWith("/")) return false;
	let depth = name.split("/").length - 1;
	for (const part of target.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (depth === 0) return false;
			depth--;
		} else depth++;
	}
	return true;
};

/** Bounds on `resolveInWorkspace`'s work, which reads targets the guest wrote (as in kantel-host's). */
const MAX_LINK_TARGET = 4096;
const MAX_LINK_STEPS = 4096;
const MAX_LINK_HOPS = 40;

/** A listed entry, as `resolveInWorkspace` needs it: a directory, a file, or a link and its target. */
type ListedKind = { readonly kind: "directory" | "file" } | { readonly kind: "symlink"; readonly target: string };

/**
 * Walks `target` (relative, or absolute in `/workspace`) from `dir` as the isolate does, following the links it passes
 * through (not a last one, which is what the link names), at most `MAX_LINK_HOPS`. Every component it passes through
 * must be a directory or a link in `listed`, as the isolate needs it to be (a missing one, or a file, is ENOENT or
 * ENOTDIR there): one that isn't, a walk out of the workspace, a loop or too much work answers undefined. Else the path
 * in the workspace ("" for its top) it ends at. As `resolveInWorkspace` in apps/host/internal/isolate/upgrade.go.
 */
const resolveInWorkspace = (
	listed: ReadonlyMap<string, ListedKind>,
	dir: string,
	target: string,
): string | undefined => {
	const cur: string[] = target.startsWith("/") || dir === "" ? [] : dir.split("/");
	// What is left to walk, last component first, so each step takes one off the end.
	const pending: string[] = [];
	const push = (to: string): boolean => {
		if (to.length > MAX_LINK_TARGET) return false;
		let rest = to;
		if (to.startsWith("/")) {
			if (to !== "/workspace" && !to.startsWith("/workspace/")) return false;
			cur.length = 0;
			rest = to.slice("/workspace".length);
		}
		// "." stays, as a trailing "/" does (as "."): what comes before either must be a directory, as in the isolate.
		const parts = rest.split("/");
		if (rest.endsWith("/") && parts.length > 1) parts[parts.length - 1] = ".";
		for (let index = parts.length - 1; index >= 0; index--) {
			const part = parts[index];
			if (part !== undefined && part !== "") pending.push(part);
		}
		return true;
	};
	if (!push(target)) return undefined;
	let hops = 0;
	let steps = 0;
	for (let part = pending.pop(); part !== undefined; part = pending.pop()) {
		if (++steps > MAX_LINK_STEPS) return undefined;
		if (part === ".") continue;
		if (part === "..") {
			if (cur.length === 0) return undefined;
			cur.pop();
			continue;
		}
		cur.push(part);
		// The last component: what the link names, there or not.
		if (pending.length === 0) break;
		const entry = listed.get(cur.join("/"));
		if (entry?.kind === "directory") continue;
		if (entry?.kind !== "symlink") return undefined;
		if (++hops > MAX_LINK_HOPS) return undefined;
		cur.pop();
		if (!push(entry.target)) return undefined;
	}
	return cur.join("/");
};

/**
 * The target a link at `name` gets in an upgrade's tar, as kantel-host's own upgrade makes it (`exportLink` in
 * apps/host/internal/isolate/upgrade.go): `workspaceLink`'s, where that stays in the workspace as text; else, where the
 * isolate resolves it in the workspace through a link it names (`jump -> deep/sub`, then `jump/../../file`), the path to
 * that file relative to the link's directory. Any other is left as it was: the extractor refuses it.
 */
const exportLink = (listed: ReadonlyMap<string, ListedKind>, name: string, target: string): string => {
	const text = workspaceLink(name, target);
	if (linkStaysInside(name, text)) return text;
	const at = name.lastIndexOf("/");
	const resolved = resolveInWorkspace(listed, at < 0 ? "" : name.slice(0, at), text);
	if (resolved === undefined) return text;
	const up = "../".repeat(name.split("/").length - 1);
	if (resolved === "") return up === "" ? "." : up.slice(0, -1);
	return up + resolved;
};

/** A file of a sandbox, as `sandbox.files.list` answers it. */
interface ListedFile {
	readonly path: string;
	readonly type: string;
	readonly size: number;
	readonly mode?: number;
	readonly target?: string;
}

export interface WorkspaceFilesOptions {
	readonly onHost: OnHost;
	/** What is moved at most. */
	readonly moveLimits: { readonly files: number; readonly bytes: number };
	/** Takes room for a piece of them on its way here, as a file part's call does (`FileTransferLimits.place`). */
	readonly place?: FileTransferLimits["place"];
}

/** An entry as its tar has it: a file's permissions, or 0644 where none were listed. */
const modeOf = (entry: WorkspaceEntry): WorkspaceEntry =>
	entry.kind === "file" ? { ...entry, mode: entry.mode & 0o777 || 0o644 } : entry;

/** What a piece of an upgrade's tar holds, `at` its offset: an entry's head, or a file's bytes from `offset`. */
type TarPart =
	| { readonly at: number; readonly entry: WorkspaceEntry }
	| {
			readonly at: number;
			readonly path: string;
			readonly size: number;
			readonly offset: number;
			readonly length: number;
	  };

interface TarPiece {
	readonly parts: TarPart[];
	length: number;
}

/**
 * The tar of a listing, as pieces of at most `FILE_PART_CALL_MAX_BYTES` that are made one by one, in any order: where
 * everything goes follows from the listing alone, as the isolate is held still. A piece's bytes that no part fills are
 * the tar's zeros.
 */
function tarPieces(listing: readonly WorkspaceEntry[], at: number): TarPiece[] {
	let piece: TarPiece = { parts: [], length: 0 };
	const pieces = [piece];
	/** Room in the last piece for up to `length` bytes, `whole` only where they all go in one: how many there are. */
	const roomFor = (length: number, whole: boolean): number => {
		const left = FILE_PART_CALL_MAX_BYTES - piece.length;
		if (left > 0 && (!whole || left >= length)) return Math.min(left, length);
		piece = { parts: [], length: 0 };
		pieces.push(piece);
		return Math.min(FILE_PART_CALL_MAX_BYTES, length);
	};
	for (const entry of listing) {
		const head = roomFor(tarHead(entry, at).length, true);
		piece.parts.push({ at: piece.length, entry });
		piece.length += head;
		if (entry.kind !== "file") continue;
		const { path, size } = entry;
		// One listed as empty fills nothing, and is read all the same: that it is empty is checked as any size is.
		if (size === 0) piece.parts.push({ at: piece.length, path, size, offset: 0, length: 0 });
		for (let offset = 0; offset < tarFileBytes(size); ) {
			const room = roomFor(tarFileBytes(size) - offset, false);
			const length = Math.min(room, size - offset);
			if (length > 0) piece.parts.push({ at: piece.length, path, size, offset, length });
			piece.length += room;
			offset += room;
		}
	}
	roomFor(TAR_END_BYTES, true);
	piece.length += TAR_END_BYTES;
	return pieces;
}

/**
 * The microVM files go into: its host, and the placement it was made for, which every call that changes it names. Its
 * host refuses one for a microVM that has been replaced since under the same ID; an older host takes it.
 */
export interface MoveTo {
	readonly hostId: string;
	readonly admission?: string | undefined;
}

export interface WorkspaceFiles {
	listWorkspace(sandboxId: string, fromHost: string): Promise<WorkspaceEntry[]>;
	/** Copies what `listWorkspace` answered from the isolate's host into the microVM at `to`: how much that was. */
	moveFiles(
		sandboxId: string,
		listing: readonly WorkspaceEntry[],
		fromHost: string,
		to: MoveTo,
	): Promise<{ readonly files: number; readonly bytes: number }>;
}

export function createWorkspaceFiles(options: WorkspaceFilesOptions): WorkspaceFiles {
	const { onHost, moveLimits, place = async () => () => undefined } = options;

	const tooMuchToMove = (what: string) =>
		new KantelError(
			"not_supported",
			`The isolate has ${what} to move to a microVM on another host (at most ${moveLimits.files} files and ${Math.round(moveLimits.bytes / (1024 * 1024))} MiB); upgrade it on a host that runs both isolates and microVMs`,
		);

	/**
	 * An isolate's `/workspace` as an upgrade to another host moves it, listed while it is held still (each directory in
	 * one call, `UPGRADE_LISTS` at once, kept in the order they were found): refused here, before a microVM is made or a file read, when its listing is past `UPGRADE_MOVE_LIMITS`.
	 */
	const listWorkspace = async (sandboxId: string, fromHost: string): Promise<WorkspaceEntry[]> => {
		const entries: WorkspaceEntry[] = [];
		let listedBytes = 0;
		const queue = ["/workspace"];
		while (queue.length > 0) {
			const answers = await Promise.all(
				queue
					.splice(0, UPGRADE_LISTS)
					.map((path) => onHost<{ entries: ListedFile[] | null }>(fromHost, HostMethods.fileList, { sandboxId, path })),
			);
			for (const entry of answers.flatMap((answer) => answer.entries ?? [])) {
				if (!entry.path.startsWith("/workspace/")) continue;
				const name = entry.path.slice("/workspace/".length);
				if (name === "" || name.split("/").includes("..")) continue;
				if (entries.length >= moveLimits.files) throw tooMuchToMove("too many files");
				if (entry.type === "dir" || entry.type === "directory") {
					entries.push({ kind: "directory", name });
					queue.push(entry.path);
				} else if (entry.type === "symlink") {
					entries.push({ kind: "symlink", name, target: entry.target ?? "" });
				} else {
					listedBytes += entry.size;
					if (listedBytes > moveLimits.bytes) throw tooMuchToMove("too many bytes");
					entries.push({ kind: "file", name, path: entry.path, size: entry.size, mode: entry.mode ?? 0 });
				}
			}
		}
		// Each link's target as the microVM takes it (`exportLink`), read against everything listed.
		const listed = new Map<string, ListedKind>();
		for (const entry of entries) {
			listed.set(
				entry.name,
				entry.kind === "symlink" ? { kind: "symlink", target: entry.target } : { kind: entry.kind },
			);
		}
		return entries.map((entry) =>
			entry.kind === "symlink" ? { ...entry, target: exportLink(listed, entry.name, entry.target) } : entry,
		);
	};

	/**
	 * Moves an isolate's `/workspace` (`listWorkspace`) from its host to a new microVM of the same ID on another (an
	 * upgrade its own host can't make), while the isolate is held still (`sandbox.upgrade.freeze`), so what is read is
	 * one version, each file as it was listed: as one tar, made here and written into the microVM a piece at a time
	 * (`UPGRADE_PIECES` at once, each in its `place`), so that is all of it that is held here, whatever its size. The
	 * pieces are joined there and extracted at `UPGRADE_WORKSPACE` by the microVM's host with its own code, as an archive
	 * upload is. Once one call fails the others aren't waited for: what a host still does of them is to a microVM its
	 * rollback deletes.
	 */
	const moveFiles = async (
		sandboxId: string,
		listing: readonly WorkspaceEntry[],
		fromHost: string,
		{ hostId: toHost, admission }: MoveTo,
	): Promise<{ readonly files: number; readonly bytes: number }> => {
		const made = { sandboxId, ...(admission === undefined ? {} : { admission }) };
		const staging = stagingOf(admission);
		const at = Date.now();
		const pieces = tarPieces(listing, at);
		const names = pieces.map((_, index) =>
			pieces.length === 1 ? staging : `${staging}.${String(index).padStart(6, "0")}`,
		);
		const over = new AbortController();
		/** Does `work` on each of `items`, `most` at once, until one fails: rejects with that once none is under way. */
		const eachOf = async <T>(items: readonly T[], most: number, work: (item: T, index: number) => Promise<void>) => {
			let next = 0;
			const worker = async () => {
				while (next < items.length) {
					over.signal.throwIfAborted();
					const index = next++;
					await work(items[index] as T, index);
				}
			};
			await Promise.all(
				Array.from({ length: Math.min(most, items.length) }, () =>
					worker().catch((error: unknown) => over.abort(error)),
				),
			);
			over.signal.throwIfAborted();
		};
		const write = async (piece: TarPiece, index: number) => {
			const leave = await place(sandboxId, "part", over.signal);
			try {
				const data = new Uint8Array(piece.length);
				await eachOf(piece.parts, UPGRADE_READS, async (part) => {
					if ("entry" in part) {
						data.set(tarHead(modeOf(part.entry), at), part.at);
						return;
					}
					const { path, size, offset, length } = part;
					// A length of 0 would ask for the whole file.
					const params = { sandboxId, path, offset, length: Math.max(length, 1) };
					const read = await onHost<{ data: string; fileSize?: number }>(fromHost, HostMethods.fileRead, params, {
						signal: over.signal,
					});
					const bytes = base64ToBytes(read.data);
					if (bytes.length !== length || (read.fileSize ?? size) !== size) {
						throw new KantelError("unavailable", `The isolate's file ${path} changed as it was moved`);
					}
					data.set(bytes, part.at);
				});
				await onHost(
					toHost,
					HostMethods.fileWrite,
					{ ...made, path: names[index], data: bytesToBase64(data), mode: 0o600 },
					{ signal: over.signal },
				);
			} finally {
				leave();
			}
		};
		await eachOf(pieces, UPGRADE_PIECES, write);
		if (names.length > 1) {
			const joined = await onHost<HostExecResult>(toHost, HostMethods.exec, {
				...made,
				argv: ["sh", "-c", `cat ${names.join(" ")} > ${staging} && rm -f ${names.join(" ")}`],
				user: "root",
				timeoutMs: 120_000,
			});
			if (joined.exitCode !== 0) {
				throw new KantelError(
					"unavailable",
					`The isolate's files couldn't be put together in the microVM: ${joined.stderr.trim()}`,
				);
			}
		}
		await onHost(
			toHost,
			HostMethods.fileExtract,
			// Only into a real directory, refusing a link at or above it: the guest agent's own check, the one place the rule
			// is kept. A microVM from a snapshot was made only with an agent that reports it (`GUEST_FEATURES`); one of the
			// host's own image, with nothing of the account's in it yet, may have an older agent, which ignores it.
			{ ...made, archive: staging, target: UPGRADE_WORKSPACE, realTarget: true },
			{ timeoutMs: DISK_COPY_TIMEOUT_MS },
		);
		const bytes = listing.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.size : 0), 0);
		return { files: listing.length, bytes };
	};

	return { listWorkspace, moveFiles };
}
