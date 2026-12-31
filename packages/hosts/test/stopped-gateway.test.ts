// A gateway that stops between storing a sandbox as `starting` and seeing its boot through: whatever it was doing (a
// create, a fork, live or from a snapshot, a start, one of a sandbox never placed) and wherever it had got to, another
// gateway's sweep finds the sandbox, and it runs or is in `error`, saying why, once the lost gateway's lease is over.
import { createKantelClient } from "@kantel/api/sdk";
import {
	CREATE_SETTLE_GRACE_MS,
	createComputeApi,
	joinTokenSpender,
	type SandboxBackend,
	UPGRADE_STALE_MS,
} from "@kantel/compute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import { HOST_FEATURES, HOST_UNASKED_MS } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService, type HostsService } from "../src/service.ts";
import { createMemoryHostStore } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { FakeHost } from "./fake-host.ts";

const services: HostsService[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const close of closers.splice(0).reverse()) await close();
	for (const service of services.splice(0)) service.close();
});

/** What a stopped gateway's calls come to. */
const never = <T>() => new Promise<T>(() => undefined);
const BOOTS: readonly string[] = ["sandbox.create", "sandbox.fork", "sandbox.start"];

/** Where a gateway stops: before its backend places the sandbox, once it is placed but its host never got the call, or once it is made. */
type Stop = "unplaced" | "placed" | "made";

/** Lets a test hold calls of a method, each until it is let go. */
function holding(method: string) {
	const waiting: (() => void)[] = [];
	return {
		hold: (asked: string) =>
			asked === method ? new Promise<void>((resolve) => void waiting.push(resolve)) : undefined,
		held: (count = 1) => vi.waitFor(() => expect(waiting).toHaveLength(count)),
		letGo: () => waiting.shift()?.(),
	};
}

async function setup(features: readonly string[] | undefined = [HOST_FEATURES.making]) {
	let skew = 0;
	const now = () => Date.now() + skew;
	const service = createHostsService({
		reconnectWaitMs: 0,
		store: createMemoryHostStore(),
		publicUrl: "https://kantel.test",
		log: () => undefined,
		clock: { now },
	});
	services.push(service);
	const hosts = createHostBackend({
		hosts: service,
		publicUrl: "https://kantel.test",
		tickets: createTunnelTickets(createMemoryRelayStore()),
	});
	const gateway = (backend: SandboxBackend, store?: ReturnType<typeof createComputeApi>["store"]) => {
		const api = createComputeApi({
			...(store === undefined ? {} : { store }),
			backend,
			authenticatePerson: async () => ({ userId: "usr_root", name: "Root", superAdmin: true }),
			fetch: async () => new Response(null, { status: 204 }),
			publicUrl: "https://kantel.test",
			now,
		});
		const root = createKantelClient({
			baseUrl: "https://kantel.test/v1",
			token: "root",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		return { api, root };
	};
	const { api, root } = gateway(hosts);
	closers.push(() => api.close());
	service.useJoinTokens(joinTokenSpender(api.store));
	service.useCompute({ secrets: async () => undefined, recordEgress: async () => undefined });
	const { hostId } = await service.register({ token: (await root.createHostJoinToken({ name: "box" })).token });
	const host = new FakeHost(service, hostId, features);
	host.connect();
	await vi.waitFor(() => expect(host.welcomed()).toBe(true));

	/** Another gateway over the same store and hosts, which stops as its backend is asked to boot something. */
	const stopping = (at: Stop) => {
		let stopped = false;
		const boot =
			<Args extends unknown[], T>(call: (...args: Args) => Promise<T>) =>
			async (...args: Args): Promise<T> => {
				if (at === "made") await call(...args);
				if (at === "placed") {
					await new Promise<void>((asked) => {
						host.loses = (method) => {
							if (!BOOTS.includes(method)) return false;
							asked();
							return true;
						};
						void call(...args).catch(() => undefined);
					});
					host.loses = undefined;
				}
				stopped = true;
				return never<T>();
			};
		const doomed = gateway(
			{ ...hosts, create: boot(hosts.create), fork: boot(hosts.fork), start: boot(hosts.start) },
			api.store,
		);
		return { root: doomed.root, stopped: () => vi.waitFor(() => expect(stopped).toBe(true)) };
	};
	/** The gateway left sweeps, `ms` on. */
	const sweep = async (ms: number) => {
		skew += ms;
		await api.service.sweep();
		await api.service.idle();
	};
	return { api, root, service, hosts, gateway, host, stopping, sweep, now };
}

type Setup = Awaited<ReturnType<typeof setup>>;
type Client = Setup["root"];

/** What a gateway was doing as it stopped: made ready on the gateway left, then asked of the one that stops. */
const kinds: readonly {
	readonly name: string;
	readonly ready: (made: Setup) => Promise<string>;
	readonly ask: (root: Client, id: string) => Promise<string>;
	/** Why one its host never made failed, and what a start of it answers then: `running`, or why it can't. */
	readonly failed: RegExp;
	readonly again: "running" | RegExp;
}[] = [
	{
		name: "a create",
		ready: async () => "",
		ask: async (root) => (await root.createSandbox({ type: "microvm" })).id,
		failed: /start it to make it again$/,
		again: "running",
	},
	{
		name: "a live fork",
		ready: async ({ root }) => (await root.createSandbox({ type: "microvm", wait: true })).id,
		ask: async (root, id) => (await root.forkSandbox(id, {})).items[0]?.id ?? "",
		failed: /fork its source again$/,
		again: /fork or create it again/,
	},
	{
		name: "a fork from a snapshot",
		ready: async ({ root }) => {
			const { id } = await root.createSandbox({ type: "microvm", wait: true });
			await root.stopSandbox(id, { wait: true });
			return id;
		},
		ask: async (root, id) => (await root.forkSandbox(id, {})).items[0]?.id ?? "",
		failed: /start it to make it again$/,
		again: "running",
	},
	{
		name: "a start",
		ready: async ({ root }) => {
			const { id } = await root.createSandbox({ type: "microvm", wait: true });
			await root.stopSandbox(id, { wait: true });
			return id;
		},
		ask: async (root, id) => (await root.startSandbox(id)).id,
		failed: /its start was never seen through/i,
		again: "running",
	},
	{
		name: "a start of one never placed",
		ready: async ({ root, host }) => {
			host.refuse = (method) =>
				method === "sandbox.create" ? { code: "internal", message: "no such luck" } : undefined;
			const { id } = await root.createSandbox({ type: "microvm", wait: true });
			host.refuse = undefined;
			return id;
		},
		ask: async (root, id) => (await root.startSandbox(id)).id,
		failed: /start it to make it again$/,
		again: "running",
	},
];

describe.each(kinds)("$name whose gateway stopped", ({ ready, ask, failed, again }) => {
	it.each(["unplaced", "placed"] as const)("ends in error, saying why, where it was %s", async (at) => {
		const made = await setup();
		const { root, stopping, sweep } = made;
		const source = await ready(made);
		const doomed = stopping(at);
		const id = await ask(doomed.root, source);
		await doomed.stopped();
		// Its gateway may be at it still, for all anyone knows.
		await sweep(UPGRADE_STALE_MS / 2);
		expect((await root.getSandbox(id)).state).toBe("starting");
		await sweep(UPGRADE_STALE_MS);
		expect(await root.getSandbox(id)).toMatchObject({ state: "error", reason: expect.stringMatching(failed) });
		if (again === "running") {
			expect((await root.startSandbox(id, { wait: true })).state).toBe("running");
		} else {
			await expect(root.startSandbox(id)).rejects.toThrow(again);
		}
	});

	it("runs where its host had made it", async () => {
		const made = await setup();
		const { root, stopping, sweep } = made;
		const source = await ready(made);
		const doomed = stopping("made");
		const id = await ask(doomed.root, source);
		await doomed.stopped();
		await sweep(1.5 * UPGRADE_STALE_MS);
		expect(await root.getSandbox(id)).toMatchObject({ state: "running", hostId: made.host.hostId });
	});
});

describe("a create given up on", () => {
	it("leaves nothing behind where its gateway comes back and its host makes it, so a start makes it again", async () => {
		const { api, root, hosts, gateway, host, sweep } = await setup();
		let comeBack: () => void = () => undefined;
		const away = new Promise<void>((resolve) => {
			comeBack = resolve;
		});
		const slow = gateway({ ...hosts, create: async (spec) => away.then(() => hosts.create(spec)) }, api.store);
		closers.push(() => slow.api.close());
		const { id } = await slow.root.createSandbox({ type: "microvm" });
		await sweep(1.5 * UPGRADE_STALE_MS);
		expect((await root.getSandbox(id)).state).toBe("error");
		comeBack();
		await slow.api.service.idle();
		expect(host.calls.filter((call) => call.method === "sandbox.create")).toHaveLength(1);
		expect(host.sandboxes.has(id)).toBe(false);
		expect((await root.startSandbox(id, { wait: true })).state).toBe("running");
	});
});

describe("a create started again before its first gateway comes back", () => {
	/** A create given up on, whose first gateway's call of its backend waits, and started again by the other. */
	async function startedAgain(made: Setup, before: (backend: SandboxBackend) => SandboxBackend["create"]) {
		const { api, root, hosts, gateway, sweep } = made;
		const slow = gateway({ ...hosts, create: before(hosts) }, api.store);
		closers.push(() => slow.api.close());
		const { id } = await slow.root.createSandbox({ type: "microvm" });
		await sweep(1.5 * UPGRADE_STALE_MS);
		expect((await root.getSandbox(id)).state).toBe("error");
		return { id, slow };
	}

	it("leaves the start as it is where its host refuses the first one's create", async () => {
		const made = await setup();
		const { api, root, host } = made;
		let comeBack: () => void = () => undefined;
		const away = new Promise<void>((resolve) => {
			comeBack = resolve;
		});
		const { id, slow } = await startedAgain(made, (hosts) => async (spec) => away.then(() => hosts.create(spec)));
		const create = holding("sandbox.create");
		host.hold = create.hold;
		await root.startSandbox(id);
		await create.held();
		comeBack();
		await slow.api.service.idle();
		expect((await root.getSandbox(id)).state).toBe("starting");
		create.letGo();
		await api.service.idle();
		expect((await root.getSandbox(id)).state).toBe("running");
		expect(host.sandboxes.get(id)?.state).toBe("running");
		expect(host.calls.filter((call) => call.method === "sandbox.delete")).toHaveLength(0);
	});

	it("lets the first one's machine go, never the start's, where it is made late", async () => {
		const made = await setup();
		const { api, hosts, gateway, host } = made;
		let comeBack: () => void = () => undefined;
		const away = new Promise<void>((resolve) => {
			comeBack = resolve;
		});
		const { id, slow } = await startedAgain(made, (backend) => async (spec) => away.then(() => backend.create(spec)));
		let place: () => void = () => undefined;
		const placing = new Promise<void>((resolve) => {
			place = resolve;
		});
		// The start is under way on its gateway, its host not asked yet.
		const other = gateway({ ...hosts, create: async (spec) => placing.then(() => hosts.create(spec)) }, api.store);
		closers.push(() => other.api.close());
		await other.root.startSandbox(id);
		comeBack();
		await slow.api.service.idle();
		expect((await other.root.getSandbox(id)).state).toBe("starting");
		expect(host.sandboxes.has(id)).toBe(false);
		place();
		await other.api.service.idle();
		expect((await other.root.getSandbox(id)).state).toBe("running");
		// What is there now is the start's: letting the first attempt's go again leaves it.
		await hosts.destroy(id, { attempt: 0 });
		expect(host.sandboxes.get(id)?.state).toBe("running");
	});
});

describe("a create placed late, once a start has taken its place", () => {
	it.each(["made", "placed"] as const)("gives way to the start where it was %s", async (at) => {
		const made = await setup();
		const { api, root, hosts, gateway, host, sweep } = made;
		let comeBack: () => void = () => undefined;
		const away = new Promise<void>((resolve) => {
			comeBack = resolve;
		});
		// Its gateway comes back only to place it, and is gone again: nothing it made is cleaned up after it.
		const slow = gateway(
			{
				...hosts,
				create: async (spec) => {
					await away;
					await hosts.create(spec);
					return never();
				},
			},
			api.store,
		);
		const { id } = await slow.root.createSandbox({ type: "microvm" });
		await sweep(1.5 * UPGRADE_STALE_MS);
		expect((await root.getSandbox(id)).state).toBe("error");
		host.loses = (method) => at === "placed" && method === "sandbox.create";
		// The start has begun, and hasn't been placed yet.
		let place: () => void = () => undefined;
		const placing = new Promise<void>((resolve) => {
			place = resolve;
		});
		const other = gateway({ ...hosts, create: async (spec) => placing.then(() => hosts.create(spec)) }, api.store);
		closers.push(() => other.api.close());
		await other.root.startSandbox(id);
		comeBack();
		await vi.waitFor(async () => {
			expect(await made.service.sandboxes.placement(id)).toMatchObject({
				attempt: 0,
				state: at === "made" ? "running" : "starting",
			});
		});
		host.loses = undefined;
		place();
		await other.api.service.idle();
		expect((await root.getSandbox(id)).state).toBe("running");
		expect(host.sandboxes.get(id)?.state).toBe("running");
		expect((await made.service.sandboxes.placement(id))?.attempt).toBeGreaterThan(0);
	});
});

describe("a fork its host is still making, whose gateway stopped", () => {
	/** Its source's snapshot still being taken, so the host has nothing of the fork's to show for it. */
	async function forking(features?: readonly string[]) {
		const made = await setup(features);
		const { root, host, stopping } = made;
		const source = await root.createSandbox({ type: "microvm", wait: true });
		const fork = holding("sandbox.fork");
		host.hold = fork.hold;
		const doomed = stopping("made");
		const id = (await doomed.root.forkSandbox(source.id, {})).items[0]?.id ?? "";
		await fork.held();
		const state = async () => (await root.getSandbox(id)).state;
		return { ...made, id, fork, state };
	}

	it("is waited for where the host says so, however long it takes, and runs", async () => {
		const { host, fork, state, sweep, id } = await forking([HOST_FEATURES.making, HOST_FEATURES.operations]);
		await sweep(1.5 * UPGRADE_STALE_MS);
		expect(await state()).toBe("starting");
		// The host's link drops meanwhile: its hello names it too.
		host.sent.length = 0;
		host.drop();
		await vi.waitFor(() => expect(host.welcomed()).toBe(true));
		await sweep(2 * HOST_UNASKED_MS);
		expect(await state()).toBe("starting");
		fork.letGo();
		await vi.waitFor(() => expect(host.sandboxes.has(id)).toBe(true));
		await sweep(UPGRADE_STALE_MS);
		expect(await state()).toBe("running");
	});

	describe.each([
		{ link: "holds", features: [] },
		// Carried on with past its link, by a host whose hello can't name it.
		{ link: "drops", features: [HOST_FEATURES.operations] },
	])("on a host that can't say, whose link $link", ({ link, features }) => {
		const unsaid = async () => {
			const made = await forking(features);
			if (link === "drops") {
				made.host.sent.length = 0;
				made.host.drop();
				await vi.waitFor(() => expect(made.host.welcomed()).toBe(true));
			}
			return made;
		};

		it("is waited for as long as it may still be at it, and runs", async () => {
			const { host, id, fork, state, sweep } = await unsaid();
			await sweep(1.5 * UPGRADE_STALE_MS);
			expect(await state()).toBe("starting");
			await sweep(HOST_UNASKED_MS - 2 * UPGRADE_STALE_MS);
			expect(await state()).toBe("starting");
			fork.letGo();
			await vi.waitFor(() => expect(host.sandboxes.has(id)).toBe(true));
			await sweep(0);
			expect(await state()).toBe("running");
		});

		it("ends in error once it can't be at it any more", async () => {
			const { state, sweep } = await unsaid();
			await sweep(HOST_UNASKED_MS + 1_000);
			expect(await state()).toBe("error");
		});
	});
});

describe("a create whose gateway comes back to it as its host is asked", () => {
	it.each([
		{ back: "later", after: 5 },
		{ back: "in the same moment", after: 0 },
	])("isn't failed by what the host said before, then or later, where it comes back $back", async ({ after }) => {
		const made = await setup();
		const { api, root, hosts, gateway, host, sweep, now } = made;
		// Placed, and paused before its host is sent it.
		host.loses = (method) => method === "sandbox.create";
		const paused: SandboxBackend["create"] = async (spec) => {
			hosts.create(spec).catch(() => undefined);
			return never();
		};
		const slow = gateway({ ...hosts, create: paused }, api.store);
		const { id } = await slow.root.createSandbox({ type: "microvm" });
		await vi.waitFor(async () =>
			expect(await hosts.settleCreate?.(id, 0, { lastAt: now(), gone: false })).toEqual({ state: "pending" }),
		);
		host.loses = undefined;
		const get = holding("sandbox.get");
		// Time stands still while the host is asked, but for what waiting here moves it on by.
		vi.useFakeTimers({ toFake: ["Date"] });
		let asked = 0;
		host.hold = (method) => {
			if (method === "sandbox.get") asked = now();
			return get.hold(method);
		};
		const sweeping = sweep(1.5 * UPGRADE_STALE_MS);
		await get.held();
		// Back: it says it is at it, and its host has the create.
		await api.store.sandboxes.update(id, (current) => ({ ...current, booting: { heartbeatAt: asked + after } }));
		get.letGo();
		await sweeping;
		expect((await root.getSandbox(id)).state).toBe("starting");
		host.hold = undefined;
		host.sandboxes.set(id, { id, tier: "microvm", size: "default", state: "starting", createdAt: 1 });
		await sweep(CREATE_SETTLE_GRACE_MS + 1_000);
		expect((await root.getSandbox(id)).state).toBe("starting");
		host.sandboxes.set(id, { id, tier: "microvm", size: "default", state: "running", createdAt: 1 });
		await sweep(1.5 * UPGRADE_STALE_MS);
		expect((await root.getSandbox(id)).state).toBe("running");
	});
});

describe("a host asked what came of a sandbox", () => {
	it("is not believed over what it has said since", async () => {
		const { root, service, host } = await setup();
		const { id } = await root.createSandbox({ type: "microvm", wait: true });
		const placement = await service.sandboxes.placement(id);
		if (placement === undefined) throw new Error("not placed");
		const get = holding("sandbox.get");
		host.hold = get.hold;
		const asked = service.sandboxes.ask(placement);
		await get.held();
		const stopped = { id, tier: "microvm", size: "default", state: "stopped", createdAt: 1 } as const;
		host.send({ type: "event", event: { kind: "sandbox", sandbox: stopped } });
		await vi.waitFor(async () => expect((await service.sandboxes.placement(id))?.state).toBe("stopped"));
		// It answers as it had it before: running.
		get.letGo();
		expect(await asked).toBe("unsure");
		expect((await service.sandboxes.placement(id))?.state).toBe("stopped");
	});
});

describe("a boot a gateway from before creates kept a lease was at", () => {
	it("is left to that gateway for as long as it may fetch a snapshot, then ends in error", async () => {
		const { api, root, stopping, sweep } = await setup();
		const doomed = stopping("unplaced");
		const { id } = await doomed.root.createSandbox({ type: "microvm" });
		await doomed.stopped();
		await api.store.sandboxes.update(id, (current) => ({ ...current, booting: undefined }));
		await sweep(0);
		await sweep(14 * 60_000);
		expect((await root.getSandbox(id)).state).toBe("starting");
		await sweep(5 * 60_000);
		expect((await root.getSandbox(id)).state).toBe("error");
	});

	it("runs where its host made its fork, whose placement names no attempt", async () => {
		const { api, root, hosts, gateway, sweep } = await setup();
		const source = await root.createSandbox({ type: "microvm", wait: true });
		let made = false;
		const older = gateway(
			{
				...hosts,
				fork: async (from, targets) => {
					await hosts.fork(
						from,
						targets.map(({ attempt: _, ...target }) => target),
					);
					made = true;
					return never();
				},
			},
			api.store,
		);
		const id = (await older.root.forkSandbox(source.id, {})).items[0]?.id ?? "";
		await vi.waitFor(() => expect(made).toBe(true));
		await sweep(1.5 * UPGRADE_STALE_MS);
		expect((await root.getSandbox(id)).state).toBe("running");
	});
});
