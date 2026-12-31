// A file's transfer on any deployment: ended once nobody moves it or its caller has gone, however its host's link is
// held, never while it moves, and its place given back.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import { FILE_STREAM_WINDOW_BYTES, HOST_FEATURES } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService, type HostsService } from "../src/service.ts";
import { createMemoryHostStore } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { FakeHost, facts } from "./fake-host.ts";
import { HeldPlane } from "./held.ts";

const IDLE_MS = 400;
const LARGE = 3 * FILE_STREAM_WINDOW_BYTES;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const services: HostsService[] = [];
afterEach(() => {
	for (const service of services.splice(0)) service.close();
});

type Link = "here" | "in an object of its own";

async function setup(link: Link) {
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
	const places = { held: 0 };
	const backend = createHostBackend({
		hosts: service,
		publicUrl: "https://kantel.test",
		tickets: createTunnelTickets(createMemoryRelayStore()),
		files: {
			idleMs: IDLE_MS,
			place: async () => {
				places.held += 1;
				return () => {
					places.held -= 1;
				};
			},
		},
	});
	const { readFileStream, writeFileStream } = backend;
	if (readFileStream === undefined || writeFileStream === undefined) throw new Error("It streams no files");
	const chunk = new Uint8Array(256 * 1024);
	return {
		host,
		plane,
		places,
		read: (path: string) => readFileStream("sbx", path),
		upload(bytes: number, signal?: AbortSignal) {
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
			return writeFileStream("sbx", "/f", body, undefined, signal);
		},
	};
}

const stopped = { code: "unavailable", message: "The file stopped moving" };

describe.each(["here", "in an object of its own"] as const)("a file's transfer over a link held %s", (link) => {
	it("is ended, its host told, once the sandbox takes no more of an upload or never says it has all of it", async () => {
		const { host, places, upload } = await setup(link);
		host.holdAcks = true;
		await expect(upload(LARGE)).rejects.toMatchObject(stopped);
		host.holdAcks = false;
		host.holdWriteEnds = true;
		await expect(upload(1)).rejects.toMatchObject(stopped);
		await vi.waitFor(() => expect(host.aborted).toHaveLength(2));
		expect(places.held).toBe(0);
		host.holdWriteEnds = false;
		host.writes.clear();
		expect(await upload(LARGE)).toEqual({ size: LARGE });
		expect(host.aborted).toHaveLength(2);
	});

	it("goes on for as long as the sandbox takes some of an upload, its last window too", async () => {
		const { host, upload } = await setup(link);
		host.holdAcks = true;
		host.holdWriteEnds = true;
		const began = Date.now();
		const uploading = upload(FILE_STREAM_WINDOW_BYTES);
		uploading.catch(() => undefined);
		await vi.waitFor(() => expect(host.writes.size).toBe(1));
		const [stream = 0] = host.writes.keys();
		const step = 512 * 1024;
		for (let acked = step; acked <= FILE_STREAM_WINDOW_BYTES; acked += step) {
			await pause(IDLE_MS / 2);
			host.send({ type: "stream.ack", stream, acked });
		}
		host.send({ type: "stream.close", stream, reason: `ok ${FILE_STREAM_WINDOW_BYTES}` });
		expect(await uploading).toEqual({ size: FILE_STREAM_WINDOW_BYTES });
		expect(Date.now() - began).toBeGreaterThan(3 * IDLE_MS);
	});

	it("is ended once whoever asked for an upload has gone, though its host takes none of it", async () => {
		const { host, places, upload } = await setup(link);
		host.holdAcks = true;
		const caller = new AbortController();
		const uploading = upload(LARGE, caller.signal);
		uploading.catch(() => undefined);
		await vi.waitFor(() => expect(host.writes.size).toBe(1));
		caller.abort();
		await expect(uploading).rejects.toMatchObject({ code: "aborted" });
		await vi.waitFor(() => expect(host.aborted).toHaveLength(1));
		expect(places.held).toBe(0);
	});

	it("goes on for as long as a download's reader takes some of it, and is ended once it takes none", async () => {
		const { host, places, read } = await setup(link);
		host.files.set("/f", new Uint8Array(LARGE));
		// One frame outlasts the limit at this reader's pace.
		host.chunkBytes = 1024 * 1024;
		const reader = (await read("/f")).body.getReader();
		for (let step = 0; step < 6; step += 1) {
			await pause(IDLE_MS / 2);
			expect((await reader.read()).done).toBe(false);
		}
		expect(places.held).toBe(1);
		await vi.waitFor(() => expect(host.aborted).toHaveLength(1), { timeout: 5 * IDLE_MS });
		expect(places.held).toBe(0);
		await expect(reader.read()).rejects.toMatchObject(stopped);
		await expect(read("/none")).rejects.toMatchObject({ code: "not_found" });
		expect(places.held).toBe(0);
	});
});

it("an upload is ended though the object holding its host's link has stopped answering", async () => {
	const { host, plane, upload } = await setup("in an object of its own");
	host.holdAcks = true;
	const uploading = upload(LARGE);
	uploading.catch(() => undefined);
	await vi.waitFor(() => expect(host.writes.size).toBe(1));
	for (const session of plane?.sessions ?? []) session.stalled = true;
	await expect(uploading).rejects.toMatchObject(stopped);
});
