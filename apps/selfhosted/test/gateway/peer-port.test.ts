// A port's stream relayed between replicas is held back for its reader, as a local one is, and replicas of the version
// before, which know nothing of that, are relayed as they were.
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
	createMemoryClusterStore,
	createReplicaKey,
	PEER_SKEW_MS,
	type ReplicaKey,
	type ReplicaRecord,
	signPeerRequest,
} from "@kantel/hosts/cluster";
import type { HostHub, PortSink, PortStream } from "@kantel/hosts/hub";
import { FILE_STREAM_WINDOW_BYTES } from "@kantel/hosts/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { CLUSTER_PATH, createGatewayCluster, createPeerTransport } from "../../src/gateway/cluster.ts";
import { eventually } from "./eventually.ts";

const MIB = 1024 * 1024;
const servers: Server[] = [];
/** Every connection to them: an upgraded one isn't closed with its server. */
const connections = new Set<Socket>();

afterEach(async () => {
	vi.restoreAllMocks();
	for (const server of servers.splice(0)) {
		for (const connection of connections) connection.destroy();
		await new Promise((resolve) => server.close(resolve));
	}
});

async function listening(server: Server): Promise<string> {
	servers.push(server);
	server.on("connection", (connection) => connections.add(connection));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A replica holding a host whose port sends `pours` bytes: at once, but for what its window holds back if it is acked. */
async function holder(pours: number) {
	const store = createMemoryClusterStore();
	const key = await createReplicaKey();
	await store.putReplica({
		id: "rep_a",
		url: "http://a.test",
		publicKey: key.publicKey,
		startedAt: 0,
		heartbeatAt: Date.now(),
	});
	const gateway = await createGatewayCluster({ store, url: "http://b.test" });
	const port = { sent: 0, written: [] as string[] };
	gateway.cluster.route({
		connected: () => true,
		async openPort(_hostId: string, _sandboxId: string, _port: number, sink: PortSink): Promise<PortStream> {
			const pour = (taken: number) => {
				while (port.sent < pours && (sink.acks !== true || port.sent - taken < FILE_STREAM_WINDOW_BYTES)) {
					port.sent += 64 * 1024;
					sink.data(new Uint8Array(64 * 1024));
				}
			};
			setImmediate(pour, 0);
			return {
				stream: 1,
				write: (bytes) => port.written.push(new TextDecoder().decode(bytes)),
				close: () => undefined,
				ack: pour,
			};
		},
	} as unknown as HostHub);
	const sockets = new WebSocketServer({ noServer: true });
	const server = createServer();
	server.on("upgrade", (incoming, socket, head) => gateway.peerUpgrade(incoming, socket, head, sockets));
	const url = await listening(server);
	const peer: ReplicaRecord = {
		id: gateway.cluster.replicaId,
		url,
		publicKey: "",
		startedAt: 0,
		heartbeatAt: Date.now(),
	};
	return { peer, key, port };
}

async function open(peer: ReplicaRecord, key: ReplicaKey, acks: boolean) {
	const got = { bytes: 0 };
	const stream = await createPeerTransport({ replicaId: "rep_a", key }).openPort(peer, "host_1", "sbx_1", 22, {
		...(acks ? { acks } : {}),
		data: (bytes) => {
			got.bytes += bytes.byteLength;
		},
		end: () => undefined,
	});
	return { stream, got };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 200));

describe("a port's stream between replicas", () => {
	it("is held back while its reader takes nothing, and all of it comes as it does", async () => {
		const { peer, key, port } = await holder(32 * MIB);
		const { stream, got } = await open(peer, key, true);
		await settled();
		expect(port.sent).toBe(FILE_STREAM_WINDOW_BYTES);
		const reading = setInterval(() => stream.ack?.(got.bytes), 1);
		await eventually(() => expect(got.bytes).toBe(32 * MIB), 10_000);
		clearInterval(reading);
		stream.write(new TextEncoder().encode("7"));
		await eventually(() => expect(port.written).toEqual(["7"]));
		stream.close();
	});

	it("goes as it did to a replica from before it asked for that", async () => {
		const { peer, key, port } = await holder(8 * MIB);
		const query = "host=host_1&sandbox=sbx_1&port=22";
		const signed = await signPeerRequest(key, { from: "rep_a", to: peer.id }, "port", query);
		const socket = new WebSocket(`${peer.url.replace("http", "ws")}${CLUSTER_PATH}/port?${query}`, {
			headers: {
				"x-kantel-replica": signed.replica,
				"x-kantel-at": signed.at,
				"x-kantel-nonce": signed.nonce,
				"x-kantel-signature": signed.signature,
			},
		});
		const text: string[] = [];
		let bytes = 0;
		socket.on("message", (data: Buffer, binary) => {
			if (binary) bytes += data.byteLength;
			else text.push(data.toString());
		});
		await eventually(() => expect(bytes).toBe(8 * MIB), 10_000);
		expect(text).toEqual(["open"]);
		expect(port.sent).toBe(8 * MIB);
		socket.terminate();
	});

	it("sends nothing but the port's bytes to a replica from before it could be told", async () => {
		const written: string[] = [];
		const server = createServer();
		new WebSocketServer({ server }).on("connection", (accepted) => {
			accepted.on("message", (data) => written.push(data.toString()));
			accepted.send("open");
			accepted.send(new Uint8Array(2 * MIB), { binary: true });
		});
		const peer = { id: "rep_b", url: await listening(server), publicKey: "", startedAt: 0, heartbeatAt: 0 };
		const { stream, got } = await open(peer, await createReplicaKey(), true);
		await eventually(() => expect(got.bytes).toBe(2 * MIB));
		stream.ack?.(got.bytes);
		stream.write(new TextEncoder().encode("hello"));
		await eventually(() => expect(written).toContain("hello"));
		expect(written).toEqual(["hello"]);
	});
});

describe("what a replica tells another", () => {
	it("ends when it never answers, once the other would no longer take it", async () => {
		const waits: number[] = [];
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
			waits.push(ms);
			return AbortSignal.abort();
		});
		const silent = ((_url: string, init: RequestInit) =>
			new Promise((_, reject) => {
				if (init.signal?.aborted) reject(init.signal.reason);
			})) as unknown as typeof fetch;
		const transport = createPeerTransport({ replicaId: "rep_a", key: await createReplicaKey(), fetch: silent });
		const peer = { id: "rep_b", url: "http://b.test", publicKey: "", startedAt: 0, heartbeatAt: 0 };
		await expect(transport.disconnect(peer, "host_1", 4003, "revoked")).rejects.toThrow();
		await expect(transport.remesh?.(peer, "host_1")).rejects.toThrow();
		await expect(transport.rewelcome(peer, "host_1", {} as never)).rejects.toThrow();
		expect(waits).toEqual([PEER_SKEW_MS, PEER_SKEW_MS, PEER_SKEW_MS]);
	});
});
