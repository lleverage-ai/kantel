// What becomes of a sandbox's exposed ports as it moves to another host, end to end through the compute API, the hosts
// service and the ports' router with fake kantel-hosts: each keeps its URL and token wherever the move leaves it, and a
// request meanwhile is told it is moving, or answered by the one host that runs it.
import { createKantelClient } from "@kantel/api/sdk";
import { type ComputeApi, createComputeApi, joinTokenSpender } from "@kantel/compute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import { createPortRouter } from "../src/ports.ts";
import { encodeStreamFrame, HOST_FEATURES } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { FakeHost } from "./fake-host.ts";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

const MOVES = [
	HOST_FEATURES.mesh,
	HOST_FEATURES.sandboxMove,
	HOST_FEATURES.egressPolicy,
	HOST_FEATURES.sandboxMoveRunning,
	HOST_FEATURES.sandboxMoveMemory,
];

type Params = { readonly [key: string]: unknown };

async function setup() {
	const clock = { at: Date.now() };
	const now = () => clock.at;
	const service = createHostsService({
		reconnectWaitMs: 0,
		moveReconnectWaitMs: 0,
		heartbeatDeadlineMs: 0,
		store: createMemoryHostStore(),
		publicUrl: "https://kantel.test",
		log: () => undefined,
		clock: { now },
	});
	const relay = createMemoryRelayStore();
	let api: ComputeApi | undefined;
	const router = createPortRouter({
		domain: "kantel-ports.test",
		openPort: (...opening) => service.sandboxes.openPort(...opening),
		store: relay,
		listed: async (...asked) => (await api?.service.portListed(...asked)) ?? false,
		notRunning: async (sandboxId) => api?.service.portNotRunning(sandboxId),
	});
	const backend = createHostBackend({
		hosts: service,
		publicUrl: "https://kantel.test",
		tickets: createTunnelTickets(relay),
		ports: router,
	});
	const gateway = (store?: ComputeApi["store"]) => {
		const made = createComputeApi({
			...(store === undefined ? {} : { store }),
			backend,
			authenticatePerson: async () => ({ userId: "usr_root", name: "Root", superAdmin: true }),
			fetch: async () => new Response(null, { status: 204 }),
			publicUrl: "https://kantel.test",
			stickyDisks: true,
			secretsKey: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
			now,
		});
		closers.push(() => made.close());
		return made;
	};
	const first = gateway();
	api = first;
	service.useJoinTokens(joinTokenSpender(first.store));
	service.useCompute({
		secrets: async () => undefined,
		recordEgress: async () => undefined,
		poolSync: (poolId) => first.service.poolSync(poolId),
		grantKeys: () => first.service.grantKeys(),
		locateDisk: (hostId, params) => first.service.locateDisk(hostId, params),
		grantFetch: (grant) => first.service.grantFetch(grant),
	});
	closers.push(() => service.close());
	const root = createKantelClient({
		baseUrl: "https://kantel.test/v1",
		token: "root",
		fetch: async (input, init) => (await first.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
	});
	const pool = await root.createPool({ name: "agents", sync: true });
	let byte = 1;
	/** A host whose sandboxes answer a request to a port with the host's ID, while they run there. */
	const join = async () => {
		const token = await root.createHostJoinToken({ pool: pool.name });
		const { hostId } = await service.register({ token: token.token });
		const host = new FakeHost(service, hostId, MOVES);
		host.moreFacts = {
			mesh: {
				publicKey: btoa(String.fromCharCode(...new Uint8Array(32).fill(byte))),
				listenPort: 51820,
				endpoints: [`[2001:db8::${byte++}]:51820`],
			},
			cpu: { vendor: "AuthenticAMD", family: 25, model: 97, featuresHash: "sha256:0123456789abcdef" },
			runtimes: [{ image: "host-images-20261103", runtime: "firecracker=v1.17.0;kernel=6.1.155;sticky=2" }],
		};
		const failing: { when?: (method: string, params: Params) => boolean } = {};
		host.refuse = (method, params) => {
			if (failing.when?.(method, params) === true) return { code: "unavailable", message: "no room there" };
			if (method !== "port.open") return undefined;
			if (host.sandboxes.get(String(params.sandboxId))?.state !== "running") {
				return { code: "conflict", message: "the sandbox isn't running here" };
			}
			const answer = `HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: ${hostId.length}\r\n\r\n${hostId}`;
			// At once, before the fake host echoes the request.
			host.connection.receive(encodeStreamFrame(Number(params.stream), new TextEncoder().encode(answer)));
			return undefined;
		};
		host.connect();
		await vi.waitFor(() => expect(host.welcomed()).toBe(true));
		return Object.assign(host, { failing });
	};
	const a = await join();
	const b = await join();
	/** A sandbox on `a` with a private and a public port, left as `from`, and how to ask its ports. */
	const exposed = async (from: "stopped" | "paused" | "running") => {
		const { id } = await root.createSandbox({ type: "microvm", host: a.hostId, wait: true });
		await first.store.sandboxes.update(id, (latest) => ({ ...latest, hostPin: undefined }));
		const urls = [
			(await root.exposePort(id, { port: 3000 })).url,
			(await root.exposePort(id, { port: 8080, public: true })).url,
		];
		if (from !== "running") await root.stopSandbox(id, { keepMemory: from === "paused", wait: true });
		const ports = (await root.listPorts(id)).items;
		const exposures = await relay.exposuresOf(id);
		expect([ports.length, exposures.length]).toEqual([2, 2]);
		return {
			id,
			/** What each URL answers, as it was first given: a POST, which its token lets in without a redirect. */
			ask: () =>
				Promise.all(
					urls.map(async (url) => {
						const answer = await router.fetch(new Request(url, { method: "POST" }));
						return { status: answer?.status, text: await answer?.text() };
					}),
				),
			kept: async () => {
				expect((await root.listPorts(id)).items).toEqual(ports);
				expect(await relay.exposuresOf(id)).toEqual(exposures);
			},
		};
	};
	return { a, b, api: first, clock, exposed, gateway, relay, root };
}

const finalCopy = (method: string, params: Params) => method === "sandbox.import" && params.stage !== true;
const answeredBy = (hostId: string) => [
	{ status: 200, text: hostId },
	{ status: 200, text: hostId },
];
const told = (what: string) => [
	{ status: 503, text: expect.stringContaining(what) },
	{ status: 503, text: expect.stringContaining(what) },
];

describe.each([
	["stopped", true],
	["paused", true],
	["paused", false],
	["running", true],
	["running", false],
] as const)("the ports of a %s sandbox that moves (its memory asked to be kept: %s)", (from, keepMemory) => {
	it("answer at the same URL and token from its new host, and say it is moving until then", async () => {
		const { a, b, exposed, root } = await setup();
		const { id, ask, kept } = await exposed(from);
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		b.hold = (method, params) => (finalCopy(method, params) ? held : undefined);
		const moving = root.moveSandbox(id, { keepMemory });
		await vi.waitFor(() => expect(b.calls.some(({ method, params }) => finalCopy(method, params))).toBe(true));
		expect(await ask()).toEqual(told("is moving to another host"));
		release();
		expect(await moving).toMatchObject({ state: "running", hostId: b.hostId });
		await kept();
		const before = a.calls.length;
		expect(await ask()).toEqual(answeredBy(b.hostId));
		expect(a.calls).toHaveLength(before);
	});

	it("are as they were where its move fails", async () => {
		const { a, b, exposed, root } = await setup();
		const { id, ask, kept } = await exposed(from);
		b.failing.when = finalCopy;
		await expect(root.moveSandbox(id, { keepMemory })).rejects.toThrow("no room there");
		expect(await root.getSandbox(id)).toMatchObject({ state: from, hostId: a.hostId });
		await kept();
		expect(await ask()).toEqual(from === "running" ? answeredBy(a.hostId) : told(`is ${from}`));
		// And once it is next booted where it was.
		if (from !== "running") await root.resumeSandbox(id, { wait: true });
		await kept();
		expect(await ask()).toEqual(answeredBy(a.hostId));
		expect(b.calls.filter(({ method }) => method === "port.open")).toEqual([]);
	});
});

describe("the ports of a sandbox whose move", () => {
	/** A call of `b`'s that `which` picks held until released, and awaited until it is made. */
	const held = (b: FakeHost, which: (method: string, params: Params) => boolean) => {
		let release = () => {};
		const until = new Promise<void>((resolve) => {
			release = resolve;
		});
		b.hold = (method, params) => (which(method, params) ? until : undefined);
		return {
			release,
			made: () => vi.waitFor(() => expect(b.calls.some(({ method, params }) => which(method, params))).toBe(true)),
		};
	};

	it("is still copying it as it runs are served where it is", async () => {
		const { a, b, exposed, root } = await setup();
		const { id, ask } = await exposed("running");
		const copy = held(b, (method, params) => method === "sandbox.import" && params.stage === true);
		const moving = root.moveSandbox(id, {});
		await copy.made();
		expect(await ask()).toEqual(answeredBy(a.hostId));
		copy.release();
		await moving;
		expect(await ask()).toEqual(answeredBy(b.hostId));
	});

	it("ended with its machine stay ended, whatever serves them on its new host", async () => {
		const { a, b, exposed, api, root, relay } = await setup();
		const { id, ask } = await exposed("running");
		// Its exit ends them on its record alone: what the relay has is let go of as it next boots.
		await api.service.reportExit(a.hostId, id, "The VM exited");
		await root.stopSandbox(id, { wait: true });
		expect((await root.listPorts(id)).items).toEqual([]);
		expect(await relay.exposuresOf(id)).toHaveLength(2);
		expect(await root.moveSandbox(id, {})).toMatchObject({ state: "running", hostId: b.hostId });
		expect((await ask()).map(({ status }) => status)).toEqual([404, 404]);
		expect(await relay.exposuresOf(id)).toEqual([]);
	});

	it.each(["stopped", "running"] as const)("are those its record lists and no others: %s", async (from) => {
		const { b, exposed, api, root, relay } = await setup();
		const { id, ask } = await exposed(from);
		await api.store.sandboxes.update(id, (latest) => ({
			...latest,
			ports: latest.ports.filter(({ port }) => port === 8080),
		}));
		await root.moveSandbox(id, {});
		expect(await ask()).toEqual([expect.objectContaining({ status: 404 }), { status: 200, text: b.hostId }]);
		expect((await relay.exposuresOf(id)).map(({ port }) => port)).toEqual([8080]);
	});

	it("is under way stay hidden where another gateway hides one", async () => {
		const { b, exposed, gateway, api, root, relay } = await setup();
		const { id, ask } = await exposed("stopped");
		const copy = held(b, finalCopy);
		const moving = root.moveSandbox(id, {});
		await copy.made();
		const other = gateway(api.store);
		const hidden = await other.fetch(
			new Request(`https://kantel.test/v1/sandboxes/${id}/ports/3000`, {
				method: "DELETE",
				headers: { authorization: "Bearer root" },
			}),
		);
		expect(hidden?.ok).toBe(true);
		copy.release();
		await moving;
		expect((await root.listPorts(id)).items.map(({ port }) => port)).toEqual([8080]);
		expect((await relay.exposuresOf(id)).map(({ port }) => port)).toEqual([8080]);
		expect((await ask()).map(({ status }) => status)).toEqual([404, 200]);
	});

	it("switched, its gateway gone before it said so, answer from the new host once another settles it", async () => {
		const { b, exposed, gateway, api, clock, root } = await setup();
		const { id, ask, kept } = await exposed("running");
		const { store } = api;
		const gone = () => b.sandboxes.get(id)?.state === "running";
		const mover = gateway({
			...store,
			sandboxes: {
				...store.sandboxes,
				get: async (asked: string) => {
					if (gone()) throw new Error("the gateway went");
					return store.sandboxes.get(asked);
				},
			},
		});
		const answer = await mover.fetch(
			new Request(`https://kantel.test/v1/sandboxes/${id}/move`, {
				method: "POST",
				headers: { authorization: "Bearer root", "content-type": "application/json" },
				body: "{}",
			}),
		);
		expect(answer?.ok).toBe(false);
		expect((await store.sandboxes.get(id))?.state).toBe("starting");
		await kept();
		clock.at += 10 * 60_000;
		await api.service.sweep();
		await vi.waitFor(async () =>
			expect(await root.getSandbox(id)).toMatchObject({ state: "running", hostId: b.hostId }),
		);
		await kept();
		expect(await ask()).toEqual(answeredBy(b.hostId));
	});

	it("is undone by the sweep after its stop answer where it was", async () => {
		const { a, b, exposed, api, clock, root } = await setup();
		const { id, ask, kept } = await exposed("running");
		const copy = held(b, finalCopy);
		const moving = expect(root.moveSandbox(id, {})).rejects.toThrow("can't be told yet");
		await copy.made();
		b.connection.closed(1006, "gone");
		await moving;
		await kept();
		expect(await ask()).toEqual(told("is moving to another host"));
		b.hold = undefined;
		const welcomes = () => b.sent.filter(({ type }) => type === "welcome").length;
		const before = welcomes();
		b.connect();
		await vi.waitFor(() => expect(welcomes()).toBeGreaterThan(before));
		clock.at += 10 * 60_000;
		await api.service.sweep();
		await vi.waitFor(async () =>
			expect(await root.getSandbox(id)).toMatchObject({ state: "running", hostId: a.hostId }),
		);
		await kept();
		expect(await ask()).toEqual(answeredBy(a.hostId));
	});
});
