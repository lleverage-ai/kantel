import type { SandboxBackend } from "@kantel/compute";
import { createHostBackend } from "@kantel/hosts/backend";
import { FILE_STREAM_WINDOW_BYTES, HOST_FEATURES } from "@kantel/hosts/protocol";
import { createMemoryRelayStore } from "@kantel/hosts/relay-store";
import { createHostsService, type HostsService } from "@kantel/hosts/service";
import { createMemoryHostStore } from "@kantel/hosts/store";
import { createTunnelTickets } from "@kantel/hosts/tunnel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeHost, facts } from "../../../packages/hosts/test/fake-host.ts";
import { HeldPlane } from "../../../packages/hosts/test/held.ts";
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

const services: HostsService[] = [];
afterEach(() => {
	for (const service of services.splice(0)) service.close();
});

/** Uploads to a real host's backend, its link held by the stack object or by an object of the host's own. */
async function uploads(link: "here" | "in an object of its own", idleMs: number) {
	const plane = link === "here" ? undefined : new HeldPlane();
	const service = createHostsService({
		store: createMemoryHostStore(),
		publicUrl: "https://kantel.test",
		log: () => undefined,
		...(plane === undefined ? {} : { hub: plane.hub }),
	});
	services.push(service);
	const token = await service.createJoinToken({ name: "box" });
	const { hostId } = await service.register({ token: token.token, facts: facts() });
	const host = new FakeHost((plane?.front ?? service) as HostsService, hostId, [HOST_FEATURES.fileStreams]);
	host.connect();
	await vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(true));
	await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx" });
	const backend = createHostBackend({
		hosts: service,
		publicUrl: "https://kantel.test",
		tickets: createTunnelTickets(createMemoryRelayStore()),
	});
	const bounded = boundedFileStreams(backend, async () => "acc", idleMs);
	const chunk = new Uint8Array(256 * 1024);
	return {
		host,
		plane,
		upload(bytes: number) {
			let left = bytes;
			const body = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						if (left <= 0) return controller.close();
						left -= chunk.byteLength;
						controller.enqueue(chunk);
					},
				},
				{ highWaterMark: 0 },
			);
			if (bounded.writeFileStream === undefined) throw new Error("It streams no files");
			return bounded.writeFileStream("sbx", "/f", body);
		},
	};
}

describe.each(["here", "in an object of its own"] as const)("uploads to a host whose link is held %s", (link) => {
	const large = 3 * FILE_STREAM_WINDOW_BYTES;

	/** As many uploads at once as there are places: how many had one and were ended for not moving. */
	const stalled = async ({ upload }: Awaited<ReturnType<typeof uploads>>, bytes: number) => {
		const all = await Promise.allSettled(Array.from({ length: FILE_STREAMS }, () => upload(bytes)));
		const why = all.map((each) => (each.status === "rejected" ? each.reason : each.value));
		const refused = why.filter((each) => each.code === "exhausted").length;
		const ended = why.filter(
			(each) => each.code === "unavailable" && each.message === "The file stopped moving",
		).length;
		expect(ended).toBeGreaterThan(0);
		expect(ended + refused).toBe(FILE_STREAMS);
		return ended;
	};

	it("are ended, the host told and their places free again, once the sandbox takes no more of them", async () => {
		const to = await uploads(link, 300);
		to.host.holdAcks = true;
		const ended = await stalled(to, large);
		await vi.waitFor(() => expect(to.host.aborted).toHaveLength(ended));
		expect(to.host.writes.size).toBe(0);
		expect(await stalled(to, large)).toBe(ended);
		to.host.holdAcks = false;
		expect(await to.upload(large)).toEqual({ size: large });
	});

	it("are ended the same when the host has all of them and never says so", async () => {
		const to = await uploads(link, 300);
		to.host.holdWriteEnds = true;
		const ended = await stalled(to, 1);
		await vi.waitFor(() => expect(to.host.aborted).toHaveLength(ended));
		expect(await stalled(to, 1)).toBe(ended);
		to.host.holdWriteEnds = false;
		expect(await to.upload(1)).toEqual({ size: 256 * 1024 });
		await vi.waitFor(() => expect(to.host.aborted).toHaveLength(2 * ended));
	});
});

it("an upload is ended though the object holding its host's link has stopped answering", async () => {
	const { host, plane, upload } = await uploads("in an object of its own", 300);
	host.holdAcks = true;
	const uploading = upload(3 * FILE_STREAM_WINDOW_BYTES);
	uploading.catch(() => undefined);
	await vi.waitFor(() => expect(host.writes.size).toBe(1));
	for (const session of plane?.sessions ?? []) session.stalled = true;
	await expect(uploading).rejects.toMatchObject({ code: "unavailable", message: "The file stopped moving" });
});
