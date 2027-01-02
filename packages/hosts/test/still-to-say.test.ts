// What a host says that the compute plane has still to be told of a sandbox: that it has it again, or that its machine
// ended. Either reaches it though a store fails as it is said, or the gateway goes, and never counts against a later run.
import { createKantelClient } from "@kantel/api/sdk";
import {
	BACK_ON_HOST_REASON,
	createComputeApi,
	createMemoryStore,
	GONE_FROM_HOST_REASON,
	hostExitReason,
	joinTokenSpender,
} from "@kantel/compute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import { HOST_FEATURES, type HostSandbox } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService, type HostsService } from "../src/service.ts";
import { createMemoryHostStore, type HostStore } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { type Barrier, barrier, heldStore, turn } from "./barrier.ts";
import { FakeHost } from "./fake-host.ts";

const ROOT = { userId: "usr_root", name: "Root", superAdmin: true };
const WHY = "its memory guard stopped it";
const CAPACITY = { freeMemoryMiB: 20_000, freeDiskGiB: 400, running: 0, stopped: 0, load1: 0.1 };
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** `stamps`: whether the host names each machine it boots (`HOST_FEATURES.exitStamps`). */
async function setup(stamps = true) {
	const memory = createMemoryStore();
	/** How many of the next writes fail, of a sandbox's record and of its placement, and of the reads of a placement. */
	const failing = { records: 0, placements: 0, reads: 0 };
	const fails = (which: keyof typeof failing) => {
		if (failing[which] === 0) return;
		failing[which] -= 1;
		throw new Error("the store is away");
	};
	const hosts = createMemoryHostStore();
	const {
		store: through,
		hold,
		quiet,
	} = heldStore({
		...hosts,
		getPlacement: async (...args: Parameters<HostStore["getPlacement"]>) => {
			fails("reads");
			return hosts.getPlacement(...args);
		},
		updatePlacement: async (...args: Parameters<HostStore["updatePlacement"]>) => {
			fails("placements");
			return hosts.updatePlacement(...args);
		},
	});
	const service = createHostsService({ store: through, publicUrl: "https://kantel.test", log: () => undefined });
	const api = createComputeApi({
		store: {
			...memory,
			sandboxes: {
				...memory.sandboxes,
				async update(...args) {
					fails("records");
					return memory.sandboxes.update(...args);
				},
			},
		},
		backend: createHostBackend({
			hosts: service,
			publicUrl: "https://kantel.test",
			tickets: createTunnelTickets(createMemoryRelayStore()),
		}),
		authenticatePerson: async (request) => (request.headers.get("authorization") === "Bearer root" ? ROOT : undefined),
		fetch: async () => new Response(null, { status: 204 }),
		publicUrl: "https://kantel.test",
	});
	const links = (to: HostsService) => {
		to.useCompute({
			secrets: async () => undefined,
			recordEgress: async () => undefined,
			reportExit: (...report) => api.service.reportExit(...report),
			reportGone: (...report) => api.service.reportGone(...report),
			reportBack: (...report) => api.service.reportBack(...report),
			reportHealth: (...report) => api.service.reportHealth(...report),
		});
		closers.push(() => to.close());
	};
	service.useJoinTokens(joinTokenSpender(api.store));
	closers.push(() => api.close());
	links(service);
	const root = createKantelClient({
		baseUrl: "https://kantel.test/v1",
		token: "root",
		fetch: (input, init) =>
			api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
	});
	const token = await root.createHostJoinToken({ name: "box" });
	const { hostId } = await service.register({ token: token.token });
	const hostOf = (on: HostsService) => {
		const features = [HOST_FEATURES.egressPolicy, HOST_FEATURES.guestHealth];
		const made = new FakeHost(on, hostId, stamps ? [...features, HOST_FEATURES.exitStamps] : features);
		made.stampsMachines = stamps;
		made.tells = true;
		return made;
	};
	/** What the gateway and compute plane have under way is done. */
	const settled = async () => {
		await quiet();
		await api.service.idle();
		await quiet();
	};
	const connects = async (host: FakeHost, ...sandboxes: HostSandbox[]) => {
		const welcomes = () => host.sent.filter(({ type }) => type === "welcome").length;
		const before = welcomes();
		host.sandboxes.clear();
		host.connect(sandboxes);
		await vi.waitFor(() => expect(welcomes()).toBeGreaterThan(before));
		await settled();
	};
	const host = hostOf(service);
	await connects(host);
	const { id } = await root.createSandbox({ type: "microvm", wait: true });
	const held = host.sandboxes.get(id) as HostSandbox;
	return {
		root,
		api,
		hosts,
		failing,
		hold,
		host,
		settled,
		id,
		running: held,
		stopped: { ...held, state: "stopped" } as HostSandbox,
		/** As the host has it once its machine ended without Kantel asking. */
		ended: { ...held, state: "stopped", error: WHY } as HostSandbox,
		connects: (...sandboxes: HostSandbox[]) => connects(host, ...sandboxes),
		/** The gateway goes, with all it kept, and the host connects to the next with these. */
		async restarts(...sandboxes: HostSandbox[]) {
			service.close();
			const next = createHostsService({ store: through, publicUrl: "https://kantel.test", log: () => undefined });
			links(next);
			await connects(hostOf(next), ...sandboxes);
		},
		async says(sandbox: HostSandbox) {
			host.sandboxes.set(sandbox.id, sandbox);
			host.send({ type: "event", event: { kind: "sandbox", at: Date.now(), sandbox } });
			await settled();
		},
		async beats() {
			host.send({ type: "heartbeat", heartbeat: { capacity: CAPACITY } });
			await settled();
		},
		now: () => root.getSandbox(id),
		returned: async () => (await hosts.getPlacement(id))?.returned,
	};
}

describe("that a host has a sandbox again", () => {
	it("is said by its next hello where the gateway went before it was recorded, and then no more", async () => {
		const { api, failing, connects, restarts, stopped, now, returned } = await setup();
		await connects();
		expect((await now()).reason).toBe(GONE_FROM_HOST_REASON);
		failing.records = 1;
		await connects(stopped);
		expect((await now()).reason).toBe(GONE_FROM_HOST_REASON);
		expect(await returned()).toBeDefined();

		await restarts(stopped);
		expect(await now()).toMatchObject({ state: "error", reason: BACK_ON_HOST_REASON, nextStep: "resume" });
		expect(await returned()).toBeUndefined();
		const again = vi.spyOn(api.service, "reportBack");
		await restarts(stopped);
		expect(again).not.toHaveBeenCalled();
	});

	it("is said on a heartbeat too, and again where that it was told couldn't be written", async () => {
		const { failing, connects, beats, stopped, now, returned } = await setup();
		await connects();
		failing.records = 1;
		await connects(stopped);
		// Told this time, but that it has been isn't written.
		failing.placements = 1;
		await beats();
		expect((await now()).reason).toBe(BACK_ON_HOST_REASON);
		expect(await returned()).toBeDefined();
		await beats();
		expect(await returned()).toBeUndefined();
	});

	it("is left for the next connection to say where that took over as it was told", async () => {
		const { api, hosts, hold, host, connects, settled, id, stopped, now, returned } = await setup();
		await connects();
		// Told of by one connection, its host on another before the compute plane asks whether that stands.
		const real = api.service.reportBack;
		const told = barrier();
		vi.spyOn(api.service, "reportBack").mockImplementationOnce(async (...report) => {
			await told.pass();
			return real(...report);
		});
		host.connect([stopped]);
		await told.entered;
		const reading = hold("placementsOn");
		host.connect([stopped]);
		await reading.entered;
		told.open();
		await turn();
		await turn();
		expect(await returned()).toBeDefined();
		reading.open();
		await vi.waitFor(async () => expect((await now()).reason).toBe(BACK_ON_HOST_REASON));
		await settled();
		expect((await hosts.getPlacement(id))?.returned).toBeUndefined();
	});

	it("is told of again where it was lost and back again as the first was told", async () => {
		const { api, hosts, connects, id, stopped, returned } = await setup();
		await connects();
		const real = api.service.reportBack;
		vi.spyOn(api.service, "reportBack").mockImplementationOnce(async (...report) => {
			await real(...report);
			await hosts.updatePlacement(id, (latest) => ({ ...latest, returned: 5 }));
		});
		await connects(stopped);
		expect(await returned()).toBe(5);
		await connects(stopped);
		expect(await returned()).toBeUndefined();
	});

	it("never gives way to that it hadn't it, said before and failing after", async () => {
		const { api, host, connects, says, beats, settled, stopped, now, returned } = await setup();
		const away = async () => {
			throw new Error("the store is away");
		};
		const late = barrier();
		vi.spyOn(api.service, "reportGone")
			.mockImplementationOnce(away)
			.mockImplementationOnce(() => late.pass().then(away));
		await connects();
		host.send({ type: "heartbeat", heartbeat: { capacity: CAPACITY } });
		await late.entered;
		const back = vi.spyOn(api.service, "reportBack").mockImplementationOnce(away);
		await says(stopped);
		expect(await returned()).toBeDefined();
		late.open();
		await settled();
		back.mockClear();
		await beats();
		expect(back).toHaveBeenCalledOnce();
		expect(await returned()).toBeUndefined();
		expect((await now()).state).toBe("running");
	});

	it("is said as an event says it, and no more once it is lost again", async () => {
		const { connects, says, stopped, now, returned, failing } = await setup();
		await connects();
		await says(stopped);
		expect((await now()).reason).toBe(BACK_ON_HOST_REASON);
		expect(await returned()).toBeUndefined();

		await connects();
		failing.records = 1;
		await says(stopped);
		expect(await returned()).toBeDefined();
		await connects();
		expect(await returned()).toBeUndefined();
		expect(await now()).toMatchObject({ state: "error", reason: GONE_FROM_HOST_REASON, nextStep: "wait" });
	});
});

describe.each([
	{ host: "names its machines", stamps: true },
	{ host: "names no machine", stamps: false },
])("that a sandbox's machine ended, on a host that $host,", ({ stamps }) => {
	const inError = { state: "error", reason: hostExitReason(WHY) };

	it.each(["records", "placements", "reads"] as const)(
		"is said again on a heartbeat where its %s failed",
		async (which) => {
			const { root, failing, says, beats, id, ended, now } = await setup(stamps);
			failing[which] = 1;
			await says(ended);
			expect((await now()).state).toBe("running");
			await beats();
			expect(await now()).toMatchObject(inError);
			await beats();
			expect((await root.listEvents({ sandboxId: id, type: "sandbox.error" })).items).toHaveLength(1);
		},
	);

	it("is said again on a heartbeat where a hello said it, and by the next gateway's where this one went", async () => {
		for (const how of ["beats", "restarts"] as const) {
			const made = await setup(stamps);
			made.failing.records = 1;
			await made.connects(made.ended);
			expect((await made.now()).state).toBe("running");
			await (how === "beats" ? made.beats() : made.restarts(made.ended));
			expect(await made.now(), how).toMatchObject(inError);
		}
	});

	it.each(["records", "placements"] as const)(
		"is never said of a run since, its %s not written at first",
		async (which) => {
			const { root, api, failing, host, says, beats, id, ended, now } = await setup(stamps);
			failing[which] = 1;
			await says(ended);
			// Stopped and started again, before it could be said.
			host.sandboxes.set(id, ended);
			await root.stopSandbox(id, { wait: true });
			expect((await root.startSandbox(id, { wait: true })).state).toBe("running");
			const reported = vi.spyOn(api.service, "reportExit");
			await beats();
			expect(await now()).toMatchObject({ state: "running" });
			// Nor by a later try, were it still asked.
			for (const [, , , , said] of reported.mock.calls) expect(await said?.still()).toBe(false);
		},
	);

	it("is never said of a run since, where a hello said it", async () => {
		const { root, failing, host, connects, beats, id, ended, now } = await setup(stamps);
		failing.records = 1;
		await connects(ended);
		host.sandboxes.set(id, ended);
		await root.stopSandbox(id, { wait: true });
		expect((await root.startSandbox(id, { wait: true })).state).toBe("running");
		await beats();
		expect((await now()).state).toBe("running");
	});

	it.each(["as an event said it", "on a heartbeat"])(
		"never takes the place of a later one, failing late %s",
		async (when) => {
			const { root, api, host, beats, settled, id, ended, now } = await setup(stamps);
			const real = api.service.reportExit;
			const tries: { readonly at: Barrier; readonly fails: boolean }[] = [];
			const reported = vi.spyOn(api.service, "reportExit").mockImplementation(async (...report) => {
				const turnOf = tries.shift();
				await turnOf?.at.pass();
				if (turnOf?.fails) throw new Error("the store is away");
				return real(...report);
			});
			const tried = (fails: boolean) => {
				const at = barrier();
				tries.push({ at, fails });
				return at;
			};
			const ends = () =>
				host.send({ type: "event", event: { kind: "sandbox", at: 1, sandbox: host.sandboxes.get(id) } });
			const running = host.sandboxes.get(id) as HostSandbox;
			const first = tried(true);
			host.sandboxes.set(id, { ...running, ...ended });
			ends();
			await first.entered;
			let late = first;
			if (when === "on a heartbeat") {
				first.open();
				await settled();
				late = tried(true);
				host.send({ type: "heartbeat", heartbeat: { capacity: CAPACITY } });
				await late.entered;
			}
			// Started again, and ended again, before that one fails.
			await root.stopSandbox(id, { wait: true });
			await root.startSandbox(id, { wait: true });
			const second = tried(true);
			host.sandboxes.set(id, { ...(host.sandboxes.get(id) as HostSandbox), state: "stopped", error: "it crashed" });
			ends();
			await turn();
			late.open();
			await second.entered;
			second.open();
			await settled();
			reported.mockClear();
			await beats();
			expect(reported.mock.calls.map(([, , error]) => error)).toEqual(["it crashed"]);
			expect(await now()).toMatchObject({ state: "error", reason: hostExitReason("it crashed") });
		},
	);

	it("is said no more once its host says it runs", async () => {
		const { api, failing, says, beats, ended, now } = await setup(stamps);
		failing.placements = 1;
		await says(ended);
		const reported = vi.spyOn(api.service, "reportExit");
		await says({ ...ended, state: "running", error: undefined } as HostSandbox);
		await beats();
		expect(reported).not.toHaveBeenCalled();
		expect((await now()).state).toBe("running");
	});
});

describe("that a running sandbox's guest agent answers, or doesn't,", () => {
	const mute = (sandbox: HostSandbox, healthAt?: number) =>
		({ ...sandbox, health: "unresponsive", healthReason: "no answer", healthAt }) as HostSandbox;
	const well = (sandbox: HostSandbox, healthAt?: number) => ({ ...sandbox, healthAt }) as HostSandbox;
	const later = Date.now() + 60_000;

	it.each(["records", "reads", "placements"] as const)(
		"is said again on a heartbeat where that it answers again met %s that failed",
		async (which) => {
			const { failing, says, beats, running, now } = await setup();
			await says(mute(running, later));
			expect((await now()).health).toBe("unresponsive");
			failing[which] = 1;
			await says(well(running, later + 1));
			expect((await now()).health).toBe("unresponsive");
			await beats();
			expect((await now()).health).toBe("ok");
		},
	);

	it("is said again where a hello said it", async () => {
		const { failing, connects, beats, running, now } = await setup();
		failing.records = 1;
		await connects(mute(running, later));
		expect((await now()).health).not.toBe("unresponsive");
		await beats();
		expect((await now()).health).toBe("unresponsive");
	});

	it.each([true, false])(
		"is never said again once it has said more, a host that stamps it or not (%s)",
		async (stamps) => {
			const { api, failing, says, beats, running, now } = await setup(stamps);
			const at = (n: number) => (stamps ? later + n : undefined);
			failing.records = 1;
			await says(mute(running, at(0)));
			await says(well(running, at(1)));
			const reported = vi.spyOn(api.service, "reportHealth");
			await beats();
			expect(reported).not.toHaveBeenCalled();
			expect((await now()).health).not.toBe("unresponsive");
		},
	);

	it("never counts against a machine booted since", async () => {
		const { api, root, host, hosts, id, running, now } = await setup();
		const hostId = (await hosts.getPlacement(id))?.hostId ?? "";
		await root.stopSandbox(id, { wait: true });
		await root.startSandbox(id, { wait: true });
		const booted = host.sandboxes.get(id)?.healthAt ?? 0;
		expect(booted).toBeGreaterThan(running.healthAt ?? 0);
		await api.service.reportHealth(hostId, id, "unresponsive", "no answer", booted - 1);
		expect((await now()).health).not.toBe("unresponsive");
		await api.service.reportHealth(hostId, id, "unresponsive", "no answer", booted + 1);
		expect((await now()).health).toBe("unresponsive");
	});
});

describe("what a host says of a sandbox it has no placement for", () => {
	it("isn't asked about again on its heartbeats, and leaves what it says of its own as it was", async () => {
		const { hosts, failing, says, beats, id, ended, now } = await setup();
		failing.records = 1;
		await says(ended);
		for (const other of ["sbx-none", "x".repeat(10_000)]) await says({ ...ended, id: other } as HostSandbox);
		// An earlier attempt's, by another name: not the one that ended.
		await says({ ...ended, state: "deleted", error: undefined, admission: "adm_earlier" } as HostSandbox);
		const read = vi.spyOn(hosts, "getPlacement");
		await beats();
		expect(new Set(read.mock.calls.map(([sandboxId]) => sandboxId))).toEqual(new Set([id]));
		expect((await now()).state).toBe("error");
	});
});

it("passes over what a host says of an ID Kantel could never have given it, which it would otherwise keep", async () => {
	const { failing, says, ended } = await setup();
	failing.reads = 1;
	await says({ ...ended, id: "x".repeat(10_000) } as HostSandbox);
	expect(failing.reads).toBe(1);
});

describe("an exit said again", () => {
	it("counts only against a run begun before it was first said, where the run names no machine", async () => {
		const { api, id, hosts, now } = await setup(false);
		const hostId = (await hosts.getPlacement(id))?.hostId ?? "";
		const still = async () => true;
		await api.service.reportExit(hostId, id, WHY, undefined, { at: Date.now() - 60_000, still });
		expect((await now()).state).toBe("running");
		await api.service.reportExit(hostId, id, WHY, undefined, { at: Date.now(), still: async () => false });
		expect((await now()).state).toBe("running");
		await api.service.reportExit(hostId, id, WHY, undefined, { at: Date.now(), still });
		expect((await now()).state).toBe("error");
	});
});
