// What a host says of one sandbox is taken in the order it said it, whichever of the writes takes longer: an earlier word
// never undoes a later one, and that its machine ended is never passed over for a later word that doesn't say so.
import { createKantelClient } from "@kantel/api/sdk";
import { createComputeApi, createMemoryStore, hostExitReason, joinTokenSpender } from "@kantel/compute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import { createHostHub, type HostHub, type HostHubOptions } from "../src/hub.ts";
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

/**
 * `stamps`: whether the host names each machine it boots (`HOST_FEATURES.exitStamps`). `still`: whether all happens in one
 * millisecond, by Kantel's clock. `ordered`: whether the order its frames came in is known, as it isn't where another gateway
 * has the host.
 */
async function setup(stamps = true, { still = false, ordered = true } = {}) {
	const began = Date.now();
	const now = () => (still ? began : Date.now());
	const placements = createMemoryHostStore();
	const { store, hold, quiet } = heldStore(placements);
	const service = createHostsService({
		store,
		publicUrl: "https://kantel.test",
		log: () => undefined,
		clock: { now },
		...(ordered
			? {}
			: {
					hub(hooks: HostHubOptions) {
						const hub = createHostHub({ ...hooks, onEvent: (from, event) => hooks.onEvent?.(from, event) });
						return {
							...hub,
							call: (to, method, params, { onAnswer: _, ...how } = {}) => hub.call(to, method, params, how),
						} satisfies HostHub;
					},
				}),
	});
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
		now,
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
		// What the host says next is of a later millisecond than its run's start, as any machine's end is, however fast this
		// goes: of the same one, an end that isn't its newest word is taken for an earlier run's.
		const made = now();
		if (!still) await vi.waitFor(() => expect(now()).toBeGreaterThan(made), { interval: 1 });
		const running = host.sandboxes.get(id) as HostSandbox;
		return { id, running, ended: { ...running, state: "stopped", error: WHY } as HostSandbox };
	};
	return {
		api,
		placements,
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

	it.each([
		{ what: "start", by: "in the same millisecond" },
		{ what: "create", by: "in the same millisecond" },
		{ what: "start", by: "where the order isn't known" },
	] as const)("the answer of a $what never undoes an end that came straight after it, $by", async ({ what, by }) => {
		const ordered = by === "in the same millisecond";
		const { api, root, host, hold, create, beats, settled, states, placements } = await setup(stamps, {
			still: ordered,
			ordered,
		});
		const made = what === "start" ? await create() : undefined;
		if (made !== undefined) {
			await root.stopSandbox(made.id, { wait: true });
			await settled();
		}
		// In no state that its host says: writing one it has already leaves no time to go by.
		const was =
			made === undefined
				? undefined
				: await placements.updatePlacement(made.id, (latest) => ({ ...latest, state: "paused" }));
		// Its `running` event, which writes the same, would be held in its answer's place. What comes of that one is above.
		host.tells = false;
		const exits = vi.spyOn(api.service, "reportExit");
		// Both frames are in the gateway's hands before anything that waits for the first goes on.
		const send = host.send.bind(host);
		let ended = "";
		host.send = (message: object) => {
			send(message);
			const { type, result } = message as { readonly type: string; readonly result?: HostSandbox };
			if (type !== "result" || result?.state !== "running") return;
			host.send = send;
			ended = result.id;
			const sandbox = { ...result, state: "stopped", error: WHY };
			send({ type: "event", event: { kind: "sandbox", at: 1, sandbox } });
		};
		// A boot takes some time, which is all there is to go by where the order isn't known.
		if (!ordered) host.hold = () => new Promise((resolve) => setTimeout(resolve, 5));
		// The answer's write is made last of all, where it is made.
		const answer =
			was === undefined
				? hold("replacePlacement")
				: hold("updatePlacement", (_, change) => change(was)?.state === "running");
		const doing =
			made === undefined
				? root.createSandbox({ type: "microvm", wait: true })
				: root.startSandbox(made.id, { wait: true });
		await vi.waitFor(() => expect(exits).toHaveBeenCalled());
		answer.open();
		await doing;
		await settled();
		// Looked at before a heartbeat, whose retry of the end would write it again.
		expect((await states(ended)).placed).toBe("stopped");
		await beats();
		expect(await states(ended)).toEqual({ placed: "stopped", is: "error" });
	});

	it.each(["hasn't it", "it ended, told at once", "it ended, told late", "it ended, told in its hello"])(
		"that %s, being written as its host connects again, leaves a run booted since alone",
		async (word) => {
			const { api, root, host, holdRecord, create, says, settled, states } = await setup(stamps, { still: true });
			const { id, running, ended } = await create();
			const welcomes = () => host.sent.filter(({ type }) => type === "welcome").length;
			let writing: Barrier;
			if (word === "hasn't it") {
				writing = holdRecord();
				host.sandboxes.clear();
				host.connect();
			} else if (word === "it ended, told in its hello") {
				writing = holdRecord();
				host.connect([ended]);
			} else if (word === "it ended, told at once") {
				writing = holdRecord();
				says(ended);
			} else {
				// One that waited its turn.
				const slow = barrier();
				vi.spyOn(api.service, "reportHealth").mockImplementationOnce(() => slow.pass());
				says(running);
				await slow.entered;
				says(ended);
				writing = holdRecord();
				slow.open();
			}
			// What is written has been found to stand, and its host takes another connection, and boots the sandbox, before it is.
			await writing.entered;
			const before = welcomes();
			host.connect([{ ...running, state: "stopped" } as HostSandbox]);
			await vi.waitFor(() => expect(welcomes()).toBe(before + 1));
			await root.stopSandbox(id, { wait: true });
			expect((await root.startSandbox(id, { wait: true })).state).toBe("running");
			writing.open();
			await settled();
			expect(await states(id)).toEqual({ placed: "running", is: "running" });
		},
	);

	it("that it ended, being written as it is started again on the same connection, leaves the new run alone", async () => {
		const { root, host, holdRecord, create, says, settled, states } = await setup(stamps, { still: true });
		const { id, ended } = await create();
		const writing = holdRecord();
		says(ended);
		await writing.entered;
		host.sandboxes.set(id, ended);
		await root.stopSandbox(id, { wait: true });
		expect((await root.startSandbox(id, { wait: true })).state).toBe("running");
		writing.open();
		await settled();
		expect(await states(id)).toEqual({ placed: "running", is: "running" });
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

it("an end in a hello still being taken counts against no run booted once the host has said another", async () => {
	const { api, root, host, create, settled, states } = await setup(false);
	// As many as are told at once, and one that waits behind them.
	const slow = [await create(), await create(), await create(), await create()];
	const last = await create();
	const real = api.service.reportExit;
	const telling = barrier();
	const told = vi.spyOn(api.service, "reportExit").mockImplementation(async (...report) => {
		if (report[1] !== last.id) await telling.pass();
		return real(...report);
	});
	host.connect([...slow.map(({ ended }) => ended), last.ended]);
	await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(4));
	host.connect([{ ...last.running, state: "stopped" } as HostSandbox]);
	await vi.waitFor(() => expect(host.sent.filter(({ type }) => type === "welcome")).toHaveLength(2));
	await root.stopSandbox(last.id, { wait: true });
	expect((await root.startSandbox(last.id, { wait: true })).state).toBe("running");
	telling.open();
	await settled();
	expect(await states(last.id)).toEqual({ placed: "running", is: "running" });
	expect((await states(slow[0]?.id ?? "")).is).toBe("error");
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
