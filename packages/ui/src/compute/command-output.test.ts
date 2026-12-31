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
import type { CommandOutputSource, SandboxCommand } from "./compute-model.ts";
import { broughtUpToDate, newerThan, withRead } from "./sandbox-logs.tsx";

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
		expect(newerThan(read)).toEqual({ since: 3, also: ["b", "a"] });
		expect(newerThan([])).toBeUndefined();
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

	it("keeps an end it has seen when an answer from before it comes late", () => {
		const ended = withRead(withRead(new Map(), [command("d", 4, "running")]), [command("d", 4, "exited")]);
		expect(withRead(ended, [command("d", 4, "running"), command("e", 5, "running")])).toEqual(
			new Map([
				["d", command("d", 4, "exited")],
				["e", command("e", 5, "running")],
			]),
		);
		// One still running has its newest output.
		const later = { ...command("e", 5, "running"), stdout: "more" };
		expect(withRead(new Map([["e", command("e", 5, "running")]]), [later]).get("e")).toEqual(later);
	});
});
