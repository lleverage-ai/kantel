import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FilePart, type FileRange, FilesRefusedError, type SnapshotEntry } from "../compute-model.ts";
import { filesAtOf, filesSearch } from "../compute-paths.ts";
import { createComputeFixtures, SAVED, SCRATCH, samplePart } from "../fixtures.ts";
import {
	binaryByName,
	changedUnder,
	DOWNLOAD_MAX_BYTES,
	filesRoot,
	folderIn,
	foldersBelow,
	ISOLATE_ROOT,
	MICROVM_ROOT,
	PREVIEW_MAX_BYTES,
	PREVIEW_PART_BYTES,
	parentOf,
	readStart,
	readWhole,
	sortEntries,
	textOf,
	useFileReading,
	WHOLE_ROOT,
} from "./snapshot-files.tsx";

const entry = (name: string, kind: SnapshotEntry["kind"]): SnapshotEntry => ({ name, path: name, kind });

describe("the file browser", () => {
	it("lists folders first, then files, each by name", () => {
		const sorted = sortEntries([
			entry("zeta.txt", "file"),
			entry("src", "folder"),
			entry("README.md", "file"),
			entry("app", "folder"),
			// Again in the next part, as an older gateway answers when files were made meanwhile.
			{ ...entry("zeta.txt", "file"), sizeBytes: 2 },
		]);
		expect(sorted.map((e) => e.name)).toEqual(["app", "src", "README.md", "zeta.txt"]);
		expect(sorted.at(-1)?.sizeBytes).toBe(2);
	});

	it("goes up a folder, and stays at the root", () => {
		expect(parentOf("home/user/app")).toBe("home/user");
		expect(parentOf("home")).toBe("");
		expect(parentOf("")).toBe("");
	});

	it("keeps the folder and open file in the address, as the API's absolute path, with the rest of the query", () => {
		expect(filesSearch("", { path: "home/user" })).toBe("?path=/home/user");
		expect(filesSearch("?hosting", { path: "home/user", file: "notes.md" })).toBe(
			"?hosting=&path=/home/user&file=notes.md",
		);
		// Where the browser starts has no `path`; the root is `/`.
		expect(filesSearch("?path=/etc&file=x", {})).toBe("");
		expect(filesSearch("", { path: "" })).toBe("?path=/");
		expect(filesSearch("", { path: "home" }, "ssn_1")).toBe("?snapshot=ssn_1&path=/home");
		expect(filesSearch("?snapshot=ssn_1&path=/home&hosting=1", {})).toBe("?hosting=1");
		// Read back: a name with spaces and an ampersand survives; a file with a slash in it is no file.
		const odd = filesSearch("", { path: "home/my files", file: "a & b.txt" });
		expect(filesAtOf(odd)).toEqual({ path: "home/my files", file: "a & b.txt" });
		expect(filesAtOf("?path=/home/user/&file=../x")).toEqual({ path: "home/user" });
		expect(filesAtOf("")).toEqual({});
		expect(filesAtOf("?path=/")).toEqual({ path: "" });
		expect(filesAtOf("?file=notes.md")).toEqual({ file: "notes.md" });
	});
});

describe("where the browser may go", () => {
	it("keeps an isolate's to /workspace, its only files: it starts there, and the crumbs start there", () => {
		expect(filesRoot("isolate")).toBe(ISOLATE_ROOT);
		expect(ISOLATE_ROOT).toEqual({ top: "workspace", label: "workspace", start: "workspace" });
		expect(folderIn(ISOLATE_ROOT, undefined)).toBe("workspace");
		expect(folderIn(ISOLATE_ROOT, "workspace/src")).toBe("workspace/src");
		// At the top there are no crumbs above it, so Up is off; below it, the crumbs go back to it and no further.
		expect(foldersBelow(ISOLATE_ROOT, "workspace")).toEqual([]);
		expect(foldersBelow(ISOLATE_ROOT, "workspace/src/lib")).toEqual(["workspace/src", "workspace/src/lib"]);
		expect(parentOf("workspace/src")).toBe("workspace");
	});

	it("clamps an address above or beside an isolate's /workspace to it, rather than asking for what it refuses", () => {
		expect(folderIn(ISOLATE_ROOT, "")).toBe("workspace");
		expect(folderIn(ISOLATE_ROOT, "etc")).toBe("workspace");
		expect(folderIn(ISOLATE_ROOT, "home/user")).toBe("workspace");
		// A name that only starts like it is beside it, not in it.
		expect(folderIn(ISOLATE_ROOT, "workspaces")).toBe("workspace");
		expect(foldersBelow(ISOLATE_ROOT, "etc")).toEqual([]);
	});

	it("opens a microVM's at /home/user, and lets it go up to /", () => {
		expect(filesRoot("microvm")).toBe(MICROVM_ROOT);
		expect(folderIn(MICROVM_ROOT, undefined)).toBe("home/user");
		expect(folderIn(MICROVM_ROOT, "")).toBe("");
		expect(folderIn(MICROVM_ROOT, "etc")).toBe("etc");
		expect(foldersBelow(MICROVM_ROOT, "home/user")).toEqual(["home", "home/user"]);
		expect(foldersBelow(MICROVM_ROOT, "")).toEqual([]);
		// One whose kind isn't known shows the whole of it, from /.
		expect(filesRoot(undefined)).toBe(WHOLE_ROOT);
		expect(folderIn(WHOLE_ROOT, undefined)).toBe("");
	});

	it("reads an isolate's snapshot from /workspace, and refuses / as its host does, never as a failure", async () => {
		const source = createComputeFixtures();
		const saved = SAVED.find((entry) => entry.kind === "isolate");
		if (saved === undefined) throw new Error("No isolate snapshot");
		expect(await source.snapshots.kindOf?.(saved.id)).toBe("isolate");
		const root = filesRoot(await source.snapshots.kindOf?.(saved.id));
		const top = await source.snapshots.list(saved.id, folderIn(root, undefined));
		expect(top.items.map((entry) => entry.path)).toContain("workspace/src");
		await expect(source.snapshots.list(saved.id, "")).rejects.toBeInstanceOf(FilesRefusedError);
		// A microVM's snapshot opens at /home/user.
		const vm = SAVED.find((entry) => entry.kind === "microvm");
		if (vm === undefined) throw new Error("No microVM snapshot");
		const home = await source.snapshots.list(vm.id, folderIn(filesRoot(vm.kind), undefined));
		expect(home.items.map((entry) => entry.name)).toContain("notes.md");
		// And a running isolate's files the same.
		const live = source.sandboxes.files;
		if (live === undefined) throw new Error("No files");
		await expect(live.list(SCRATCH.id, "")).rejects.toThrow("/ is outside /workspace, an isolate's only files");
		expect((await live.list(SCRATCH.id, "workspace")).items.length).toBeGreaterThan(0);
	});
});

describe("the file preview", () => {
	it("leaves binaries by their name unread", () => {
		expect(binaryByName("screenshot.PNG")).toBe(true);
		expect(binaryByName("app.wasm")).toBe(true);
		expect(binaryByName("notes.md")).toBe(false);
		expect(binaryByName(".bashrc")).toBe(false);
		expect(binaryByName("Makefile")).toBe(false);
	});

	it("shows text, and no preview for a NUL or bytes that aren't UTF-8", () => {
		const utf8 = new TextEncoder().encode("caf\u00e9 \u2713");
		expect(textOf(utf8, true)).toBe("caf\u00e9 \u2713");
		expect(textOf(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0]), true)).toBeUndefined();
		expect(textOf(new Uint8Array([0xff, 0xfe, 0x41]), true)).toBeUndefined();
		// A character cut off at the end of a part waits for the next, rather than reading as a binary.
		expect(textOf(utf8.subarray(0, utf8.byteLength - 1), false)).toBe("caf\u00e9 ");
		expect(textOf(utf8.subarray(0, utf8.byteLength - 1), true)).toBeUndefined();
	});

	it("reads a large file's first part only, and the next from where it stopped", () => {
		const first = samplePart("var/log/syslog", { offset: 0, length: PREVIEW_PART_BYTES });
		expect(first.bytes.byteLength).toBe(PREVIEW_PART_BYTES);
		expect(first.size).toBeGreaterThan(PREVIEW_PART_BYTES);
		const next = samplePart("var/log/syslog", { offset: PREVIEW_PART_BYTES, length: PREVIEW_PART_BYTES });
		expect(next.bytes[0]).toBe(samplePart("var/log/syslog", { offset: PREVIEW_PART_BYTES, length: 1 }).bytes[0]);
	});

	it("downloads a file in parts, and refuses one too big to hold in the page", async () => {
		const ranges: FileRange[] = [];
		const read = async (_id: string, path: string, range: FileRange): Promise<FilePart> => {
			ranges.push(range);
			return samplePart(path, range);
		};
		const whole = await readWhole({ read }, "sbx_1", "var/log/syslog");
		expect(whole.byteLength).toBe(samplePart("var/log/syslog", { offset: 0, length: 1 }).size);
		expect(ranges.map((range) => range.offset)).toEqual([0, 1024 * 1024, 2 * 1024 * 1024]);
		expect(Buffer.compare(whole, samplePart("var/log/syslog", { offset: 0, length: whole.byteLength }).bytes)).toBe(0);

		const huge = async (): Promise<FilePart> => ({ bytes: new Uint8Array(8), size: DOWNLOAD_MAX_BYTES + 1 });
		await expect(readWhole({ read: huge }, "sbx_1", "big.iso")).rejects.toThrow(/too big/);

		// An empty file, and a snapshot's that comes whole whatever was asked.
		const empty = async (): Promise<FilePart> => ({ bytes: new Uint8Array(), size: 0 });
		expect((await readWhole({ read: empty }, "sbx_1", "empty")).byteLength).toBe(0);
		const once = async (): Promise<FilePart> => ({ bytes: new Uint8Array(5), size: 5 });
		expect((await readWhole({ read: once }, "ssn_1", "five")).byteLength).toBe(5);
	});

	it("sees a file change under Load more: shrunk, or ended before its size; not grown", () => {
		const part = (length: number, size: number): FilePart => ({ bytes: new Uint8Array(length), size });
		const shown = 256 * 1024;
		expect(changedUnder(shown, 2_000_000, part(shown, 2_000_000))).toBe(false);
		expect(changedUnder(shown, 2_000_000, part(shown, 2_100_000))).toBe(false);
		expect(changedUnder(shown, 2_000_000, part(0, 100_000))).toBe(true);
		expect(changedUnder(shown, 2_000_000, part(1000, 1_999_000))).toBe(true);
		expect(changedUnder(shown, 2_000_000, part(0, 2_000_000))).toBe(true);
	});

	it("fails a download whose file shrinks or ends early under it, rather than saving a stale part", async () => {
		// A ranged backend over a file that's truncated after its first part, as a rotated log is; offsets past its end
		// read nothing, as the hosts' readers do.
		const ranged = (file: { bytes: Uint8Array }, after?: (calls: number) => void) => {
			let calls = 0;
			return async (_id: string, _path: string, range: FileRange): Promise<FilePart> => {
				const start = Math.min(range.offset, file.bytes.byteLength);
				const part = {
					bytes: file.bytes.slice(start, start + range.length),
					size: file.bytes.byteLength,
				};
				calls += 1;
				after?.(calls);
				return part;
			};
		};
		const log = { bytes: new Uint8Array(2_500_000).fill(65) };
		const truncated = ranged(log, (calls) => {
			if (calls === 1) log.bytes = new Uint8Array(128 * 1024).fill(66);
		});
		await expect(readWhole({ read: truncated }, "sbx_1", "app.log")).rejects.toThrow(/changed/);

		// A part that ends before the size it gave, with the size the same.
		let asked = 0;
		const early = async (): Promise<FilePart> => {
			asked += 1;
			return { bytes: asked === 1 ? new Uint8Array(1024 * 1024) : new Uint8Array(), size: 2 * 1024 * 1024 };
		};
		await expect(readWhole({ read: early }, "sbx_1", "short")).rejects.toThrow(/changed/);

		// One that grows as it's read (a log being written) is saved as long as it was at first.
		const growing = { bytes: new Uint8Array(1_500_000) };
		const grows = ranged(growing, (calls) => {
			if (calls === 1) growing.bytes = new Uint8Array(1_600_000);
		});
		expect((await readWhole({ read: grows }, "sbx_1", "app.log")).byteLength).toBe(1_500_000);
	});

	it("reads the parts four at a time, puts together ones that come short and out of order, and stops at a failure", async () => {
		const MB = 1024 * 1024;
		const file = Uint8Array.from({ length: 12 * MB }, (_, at) => (at * 31 + (at >> 13)) % 251);
		let open = 0;
		let most = 0;
		let reads = 0;
		const reading =
			(failsAt?: number) =>
			async (_id: string, _path: string, { offset, length }: FileRange): Promise<FilePart> => {
				open += 1;
				reads += 1;
				most = Math.max(most, open);
				// The earlier of those asked for together come last, and each part but the first comes in two.
				await new Promise((resolve) => setTimeout(resolve, 8 - ((offset / MB) % 4) * 2));
				open -= 1;
				if (offset === failsAt) throw new Error("No answer.");
				const got = offset === 0 ? length : Math.min(length, 600_000);
				return { bytes: file.slice(offset, offset + got), size: file.byteLength };
			};
		const whole = await readWhole({ read: reading() }, "sbx_1", "data.bin");
		expect(Buffer.compare(whole, file)).toBe(0);
		expect(most).toBe(4);

		reads = 0;
		await expect(readWhole({ read: reading(MB) }, "sbx_1", "data.bin")).rejects.toThrow("No answer.");
		await new Promise((resolve) => setTimeout(resolve, 60));
		// The first part, then one or two reads for each of the four on their way, and none after.
		expect(reads).toBeLessThanOrEqual(1 + 4 * 2 + 3);
	});
});

describe("an open file read again", () => {
	const content = (size: number) => new Uint8Array(size).map((_, at) => at % 251);
	const reading = (whole: () => Uint8Array) => ({
		read: async (_id: string, _path: string, { offset, length }: FileRange) => ({
			bytes: whole().subarray(offset, offset + length),
			size: whole().byteLength,
		}),
	});

	it("reads as far as was shown and no further, or all of a shorter file", async () => {
		const file = content(3 * PREVIEW_PART_BYTES);
		const shown = await readStart(
			reading(() => file),
			"sbx",
			"log",
			() => PREVIEW_PART_BYTES + 1,
		);
		expect([shown.bytes.byteLength, shown.size]).toEqual([PREVIEW_PART_BYTES + 1, file.byteLength]);
		expect(shown.bytes).toEqual(file.subarray(0, PREVIEW_PART_BYTES + 1));
		// 4 MiB, the most a preview shows, in 4 reads.
		const long = reading(() => content(5 * 1024 * 1024));
		const read = vi.spyOn(long, "read");
		expect((await readStart(long, "sbx", "log", () => PREVIEW_MAX_BYTES)).bytes.byteLength).toBe(PREVIEW_MAX_BYTES);
		expect(read).toHaveBeenCalledTimes(4);
		const short = await readStart(
			reading(() => content(5)),
			"sbx",
			"log",
			() => PREVIEW_PART_BYTES,
		);
		expect(short).toEqual({ bytes: content(5), size: 5 });
	});

	it("refuses to join parts of a file that shrank between them", async () => {
		let reads = 0;
		const shrinks = reading(() => content(reads++ < 2 ? PREVIEW_MAX_BYTES : 10));
		await expect(readStart(shrinks, "sbx", "log", () => PREVIEW_MAX_BYTES)).rejects.toThrow("changed while");
	});
});

/** What the hook gives for the file that shows. */
let fileShown: ReturnType<typeof useFileReading> | undefined;
function OpenFile({ source, entry }: { source: Parameters<typeof useFileReading>[0]; entry: SnapshotEntry }) {
	fileShown = useFileReading(source, "sbx", entry);
	return null;
}

describe("a preview read again while its next part is on its way", () => {
	// The hook runs in React itself, in a page that needs no more than somewhere to listen for events.
	const listens = { addEventListener: () => {}, removeEventListener: () => {} };
	beforeEach(() => {
		const document = { ...listens, nodeType: 9, activeElement: null };
		vi.stubGlobal("window", { ...listens, document, HTMLIFrameElement: class {} });
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	});
	afterEach(() => vi.unstubAllGlobals());

	const size = 2 * PREVIEW_PART_BYTES;
	/** A file of one letter, whose second part is answered by hand the first time it is asked for. */
	async function open() {
		const file = { letter: "a" };
		let held: { resolve: (part: FilePart) => void; reject: (error: Error) => void } | undefined;
		const part = (length: number) => ({ bytes: new Uint8Array(length).fill(file.letter.charCodeAt(0)), size });
		const source = {
			read: (_id: string, _path: string, { offset, length }: FileRange) =>
				offset === 0 || held !== undefined
					? Promise.resolve(part(length))
					: new Promise<FilePart>((resolve, reject) => {
							held = { resolve, reject };
						}),
		};
		const { document } = window;
		const root = createRoot({ ...listens, nodeType: 1, tagName: "DIV", ownerDocument: document } as unknown as Element);
		const show = (modifiedAt: number) =>
			act(async () =>
				root.render(
					createElement(OpenFile, { source, entry: { ...entry("log", "file"), sizeBytes: size, modifiedAt } }),
				),
			);
		await show(1);
		await act(async () => fileShown?.more());
		return {
			answer: (how: (of: NonNullable<typeof held>) => void) => act(async () => held && how(held)),
			/** Its folder, read again, says that it changed. */
			refresh: async () => {
				file.letter = "b";
				await show(2);
			},
			close: () => act(async () => root.unmount()),
		};
	}
	const shown = () => {
		const reading = fileShown?.reading;
		return reading?.status === "text"
			? {
					of: [...new Set(reading.text)].join(""),
					length: reading.text.length,
					more: reading.more,
					failed: reading.failed,
				}
			: reading?.status;
	};

	it("keeps the newer text whether the part fails or comes, and doesn't say it failed", async () => {
		const late = [
			(of: { reject: (error: Error) => void }) => of.reject(new Error("no answer")),
			(of: { resolve: (part: FilePart) => void }) =>
				of.resolve({ bytes: new Uint8Array(PREVIEW_PART_BYTES).fill(97), size }),
		];
		for (const answer of late) {
			const file = await open();
			await file.refresh();
			const refreshed = { of: "b", length: size, more: "done", failed: undefined };
			expect(shown()).toEqual(refreshed);
			await file.answer(answer);
			expect(shown()).toEqual(refreshed);
			await file.close();
		}
	});

	it("keeps what shows, to try again, where the part that failed is its own", async () => {
		const file = await open();
		const failed = new Error("no answer");
		await file.answer((of) => of.reject(failed));
		expect(shown()).toEqual({ of: "a", length: PREVIEW_PART_BYTES, more: "idle", failed });
		await act(async () => fileShown?.more());
		expect(shown()).toEqual({ of: "a", length: size, more: "done", failed: undefined });
		await file.close();
	});
});
