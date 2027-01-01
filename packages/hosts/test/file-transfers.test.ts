// A file's transfer on any deployment: ended once nobody moves it or its caller has gone, however its host's link is
// held, never while it moves, and its place given back.
import { KantelError } from "@kantel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import type { BackendCallOptions, BackendCalls } from "../src/backend-calls.ts";
import { createBackendFiles } from "../src/backend-files.ts";
import { FILE_STREAM_WINDOW_BYTES, HOST_FEATURES, HostMethods } from "../src/protocol.ts";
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
	const host = new FakeHost((plane?.front ?? service) as HostsService, hostId, [
		HOST_FEATURES.fileStreams,
		HOST_FEATURES.fileParts,
	]);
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
	const { fileStreams, fileParts } = backend;
	const chunk = new Uint8Array(256 * 1024);
	return {
		host,
		plane,
		places,
		read: (path: string) => fileStreams.read("sbx", path),
		write: (body: ReadableStream<Uint8Array>) => fileStreams.write("sbx", "/f", body),
		part: (body: ReadableStream<Uint8Array>, signal?: AbortSignal) =>
			fileParts.write("sbx", "/f", "upload-1", 0, body, signal),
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
			return fileStreams.write("sbx", "/f", body, undefined, signal);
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

	it("goes on while the sandbox takes what an upload has sent, though its sender has paused, and no longer", async () => {
		const { host, write } = await setup(link);
		host.holdAcks = true;
		const paused = async () => {
			let end: () => void = () => undefined;
			const uploading = write(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array(4 * 1024 * 1024));
						end = () => controller.close();
					},
				}),
			);
			uploading.catch(() => undefined);
			await vi.waitFor(() => expect([...host.writes.values()].at(-1)?.chunks).toHaveLength(1));
			const stream = [...host.writes.keys()].at(-1) ?? 0;
			return { uploading, stream, end };
		};
		const taking = await paused();
		for (let step = 1; step <= 8; step += 1) {
			await pause(IDLE_MS / 2);
			host.send({ type: "stream.ack", stream: taking.stream, acked: step * 512 * 1024 });
		}
		taking.end();
		expect(await taking.uploading).toEqual({ size: 4 * 1024 * 1024 });

		// The same said again is nothing more taken.
		const stuck = await paused();
		const again = setInterval(() => host.send({ type: "stream.ack", stream: stuck.stream, acked: 1 }), IDLE_MS / 4);
		await expect(stuck.uploading.finally(() => clearInterval(again))).rejects.toMatchObject(stopped);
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

	it("is ended once a part's sender stops or has gone, and not while it sends", async () => {
		const { host, places, part } = await setup(link);
		const sends = (chunks: number, then: "ends" | "stops") => {
			let left = chunks;
			return new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						if (left === 0) return then === "ends" ? controller.close() : new Promise<void>(() => undefined);
						left -= 1;
						await pause(IDLE_MS / 2);
						controller.enqueue(new Uint8Array(1024 * 1024));
					},
				},
				{ highWaterMark: 0 },
			);
		};
		expect(await part(sends(5, "ends"))).toEqual({ size: 5 * 1024 * 1024 });
		expect(host.parts).toHaveLength(3);
		await expect(part(sends(1, "stops"))).rejects.toMatchObject(stopped);
		const sender = new AbortController();
		const sending = part(sends(1, "stops"), sender.signal);
		sending.catch(() => undefined);
		await vi.waitFor(() => expect(places.held).toBe(1));
		sender.abort();
		await expect(sending).rejects.toMatchObject({ code: "aborted" });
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

it("a download in parts is of one file: whole if it stays, failed if another takes its place, of its size or not", async () => {
	const { host, read } = await setup("here");
	// As where its host's link is another replica's.
	host.refuse = (method) => (method === HostMethods.fileOpen ? { code: "unsupported", message: "no" } : undefined);
	// Longer than what is read ahead of its reader.
	const file = (byte: number, size = 5 * 1024 * 1024) => new Uint8Array(size).fill(byte);
	const download = async (meanwhile: () => void) => {
		host.files.set("/f", file(1));
		host.revision = "one";
		const reader = (await read("/f")).body.getReader();
		const seen = new Set((await reader.read()).value);
		meanwhile();
		for (let next = await reader.read(); !next.done; next = await reader.read())
			for (const byte of next.value) seen.add(byte);
		return [...seen];
	};
	expect(await download(() => undefined)).toEqual([1]);
	for (const size of [5, 2]) {
		await expect(
			download(() => {
				host.files.set("/f", file(2, size * 1024 * 1024));
				host.revision = "two";
			}),
		).rejects.toMatchObject({ code: "conflict" });
	}
	// An older guest agent says no revision, so two files of a size can't be told apart: only one that comes whole in the
	// first part is read.
	host.revision = undefined;
	await expect(read("/f")).rejects.toMatchObject({ code: "not_supported" });
	for (const size of [0, 1024 * 1024]) {
		host.files.set("/f", file(1, size));
		expect((await new Response((await read("/f")).body).arrayBuffer()).byteLength).toBe(size);
	}
});

it("a download in parts reads a few ahead of its reader and no more, in order however they are answered", async () => {
	const MIB = 1024 * 1024;
	const file = new Uint8Array(6 * MIB + 5).map((_, at) => Math.floor(at / 1000) % 251);
	const asked: number[] = [];
	let short = 0;
	const { fileStreams } = createBackendFiles({
		hosts: {
			sandboxes: { openFile: () => Promise.reject(new KantelError("not_supported", "Another replica holds it")) },
		} as unknown as HostsService,
		now: Date.now,
		calls: {
			tierOf: async () => ({ tier: "microvm", hostId: "host_1" }),
			featuresOf: async () => [HOST_FEATURES.fileStreams],
			call: async (_sandboxId: string, _method: string, { offset, length }: { offset: number; length: number }) => {
				asked.push(offset);
				// The later of those under way is answered first.
				await pause(asked.length % 2 === 0 ? 20 : 1);
				const data = file.subarray(offset, offset + length - short);
				return { data: Buffer.from(data).toString("base64"), fileSize: file.byteLength, revision: "one" };
			},
		} as unknown as BackendCalls,
	});
	const reader = (await fileStreams.read("sbx", "/f")).body.getReader();
	await reader.read();
	await pause(60);
	expect(asked).toEqual([0, MIB, 2 * MIB]);
	await reader.cancel();
	for (short of [0, 1000]) {
		const read = await new Response((await fileStreams.read("sbx", "/f")).body).arrayBuffer();
		expect(Buffer.compare(Buffer.from(read), Buffer.from(file))).toBe(0);
	}
});

it("a download in parts looks its host up once, and drops what it asked for ahead once its reader goes or a part fails", async () => {
	const MIB = 1024 * 1024;
	let placed = 0;
	let revision = "one";
	const ahead = new Map<number, AbortSignal | undefined>();
	const { fileStreams } = createBackendFiles({
		hosts: {
			sandboxes: {
				openFile: () => Promise.reject(new KantelError("not_supported", "Another replica holds it")),
				streamsHere: () => false,
			},
		} as unknown as HostsService,
		now: Date.now,
		calls: {
			tierOf: async () => {
				placed += 1;
				return { tier: "microvm", hostId: "host_1" };
			},
			featuresOf: async () => [HOST_FEATURES.fileStreams],
			call: (
				_id: string,
				_method: string,
				{ offset, length }: { offset: number; length: number },
				options?: BackendCallOptions,
			) => {
				// A call told no host looks it up.
				if (options?.hostId !== "host_1") placed += 1;
				if (offset >= 2 * MIB) {
					ahead.set(offset, options?.signal);
					return new Promise(() => undefined);
				}
				const data = Buffer.alloc(length).toString("base64");
				return Promise.resolve({ data, fileSize: 8 * MIB, revision: offset === 0 ? "one" : revision });
			},
		} as unknown as BackendCalls,
	});
	await fileStreams.size("sbx", "/f");
	expect(placed).toBe(1);

	const left = (await fileStreams.read("sbx", "/f")).body.getReader();
	await left.read();
	expect(placed).toBe(2);
	expect([...ahead].map(([offset, signal]) => [offset, signal?.aborted])).toEqual([[2 * MIB, false]]);
	await left.cancel();
	expect(ahead.get(2 * MIB)?.aborted).toBe(true);

	ahead.clear();
	revision = "two";
	const changed = (await fileStreams.read("sbx", "/f")).body.getReader();
	await expect(
		(async () => {
			while (!(await changed.read()).done);
		})(),
	).rejects.toMatchObject({ code: "conflict" });
	expect([...ahead.values()].map((signal) => signal?.aborted)).toEqual([true, true]);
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
