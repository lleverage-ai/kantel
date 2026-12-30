/**
 * An isolate's `/workspace` copied into a microVM on another host, by way of the control plane: listed, read, and
 * extracted there as one tar, its links made to point at the same files.
 */
import { type TarEntry, UPGRADE_WORKSPACE, writeTar } from "@kantel/compute";
import { KantelError } from "@kantel/contracts";
import { DISK_COPY_TIMEOUT_MS, type OnHost } from "./checked-calls.ts";
import { type HostExecResult, HostMethods } from "./protocol.ts";

/** Where an upgrade's tar is put in the microVM before its host extracts it (and deletes it). */
const UPGRADE_STAGING = "/tmp/.kantel-upgrade.tar";
/** How much of a file one read from an isolate's host takes, as Kantel moves its files to another host. */
const UPGRADE_READ_BYTES = 8 * 1024 * 1024;
/** The most of the tar one write carries to the microVM's host: a bigger one goes in parts, joined there. */
const UPGRADE_WRITE_BYTES = 24 * 1024 * 1024;

/** How many of an isolate's files are read at once as Kantel moves them to another host. */
const UPGRADE_READS = 16;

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

function base64Of(bytes: Uint8Array): string {
	let binary = "";
	for (let at = 0; at < bytes.length; at += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	}
	return btoa(binary);
}

function bytesOf(base64: string): Uint8Array {
	const binary = atob(base64);
	const out = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) out[index] = binary.charCodeAt(index);
	return out;
}

export interface WorkspaceFilesOptions {
	readonly onHost: OnHost;
	/** What is moved at most. */
	readonly moveLimits: { readonly files: number; readonly bytes: number };
}

export interface WorkspaceFiles {
	listWorkspace(sandboxId: string, fromHost: string): Promise<WorkspaceEntry[]>;
	/** Copies what `listWorkspace` answered from the isolate's host into the microVM on `toHost`: how much that was. */
	moveFiles(
		sandboxId: string,
		listing: readonly WorkspaceEntry[],
		fromHost: string,
		toHost: string,
	): Promise<{ readonly files: number; readonly bytes: number }>;
}

export function createWorkspaceFiles(options: WorkspaceFilesOptions): WorkspaceFiles {
	const { onHost, moveLimits } = options;

	const tooMuchToMove = (what: string) =>
		new KantelError(
			"not_supported",
			`The isolate has ${what} to move to a microVM on another host (at most ${moveLimits.files} files and ${Math.round(moveLimits.bytes / (1024 * 1024))} MiB); upgrade it on a host that runs both isolates and microVMs`,
		);

	/**
	 * An isolate's `/workspace` as an upgrade to another host moves it, listed while it is held still (each directory in
	 * one call): refused here, before a microVM is made or a file read, when its listing is past `UPGRADE_MOVE_LIMITS`.
	 */
	const listWorkspace = async (sandboxId: string, fromHost: string): Promise<WorkspaceEntry[]> => {
		const entries: WorkspaceEntry[] = [];
		let listedBytes = 0;
		const queue = ["/workspace"];
		for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
			const { entries: listed } = await onHost<{ entries: ListedFile[] | null }>(fromHost, HostMethods.fileList, {
				sandboxId,
				path: dir,
			});
			for (const entry of listed ?? []) {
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
	 * one version: each file read a part at a time, `UPGRADE_READS` at once, all of it as one tar held here (at most
	 * `UPGRADE_MOVE_LIMITS`, counted again as read), written into the microVM, in parts where it is big, and extracted at
	 * `UPGRADE_WORKSPACE` by the microVM's host with its own code, as an archive upload is.
	 */
	const moveFiles = async (
		sandboxId: string,
		listing: readonly WorkspaceEntry[],
		fromHost: string,
		toHost: string,
	): Promise<{ readonly files: number; readonly bytes: number }> => {
		const entries: TarEntry[] = new Array(listing.length);
		let bytes = 0;
		const readFile = async (entry: Extract<WorkspaceEntry, { kind: "file" }>): Promise<Uint8Array> => {
			const parts: Uint8Array[] = [];
			let size = entry.size;
			for (let offset = 0; offset === 0 || offset < size; ) {
				const read = await onHost<{ data: string; fileSize?: number }>(fromHost, HostMethods.fileRead, {
					sandboxId,
					path: entry.path,
					offset,
					length: UPGRADE_READ_BYTES,
				});
				const part = bytesOf(read.data);
				// Counted as read, not as listed: what is copied is what the limit holds to.
				bytes += part.length;
				if (bytes > moveLimits.bytes) throw tooMuchToMove("too many bytes");
				parts.push(part);
				size = read.fileSize ?? part.length;
				offset += part.length;
				if (part.length === 0) break;
			}
			const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
			let at = 0;
			for (const part of parts) {
				whole.set(part, at);
				at += part.length;
			}
			return whole;
		};
		// Each read is a round trip to the isolate's host: a few at once, in the listing's order, the first failure
		// ending them all.
		let next = 0;
		let failed = false;
		const reader = async () => {
			while (!failed && next < listing.length) {
				const index = next++;
				const entry = listing[index];
				if (entry === undefined) continue;
				try {
					entries[index] =
						entry.kind === "file"
							? { kind: "file", name: entry.name, mode: entry.mode & 0o777 || 0o644, bytes: await readFile(entry) }
							: entry;
				} catch (error) {
					failed = true;
					throw error;
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(UPGRADE_READS, Math.max(listing.length, 1)) }, reader));
		const tar = writeTar(entries);
		if (tar.length <= UPGRADE_WRITE_BYTES) {
			await onHost(toHost, HostMethods.fileWrite, {
				sandboxId,
				path: UPGRADE_STAGING,
				data: base64Of(tar),
				mode: 0o600,
			});
		} else {
			const names: string[] = [];
			for (let at = 0; at < tar.length; at += UPGRADE_WRITE_BYTES) {
				const name = `${UPGRADE_STAGING}.${String(names.length).padStart(6, "0")}`;
				await onHost(toHost, HostMethods.fileWrite, {
					sandboxId,
					path: name,
					data: base64Of(tar.subarray(at, at + UPGRADE_WRITE_BYTES)),
					mode: 0o600,
				});
				names.push(name);
			}
			const joined = await onHost<HostExecResult>(toHost, HostMethods.exec, {
				sandboxId,
				argv: ["sh", "-c", `cat ${names.join(" ")} > ${UPGRADE_STAGING} && rm -f ${names.join(" ")}`],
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
			{ sandboxId, archive: UPGRADE_STAGING, target: UPGRADE_WORKSPACE, realTarget: true },
			{ timeoutMs: DISK_COPY_TIMEOUT_MS },
		);
		return { files: entries.length, bytes };
	};

	return { listWorkspace, moveFiles };
}
