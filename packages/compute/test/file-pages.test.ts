import { describe, expect, it } from "vitest";
import type { BackendFileList, FilesPage } from "../src/backend.ts";
import { filesPage } from "../src/file-pages.ts";

const bytes = (name: string) => String.fromCharCode(...new TextEncoder().encode(name));

/** A folder on a host: a new one answers the page it is asked for, an older one all of it. */
function folder(...names: string[]) {
	const host = {
		names: new Set(names),
		pages: true,
		asked: [] as (FilesPage | undefined)[],
		list: async (page?: FilesPage): Promise<BackendFileList> => {
			host.asked.push(page);
			const entries = [...host.names]
				.sort((a, b) => (bytes(a) < bytes(b) ? -1 : 1))
				.map((name) => ({ name, path: `/x/${name}`, kind: "file" as const, size: 0 }));
			if (!host.pages || page === undefined) return { entries };
			const rest = entries.filter(({ name }) => bytes(name) > atob(page.after ?? ""));
			const last = rest[page.limit - 1];
			return {
				entries: rest.slice(0, page.limit),
				paged: true,
				...(last === undefined || rest.length <= page.limit ? {} : { next: btoa(bytes(last.name)) }),
			};
		},
	};
	return host;
}

const namesOf = ({ entries }: Awaited<ReturnType<typeof filesPage>>) => entries.map(({ name }) => name);

describe("a folder's pages", () => {
	// Which of the two reads each page: a host may be updated, or a sandbox moved, between any two.
	it.each([
		[true, true],
		[false, false],
		[false, true],
		[true, false],
	])("go on by name while files come and go (host pages: %s, then %s)", async (first, then) => {
		// In UTF-16's order the last two would be the other way round.
		const host = folder("B", "a", "b", "c>>>", "d", "\uff5e", "\u{1f600}");
		host.pages = first;
		const one = await filesPage({ limit: 3 }, host.list);
		expect(namesOf(one)).toEqual(["B", "a", "b"]);

		host.pages = then;
		host.names.delete("b");
		host.names.add("A").add("bb");
		const two = await filesPage({ limit: 2, cursor: one.nextCursor }, host.list);
		expect(namesOf(two)).toEqual(["bb", "c>>>"]);
		// As it is in a query.
		expect(two.nextCursor).toMatch(/^[\w.-]+$/);
		const three = await filesPage({ limit: 2, cursor: two.nextCursor }, host.list);
		expect(namesOf(three)).toEqual(["d", "\uff5e"]);
		const four = await filesPage({ limit: 1, cursor: three.nextCursor }, host.list);
		expect(namesOf(four)).toEqual(["\u{1f600}"]);
		expect(four.nextCursor).toBeUndefined();
	});

	it("go on from a cursor that is an offset, as cursors were, by name from there", async () => {
		const host = folder("a", "b", "c", "d", "e");
		const page = await filesPage({ limit: 2, cursor: btoa("2") }, host.list);
		expect(namesOf(page)).toEqual(["c", "d"]);
		expect(host.asked).toEqual([undefined]);
		expect(namesOf(await filesPage({ limit: 2, cursor: page.nextCursor }, host.list))).toEqual(["e"]);
	});

	// As kantel asks for what is at one path (`cursorAt` in apps/cli's transfer.go), for as long as its versions are used.
	it("start at one name, whatever host lists it, for a cursor of the last name there could be before it", async () => {
		const host = folder("a", "b", "b!", "bb", "\uff5e");
		const at = (name: string) => {
			const before = new Uint8Array(255).fill(0xff);
			before.set(new TextEncoder().encode(name));
			const last = new TextEncoder().encode(name).length - 1;
			before[last] = (before[last] ?? 0) - 1;
			return `n.${Buffer.from(before).toString("base64url")}`;
		};
		for (const pages of [true, false]) {
			host.pages = pages;
			for (const name of host.names)
				expect(namesOf(await filesPage({ limit: 1, cursor: at(name) }, host.list))).toEqual([name]);
			expect(namesOf(await filesPage({ limit: 1, cursor: at("ba") }, host.list))).toEqual(["bb"]);
		}
	});

	it("never end between files whose names read alike, as those that aren't UTF-8 do from an older host", async () => {
		const entries = ["a", "\ufffd", "\ufffd", "\ufffd", "\uffff"].map((name, size) => {
			return { name, path: `/x/${name}`, kind: "file" as const, size };
		});
		const sizes: number[][] = [];
		let cursor: string | undefined;
		do {
			const page = await filesPage({ limit: 2, ...(cursor === undefined ? {} : { cursor }) }, async () => ({
				entries,
			}));
			sizes.push(page.entries.map(({ size }) => size));
			cursor = page.nextCursor;
		} while (cursor !== undefined && sizes.length < 9);
		expect(sizes).toEqual([[0, 1, 2, 3], [4]]);
	});

	it.each(["n.*", "nonsense"])("refuse a cursor that isn't one (%s)", async (cursor) => {
		await expect(filesPage({ cursor }, folder("a").list)).rejects.toMatchObject({ code: "invalid" });
	});
});
