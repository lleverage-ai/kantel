import { describe, expect, it, vi } from "vitest";
import {
	followOutput,
	joined,
	lastPage,
	OUTPUT_PAGE,
	type OutputPages,
	pageAfter,
	pageBefore,
	pageOf,
} from "./command-output.ts";
import type { CommandOutputSource, HistoryPage, SandboxCommand } from "./compute-model.ts";
import {
	broughtUpToDate,
	endedByLoss,
	newerThan,
	readAfter,
	readSettled,
	withRead,
} from "./sandboxes/sandbox-logs.tsx";

const bytesOf = (text: string) => new TextEncoder().encode(text);
const never = new AbortController().signal;

/** A command whose stdout is `text` now, and which ends once `end` is set. */
function printing(text: string) {
	const state = { text, ended: false, reads: [] as number[] };
	const part = (stream: string, offset: number, length: number) => {
		const bytes = bytesOf(stream === "stdout" ? state.text : "");
		const from = Math.min(offset, bytes.length);
		return { bytes: bytes.slice(from, from + length), offset: from, size: bytes.length, truncated: false };
	};
	const source: CommandOutputSource = {
		read: async (_id, _command, stream, { offset, length }) => {
			const read = part(stream, offset, length);
			state.reads.push(read.bytes.length);
			return read;
		},
		follow: async (_id, _command, from) => ({
			end: state.ended ? { state: "exited", exitCode: 0, durationMs: 5 } : { state: "running" },
			stdout: part("stdout", from.stdout, 1024 * 1024),
		}),
	};
	return { state, source };
}

describe("a command's output, a page at a time", () => {
	it("starts at its end and goes back and on again without losing or repeating a character", async () => {
		// Three bytes each, so no page's edge falls between two of them.
		const text = Array.from({ length: 60_000 }, (_, at) => "漢字語"[at % 3]).join("");
		const { source, state } = printing(text);
		const read = (stream: "stdout" | "stderr", range: { offset: number; length: number }) =>
			source.read("sbx", "cmd", stream, range, never);
		const pages = [await lastPage(read, "stdout")];
		while (pages[0]!.from > 0) pages.unshift(await pageBefore(read, "stdout", pages[0]!.from));
		expect(pages.map((page) => page.text).join("")).toBe(text);
		expect(Math.max(...state.reads)).toBeLessThanOrEqual(OUTPUT_PAGE);
		let on = pages[0]!;
		let again = on.text;
		while (on.to < on.size) {
			on = await pageAfter(read, "stdout", on.to);
			again += on.text;
		}
		expect(again).toBe(text);
		expect((await lastPage(read, "stderr")).text).toBe("");
	});

	it("leaves the start of a character for when the rest of it has come", () => {
		const [head, rest] = [bytesOf("ok 😀").slice(0, 5), bytesOf("ok 😀").slice(3)];
		const page = pageOf({ bytes: head, offset: 0, size: 5, truncated: false });
		expect([page.text, page.to]).toEqual(["ok ", 3]);
		const more = joined(page, pageOf({ bytes: rest, offset: 3, size: 7, truncated: false }));
		expect(more).toMatchObject({ text: "ok 😀", from: 0, to: 7 });
	});
});

describe("following a running command", () => {
	it("shows what comes, keeps one page of it, goes to the end when far behind, and says how it ended", async () => {
		const { state, source } = printing("start\n");
		const seen: OutputPages[] = [];
		const more = ["and more\n", "x".repeat(3 * OUTPUT_PAGE + 1024 * 1024), "the end\n"];
		const ended = await followOutput(
			source,
			"sbx",
			"cmd",
			(pages) => {
				seen.push(pages);
				const next = more.shift();
				if (next === undefined) state.ended = true;
				else state.text += next;
			},
			never,
		);
		expect(seen.map(({ stdout }) => stdout?.text.slice(0, 20))).toEqual([
			"start\n",
			"start\nand more\n",
			"x".repeat(20),
			"x".repeat(20),
		]);
		expect(Math.max(...seen.map(({ stdout }) => stdout?.text.length ?? 0))).toBe(OUTPUT_PAGE);
		expect(ended?.end).toEqual({ state: "exited", exitCode: 0, durationMs: 5 });
		expect(ended?.pages.stdout?.text.endsWith("xthe end\n")).toBe(true);
	});

	it("says whether it has the whole of what was printed, as an end that lacks a stream, or some of it, hasn't", async () => {
		const endOf = async (last: (from: number) => Partial<Awaited<ReturnType<CommandOutputSource["follow"]>>>) => {
			const { source } = printing("start\n");
			const follow: CommandOutputSource["follow"] = async (_id, _command, from) => ({
				end: { state: "exited", exitCode: 0 },
				...last(from.stdout),
			});
			return followOutput({ ...source, follow }, "sbx", "cmd", () => {}, never);
		};
		const part = (text: string, offset: number, size = offset + text.length) => ({
			...{ bytes: bytesOf(text), offset, size, truncated: false },
		});
		const both = await endOf((at) => ({ stdout: part("end\n", at), stderr: part("", 0) }));
		expect(both).toMatchObject({ whole: true, pages: { stdout: { text: "start\nend\n" } } });
		// Its last read of stdout failed, or of both; what was read before is kept, and isn't all of it.
		const lost = await endOf(() => ({ stderr: part("", 0) }));
		expect(lost).toMatchObject({ whole: false, pages: { stdout: { text: "start\n" } } });
		expect(await endOf(() => ({}))).toMatchObject({ whole: false });
		// More of it than an answer carries.
		const short = await endOf((at) => ({ stdout: part("en", at, 5_000), stderr: part("", 0) }));
		expect(short).toMatchObject({ whole: false });
	});

	it("opens with both streams' ends at once, a read of each, and falls back to two of a gateway that reads by range alone", async () => {
		const text = "x".repeat(3 * OUTPUT_PAGE);
		for (const knowsLast of [true, false]) {
			const { source } = printing(text);
			const asked: string[] = [];
			let atOnce = 0;
			let most = 0;
			const read: CommandOutputSource["read"] = async (id, command, stream, { last, ...range }, signal) => {
				asked.push(stream);
				most = Math.max(most, ++atOnce);
				await Promise.resolve();
				atOnce--;
				const whole = stream === "stdout" ? text.length : 0;
				const from = knowsLast && last !== undefined ? Math.max(0, whole - last) : range.offset;
				return source.read(id, command, stream, { ...range, offset: from }, signal);
			};
			const letGo = new AbortController();
			let opened: OutputPages = {};
			const shown = (pages: OutputPages) => {
				opened = pages;
				letGo.abort();
			};
			await followOutput({ ...source, read }, "sbx", "cmd", shown, letGo.signal);
			expect(opened.stdout).toMatchObject({ from: 2 * OUTPUT_PAGE, to: text.length, size: text.length });
			expect(opened.stderr).toMatchObject({ text: "", size: 0 });
			expect(asked.sort()).toEqual(["stderr", "stdout", ...(knowsLast ? [] : ["stdout"])]);
			expect(most).toBe(2);
		}
	});

	it("stops when it is let go, asks again after no answer, and gives a refusal up", async () => {
		vi.useFakeTimers();
		try {
			const { source } = printing("hi");
			const letGo = new AbortController();
			let asked = 0;
			const failing: CommandOutputSource = {
				...source,
				follow: async (...args) => {
					asked += 1;
					if (asked === 1) throw Object.assign(new Error("busy"), { status: 429 });
					letGo.abort();
					return source.follow(...args);
				},
			};
			const following = followOutput(failing, "sbx", "cmd", () => {}, letGo.signal);
			await vi.advanceTimersByTimeAsync(4_000);
			expect(asked).toBe(1);
			await vi.advanceTimersByTimeAsync(2_000);
			expect(await following).toBeUndefined();
			expect(asked).toBe(2);
			const refused = { ...source, follow: () => Promise.reject(Object.assign(new Error("gone"), { status: 404 })) };
			await expect(followOutput(refused, "sbx", "cmd", () => {}, never)).rejects.toThrow("gone");
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("a sandbox's commands brought up to date", () => {
	const command = (id: string, startedAt: number, state: SandboxCommand["state"]): SandboxCommand => ({
		...{ id, startedAt, state, command: id, by: "", stdout: "", stderr: "", outputCut: false },
	});

	it("asks for those after the newest and those still running, and never takes an end back", () => {
		const read = [command("c", 3, "exited"), command("b", 2, "running"), command("a", 1, "running")];
		expect(newerThan(read)).toEqual({ since: 3, also: ["b", "a"], except: ["c"] });
		// Of those that started as the newest did, only what has ended needn't come again.
		const together = [command("e", 3, "killed"), command("d", 3, "running"), ...read];
		expect(newerThan(together)).toEqual({ since: 3, also: ["d", "b", "a"], except: ["e", "c"] });
		expect(newerThan([])).toBeUndefined();
		// One run from here says nothing of what else had started by then, until a read has it.
		const mine = [command("z", 9, "exited"), ...read];
		expect(newerThan(mine, new Set(["z"]))).toEqual({ since: 3, also: ["b", "a"], except: ["c"] });
		expect(newerThan(mine)).toEqual({ since: 9, also: ["b", "a"], except: ["z"] });
		expect(newerThan([command("z", 9, "running")], new Set(["z"]))).toBeUndefined();
		const now = broughtUpToDate(
			read,
			new Map(
				[command("d", 4, "running"), command("b", 2, "exited"), command("c", 3, "running")].map((each) => [
					each.id,
					each,
				]),
			),
		);
		expect(now.map(({ id, state }) => [id, state])).toEqual([
			["d", "running"],
			["c", "exited"],
			["b", "exited"],
			["a", "running"],
		]);
	});

	it("lets go of what the whole read again has replaced, and not of what came while it was read", () => {
		const old = withRead(new Map(), [command("d", 4, "running"), command("e", 5, "running")]);
		// The end of one came as the whole, asked for before it, was on its way with it still running.
		const now = withRead(old, [command("d", 4, "exited"), command("f", 6, "running")]);
		const kept = readAfter(now, old);
		expect([...kept.keys()]).toEqual(["d", "f"]);
		expect(
			broughtUpToDate([command("e", 5, "running"), command("d", 4, "running")], kept).map(({ id, state }) => [
				id,
				state,
			]),
		).toEqual([
			["f", "running"],
			["e", "running"],
			["d", "exited"],
		]);
	});

	it("keeps an end it has seen when an answer from before it comes late", () => {
		const ended = withRead(withRead(new Map(), [command("d", 4, "running")]), [command("d", 4, "exited")]);
		expect(withRead(ended, [command("d", 4, "running"), command("e", 5, "running")])).toEqual(
			new Map([
				["d", command("d", 4, "exited")],
				["e", command("e", 5, "running")],
			]),
		);
		// Nor does what a list says of it later take the place of the output its follower had to the end.
		const followed = { ...command("d", 4, "exited"), stdout: "all of it" };
		expect(withRead(new Map([["d", followed]]), [command("d", 4, "exited")]).get("d")).toEqual(followed);
		// One still running has its newest output.
		const later = { ...command("e", 5, "running"), stdout: "more" };
		expect(withRead(new Map([["e", command("e", 5, "running")]]), [later]).get("e")).toEqual(later);
	});

	it("asks again for one that was killed and may still run, and has from it only whether it does", () => {
		const may = { ...command("k", 5, "killed"), mayBeRunning: true as const, stdout: "to the end" };
		expect(newerThan([may, command("c", 5, "exited")])).toEqual({ since: 5, also: ["k"], except: ["c"] });
		const told = { ...command("k", 5, "killed"), stdout: "older" };
		const kept = { ...told, stdout: "to the end" };
		// Its follower's output stays, whichever of the two had it.
		expect(withRead(new Map([["k", may]]), [told]).get("k")).toEqual(kept);
		expect(broughtUpToDate([may], new Map([["k", told]]))).toEqual([kept]);
		// An answer from before it was told, or stopped, takes nothing back.
		expect(withRead(new Map([["k", kept]]), [may]).get("k")).toEqual(kept);
		expect(withRead(new Map([["k", may]]), [command("k", 5, "running")]).get("k")).toEqual(may);
	});

	it("shows none running in a sandbox that was lost, however long ago it was read, and leaves how the rest ended", () => {
		const read = [command("a", 2, "running"), command("b", 1, "exited")];
		expect(endedByLoss(read)).toEqual([{ ...read[0], state: "killed" }, read[1]]);
	});

	it("reads how each of a lost sandbox's commands ended, however many there are and however few a page holds", async () => {
		const held = Array.from({ length: 120 }, (_, at) =>
			command(`c${at}`, 200 - at, at % 2 === 0 ? "running" : "exited"),
		);
		const asked: number[] = [];
		const pages = (ids: readonly string[]): HistoryPage<SandboxCommand> => ({
			items: ids.slice(0, 7).map((id) => command(id, 1, "exited")),
			...(ids.length <= 7 ? {} : { more: async () => pages(ids.slice(7)) }),
		});
		let since: ReadonlyMap<string, SandboxCommand> = new Map();
		const history = async (_: string, newer?: { readonly also: readonly string[] }) => {
			asked.push(newer?.also.length ?? 0);
			return pages(newer?.also ?? []);
		};
		await readSettled({ history }, "sbx_1", held, (items) => {
			since = withRead(since, items);
		});
		expect(asked).toEqual([50, 10]);
		expect(broughtUpToDate(held, since).filter(({ state }) => state !== "exited")).toEqual([]);
	});
});
