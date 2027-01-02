// Kantel's shell filesystem: just-bash's in-memory one, built per command from the manifest the host sends (a file's
// body is read only when the command reads it), and the command's changes committed to the workspace (the filesystem
// provider, through the runtime's ops) in one commit, whose catch-up is the next manifest. The default filesystem of
// createShell (shell/index.js); an embedder gives its own with the same shape (see `ShellFilesystem` there).
import { InMemoryFs } from "just-bash/browser";
import { addDevices } from "./devices.js";
import { readError } from "./fs-errors.js";

export const ROOT = "/workspace";

/** Collections that made no room for a read before a command's reads stop asking for more: each stops the isolate for
 * up to some tens of ms, and what is held after this many is the command's own. */
const FRUITLESS_COLLECTIONS = 16;

export const abs = (path) => (path === "" ? ROOT : `${ROOT}/${path}`);
export const rel = (path) =>
	path === ROOT ? "" : path.startsWith(`${ROOT}/`) ? path.slice(ROOT.length + 1) : undefined;

export function normalise(base, path) {
	const out = [];
	for (const part of (path.startsWith("/") ? path : `${base}/${path}`).split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") out.pop();
		else out.push(part);
	}
	return `/${out.join("/")}`;
}

/** The entry just-bash's in-memory filesystem holds at a path, as it is (a lazy file not loaded). */
function entries(fs) {
	// just-bash 3.6 keeps its entries in `data`: a lazy file as `{ lazy }`, the function it was given, replaced on its
	// first read by `{ content }`, the bytes that function returned, and by a new entry on any write.
	if (!(fs.data instanceof Map))
		throw new Error("this just-bash's in-memory filesystem doesn't keep its entries in `data`");
	return (full) => fs.data.get(full);
}

/** A workspace node (the filesystem provider's) as a manifest entry. */
function entryOf(node) {
	if (node.kind === "file") return { kind: "file", sha: node.file, size: node.size, mode: node.mode };
	if (node.kind === "symlink") return { kind: "symlink", target: node.target };
	return { kind: "dir" };
}

const ORIGIN = Symbol("origin");

/** True when a manifest key is a canonical relative path (no leading/trailing slash, no empty or dot segments, no NUL),
 * so `${ROOT}/${path}` is already normalised for InMemoryFs's `data` map. */
function isCanonicalRel(path) {
	if (path === "" || path.startsWith("/") || path.endsWith("/") || path.includes("//") || path.includes("\0")) {
		return false;
	}
	if (path === "." || path === ".." || path.startsWith("./") || path.startsWith("../")) return false;
	if (path.endsWith("/.") || path.endsWith("/..") || path.includes("/./") || path.includes("/../")) return false;
	return true;
}

/** Kantel's shell filesystem over the runtime's workspace ops (op_kt_blob_read, op_kt_stage, op_kt_commit). */
export function manifestFilesystem(ops) {
	const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
	const sha256 = (bytes) => hex(ops.op_kt_digest("sha256", bytes));
	let nextCommit = 1;

	async function open(request) {
		let lazyReads = 0;
		const manifest = request.manifest ?? {};
		const base = request.base ?? "";
		const omitUnchanged = request.omitUnchangedManifest === true;
		// What the workspace keeps, and whether its file ids are the bytes' SHA-256 (Kantel's are): otherwise an id
		// says nothing about the bytes, and an unchanged file is told by the digest of what the command read.
		const capabilities = JSON.parse(ops.op_kt_workspace_capabilities());
		const originals = new Map();
		/** Where a file's body came from, by the lazy function or the bytes it gave (a file's entry holds one or the other
		 * until something replaces its body): a manifest file the command started with (`{ path }`), or a host
		 * command's staged output (`{ staged }`). A file whose entry still holds one has exactly those bytes, however it
		 * was reached, moved or copied. */
		const origins = new WeakMap();
		const memory = ops.op_kt_memory_limit();
		/** Bytes of the files read that the filesystem still holds, and the files the memory had no room for. */
		let held = 0;
		const unread = new Set();
		let fruitless = 0;
		/** Let go of the files read: each unchanged one is lazy again, read anew if the command reads it again. One
		 * with a hard link keeps its bytes, as its entry is what says that the two are one file. */
		const letGo = () => {
			held = 0;
			const names = new Map();
			for (const { content } of fs.data.values()) if (content) names.set(content, (names.get(content) ?? 0) + 1);
			for (const [full, { content, mode, mtime }] of fs.data) {
				const load = content && names.get(content) === 1 && origins.get(content)?.load;
				if (load) fs.writeFileLazy(full, load, { mode, mtime });
			}
		};
		/** A file's bytes. Refused for want of memory, what was read before is let go of and collected, and the file read
		 * once more: the filesystem's own hold, and buffers the command has dropped, count until then. */
		const read = async (file, size) => {
			// Past a quarter of the memory, rather than once it is full: what a command makes of a file (a copy, a string)
			// needs room too, and V8 stops the command where that has none.
			if (held > 0 && held + size > memory / 4) letGo();
			try {
				return await ops.op_kt_blob_read(file);
			} catch (error) {
				if (readError(error).code !== "ENOMEM" || fruitless >= FRUITLESS_COLLECTIONS) throw error;
				letGo();
				if (!ops.op_kt_make_room(size)) {
					fruitless++;
					throw error;
				}
				return await ops.op_kt_blob_read(file);
			}
		};
		/** A file's body, read from the workspace when the command first reads it. A manifest file's records its digest,
		 * which tells an unchanged file from a changed one at the end. */
		const lazy = (file, size, origin) => {
			const load = async () => {
				lazyReads++;
				let bytes;
				try {
					bytes = await read(file, size);
				} catch (error) {
					const failed = readError(error);
					if (failed.code === "ENOMEM" || size > memory) unread.add(origin.name);
					throw failed;
				}
				held += bytes.byteLength;
				if (origin.path !== undefined && !capabilities.contentAddressed && !originals.has(origin.path)) {
					originals.set(origin.path, sha256(bytes));
				}
				origins.set(bytes, origin);
				return bytes;
			};
			origin.load = load;
			load[ORIGIN] = origin;
			return load;
		};
		/** The SHA-256 of a manifest file's bytes as the command found them, or undefined if they can't be read. */
		const originalDigest = async (path, entry) => {
			if (capabilities.contentAddressed) return entry.sha;
			if (originals.has(path)) return originals.get(path);
			// Overwritten without being read: read what it was, to compare.
			try {
				return sha256(await read(entry.sha, entry.size));
			} catch {
				return undefined;
			}
		};
		const fs = new InMemoryFs();
		const entryAt = entries(fs);
		const devices = addDevices(fs, { random: (bytes) => ops.op_kt_random(bytes) });
		fs.firstBytes = devices.firstBytes;
		await fs.mkdir(ROOT, { recursive: true });
		const baseDataSize = fs.data.size;
		const now = new Date();
		const ensureDir = (dir) => {
			if (fs.data.has(dir)) return;
			const slash = dir.lastIndexOf("/");
			if (slash > 0) ensureDir(dir.slice(0, slash));
			fs.data.set(dir, { type: "directory", mode: 0o755, mtime: now });
		};
		let manifestCount = 0;
		let dirty = false;
		const nonFiles = [];
		for (const path in manifest) {
			if (!Object.hasOwn(manifest, path)) continue;
			manifestCount++;
			const entry = manifest[path];
			const canonical = isCanonicalRel(path);
			if (!canonical) dirty = true;
			if (entry.kind === "file") {
				const load = lazy(entry.sha, entry.size, { path, name: path });
				const mode = entry.mode ?? 0o644;
				if (canonical) {
					const full = `${ROOT}/${path}`;
					const slash = full.lastIndexOf("/");
					if (slash > ROOT.length) ensureDir(full.slice(0, slash));
					if (fs.data.has(full)) dirty = true;
					fs.data.set(full, { type: "file", lazy: load, mode, mtime: now });
				} else {
					fs.writeFileLazy(abs(path), load, { mode, mtime: now });
				}
			} else if (entry.kind === "dir" || entry.kind === "symlink") {
				nonFiles.push([path, entry, canonical]);
			} else {
				dirty = true;
			}
		}
		for (const [path, entry, canonical] of nonFiles) {
			if (entry.kind === "dir") {
				if (canonical) ensureDir(`${ROOT}/${path}`);
				else await fs.mkdir(abs(path), { recursive: true });
			} else {
				await fs.symlink(entry.target, abs(path));
			}
		}
		// If every manifest entry was a canonical distinct key and no implicit parent dir was added by ensureDir,
		// fs.data holds exactly the starting manifest (plus `/` and `/workspace`); otherwise finish() must scan.
		if (!dirty && fs.data.size !== baseDataSize + manifestCount) dirty = true;

		// Track filesystem mutations directly on fs.data and chmod so read-only commands skip the finish() scan
		// without guessing. Lazy materialisation and letGo() swap between `{ lazy }` and `{ content }` of the exact
		// same origin and mode and are not mutations; every other set, delete, clear, or chmod marks dirty.
		const origSet = fs.data.set.bind(fs.data);
		const origDelete = fs.data.delete.bind(fs.data);
		const origClear = fs.data.clear.bind(fs.data);
		const isSameOriginSwap = (prev, next) => {
			if (prev?.type !== "file" || next?.type !== "file" || prev.mode !== next.mode) return false;
			if ("lazy" in prev && "content" in next) {
				const o = prev.lazy?.[ORIGIN];
				return o !== undefined && origins.get(next.content) === o;
			}
			if ("content" in prev && "lazy" in next) {
				const o = origins.get(prev.content);
				return o !== undefined && next.lazy?.[ORIGIN] === o;
			}
			return false;
		};
		const inWorkspace = (key) => typeof key === "string" && key.startsWith(`${ROOT}/`);
		fs.data.set = (key, value) => {
			if (!dirty && inWorkspace(key) && !isSameOriginSwap(fs.data.get(key), value)) dirty = true;
			return origSet(key, value);
		};
		fs.data.delete = (key) => {
			const removed = origDelete(key);
			if (removed && inWorkspace(key)) dirty = true;
			return removed;
		};
		fs.data.clear = () => {
			if (fs.data.size > 0) dirty = true;
			return origClear();
		};
		const origChmod = fs.chmod.bind(fs);
		fs.chmod = async (target, mode) => {
			await origChmod(target, mode);
			dirty = true;
		};

		/** Where the file at `full` came from, and its mode, if its entry still holds a body this command was given (see
		 * `origins`). Never loads a lazy file. */
		const originOfEntry = (entry) => {
			if (entry?.type !== "file") return undefined;
			const origin = "lazy" in entry ? entry.lazy?.[ORIGIN] : origins.get(entry.content);
			// Its mode as the manifest has it (special bits too): an untouched setuid or sticky file is still untouched.
			return origin && { ...origin, mode: entry.mode & 0o7777 };
		};
		const originOf = (full) => originOfEntry(entryAt(full));
		/** The manifest entry of the file at `path`, if it is still that file with its bytes and mode. */
		const untouched = (path, full) => {
			const before = manifest[path];
			const origin = originOf(full);
			return before?.kind === "file" && origin?.path === path && origin.mode === (before.mode ?? 0o644)
				? before
				: undefined;
		};

		/** The workspace as a node/python run sees it: untouched files and staged outputs by id (read only if the run
		 * reads them), files this command changed inline in `chunks`. */
		async function childIndex(chunks) {
			const index = {};
			for (const full of fs.getAllPaths()) {
				const path = rel(full);
				if (path === undefined || path === "") continue;
				const origin = originOf(full);
				if (origin?.staged) {
					const { blob: sha, size, hash } = origin.staged;
					index[path] = { kind: "file", sha, size, mode: origin.mode, hash };
					continue;
				}
				const before = untouched(path, full);
				if (before) {
					// `hash` is the bytes' SHA-256 where known, for the run to tell the file unchanged.
					const hash = capabilities.contentAddressed ? before.sha : originals.get(path);
					index[path] = { kind: "file", sha: before.sha, size: before.size, mode: before.mode, hash };
					continue;
				}
				const stat = await fs.lstat(full);
				if (stat.isSymbolicLink) index[path] = { kind: "symlink", target: await fs.readlink(full) };
				else if (stat.isDirectory) index[path] = { kind: "dir" };
				else {
					const bytes = await fs.readFileBuffer(full);
					index[path] = { kind: "file", data: chunks.add(bytes), size: bytes.byteLength, mode: stat.mode & 0o777 };
				}
			}
			return index;
		}

		/** A host command's staged output (a blob it uploaded): kept as a lazy file, never read unless the command reads
		 * it, and named by the commit by its blob wherever it then is. Anything that replaces its body makes it an
		 * ordinary file again. */
		function adoptStaged(path, staged, mode) {
			dirty = true;
			// Its SHA-256, to tell it from the file it replaces: on a content-addressed workspace, its blob id.
			const hash = staged.hash ?? (capabilities.contentAddressed ? staged.blob : undefined);
			const origin = { staged: { blob: staged.blob, size: staged.size, hash }, name: path };
			fs.writeFileLazy(abs(path), lazy(staged.blob, staged.size, origin), { mode: mode ?? 0o644 });
		}

		/** Why files of the command's couldn't be read, where it is the isolate's memory, in one line for its stderr: most
		 * of just-bash's commands take any file they can't read for a missing one. */
		const unreadable = () => {
			if (unread.size === 0) return devices.unreadable();
			const [first] = unread;
			const more = unread.size - 1;
			const files = more === 0 ? `${first} is` : `${first} and ${more} more file${more === 1 ? "" : "s"} are`;
			return `${files} there, but this isolate's memory (${memory / 2 ** 20} MiB) had no room to read ${more === 0 ? "it" : "them"}. Read fewer or smaller files at once, or use a microVM.`;
		};

		/** The reply's files when nothing ran. */
		const unchanged = () => ({ manifest: omitUnchanged ? undefined : manifest, changed: [], lazyReads });

		/** Save the command's changes: one commit from the version the command started from, changed files staged
		 * first. The files as the workspace then holds them, and the commit's outcome when it wasn't `committed`. */
		async function finish() {
			if (!dirty) return unchanged();
			const commit = {
				operationId: `exec-${nextCommit++}`,
				base,
				puts: [],
				links: [],
				dirs: [],
				removes: [],
			};
			// The files as the workspace holds them after a commit: the command's manifest with the catch-up applied
			// (the workspace's own file ids, and anything the host changed too), and with the removals sent if they
			// were taken.
			const holds = (catchUp, removals) => {
				const kept = { ...manifest };
				for (const path of [...removals, ...catchUp.removed]) delete kept[path];
				for (const [path, node] of Object.entries(catchUp.changed)) kept[path] = entryOf(node);
				const paths = new Set([...Object.keys(catchUp.changed), ...catchUp.removed]);
				for (const path of removals) if (path in manifest) paths.add(path);
				return { manifest: kept, changed: [...paths] };
			};
			const changed = [];
			let seenInManifest = 0;
			for (const [full, entry] of fs.data) {
				const path = rel(full);
				if (path === undefined || path === "") continue;
				const before = Object.hasOwn(manifest, path) ? manifest[path] : undefined;
				if (before !== undefined) seenInManifest++;
				// A host command's staged output: committed by its blob, without reading it, unless it is what the file
				// was (its bytes and mode), which is no change.
				const origin = originOfEntry(entry);
				if (origin?.staged) {
					const { blob, hash } = origin.staged;
					const mode = origin.mode;
					const same =
						before?.kind === "file" &&
						(before.mode ?? 0o644) === mode &&
						hash !== undefined &&
						(await originalDigest(path, before)) === hash;
					if (!same) {
						changed.push(path);
						commit.puts.push({ path, blob, mode });
					}
					continue;
				}
				// An untouched file keeps its entry without a stat: stat on a lazy file loads its body, which would read
				// the whole workspace on every commit.
				if (before?.kind === "file" && origin?.path === path && origin.mode === (before.mode ?? 0o644)) {
					continue;
				}
				if (entry.type === "symlink") {
					const target = entry.target;
					if (before?.kind !== "symlink" || before.target !== target) {
						changed.push(path);
						commit.links.push({ path, target });
					}
				} else if (entry.type === "directory") {
					// A workspace that keeps files only has its directories implied by its files' paths: a new one
					// isn't a change, but what it replaced (a file, a link) is removed.
					if (before?.kind !== "dir" && capabilities.directories) {
						changed.push(path);
						commit.dirs.push(path);
					} else if (before && before.kind !== "dir") {
						changed.push(path);
						commit.removes.push(path);
					}
				} else {
					const bytes = await fs.readFileBuffer(full);
					const sha = sha256(bytes);
					const mode = entry.mode & 0o777;
					const same =
						before?.kind === "file" && (before.mode ?? 0o644) === mode && (await originalDigest(path, before)) === sha;
					if (!same) {
						let staged;
						try {
							staged = JSON.parse(await ops.op_kt_stage(path, bytes));
						} catch (error) {
							// A file the workspace won't take (too large for it): as with a commit it refuses, nothing of
							// the command's is saved, and its reply says so, with its output and what the workspace holds.
							const catchUp = JSON.parse(await ops.op_kt_sync(base));
							const unsaved = { status: "failed", error: `${path}: ${error.message}` };
							return { ...holds(catchUp, []), commit: unsaved, lazyReads };
						}
						changed.push(path);
						commit.puts.push({ path, blob: staged.blob, mode });
					}
				}
			}
			// Only scan the manifest for removals when at least one starting path wasn't seen in `fs.data`.
			if (seenInManifest !== manifestCount) {
				for (const path in manifest) {
					if (!Object.hasOwn(manifest, path) || (path !== "" && fs.data.has(abs(path)))) continue;
					changed.push(path);
					commit.removes.push(path);
				}
			}
			let saved = { manifest: omitUnchanged ? undefined : manifest, changed: [] };
			let unsaved;
			if (changed.length > 0) {
				const reply = JSON.parse(await ops.op_kt_commit(JSON.stringify(commit)));
				if (reply.status === "committed") saved = holds(reply.catchUp, commit.removes);
				else {
					unsaved = { status: reply.status, error: reply.error };
					// The embedder's account of a quota that refused it, passed on as it came (CommitReply).
					if (reply.quotaExceeded) unsaved.quotaExceeded = reply.quotaExceeded;
					// Unknown: the workspace holds what its catch-up says, which may or may not have the changes.
					// Failed: nothing of this command's was saved, but the workspace may have changed since its base
					// (the host's own writes). Fenced: no catch-up.
					if (reply.catchUp) saved = holds(reply.catchUp, []);
					else saved = { manifest, changed: [] };
				}
			}
			return { ...saved, commit: unsaved, lazyReads };
		}

		return { fs, childIndex, unchanged, finish, adoptStaged, unreadable, stderr: devices.stderr };
	}

	return { open };
}
