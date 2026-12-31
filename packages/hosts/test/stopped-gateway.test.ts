// A gateway that stops between storing a sandbox as `starting` and seeing its boot through: whatever it was doing (a
// create, a fork, live or from a snapshot, a start, one of a sandbox never placed) and wherever it had got to, another
// gateway's sweep finds the sandbox, and it runs or is in `error`, saying why, once the lost gateway's lease is over.
import { createKantelClient } from "@kantel/api/sdk";
import { createComputeApi, joinTokenSpender, type SandboxBackend, UPGRADE_STALE_MS } from "@kantel/compute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService, type HostsService } from "../src/service.ts";
import { createMemoryHostStore } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { FakeHost } from "./fake-host.ts";

const services: HostsService[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
	for (const service of services.splice(0)) service.close();
});

/** What a stopped gateway's calls come to. */
const never = <T>() => new Promise<T>(() => undefined);
const BOOTS: readonly string[] = ["sandbox.create", "sandbox.fork", "sandbox.start"];

/** Where a gateway stops: before its backend places the sandbox, once it is placed but not made, or once it is made. */
type Stop = "unplaced" | "placed" | "made";

async function setup() {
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
	const host = new FakeHost(service, hostId);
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
						host.hold = (method) => {
							if (!BOOTS.includes(method)) return undefined;
							asked();
							return never<void>();
						};
						void call(...args).catch(() => undefined);
					});
					host.hold = undefined;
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
	return { api, root, service, hosts, gateway, host, stopping, sweep };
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
