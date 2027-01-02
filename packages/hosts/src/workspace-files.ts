/**
 * An isolate's `/workspace` copied into a microVM on another host, by way of the control plane: listed, read, and
 * extracted there as one tar, its links made to point at the same files.
 */
// biome-ignore lint/correctness/noNodejsModules: node:crypto hashes a tar as it goes, which Web Crypto can't; Node, Bun and Cloudflare Workers with nodejs_compat have it.
import { createHash } from "node:crypto";
import { TAR_END_BYTES, tarFileBytes, tarHead, UPGRADE_WORKSPACE } from "@kantel/compute";
import { base64ToBytes, bytesToBase64, isKantelError, KantelError } from "@kantel/contracts";
import type { FileTransferLimits } from "./backend-files.ts";
import { DISK_COPY_TIMEOUT_MS, type OnHost } from "./checked-calls.ts";
import { shortId } from "./ids.ts";
import { isObject } from "./is-object.ts";
import { FILE_PART_CALL_MAX_BYTES, type HostExecResult, type HostFilePart, HostMethods } from "./protocol.ts";

/**
 * Where an upgrade's tar is put in the microVM before its host extracts it (and deletes it): a place of each copy's own,
 * so an extraction that comes late finds nothing in another's microVM, on a host from before it refuses one (`MoveTo`).
 */
const stagingOf = (admission: string | undefined): string =>
	admission === undefined ? "/tmp/.kantel-upgrade.tar" : `/tmp/.kantel-upgrade-${admission}.tar`;
/** How many pieces of the tar are on their way at once, each at most a file part's call (`FILE_PART_CALL_MAX_BYTES`). */
const UPGRADE_PIECES = 2;
/** How many calls read an isolate's files at once for one piece. */
const UPGRADE_READS = 8;
/** How many files one such call reads at most, and once how many bytes no more: small files are a call for many. */
const UPGRADE_READ_FILES = 128;
const UPGRADE_READ_BYTES = 256 * 1024;
/** How many of an isolate's directories are listed at once. */
const UPGRADE_LISTS = 8;
/** The longest name, in bytes, an upgrade moves, and the longest target of a link: what Linux takes of a path. */
const LISTED_NAME_MAX = 4096;
/** The most bytes of names and targets one moves: each is held here, and goes in the tar, beside what the files hold. */
const LISTED_NAMES_MAX_BYTES = 16 * 1024 * 1024;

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

const utf8 = new TextEncoder();

/**
 * An entry of an isolate's directory `dir`, as its host listed it: nothing of it is planned by until it is known to be
 * one. Refused is one that isn't right there in `dir`, of a kind an isolate has, and a file with a size there can be:
 * left out, its files would be missing from a microVM said to have them all.
 */
const listedEntry = (dir: string, entry: unknown): WorkspaceEntry => {
	const refuse = (): never => {
		throw new KantelError("unavailable", `The isolate's host listed something in ${dir} that can't be moved`);
	};
	if (!isObject(entry)) return refuse();
	const { path, type, size, mode, target } = entry as { readonly [field: string]: unknown };
	const short = (text: unknown): text is string =>
		typeof text === "string" && !text.includes("\0") && utf8.encode(text).length <= LISTED_NAME_MAX;
	if (!short(path) || !path.startsWith(`${dir}/`)) return refuse();
	const own = path.slice(dir.length + 1);
	if (own === "" || own === "." || own === ".." || own.includes("/")) return refuse();
	const name = path.slice("/workspace/".length);
	if (type === "dir" || type === "directory") return { kind: "directory", name };
	if (type === "symlink") return short(target) ? { kind: "symlink", name, target } : refuse();
	const whole = (count: unknown): count is number => Number.isSafeInteger(count) && (count as number) >= 0;
	// A host says no mode of a file that has none of its own.
	if (type !== "file" || !whole(size) || !whole(mode ?? 0)) return refuse();
	return { kind: "file", name, path, size, mode: whole(mode) ? mode : 0 };
};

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

/** A file's bytes from `offset`, in a piece of an upgrade's tar, `at` its offset there. */
interface TarBytes {
	readonly at: number;
	readonly path: string;
	readonly size: number;
	readonly offset: number;
	readonly length: number;
}

/** What a piece of an upgrade's tar holds, `at` its offset: an entry's head, or a file's bytes. */
type TarPart = { readonly at: number; readonly entry: WorkspaceEntry } | TarBytes;

/** A piece's files, in order, as the calls that read them: small ones `together`, where their host does that. */
function readsOf(parts: readonly TarPart[], together: boolean): TarBytes[][] {
	const most = together ? UPGRADE_READ_FILES : 1;
	const reads: TarBytes[][] = [];
	let bytes = UPGRADE_READ_BYTES;
	for (const part of parts) {
		if ("entry" in part) continue;
		const last = reads.at(-1);
		if (last === undefined || last.length >= most || bytes + part.length > UPGRADE_READ_BYTES) {
			reads.push([part]);
			bytes = part.length;
			continue;
		}
		last.push(part);
		bytes += part.length;
	}
	return reads;
}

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

/** The isolate's host files come from, and whether it reads many in one call (`HOST_FEATURES.readsTogether`). */
export interface MoveFrom {
	readonly hostId: string;
	readonly together: boolean;
}

/**
 * The microVM files go into: its host, and the placement it was made for, which every call that changes it names. Its
 * host refuses one for a microVM that has been replaced since under the same ID; an older host takes it.
 */
export interface MoveTo {
	readonly hostId: string;
	readonly admission?: string | undefined;
	/** Whether the host takes files in parts (`HOST_FEATURES.fileParts`). */
	readonly parts: boolean;
}

/** What a copy moved, and whether `/workspace` is a link to it already: an older host or guest agent leaves that. */
export interface MovedFiles {
	readonly files: number;
	readonly bytes: number;
	readonly linked: boolean;
}

/** A part of a file, as `sandbox.files.read` answers it. */
interface FileBytes {
	readonly data: string;
	readonly fileSize?: number;
}

/** What a call that changes the microVM says it is for. */
interface Made {
	readonly sandboxId: string;
	readonly admission?: string;
}

/** How a tar is written into the microVM, a piece at a time, and put together there. */
interface Stage {
	write(
		data: Uint8Array,
		piece: { readonly index: number; readonly offset: number; readonly signal: AbortSignal },
	): Promise<void>;
	/** Each piece once it is written, the first of the tar first. */
	inOrder?(data: Uint8Array): void;
	/** Once every piece is written. */
	whole(): Promise<void>;
}

export interface WorkspaceFiles {
	listWorkspace(sandboxId: string, fromHost: string): Promise<WorkspaceEntry[]>;
	/** Copies what `listWorkspace` answered from the isolate's host into the microVM at `to`: how much that was. */
	moveFiles(sandboxId: string, listing: readonly WorkspaceEntry[], from: MoveFrom, to: MoveTo): Promise<MovedFiles>;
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
		const names = new Set<string>();
		let listedBytes = 0;
		let nameBytes = 0;
		const queue = ["/workspace"];
		while (queue.length > 0) {
			const answers = await Promise.all(
				queue.splice(0, UPGRADE_LISTS).map(async (dir) => {
					const params = { sandboxId, path: dir };
					const { entries } = await onHost<{ entries: unknown }>(fromHost, HostMethods.fileList, params);
					return { dir, listed: Array.isArray(entries) || entries === null ? (entries ?? []) : [undefined] };
				}),
			);
			for (const { dir, listed } of answers) {
				for (const each of listed) {
					if (entries.length >= moveLimits.files) throw tooMuchToMove("too many files");
					const entry = listedEntry(dir, each);
					if (names.has(entry.name)) {
						throw new KantelError("unavailable", `The isolate's host listed /workspace/${entry.name} twice`);
					}
					names.add(entry.name);
					nameBytes += utf8.encode(entry.name + (entry.kind === "symlink" ? entry.target : "")).length;
					if (nameBytes > LISTED_NAMES_MAX_BYTES) throw tooMuchToMove("too many long names");
					if (entry.kind === "directory") queue.push(`/workspace/${entry.name}`);
					if (entry.kind === "file") listedBytes += entry.size;
					if (listedBytes > moveLimits.bytes) throw tooMuchToMove("too many bytes");
					entries.push(entry);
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
	 * microVM's guest agent puts it together, extracts it at `UPGRADE_WORKSPACE` and links `/workspace` to that with its
	 * own code, as it does an archive upload: nothing of the snapshot it may come from is run.
	 */
	const moveFiles = async (
		sandboxId: string,
		listing: readonly WorkspaceEntry[],
		from: MoveFrom,
		to: MoveTo,
	): Promise<MovedFiles> => {
		const at = Date.now();
		const pieces = tarPieces(listing, at);
		const made = { sandboxId, ...(to.admission === undefined ? {} : { admission: to.admission }) };
		const staging = stagingOf(to.admission);
		const copy = async (stage: Stage) => {
			await sendPieces(sandboxId, pieces, at, from, stage);
			await stage.whole();
		};
		const inParts = () => copy(partsStage(to.hostId, made, staging));
		const inFiles = () => copy(filesStage(to.hostId, made, staging, pieces.length));
		if (to.parts) {
			// An older image's guest agent takes none, though its host does, and refuses the first.
			await inParts().catch((error: unknown) => {
				if (!isKantelError(error, "not_supported")) throw error;
				return inFiles();
			});
		} else await inFiles();
		const extracted = await onHost<{ readonly linked?: boolean } | null>(
			to.hostId,
			HostMethods.fileExtract,
			// Only into a real directory, refusing a link at or above it: the guest agent's own check, the one place the rule
			// is kept. A microVM from a snapshot was made only with an agent that reports it (`GUEST_FEATURES`); one of the
			// host's own image, with nothing of the account's in it yet, may have an older agent, which ignores it.
			{ ...made, archive: staging, target: UPGRADE_WORKSPACE, realTarget: true, linkWorkspace: true },
			{ timeoutMs: DISK_COPY_TIMEOUT_MS },
		);
		const bytes = listing.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.size : 0), 0);
		return { files: listing.length, bytes, linked: extracted?.linked === true };
	};

	/** The tar as one file in parts: put together where it is written, and checked by its SHA-256. */
	const partsStage = (hostId: string, made: Made, path: string): Stage => {
		const upload = shortId("upl");
		const hash = createHash("sha256");
		let size = 0;
		return {
			write: async (data, { offset, signal }) => {
				const part: HostFilePart = { ...made, path, upload, offset, data: bytesToBase64(data) };
				await onHost(hostId, HostMethods.filePart, part, { signal });
			},
			inOrder: (data) => {
				hash.update(data);
				size += data.length;
			},
			whole: async () => {
				const all: HostFilePart = { ...made, path, upload, size, sha256: hash.digest("hex"), mode: 0o600 };
				await onHost(hostId, HostMethods.fileComplete, all, { timeoutMs: DISK_COPY_TIMEOUT_MS });
			},
		};
	};

	/** As an older host or guest agent takes it: a file each piece, put together by the sandbox's own shell. */
	const filesStage = (hostId: string, made: Made, path: string, count: number): Stage => {
		const names = Array.from({ length: count }, (_, index) =>
			count === 1 ? path : `${path}.${String(index).padStart(6, "0")}`,
		);
		return {
			write: async (data, { index, signal }) => {
				const file = { ...made, path: names[index], data: bytesToBase64(data), mode: 0o600 };
				await onHost(hostId, HostMethods.fileWrite, file, { signal });
			},
			whole: async () => {
				if (count === 1) return;
				const joined = await onHost<HostExecResult>(hostId, HostMethods.exec, {
					...made,
					argv: ["sh", "-c", `cat ${names.join(" ")} > ${path} && rm -f ${names.join(" ")}`],
					user: "root",
					timeoutMs: 120_000,
				});
				if (joined.exitCode === 0) return;
				throw new KantelError(
					"unavailable",
					`The isolate's files couldn't be put together in the microVM: ${joined.stderr.trim()}`,
				);
			},
		};
	};

	/** `parts`, read in one call. */
	const readFiles = async (
		sandboxId: string,
		hostId: string,
		parts: readonly TarBytes[],
		signal: AbortSignal,
	): Promise<{ readonly part: TarBytes; readonly read: FileBytes }[]> => {
		// A length of 0 would ask for the whole file.
		const [first, ...rest] = parts.map(({ path, offset, length }) => ({ path, offset, length: Math.max(length, 1) }));
		const answer = await onHost<FileBytes & { readonly also?: readonly FileBytes[] }>(
			hostId,
			HostMethods.fileRead,
			{ sandboxId, ...first, ...(rest.length === 0 ? {} : { also: rest }) },
			{ signal },
		);
		const reads: readonly FileBytes[] = [answer, ...(answer.also ?? [])];
		return parts.map((part, index) => {
			const read = reads[index];
			if (read === undefined) throw new KantelError("unavailable", "The isolate's host didn't read all it was asked");
			return { part, read };
		});
	};

	/**
	 * Fills each of `pieces` from the isolate's host and writes it to `stage`. Once one call fails no other begins, those
	 * under way are given up on (`signal`), and it rejects with that failure as soon as each has let go: none is under way
	 * here, or holds its `place`, after. A host may still be at one: it is to a microVM the rollback deletes.
	 */
	const sendPieces = async (
		sandboxId: string,
		pieces: readonly TarPiece[],
		at: number,
		from: MoveFrom,
		stage: Stage,
	): Promise<void> => {
		const over = new AbortController();
		const { signal } = over;
		/** Does `work` on each of `items`, `most` at once, until one fails: rejects with that once the others have ended. */
		const eachOf = async <T>(items: readonly T[], most: number, work: (item: T, index: number) => Promise<void>) => {
			let next = 0;
			const worker = async () => {
				while (next < items.length) {
					signal.throwIfAborted();
					const index = next++;
					await work(items[index] as T, index);
				}
			};
			await Promise.all(
				Array.from({ length: Math.min(most, items.length) }, () =>
					worker().catch((error: unknown) => over.abort(error)),
				),
			);
			signal.throwIfAborted();
		};
		const offsets: number[] = [];
		pieces.reduce((offset, piece, index) => {
			offsets[index] = offset;
			return offset + piece.length;
		}, 0);
		/** Settles once every piece begun before the next has been through `stage.inOrder`. */
		let before = Promise.resolve();
		await eachOf(pieces, UPGRADE_PIECES, async (piece, index) => {
			const earlier = before;
			let done: () => void = () => undefined;
			before = new Promise((resolve) => {
				done = resolve;
			});
			let leave: () => void = () => undefined;
			try {
				leave = await place(sandboxId, "part", signal);
				const data = new Uint8Array(piece.length);
				for (const part of piece.parts) if ("entry" in part) data.set(tarHead(modeOf(part.entry), at), part.at);
				await eachOf(readsOf(piece.parts, from.together), UPGRADE_READS, async (parts) => {
					for (const { part, read } of await readFiles(sandboxId, from.hostId, parts, signal)) {
						const bytes = base64ToBytes(read.data);
						if (bytes.length !== part.length || (read.fileSize ?? part.size) !== part.size) {
							throw new KantelError("unavailable", `The isolate's file ${part.path} changed as it was moved`);
						}
						data.set(bytes, part.at);
					}
				});
				await stage.write(data, { index, offset: offsets[index] ?? 0, signal });
				// Held, in its place, until those before it have been: no more than `UPGRADE_PIECES` ever are.
				await earlier;
				stage.inOrder?.(data);
			} finally {
				done();
				leave();
			}
		});
	};

	return { listWorkspace, moveFiles };
}
