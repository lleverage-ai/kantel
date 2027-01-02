// What one gateway passes on to another for a sandbox is judged by the gateway that has its host's link, as it sends it: the
// sandbox's placement, as it is right then, must be the one it was sent for. And what the host answers of the sandbox is
// written there too, where its events are, so the two are in the order the host said them.
import { KantelError } from "@kantel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import {
	createHostCluster,
	createMemoryClusterStore,
	createReplicaKey,
	type HostCluster,
	type PeerTransport,
} from "../src/cluster.ts";
import { unanswered } from "../src/host-errors.ts";
import { HOST_FEATURES, HostMethods, type HostSandbox } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore, type PlacementRecord } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { type Barrier, barrier, heldStore } from "./barrier.ts";
import { FakeHost } from "./fake-host.ts";

const ID = "sbx-relayed";
const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

/** What a gateway from before this has of a call's options: it reads nothing else off the wire. */
const older = <T extends object>({
	sentFor: _,
	onRecorded: __,
	...rest
}: T & { sentFor?: unknown; onRecorded?: unknown }) => rest;

/** Two gateways over one registry, the host connected to `holder` and everything asked of `asker`. */
async function setup() {
	const registry = createMemoryHostStore();
	const members = createMemoryClusterStore();
	const nodes = new Map<string, HostCluster>();
	/** What the next thing passed on waits at, on its way. */
	let relay: Barrier | undefined;
	/** One of them is from before either said what a call is sent for, and whether its answer is recorded. */
	let mixed = false;
	const passed = async <T>(
		to: string,
		options: T,
	): Promise<{ readonly local: ReturnType<HostCluster["local"]>; readonly how: T }> => {
		const at = relay;
		relay = undefined;
		await at?.pass();
		const local = nodes.get(to)?.local();
		if (local === undefined) throw new Error("no such gateway");
		return { local, how: (mixed ? older((options ?? {}) as object) : options) as T };
	};
	const transport: PeerTransport = {
		async call(to, hostId, method, params, options) {
			const { local, how } = await passed(to.id, options);
			return local.call(hostId, method, params, how);
		},
		async openPort(to, hostId, sandboxId, port, sink, opening) {
			const { local, how } = await passed(to.id, opening);
			return local.openPort(hostId, sandboxId, port, sink, how);
		},
		rewelcome: async () => undefined,
		disconnect: async (to, hostId, code, reason) => nodes.get(to.id)?.local().disconnect(hostId, code, reason),
	};
	const gateway = async (id: string) => {
		const node = createHostCluster({
			store: members,
			transport,
			replicaId: id,
			url: `http://${id}.internal`,
			key: await createReplicaKey(),
			heartbeatMs: 60_000,
			log: () => undefined,
		});
		nodes.set(id, node);
		const { store, hold, quiet } = heldStore(registry);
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
	const holder = await gateway("rep_holder");
	const asker = await gateway("rep_asker");
	const token = await holder.service.createJoinToken({ name: "box" });
	const { hostId } = await holder.service.register({ token: token.token });
	const host = new FakeHost(holder.service, hostId, [
		HOST_FEATURES.admissions,
		HOST_FEATURES.operations,
		HOST_FEATURES.fileParts,
		HOST_FEATURES.execControl,
		HOST_FEATURES.stickyDisks,
		HOST_FEATURES.sandboxEnv,
	]);
	const connects = async (...sandboxes: HostSandbox[]) => {
		const welcomes = () => host.sent.filter(({ type }) => type === "welcome").length;
		const before = welcomes();
		host.sandboxes.clear();
		host.connect(sandboxes);
		await vi.waitFor(() => expect(welcomes()).toBeGreaterThan(before));
	};
	await connects();
	await holder.service.sandboxes.create({ sandboxId: ID, tier: "microvm" });
	await asker.node.tick();
	const running = host.sandboxes.get(ID) as HostSandbox;
	const backend = createHostBackend({
		hosts: asker.service,
		publicUrl: "https://kantel.test",
		tickets: createTunnelTickets(createMemoryRelayStore()),
	});
	const bytes = new TextEncoder().encode("its own");
	/** Everything passed on to a placed sandbox's host. */
	const sends = {
		"a command": () => backend.exec(ID, { command: "env", env: { TOKEN: "its own" }, commandId: "cmd_1" }),
		"its environment": () => backend.updateEnv(ID, { TOKEN: "its own" }),
		"a start": () => asker.service.sandboxes.call(ID, HostMethods.start, {}),
		"a stop": () => asker.service.sandboxes.call(ID, HostMethods.stop),
		"a snapshot": () => backend.takeSnapshot(ID),
		"a disk's commit": () => backend.commitStickyDisk(ID, "dsk_1", "v1"),
		"a file whole": () => backend.writeFile(ID, "/f", bytes),
		"a file's parts made one": () => backend.fileParts.complete(ID, "/f", "upload-1", bytes.length, "0".repeat(64)),
		"a port": () =>
			asker.service.sandboxes.openPort(ID, 8080, { data: () => undefined, end: () => undefined }).then(() => undefined),
	};
	return {
		registry,
		holder,
		asker,
		host,
		running,
		connects,
		sends,
		mix(one: boolean) {
			mixed = one;
		},
		/** What is passed on next waits on its way, at the barrier answered. */
		holdRelay() {
			relay = barrier();
			return relay;
		},
		change: (next: Partial<PlacementRecord>) =>
			registry.updatePlacement(ID, (latest) => ({ ...latest, ...next, updatedAt: latest.updatedAt + 1 })),
		says: (sandbox: HostSandbox) => host.send({ type: "event", event: { kind: "sandbox", at: Date.now(), sandbox } }),
		state: async () => (await registry.getPlacement(ID))?.state,
	};
}

const outcome = (work: Promise<unknown>) =>
	work.then(
		() => "sent",
		(error: Error) => error.message,
	);

type Kind = keyof Awaited<ReturnType<typeof setup>>["sends"];
const KINDS: readonly Kind[] = [
	"a command",
	"its environment",
	"a start",
	"a stop",
	"a snapshot",
	"a disk's commit",
	"a file whole",
	"a file's parts made one",
	"a port",
];

/** What becomes of the sandbox as something for it is on its way to the other gateway, and what is said of it then. */
const CHANGES = [
	{ as: "moved", to: { hostId: "host_other" }, why: "moved to another host" },
	{ as: "was made again", to: { admission: "adm_next", createdAt: 5 }, why: "was made again" },
	{ as: "was fenced", to: { fenced: 1 }, why: "no longer has it" },
	{ as: "was deleted", to: undefined, why: "No such sandbox" },
] as const;

describe.each(KINDS)("%s passed on to the gateway with the host's link", (kind) => {
	it.each(CHANGES)("is sent nowhere where its sandbox $as on the way", async ({ to, why }) => {
		const { registry, host, sends, change, holdRelay } = await setup();
		const at = holdRelay();
		const sending = outcome(sends[kind]());
		await at.entered;
		if (to === undefined) await registry.removePlacement(ID);
		else await change(to);
		const before = host.calls.length;
		at.open();
		expect(await sending).toContain(why);
		expect(host.calls.slice(before)).toEqual([]);
	});

	it("is sent nowhere where its host connected again without the sandbox on the way", async () => {
		const { host, sends, connects, holdRelay } = await setup();
		const at = holdRelay();
		const sending = outcome(sends[kind]());
		await at.entered;
		await connects();
		const before = host.calls.length;
		at.open();
		expect(await sending).toBe("The sandbox's host no longer has it");
		expect(host.calls.slice(before)).toEqual([]);
	});

	it("is sent where nothing changed, and where its host connected again with the sandbox", async () => {
		const { host, running, sends, connects, holdRelay } = await setup();
		const at = holdRelay();
		const sending = outcome(sends[kind]());
		await at.entered;
		await connects(running);
		const before = host.calls.length;
		at.open();
		await sending;
		expect(host.calls.slice(before)).not.toEqual([]);
	});
});

describe("what a host answers the other gateway's call with", () => {
	/** The host answers the next call of `method` and, in the same breath, says that `then` is how the sandbox is. */
	const thenSays = (host: FakeHost, method: string, then: Partial<HostSandbox>) => {
		const send = host.send.bind(host);
		host.send = (message: object) => {
			send(message);
			if ((message as { readonly type: string }).type !== "result" || host.done.at(-1) !== method) return;
			host.send = send;
			const sandbox = { ...(host.sandboxes.get(ID) as HostSandbox), ...then };
			send({ type: "event", event: { kind: "sandbox", at: Date.now(), sandbox } });
		};
	};

	it.each([
		{ method: HostMethods.start, was: "stopped", says: { state: "stopped", error: "it crashed" }, is: "stopped" },
		{ method: HostMethods.resume, was: "stopped", says: { state: "stopped" }, is: "stopped" },
		{ method: HostMethods.stop, was: "running", says: { state: "running" }, is: "running" },
		{ method: HostMethods.get, was: "stopped", says: { state: "stopped" }, is: "stopped" },
	] as const)("never undoes what it says straight after ($method)", async ({ method, was, says, is }) => {
		const { asker, holder, host, registry, change, state } = await setup();
		await change({ state: was });
		// What its event says is how it is placed already, so writing that leaves no later time on the placement.
		await new Promise((resolve) => setTimeout(resolve, 5));
		thenSays(host, method, says);
		// The answer's write, whichever gateway makes it, is made last of all.
		const placed = (await registry.getPlacement(ID)) as PlacementRecord;
		const answered = method === HostMethods.stop ? "stopped" : "running";
		const writes = [asker, holder].map(({ hold }) =>
			hold("updatePlacement", (_, change) => change(placed)?.state === answered),
		);
		const calling = asker.service.sandboxes.call(ID, method);
		await vi.waitFor(() => expect(host.done.at(-1)).toBe(method));
		await new Promise((resolve) => setTimeout(resolve, 20));
		for (const write of writes) write.open();
		await calling;
		await holder.quiet();
		await asker.quiet();
		expect(await state()).toBe(is);
	});

	it("is recorded once, by the gateway it answered, before the one that asked goes on", async () => {
		const { asker, holder, host, state } = await setup();
		const written: string[] = [];
		for (const [name, { service, hold }] of Object.entries({ asker, holder })) {
			const at = hold("updatePlacement");
			at.open();
			void at.entered.then(() => written.push(name));
			expect(service).toBeDefined();
		}
		await asker.service.sandboxes.call(ID, HostMethods.stop);
		expect(await state()).toBe("stopped");
		expect(written).toEqual(["holder"]);
		// One that failed with its machine down leaves it as stopped.
		await asker.service.sandboxes.call(ID, HostMethods.start);
		expect(await state()).toBe("running");
		host.refuse = () => ({ code: "internal", message: "no space", left: "stopped" });
		expect(await outcome(asker.service.sandboxes.call(ID, HostMethods.stop))).toBe("no space");
		expect(await state()).toBe("stopped");
	});

	it("is answered though it can't be recorded", async () => {
		const { asker, holder, registry, state } = await setup();
		const at = holder.hold("updatePlacement");
		const real = registry.updatePlacement;
		registry.updatePlacement = () => Promise.reject(new Error("the store is away"));
		at.open();
		expect(await outcome(asker.service.sandboxes.call(ID, HostMethods.stop))).toBe("sent");
		registry.updatePlacement = real;
		expect(await state()).toBe("running");
	});

	it("is no word on a sandbox still moving there, whose placement is its source's until the move switches it", async () => {
		const { holder, host, registry, change } = await setup();
		await change({ hostId: "host_source", move: { operationId: "mov_1", target: host.hostId } as never });
		const sentFor = { rule: "moving", sandboxId: ID, operationId: "mov_1" } as const;
		await change({ state: "stopped" });
		const start = () => holder.node.local().call(host.hostId, HostMethods.start, { sandboxId: ID }, { sentFor });
		await start();
		expect(await registry.getPlacement(ID)).toMatchObject({ hostId: "host_source", state: "stopped" });
		await change({ move: undefined });
		expect(await outcome(start())).toBe("The move was undone meanwhile");
	});
});

describe("with a gateway from before this, on either side,", () => {
	it("a command, a port and a stop go as they did", async () => {
		const { sends, host, state, asker, mix } = await setup();
		mix(true);
		for (const kind of ["a command", "a port", "a stop"] as const) {
			const before = host.calls.length;
			expect(await outcome(sends[kind]())).toBe("sent");
			expect(host.calls.length).toBe(before + 1);
		}
		expect(await state()).toBe("stopped");
		await asker.service.sandboxes.call(ID, HostMethods.start);
		expect(await state()).toBe("running");
	});

	it("an answer it gave to a call sent again is recorded, though the one before went to a newer one", async () => {
		const { host, state, asker, mix } = await setup();
		host.cut = ({ method }) => {
			if (method !== HostMethods.stop) return undefined;
			host.cut = undefined;
			mix(true);
			return "unsent";
		};
		host.returnsInMs = 5;
		await asker.service.sandboxes.call(ID, HostMethods.stop);
		expect(await state()).toBe("stopped");
	});
});

describe("what was sent once and never answered", () => {
	it("is still not known to have been done where the next send is refused", async () => {
		const { asker, host, running, change, holdRelay } = await setup();
		let sent = 0;
		host.hold = (method) => {
			if (method !== HostMethods.exec) return undefined;
			sent += 1;
			return new Promise(() => undefined);
		};
		const first = asker.service.sandboxes.call(ID, HostMethods.exec, { command: "make" }).then(
			() => undefined,
			(error: unknown) => error,
		);
		await vi.waitFor(() => expect(sent).toBe(1));
		// Made again once the asker's own check of the next send has passed.
		const look = holdRelay();
		host.connection.closed(1006, "gone");
		host.connect([running]);
		await look.entered;
		await change({ admission: "adm_next", createdAt: 5 });
		look.open();
		const error = await first;
		expect(sent).toBe(1);
		expect(unanswered(error)).toBe(true);
	});

	it("is still not known to have been where the next send's placement can't be read, which says alone that it wasn't", async () => {
		for (const sentBefore of [true, false]) {
			const { registry, asker, host, running, holdRelay } = await setup();
			let sent = 0;
			host.hold = (method) => {
				if (method !== HostMethods.exec) return undefined;
				sent += 1;
				return new Promise(() => undefined);
			};
			const at = sentBefore ? undefined : holdRelay();
			const calling = asker.service.sandboxes.call(ID, HostMethods.exec, { command: "make" }).then(
				() => undefined,
				(error: unknown) => error,
			);
			let passing = at;
			if (sentBefore) {
				await vi.waitFor(() => expect(sent).toBe(1));
				passing = holdRelay();
				host.connection.closed(1006, "gone");
				host.connect([running]);
			}
			await passing?.entered;
			registry.getPlacement = () => Promise.reject(new Error("the database is away"));
			passing?.open();
			const error = await calling;
			expect(sent).toBe(sentBefore ? 1 : 0);
			expect(unanswered(error)).toBe(sentBefore);
			expect(String(error)).not.toContain("database");
		}
	});

	it("is known to have failed where nothing was sent: a create whose sandbox was deleted on the way", async () => {
		const { registry, asker, host, holdRelay } = await setup();
		const at = holdRelay();
		const making = outcome(asker.service.sandboxes.create({ sandboxId: "sbx-next", tier: "microvm" }));
		await at.entered;
		await registry.removePlacement("sbx-next");
		const before = host.calls.length;
		at.open();
		expect(await making).toContain("before its host could be asked");
		expect(host.calls.slice(before).map(({ method }) => method)).not.toContain("sandbox.create");
	});

	it("is asked about all the same, for a create: what came of it is settled by its gateway", async () => {
		const { holder, host } = await setup();
		const at = { hostId: host.hostId, createdAt: 1, admission: "adm_gone" };
		const sentFor = { rule: "making", sandboxId: "sbx-next", at } as const;
		const params = { sandboxId: "sbx-next", tier: "microvm", size: "default" };
		const make = (run?: string) =>
			holder.node
				.local()
				.call(host.hostId, HostMethods.create, params, { sentFor, operationId: "op_1", ...(run ? { run } : {}) });
		expect(await outcome(make())).toContain("before its host could be asked");
		expect(await outcome(make("run_1"))).toBe("sent");
	});
});

it("what ran out of time as its sandbox's placement was read is sent nowhere, and said not to have been", async () => {
	const { holder, host } = await setup();
	const sentFor = { rule: "placed", sandboxId: ID, at: { hostId: host.hostId } } as const;
	for (const open of [false, true]) {
		const at = holder.hold("getPlacement");
		const before = host.calls.length;
		const how = { sentFor, timeoutMs: 20 };
		const peers = holder.node.local();
		const sending = (
			open
				? peers.openPort(host.hostId, ID, 22, { data: () => undefined, end: () => undefined }, how)
				: peers.call(host.hostId, HostMethods.exec, { sandboxId: ID, command: "true" }, how)
		).then(
			() => undefined,
			(error: unknown) => error,
		);
		await at.entered;
		await new Promise((resolve) => setTimeout(resolve, 40));
		at.open();
		expect(await sending).toEqual(new KantelError("unavailable", "The call ended before it was sent"));
		expect(host.calls.length).toBe(before);
	}
});

it("what its placement's read took is off the time it has", async () => {
	const { holder, host } = await setup();
	const sentFor = { rule: "placed", sandboxId: ID, at: { hostId: host.hostId } } as const;
	host.hold = () => new Promise(() => undefined);
	const at = holder.hold("getPlacement");
	const sending = outcome(
		holder.node
			.local()
			.call(host.hostId, HostMethods.exec, { sandboxId: ID, command: "true" }, { sentFor, timeoutMs: 200 }),
	);
	await at.entered;
	await new Promise((resolve) => setTimeout(resolve, 50));
	at.open();
	const said = await sending;
	expect(Number(/took longer than (\d+) ms/.exec(said)?.[1])).toBeLessThanOrEqual(155);
});

describe("a host that connects again as its sandbox's placement is read for a send", () => {
	it.each(["a command", "a start", "a port"] as const)("is sent nothing by what was read before: %s", async (kind) => {
		const { registry, host, sends, connects, holdRelay } = await setup();
		const at = holdRelay();
		const sending = outcome(sends[kind]());
		await at.entered;
		const read = registry.getPlacement;
		registry.getPlacement = async (id) => {
			registry.getPlacement = read;
			const before = await read(id);
			await connects();
			return before;
		};
		const before = host.calls.length;
		at.open();
		expect(await sending).toBe("The sandbox's host no longer has it");
		expect(host.calls.slice(before)).toEqual([]);
	});
});
