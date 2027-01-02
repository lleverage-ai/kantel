// Gateway replicas sharing hosts: two hosts services over one registry and one cluster store, each its own replica,
// with fake hosts connected to one or the other. A call, its events and a port stream reach the host through
// whichever replica holds it; a host that moves takes its routing with it; a replica that stops or dies stops being
// routed to; and replicas trust only each other's signatures, once.
import { isKantelError } from "@kantel/contracts";
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase, pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import {
	type ClusterStore,
	createHostCluster,
	createMemoryClusterStore,
	createPeerVerifier,
	createReplicaKey,
	createSqlClusterStore,
	type HostCluster,
	MAX_USAGE_QUEUE,
	PEER_SKEW_MS,
	type PeerTransport,
	signPeerRequest,
} from "../src/cluster.ts";
import { createHostHub, type HostHubOptions } from "../src/hub.ts";
import { HOST_CLOSE_REVOKED, HOST_EVENT_TAKEN, HOST_FEATURES, HostMethods, type HostSandbox } from "../src/protocol.ts";
import { createMemoryRelayStore, migrateRelay } from "../src/relay-store.ts";
import { createHostsService, type HostsService } from "../src/service.ts";
import { createMemoryHostStore, type HostStore, migrateHosts } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { heldStore } from "./barrier.ts";
import { FakeHost, facts } from "./fake-host.ts";

const opened: { close(): void }[] = [];
afterEach(() => {
	for (const item of opened.splice(0)) item.close();
});

/** Once what a replica heard from its hosts of a sandbox is taken: a delete's answer waits for that, were it even sent. */
const wordTaken = ({ node }: { readonly node: HostCluster }, hostId: string, sandboxId: string) =>
	node
		.local()
		.call(hostId, HostMethods.delete, { sandboxId })
		.catch(() => undefined);

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Replicas over one registry and one cluster store, reaching each other in process. */
function cluster(options: { now?: () => number; store?: ClusterStore } = {}) {
	const hosts: HostStore = createMemoryHostStore();
	const store = options.store ?? createMemoryClusterStore();
	const now = options.now ?? Date.now;
	const replicas = new Map<string, HostCluster>();
	const peer = (id: string) => {
		const replica = replicas.get(id);
		if (replica === undefined) throw new Error(`no replica ${id}`);
		return replica.local();
	};
	const forwarded: string[] = [];
	/** Usage ticks passed on: the peer, and the tick's `seq`. */
	const sharedUsage: string[] = [];
	/** Those ticks. */
	const passedOn: unknown[] = [];
	const transport: PeerTransport = {
		usage: async (to, _hostId, usage) => {
			passedOn.push(usage);
			sharedUsage.push(`${to.id} ${(usage as { seq?: number }).seq}`);
		},
		call: (to, hostId, method, params, callOptions) => {
			forwarded.push(`${to.id} ${method}`);
			return peer(to.id).call(hostId, method, params, callOptions);
		},
		openPort: (to, hostId, sandboxId, port, sink) => {
			forwarded.push(`${to.id} port ${port}`);
			return peer(to.id).openPort(hostId, sandboxId, port, sink);
		},
		rewelcome: async (to, hostId, welcome) => peer(to.id).rewelcome(hostId, welcome),
		remesh: async (to, hostId) => {
			forwarded.push(`${to.id} remesh`);
			peer(to.id).remesh(hostId);
		},
		disconnect: async (to, hostId, code, reason) => peer(to.id).disconnect(hostId, code, reason),
	};
	const replica = async (id: string, registry = hosts, offsetMs = 0, hub = createHostHub) => {
		const node = createHostCluster({
			store,
			transport,
			replicaId: id,
			url: `http://${id}.internal:8080`,
			key: await createReplicaKey(),
			now,
			staleMs: 10_000,
			heartbeatMs: 60_000,
			log: () => undefined,
		});
		replicas.set(id, node);
		const service: HostsService = createHostsService({
			store: registry,
			publicUrl: "https://kantel.example.com",
			clock: { now: () => now() + offsetMs },
			cluster: node,
			hub,
			log: () => undefined,
		});
		opened.push(service);
		await node.start();
		opened.push({ close: () => void node.stop().catch(() => undefined) });
		return { id, node, service };
	};
	const join = async (service: HostsService) => {
		const token = await service.createJoinToken({ name: "box" });
		return (await service.register({ token: token.token, facts: facts() })).hostId;
	};
	return { hosts, store, replica, join, forwarded, sharedUsage, passedOn };
}

describe("gateway replicas", () => {
	it("send a host's calls, their events and its port streams to the replica holding its connection", async () => {
		const { replica, join, forwarded, store } = cluster();
		const a = await replica("rep_a");
		const b = await replica("rep_b");
		const hostId = await join(a.service);
		const host = new FakeHost(a.service, hostId);
		host.connect();
		await tick();
		expect(await store.getOwner(hostId)).toMatchObject({ replicaId: "rep_a", epoch: 1 });
		await b.node.tick();
		expect((await b.service.get(hostId)).state).toBe("online");

		// Placed, run and streamed from B; the host is on A.
		const created = await b.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-far" });
		expect(created.hostId).toBe(hostId);
		const events: string[] = [];
		const result = await b.service.sandboxes.call(
			"sbx-far",
			"sandbox.exec",
			{ command: "echo hi" },
			{ onEvent: (event) => events.push(event.kind) },
		);
		expect(result).toMatchObject({ exitCode: 0, stdout: "hi\n" });
		expect(events).toEqual(["exec.output"]);
		// The stream, and its bytes either way, are uses of the sandbox for its idle stop, where the stream came in.
		const used: string[] = [];
		b.service.useCompute({
			secrets: async () => undefined,
			recordEgress: async () => undefined,
			activity: (sandboxId) => used.push(sandboxId),
		});
		const received: string[] = [];
		const stream = await b.service.sandboxes.openPort("sbx-far", 22, {
			data: (bytes) => received.push(new TextDecoder().decode(bytes)),
			end: () => undefined,
		});
		expect(used).toEqual(["sbx-far"]);
		stream.write(new TextEncoder().encode("SSH-2.0-test"));
		expect(received).toEqual(["echo:SSH-2.0-test"]);
		// Written, and echoed back.
		expect(used).toEqual(["sbx-far", "sbx-far", "sbx-far"]);
		expect(forwarded).toEqual(["rep_a sandbox.create", "rep_a sandbox.exec", "rep_a port 22"]);
		// A serves its own host itself.
		await a.service.sandboxes.call<HostSandbox>("sbx-far", "sandbox.stop");
		expect(forwarded).toHaveLength(3);
	});

	it.each([
		["a newer one has an older one send", "older", "newer"],
		["an older one has a newer one send", "newer", "older"],
		["a newer one has a newer one send", "newer", "newer"],
	] as const)(
		"send a host an upstream's credentials unless the replica it would ask answers for them: %s",
		async (_, holding, asking) => {
			const { hosts, replica, join } = cluster();
			// One from before hosts fetched them knows of no host that does: it sends what it is given as it is, and says
			// nothing of it when asked.
			const hubs = {
				older: (hooks: HostHubOptions) => ({ ...createHostHub(hooks), features: () => [] }),
				newer: createHostHub,
			};
			const holder = await replica("rep_holder", hosts, 0, hubs[holding]);
			const asker = await replica("rep_asker", hosts, 0, hubs[asking]);
			const hostId = await join(holder.service);
			const host = new FakeHost(holder.service, hostId, [HOST_FEATURES.upstreamFetch]);
			host.connect();
			await vi.waitFor(() => expect(host.welcomed()).toBe(true));
			await asker.node.tick();
			const upstream = "https://proxy.test";
			const headers = { "x-account-secret": "s3cret" };
			await asker.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-far", egress: { upstream, headers } });
			const sent = host.calls.find(({ method }) => method === "sandbox.create")?.params.egress;
			expect(sent).toEqual(holding === "older" ? { upstream, headers } : { upstream, upstreamCredentials: true });
		},
	);

	it("hear that a host has a change before the sandbox's guest lets it answer", async () => {
		const { replica, join } = cluster();
		const a = await replica("rep_a");
		const b = await replica("rep_b");
		const host = new FakeHost(a.service, await join(a.service));
		host.connect();
		await tick();
		await b.node.tick();
		await b.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-far" });
		const heard: string[] = [];
		let letGo: () => void = () => undefined;
		host.saysTaken = () => true;
		host.hold = () =>
			new Promise((resolve) => {
				letGo = resolve;
			});
		const change = b.service.sandboxes
			.call("sbx-far", "sandbox.egress", { egress: null }, { onEvent: ({ kind }) => heard.push(kind) })
			.then(() => heard.push("answered"));
		await vi.waitFor(() => expect(heard).toEqual([HOST_EVENT_TAKEN]));
		letGo();
		await change;
		expect(heard).toEqual([HOST_EVENT_TAKEN, "answered"]);
	});

	it("hear that a sandbox is deleted once its host's word of it is taken by the replica holding the host", async () => {
		const { hosts, replica, join, forwarded } = cluster();
		// The holder's own reads, one of which a test holds.
		let reading: (() => void) | undefined;
		let held = false;
		const a = await replica("rep_a", {
			...hosts,
			getPlacement: async (sandboxId) => {
				if (held) {
					held = false;
					await new Promise<void>((resolve) => {
						reading = resolve;
					});
				}
				return hosts.getPlacement(sandboxId);
			},
		});
		const b = await replica("rep_b");
		const hostId = await join(a.service);
		// It names no placement in what it says (`HOST_FEATURES.admissions`).
		const host = new FakeHost(a.service, hostId);
		host.connect();
		await tick();
		await b.node.tick();
		const make = (attempt: number) => b.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-again", attempt });
		await make(0);
		host.hold = async (method) => {
			if (method !== "sandbox.delete") return;
			held = true;
			host.send({
				type: "event",
				event: {
					kind: "sandbox",
					sandbox: { id: "sbx-again", tier: "microvm", size: "default", state: "deleted", createdAt: 1 },
				},
			});
		};
		const ending = b.service.sandboxes.delete("sbx-again", { attempt: 0 });
		await vi.waitFor(() => expect(reading).toBeDefined());
		await vi.waitFor(() => expect(host.sandboxes.has("sbx-again")).toBe(false));
		await tick();
		expect(forwarded).toContain("rep_a sandbox.delete");
		await expect(make(2)).rejects.toThrow(/still being deleted/);
		reading?.();
		await ending;
		await make(2);
		await tick();
		expect(await hosts.getPlacement("sbx-again")).toMatchObject({ attempt: 2, state: "running" });
	});

	it.each(["before its placements are read", "as they are"])(
		"take nothing of a hello once the host has said another here, overtaken %s, whose claim stands",
		async (when) => {
			const { hosts, store, replica, join } = cluster();
			let reading: (() => void) | undefined;
			let held = false;
			const holding = async () => {
				if (!held) return;
				held = false;
				await new Promise<void>((resolve) => {
					reading = resolve;
				});
			};
			const a = await replica("rep_a", {
				...hosts,
				updateHost: async (...args) => {
					if (when.startsWith("before")) await holding();
					return hosts.updateHost(...args);
				},
				placementsOn: async (hostId) => {
					if (when === "as they are") await holding();
					return hosts.placementsOn(hostId);
				},
			});
			const hostId = await join(a.service);
			// It names nothing it says, so what it says counts by its connection alone.
			const link = (from?: FakeHost) => {
				const host = new FakeHost(a.service, hostId);
				for (const [id, sandbox] of from?.sandboxes ?? []) host.sandboxes.set(id, sandbox);
				host.connect();
				return host;
			};
			const make = (attempt: number) =>
				a.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-again", attempt });
			const first = link();
			await vi.waitFor(() => expect(first.welcomed()).toBe(true));
			// Its hello will say it has none of the sandbox.
			held = true;
			link();
			await vi.waitFor(() => expect(reading).toBeDefined());
			const now = link(first);
			await vi.waitFor(() => expect(now.welcomed()).toBe(true));
			await make(2);
			const owner = await store.getOwner(hostId);
			// A hello refused lets its claim go.
			const released = vi.spyOn(store, "releaseHost");
			reading?.();
			await vi.waitFor(() => expect(released).toHaveBeenCalledWith(hostId, "rep_a", 2));
			expect(await hosts.getPlacement("sbx-again")).toMatchObject({ attempt: 2, state: "running" });
			expect(await store.getOwner(hostId)).toEqual(owner);
			expect(owner?.epoch).toBe(3);
			// And what the host says on it since is taken.
			now.send({
				type: "event",
				event: {
					kind: "sandbox",
					sandbox: { id: "sbx-again", tier: "microvm", size: "default", state: "stopped", createdAt: 1 },
				},
			});
			await vi.waitFor(async () => expect((await hosts.getPlacement("sbx-again"))?.state).toBe("stopped"));
			now.connection.closed(1006, "");
			await vi.waitFor(async () => expect(await store.getOwner(hostId)).toBeUndefined());
		},
	);

	it("take nothing of a hello read once the host has said another elsewhere", async () => {
		const { hosts, replica, join } = cluster();
		let reading: (() => void) | undefined;
		let held = false;
		const a = await replica("rep_a", {
			...hosts,
			placementsOn: async (hostId) => {
				if (held) {
					held = false;
					await new Promise<void>((resolve) => {
						reading = resolve;
					});
				}
				return hosts.placementsOn(hostId);
			},
		});
		const b = await replica("rep_b");
		const hostId = await join(a.service);
		const features = [HOST_FEATURES.making, HOST_FEATURES.admissions];
		const link = async (service: HostsService, from?: FakeHost) => {
			const host = new FakeHost(service, hostId, features);
			for (const [id, sandbox] of from?.sandboxes ?? []) host.sandboxes.set(id, sandbox);
			host.connect();
			return host;
		};
		const make = (service: HostsService, attempt: number) =>
			service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-again", attempt });
		const first = await link(a.service);
		await vi.waitFor(() => expect(first.welcomed()).toBe(true));
		await make(a.service, 0);
		held = true;
		const stale = await link(a.service, first);
		await vi.waitFor(() => expect(reading).toBeDefined());
		const now = await link(b.service, first);
		await vi.waitFor(() => expect(now.welcomed()).toBe(true));
		await b.service.sandboxes.delete("sbx-again", { attempt: 0 });
		await make(b.service, 2);
		reading?.();
		await vi.waitFor(() => expect(stale.closedWith).toBeDefined());
		expect(stale.welcomed()).toBe(false);
		expect(await hosts.getPlacement("sbx-again")).toMatchObject({ attempt: 2, state: "running" });
	});

	it.each(["nobody", "another replica, gone again"])(
		"take what a host said before its link ended, read once that is let go, unless it was held since: by %s",
		async (since) => {
			const database = await pgliteDatabase.open();
			opened.push({ close: () => void database.close() });
			await migrateHosts(database.driver);
			await migrateRelay(database.driver);
			const { hosts, store, replica, join } = cluster({ store: createSqlClusterStore(database.driver) });
			const reads: (() => void)[] = [];
			let held = false;
			const a = await replica("rep_a", {
				...hosts,
				getPlacement: async (sandboxId) => {
					if (held) {
						held = false;
						await new Promise<void>((resolve) => reads.push(resolve));
					}
					return hosts.getPlacement(sandboxId);
				},
			});
			const hostId = await join(a.service);
			const host = new FakeHost(a.service, hostId);
			host.connect();
			await vi.waitFor(() => expect(host.welcomed()).toBe(true));
			await a.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-said" });
			held = true;
			host.send({
				type: "event",
				event: {
					kind: "sandbox",
					sandbox: { id: "sbx-said", tier: "microvm", size: "default", state: "deleted", createdAt: 1 },
				},
			});
			await vi.waitFor(() => expect(reads).toHaveLength(1));
			host.connection.closed(1006, "");
			await vi.waitFor(async () => expect(await store.getOwner(hostId)).toBeUndefined());
			if (since !== "nobody") {
				await store.releaseHost(hostId, "rep_b", await store.claimHost(hostId, "rep_b", Date.now()));
				expect(await store.getOwner(hostId)).toBeUndefined();
			}
			reads[0]?.();
			await wordTaken(a, hostId, "sbx-said");
			expect((await hosts.getPlacement("sbx-said"))?.state).toBe(since === "nobody" ? undefined : "running");
		},
	);

	it.each([
		{ clocks: "behind", offsetMs: -1_000 },
		{ clocks: "the same", offsetMs: 0 },
		{ clocks: "ahead", offsetMs: 1_000 },
	])(
		"never take word of a sandbox read once its host is held elsewhere for word on the next, its clock $clocks",
		async ({ offsetMs }) => {
			for (const state of ["deleted", "stopped"] as const) {
				let reading: (() => void) | undefined;
				let held = false;
				const { hosts, replica, join } = cluster({ now: () => 1_000_000 });
				const a = await replica("rep_a", {
					...hosts,
					getPlacement: async (sandboxId) => {
						if (held) {
							held = false;
							await new Promise<void>((resolve) => {
								reading = resolve;
							});
						}
						return hosts.getPlacement(sandboxId);
					},
				});
				const b = await replica("rep_b", hosts, offsetMs);
				const hostId = await join(a.service);
				const host = new FakeHost(a.service, hostId);
				host.connect();
				await vi.waitFor(() => expect(host.welcomed()).toBe(true));
				const make = (service: HostsService, attempt: number) =>
					service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-again", attempt });
				await make(a.service, 0);
				held = true;
				host.send({
					type: "event",
					event: {
						kind: "sandbox",
						sandbox: { id: "sbx-again", tier: "microvm", size: "default", state, createdAt: 1 },
					},
				});
				await vi.waitFor(() => expect(reading).toBeDefined());
				// The host goes to the other, which ends the first attempt there and makes the next.
				const moved = new FakeHost(b.service, hostId);
				for (const [id, sandbox] of host.sandboxes) moved.sandboxes.set(id, sandbox);
				moved.connect();
				await vi.waitFor(() => expect(moved.welcomed()).toBe(true));
				await b.service.sandboxes.delete("sbx-again", { attempt: 0 });
				await make(b.service, 2);
				reading?.();
				await wordTaken(a, hostId, "sbx-again");
				expect(await hosts.getPlacement("sbx-again")).toMatchObject({ attempt: 2, state: "running" });
			}
		},
	);

	it("stop counting what they placed on a host held elsewhere once it reports again, so it isn't full for ever", async () => {
		let clock = 1_000_000;
		const { replica, join } = cluster({ now: () => clock });
		const a = await replica("rep_a");
		const b = await replica("rep_b");
		const hostId = await join(a.service);
		const host = new FakeHost(a.service, hostId);
		// Room for one `default` (2 GiB) at a time.
		host.freeMemoryMiB = 3_000;
		host.connect();
		await tick();
		await b.node.tick();
		const report = () =>
			host.send({
				type: "heartbeat",
				heartbeat: { capacity: { freeMemoryMiB: 3_000, freeDiskGiB: 400, running: 0, stopped: 0, load1: 0, warm: {} } },
			});

		for (let round = 1; round <= 3; round++) {
			clock += 1_000;
			// B places on the host, through A; until the host reports again, B counts it.
			expect((await b.service.sandboxes.create({ tier: "microvm", sandboxId: `sbx-b${round}` })).hostId).toBe(hostId);
			await expect(b.service.sandboxes.create({ tier: "microvm" })).rejects.toSatisfy((error) =>
				isKantelError(error, "exhausted"),
			);
			await b.service.sandboxes.call(`sbx-b${round}`, "sandbox.delete");
			// The host's heartbeat reaches only A, which records it in the shared registry; B stops counting what it placed.
			clock += 1_000;
			report();
			await tick();
		}
		expect((await b.service.sandboxes.create({ tier: "microvm" })).hostId).toBe(hostId);
	});

	it("send a host its mesh peers through the replica holding it when its pool changes on another", async () => {
		const { replica, join, forwarded } = cluster();
		const a = await replica("rep_a");
		const b = await replica("rep_b");
		for (const { service } of [a, b]) {
			service.useCompute({
				secrets: async () => undefined,
				recordEgress: async () => undefined,
				poolSync: async () => true,
			});
		}
		const key = (byte: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(byte)));
		const meshHost = async (service: HostsService, byte: number) => {
			const hostId = await join(service);
			await service.update(hostId, { poolId: "pool_ci" });
			const host = new FakeHost(service, hostId, [HOST_FEATURES.mesh]);
			host.moreFacts = { mesh: { publicKey: key(byte), listenPort: 51820, endpoints: [`[2001:db8::${byte}]:51820`] } };
			host.connect();
			await vi.waitFor(() => expect(host.welcomed()).toBe(true));
			return host;
		};
		const onA = await meshHost(a.service, 1);
		// A host joining on B, before B's refresh has seen the host on A: that one is sent its peers by A, as B asks.
		const onB = await meshHost(b.service, 2);
		await vi.waitFor(() =>
			expect(onA.sent.filter((message) => message.type === "mesh.peers").at(-1)?.peers?.[0]?.hostId).toBe(onB.hostId),
		);
		expect(forwarded).toContain("rep_a remesh");
	});

	it("drain and revoke a host from any replica", async () => {
		const { replica, join } = cluster();
		const a = await replica("rep_a");
		const b = await replica("rep_b");
		const hostId = await join(a.service);
		const host = new FakeHost(a.service, hostId);
		host.connect();
		await tick();
		await b.service.update(hostId, { draining: true });
		await tick();
		expect(host.sent.filter((message) => message.type === "welcome").at(-1)?.welcome).toMatchObject({
			draining: true,
		});
		await b.service.revoke(hostId);
		await tick();
		expect(host.closedWith?.code).toBe(HOST_CLOSE_REVOKED);
	});

	it("send no more of a file's part to a host another holds once that has connected without the sandbox", async () => {
		const { replica, join } = cluster();
		const a = await replica("rep_a");
		const b = await replica("rep_b");
		const hostId = await join(b.service);
		const host = new FakeHost(b.service, hostId, [HOST_FEATURES.fileParts]);
		host.connect();
		await vi.waitFor(() => expect(host.welcomed()).toBe(true));
		await b.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-part" });
		await a.node.tick();
		const { fileParts } = createHostBackend({
			hosts: a.service,
			publicUrl: "https://kantel.test",
			tickets: createTunnelTickets(createMemoryRelayStore()),
		});
		let more: ReadableStreamDefaultController<Uint8Array> | undefined;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				more = controller;
			},
		});
		const writing = fileParts.write("sbx-part", "/f", "upload-1", 0, body).catch((error: Error) => error.message);
		more?.enqueue(new Uint8Array(3 * 1024 * 1024));
		await vi.waitFor(() => expect(host.parts.length).toBeGreaterThan(0));
		const welcomes = () => host.sent.filter(({ type }) => type === "welcome").length;
		const before = [welcomes(), host.parts.length] as const;
		host.sandboxes.clear();
		host.connect();
		await vi.waitFor(() => expect(welcomes()).toBeGreaterThan(before[0]));
		more?.enqueue(new Uint8Array(3 * 1024 * 1024));
		expect(await writing).toBe("The sandbox's host no longer has it");
		expect(host.parts).toHaveLength(before[1]);
	});

	it.each([false, true])(
		"commit a disk only of the sandbox it was asked of (made again meanwhile: %s)",
		async (again) => {
			const { hosts, replica, join } = cluster();
			const { store, hold } = heldStore(hosts);
			const a = await replica("rep_a", store);
			const b = await replica("rep_b");
			const hostId = await join(b.service);
			const host = new FakeHost(b.service, hostId, [HOST_FEATURES.stickyDisks]);
			host.connect();
			await vi.waitFor(() => expect(host.welcomed()).toBe(true));
			await b.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-disk" });
			await a.node.tick();
			const backend = createHostBackend({
				hosts: a.service,
				publicUrl: "https://kantel.test",
				tickets: createTunnelTickets(createMemoryRelayStore()),
			});
			// What its host can do is read between its placement and the send.
			const at = hold("getHost");
			const committing = backend.commitStickyDisk("sbx-disk", "dsk_1", "v1").catch((error: Error) => error.message);
			await at.entered;
			if (again)
				await hosts.updatePlacement("sbx-disk", (latest) => ({ ...latest, admission: "adm_next", createdAt: 5 }));
			at.open();
			const answer = await committing;
			const commits = host.calls
				.filter(({ method }) => method === HostMethods.stickyCommit)
				.map(({ params }) => params);
			// What it answers is `backend.test.ts`'s.
			expect(commits).toEqual(again ? [] : [{ sandboxId: "sbx-disk", diskId: "dsk_1", version: "v1" }]);
			expect(String(answer).includes("was made again")).toBe(again);
		},
	);

	it("follow a host that reconnects to another replica, and the old replica lets its stale connection go", async () => {
		const { replica, join, store } = cluster();
		const a = await replica("rep_a");
		const b = await replica("rep_b");
		const hostId = await join(a.service);
		const old = new FakeHost(a.service, hostId);
		old.connect();
		await tick();
		await a.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-move" });

		// The balancer sends the host's next connection to B, before A has seen the old one close.
		const moved = new FakeHost(b.service, hostId);
		moved.connect([...old.sandboxes.values()]);
		await tick();
		expect(await store.getOwner(hostId)).toMatchObject({ replicaId: "rep_b", epoch: 2 });
		await a.node.tick();
		expect(old.closedWith?.code).toBe(4008);
		old.connection.closed(4008, "replaced");
		// The old connection's close doesn't release B's claim.
		await tick();
		expect(await store.getOwner(hostId)).toMatchObject({ replicaId: "rep_b", epoch: 2 });
		expect(await a.service.sandboxes.call("sbx-move", "sandbox.exec", { command: "true" }).then(() => "ran")).toBe(
			"ran",
		);
		expect(moved.sent.some((message) => message.method === "sandbox.exec")).toBe(true);
	});

	it("stop routing to a replica that stops (a rolling restart), and to one that died without saying so", async () => {
		let now = 1_000_000;
		const { replica, join, store } = cluster({ now: () => now });
		const a = await replica("rep_a");
		const b = await replica("rep_b");
		const hostId = await join(a.service);
		const host = new FakeHost(a.service, hostId);
		host.connect();
		await tick();
		await a.service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-x" });
		await b.node.tick();
		expect(b.service.hub.connected(hostId)).toBe(true);

		// A dies: it stops refreshing. Once it is stale, B no longer routes to it, and sweeps it later.
		now += 11_000;
		await b.node.tick();
		expect(b.service.hub.connected(hostId)).toBe(false);
		await expect(b.service.sandboxes.call("sbx-x", "sandbox.exec", {})).rejects.toSatisfy((error) =>
			isKantelError(error, "unavailable"),
		);
		now += 30_000;
		await b.node.tick();
		expect(await store.getReplica("rep_a")).toBeUndefined();
		expect(await store.getOwner(hostId)).toBeUndefined();

		// A comes back (the pause ends): it registers again and claims the host it still holds.
		await a.node.tick();
		expect(await store.getOwner(hostId)).toMatchObject({ replicaId: "rep_a" });
		await b.node.tick();
		expect(b.service.hub.connected(hostId)).toBe(true);

		// A stops for a restart: it forgets itself and its hosts at once.
		await a.node.stop();
		expect(await store.getOwner(hostId)).toBeUndefined();
		await b.node.tick();
		expect(b.service.hub.connected(hostId)).toBe(false);
	});

	it("record claims in SQL with epochs, so an old release never erases a newer claim", {
		timeout: pgliteDatabase.testTimeoutMs,
	}, async () => {
		const database = await pgliteDatabase.open();
		opened.push({ close: () => void database.close() });
		await migrateHosts(database.driver);
		await migrateRelay(database.driver);
		await migrateRelay(database.driver);
		const store = createSqlClusterStore(database.driver);
		await store.putReplica({ id: "rep_a", url: "http://a", publicKey: "k", startedAt: 1, heartbeatAt: 100 });
		const b = { id: "rep_b", url: "http://b", publicKey: "k", startedAt: 1, heartbeatAt: 50 };
		await store.putReplica(b);
		expect(await store.claimHost("host_1", "rep_a", 10)).toBe(1);
		expect(await store.claimHost("host_1", "rep_b", 11)).toBe(2);
		await store.releaseHost("host_1", "rep_a", 1);
		expect(await store.getOwner("host_1")).toMatchObject({ replicaId: "rep_b", epoch: 2, replica: b });
		expect(await store.claimHost("host_2", "rep_a", 12)).toBe(1);
		// A heartbeat answers with everyone, itself as it now is, and every host held.
		const a = { id: "rep_a", url: "http://a", publicKey: "k", startedAt: 1, heartbeatAt: 101 };
		const { replicas, owners } = await store.putReplica(a);
		expect(replicas).toEqual([a, b]);
		expect(owners.map(({ hostId, replicaId, epoch }) => [hostId, replicaId, epoch]).sort()).toEqual([
			["host_1", "rep_b", 2],
			["host_2", "rep_a", 1],
		]);
		await store.sweepReplicas(60);
		expect(await store.getOwner("host_1")).toBeUndefined();
		// Nobody holds it, and its next claim is still above every one it has had.
		expect((await store.putReplica(a)).owners.map((owner) => owner.hostId)).toEqual(["host_2"]);
		expect(await store.lastEpoch("host_1")).toBe(2);
		expect(await store.claimHost("host_1", "rep_a", 70)).toBe(3);
		await store.releaseHost("host_1", "rep_a", 3);
		expect(await store.getOwner("host_1")).toBeUndefined();
		expect(await store.lastEpoch("host_1")).toBe(3);
		expect(await store.lastEpoch("host_none")).toBeUndefined();
		expect(await store.getOwner("host_2")).toMatchObject({ replicaId: "rep_a" });
		await store.removeReplica("rep_a");
		expect((await store.putReplica(b)).owners).toEqual([]);
	});
});

describe("a host's connection as another replica sees it", () => {
	// Its sandboxes' `hostReachable` on this replica follows its refresh, not the word of the replica that held the
	// connection, which a console here may have read before: so the change is said again from here.
	it("is said again when this replica's refresh sees another gain or lose it, or go with it", async () => {
		const { replica, join } = cluster();
		const a = await replica("rep_a");
		const b = await replica("rep_b");
		const said: string[] = [];
		b.service.useCompute({
			secrets: async () => undefined,
			recordEgress: async () => undefined,
			hostConnection: async (hostId, connected) => {
				said.push(`${hostId} ${connected}`);
			},
		});
		const hostId = await join(a.service);
		const host = new FakeHost(a.service, hostId);
		host.connect();
		await tick();
		// Nothing changed on B until its refresh reads A's claim.
		expect(said).toEqual([]);
		await b.node.tick();
		await tick();
		expect(said).toEqual([`${hostId} true`]);
		expect(b.service.hub.connected(hostId)).toBe(true);
		// Unchanged: nothing said again.
		await b.node.tick();
		await tick();
		expect(said).toHaveLength(1);

		host.connection.closed(1006, "gone");
		await tick();
		await b.node.tick();
		await tick();
		expect(said).toEqual([`${hostId} true`, `${hostId} false`]);
		expect(b.service.hub.connected(hostId)).toBe(false);
	});

	it("is said when the replica holding it goes without a word, once it's stale", async () => {
		let at = 1_000_000;
		const { replica, join } = cluster({ now: () => at });
		const a = await replica("rep_a");
		const b = await replica("rep_b");
		const said: string[] = [];
		b.service.useCompute({
			secrets: async () => undefined,
			recordEgress: async () => undefined,
			hostConnection: async (hostId, connected) => {
				said.push(`${hostId} ${connected}`);
			},
		});
		const hostId = await join(a.service);
		new FakeHost(a.service, hostId).connect();
		await tick();
		await b.node.tick();
		await tick();
		expect(said).toEqual([`${hostId} true`]);
		// A stops heartbeating (it died with the host's connection): past `staleMs`, B's refresh drops it.
		at += 11_000;
		await b.node.tick();
		await tick();
		expect(said).toEqual([`${hostId} true`, `${hostId} false`]);
	});
});

describe("usage ticks passed on to other replicas", () => {
	it("go to each peer one at a time, in the order they came, the oldest dropped past MAX_USAGE_QUEUE", async () => {
		const store = createMemoryClusterStore();
		const sent: string[] = [];
		let inFlight = 0;
		let most = 0;
		let release: () => void = () => undefined;
		const first = new Promise<void>((resolve) => {
			release = resolve;
		});
		const transport: PeerTransport = {
			call: async () => undefined,
			openPort: async () => {
				throw new Error("no");
			},
			rewelcome: async () => undefined,
			disconnect: async () => undefined,
			usage: async (to, hostId, usage) => {
				inFlight += 1;
				most = Math.max(most, inFlight);
				if (sent.length === 0) await first;
				sent.push(`${to.id} ${hostId} ${(usage as { at: number }).at}`);
				inFlight -= 1;
				// One that fails doesn't hold back the rest.
				if ((usage as { at: number }).at === 10) throw new Error("peer gone");
			},
		};
		const node = (id: string) =>
			createReplicaKey().then((key) =>
				createHostCluster({
					store,
					transport,
					replicaId: id,
					url: `http://${id}.internal:8080`,
					key,
					staleMs: 10_000,
					heartbeatMs: 60_000,
					log: () => undefined,
				}),
			);
		const b = await node("rep_b");
		await b.start();
		const a = await node("rep_a");
		await a.start();
		opened.push({ close: () => void a.stop().catch(() => undefined) });
		opened.push({ close: () => void b.stop().catch(() => undefined) });
		for (let at = 1; at <= MAX_USAGE_QUEUE + 3; at += 1) a.shareUsage(at % 2 === 0 ? "host_x" : "host_y", { at });
		release();
		await vi.waitFor(() => expect(sent).toHaveLength(MAX_USAGE_QUEUE + 1));
		expect(most).toBe(1);
		const order = sent.map((each) => Number(each.split(" ")[2]));
		// The first was on its way; of the rest, the newest MAX_USAGE_QUEUE.
		expect(order).toEqual([1, ...Array.from({ length: MAX_USAGE_QUEUE }, (_, index) => index + 4)]);
		expect(sent.every((each) => each.startsWith("rep_b "))).toBe(true);
		// Once drained, the next goes at once.
		a.shareUsage("host_x", { at: 1000 });
		await vi.waitFor(() => expect(sent.at(-1)).toBe("rep_b host_x 1000"));
	});
});

describe("usage ticks from a host held here", () => {
	it("are passed on only once taken here, in order, and not when taking them failed", async () => {
		const { replica, join, sharedUsage } = cluster();
		const a = await replica("rep_a");
		await replica("rep_b");
		const hostId = await join(a.service);
		const pending = new Map<number, { resolve: () => void; reject: (error: Error) => void }>();
		a.service.useCompute({
			secrets: async () => undefined,
			recordEgress: async () => undefined,
			recordUsage: (_, usage) =>
				new Promise<undefined>((resolve, reject) => {
					pending.set(usage.seq ?? 0, { resolve: () => resolve(undefined), reject });
				}),
		});
		await a.node.tick();
		const host = new FakeHost(a.service, hostId, ["usage", "usage-acks"]);
		host.connect();
		await vi.waitFor(() => expect(host.welcomed()).toBe(true));
		const usage = (seq: number) => ({
			seq,
			run: "r1",
			at: 1_793_793_600_000 + seq * 5000,
			intervalMs: 5000,
			host: { cpu: 0.1, memUsedBytes: 1, memTotalBytes: 2, diskUsedBytes: 3, diskTotalBytes: 4 },
			sandboxes: [],
		});
		for (const seq of [1, 2, 3]) host.send({ type: "usage", usage: usage(seq) });
		await vi.waitFor(() => expect(pending.size).toBe(3));
		await tick();
		// Nothing goes on before it is taken here.
		expect(sharedUsage).toEqual([]);
		pending.get(1)?.resolve();
		pending.get(2)?.reject(new Error("store down"));
		pending.get(3)?.resolve();
		await vi.waitFor(() => expect(sharedUsage).toEqual(["rep_b 1", "rep_b 3"]));
	});

	it("are passed on with only the host's own sandboxes, once those are known, whatever the host says of them", async () => {
		const { replica, join, passedOn } = cluster();
		const [a, b] = [await replica("rep_a"), await replica("rep_b")];
		const hostId = await join(a.service);
		let own: ReadonlySet<string> | undefined;
		const taken: unknown[] = [];
		for (const { service } of [a, b]) {
			service.useCompute({
				secrets: async () => undefined,
				recordEgress: async () => undefined,
				recordUsage: async (_, usage, from) => {
					if (from !== undefined) taken.push([usage.sandboxes.map(({ id }) => id), from]);
					return own;
				},
			});
		}
		await a.node.tick();
		const host = new FakeHost(a.service, hostId, ["usage"]);
		host.connect();
		await vi.waitFor(() => expect(host.welcomed()).toBe(true));
		const sandbox = { kind: "microvm", cpu: 0.5, memUsedBytes: 5, memLimitBytes: 6 };
		const usage = {
			at: 1_793_793_600_000,
			intervalMs: 5000,
			host: { cpu: 0.1, memUsedBytes: 1, memTotalBytes: 2, diskUsedBytes: 3, diskTotalBytes: 4 },
			sandboxes: ["sbx-own", "sbx-other"].map((id) => ({ id, ...sandbox })),
			checked: true,
		};
		// Had already, so whose they are wasn't looked up: the other looks, as it does for a replica from before `checked`.
		host.send({ type: "usage", usage });
		await vi.waitFor(() => expect(passedOn).toHaveLength(1));
		own = new Set(["sbx-own"]);
		host.send({ type: "usage", usage });
		await vi.waitFor(() => expect(passedOn).toHaveLength(2));
		for (const each of passedOn) await b.service.recordSharedUsage(hostId, each);
		expect(taken).toEqual([
			[["sbx-own", "sbx-other"], { shared: true }],
			[["sbx-own"], { shared: true, checked: true }],
		]);
	});
});

describe("requests between replicas", () => {
	it("are taken once, signed by a live replica, within the time allowed", async () => {
		let now = 5_000_000;
		const store = createMemoryClusterStore();
		const key = await createReplicaKey();
		const other = await createReplicaKey();
		await store.putReplica({
			id: "rep_a",
			url: "http://a",
			publicKey: key.publicKey,
			startedAt: now,
			heartbeatAt: now,
		});
		const verify = createPeerVerifier({ replicaId: "rep_b", store, staleMs: 10_000, now: () => now });
		const elsewhere = createPeerVerifier({ replicaId: "rep_c", store, staleMs: 10_000, now: () => now });
		const body = JSON.stringify({ hostId: "host_1", method: "sandbox.exec" });
		const toB = { from: "rep_a", to: "rep_b" };
		const signed = await signPeerRequest(key, toB, "call", body, now);
		const request = { replicaId: "rep_a", operation: "call", at: Number(signed.at), nonce: signed.nonce, body };
		expect(await verify({ ...request, signature: signed.signature })).toBe(true);
		// Played again, to it or to another replica, which hasn't seen its nonce.
		expect(await verify({ ...request, signature: signed.signature })).toBe(false);
		expect(await elsewhere({ ...request, signature: signed.signature })).toBe(false);

		const fresh = async (overrides: Partial<typeof request> = {}, signer = key, operation = "call", peers = toB) => {
			const made = await signPeerRequest(signer, peers, operation, body, now);
			return verify({ ...request, at: Number(made.at), nonce: made.nonce, signature: made.signature, ...overrides });
		};
		expect(await fresh()).toBe(true);
		expect(await fresh({ body: `${body} ` })).toBe(false);
		expect(await fresh({ operation: "disconnect" })).toBe(false);
		expect(await fresh({}, other)).toBe(false);
		expect(await fresh({ replicaId: "rep_unknown" })).toBe(false);
		expect(await fresh({}, key, "call", { from: "rep_a", to: "rep_c" })).toBe(false);
		expect(await fresh({ at: now - PEER_SKEW_MS - 1 })).toBe(false);
		// A replica gone stale is no longer believed.
		now += 11_000;
		expect(await fresh()).toBe(false);
	});

	it("have their signer's key imported once, and go by its record as it is for each", async () => {
		const now = 5_000_000;
		const store = createMemoryClusterStore();
		const [first, second] = [await createReplicaKey(), await createReplicaKey()];
		const as = (key: typeof first) =>
			store.putReplica({ id: "rep_a", url: "http://a", publicKey: key.publicKey, startedAt: now, heartbeatAt: now });
		const verify = createPeerVerifier({ replicaId: "rep_b", store, staleMs: 10_000, now: () => now });
		const request = async (signer: typeof first, hostId?: string) => {
			const signed = await signPeerRequest(signer, { from: "rep_a", to: "rep_b" }, "usage", "{}", now);
			const { nonce, signature } = signed;
			const of = hostId === undefined ? {} : { hostId };
			return verify({ replicaId: "rep_a", operation: "usage", at: now, nonce, body: "{}", signature, ...of });
		};
		const imports = vi.spyOn(crypto.subtle, "importKey");
		try {
			await as(first);
			for (let sent = 0; sent < 3; sent += 1) expect(await request(first)).toBe(true);
			expect(imports).toHaveBeenCalledTimes(1);
			// Another key on its record: the one it replaced is refused at once.
			await as(second);
			expect(await request(first)).toBe(false);
			expect(await request(second)).toBe(true);
			expect(imports).toHaveBeenCalledTimes(2);

			// Speaking for a host: only one it holds.
			const epoch = await store.claimHost("host_1", "rep_a", now);
			// Who signed it comes with who holds the host, in one read.
			const [holders, signers] = [vi.spyOn(store, "getOwner"), vi.spyOn(store, "getReplica")];
			expect(await request(second, "host_1")).toBe(true);
			expect([holders.mock.calls.length, signers.mock.calls.length]).toEqual([1, 0]);
			expect(await request(first, "host_1")).toBe(false);
			await store.releaseHost("host_1", "rep_a", epoch);
			expect(await request(second, "host_1")).toBe("elsewhere");
			await store.claimHost("host_1", "rep_c", now);
			expect(await request(second, "host_1")).toBe("elsewhere");

			// Stopped: its next request is refused.
			await store.removeReplica("rep_a");
			expect(await request(second)).toBe(false);
			expect(await request(second, "host_1")).toBe(false);
		} finally {
			imports.mockRestore();
		}
	});
});

describe("idle cluster statement budget", () => {
	// Each refresh is the heartbeat and all it reads: one statement in Postgres, two in SQLite. It was two or three, and
	// two more every 30 s to sweep: 28 a minute alone, and 94 each of several.
	it.each([
		{ kind: nodeSqliteDatabase, each: 2 },
		{ kind: pgliteDatabase, each: 1 },
	])(
		"slows ticks while alone, yet notices a second replica and moved host immediately ($kind.name)",
		{
			timeout: pgliteDatabase.testTimeoutMs,
		},
		async ({ kind, each }) => {
			const database = await kind.open();
			opened.push({ close: () => void database.close() });
			await migrateHosts(database.driver);
			await migrateRelay(database.driver);

			let statements = 0;
			const counting: SqlDriver = {
				dialect: database.driver.dialect,
				async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
					statements += 1;
					return database.driver.query<Row>(sql, params);
				},
				async batch(stmts) {
					statements += stmts.length;
					return database.driver.batch(stmts);
				},
			};
			const store = createSqlClusterStore(counting);
			const keyA = await createReplicaKey();
			const keyB = await createReplicaKey();

			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
			/** Moves the clock on a step at a time, the database answering after each. */
			const pass = async (ms: number) => {
				for (let gone = 0; gone < ms; gone += 100) {
					await vi.advanceTimersByTimeAsync(100);
					for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => setImmediate(resolve));
				}
			};
			try {
				const replicas = new Map<string, HostCluster>();
				const transport: PeerTransport = {
					call: async () => undefined,
					openPort: async () => {
						throw new Error("no");
					},
					rewelcome: async () => undefined,
					disconnect: async () => undefined,
					wake: async (peer) => {
						await replicas.get(peer.id)?.tick();
					},
				};
				const hosts = createMemoryHostStore();
				const a = createHostCluster({
					store,
					transport,
					replicaId: "rep_a",
					url: "http://a.internal:8080",
					key: keyA,
					now: () => Date.now(),
					log: () => undefined,
				});
				replicas.set("rep_a", a);
				const serviceA = createHostsService({
					store: hosts,
					publicUrl: "https://kantel.example.com",
					clock: { now: () => Date.now() },
					cluster: a,
					log: () => undefined,
				});
				opened.push(serviceA);
				await a.start();
				opened.push({ close: () => void a.stop().catch(() => undefined) });

				// Warm up past `staleMs` so steady-state sweeping behaviour is measured.
				await pass(15_000);
				statements = 0;
				await pass(60_000);
				const idleStatementsPerMinute = statements;
				expect(idleStatementsPerMinute, `idle solo statements/min: ${idleStatementsPerMinute}`).toBe(12 * each);

				// A second replica starts right after a tick: A notices it within 2 s (actually immediately via wake) and switches to 2 s ticks.
				const b = createHostCluster({
					store,
					transport,
					replicaId: "rep_b",
					url: "http://b.internal:8080",
					key: keyB,
					now: () => Date.now(),
					log: () => undefined,
				});
				replicas.set("rep_b", b);
				const serviceB = createHostsService({
					store: hosts,
					publicUrl: "https://kantel.example.com",
					clock: { now: () => Date.now() },
					cluster: b,
					log: () => undefined,
				});
				opened.push(serviceB);
				await b.start();
				opened.push({ close: () => void b.stop().catch(() => undefined) });
				await pass(100);
				expect(a.hasPeers()).toBe(true);
				expect(b.hasPeers()).toBe(true);
				statements = 0;
				await pass(60_000);
				expect(statements, `idle statements/min of two: ${statements}`).toBe(2 * 30 * each);

				// A host connected to A reconnects to B: A closes its stale socket within 2 s.
				const token = await serviceA.createJoinToken({ name: "box" });
				const { hostId } = await serviceA.register({ token: token.token, facts: facts() });
				const onA = new FakeHost(serviceA, hostId);
				onA.connect();
				await pass(100);
				const onB = new FakeHost(serviceB, hostId);
				onB.connect();
				await pass(2_000);
				expect(onA.closedWith?.code).toBe(4008);

				// Once B stops cleanly and the host disconnects, A returns to the quiet solo cadence.
				onB.connection.closed(1000, "done");
				await b.stop();
				await pass(2_500);
				expect(a.hasPeers()).toBe(false);
				statements = 0;
				await pass(60_000);
				expect(statements, `solo statements/min after peer stops: ${statements}`).toBe(12 * each);
			} finally {
				vi.useRealTimers();
			}
		},
	);
});
