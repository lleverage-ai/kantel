// A host's link held by an object of its own (link-holder.ts) for a control plane it reaches over a session
// (held-hosts.ts), when either is reset, taken over, refused or stops answering. held-suites.test.ts has all that is as
// it is with a link held by the control plane itself.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostComputeLink } from "../src/compute-link.ts";
import { createHeldHosts } from "../src/held-hosts.ts";
import { createPump, type HeldLink, type SentTo } from "../src/held-link.ts";
import type { HostSocket } from "../src/hub-connections.ts";
import { createLinkHolder, type LinkHolderOptions } from "../src/link-holder.ts";
import {
	HOST_CLOSE_PROTOCOL,
	HOST_CLOSE_REPLACED,
	HOST_EVENT_TAKEN,
	HOST_FEATURES,
	type HostCapacity,
	HostMethods,
	type HostSandbox,
} from "../src/protocol.ts";
import { createHostsService, type HostsService } from "../src/service.ts";
import { createMemoryHostStore, type PlacementRecord } from "../src/store.ts";
import { FakeHost, facts } from "./fake-host.ts";
import { HeldPlane } from "./held.ts";

const FEATURES = [HOST_FEATURES.operations, "usage", "usage-acks"];
const services: HostsService[] = [];
afterEach(() => {
	for (const service of services.splice(0)) service.close();
});

async function setup(options: Partial<LinkHolderOptions> = {}) {
	const store = createMemoryHostStore();
	const plane = new HeldPlane(options);
	/** What the compute plane was told, in order. */
	const told: string[] = [];
	const link: Partial<HostComputeLink> = {};
	/** The control plane, started (again) over the same store. */
	const start = (heartbeatDeadlineMs?: number) => {
		const service = createHostsService({
			store,
			publicUrl: "https://kantel.test",
			log: () => undefined,
			hub: plane.hub,
			...(heartbeatDeadlineMs === undefined ? {} : { heartbeatDeadlineMs }),
		});
		services.push(service);
		service.useCompute({
			secrets: async () => undefined,
			recordEgress: async (_, records) => void told.push(`egress ${records.length}`),
			recordUsage: async (_, usage) => void told.push(`usage ${usage.seq}`),
			hostConnection: async (_, connected) => void told.push(connected ? "connected" : "gone"),
			activity: (sandboxId) => told.push(`used ${sandboxId}`),
			...link,
		});
		return service;
	};
	const service = start();
	const token = await service.createJoinToken({ name: "box" });
	const { hostId, credential } = await service.register({ token: token.token, facts: facts() });
	const host = new FakeHost(plane.front as unknown as HostsService, hostId, FEATURES);
	host.connect();
	await vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(true));
	return { store, plane, told, link, start, service, hostId, credential, host };
}

const tick = (seq: number) => ({
	type: "usage",
	usage: {
		at: 1_793_793_600_000 + seq * 5_000,
		intervalMs: 5_000,
		host: { cpu: 0.4, memUsedBytes: 8e9, memTotalBytes: 64e9, diskUsedBytes: 1e11, diskTotalBytes: 5e11 },
		sandboxes: [],
		seq,
		run: "r1",
	},
});
const acked = (host: FakeHost) =>
	host.sent.filter((message) => message.type === "usage.ack").map((message) => message.acked);
const welcomes = (host: FakeHost) => host.sent.filter((message) => message.type === "welcome").length;
const back = (service: HostsService, hostId: string) =>
	vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(true), { timeout: 5_000 });

describe("a stream on its way to a held link", () => {
	it("is refused once the host has another link, which may be another version's, and not opened on that", async () => {
		// Each link of the host's, as the control plane was given it.
		const links: HeldLink[] = [];
		const holder = createLinkHolder({
			hostId: "host_1",
			log: () => undefined,
			attach: async (_, link) => {
				links.push(link);
				const seat = {
					fence: async () => undefined,
					welcomed: async () => undefined,
					say: async () => ({ taken: [], dropped: [] }),
					ask: async () => ({ value: undefined }),
					over: () => new Promise<never>(() => undefined),
				};
				return { welcome: { hostId: "host_1", heartbeatSeconds: 15 }, seat };
			},
		});
		const front = { hub: { accept: (_: string, socket: HostSocket) => holder.accept(socket) } };
		const connected = async (features: string[]) => {
			const host = new FakeHost(front as unknown as HostsService, "host_1", features);
			host.connect();
			await vi.waitFor(() => expect(host.welcomed()).toBe(true));
			return host;
		};
		const open = (link: HeldLink | undefined) =>
			link?.open({ file: { sandboxId: "sbx_1", path: "/a", op: "write", ifAbsent: true } }, 0, async () => undefined);
		const opens = (host: FakeHost) => host.calls.filter(({ method }) => method === HostMethods.fileOpen).length;

		const host = await connected([HOST_FEATURES.fileIfAbsent]);
		expect(await open(links[0])).toMatchObject({ value: {} });
		expect(opens(host)).toBe(1);
		const older = await connected([]);
		// Sent by what the first link's host said, and come only now.
		expect(await open(links[0])).toMatchObject({ error: { code: "unavailable", disconnected: true } });
		expect([opens(host), opens(older)]).toEqual([1, 0]);
	});
});

describe("the control plane reset under a held link", () => {
	it("leaves the host and its clients' streams connected, and takes the host as it is now", async () => {
		const { store, plane, start, service, hostId, host } = await setup();
		await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-stays" });
		await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-goes" });
		const heard: string[] = [];
		const ends: string[] = [];
		const stream = await plane.holder(hostId).openPort("sbx-stays", 22, {
			data: (bytes) => heard.push(new TextDecoder().decode(bytes)),
			end: (reason) => ends.push(reason),
		});

		plane.reset();
		stream.write(new TextEncoder().encode("while away"));
		expect(heard).toEqual(["echo:while away"]);
		// One is gone by the time the control plane is back, which its host said to nobody.
		host.sandboxes.delete("sbx-goes");
		const again = start();
		await back(again, hostId);

		expect(host.closedWith).toBeUndefined();
		expect((await store.getPlacement("sbx-stays"))?.state).toBe("running");
		expect((await store.getPlacement("sbx-goes"))?.state).toBe("lost");
		expect(await again.sandboxes.call("sbx-stays", HostMethods.exec, { command: "echo hi" })).toMatchObject({
			stdout: "hi\n",
		});
		stream.write(new TextEncoder().encode("after"));
		expect(heard).toEqual(["echo:while away", "echo:after"]);
		expect(ends).toEqual([]);
		// Its settings may have changed meanwhile.
		await vi.waitFor(() => expect(welcomes(host)).toBe(2));
	});

	it("is said what it missed: usage in order and once, records, but no state its new hello has", async () => {
		const { plane, told, link, start, hostId, host } = await setup();
		// One it has been told of, but not taken yet.
		link.recordUsage = () => new Promise(() => undefined);
		plane.reset();
		start();
		await vi.waitFor(() => expect(plane.sessions).toHaveLength(1));
		await vi.waitFor(() => expect(plane.hosts.hub.connected(hostId)).toBe(true));
		host.send(tick(1));
		await new Promise((resolve) => setTimeout(resolve, 5));

		plane.reset();
		told.length = 0;
		const events = vi.fn(async () => undefined);
		host.send(tick(2));
		host.send({ type: "event", event: { kind: "egress", egress: [{ sandboxId: "s" }] } });
		host.send({
			type: "event",
			event: { kind: "sandbox", sandbox: { id: "sbx", tier: "microvm", state: "running", health: "unresponsive" } },
		});
		host.send(tick(3));
		link.recordUsage = async (_, usage) => void told.push(`usage ${usage.seq}`);
		link.reportHealth = events;
		const again = start();
		await back(again, hostId);
		await vi.waitFor(() => expect(told).toContain("usage 3"));
		// (What the control plane that was reset says of it is nobody's.)
		expect(told.filter((each) => each !== "connected" && each !== "gone")).toEqual([
			"usage 1",
			"usage 2",
			"egress 1",
			"usage 3",
		]);
		expect(events).not.toHaveBeenCalled();
		// Acknowledged once taken, however many control planes it took.
		host.send(tick(4));
		await vi.waitFor(() => expect(acked(host).at(-1)).toBeGreaterThanOrEqual(3));
		expect(host.closedWith).toBeUndefined();
	});

	it("has a batch of signing decisions acknowledged once the control plane has stored it, and not before", async () => {
		const { plane, link, start, hostId, host } = await setup();
		const stored: string[] = [];
		let fails = true;
		link.recordSigning = async (_, records) => {
			if (fails) throw new Error("store down");
			for (const { id } of records) stored.push(id ?? "");
		};
		plane.reset();
		start();
		await vi.waitFor(() => expect(plane.hosts.hub.connected(hostId)).toBe(true), { timeout: 5_000 });
		const acks = () => host.sent.filter(({ type }) => type === "signing.ack").map(({ acked }) => acked);
		const say = (signingBatch: number, id: string) =>
			host.send({
				type: "event",
				event: { kind: "signing", at: 1, signingBatch, signing: [{ id, at: 1, sandboxId: "sbx", allowed: true }] },
			});
		say(1, "run-1");
		await new Promise((resolve) => setTimeout(resolve, 20));
		fails = false;
		say(2, "run-1");
		// Said with the answer to what the host says next.
		await vi.waitFor(() => {
			host.send(tick(1));
			expect(acks()).toEqual([2]);
		});
		expect(stored).toEqual(["run-1"]);
	});

	it("deletes the host's lost sandboxes before it is used again", async () => {
		const { store, plane, start, service, hostId, host } = await setup();
		await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-lost" });
		plane.reset();
		// Judged lost while no control plane had the host.
		await store.updatePlacement("sbx-lost", (placement) => ({ ...placement, state: "lost", fenced: 1 }) as never);
		const again = start();
		const used: boolean[] = [];
		host.hold = (method) => {
			if (method === HostMethods.delete) used.push(again.hub.connected(hostId));
			return undefined;
		};
		await back(again, hostId);
		expect(used).toEqual([false]);
		expect(host.sandboxes.has("sbx-lost")).toBe(false);
	});

	it("is taken a seat at by one try at a time, though it is reset again as one is under way", async () => {
		const { store, plane, start, service, hostId, host } = await setup();
		await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-lost" });
		plane.reset();
		await store.updatePlacement("sbx-lost", (placement) => ({ ...placement, state: "lost", fenced: 1 }) as never);
		// Its fence is held up, and the control plane goes under it.
		let release: () => void = () => undefined;
		host.hold = (method) =>
			method === HostMethods.delete
				? new Promise((resolve) => {
						release = resolve;
					})
				: undefined;
		start();
		await vi.waitFor(() => expect(host.calls.at(-1)?.method).toBe(HostMethods.delete), { timeout: 5_000 });
		plane.reset();
		host.hold = undefined;
		release();
		const again = start();
		await back(again, hostId);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		// One session, not one taking over from another.
		expect(plane.sessions).toHaveLength(1);
		expect(again.hub.connected(hostId)).toBe(true);
		expect(host.closedWith).toBeUndefined();
	});

	it("closes the link of a host revoked meanwhile, or that it no longer has held apart", async () => {
		for (const how of ["revoked", "refused"] as const) {
			const { plane, start, store, hostId, host } = await setup();
			plane.reset();
			if (how === "revoked") await store.updateHost(hostId, (latest) => ({ ...latest, revoked: true }));
			else plane.refuses = "This host's link is held by the control plane";
			start();
			await vi.waitFor(() => expect(host.closedWith).toBeDefined(), { timeout: 5_000 });
			// Not 4003, which says never to try again: its credential says that, once it dials.
			expect(host.closedWith?.code).toBe(1011);
		}
	});

	it("closes the link once more is unsaid than it keeps, for the host to say again", async () => {
		const { plane, host } = await setup({ unsaidBytes: 10_000 });
		plane.reset();
		for (let seq = 1; seq < 100 && host.closedWith === undefined; seq += 1) host.send(tick(seq));
		expect(host.closedWith).toEqual({ code: 1011, reason: "Kantel couldn't take what the host said" });
	});
});

describe("a change a host takes before the sandbox's guest lets it answer", () => {
	it("is heard of through the link's holder at once", async () => {
		const { service, host } = await setup();
		await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-a" });
		const heard: string[] = [];
		let letGo: () => void = () => undefined;
		host.saysTaken = () => true;
		host.hold = () =>
			new Promise((resolve) => {
				letGo = resolve;
			});
		const change = service.sandboxes
			.call("sbx-a", "sandbox.egress", { egress: null }, { onEvent: ({ kind }) => heard.push(kind) })
			.then(() => heard.push("answered"));
		await vi.waitFor(() => expect(heard).toEqual([HOST_EVENT_TAKEN]));
		letGo();
		await change;
		expect(heard).toEqual([HOST_EVENT_TAKEN, "answered"]);
	});
});

describe("the holder reset", () => {
	it("has a command under way asked again of the host's run, which did it once", async () => {
		const { plane, service, hostId, host, told } = await setup();
		await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx" });
		let finish: () => void = () => undefined;
		host.hold = (method) =>
			method === HostMethods.exec
				? new Promise((resolve) => {
						finish = resolve;
					})
				: undefined;
		const running = service.sandboxes.call("sbx", HostMethods.exec, { command: "echo hi" });
		await vi.waitFor(() => expect(host.calls.at(-1)?.method).toBe(HostMethods.exec));

		plane.fresh(hostId);
		for (const session of plane.sessions.splice(0)) session.break();
		await vi.waitFor(() => expect(told.at(-1)).toBe("gone"));
		expect(service.hub.connected(hostId)).toBe(false);
		// The host's socket went with the object: it dials again.
		host.connect();
		await back(service, hostId);
		finish();
		expect(await running).toMatchObject({ exitCode: 0, stdout: "hi\n" });
		expect(host.done.filter((method) => method === HostMethods.exec)).toHaveLength(1);
	});

	it("is found out when it only stops answering, and what waits on it fails as a dropped link's does", async () => {
		const { plane, start, hostId } = await setup({ heartbeatDeadlineMs: 0 });
		plane.reset();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		try {
			// Allowed 20 ms, and a heartbeat.
			const again = start(20);
			await vi.waitFor(() => expect(again.hub.connected(hostId)).toBe(true));
			for (const session of plane.sessions) session.stalled = true;
			const call = plane.hosts.hub.call(hostId, HostMethods.list, {}).catch((error: unknown) => error);
			await vi.advanceTimersByTimeAsync(16_000);
			expect(again.hub.connected(hostId)).toBe(false);
			expect(await call).toMatchObject({ disconnected: true, unanswered: true });
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("something the host said that the control plane can't handle", () => {
	it("closes its link, as it does one held here, rather than be said again to every seat", async () => {
		const { hub, attach } = createHeldHosts({
			onHello: async (hostId) => ({ hostId, heartbeatSeconds: 15 }),
			onHeartbeat: () => {
				throw new Error("no such thing");
			},
		});
		const never = () => new Promise<never>(() => undefined);
		const link = { call: never, open: never, rewelcome: never, remesh: never, over: never };
		const hello = { hostId: "host_1", facts: facts(), sandboxes: [], capacity: {} as HostCapacity };
		const taken = await attach("host_1", hello, link);
		if ("refused" in taken) throw new Error(taken.refused);
		await taken.seat.welcomed();
		await taken.seat.say([{ n: 1, said: { kind: "heartbeat", capacity: {} as HostCapacity } }]);
		expect((await taken.seat.over()).code).toBe(HOST_CLOSE_PROTOCOL);
		expect(hub.connected("host_1")).toBe(false);
		await expect(taken.seat.say([])).rejects.toThrow();
	});
});

describe("a host's one link", () => {
	it("goes to whichever it dialled last, holder or control plane, and is never said to be gone", async () => {
		const { plane, service, hostId, host, told } = await setup();
		const direct = new FakeHost(service, hostId, FEATURES);
		direct.connect();
		await vi.waitFor(() => expect(host.closedWith?.code).toBe(HOST_CLOSE_REPLACED));
		await back(service, hostId);
		expect(plane.hosts.held(hostId)).toBe(false);
		// The old socket's late close is nobody's.
		host.connection.closed(1006, "late");

		const held = new FakeHost(plane.front as unknown as HostsService, hostId, FEATURES);
		held.connect();
		await vi.waitFor(() => expect(direct.closedWith?.code).toBe(HOST_CLOSE_REPLACED));
		await back(service, hostId);
		direct.connection.closed(1006, "late");
		await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx" });
		expect(held.calls.map((call) => call.method)).toContain(HostMethods.create);
		expect(told).toEqual(["connected", "connected", "connected"]);
	});

	it("is its newest connection's in a storm of them, and works", async () => {
		const { plane, service, hostId, told } = await setup();
		const hosts = Array.from(
			{ length: 20 },
			() => new FakeHost(plane.front as unknown as HostsService, hostId, FEATURES),
		);
		for (const each of hosts) each.connect();
		const last = hosts.at(-1);
		await back(service, hostId);
		await vi.waitFor(() => expect(last?.welcomed()).toBe(true));
		for (const each of hosts.slice(0, -1)) {
			expect(each.closedWith?.code).toBe(HOST_CLOSE_REPLACED);
			each.connection.closed(HOST_CLOSE_REPLACED, "late");
		}
		await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx" });
		expect(last?.sandboxes.has("sbx")).toBe(true);
		expect(service.hub.connectedHosts()).toEqual([hostId]);
		expect(told).not.toContain("gone");
	});
});

describe("a client's stream on the holder", () => {
	it("waits for a host that is connecting again, and counts as a use of its sandbox", async () => {
		const { plane, service, hostId, host, told } = await setup();
		await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx" });
		host.connection.closed(1006, "");
		const opening = plane.holder(hostId).openPort("sbx", 22, { data: () => undefined, end: () => undefined });
		setTimeout(() => host.connect(), 30);
		(await opening).write(new Uint8Array(1));
		await vi.waitFor(() => expect(told).toContain("used sbx"), { timeout: 8_000 });
		expect(told.filter((each) => each === "used sbx")).toHaveLength(1);
	});

	it("isn't opened where the host it waited for is back without its sandbox", async () => {
		const { plane, service, hostId, host } = await setup();
		await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx" });
		host.connection.closed(1006, "");
		const opening = plane.holder(hostId).openPort("sbx", 22, { data: () => undefined, end: () => undefined });
		const before = host.calls.length;
		host.sandboxes.clear();
		host.connect();
		await expect(opening).rejects.toThrow("no longer has it");
		expect(host.calls.slice(before).map(({ method }) => method)).not.toContain(HostMethods.portOpen);
	});
});

describe("a client sent to the holder by where its sandbox was placed", () => {
	const SINK = { data: () => undefined, end: () => undefined };
	async function sent() {
		const made = await setup();
		const { plane, store, service, hostId, host } = made;
		await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx" });
		const running = host.sandboxes.get("sbx") as HostSandbox;
		/** As the control plane's way there says it (`host-ways.ts` on Cloudflare). */
		const way = async (): Promise<SentTo> => {
			const moment = plane.hosts.moment();
			const { createdAt, admission } = (await store.getPlacement("sbx")) as PlacementRecord;
			const placed = { hostId, createdAt, ...(admission === undefined ? {} : { admission }) };
			const seat = plane.hosts.seat(hostId, moment);
			return { placed, ...(seat === undefined ? {} : { seat }) };
		};
		const reads = vi.spyOn(store, "getPlacement");
		const opened = () => host.calls.filter(({ method }) => method === HostMethods.portOpen).length;
		const welcomed = async (...sandboxes: HostSandbox[]) => {
			const before = welcomes(host);
			host.sandboxes.clear();
			host.connect(sandboxes);
			await vi.waitFor(() => expect(welcomes(host)).toBeGreaterThan(before));
			await vi.waitFor(() => expect(plane.hosts.hub.connected(hostId)).toBe(true));
		};
		const open = (by?: SentTo) => plane.holder(hostId).openPort("sbx", 22, SINK, by);
		return { ...made, running, way, reads, opened, welcomed, open };
	}

	it.each([
		{ as: "without it", to: undefined },
		{ as: "with another made under its ID", to: { admission: "adm_next", createdAt: 5 } },
		{ as: "with it, which has moved", to: { hostId: "host_other" } },
		{ as: "with it, which was fenced", to: { fenced: 1 } },
	])("is opened nothing where its host connected again $as before it came", async ({ to }) => {
		const { store, running, way, opened, welcomed, open } = await sent();
		const by = await way();
		if (to !== undefined) await store.updatePlacement("sbx", (latest) => ({ ...latest, ...to }));
		await welcomed(...(to === undefined ? [] : [{ ...running, ...(to.admission ? { admission: to.admission } : {}) }]));
		await expect(open(by)).rejects.toThrow("no longer has it");
		expect(opened()).toBe(0);
	});

	it("is opened it with nothing asked while its host stays, and asked once where it connected again with it", async () => {
		const { running, way, reads, opened, welcomed, open } = await sent();
		const by = await way();
		expect(by.seat).toBeDefined();
		reads.mockClear();
		await open(by);
		expect([opened(), reads.mock.calls.length]).toEqual([1, 0]);
		await welcomed(running);
		reads.mockClear();
		await open(by);
		expect([opened(), reads.mock.calls.length]).toEqual([2, 1]);
		// Sent anew, by what was read since.
		const again = await way();
		reads.mockClear();
		await open(again);
		expect([opened(), reads.mock.calls.length]).toEqual([3, 0]);
	});

	it("is asked about again where its host connects again as the control plane answers", async () => {
		const { store, running, way, reads, opened, welcomed, open } = await sent();
		const by = await way();
		await welcomed(running);
		const { getPlacement } = store;
		reads.mockImplementationOnce(async (id) => {
			const before = await getPlacement(id);
			reads.mockRestore();
			await welcomed();
			return before;
		});
		await expect(open(by)).rejects.toThrow("no longer has it");
		expect(opened()).toBe(0);
	});

	it("is asked about of the control plane there is now, where the one that sent it was reset", async () => {
		const { plane, start, way, host, hostId, opened, open } = await sent();
		const by = await way();
		plane.reset();
		host.sandboxes.clear();
		const again = start();
		await back(again, hostId);
		await expect(open(by)).rejects.toThrow("no longer has it");
		expect(opened()).toBe(0);
	});

	it("names no seat for what was read before its host's hello was taken", async () => {
		const { plane, hostId, running, welcomed } = await sent();
		const before = plane.hosts.moment();
		await welcomed(running);
		expect(plane.hosts.seat(hostId, before)).toBeUndefined();
		expect(plane.hosts.seat(hostId, plane.hosts.moment())).toBeDefined();
	});

	it("is asked about where it was sent by a placement read on no seat", async () => {
		const { store, way, opened, open } = await sent();
		const { placed } = await way();
		await open({ placed });
		await store.updatePlacement("sbx", (latest) => ({ ...latest, state: "lost" }));
		await expect(open({ placed })).rejects.toThrow("no longer has it");
		expect(opened()).toBe(1);
	});

	it("is opened it as before by a control plane from before it said by what it was sent", async () => {
		const { running, reads, opened, welcomed, open } = await sent();
		await welcomed(running);
		reads.mockClear();
		await open();
		expect([opened(), reads.mock.calls.length]).toEqual([1, 0]);
	});
});

describe("what an opened stream holds of its holder's session", () => {
	/** A control plane with one host held, whose holder answers an `open` as told, and how often each answer was let go of. */
	async function opening() {
		const hosts = createHeldHosts({ onHello: async (hostId) => ({ hostId, heartbeatSeconds: 15 }) });
		const took: string[] = [];
		let released = 0;
		let arrive: (answer: unknown) => void = () => undefined;
		let say: (said: readonly unknown[]) => void = () => undefined;
		const attached = await hosts.attach(
			"host_1",
			{ facts: {}, sandboxes: [] } as never,
			{
				call: async () => ({ value: undefined }),
				open: (_what: unknown, _timeout: unknown, given: typeof say) => {
					say = given;
					return new Promise((resolve) => {
						arrive = resolve;
					});
				},
				rewelcome: async () => undefined,
				remesh: async () => undefined,
				over: () => new Promise(() => undefined),
			} as never,
		);
		if (!("seat" in attached)) throw new Error("Not taken");
		await attached.seat.welcomed();
		// As an RPC answer: the functions in it last until all of it is let go of, not a part of it.
		const answer = {
			value: {
				stream: 1,
				size: 5,
				take: async (done: readonly object[]) => {
					if (released > 0) throw new Error("Used after it was let go of");
					took.push(...done.flatMap((each) => Object.keys(each)));
				},
				drained: async () => undefined,
			},
			[Symbol.dispose]: () => {
				released += 1;
			},
		};
		const ends: string[] = [];
		const abort = new AbortController();
		const opened = hosts.hub.openFile(
			"host_1",
			{ sandboxId: "sbx_1", path: "/a", mode: "read" } as never,
			{ data: () => undefined, end: (reason) => ends.push(reason) },
			{ signal: abort.signal },
		);
		opened.catch(() => undefined);
		return {
			opened,
			ends,
			took,
			abort,
			arrive: () => arrive(answer),
			end: () => say([{ data: new Uint8Array(5) }, { end: "" }]),
			released: () => released,
		};
	}
	const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

	it("is let go of once, when its other side ends it or this one closes it", async () => {
		const ended = await opening();
		ended.arrive();
		await ended.opened;
		expect(ended.released()).toBe(0);
		ended.end();
		await settled();
		expect([ended.released(), ended.ends]).toEqual([1, [""]]);

		const closed = await opening();
		closed.arrive();
		const { stream } = await closed.opened;
		stream.close();
		stream.close();
		await settled();
		expect([closed.released(), closed.took]).toEqual([1, ["close"]]);
	});

	it("is let go of when all of it came before the answer to its opening", async () => {
		const small = await opening();
		small.end();
		small.arrive();
		expect((await small.opened).size).toBe(5);
		await settled();
		expect([small.released(), small.ends]).toEqual([1, [""]]);
	});

	it("is closed, then let go of, when it opens after it was given up on", async () => {
		const late = await opening();
		late.abort.abort();
		await expect(late.opened).rejects.toThrow("aborted");
		late.arrive();
		await settled();
		expect([late.released(), late.took]).toEqual([1, ["close"]]);
	});
});

describe("what goes to the other side", () => {
	it("goes in order, a batch at a time, and stops past its bound", async () => {
		const sent: number[][] = [];
		let release: () => void = () => undefined;
		const failed = vi.fn();
		const pump = createPump<number>({
			send: (items) => {
				sent.push([...items]);
				return new Promise((resolve) => {
					release = resolve;
				});
			},
			size: () => 36,
			most: 400,
			failed,
		});
		for (const n of [1, 2, 3]) pump.push(n);
		release();
		await vi.waitFor(() => expect(sent).toEqual([[1], [2, 3]]));
		release();
		await pump.flushed();
		// What is pushed once it is idle starts it again.
		pump.push(4);
		expect(sent.at(-1)).toEqual([4]);
		for (const n of [5, 6, 7]) pump.push(n);
		expect(failed).not.toHaveBeenCalled();
		pump.push(8);
		expect(failed).toHaveBeenCalledTimes(1);
	});
});
