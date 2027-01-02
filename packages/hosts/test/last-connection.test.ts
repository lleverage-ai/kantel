// What a host says changes its placement only while the connection it said it on is the host's last: an event, a hello or a
// call's answer still being taken as the host connects again says nothing against the hello it then says. Each step held
// open here is held by a barrier, so the order is the one named.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import {
	createHostCluster,
	createMemoryClusterStore,
	createReplicaKey,
	type HostCluster,
	type PeerTransport,
} from "../src/cluster.ts";
import { HOST_FEATURES, HostMethods, type HostSandbox } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore, type PlacementRecord } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { heldStore, turn } from "./barrier.ts";
import { FakeHost } from "./fake-host.ts";

const ID = "sbx-last";
const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

/** `names`: whether the host names what each sandbox was made for (`HOST_FEATURES.admissions`). */
async function setup(names = true) {
	const store = createMemoryHostStore();
	const { store: through, hold, quiet } = heldStore(store);
	const service = createHostsService({ store: through, publicUrl: "https://kantel.test", log: () => undefined });
	const gone: string[] = [];
	const health: string[] = [];
	service.useCompute({
		secrets: async () => undefined,
		recordEgress: async () => undefined,
		reportHealth: async (_host, sandboxId, said) => void health.push(`${sandboxId} ${said}`),
		reportGone: async (_host, sandboxId, { still }) => {
			if (await still()) gone.push(sandboxId);
		},
	});
	closers.push(() => service.close());
	const token = await service.createJoinToken({ name: "box" });
	const { hostId } = await service.register({ token: token.token });
	const host = new FakeHost(service, hostId, names ? [HOST_FEATURES.admissions] : []);
	const welcomes = () => host.sent.filter(({ type }) => type === "welcome").length;
	/** The host connects with these, and is welcomed. */
	const connects = async (...sandboxes: HostSandbox[]) => {
		const before = welcomes();
		host.sandboxes.clear();
		host.connect(sandboxes);
		await vi.waitFor(() => expect(welcomes()).toBeGreaterThan(before));
	};
	const says = (sandbox: HostSandbox) =>
		host.send({ type: "event", event: { kind: "sandbox", at: Date.now(), sandbox } });
	await connects();
	await service.sandboxes.create({ sandboxId: ID, tier: "microvm" });
	const running = host.sandboxes.get(ID);
	if (running === undefined) throw new Error("not made");
	return {
		service,
		store,
		host,
		hostId,
		hold,
		quiet,
		gone,
		health,
		connects,
		says,
		running,
		stopped: { ...running, state: "stopped" } as HostSandbox,
		state: async () => (await store.getPlacement(ID))?.state,
	};
}

describe.each([
	{ host: "names what it made", names: true },
	{ host: "names nothing it made", names: false },
])("the word of a host that $host", ({ names }) => {
	it.each(["getPlacement", "getHost", "updatePlacement"] as const)(
		"in an event, held at %s as it connects again without the sandbox, leaves it lost",
		async (step) => {
			const { hold, quiet, gone, connects, says, stopped, state } = await setup(names);
			const at = hold(step);
			says(stopped);
			await at.entered;
			await connects();
			expect(await state()).toBe("lost");
			at.open();
			await quiet();
			expect(await state()).toBe("lost");
			expect(gone).toEqual([ID]);
		},
	);

	it("that it deleted the sandbox, held as it connects again with it, leaves it there", async () => {
		const { hold, quiet, connects, says, running, state } = await setup(names);
		const at = hold("removePlacementIf");
		says({ ...running, state: "deleted" } as HostSandbox);
		await at.entered;
		await connects(running);
		at.open();
		await quiet();
		expect(await state()).toBe("running");
	});

	it("in a hello, held at its write as another comes without the sandbox, is refused, and leaves it lost", async () => {
		const { host, hold, quiet, gone, connects, running, state } = await setup(names);
		await connects();
		expect(await state()).toBe("lost");
		// The earlier one has it again.
		const at = hold("updatePlacement");
		host.connect([running]);
		await at.entered;
		await connects();
		at.open();
		await quiet();
		expect(await state()).toBe("lost");
		expect(gone).toEqual([ID, ID]);
	});

	it("in a hello, held before it is written at all, changes nothing once another was taken", async () => {
		const { host, hold, quiet, connects, running, state } = await setup(names);
		for (const step of ["getHost", "updateHost", "placementsOn"] as const) {
			const at = hold(step);
			host.connect([{ ...running, state: "stopped" }]);
			await at.entered;
			await connects(running);
			at.open();
			await quiet();
			expect(await state(), step).toBe("running");
			// The later one is still the host's, so what it says is taken.
			host.send({
				type: "event",
				event: { kind: "sandbox", at: Date.now(), sandbox: { ...running, state: "stopped" } },
			});
			await quiet();
			expect(await state(), step).toBe("stopped");
			await connects(running);
		}
	});

	it("in a call's answer, held at its write as it connects again without the sandbox, leaves it lost", async () => {
		const { service, hold, quiet, connects, running, state } = await setup(names);
		for (const method of [HostMethods.stop, HostMethods.start]) {
			const at = hold("updatePlacement");
			const answered = service.sandboxes.call(ID, method);
			await at.entered;
			await connects();
			at.open();
			await answered;
			await quiet();
			expect(await state(), method).toBe("lost");
			await connects(running);
		}
	});

	it("in a create's answer, held at its write, never undoes what it says as it connects again", async () => {
		const { service, store, host, hold, connects } = await setup(names);
		const at = hold("replacePlacement");
		const making = service.sandboxes.create({ sandboxId: "sbx-next", tier: "microvm" });
		await at.entered;
		const made = host.sandboxes.get("sbx-next") as HostSandbox;
		await connects({ ...made, state: "stopped" });
		at.open();
		expect((await making).placement).toMatchObject({ state: "stopped" });
		expect(await store.getPlacement("sbx-next")).toMatchObject({ state: "stopped" });
	});

	it("in a create's answer, held as it connects again without it, leaves the create's outcome unknown", async () => {
		const { service, store, hold, connects } = await setup(names);
		const at = hold("replacePlacement");
		const making = service.sandboxes.create({ sandboxId: "sbx-next", tier: "microvm" });
		await at.entered;
		await connects();
		at.open();
		await expect(making).rejects.toThrow("couldn't be recorded");
		expect(await store.getPlacement("sbx-next")).toMatchObject({ state: "lost" });
	});

	it("of a sandbox a lost host's fence has taken meanwhile changes nothing", async () => {
		const { service, store, hold, quiet, says, stopped } = await setup(names);
		const fence = () => store.updatePlacement(ID, (latest) => ({ ...latest, state: "lost", fenced: 1, updatedAt: 1 }));
		const at = hold("updatePlacement");
		says(stopped);
		await at.entered;
		await fence();
		at.open();
		await quiet();
		expect(await store.getPlacement(ID)).toMatchObject({ state: "lost", fenced: 1 });

		const write = hold("replacePlacement");
		const making = service.sandboxes.create({ sandboxId: "sbx-next", tier: "microvm" });
		await write.entered;
		await store.updatePlacement("sbx-next", (latest) => ({ ...latest, state: "lost", fenced: 1 }));
		write.open();
		await expect(making).rejects.toThrow("replaced while it was being made");
		expect(await store.getPlacement("sbx-next")).toMatchObject({ state: "lost", fenced: 1 });
	});

	it("that changes nothing of its placement is taken no more than one that does", async () => {
		const { service, store, host, hold, quiet, health, connects, says, running, state } = await setup(names);
		// An event, of how its guest is.
		const unresponsive = { ...running, health: "unresponsive" };
		says(unresponsive);
		await quiet();
		expect(health).toEqual([`${ID} unresponsive`]);
		const event = hold("updatePlacement");
		says(unresponsive);
		await event.entered;
		await connects(running);
		event.open();
		await quiet();
		expect(health).toHaveLength(1);

		// An answer that it has none, of one it had said so of, as its next hello names it.
		await connects();
		const lost = (await store.getPlacement(ID)) as PlacementRecord;
		expect(await service.sandboxes.ask(lost)).toBe("none");
		const answer = hold("updatePlacement");
		const asking = service.sandboxes.ask(lost);
		await answer.entered;
		const reading = hold("placementsOn");
		host.connect([running]);
		await reading.entered;
		answer.open();
		expect(await asking).toBe("unsure");
		reading.open();
		await quiet();
		expect(await state()).toBe("running");
	});

	it("in an event that comes as its hello is still being taken is newer than the hello's", async () => {
		const { host, hold, quiet, connects, says, running, stopped, state } = await setup(names);
		await connects(stopped);
		const at = hold("updateHost");
		host.connect([stopped]);
		await at.entered;
		says(running);
		// Long enough for it to be taken, were it not to wait for its hello.
		for (let turns = 0; turns < 10; turns++) await turn();
		at.open();
		await quiet();
		expect(await state()).toBe("running");
	});
});

describe("gateway replicas", () => {
	it("take an event or an answer on one only while the host has said hello on no other since", async () => {
		const hosts = createMemoryHostStore();
		const clusters = createMemoryClusterStore();
		const nodes = new Map<string, HostCluster>();
		const transport = {
			call: (to, hostId, method, params, options) => nodes.get(to.id)?.local().call(hostId, method, params, options),
			disconnect: async (to, hostId, code, reason) => nodes.get(to.id)?.local().disconnect(hostId, code, reason),
			rewelcome: async () => undefined,
			openPort: () => Promise.reject(new Error("not used")),
		} as PeerTransport;
		const replica = async (id: string) => {
			const node = createHostCluster({
				store: clusters,
				transport,
				replicaId: id,
				url: `http://${id}.internal`,
				key: await createReplicaKey(),
				log: () => undefined,
			});
			nodes.set(id, node);
			const { store, hold, quiet } = heldStore(hosts);
			const service = createHostsService({
				store,
				publicUrl: "https://kantel.test",
				cluster: node,
				log: () => undefined,
			});
			await node.start();
			closers.push(
				() => service.close(),
				() => void node.stop().catch(() => undefined),
			);
			return { node, service, hold, quiet };
		};
		const a = await replica("rep_a");
		const b = await replica("rep_b");
		const token = await a.service.createJoinToken({ name: "box" });
		const { hostId } = await a.service.register({ token: token.token });
		const connects = async ({ service }: typeof a, ...sandboxes: HostSandbox[]) => {
			const host = new FakeHost(service, hostId, [HOST_FEATURES.admissions]);
			host.connect(sandboxes);
			await vi.waitFor(() => expect(host.welcomed()).toBe(true));
			await Promise.all([a.node.tick(), b.node.tick()]);
			return host;
		};
		const first = await connects(a);
		await a.service.sandboxes.create({ sandboxId: ID, tier: "microvm" });
		const running = first.sandboxes.get(ID) as HostSandbox;
		const state = async () => (await hosts.getPlacement(ID))?.state;

		// Its event on one, written once it is on the other.
		const event = a.hold("updatePlacement");
		first.send({ type: "event", event: { kind: "sandbox", at: 1, sandbox: { ...running, state: "stopped" } } });
		await event.entered;
		await connects(b);
		event.open();
		await a.quiet();
		expect(await state()).toBe("lost");

		// Its answer to a call relayed to the other, written once it is back on the first.
		await connects(b, running);
		await a.service.sandboxes.call(ID, HostMethods.stop);
		expect(await state()).toBe("stopped");
		// Written by the one it was relayed to, which the host answered.
		const answer = b.hold("updatePlacement");
		const stopping = a.service.sandboxes.call(ID, HostMethods.start);
		await answer.entered;
		await connects(a);
		answer.open();
		await stopping;
		expect(await state()).toBe("lost");
	});
});

describe("where a sandbox is placed", () => {
	it("is nowhere once a lost host's fence holds it, whatever its state says", async () => {
		const { service, store, hostId } = await setup();
		const { scheduler } = createHostBackend({
			hosts: service,
			publicUrl: "https://kantel.test",
			tickets: createTunnelTickets(createMemoryRelayStore()),
		});
		expect(await scheduler?.placedOn(ID)).toBe(hostId);
		await store.updatePlacement(ID, (latest) => ({ ...latest, state: "running", fenced: 1 }));
		expect(await scheduler?.placedOn(ID)).toBeUndefined();
	});
});
