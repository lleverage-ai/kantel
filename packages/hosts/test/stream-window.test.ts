// What Kantel sends a host of its streams ahead of what their sandboxes have taken: bounded per stream and per link, so
// the host's one reader never waits for a slow sandbox, and let go of however a stream ends.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostHub, type HostHub } from "../src/hub.ts";
import type { Connection } from "../src/hub-connections.ts";
import { createHubStreams, type PortSink } from "../src/hub-streams.ts";
import { decodeStreamFrame, HOST_FEATURES, type HostMessage } from "../src/protocol.ts";
import { createLinkWindow, PORT_LEAST_BYTES, PORT_WAITING_BYTES, PORT_WINDOW_BYTES } from "../src/stream-window.ts";
import { facts } from "./fake-host.ts";

const MiB = 1024 * 1024;
/** What a host queues for a link, and for one of its streams, before its reader waits (streams.go). */
const HOST_LINK_QUEUE = 64 * MiB;
const HOST_STREAM_QUEUE = 8 * MiB;

afterEach(() => {
	vi.useRealTimers();
});

/** A host whose sandboxes take nothing until told: what each stream was sent, and what Kantel said of it. */
async function hostWith(features: readonly string[] = [HOST_FEATURES.portAcks]) {
	const hub = createHostHub({
		onHello: async (hostId) => ({ hostId, heartbeatSeconds: 15 }),
		heartbeatDeadlineMs: 0,
		log: () => undefined,
	});
	const got = new Map<number, number>();
	const acked = new Map<number, number>();
	const largest = { frame: 0 };
	let gone = false;
	const closes: { stream: number; reason: string; after: number }[] = [];
	const link = hub.accept("host_a", {
		sendText(text) {
			const message = JSON.parse(text) as HostMessage;
			if (message.type === "stream.close") {
				const stream = message.stream ?? 0;
				closes.push({ stream, reason: message.reason ?? "", after: got.get(stream) ?? 0 });
			}
			if (message.type === "call") queueMicrotask(() => send({ type: "result", id: message.id, result: {} }));
		},
		sendBinary(bytes) {
			if (gone) throw new Error("sent on a closed socket");
			const frame = decodeStreamFrame(bytes);
			if (frame === undefined) return;
			got.set(frame.stream, (got.get(frame.stream) ?? 0) + frame.payload.byteLength);
			largest.frame = Math.max(largest.frame, frame.payload.byteLength);
		},
		close: () => undefined,
	});
	const send = (message: object) => link.receive(JSON.stringify(message));
	const capacity = { freeMemoryMiB: 1, freeDiskGiB: 1, running: 0, stopped: 0, load1: 0 };
	send({ type: "hello", hello: { hostId: "host_a", facts: facts({}, features), sandboxes: [], capacity } });
	await vi.waitFor(() => expect(hub.connected("host_a")).toBe(true));
	const ends: string[] = [];
	const quiet: PortSink = { data: () => undefined, end: (reason) => ends.push(reason) };
	return {
		send,
		receive: (frame: Uint8Array) => link.receive(frame),
		closes,
		ends,
		largest,
		got: (stream: number) => got.get(stream) ?? 0,
		/** What the host holds: sent to it and not taken. */
		held: () => [...got].reduce((sum, [stream, bytes]) => sum + bytes - (acked.get(stream) ?? 0), 0),
		/** The sandbox takes `bytes` more of a stream. */
		take(stream: number, bytes: number) {
			const now = (acked.get(stream) ?? 0) + bytes;
			acked.set(stream, now);
			send({ type: "stream.ack", stream, acked: now });
		},
		closed() {
			gone = true;
			link.closed(1006, "gone");
		},
		port: (sink: PortSink = quiet) => hub.openPort("host_a", "sbx", 80, sink),
		upload: async () => (await hub.openFile("host_a", { sandboxId: "sbx", path: "/a", op: "write" }, quiet)).stream,
	};
}

describe("what a port's client sends", () => {
	it("goes no further ahead of the sandbox than the window, in small frames, and goes on as it is taken", async () => {
		const host = await hostWith();
		const port = await host.port();
		port.write(new Uint8Array(20 * MiB));
		expect(host.got(port.stream)).toBe(PORT_WINDOW_BYTES);
		expect(host.largest.frame).toBeLessThanOrEqual(64 * 1024);
		// An ack of more than was sent, as only a broken host's is, opens no more than all of it.
		host.send({ type: "stream.ack", stream: port.stream, acked: 100 * MiB });
		expect(host.got(port.stream)).toBe(2 * PORT_WINDOW_BYTES);
		host.take(port.stream, 16 * MiB);
		expect(host.got(port.stream)).toBe(20 * MiB);
	});

	it("goes as it comes to a host that doesn't ack ports", async () => {
		const host = await hostWith([]);
		const port = await host.port();
		port.write(new Uint8Array(10 * MiB));
		expect(host.got(port.stream)).toBe(10 * MiB);
		port.close();
		expect(host.closes).toEqual([{ stream: port.stream, reason: "closed by the client", after: 10 * MiB }]);
	});

	it("never fills the host's queues however many are stalled, and leaves room for one that isn't", async () => {
		const host = await hostWith();
		for (let i = 0; i < 100; i++) (await host.port()).write(new Uint8Array(8 * MiB));
		for (let i = 0; i < 8; i++) {
			const file = await host.upload();
			for (let at = 0; at < 8 * MiB; at += MiB) {
				const drained = await Promise.race([file.drained().then(() => true), Promise.resolve().then(() => false)]);
				if (drained) file.write(new Uint8Array(MiB));
			}
		}
		expect(host.held()).toBeLessThan(HOST_LINK_QUEUE);
		expect(host.got(1)).toBeLessThanOrEqual(HOST_STREAM_QUEUE);
		// Its sandbox takes what it is sent, acking as a host does: all but a last bit less than PORT_LEAST_BYTES.
		const quick = await host.port();
		quick.write(new Uint8Array(3 * MiB));
		for (let turns = 0; host.got(quick.stream) < 3 * MiB; turns++) {
			expect(turns).toBeLessThan(1000);
			host.take(quick.stream, PORT_LEAST_BYTES / 2);
		}
	});

	it("ends the stream once too much of it waits, and tells both ends", async () => {
		const host = await hostWith();
		const port = await host.port();
		const message = new Uint8Array(MiB);
		let sent = 0;
		for (; host.ends.length === 0 && sent < 100; sent++) port.write(message);
		expect(sent * MiB).toBeGreaterThan(PORT_WINDOW_BYTES + PORT_WAITING_BYTES - MiB);
		expect(sent * MiB).toBeLessThan(PORT_WINDOW_BYTES + PORT_WAITING_BYTES + 2 * MiB);
		expect(host.ends).toEqual(["The sandbox takes what it is sent too slowly"]);
		expect(host.closes).toHaveLength(1);
		// Empty and tiny messages count for what they keep.
		const tiny = await host.port();
		tiny.write(new Uint8Array(PORT_WINDOW_BYTES));
		for (sent = 0; host.ends.length === 1 && sent < MiB; sent++) tiny.write(new Uint8Array(1));
		expect(sent).toBeLessThan(PORT_WAITING_BYTES / 64);
	});
});

describe("a link whose ports take nothing", () => {
	it("holds no more for many than for a few, and keeps those that hold little", async () => {
		const host = await hostWith();
		const ports: { stream: number; written: number; ended: boolean }[] = [];
		const open = async (bytes: number) => {
			const port = { stream: 0, written: bytes, ended: false };
			const opened = await host.port({
				data: () => undefined,
				end: () => {
					port.ended = true;
				},
			});
			port.stream = opened.stream;
			ports.push(port);
			opened.write(new Uint8Array(bytes));
			return port;
		};
		const held = () => ports.reduce((sum, port) => sum + (port.ended ? 0 : port.written - host.got(port.stream)), 0);
		for (let i = 0; i < 8; i++) await open(8 * MiB);
		const small = await open(MiB);
		expect(small.written - host.got(small.stream)).toBeGreaterThan(0);
		for (let i = 0; i < 60; i++) {
			await open(8 * MiB);
			expect(held()).toBeLessThanOrEqual(32 * MiB);
		}
		expect(small.ended).toBe(false);
		// The newest is kept too: a port isn't refused for what others hold. Each one ended is told to the host once.
		expect(ports.at(-1)?.ended).toBe(false);
		const over = ports.filter((port) => port.ended).map((port) => port.stream);
		expect(over.length).toBeGreaterThan(50);
		expect(host.closes.map((close) => close.stream).sort((a, b) => a - b)).toEqual(over);
		// The host goes on giving a sandbox what it has of a port that is over, so it is still counted.
		expect(host.held()).toBeLessThan(HOST_LINK_QUEUE);
	});

	it("tells the host of a port that was closing when its room is needed", async () => {
		const host = await hostWith();
		for (let i = 0; i < 5; i++) (await host.port()).write(new Uint8Array(8 * MiB));
		// What waits: 15 MiB of this one's, then 7 of each: the third's is too much.
		const closing = await host.port();
		closing.write(new Uint8Array(15 * MiB));
		closing.close();
		expect(host.closes).toEqual([]);
		for (let i = 0; i < 3; i++) (await host.port()).write(new Uint8Array(7 * MiB));
		expect(host.closes).toHaveLength(1);
		expect(host.closes[0]).toMatchObject({ stream: closing.stream, reason: "closed by the client" });
		expect(host.ends).toEqual([]);
	});
});

describe("a stream whose sandbox takes nothing", () => {
	it("sends what it was given before its client went, then closes, and is counted until that is taken", async () => {
		const host = await hostWith();
		const port = await host.port();
		port.write(new Uint8Array(10 * MiB));
		port.close();
		expect(host.closes).toEqual([]);
		host.take(port.stream, 8 * MiB);
		expect(host.closes).toEqual([{ stream: port.stream, reason: "closed by the client", after: 10 * MiB }]);
		// What the host still holds of closed ports leaves less for the next.
		for (let i = 0; i < 30; i++) {
			const next = await host.port();
			next.write(new Uint8Array(PORT_WINDOW_BYTES));
			next.close();
		}
		expect(host.held()).toBeLessThan(HOST_LINK_QUEUE);
	});

	it("ends soon after its client goes, and what it counted is free again", async () => {
		const host = await hostWith();
		vi.useFakeTimers();
		const stalled = await Promise.all(Array.from({ length: 40 }, () => host.port()));
		for (const port of stalled) {
			port.write(new Uint8Array(9 * MiB));
			port.close();
		}
		// Those that would leave too much waiting are told of their end before it is due.
		expect(host.closes.length).toBeLessThan(40);
		vi.advanceTimersByTime(10_000);
		expect(host.closes).toHaveLength(40);
		expect(vi.getTimerCount()).toBe(0);
		const next = await host.port();
		next.write(new Uint8Array(9 * MiB));
		expect(host.got(next.stream)).toBe(PORT_WINDOW_BYTES);
	});

	it("is let go of when its host ends it, or the link drops", async () => {
		const host = await hostWith();
		vi.useFakeTimers();
		const [ended, dropped] = [await host.port(), await host.port()];
		// Enough on their way that each one's end leaves room for another's bytes.
		for (let i = 0; i < 5; i++) (await host.port()).write(new Uint8Array(PORT_WINDOW_BYTES));
		for (const port of [ended, dropped, await host.port()]) port.write(new Uint8Array(9 * MiB));
		ended.close();
		host.send({ type: "stream.close", stream: ended.stream, reason: "closed by the sandbox" });
		dropped.close();
		host.closed();
		expect(vi.getTimerCount()).toBe(0);
		expect(host.closes).toEqual([]);
		expect(host.ends).toHaveLength(6);
	});

	it("has its host told when what takes its bytes fails", async () => {
		const host = await hostWith();
		const port = await host.port({
			data: () => {
				throw new Error("the client is gone");
			},
			end: () => undefined,
		});
		const frame = new Uint8Array(5);
		new DataView(frame.buffer).setUint32(0, port.stream);
		host.receive(frame);
		expect(host.closes.map(({ stream }) => stream)).toEqual([port.stream]);
	});

	it("opens a send window for file writes and skips it for file reads", async () => {
		const rawWindow = createLinkWindow();
		const openSpy = vi.fn(rawWindow.open.bind(rawWindow));
		const connection: Connection = {
			hostId: "host_a",
			socket: {
				sendText: () => undefined,
				sendBinary: () => undefined,
				close: () => undefined,
			},
			welcomed: true,
			closed: false,
			earlySigning: [],
			earlyLength: 0,
			signingDropped: 0,
			pending: new Map(),
			streams: new Map(),
			window: { ...rawWindow, open: openSpy },
			senders: new Map(),
			features: [HOST_FEATURES.portAcks],
			portAcks: true,
			usageAcks: false,
			usageAcked: 0,
			openedAt: 0,
			heardAt: 0,
		};
		const streams = createHubStreams({ current: () => connection });
		const fakeHub = { call: async () => ({ size: 128 }) } as unknown as HostHub;
		const sink: PortSink = { data: () => undefined, end: () => undefined };

		const read = await streams.openFile.call(fakeHub, "host_a", { sandboxId: "sbx", path: "/a", op: "read" }, sink);
		expect(openSpy).not.toHaveBeenCalled();
		expect(connection.senders.size).toBe(0);
		await expect(read.stream.drained()).resolves.toBeUndefined();
		read.stream.close();

		const write = await streams.openFile.call(fakeHub, "host_a", { sandboxId: "sbx", path: "/b", op: "write" }, sink);
		expect(openSpy).toHaveBeenCalledTimes(1);
		expect(connection.senders.has(write.stream.stream)).toBe(true);
		write.stream.close();
	});
});
