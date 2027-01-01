// Two gateway replicas over one database, as behind a load balancer: real HTTP servers, a host speaking the protocol
// over a real WebSocket to one of them, and the replicas reaching each other over HTTP and WebSocket, signed. Whatever
// replica a request lands on reaches the host; a tunnel URL either gave out works on both; revoking the host from the
// other replica closes its connection; and in a rolling restart the host moves and the routing follows it.
import { createHostBackend } from "@kantel/hosts/backend";
import { createReplicaKey, createSqlClusterStore } from "@kantel/hosts/cluster";
import { encodeStreamFrame, HOST_CLOSE_REVOKED, HOST_FEATURES } from "@kantel/hosts/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPeerTransport } from "../../src/gateway/cluster.ts";
import {
	type Cleanup,
	connectHost,
	joinHost,
	openSession,
	sharedDatabase,
	startReplica,
	wsUrl,
} from "./cluster-harness.ts";
import { eventually } from "./eventually.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const echoThrough = async (target: { url: string }, ticket: string) => {
	const session = await openSession(wsUrl(target, `/v1/hosts/tunnel/${ticket}`), cleanups);
	const echoed = await new Promise<string>((resolve) => {
		session.socket.once("message", (data) => resolve(data.toString()));
		session.socket.send(Buffer.from("again"), { binary: true });
	});
	session.socket.close();
	return echoed;
};

/** What it fails with. Not `rejects`: on Bun that breaks the host's socket, whose message it is waited for in. */
const refused = (work: Promise<unknown> | undefined) => work?.then(() => undefined).catch((error: unknown) => error);

describe("gateway replicas behind a load balancer", { timeout: 30_000 }, () => {
	it("reach a host connected to either one: calls, their events, and tunnels from both", async () => {
		const driver = await sharedDatabase(cleanups);
		const a = await startReplica(driver, cleanups);
		const b = await startReplica(driver, cleanups);
		const { hostId, credential } = await joinHost(b);
		const host = await connectHost(a, hostId, credential, cleanups);
		await b.cluster.cluster.tick();
		expect((await b.relay.service.get(hostId)).state).toBe("online");

		// Through B, to the host on A.
		await b.relay.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-far" });
		const events: string[] = [];
		const result = await b.relay.service.sandboxes.call(
			"sbx-far",
			"sandbox.exec",
			{ command: "echo hi" },
			{ onEvent: (event) => events.push(event.kind) },
		);
		expect(result).toMatchObject({ exitCode: 0, stdout: "hi\n" });
		expect(events).toEqual(["exec.output"]);
		expect(host.calls).toEqual(["sandbox.create", "sandbox.exec"]);

		// A ticket either replica issued opens on both: B's port stream goes on to A.
		const expiresAt = Date.now() + 60_000;
		const fromB = await b.relay.tickets.issue({ sandboxId: "sbx-far", port: 22, expiresAt });
		const fromA = await a.relay.tickets.issue({ sandboxId: "sbx-far", port: 22, expiresAt });
		expect(await echoThrough(b, fromA)).toBe("echo:again");
		expect(await echoThrough(a, fromB)).toBe("echo:again");
	});

	it("read a file whole from either, and say alike of both whether it can be read", async () => {
		const driver = await sharedDatabase(cleanups);
		const a = await startReplica(driver, cleanups);
		const b = await startReplica(driver, cleanups);
		const { hostId, credential } = await joinHost(a);
		const file = new Uint8Array(2 * 1024 * 1024 + 77).map((_, at) => (at * 31) % 251);
		const files = new Map([
			["/big", file],
			["/empty", new Uint8Array()],
		]);
		const host = await connectHost(a, hostId, credential, cleanups, [], {
			facts: { features: [HOST_FEATURES.fileStreams] },
			files,
		});
		await b.cluster.cluster.tick();
		await a.relay.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-far" });
		for (const { relay } of [a, b]) {
			const backend = createHostBackend({
				hosts: relay.service,
				publicUrl: "http://kantel.test",
				tickets: relay.tickets,
			});
			for (const [path, data] of files) {
				expect(await backend.fileStreams.size("sbx-far", path)).toBe(data.byteLength);
				const read = await backend.fileStreams.read("sbx-far", path);
				expect(read?.size).toBe(data.byteLength);
				expect(Buffer.compare(Buffer.from(await new Response(read?.body).arrayBuffer()), Buffer.from(data))).toBe(0);
			}
			expect(await refused(backend.fileStreams.size("sbx-far", "/none"))).toMatchObject({ code: "not_found" });
			expect(await refused(backend.fileStreams.read("sbx-far", "/none"))).toMatchObject({ code: "not_found" });
			// Written only by the replica holding its host: refused with nothing of the body read.
			if (relay === b.relay) {
				const body = new Response("x").body as ReadableStream<Uint8Array>;
				expect(await refused(backend.fileStreams.write("sbx-far", "/up", body))).toMatchObject({
					code: "not_supported",
				});
				expect(body.locked).toBe(false);
			}
		}
		// Streamed by the replica holding the host alone.
		expect(host.calls.filter((method) => method === "sandbox.files.open")).toHaveLength(3);
	});

	it("refuse a large file of a host that can't tell one from another, whole or asked about, but where it streams", async () => {
		const driver = await sharedDatabase(cleanups);
		const a = await startReplica(driver, cleanups);
		const b = await startReplica(driver, cleanups);
		const { hostId, credential } = await joinHost(a);
		await connectHost(a, hostId, credential, cleanups, [], {
			facts: { features: [HOST_FEATURES.fileStreams] },
			files: new Map([
				["/big", new Uint8Array(1024 * 1024 + 1)],
				["/small", new Uint8Array(1024 * 1024)],
			]),
			unrevised: true,
		});
		await b.cluster.cluster.tick();
		await a.relay.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-far" });
		for (const { relay } of [a, b]) {
			const backend = createHostBackend({
				hosts: relay.service,
				publicUrl: "http://kantel.test",
				tickets: relay.tickets,
			});
			const both = async (path: string) => {
				const said = await backend.fileStreams.size("sbx-far", path).catch((error) => error.code);
				const read = await backend.fileStreams.read("sbx-far", path).catch((error) => error.code);
				return [said, typeof read === "string" ? read : read?.size];
			};
			expect(await both("/small")).toEqual([1024 * 1024, 1024 * 1024]);
			const big = relay === a.relay ? 1024 * 1024 + 1 : "not_supported";
			expect(await both("/big")).toEqual([big, big]);
		}
	});

	it("open a port again where its host's link drops as the other replica opens it", async () => {
		const driver = await sharedDatabase(cleanups);
		const a = await startReplica(driver, cleanups);
		const b = await startReplica(driver, cleanups);
		const { hostId, credential } = await joinHost(a);
		const host = await connectHost(a, hostId, credential, cleanups);
		await b.cluster.cluster.tick();
		const { sandbox } = await b.relay.service.sandboxes.create({ tier: "microvm" });
		let dropped = false;
		host.socket.prependListener("message", (data, binary) => {
			if (binary || dropped || !data.toString().includes('"port.open"')) return;
			dropped = true;
			host.socket.terminate();
			setTimeout(() => void connectHost(a, hostId, credential, cleanups, host.sandboxes()), 100);
		});
		const heard: string[] = [];
		const ends: string[] = [];
		const port = await b.relay.service.sandboxes.openPort(sandbox.id, 80, {
			data: (bytes) => heard.push(new TextDecoder().decode(bytes)),
			end: (reason) => ends.push(reason),
		});
		expect(dropped).toBe(true);
		port.write(new TextEncoder().encode("ping"));
		await eventually(() => expect(heard).toEqual(["echo:ping"]));
		expect(ends).toEqual([]);
	});

	it("contain a stream whose host sends too much before it is open, or whose client fails, to that stream", async () => {
		const driver = await sharedDatabase(cleanups);
		const a = await startReplica(driver, cleanups);
		const b = await startReplica(driver, cleanups);
		const { hostId, credential } = await joinHost(a);
		const host = await connectHost(a, hostId, credential, cleanups);
		await b.cluster.cluster.tick();
		const { sandbox } = await b.relay.service.sandboxes.create({ tier: "microvm" });
		const quiet = { data: () => undefined, end: () => undefined };
		let flood = true;
		host.socket.prependListener("message", (data, binary) => {
			if (binary || !flood) return;
			const message = JSON.parse(data.toString()) as { method?: string; params?: { stream: number } };
			if (message.method !== "port.open") return;
			host.socket.send(encodeStreamFrame(message.params?.stream ?? 0, new Uint8Array(2 * 1024 * 1024)));
		});
		await expect(b.relay.service.sandboxes.openPort(sandbox.id, 80, quiet)).rejects.toThrow(/before the stream opened/);

		flood = false;
		const failing = () => {
			throw new Error("its client is gone");
		};
		const port = await b.relay.service.sandboxes.openPort(sandbox.id, 80, { data: failing, end: failing });
		port.write(new TextEncoder().encode("ping"));
		// The replica, and its other streams, carry on.
		const heard: string[] = [];
		const other = await b.relay.service.sandboxes.openPort(sandbox.id, 81, {
			...quiet,
			data: (bytes) => heard.push(new TextDecoder().decode(bytes)),
		});
		other.write(new TextEncoder().encode("ping"));
		await eventually(() => expect(heard).toEqual(["echo:ping"]));
	});

	it("revoke a host from the replica it isn't connected to", async () => {
		const driver = await sharedDatabase(cleanups);
		const a = await startReplica(driver, cleanups);
		const b = await startReplica(driver, cleanups);
		const { hostId, credential } = await joinHost(a);
		const host = await connectHost(a, hostId, credential, cleanups);
		await b.relay.service.revoke(hostId);
		expect(await host.closed).toBe(HOST_CLOSE_REVOKED);
	});

	it("send a host its mesh peers from the replica it isn't connected to", async () => {
		const driver = await sharedDatabase(cleanups);
		const a = await startReplica(driver, cleanups);
		const b = await startReplica(driver, cleanups);
		for (const replica of [a, b]) {
			replica.relay.service.useCompute({
				secrets: async () => undefined,
				recordEgress: async () => undefined,
				poolSync: async () => true,
			});
		}
		const key = (byte: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(byte)));
		const meshFacts = (byte: number) => ({
			features: [HOST_FEATURES.mesh],
			mesh: { publicKey: key(byte), listenPort: 51820, endpoints: [`[2001:db8::${byte}]:51820`] },
		});
		const first = await joinHost(a);
		await a.relay.service.update(first.hostId, { poolId: "pool_ci" });
		const onA = await connectHost(a, first.hostId, first.credential, cleanups, [], { facts: meshFacts(1) });
		await b.cluster.cluster.tick();
		// A host joining on B: B asks A, over HTTP and signed, to send the host there its peers.
		const second = await joinHost(b);
		await b.relay.service.update(second.hostId, { poolId: "pool_ci" });
		await connectHost(b, second.hostId, second.credential, cleanups, [], { facts: meshFacts(2) });
		const peers = () =>
			onA.messages
				.filter((message) => message.type === "mesh.peers")
				.at(-1)
				?.peers?.map((peer) => peer.hostId);
		await eventually(() => expect(peers()).toEqual([second.hostId]));
	});

	it("follow a host through a rolling restart", async () => {
		const driver = await sharedDatabase(cleanups);
		const a = await startReplica(driver, cleanups);
		const b = await startReplica(driver, cleanups);
		const { hostId, credential } = await joinHost(a);
		const first = await connectHost(a, hostId, credential, cleanups);
		await a.relay.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-roll" });

		// A stops: the host is told to go (1001), and reconnects through the balancer to B.
		await a.stop();
		// The gateway sends 1001 on Bun and Node alike (kantel-host reads it so). Bun's WebSocket client reported a 1001
		// it received as 1000 up to Bun 1.3.14; Bun 1.4.5, which the image runs, reports 1001. The reason shows it is the
		// stop's close, not a dropped socket (1006).
		expect(await first.closed).toBe(1001);
		expect(await first.reason).toBe("The control plane is stopping");
		const second = await connectHost(b, hostId, credential, cleanups, first.sandboxes());
		// A new replica takes A's place, and reaches the host on B.
		const c = await startReplica(driver, cleanups);
		await c.cluster.cluster.tick();
		expect(await c.relay.service.sandboxes.call("sbx-roll", "sandbox.exec", { command: "true" })).toMatchObject({
			exitCode: 0,
		});
		expect(second.calls).toEqual(["sandbox.exec"]);
		const ticket = await c.relay.tickets.issue({ sandboxId: "sbx-roll", port: 5901, expiresAt: Date.now() + 60_000 });
		expect(await echoThrough(c, ticket)).toBe("echo:again");
	});

	it("pass a host's usage ticks on to each other, taken only from the replica holding the host", async () => {
		const driver = await sharedDatabase(cleanups);
		const ownerReads: string[] = [];
		const counted: typeof driver = {
			...driver,
			query: (sql, params) => {
				if (sql.includes("FROM compute_host_owners held")) ownerReads.push(sql);
				return driver.query(sql, params);
			},
		};
		const a = await startReplica(driver, cleanups);
		const b = await startReplica(counted, cleanups);
		// Its host's, as A looked them up to take the tick.
		const own = async () => new Set(["sbx-1"]);
		const recorded = { a: vi.fn(own), b: vi.fn(own) };
		for (const [name, replica] of [
			["a", a],
			["b", b],
		] as const) {
			replica.relay.service.useCompute({
				secrets: async () => undefined,
				recordEgress: async () => undefined,
				recordUsage: recorded[name],
			});
			replica.cluster.useUsage((hostId, usage) => replica.relay.service.recordSharedUsage(hostId, usage));
		}
		const { hostId, credential } = await joinHost(a);
		const host = await connectHost(a, hostId, credential, cleanups);
		await a.cluster.cluster.tick();
		const usage = {
			at: Date.now(),
			intervalMs: 5000,
			host: { cpu: 0.25, memUsedBytes: 1, memTotalBytes: 2, diskUsedBytes: 3, diskTotalBytes: 4 },
			sandboxes: [{ id: "sbx-1", kind: "microvm", cpu: 0.5, memUsedBytes: 5, memLimitBytes: 6 }],
		};
		ownerReads.length = 0;
		host.socket.send(JSON.stringify({ type: "usage", usage }));
		await eventually(() => expect(recorded.b).toHaveBeenCalledTimes(1));
		expect(recorded.a).toHaveBeenCalledWith(hostId, usage);
		expect(recorded.b).toHaveBeenCalledWith(hostId, usage, { shared: true, checked: true });
		expect(ownerReads).toHaveLength(1);

		// A replica that doesn't hold the host can't speak for it, even signed.
		const store = createSqlClusterStore(driver);
		const key = await createReplicaKey();
		const now = Date.now();
		await store.putReplica({
			id: "rep_other",
			url: "http://127.0.0.1:1",
			publicKey: key.publicKey,
			startedAt: now,
			heartbeatAt: now,
		});
		const peerA = await store.getReplica(a.cluster.cluster.replicaId);
		if (peerA === undefined) throw new Error("replica A isn't registered");
		const other = createPeerTransport({ replicaId: "rep_other", key });
		await expect(other.usage?.(peerA, hostId, usage)).rejects.toThrow(/409/);
		expect(recorded.a).toHaveBeenCalledTimes(1);
	});

	it("wake a quiet single replica immediately when a second replica starts", async () => {
		const driver = await sharedDatabase(cleanups);
		const a = await startReplica(driver, cleanups);
		expect(a.cluster.cluster.hasPeers()).toBe(false);
		// With staleMs = 30 s, A's solo tick is 15 s away; B starting wakes A over HTTP right away.
		const b = await startReplica(driver, cleanups);
		await eventually(() => expect(a.cluster.cluster.hasPeers()).toBe(true));
		expect(b.cluster.cluster.hasPeers()).toBe(true);
	});
});
