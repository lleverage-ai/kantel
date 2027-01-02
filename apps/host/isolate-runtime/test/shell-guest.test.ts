// The shell guest's own pieces, without the runtime: the parse-before-run check (guest/shell/prescan.js) over
// just-bash's real parse, the filesystem error wording, and the just-bash patches (patches/just-bash@3.6.0.patch,
// installed by bun, and guest/just-bash-patches.ts, applied here as the guest build applies it).

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { JUST_BASH_BROWSER_BUNDLE, patchJustBashBrowser } from "../guest/just-bash-patches.ts";
import { describeFsError, readError } from "../guest/shell/fs-errors.js";
import { prescan } from "../guest/shell/prescan.js";
import { UNAVAILABLE } from "../guest/shell/unavailable.js";

// The patched bundle, as the guest runs it, for every just-bash import below.
Bun.plugin({
	name: "just-bash-patches",
	setup(build) {
		build.onLoad({ filter: JUST_BASH_BROWSER_BUNDLE }, (args) => ({
			contents: patchJustBashBrowser(readFileSync(args.path, "utf8")),
			loader: "js",
		}));
	},
});
const { Bash, InMemoryFs } = await import("just-bash/browser");
const { manifestFilesystem } = await import("../guest/shell/manifest-fs.js");

const names = new Map(UNAVAILABLE);
const lookup = (name: string) => (names.has(name) ? { command: name, reason: `${names.get(name)}.` } : undefined);
const bash = new Bash({ fs: new InMemoryFs({}) });
const refused = (command: string) => prescan(bash.transform(command).ast, lookup)?.command;

describe("parse before run", () => {
	it("refuses a plain command that ends on an unavailable program, before any of it runs", () => {
		for (const command of [
			"git status",
			"git --help",
			"tar -tf x.tar",
			"echo a >> f && git push",
			"echo a > f; git status",
			"mkdir out && touch out/x && npm install",
			"cat f | git apply",
			"git status && echo ok",
		]) {
			expect(refused(command), command).toBeDefined();
		}
	});
	it("runs any command it can't be sure would fail", () => {
		for (const command of [
			// Handled, skipped, or not the command's outcome.
			"git --version || echo ok",
			"true || git status",
			"true || git status && echo ok",
			"git status; echo done",
			"git log | head -1",
			"! git status",
			"git status &",
			"if git status; then echo y; fi",
			"{ git status; }",
			"(git status)",
			// Not that program, or not run.
			"command -v git",
			"git() { echo mine; }; git status",
			"env() { true; }; env git status",
			"/usr/bin/git status",
			"echo git",
			// Wrappers and their options.
			"env git status",
			"env git --help",
			"timeout 5 git --help",
			"env --help git",
			"xargs git < list",
			// Only known at run time, or able to change what runs.
			"bash -c 'git status'",
			"eval git status",
			'"$G" status',
			"echo $(git status)",
			"set -e; git status",
			"alias g=git; g status",
			"command exit 0; git status",
			"exit 0; git status",
			"PATH=/x git status",
			"export PATH=/workspace/bin; git status",
			"read PATH <<< /workspace/bin; git status",
			"cp x /usr/bin/git && git status",
			"cd .. && git status",
			// A program the isolate has.
			"node -e 1",
			"python -c 1",
		]) {
			expect(refused(command), command).toBeUndefined();
		}
	});
});

describe("filesystem errors", () => {
	it("words coded errors as bash does and leaves others alone", () => {
		expect(describeFsError(Object.assign(new Error("x"), { code: "EROFS", path: "/workspace/ro/a" }))).toBe(
			"bash: /workspace/ro/a: Read-only file system\n",
		);
		expect(describeFsError(Object.assign(new Error("x"), { code: "EFBIG", reason: "file too large (9 bytes)" }))).toBe(
			"bash: file too large (9 bytes)\n",
		);
		expect(describeFsError(new Error("something else"))).toBeUndefined();
	});
	it("turns the workspace's too-large read into EFBIG", () => {
		const e = readError(new Error("blob: file too large (9 bytes; the isolate reads at most 1)"));
		expect(e).toMatchObject({ code: "EFBIG", reason: "file too large (9 bytes; the isolate reads at most 1)" });
		// Any other failure of a file that exists is EIO, never one just-bash could take for a missing file.
		expect(readError(new Error("blob: No such file or directory (os error 2)"))).toMatchObject({ code: "EIO" });
	});
	it("tells the isolate's own want of memory from the workspace's words", () => {
		expect(
			readError(new Error("out of memory: this isolate's memory (256 MiB) has no room for the file")),
		).toMatchObject({ code: "ENOMEM" });
		expect(readError(new Error("blob: out of memory: the store's"))).toMatchObject({ code: "EIO" });
	});
});

describe("the patched just-bash", () => {
	it("applies each patch exactly once", () => {
		const bundle = readFileSync(resolve(import.meta.dir, "../node_modules/just-bash/dist/bundle/browser.js"), "utf8");
		expect(bundle).toContain("__justBashReadFailure");
		expect(patchJustBashBrowser(bundle)).toContain("__justBashFsError");
	});
	it("reports a file too large as such, and never recreates one it couldn't read", async () => {
		const tooLarge = async () => {
			throw readError(new Error("blob: file too large (9 bytes; the isolate reads at most 1)"));
		};
		const fs = new InMemoryFs({ "/w/big": tooLarge, "/w/kept": tooLarge });
		await fs.mkdir("/w", { recursive: true });
		const shell = new Bash({ fs, cwd: "/w" });
		const r = await shell.exec("cat big; exec 3<> kept; echo after");
		expect(r.stderr).toContain("file too large (9 bytes; the isolate reads at most 1)");
		expect(r.stderr).not.toContain("No such file");
		expect(r.stdout).toBe("after\n");
		// `<>` opens a file read-write, creating it only when it is missing: one that failed to read isn't emptied.
		await expect(fs.readFile("/w/kept")).rejects.toMatchObject({ code: "EFBIG" });
	});
	it("never empties a file whose read failed with a missing-file message from the store", async () => {
		const storeDown = async () => {
			throw readError(new Error("blob: No such file or directory (os error 2)"));
		};
		const fs = new InMemoryFs({ "/w/kept": storeDown });
		await fs.mkdir("/w", { recursive: true });
		const r = await new Bash({ fs, cwd: "/w" }).exec("exec 3<> kept; echo after");
		expect(r.stdout).toBe("after\n");
		await expect(fs.readFile("/w/kept")).rejects.toMatchObject({ code: "EIO" });
	});
	it("fails only the command whose redirection meets a filesystem error", async () => {
		const fs = new InMemoryFs({});
		await fs.mkdir("/w/ro", { recursive: true });
		const writeFile = fs.writeFile.bind(fs);
		fs.writeFile = async (path: string, ...rest: unknown[]) => {
			if (String(path).startsWith("/w/ro/")) throw Object.assign(new Error("EROFS"), { code: "EROFS", path });
			return writeFile(path, ...(rest as [never]));
		};
		globalThis.__justBashFsError = describeFsError;
		const shell = new Bash({ fs, cwd: "/w" });
		const r = await shell.exec("echo x > ro/a; echo after");
		expect(r.stdout).toBe("after\n");
		expect(r.stderr).toContain("Read-only file system");
	});
});

const MIB = 2 ** 20;
/** Kantel's shell filesystem over a stand-in for the runtime: `blobs` by id, in an isolate of 256 MiB that has room for
 * a read unless `full` says it hasn't. `reads` and `collections` are what was asked of it. */
async function manifestFs(blobs: Record<string, Uint8Array>, full: { now: boolean; afterCollecting: boolean }) {
	const asked = { reads: [] as string[], collections: 0 };
	const ops = {
		op_kt_workspace_capabilities: () => '{"directories":true,"symlinks":true,"contentAddressed":true}',
		op_kt_memory_limit: () => 256 * MIB,
		op_kt_make_room: () => {
			asked.collections++;
			full.now = full.afterCollecting;
			return !full.now;
		},
		op_kt_blob_read: async (id: string) => {
			asked.reads.push(id);
			if (full.now) throw new Error("out of memory: this isolate's memory (256 MiB) has no room for the file");
			return blobs[id].slice();
		},
	};
	const manifest = Object.fromEntries(
		Object.entries(blobs).map(([id, b]) => [id, { kind: "file", sha: id, size: b.length, mode: 0o644 }]),
	);
	const files = await manifestFilesystem(ops).open({ manifest });
	return { asked, files, manifest, shell: new Bash({ fs: files.fs, cwd: "/workspace" }) };
}
const text = (s: string) => new TextEncoder().encode(s);

describe("reads the isolate's memory has no room for", () => {
	it("are tried once more, after a collection that makes room", async () => {
		const { asked, files, shell } = await manifestFs({ a: text("a\n") }, { now: true, afterCollecting: false });
		expect(await shell.exec("cat a")).toMatchObject({ stdout: "a\n", stderr: "", exitCode: 0 });
		expect(asked).toEqual({ reads: ["a", "a"], collections: 1 });
		expect(files.unreadable()).toBeUndefined();
	});
	it("say why once they can't be done, once for the command, and a missing file is still a missing one", async () => {
		const blobs = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, text("x")]));
		const { asked, files, manifest, shell } = await manifestFs(blobs, { now: true, afterCollecting: true });
		const r = await shell.exec("cat f0; cat nothere");
		expect(r.stderr).toBe("cat: f0: Cannot allocate memory\ncat: nothere: No such file or directory\n");
		expect(files.unreadable()).toBe(
			"f0 is there, but this isolate's memory (256 MiB) had no room to read it. Read fewer or smaller files at once, or use a microVM.",
		);
		// Each read is asked for once where nothing could be freed, and collections that free nothing come to an end.
		for (let i = 0; i < 40; i++) await shell.exec(`sha256sum f${i}`);
		expect(asked.reads).toHaveLength(41);
		expect(asked.collections).toBe(16);
		expect(files.unreadable()).toStartWith("f0 and 39 more files are there, but this isolate's memory (256 MiB)");
		expect((await files.finish()).manifest).toEqual(manifest);
	});
	it("never empty the file", async () => {
		const { files, manifest, shell } = await manifestFs({ a: text("a\n") }, { now: true, afterCollecting: true });
		const r = await shell.exec(`exec 3<> a; awk 'BEGIN { print "x" >> "a" }'; echo after`);
		expect(r.stdout).toBe("after\n");
		expect(await files.finish()).toMatchObject({ manifest, changed: [] });
	});
});

describe("files a command has read", () => {
	it("are let go of past a quarter of the memory, and read again if the command reads them again", async () => {
		const blobs = { a: new Uint8Array(40 * MIB).fill(97), b: new Uint8Array(40 * MIB).fill(98), small: text("s\n") };
		const { asked, files, manifest, shell } = await manifestFs(blobs, { now: false, afterCollecting: false });
		const before = (await files.fs.stat("/workspace/a")).mtime;
		await shell.exec("cat small small > /dev/null");
		expect(asked.reads).toEqual(["a", "small"]);
		await files.fs.readFileBuffer("/workspace/b");
		expect((await files.fs.readFileBuffer("/workspace/a")).length).toBe(40 * MIB);
		expect(asked.reads).toEqual(["a", "small", "b", "a"]);
		expect((await files.fs.stat("/workspace/a")).mtime).toEqual(before);
		expect(await files.finish()).toMatchObject({ manifest, changed: [] });
	});
	it("keep what the command changed, and a hard link's two names one file", async () => {
		const blobs = { a: text("a\n"), b: text("b\n"), c: text("c\n"), big: new Uint8Array(65 * MIB) };
		const { asked, files, shell } = await manifestFs(blobs, { now: false, afterCollecting: false });
		await shell.exec("cat a b c > /dev/null; echo changed >> a; ln b link; chmod 600 c");
		await files.fs.readFileBuffer("/workspace/big");
		const r = await shell.exec("cat a b c; [ b -ef link ] && echo one; stat -c %a c");
		expect(r.stdout).toBe("a\nchanged\nb\nc\none\n600\n");
		expect(asked.reads).toEqual(["a", "b", "c", "big", "c"]);
	});
});

describe("omitUnchangedManifest", () => {
	async function runWith(
		manifest: Record<string, unknown>,
		blobs: Record<string, Uint8Array>,
		command: string,
		omitUnchangedManifest: boolean,
	) {
		const { createHash } = await import("node:crypto");
		const shaOf = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
		const store = new Map(Object.entries(blobs));
		let commits = 0;
		const ops = {
			op_kt_workspace_capabilities: () => '{"directories":true,"symlinks":true,"contentAddressed":true}',
			op_kt_memory_limit: () => 256 * MIB,
			op_kt_make_room: () => true,
			op_kt_digest: (_alg: string, bytes: Uint8Array) => new Uint8Array(createHash("sha256").update(bytes).digest()),
			op_kt_blob_read: async (id: string) => {
				const b = store.get(id);
				if (!b) throw new Error("blob: not in this sandbox's files");
				return b.slice();
			},
			op_kt_stage: async (_path: string, bytes: Uint8Array) => {
				const sha = shaOf(bytes);
				store.set(sha, bytes.slice());
				return JSON.stringify({ blob: sha, size: bytes.byteLength, hash: sha });
			},
			op_kt_commit: async (raw: string) => {
				commits++;
				const c = JSON.parse(raw);
				const changed: Record<string, unknown> = {};
				for (const d of c.dirs ?? []) changed[d] = { kind: "dir" };
				for (const l of c.links ?? []) changed[l.path] = { kind: "symlink", target: l.target };
				for (const p of c.puts ?? []) {
					const b = store.get(p.blob);
					changed[p.path] = { kind: "file", file: p.blob, size: b?.byteLength ?? 0, mode: p.mode ?? 0o644 };
				}
				return JSON.stringify({
					status: "committed",
					catchUp: { from: c.base, generation: "m-1", changed, removed: c.removes ?? [] },
				});
			},
		};
		const files = await manifestFilesystem(ops).open({ manifest, base: "m-0", omitUnchangedManifest });
		const shell = new Bash({ fs: files.fs, cwd: "/workspace" });
		await shell.exec(command);
		const saved = await files.finish();
		return { saved, commits, unchanged: files.unchanged() };
	}

	it("omits manifest only when opted in and workspace is proven unchanged", async () => {
		const { createHash } = await import("node:crypto");
		const payload = text("alpha\n");
		const sha = createHash("sha256").update(payload).digest("hex");
		const manifest = { "a.txt": { kind: "file", sha, size: payload.byteLength, mode: 0o644 } };

		// Unchanged with opt-in: manifest omitted, no commit.
		for (const cmd of ["true", "cat a.txt > /dev/null", "printf 'alpha\\n' > a.txt"]) {
			const { saved, commits, unchanged } = await runWith(manifest, { [sha]: payload }, cmd, true);
			expect(saved.changed, cmd).toEqual([]);
			expect(saved.manifest, cmd).toBeUndefined();
			expect(unchanged.manifest, cmd).toBeUndefined();
			expect(commits, cmd).toBe(0);
		}

		// Unchanged without opt-in: manifest still returned (old agent compat).
		const compat = await runWith(manifest, { [sha]: payload }, "true", false);
		expect(compat.saved.changed).toEqual([]);
		expect(compat.saved.manifest).toEqual(manifest);
		expect(compat.unchanged.manifest).toEqual(manifest);

		// Any mutation (add, edit, copy, overwrite via copy, move, hard link, chmod, mkdir, symlink, remove all)
		// always marks the filesystem dirty and returns manifest.
		const twoFiles = {
			"a.txt": { kind: "file", sha, size: payload.byteLength, mode: 0o644 },
			"b.txt": {
				kind: "file",
				sha: createHash("sha256").update(text("beta\n")).digest("hex"),
				size: 5,
				mode: 0o644,
			},
		};
		const twoBlobs = { [sha]: payload, [twoFiles["b.txt"].sha]: text("beta\n") };
		for (const [cmd, expectChanged] of [
			["echo hi > out.txt", ["out.txt"]],
			["cp a.txt copy.txt", ["copy.txt"]],
			["cp a.txt b.txt", ["b.txt"]],
			["mv a.txt moved.txt", ["moved.txt", "a.txt"]],
			["ln a.txt hard.txt", ["hard.txt"]],
			["chmod 755 a.txt", ["a.txt"]],
			["mkdir empty", ["empty"]],
			["ln -s a.txt link", ["link"]],
			["rm a.txt b.txt", ["a.txt", "b.txt"]],
		] as const) {
			const { saved, commits } = await runWith(twoFiles, twoBlobs, cmd, true);
			expect(saved.changed.toSorted(), cmd).toEqual([...expectChanged].toSorted());
			expect(saved.manifest, cmd).toBeDefined();
			expect(commits, cmd).toBe(1);
			if (cmd === "rm a.txt b.txt") expect(saved.manifest).toEqual({});
		}

		// Writes outside /workspace (e.g. /tmp) do not force a commit or mark the workspace changed.
		const tmpWrite = await runWith(
			manifest,
			{ [sha]: payload },
			"echo hi > /tmp/scratch && cat a.txt > /dev/null",
			true,
		);
		expect(tmpWrite.saved.changed).toEqual([]);
		expect(tmpWrite.saved.manifest).toBeUndefined();
		expect(tmpWrite.commits).toBe(0);

		// Implicit parent directory materialised by InMemoryFs is a real manifest change, never omitted.
		const implicit = { "sub/a.txt": { kind: "file", sha, size: payload.byteLength, mode: 0o644 } };
		const res = await runWith(implicit, { [sha]: payload }, "true", true);
		expect(res.saved.changed).toEqual(["sub"]);
		expect(res.saved.manifest).toMatchObject({ sub: { kind: "dir" }, "sub/a.txt": implicit["sub/a.txt"] });
	});
});

declare global {
	var __justBashFsError: ((error: unknown) => string | undefined) | undefined;
}
