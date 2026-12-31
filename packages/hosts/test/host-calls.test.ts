// A host's link that drops and is back moments later is no event for the calls under way (host-calls.ts): whatever
// point it drops at, each is answered, and what changes something is done once. By the compute API, as people and
// agents call it.
import { createKantelClient } from "@kantel/api/sdk";
import { createComputeApi, joinTokenSpender } from "@kantel/compute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import { createHostCluster, createMemoryClusterStore, createReplicaKey, type PeerTransport } from "../src/cluster.ts";
import { HostCallError } from "../src/host-call-error.ts";
import { createReliableHub, replayOf } from "../src/host-calls.ts";
import type { HostHub } from "../src/hub.ts";
import { OPEN_TIMEOUT_MS, type PortSink, type PortStream } from "../src/hub-streams.ts";
import { encodeStreamFrame, FILE_STREAM_FRAMES_MAX, HOST_FEATURES, HostMethods } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { FakeHost } from "./fake-host.ts";

const ROOT = { userId: "usr_root", name: "Root", superAdmin: true };
const OLD = [HOST_FEATURES.egressPolicy, HOST_FEATURES.guestHealth, HOST_FEATURES.execControl];
const NEW = [...OLD, HOST_FEATURES.operations];
const POINTS = ["unsent", "received", "done"] as const;
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

async function setup(features: readonly string[] = NEW, reconnectWaitMs = 2_000) {
	const store = createMemoryHostStore();
	const service = createHostsService({
		store,
		publicUrl: "https://kantel.test",
		log: () => undefined,
		reconnectWaitMs,
	});
	const backend = createHostBackend({
		hosts: service,
		publicUrl: "https://kantel.test",
		tickets: createTunnelTickets(createMemoryRelayStore()),
	});
	const api = createComputeApi({
		backend,
		authenticatePerson: async (request) => (request.headers.get("authorization") === "Bearer root" ? ROOT : undefined),
		fetch: async () => new Response(null, { status: 204 }),
		publicUrl: "https://kantel.test",
	});
	service.useJoinTokens(joinTokenSpender(api.store));
	service.useCompute({
		secrets: async () => undefined,
		recordEgress: async () => undefined,
		reportExit: (...report) => api.service.reportExit(...report),
		hostConnection: (...report) => api.service.reportHostConnection(...report),
	});
	closers.push(
		() => service.close(),
		() => api.close(),
	);
	const root = createKantelClient({
		baseUrl: "https://kantel.test/v1",
		token: "root",
		fetch: (input, init) =>
			api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
	});
	const token = await root.createHostJoinToken({ name: "box" });
	const { hostId } = await service.register({ token: token.token });
	const host = new FakeHost(service, hostId, features);
	host.connect();
	await vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(true));
	return { api, root, service, backend, store, hostId, host };
}

/** The link drops once, at `point`, under the first call of `method`. */
function cutOnce(host: FakeHost, method: string, point: (typeof POINTS)[number]) {
	let cut = false;
	host.cut = (message) => {
		if (cut || message.method !== method) return undefined;
		cut = true;
		return point;
	};
	return () => cut;
}

const doneOf = (host: FakeHost, method: string) => host.done.filter((each) => each === method).length;

describe.each(POINTS)("a link that drops with a call %s", (point) => {
	it("answers a create, made once", async () => {
		const { root, host } = await setup();
		const cut = cutOnce(host, HostMethods.create, point);
		const sandbox = await root.createSandbox({ type: "microvm", wait: true });
		expect(cut()).toBe(true);
		expect(sandbox.state).toBe("running");
		expect(doneOf(host, HostMethods.create)).toBe(1);
	});

	it("answers a create on a host that keeps no operations, by the sandbox it has", async () => {
		const { root, host } = await setup(OLD);
		host.refuse = (method, params) =>
			method === HostMethods.create && host.sandboxes.has(String(params.sandboxId))
				? { code: "conflict", message: "already exists on this host" }
				: undefined;
		cutOnce(host, HostMethods.create, point);
		expect((await root.createSandbox({ type: "microvm", wait: true })).state).toBe("running");
		expect(host.sandboxes.size).toBe(1);
	});

	it.each([
		["stop", HostMethods.stop, NEW],
		["start", HostMethods.start, NEW],
		["stop", HostMethods.stop, OLD],
		["start", HostMethods.start, OLD],
	] as const)("carries out a %s (%s) without its sandbox ending in error", async (_name, method, features) => {
		const { api, root, host } = await setup(features);
		const { id } = await root.createSandbox({ type: "microvm", wait: true });
		if (method === HostMethods.stop) cutOnce(host, method, point);
		await root.stopSandbox(id);
		await api.service.idle();
		expect((await root.getSandbox(id)).state).toBe("stopped");
		if (method === HostMethods.start) cutOnce(host, method, point);
		await root.startSandbox(id);
		await api.service.idle();
		expect((await root.getSandbox(id)).state).toBe("running");
		if (features === NEW) expect(doneOf(host, method)).toBe(1);
	});

	it("answers a command, run once", async () => {
		const { root, host } = await setup();
		const { id } = await root.createSandbox({ type: "microvm", wait: true });
		cutOnce(host, HostMethods.exec, point);
		const command = await root.runCommand(id, { command: "make" });
		expect(command).toMatchObject({ state: "exited", exitCode: 0, stdout: "hi\n" });
		expect(doneOf(host, HostMethods.exec)).toBe(1);
	});

	it.each([
		["a write", HostMethods.fileWrite, { path: "/a", data: "" }, { ok: true }],
		["a save", HostMethods.snapshotSave, { snapshotId: "snap_1" }, { id: "snap_1", sizeBytes: 1 }],
	])("does %s once", async (_name, method, params, answer) => {
		const { service, root, host } = await setup();
		const { id } = await root.createSandbox({ type: "microvm", wait: true });
		host.answer = (each) => (each === method ? answer : undefined);
		cutOnce(host, method, point);
		await expect(service.sandboxes.call(id, method, params)).resolves.toEqual(answer);
		expect(doneOf(host, method)).toBe(1);
	});

	it("answers a read, of a host that keeps no operations too", async () => {
		const { root, service, host } = await setup(OLD);
		const { id } = await root.createSandbox({ type: "microvm", wait: true });
		cutOnce(host, HostMethods.fileList, point);
		await expect(service.sandboxes.call(id, HostMethods.fileList, { path: "/" })).resolves.toEqual({ entries: [] });
	});

	it("opens a file and a port", async () => {
		const { root, service, host } = await setup(OLD);
		const { id } = await root.createSandbox({ type: "microvm", wait: true });
		host.files.set("/a", new TextEncoder().encode("contents"));
		cutOnce(host, HostMethods.fileOpen, point);
		const read: string[] = [];
		const ended = new Promise<string>((resolve) => {
			void service.sandboxes.openFile(
				id,
				{ path: "/a", op: "read" },
				{ data: (bytes) => read.push(new TextDecoder().decode(bytes)), end: resolve },
			);
		});
		expect(await ended).toBe("ok 8");
		expect(read.join("")).toBe("contents");
		cutOnce(host, HostMethods.portOpen, point);
		const ends: string[] = [];
		const port = await service.sandboxes.openPort(id, 80, { data: () => undefined, end: (why) => ends.push(why) });
		port.write(new Uint8Array([1]));
		expect(ends).toEqual([]);
	});
});

describe("a call whose host's link drops", () => {
	it("isn't done again by a host that keeps no operations, and says what came of it isn't known", async () => {
		const { root, service, host } = await setup(OLD);
		const { id } = await root.createSandbox({ type: "microvm", wait: true });
		cutOnce(host, HostMethods.fileWrite, "done");
		await expect(service.sandboxes.call(id, HostMethods.fileWrite, { path: "/a", data: "" })).rejects.toMatchObject({
			code: "unavailable",
			message: expect.stringMatching(/disconnected/),
		});
		expect(doneOf(host, HostMethods.fileWrite)).toBe(1);
	});

	it("isn't done again by a host that restarted since, which may have done it before", async () => {
		const { root, service, hostId, host } = await setup();
		await root.createSandbox({ type: "microvm", wait: true });
		cutOnce(host, HostMethods.snapshotSave, "done");
		const drop = host.drop.bind(host);
		host.drop = () => {
			host.run = "run_2";
			drop();
		};
		const error = await service.hub.call(hostId, HostMethods.snapshotSave, {}).catch((failed: unknown) => failed);
		expect(error).toBeInstanceOf(HostCallError);
		expect(error).toMatchObject({ unanswered: true, disconnected: true });
		expect(doneOf(host, HostMethods.snapshotSave)).toBe(1);
	});

	it("is answered through several drops, and given up on when the link drops under every try", async () => {
		const { service, hostId, host } = await setup();
		let left = 3;
		host.cut = () => (left-- > 0 ? "done" : undefined);
		await expect(service.hub.call(hostId, HostMethods.snapshotList, {})).resolves.toBeDefined();
		host.cut = () => "done";
		await expect(service.hub.call(hostId, HostMethods.snapshotList, {})).rejects.toMatchObject({ unanswered: true });
	});

	it("fails once the host has been away for the wait, and those after it at once", async () => {
		const { service, hostId, host } = await setup(NEW, 300);
		host.connection.closed(1006, "gone");
		const began = Date.now();
		await expect(service.hub.call(hostId, HostMethods.snapshotList, {})).rejects.toMatchObject({ disconnected: true });
		expect(Date.now() - began).toBeGreaterThanOrEqual(250);
		const after = Date.now();
		await expect(service.hub.call(hostId, HostMethods.snapshotList, {})).rejects.toMatchObject({ disconnected: true });
		expect(Date.now() - after).toBeLessThan(100);
	});

	it("stops waiting when its caller does", async () => {
		const { service, hostId, host } = await setup(NEW, 5_000);
		host.connection.closed(1006, "gone");
		const caller = new AbortController();
		const began = Date.now();
		const call = service.hub.call(hostId, HostMethods.snapshotList, {}, { signal: caller.signal });
		setTimeout(() => caller.abort(), 30);
		await expect(call).rejects.toBeInstanceOf(HostCallError);
		expect(Date.now() - began).toBeLessThan(1_000);
	});

	it("waits for a host its gateway hasn't heard from since it started, not for one long gone", async () => {
		const { store, hostId } = await setup();
		const restarted = createHostsService({ store, publicUrl: "https://kantel.test", log: () => undefined });
		closers.push(() => restarted.close());
		const back = new FakeHost(restarted, hostId, NEW);
		setTimeout(() => back.connect(), 50);
		await expect(restarted.hub.call(hostId, HostMethods.snapshotList, {})).resolves.toBeDefined();

		await store.updateHost(hostId, (host) => ({ ...host, lastSeenAt: Date.now() - 3_600_000 }));
		const later = createHostsService({ store, publicUrl: "https://kantel.test", log: () => undefined });
		closers.push(() => later.close());
		const began = Date.now();
		await expect(later.hub.call(hostId, HostMethods.snapshotList, {})).rejects.toMatchObject({ disconnected: true });
		expect(Date.now() - began).toBeLessThan(1_000);
	});

	it("takes sandboxes made while every host is on its way back", async () => {
		const { root, host } = await setup();
		host.drop(100);
		const sandbox = await root.createSandbox({ type: "microvm", wait: true });
		expect(sandbox.state).toBe("running");
		host.drop(100);
		expect((await root.runCommand(sandbox.id, { command: "true" })).state).toBe("exited");
	});

	it("is said lost when its gateway went and the host then failed to make it", async () => {
		const { store, service, hostId, host } = await setup();
		const at = Date.now();
		await store.putPlacement({
			sandboxId: "sbx-making",
			hostId,
			tier: "microvm",
			size: "default",
			vcpus: 2,
			memoryMiB: 2048,
			diskGiB: 20,
			state: "starting",
			createdAt: at,
			updatedAt: at,
		});
		host.sandboxes.set("sbx-making", {
			id: "sbx-making",
			tier: "microvm",
			size: "default",
			state: "starting",
			createdAt: at,
		});
		host.hold = (method) => {
			if (method !== HostMethods.get) return undefined;
			host.sandboxes.delete("sbx-making");
			return Promise.resolve();
		};
		host.drop();
		await vi.waitFor(async () => expect((await service.sandboxes.placement("sbx-making"))?.state).toBe("lost"));
	});
});

describe("a file read as a stream when its host's link drops", () => {
	const text = async (body: ReadableStream<Uint8Array>) => new Response(body).text();
	const reading = async () => {
		const ready = await setup([...NEW, HOST_FEATURES.fileStreams]);
		const { id } = await ready.root.createSandbox({ type: "microvm", wait: true });
		// More than its window, so what is left waits for the reader.
		ready.host.files.set("/a", new TextEncoder().encode("x".repeat(6 * 1024 * 1024)));
		ready.host.chunkBytes = 512 * 1024;
		return { ...ready, id };
	};

	it("is read again while none of it has been taken", async () => {
		const { backend, host, id } = await reading();
		const { body, size } = (await backend.readFileStream?.(id, "/a")) ?? {};
		if (body === undefined) throw new Error("no stream");
		host.drop();
		await new Promise((resolve) => setTimeout(resolve, 5));
		const read = await text(body);
		expect(read.length).toBe(size);
	});

	it("fails when it is another size by then, though all of it came at once", async () => {
		const { backend, host, id } = await reading();
		const { body } = (await backend.readFileStream?.(id, "/a")) ?? {};
		if (body === undefined) throw new Error("no stream");
		host.files.set("/a", new TextEncoder().encode("short"));
		host.drop();
		await expect(text(body)).rejects.toThrow();
	});

	it("is held to its window as it is read again, and closed if its reader leaves meanwhile", async () => {
		const { backend, host, id } = await reading();
		const first = await backend.readFileStream?.(id, "/a");
		host.ignoreWindow = true;
		host.drop();
		await expect(text(first?.body as ReadableStream<Uint8Array>)).rejects.toMatchObject({ code: "unavailable" });

		host.ignoreWindow = false;
		const second = await backend.readFileStream?.(id, "/a");
		let open: () => void = () => undefined;
		host.hold = (method) =>
			method !== HostMethods.fileOpen
				? undefined
				: new Promise((resolve) => {
						open = resolve;
					});
		const opened = host.calls.length;
		host.drop();
		await vi.waitFor(() =>
			expect(host.calls.slice(opened).some(({ method }) => method === HostMethods.fileOpen)).toBe(true),
		);
		await second?.body.cancel();
		open();
		await vi.waitFor(() => expect(host.aborted).toHaveLength(1));
	});

	it("fails once some of it has, rather than join two reads that may differ", async () => {
		const { backend, host, id } = await reading();
		const { body } = (await backend.readFileStream?.(id, "/a")) ?? {};
		if (body === undefined) throw new Error("no stream");
		const reader = body.getReader();
		await reader.read();
		host.drop();
		await expect(
			(async () => {
				while (!(await reader.read()).done);
			})(),
		).rejects.toMatchObject({ code: "unavailable" });
	});
});

describe("a call's time limit", () => {
	it("covers the wait for its host, and what it leaves is what a send has", async () => {
		const { service, hostId, host } = await setup(NEW, 5_000);
		host.connection.closed(1006, "gone");
		const began = Date.now();
		await expect(service.hub.call(hostId, HostMethods.stop, {}, { timeoutMs: 100 })).rejects.toBeInstanceOf(
			HostCallError,
		);
		expect(Date.now() - began).toBeLessThan(1_000);
		// Back too late: it is never sent.
		host.connect();
		await vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(true));
		expect(doneOf(host, HostMethods.stop)).toBe(0);
	});

	it.each(["unsent", "received"] as const)(
		"is never waited with nor asked again where it is once only, %s",
		async (at) => {
			const { service, hostId, host } = await setup(NEW, 5_000);
			cutOnce(host, HostMethods.delete, at);
			await expect(
				service.hub.call(hostId, HostMethods.delete, { sandboxId: "sbx-1" }, { once: true }),
			).rejects.toMatchObject({ disconnected: true });
			await vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(true));
			expect(host.calls.filter((call) => call.method === HostMethods.delete)).toHaveLength(at === "unsent" ? 0 : 1);
		},
	);

	it("is still unanswered when it ends before the host is back", async () => {
		const { service, hostId, host } = await setup(NEW, 5_000);
		host.returnsInMs = 400;
		cutOnce(host, HostMethods.stop, "received");
		await expect(service.hub.call(hostId, HostMethods.stop, {}, { timeoutMs: 100 })).rejects.toMatchObject({
			unanswered: true,
		});
		await vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(true));
		expect(host.calls.filter((call) => call.method === HostMethods.stop)).toHaveLength(1);
	});

	it.each(["its time limit", "its caller"])("ends at %s while what it keeps is still being put right", async (what) => {
		const { service, hostId, host } = await setup(NEW, 5_000);
		cutOnce(host, HostMethods.create, "received");
		const caller = new AbortController();
		const began = Date.now();
		const asked = new Promise<void>((resolve) => setTimeout(resolve, 150));
		void asked.then(() => what === "its caller" && caller.abort());
		await expect(
			service.hub.call(
				hostId,
				HostMethods.create,
				{ sandboxId: "sbx-1" },
				{
					timeoutMs: what === "its caller" ? 10_000 : 200,
					signal: caller.signal,
					onAskAgain: () => new Promise(() => undefined),
				},
			),
		).rejects.toMatchObject({ unanswered: true });
		expect(Date.now() - began).toBeLessThan(2_000);
	});

	it("covers what an older host is asked of a create it had made", async () => {
		const { service, hostId, host } = await setup(OLD, 5_000);
		host.refuse = (method) => (method === HostMethods.create ? { code: "conflict", message: "exists" } : undefined);
		host.hold = (method) => (method === HostMethods.get ? new Promise(() => undefined) : undefined);
		cutOnce(host, HostMethods.create, "unsent");
		const began = Date.now();
		await expect(
			service.hub.call(hostId, HostMethods.create, { sandboxId: "sbx-1" }, { timeoutMs: 300 }),
		).rejects.toMatchObject({ unanswered: true, disconnected: true });
		expect(Date.now() - began).toBeLessThan(2_000);
	});
});

describe("what a create keeps when it can't be asked again", () => {
	it("is its placement: a store that fails meanwhile says nothing of the create", async () => {
		const { service, store, hostId, host } = await setup();
		const cut = cutOnce(host, HostMethods.create, "received");
		const update = store.updatePlacement.bind(store);
		let failed = 0;
		store.updatePlacement = async (id, change) => {
			// Its host back, the create looks at its placement before it asks again.
			if (!cut() || !service.hub.connected(hostId)) return update(id, change);
			failed += 1;
			throw new Error("no database");
		};
		await expect(service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-kept" })).rejects.toMatchObject({
			code: "unavailable",
		});
		expect(failed).toBe(1);
		expect(await store.getPlacement("sbx-kept")).toBeDefined();
	});
});

describe("a host another replica holds, still said to be connected", () => {
	it("is tried at a pace, not in a tight loop, and answers once it is back", async () => {
		let sends = 0;
		let back = false;
		const gone = () => new HostCallError({ code: "unavailable", message: "not connected" }, { disconnected: true });
		const stale = {
			connected: () => true,
			call: async () => {
				sends += 1;
				if (!back) throw gone();
				return "answered";
			},
			openPort: async () => {
				sends += 1;
				if (!back) throw gone();
				return { stream: 1, write: () => undefined, close: () => undefined };
			},
		} as unknown as HostHub;
		const { hub } = createReliableHub(stale, {
			host: async () => ({ revoked: false, lastSeenAt: Date.now() }),
			now: () => Date.now(),
			callTimeoutMs: 5_000,
			closing: new AbortController().signal,
			waitMs: 600,
		});
		setTimeout(() => {
			back = true;
		}, 300);
		await expect(hub.call("host_1", HostMethods.stop, {})).resolves.toBe("answered");
		expect(sends).toBeLessThan(8);
		back = false;
		sends = 0;
		setTimeout(() => {
			back = true;
		}, 300);
		await expect(
			hub.openPort("host_1", "sbx", 80, { data: () => undefined, end: () => undefined }),
		).resolves.toBeDefined();
		expect(sends).toBeLessThan(8);
		back = false;
		await expect(hub.call("host_1", HostMethods.stop, {})).rejects.toMatchObject({ disconnected: true });
	});
});

describe("a host that sends before its stream is open", () => {
	it("is held to a file's window: past it the opening is refused, and nothing is kept", async () => {
		const { root, service, host } = await setup();
		const { id } = await root.createSandbox({ type: "microvm", wait: true });
		host.hold = (method) => {
			if (method !== HostMethods.fileOpen) return undefined;
			const stream = Number(host.calls.at(-1)?.params.stream);
			for (let n = 0; n < 16; n += 1) host.connection.receive(encodeStreamFrame(stream, new Uint8Array(1024 * 1024)));
			return new Promise(() => undefined);
		};
		const taken: number[] = [];
		await expect(
			service.sandboxes.openFile(
				id,
				{ path: "/a", op: "read" },
				{ data: (bytes) => taken.push(bytes.length), end: () => undefined },
			),
		).rejects.toMatchObject({ message: expect.stringMatching(/before the stream opened/) });
		expect(taken).toEqual([]);
	});

	it("is held to as many frames as an open stream keeps, however small", async () => {
		const { root, service, host } = await setup();
		const { id } = await root.createSandbox({ type: "microvm", wait: true });
		const opening = (frames: number) => {
			host.hold = (method) => {
				if (method !== HostMethods.fileOpen) return undefined;
				const stream = Number(host.calls.at(-1)?.params.stream);
				for (let n = 0; n < frames; n += 1) host.connection.receive(encodeStreamFrame(stream, new Uint8Array(1)));
				return Promise.resolve();
			};
			return service.sandboxes.openFile(
				id,
				{ path: "/a", op: "read" },
				{ data: () => (taken += 1), end: () => undefined },
			);
		};
		host.files.set("/a", new Uint8Array());
		let taken = 0;
		await opening(FILE_STREAM_FRAMES_MAX);
		expect(taken).toBe(FILE_STREAM_FRAMES_MAX);
		taken = 0;
		await expect(opening(FILE_STREAM_FRAMES_MAX + 1)).rejects.toMatchObject({
			message: expect.stringMatching(/before the stream opened/),
		});
		expect(taken).toBe(0);
	});

	it("never has an error thrown at the socket that delivers it, nor at a teardown", async () => {
		let sink: PortSink | undefined;
		const holding = {
			connected: () => true,
			openPort: (_host: string, _sandbox: string, _port: number, given: PortSink) => {
				sink = given;
				return new Promise(() => undefined);
			},
		} as unknown as HostHub;
		const { hub } = createReliableHub(holding, {
			host: async () => undefined,
			now: () => Date.now(),
			callTimeoutMs: 5_000,
			closing: new AbortController().signal,
		});
		const opening = hub.openPort("host_1", "sbx", 80, { data: () => undefined, end: () => undefined });
		await vi.waitFor(() => expect(sink).toBeDefined());
		expect(() => {
			sink?.data(new Uint8Array(2 * 1024 * 1024));
			sink?.data(new Uint8Array(1));
			sink?.end("the host disconnected");
		}).not.toThrow();
		await expect(opening).rejects.toThrow(/before the stream opened/);
	});

	it("tells every stream its host went, though one of them fails", async () => {
		const { root, service, host } = await setup();
		const { id } = await root.createSandbox({ type: "microvm", wait: true });
		const ends: string[] = [];
		const failing = () => {
			throw new Error("its client is gone");
		};
		await service.sandboxes.openPort(id, 80, { data: () => undefined, end: failing });
		await service.sandboxes.openPort(id, 81, { data: () => undefined, end: (why) => ends.push(why) });
		expect(() => host.connection.closed(1006, "")).not.toThrow();
		await vi.waitFor(() => expect(ends).toEqual(["the host disconnected"]));
	});
});

describe("what may be asked again", () => {
	it("is said of every call Kantel makes, and only the streams' and the host's update never are", () => {
		const fromHosts: readonly string[] = [
			HostMethods.secretsFetch,
			HostMethods.envFetch,
			HostMethods.signingFetch,
			HostMethods.bucketFetch,
			HostMethods.diskLocate,
		];
		const once = Object.values(HostMethods).filter(
			(method) => !fromHosts.includes(method) && replayOf(method) === "once",
		);
		expect(once.sort()).toEqual([HostMethods.hostUpdate, HostMethods.portOpen, HostMethods.fileOpen].sort());
	});
});

describe("the time limit of a call sent on by another replica", () => {
	/** A gateway whose hosts are all another replica's, which takes `lookupMs` to find; what is sent on is kept. */
	async function routed(lookupMs: () => number, answer: (signal?: AbortSignal) => Promise<unknown>) {
		const sent: { method: string; timeoutMs?: number }[] = [];
		const store = createMemoryClusterStore();
		const peer = { id: "rep_b", url: "http://b.test", publicKey: "", startedAt: 0, heartbeatAt: Date.now() };
		await store.putReplica(peer);
		await store.claimHost("host_1", peer.id, Date.now());
		const cluster = createHostCluster({
			replicaId: "rep_a",
			url: "http://a.test",
			key: await createReplicaKey(),
			store: {
				...store,
				async getOwner(hostId) {
					await new Promise((resolve) => setTimeout(resolve, lookupMs()));
					return store.getOwner(hostId);
				},
			},
			transport: {
				async call(...[, , method, , { timeoutMs, signal }]: Parameters<PeerTransport["call"]>) {
					sent.push({ method, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
					return answer(signal);
				},
				async openPort() {
					sent.push({ method: HostMethods.portOpen });
					return (await answer()) as PortStream;
				},
			} as unknown as PeerTransport,
		});
		const elsewhere = { connected: () => false } as unknown as HostHub;
		const { hub } = createReliableHub(
			// Said to be connected, as a host another replica holds is once this one has read so.
			{ ...cluster.route(elsewhere), connected: () => true },
			{
				host: async () => ({ revoked: false, lastSeenAt: Date.now() }),
				now: () => Date.now(),
				callTimeoutMs: 5_000,
				closing: new AbortController().signal,
			},
		);
		return { hub, sent };
	}
	const gone = () =>
		new HostCallError({ code: "unavailable", message: "gone", unanswered: true }, { disconnected: true, run: "run_1" });

	it("covers finding that replica: past it nothing is sent", async () => {
		const { hub, sent } = await routed(
			() => 300,
			async () => "answered",
		);
		const began = Date.now();
		await expect(hub.call("host_1", HostMethods.stop, {}, { timeoutMs: 80 })).rejects.toMatchObject({
			code: "timeout",
			unanswered: false,
		});
		expect(Date.now() - began).toBeLessThan(280);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(sent).toEqual([]);
	});

	it("covers it when the call is asked again too, which is then still unanswered", async () => {
		let lookups = 0;
		const { hub, sent } = await routed(
			() => (lookups++ === 0 ? 0 : 400),
			async () => {
				throw gone();
			},
		);
		await expect(hub.call("host_1", HostMethods.stop, {}, { timeoutMs: 200 })).rejects.toMatchObject({
			unanswered: true,
			disconnected: true,
		});
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(sent).toHaveLength(1);
	});

	it("covers an answer that never comes, whether or not what sent it ends with it", async () => {
		for (const heeds of [true, false]) {
			const { hub } = await routed(
				() => 0,
				(signal) =>
					new Promise((_, reject) => {
						if (!heeds) return;
						signal?.addEventListener("abort", () =>
							reject(new HostCallError({ code: "timeout", message: "The call was aborted", unanswered: true })),
						);
					}),
			);
			await expect(hub.call("host_1", HostMethods.stop, {}, { timeoutMs: 60 })).rejects.toMatchObject({
				code: "timeout",
				message: `${HostMethods.stop} took longer than 60 ms`,
				unanswered: true,
			});
			const caller = new AbortController();
			setTimeout(() => caller.abort(), 60);
			await expect(hub.call("host_1", HostMethods.stop, {}, { signal: caller.signal })).rejects.toMatchObject({
				message: `${HostMethods.stop} was aborted`,
				unanswered: true,
			});
		}
	});

	it("covers opening a port there, which is closed if it opens yet", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		try {
			let opens: (stream: PortStream) => void = () => undefined;
			const { hub, sent } = await routed(
				() => 0,
				() =>
					new Promise((resolve) => {
						opens = resolve as typeof opens;
					}),
			);
			const sink = { data: vi.fn(), end: vi.fn() };
			const failed = hub.openPort("host_1", "sbx", 80, sink).catch((error: unknown) => error);
			await vi.advanceTimersByTimeAsync(OPEN_TIMEOUT_MS + 10);
			expect(await failed).toMatchObject({ code: "timeout" });
			expect(sent).toHaveLength(1);
			const close = vi.fn();
			opens({ stream: 1, write: () => undefined, close });
			await vi.advanceTimersByTimeAsync(0);
			expect(close).toHaveBeenCalled();
			expect(sink.end).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});
