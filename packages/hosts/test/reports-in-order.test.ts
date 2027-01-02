// What a host says of one sandbox is taken in the order it said it, whichever of the writes takes longer: an earlier word
// never undoes a later one, and that its machine ended is never passed over for a later word that doesn't say so.
import { createKantelClient } from "@kantel/api/sdk";
import { createComputeApi, createMemoryStore, hostExitReason, joinTokenSpender } from "@kantel/compute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import { HOST_FEATURES, type HostSandbox } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore } from "../src/store.ts";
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
	const placements = createMemoryHostStore();
	const { store, hold, quiet } = heldStore(placements);
	const service = createHostsService({ store, publicUrl: "https://kantel.test", log: () => undefined });
	const memory = createMemoryStore();
	/** What the next write of a sandbox's record waits at, if anything. */
	const records: { at?: Barrier | undefined } = {};
	const api = createComputeApi({
		store: {
			...memory,
			sandboxes: {
				...memory.sandboxes,
				async update(...args) {
					const at = records.at;
					records.at = undefined;
					await at?.pass();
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
	service.useJoinTokens(joinTokenSpender(api.store));
	service.useCompute({
		secrets: async () => undefined,
		recordEgress: async () => undefined,
		reportExit: (...report) => api.service.reportExit(...report),
		reportGone: (...report) => api.service.reportGone(...report),
		reportBack: (...report) => api.service.reportBack(...report),
		reportHealth: (...report) => api.service.reportHealth(...report),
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
	const features = [HOST_FEATURES.egressPolicy, HOST_FEATURES.guestHealth];
	const host = new FakeHost(service, hostId, stamps ? [...features, HOST_FEATURES.exitStamps] : features);
	host.stampsMachines = stamps;
	host.tells = true;
	host.connect();
	await vi.waitFor(() => expect(host.welcomed()).toBe(true));
	const settled = async () => {
		await quiet();
		await api.service.idle();
		await quiet();
	};
	await settled();
	const create = async () => {
		const { id } = await root.createSandbox({ type: "microvm", wait: true });
		const running = host.sandboxes.get(id) as HostSandbox;
		return { id, running, ended: { ...running, state: "stopped", error: WHY } as HostSandbox };
	};
	return {
		api,
		root,
		host,
		hold,
		/** The next write of a sandbox's record waits at the barrier answered. */
		holdRecord() {
			records.at = barrier();
			return records.at;
		},
		settled,
		create,
		says(sandbox: HostSandbox) {
			host.send({ type: "event", event: { kind: "sandbox", at: Date.now(), sandbox } });
		},
		async beats() {
			host.send({ type: "heartbeat", heartbeat: { capacity: CAPACITY } });
			await settled();
		},
		/** The state of a sandbox's placement, and of the sandbox. */
		async states(id: string) {
			return { placed: (await placements.getPlacement(id))?.state, is: (await root.getSandbox(id)).state };
		},
		now: (id: string) => root.getSandbox(id),
	};
}

describe.each([
	{ host: "names its machines", stamps: true },
	{ host: "names no machine", stamps: false },
])("on a host that $host", ({ stamps }) => {
	it("a slow word that a sandbox runs never undoes that its machine ended since", async () => {
		const { create, hold, says, settled, states, now } = await setup(stamps);
		const { id, running, ended } = await create();
		const slow = hold("updatePlacement");
		says(running);
		await slow.entered;
		says(ended);
		await turn();
		slow.open();
		await settled();
		expect(await states(id)).toEqual({ placed: "stopped", is: "error" });
		expect((await now(id)).reason).toBe(hostExitReason(WHY));
	});

	it("nor where that it ended couldn't be told at first, which a heartbeat then does", async () => {
		const { api, create, hold, says, beats, settled, states } = await setup(stamps);
		const { id, running, ended } = await create();
		const slow = hold("updatePlacement");
		says(running);
		await slow.entered;
		vi.spyOn(api.service, "reportExit").mockRejectedValueOnce(new Error("the store is away"));
		says(ended);
		await turn();
		slow.open();
		await settled();
		expect((await states(id)).is).toBe("running");
		await beats();
		expect(await states(id)).toEqual({ placed: "stopped", is: "error" });
	});

	it("that its machine ended is told though the host says it runs again before its turn comes", async () => {
		const { api, create, hold, says, settled, states } = await setup(stamps);
		const { id, running, ended } = await create();
		const exits = vi.spyOn(api.service, "reportExit");
		const slow = hold("updatePlacement");
		says(running);
		await slow.entered;
		says(ended);
		says(running);
		says(running);
		await turn();
		slow.open();
		await settled();
		expect(exits).toHaveBeenCalledOnce();
		// As it would be had each been taken at once: the run that ended is over, and what the host has now is known.
		expect(await states(id)).toEqual({ placed: "running", is: "error" });
	});

	it("that its machine ended is newer than what was said before it, however late that was written", async () => {
		const { create, hold, says, settled, states } = await setup(stamps);
		const { id, running, ended } = await create();
		says({ ...running, state: "stopped" } as HostSandbox);
		await settled();
		const slow = hold("updatePlacement");
		says(running);
		await slow.entered;
		says(ended);
		says(running);
		await new Promise((resolve) => setTimeout(resolve, 5));
		slow.open();
		await settled();
		expect(await states(id)).toEqual({ placed: "running", is: "error" });
	});

	it("that its machine ended counts against no run begun while it waited its turn", async () => {
		const { root, host, create, hold, says, settled, states } = await setup(stamps);
		const { id, running, ended } = await create();
		const slow = hold("updatePlacement");
		says(running);
		await slow.entered;
		says(ended);
		await turn();
		host.sandboxes.set(id, ended);
		await root.stopSandbox(id, { wait: true });
		expect((await root.startSandbox(id, { wait: true })).state).toBe("running");
		slow.open();
		await settled();
		expect(await states(id)).toEqual({ placed: "running", is: "running" });
	});

	it("a hello's word that a machine ended is taken before its events, behind an earlier connection's", async () => {
		const { api, host, hold, create, says, settled, states } = await setup(stamps);
		const { id, running, ended } = await create();
		const slow = barrier();
		vi.spyOn(api.service, "reportHealth").mockImplementationOnce(() => slow.pass());
		says(running);
		await slow.entered;
		const reading = hold("placementsOn");
		host.sandboxes.set(id, ended);
		host.connect();
		await reading.entered;
		says(running);
		reading.open();
		await vi.waitFor(() => expect(host.sent.filter(({ type }) => type === "welcome")).toHaveLength(2));
		const exits = vi.spyOn(api.service, "reportExit");
		await turn();
		expect(exits).not.toHaveBeenCalled();
		slow.open();
		await settled();
		// The end is told, and what the host says it has now is recorded.
		expect(await states(id)).toEqual({ placed: "running", is: "error" });
	});

	it.each(["that waited its turn", "taken at once"])(
		"an end %s, come before its own boot is published, is that run's",
		async (when) => {
			const { api, root, host, holdRecord, create, says, beats, settled, states } = await setup(stamps);
			const { id } = await create();
			await root.stopSandbox(id, { wait: true });
			await settled();
			// Its host says that it runs, and then answers the start, whose publishing is held.
			const told = barrier();
			let publishing: Barrier | undefined;
			vi.spyOn(api.service, "reportHealth").mockImplementationOnce(() => {
				publishing = holdRecord();
				return when === "taken at once" ? Promise.resolve() : told.pass();
			});
			const starting = root.startSandbox(id, { wait: true });
			await vi.waitFor(() => expect(publishing).toBeDefined());
			await publishing?.entered;
			says({ ...(host.sandboxes.get(id) as HostSandbox), state: "stopped", error: WHY });
			// Later than it was said, by the clock its start is kept by.
			await new Promise((resolve) => setTimeout(resolve, 5));
			publishing?.open();
			await starting;
			told.open();
			await settled();
			if (when === "taken at once") await beats();
			expect(await states(id)).toEqual({ placed: "stopped", is: "error" });
		},
	);

	it("the answer of a start never undoes that its machine ended since", async () => {
		const { root, host, hold, create, says, settled, states } = await setup(stamps);
		const { id } = await create();
		await root.stopSandbox(id, { wait: true });
		await settled();
		// The answer is written before its `running` event, which reads the placement first. Were it not, the end would wait.
		const answer = hold("updatePlacement");
		const starting = root.startSandbox(id, { wait: true });
		await answer.entered;
		await new Promise((resolve) => setTimeout(resolve, 5));
		says({ ...(host.sandboxes.get(id) as HostSandbox), state: "stopped", error: WHY });
		await vi.waitFor(async () => expect((await states(id)).placed).toBe("stopped"));
		answer.open();
		await starting;
		await settled();
		expect((await states(id)).placed).toBe("stopped");
	});

	it("a slow word that its guest doesn't answer never undoes that it does since", async () => {
		const { api, create, says, settled, now } = await setup(stamps);
		const { id, running } = await create();
		const real = api.service.reportHealth;
		const slow = barrier();
		vi.spyOn(api.service, "reportHealth").mockImplementationOnce(async (...report) => {
			await slow.pass();
			return real(...report);
		});
		const at = (n: number) => (stamps ? { healthAt: Date.now() + 60_000 + n } : {});
		says({ ...running, health: "unresponsive", healthReason: "no answer", ...at(0) } as HostSandbox);
		await slow.entered;
		says({ ...running, ...at(1) } as HostSandbox);
		await turn();
		slow.open();
		await settled();
		expect((await now(id)).health).not.toBe("unresponsive");
	});

	it("nor does one from before the host connected again, which its hello doesn't wait for", async () => {
		const { api, host, create, says, settled, now } = await setup(stamps);
		const { id, running } = await create();
		const real = api.service.reportHealth;
		const slow = barrier();
		vi.spyOn(api.service, "reportHealth").mockImplementationOnce(async (...report) => {
			await slow.pass();
			return real(...report);
		});
		const at = (n: number) => (stamps ? { healthAt: Date.now() + 60_000 + n } : {});
		says({ ...running, health: "unresponsive", healthReason: "no answer", ...at(0) } as HostSandbox);
		await slow.entered;
		const welcomes = () => host.sent.filter(({ type }) => type === "welcome").length;
		const before = welcomes();
		host.connect([{ ...running, ...at(1) } as HostSandbox]);
		await vi.waitFor(() => expect(welcomes()).toBeGreaterThan(before));
		slow.open();
		await settled();
		expect((await now(id)).health).not.toBe("unresponsive");
	});
});

it("a hello still being taken says no more once the host has said another", async () => {
	const { api, host, create, settled, now } = await setup(false);
	const [watched, other] = [await create(), await create()];
	const mute = { ...watched.running, health: "unresponsive", healthReason: "no answer" } as HostSandbox;
	const real = api.service.reportExit;
	const slow = barrier();
	vi.spyOn(api.service, "reportExit").mockImplementationOnce(async (...report) => {
		await slow.pass();
		return real(...report);
	});
	// The first is held up by what it says of another sandbox, before it says how this one's guest is.
	host.connect([mute, other.ended]);
	await slow.entered;
	const health = vi.spyOn(api.service, "reportHealth");
	host.connect([watched.running, other.ended]);
	await vi.waitFor(() => expect(health).toHaveBeenCalled());
	slow.open();
	await settled();
	expect((await now(watched.id)).health).not.toBe("unresponsive");
	expect((await now(other.id)).state).toBe("error");
});

it("one sandbox's slow write holds up no other's", async () => {
	const { create, hold, says, settled, states } = await setup();
	const [slow, other] = [await create(), await create()];
	const held = hold("updatePlacement");
	says(slow.ended);
	await held.entered;
	says(other.ended);
	await vi.waitFor(async () => expect(await states(other.id)).toEqual({ placed: "stopped", is: "error" }));
	expect((await states(slow.id)).is).toBe("running");
	held.open();
	await settled();
	expect((await states(slow.id)).is).toBe("error");
});

it("an event that comes while its host's hello is still being taken waits for that, and doesn't hold it up", async () => {
	const { host, create, hold, says, settled, states } = await setup();
	const { id, running, ended } = await create();
	const reading = hold("placementsOn");
	host.connect([ended]);
	await reading.entered;
	says({ ...running, error: undefined } as HostSandbox);
	await turn();
	reading.open();
	await vi.waitFor(() => expect(host.sent.filter(({ type }) => type === "welcome")).toHaveLength(2));
	await settled();
	// The hello said its machine ended, and the event that it runs again: the one is told, and the other recorded.
	expect(await states(id)).toEqual({ placed: "running", is: "error" });
});
