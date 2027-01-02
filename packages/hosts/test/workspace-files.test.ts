// An isolate's files on their way to another host: what one copy holds in the gateway at once, and that the tar its
// pieces make there is the workspace, read back by the system's own tar.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KantelError } from "@kantel/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { OnHost } from "../src/checked-calls.ts";
import { FILE_PART_CALL_MAX_BYTES } from "../src/protocol.ts";
import { createWorkspaceFiles } from "../src/workspace-files.ts";

const LIMITS = { files: 20_000, bytes: 256 * 1024 * 1024 };

/** `listed`: the size its host lists a file at, where that isn't what it has. */
type Entry =
	| { readonly kind: "dir" }
	| { readonly kind: "file"; readonly data: Buffer; readonly listed?: number }
	| { readonly target: string };

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** `size` bytes that say where in the file they are. */
const bytes = (size: number, seed = 1) => {
	const data = Buffer.alloc(size);
	for (let at = 0; at < size; at++) data[at] = (at * 31 + (at >> 8) * seed + seed) & 0xff;
	return data;
};

/** An isolate's host with `workspace`, and a microVM's that keeps what is written, joins it and extracts it. */
function hosts(
	workspace: ReadonlyMap<string, Entry>,
	{
		place = true,
		parts = true,
		olderAgent = false,
		together = true,
	}: { place?: boolean; parts?: boolean; olderAgent?: boolean; together?: boolean } = {},
) {
	const written = new Map<string, Buffer>();
	const methods = new Set<string>();
	/** What lists a directory, where it isn't the workspace's own. */
	let listing: ((dir: string) => unknown) | undefined;
	const at = mkdtempSync(join(tmpdir(), "kantel-copy-"));
	dirs.push(at);
	const under = { lists: 0, calls: 0, places: 0 };
	const most = { lists: 0, places: 0, read: 0, written: 0, together: 0 };
	let shortReads = false;
	let refuse: ((method: string) => boolean) | undefined;
	let hang: ((method: string) => boolean) | undefined;
	const answer = (method: string, p: { [key: string]: unknown }): unknown => {
		const path = String(p.path);
		if (method === "sandbox.files.list") {
			const other = listing?.(path);
			if (other !== undefined) return { entries: other };
			const dir = path === "/workspace" ? "" : `${path.slice("/workspace/".length)}/`;
			const entries = [...workspace]
				.filter(([name]) => name.startsWith(dir) && !name.slice(dir.length).includes("/"))
				.map(([name, entry]) => ({
					path: `/workspace/${name}`,
					type: "target" in entry ? "symlink" : entry.kind,
					size: "data" in entry ? (entry.listed ?? entry.data.length) : 0,
					mode: 0o640,
					...("target" in entry ? { target: entry.target } : {}),
				}));
			return { entries };
		}
		if (method === "sandbox.files.read") {
			const also = (p.also ?? []) as { path: string; offset: number; length: number }[];
			const asked = [{ path, offset: Number(p.offset), length: Number(p.length) }, ...also];
			most.together = Math.max(most.together, asked.length);
			most.read = Math.max(
				most.read,
				asked.reduce((sum, { length }) => sum + length, 0),
			);
			const [first, ...rest] = asked.map((each) => {
				const entry = workspace.get(each.path.slice("/workspace/".length));
				if (entry === undefined || !("data" in entry)) throw new KantelError("not_found", each.path);
				const part = entry.data.subarray(each.offset, each.offset + each.length);
				return { data: part.toString("base64"), fileSize: entry.data.length };
			});
			return { ...first, ...(p.also === undefined ? {} : { also: shortReads ? rest.slice(1) : rest }) };
		}
		if (method === "sandbox.files.write") {
			const data = Buffer.from(String(p.data), "base64");
			most.written = Math.max(most.written, data.length);
			written.set(path, data);
			return {};
		}
		if (method === "sandbox.files.part") {
			if (olderAgent) throw new KantelError("not_supported", "this sandbox's image predates writing files in parts");
			const data = Buffer.from(String(p.data), "base64");
			most.written = Math.max(most.written, data.length);
			const key = `${path} ${p.upload}`;
			const whole = Buffer.alloc(Math.max(written.get(key)?.length ?? 0, Number(p.offset) + data.length));
			written.get(key)?.copy(whole);
			data.copy(whole, Number(p.offset));
			written.set(key, whole);
			return { size: data.length };
		}
		if (method === "sandbox.files.complete") {
			const whole = written.get(`${path} ${p.upload}`) ?? Buffer.alloc(0);
			expect({ size: p.size, sha256: p.sha256 }).toEqual({
				size: whole.length,
				sha256: createHash("sha256").update(whole).digest("hex"),
			});
			written.set(path, whole);
			return { size: whole.length, mode: "600" };
		}
		if (method === "sandbox.exec") {
			const [, from = "", to = ""] = /^cat (.*) > (\S+) && rm -f /.exec((p.argv as string[])[2] ?? "") ?? [];
			written.set(to, Buffer.concat(from.split(" ").map((name) => written.get(name) ?? Buffer.alloc(0))));
			return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
		}
		writeFileSync(`${at}.tar`, written.get(String(p.archive)) ?? "");
		dirs.push(`${at}.tar`);
		execFileSync("tar", ["-xf", `${at}.tar`, "-C", at]);
		return { ok: true, ...(olderAgent ? {} : { linked: p.linkWorkspace }) };
	};
	const onHost = (async (
		_hostId: string,
		method: string,
		params: { [key: string]: unknown },
		{ signal }: { readonly signal?: AbortSignal } = {},
	) => {
		const lists = method === "sandbox.files.list";
		methods.add(method);
		under.calls++;
		if (lists) most.lists = Math.max(most.lists, ++under.lists);
		try {
			await new Promise((resolve) => setTimeout(resolve, 1));
			if (hang?.(method) === true) {
				await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
			}
			if (refuse?.(method) === true) throw new KantelError("unavailable", `${method} refused`);
			return answer(method, params);
		} finally {
			under.calls--;
			if (lists) under.lists--;
		}
	}) as unknown as OnHost;
	const files = createWorkspaceFiles({
		onHost,
		moveLimits: LIMITS,
		...(place
			? {
					place: async (_sandboxId, held) => {
						expect(held).toBe("part");
						most.places = Math.max(most.places, ++under.places);
						return () => {
							under.places--;
						};
					},
				}
			: {}),
	});
	const move = async () =>
		files.moveFiles(
			"sbx",
			await files.listWorkspace("sbx", "from"),
			{ hostId: "from", together },
			{ hostId: "to", parts },
		);
	/** What was extracted, as the workspace was. */
	const extracted = () => {
		const found = new Map<string, Entry>();
		for (const name of readdirSync(at, { recursive: true }) as string[]) {
			const path = join(at, name);
			const stat = statSync(path, { throwIfNoEntry: false });
			let target: string | undefined;
			try {
				target = readlinkSync(path);
			} catch {
				// Not a link.
			}
			if (target !== undefined) found.set(name, { target });
			else if (stat?.isDirectory() === true) found.set(name, { kind: "dir" });
			else found.set(name, { kind: "file", data: readFileSync(path) });
		}
		return found;
	};
	return {
		files,
		move,
		methods,
		listsInstead: (lists: (dir: string) => unknown) => {
			listing = lists;
		},
		extracted,
		under,
		most,
		refuseWhen: (when: (method: string) => boolean) => {
			refuse = when;
		},
		readShort: () => {
			shortReads = true;
		},
		hangWhen: (when: (method: string) => boolean) => {
			hang = when;
		},
	};
}

/** A workspace in order, each file by its size and digest. */
const sorted = (workspace: ReadonlyMap<string, Entry>) =>
	[...workspace]
		.map(([name, entry]) => [
			name,
			"data" in entry ? `${entry.data.length} ${createHash("sha256").update(entry.data).digest("hex")}` : entry,
		])
		.sort(([a], [b]) => (String(a) < String(b) ? -1 : 1));

describe("an isolate's files on their way to another host", () => {
	it.each([
		["in parts of one file, never by the sandbox's shell", {}],
		["in files of their own, its host older", { parts: false }],
		["in files of their own, its guest agent older", { olderAgent: true }],
		["read one by one, the isolate's host older", { together: false }],
	])(
		"are the same there, however they fall across the pieces, which are all that is held here: %s",
		async (_, older) => {
			const long = `${"d".repeat(120)}/${"f".repeat(120)}`;
			const edge = FILE_PART_CALL_MAX_BYTES;
			const workspace = new Map<string, Entry>([
				["empty", { kind: "file", data: Buffer.alloc(0) }],
				["src", { kind: "dir" }],
				["src/link", { target: "../empty" }],
				["d".repeat(120), { kind: "dir" }],
				[long, { kind: "file", data: bytes(700) }],
				["big", { kind: "file", data: bytes(3 * edge + 5, 7) }],
				...Array.from({ length: 900 }, (_, index): [string, Entry] => [
					`src/f${index}`,
					{ kind: "file", data: bytes(index * 7, index) },
				]),
			]);
			const { move, extracted, most, under, methods } = hosts(workspace, older);
			const size = [...workspace.values()].reduce((sum, entry) => sum + ("data" in entry ? entry.data.length : 0), 0);
			expect(await move()).toEqual({ files: workspace.size, bytes: size, linked: !("olderAgent" in older) });
			expect(methods.has("sandbox.exec")).toBe("parts" in older || "olderAgent" in older);
			if ("together" in older) expect(most.together).toBe(1);
			else expect(most.together).toBeGreaterThan(100);
			expect(sorted(extracted())).toEqual(sorted(workspace));
			expect(most.read).toBeLessThanOrEqual(edge);
			expect(most.written).toBeLessThanOrEqual(edge);
			expect(most.places).toBe(2);
			expect(under).toEqual({ lists: 0, calls: 0, places: 0 });
		},
	);

	it.each([-1537, -1536, -1025, -1024, -1023, -513, -512, -511, 0, 1])(
		"are the same there where the tar's first piece ends by a file of a piece's size %i",
		async (more) => {
			const workspace = new Map<string, Entry>([
				["a", { kind: "file", data: bytes(FILE_PART_CALL_MAX_BYTES + more) }],
				["b", { kind: "file", data: bytes(513) }],
			]);
			const { move, extracted } = hosts(workspace, { place: false });
			await move();
			expect(sorted(extracted())).toEqual(sorted(workspace));
		},
	);

	it.each([
		[0, 5],
		[5, 0],
		[5, 6],
		[6, 5],
	])("aren't moved where one listed at %i bytes has %i", async (listed, size) => {
		const { move, extracted } = hosts(new Map([["a", { kind: "file", data: bytes(size), listed }]]));
		await expect(move()).rejects.toThrow("/workspace/a changed as it was moved");
		expect(extracted().size).toBe(0);
	});

	it("aren't moved where their host answers fewer than it was asked", async () => {
		const few = new Map(["a", "b", "c"].map((name): [string, Entry] => [name, { kind: "file", data: bytes(3) }]));
		const { move, readShort, extracted } = hosts(few);
		readShort();
		await expect(move()).rejects.toThrow("didn't read all it was asked");
		expect(extracted().size).toBe(0);
	});

	it("are there when there are none", async () => {
		const { move, extracted } = hosts(new Map());
		expect(await move()).toEqual({ files: 0, bytes: 0, linked: true });
		expect(extracted().size).toBe(0);
	});

	it.each([
		["sandbox.files.read", true],
		["sandbox.files.part", true],
		["sandbox.files.complete", true],
		["sandbox.files.write", false],
		["sandbox.exec", false],
		["sandbox.files.extract", true],
	])("stop at the first %s that fails, with nothing under way or held after", async (method, parts) => {
		const { move, refuseWhen, under } = hosts(
			new Map(Array.from({ length: 8 }, (_, index) => [`f${index}`, { kind: "file", data: bytes(1 << 20) }])),
			{ parts },
		);
		let calls = 0;
		refuseWhen((each) => each === method && ++calls === (/(read|write|part)$/.test(method) ? 3 : 1));
		await expect(move()).rejects.toThrow(`${method} refused`);
		expect(under).toEqual({ lists: 0, calls: 0, places: 0 });
	});

	it.each(["sandbox.files.read", "sandbox.files.part"])(
		"don't wait for a %s a host never answers once another has failed",
		async (method) => {
			const { move, refuseWhen, hangWhen, under } = hosts(
				new Map(Array.from({ length: 8 }, (_, index) => [`f${index}`, { kind: "file", data: bytes(1 << 20) }])),
			);
			let calls = 0;
			hangWhen((each) => each === method && ++calls === 1);
			refuseWhen((each) => each === method && calls > 1);
			await expect(move()).rejects.toThrow(`${method} refused`);
			expect(under).toEqual({ lists: 0, calls: 0, places: 0 });
		},
	);

	it.each<[string, unknown]>([
		["no size", { size: undefined }],
		["a size below none", { size: -1 }],
		["a size that isn't whole", { size: 1.5 }],
		["a size past any", { size: 2 ** 53 }],
		["a size that isn't a number", { size: "1" }],
		["a mode that isn't one", { mode: -1 }],
		["a kind an isolate has none of", { type: "fifo" }],
		["a path outside the workspace", { path: "/etc/passwd" }],
		["a path above its directory", { path: "/workspace/.." }],
		["the directory itself", { path: "/workspace/" }],
		["a path in another directory", { path: "/workspace/other/a" }],
		["a path that isn't text", { path: 1 }],
		["a path with an end in it", { path: "/workspace/a\0b" }],
		["a path past any", { path: `/workspace/${"a".repeat(4096)}` }],
		["a link to nothing said", { type: "symlink" }],
		["a link past any", { type: "symlink", target: "a".repeat(4097) }],
	])("are refused, none left out, where one is listed with %s", async (_, wrong) => {
		const { files, listsInstead } = hosts(new Map());
		const good = { path: "/workspace/good", type: "file", size: 1, mode: 0o644 };
		listsInstead(() => [good, { ...good, path: "/workspace/a", ...(wrong as object) }]);
		await expect(files.listWorkspace("sbx", "from")).rejects.toThrow("can't be moved");
	});

	it("are refused where a listing isn't one, or has one twice, and are none where it has none", async () => {
		const { files, listsInstead } = hosts(new Map());
		const a = { path: "/workspace/a", type: "file", size: 1 };
		for (const listed of ["a", 1, {}, [null], ["a"]]) {
			listsInstead(() => listed);
			await expect(files.listWorkspace("sbx", "from")).rejects.toThrow("can't be moved");
		}
		listsInstead(() => [a, { ...a, type: "dir" }]);
		await expect(files.listWorkspace("sbx", "from")).rejects.toThrow("listed /workspace/a twice");
		listsInstead(() => null);
		expect(await files.listWorkspace("sbx", "from")).toEqual([]);
	});

	// The rule is written twice, here and in kantel-host's own upgrade (apps/host/internal/isolate/upgrade.go), which its
	// test holds to the same samples.
	const links = JSON.parse(
		readFileSync(new URL("../../../apps/host/internal/isolate/testdata/links.json", import.meta.url), "utf8"),
	) as { files: string[]; links: Record<string, [string, string]>; refused: Record<string, string> };
	const listedWith = async (targets: readonly (readonly [string, string])[]) => {
		const workspace = new Map<string, Entry>(targets.map(([name, target]) => [name, { target }]));
		for (const name of links.files) {
			workspace.set(name, { kind: "file", data: bytes(1) });
			const parts = name.split("/").slice(0, -1);
			parts.forEach((_, index) => {
				workspace.set(parts.slice(0, index + 1).join("/"), { kind: "dir" });
			});
		}
		const entries = await hosts(workspace).files.listWorkspace("sbx", "from");
		return new Map(entries.flatMap((entry) => (entry.kind === "symlink" ? [[entry.name, entry.target]] : [])));
	};

	it("have each link point at the same file there, as kantel-host's own upgrade has it", async () => {
		const made = await listedWith(Object.entries(links.links).map(([name, [target]]) => [name, target]));
		expect(Object.fromEntries(made)).toEqual(
			Object.fromEntries(Object.entries(links.links).map(([name, [, becomes]]) => [name, becomes])),
		);
	});

	it.each(Object.entries(links.refused))("leave a link to %s for the microVM to refuse", async (target, left) => {
		const jump = links.links.jump?.[0] ?? "";
		const made = await listedWith([
			["jump", jump],
			["out", target],
		]);
		expect(made.get("out")).toBe(left);
	});

	it("are refused where their names alone are too much to hold", async () => {
		const { files, listsInstead } = hosts(new Map());
		const long = "n".repeat(4000);
		listsInstead(() =>
			Array.from({ length: 4300 }, (_, index) => ({ path: `/workspace/${index}${long}`, type: "dir", size: 0 })),
		);
		await expect(files.listWorkspace("sbx", "from")).rejects.toThrow("too many long names");
	});

	it("are listed a few directories at once, each after the one it is in", async () => {
		const workspace = new Map<string, Entry>();
		for (let index = 0; index < 30; index++) {
			workspace.set(`d${index}`, { kind: "dir" });
			workspace.set(`d${index}/in`, { kind: "dir" });
			workspace.set(`d${index}/in/f`, { kind: "file", data: bytes(3) });
		}
		const { files, most } = hosts(workspace);
		const names = (await files.listWorkspace("sbx", "from")).map((entry) => entry.name);
		expect([...names].sort()).toEqual([...workspace.keys()].sort());
		for (const name of names) {
			const dir = name.split("/").slice(0, -1).join("/");
			if (dir !== "") expect(names.indexOf(dir)).toBeLessThan(names.indexOf(name));
		}
		expect(most.lists).toBe(8);
	});
});
