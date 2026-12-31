import type { SandboxBackend } from "@kantel/compute";
import { describe, expect, it } from "vitest";
import { boundedFileStreams, FILE_STREAMS } from "../src/file-streams.ts";

/** Files that never end, one byte at a time, and writes that read all they are given. Sandboxes are `<account>/<n>`. */
function setup(idleMs?: number) {
	const cancelled: string[] = [];
	const backend = {
		readFileStream: async (sandboxId: string, path: string) => {
			if (path === "/missing") throw new Error("no such file");
			return {
				body: new ReadableStream<Uint8Array>(
					{ pull: (controller) => controller.enqueue(new Uint8Array(1)), cancel: () => void cancelled.push(sandboxId) },
					{ highWaterMark: 0 },
				),
			};
		},
		writeFileStream: async (_sandboxId: string, _path: string, body: ReadableStream<Uint8Array>) => ({
			size: (await new Response(body).arrayBuffer()).byteLength,
		}),
	} as unknown as SandboxBackend;
	const bounded = boundedFileStreams(backend, async (sandboxId) => sandboxId.split("/")[0] ?? "", idleMs);
	const read = async (sandboxId: string, path = "/f") => {
		if (bounded.readFileStream === undefined) throw new Error("It streams no files");
		return (await bounded.readFileStream(sandboxId, path)).body;
	};
	const write = async (sandboxId: string, body: ReadableStream<Uint8Array>) => {
		if (bounded.writeFileStream === undefined) throw new Error("It streams no files");
		return bounded.writeFileStream(sandboxId, "/f", body);
	};
	return { read, write, cancelled };
}

const exhausted = { code: "exhausted" };

describe("files streamed through the stack object", () => {
	it("are so many at once, one account never all of them, each place free again once its stream is over", async () => {
		const { read, write } = await setup();
		const mine: ReadableStream<Uint8Array>[] = [];
		await expect(
			(async () => {
				for (;;) mine.push(await read("a/1"));
			})(),
		).rejects.toMatchObject(exhausted);
		expect(mine.length).toBeGreaterThan(1);
		expect(mine.length).toBeLessThan(FILE_STREAMS);
		// Another account still has one, for a write as for a read, and a file that can't be read keeps none.
		for (let round = 0; round < FILE_STREAMS; round += 1) {
			await expect(read("b/1", "/missing")).rejects.toThrow("no such file");
			expect(await write("b/1", new Response("up").body as ReadableStream<Uint8Array>)).toEqual({ size: 2 });
		}
		await mine[0]?.cancel();
		await read("a/2");
		await expect(read("a/2")).rejects.toMatchObject(exhausted);
	});

	it("are ended once nobody has moved one for a while, in either direction", async () => {
		const { read, write, cancelled } = await setup(100);
		const reader = (await read("a/1")).getReader();
		for (let step = 0; step < 4; step += 1) {
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect((await reader.read()).value?.byteLength).toBe(1);
		}
		expect(cancelled).toEqual([]);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(cancelled).toEqual(["a/1"]);
		await expect(reader.read()).rejects.toMatchObject({ code: "unavailable" });
		await expect(write("a/1", new ReadableStream())).rejects.toMatchObject({ code: "unavailable" });
	});
});
