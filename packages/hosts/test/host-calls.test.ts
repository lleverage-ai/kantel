// A host's link that drops and is back moments later is no event for the calls under way (host-calls.ts): whatever
// point it drops at, each is answered, and what changes something is done once. By the compute API, as people and
// agents call it.
import { createKantelClient } from "@kantel/api/sdk";
import { createComputeApi, joinTokenSpender } from "@kantel/compute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import { replayOf } from "../src/host-calls.ts";
import { HostCallError } from "../src/hub.ts";
import { HOST_FEATURES, HostMethods } from "../src/protocol.ts";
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
		["a write", HostMethods.fileWrite],
		["a save", HostMethods.snapshotSave],
	])("does %s once", async (_name, method) => {
		const { service, root, host } = await setup();
		const { id } = await root.createSandbox({ type: "microvm", wait: true });
		host.answer = (each) => (each === method ? { ok: true } : undefined);
		cutOnce(host, method, point);
		await expect(service.sandboxes.call(id, method, { path: "/a", data: "" })).resolves.toEqual({ ok: true });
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
		const read = await text(body);
		expect(read.length).toBe(size);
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
