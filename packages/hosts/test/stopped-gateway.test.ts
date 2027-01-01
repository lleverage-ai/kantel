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
import { forged } from "../../compute/test/forged.ts";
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

async function setup(
	features: readonly string[] | undefined = [HOST_FEATURES.making],
	options: { readonly callTimeoutMs?: number; readonly reconnectWaitMs?: number } = {},
) {
	let skew = 0;
	const now = () => Date.now() + skew;
	const store = createMemoryHostStore();
	const service = createHostsService({
		reconnectWaitMs: 0,
		...options,
		store,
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
	/** Moves time on by `ms` from here, and says when that is. */
	const later = (ms: number) => {
		skew += ms;
		return now();
	};
	return { api, root, service, store, hosts, gateway, host, stopping, sweep, now, later };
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

describe("the clean-ups of an attempt given up on", () => {
	/** A host that keeps what each sandbox was made for. */
	const NAMES = [HOST_FEATURES.making, HOST_FEATURES.admissions];
	const DELETED = { tier: "microvm", size: "default", state: "deleted", createdAt: 1 } as const;

	/** An attempt's machine on its host, and the calls that delete it there, each held until it is let go. */
	async function leftOver(options: { readonly callTimeoutMs?: number } = {}) {
		const made = await setup(NAMES, options);
		const { service, host } = made;
		const id = "sbx-again";
		await service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 0 });
		const deletes = holding("sandbox.delete");
		host.hold = deletes.hold;
		const asked = () => host.calls.filter((call) => call.method === "sandbox.delete").length;
		const again = () => service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 2 });
		/** What a later attempt made there is as it was, once every clean-up is over. */
		const stands = async () => {
			await vi.waitFor(async () => expect(await service.sandboxes.placement(id)).toMatchObject({ attempt: 2 }));
			expect(host.sandboxes.get(id)?.state).toBe("running");
			expect(await service.sandboxes.placement(id)).toMatchObject({ state: "running", attempt: 2 });
		};
		return { ...made, id, deletes, asked, again, stands };
	}

	it("ask its host once between them, and never after a later attempt is placed there", async () => {
		const { service, host, id, deletes, asked, again, stands } = await leftOver();
		const first = service.sandboxes.delete(id, { attempt: 0 });
		await deletes.held();
		const second = service.sandboxes.delete(id, { attempt: 0 });
		// As the host's heartbeats, and another gateway's fence, would have it looked at again.
		const third = service.sandboxes.fence(host.hostId, [], undefined);
		await Promise.all([second, third]);
		expect(asked()).toBe(1);
		await expect(again()).rejects.toThrow(/still being deleted/);
		deletes.letGo();
		await first;
		await again();
		await service.sandboxes.delete(id, { attempt: 0 });
		expect(asked()).toBe(1);
		await stands();
	});

	it("leave what a later attempt made where one read the placement before the other had ended", async () => {
		const { service, store, id, deletes, asked, again, stands } = await leftOver();
		const reads = holding("read");
		const read = store.fencedOn.bind(store);
		vi.spyOn(store, "fencedOn").mockImplementationOnce(async (hostId) => {
			const fenced = await read(hostId);
			await reads.hold("read");
			return fenced;
		});
		const stalled = service.sandboxes.delete(id, { attempt: 0 });
		await reads.held();
		const other = service.sandboxes.fence((await service.sandboxes.placement(id))?.hostId ?? "", [], undefined);
		await deletes.held();
		deletes.letGo();
		await other;
		await again();
		reads.letGo();
		await stalled;
		expect(asked()).toBe(1);
		await stands();
	});

	it("are carried out by another gateway once the one at it has been gone for as long as its call could last", async () => {
		const { service, store, host, id, deletes, asked, again, stands, later } = await leftOver();
		// Its gateway went with the delete unsent.
		host.hold = undefined;
		await store.updatePlacement(id, (latest) => ({
			...latest,
			state: "lost",
			fenced: 1,
			orphan: true,
			attempt: undefined,
			deleter: { by: "del_gone", until: later(0) + 130_000 },
		}));
		await service.sandboxes.fence(host.hostId, [], undefined);
		expect(asked()).toBe(0);
		await expect(again()).rejects.toThrow(/still being deleted/);
		later(141_000);
		host.hold = deletes.hold;
		const ending = service.sandboxes.fence(host.hostId, [], undefined);
		await deletes.held();
		deletes.letGo();
		await ending;
		await again();
		await stands();
	});

	it("leave a later attempt placed where the host refuses the first one's create after", async () => {
		const { service, host, later } = await setup();
		const id = "sbx-refused";
		const creates = holding("sandbox.create");
		host.hold = creates.hold;
		const first = service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 0 });
		await creates.held();
		await service.sandboxes.delete(id, { attempt: 0 });
		later(1_000);
		host.hold = undefined;
		await service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 2 });
		host.refuse = (method) =>
			method === "sandbox.create" ? { code: "conflict", message: "already exists on this host" } : undefined;
		creates.letGo();
		await expect(first).rejects.toThrow(/already exists on this host/);
		expect(host.sandboxes.get(id)?.state).toBe("running");
		expect(await service.sandboxes.placement(id)).toMatchObject({ state: "running", attempt: 2 });
	});

	it.each(["running", "lost"])(
		"find a later attempt's placement standing, %s, where it was read before",
		async (state) => {
			const { service, store, host } = await setup();
			const id = "sbx-overtaken";
			const admissions = holding("admit");
			const admit = store.placeOnTakingHost.bind(store);
			vi.spyOn(store, "placeOnTakingHost").mockImplementationOnce(async (...args) => {
				await admissions.hold("admit");
				return admit(...args);
			});
			const first = service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 0 });
			await admissions.held();
			await service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 2 });
			await store.updatePlacement(id, (latest) => ({ ...latest, state }));
			admissions.letGo();
			await expect(first).rejects.toThrow("The sandbox has been made again since");
			expect(host.calls.filter((call) => call.method === "sandbox.create")).toHaveLength(1);
			expect(await service.sandboxes.placement(id)).toMatchObject({ state, attempt: 2 });
		},
	);

	it("leave a later attempt's machine where the gateway that claimed one first sends it once its claim is over", async () => {
		const { service, store, host, id, asked, again, stands, later } = await leftOver();
		host.hold = undefined;
		const claims = holding("claimed");
		const update = store.updatePlacement.bind(store);
		vi.spyOn(store, "updatePlacement").mockImplementation(async (sandboxId, change) => {
			const written = await update(sandboxId, change);
			if (written?.deleter !== undefined && asked() === 0) await claims.hold("claimed");
			return written;
		});
		const stalled = service.sandboxes.delete(id, { attempt: 0 });
		await claims.held();
		later(141_000);
		vi.mocked(store.updatePlacement).mockImplementation(update);
		await service.sandboxes.fence(host.hostId, [], undefined);
		expect(asked()).toBe(1);
		await again();
		claims.letGo();
		await stalled;
		expect(asked()).toBe(2);
		await stands();
	});

	it("leave a later attempt's machine where the host carries one out long after its caller gave up", async () => {
		const { service, host, id, deletes, asked, again, stands } = await leftOver({ callTimeoutMs: 50 });
		await service.sandboxes.delete(id, { attempt: 0 });
		await deletes.held();
		// Timed out, and still at the host. The next one overtakes it there.
		host.hold = undefined;
		await service.sandboxes.fence(host.hostId, [], undefined);
		expect(asked()).toBe(2);
		await again();
		deletes.letGo();
		await stands();
	});

	describe.each([
		{ host: "tells the two apart", features: NAMES },
		{ host: "can't tell the two apart", features: [HOST_FEATURES.making] },
	])("and its create, sent only once a later attempt is placed, on a host that $host", ({ features }) => {
		it("leave nothing of the first one's behind", async () => {
			const { service, store, host } = await setup(features);
			const id = "sbx-unsent";
			const admitted = holding("admitted");
			const admit = store.placeOnTakingHost.bind(store);
			vi.spyOn(store, "placeOnTakingHost").mockImplementationOnce(async (...args) => {
				const answer = await admit(...args);
				await admitted.hold("admitted");
				return answer;
			});
			// One of its ID is there already: refused, as kantel-host does.
			host.refuse = (method) =>
				method === "sandbox.create" && host.sandboxes.has(id)
					? { code: "conflict", message: "already exists on this host" }
					: undefined;
			const create = (attempt: number) =>
				service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt }).then(
					() => "made",
					() => "refused",
				);
			const first = create(0);
			await admitted.held();
			await service.sandboxes.delete(id, { attempt: 0 });
			const creates = holding("sandbox.create");
			host.hold = creates.hold;
			const second = create(2);
			await creates.held();
			host.hold = undefined;
			admitted.letGo();
			expect(await first).toBe("refused");
			creates.letGo();
			const made = await second;
			expect(made).toBe(features === NAMES ? "made" : "refused");
			// The one refused is there to be made again: nothing holds its place.
			await vi.waitFor(async () => expect(host.sandboxes.has(id)).toBe(made === "made"));
			await vi.waitFor(async () =>
				expect((await service.sandboxes.placement(id))?.state).toBe(made === "made" ? "running" : undefined),
			);
			if (made === "refused") expect(await create(4)).toBe("made");
		});
	});

	it("take what the first one's create made late, its place given to another with nothing to delete then", async () => {
		const { service, store, host } = await setup(NAMES);
		const id = "sbx-late";
		const admitted = holding("admitted");
		const admit = store.placeOnTakingHost.bind(store);
		vi.spyOn(store, "placeOnTakingHost").mockImplementationOnce(async (...args) => {
			const answer = await admit(...args);
			await admitted.hold("admitted");
			return answer;
		});
		const first = service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 0 });
		await admitted.held();
		// Its host said hello without it.
		await store.updatePlacement(id, (latest) => ({ ...latest, state: "lost" }));
		const creates = holding("sandbox.create");
		host.hold = creates.hold;
		const second = service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 2 });
		await creates.held();
		host.hold = undefined;
		admitted.letGo();
		await expect(first).rejects.toThrow(/replaced/);
		expect(host.sandboxes.has(id)).toBe(false);
		creates.letGo();
		await second;
		expect(host.sandboxes.get(id)?.state).toBe("running");
		expect(await service.sandboxes.placement(id)).toMatchObject({ state: "running", attempt: 2 });
	});

	it("leave a later attempt placed where the host's word that it deleted the first comes after", async () => {
		const { service, host, id, again, stands } = await leftOver();
		const { admission } = (await service.sandboxes.placement(id)) ?? {};
		host.hold = undefined;
		await service.sandboxes.delete(id, { attempt: 0 });
		await again();
		host.send({ type: "event", event: { kind: "sandbox", sandbox: { id, admission, ...DELETED } } });
		await new Promise((resolve) => setTimeout(resolve, 20));
		await stands();
	});

	describe.each([
		{ host: "names what each was made for", features: NAMES },
		{ host: "names none", features: [HOST_FEATURES.making] },
	])("and its host's word of it, read late, from a host that $host", ({ features }) => {
		/** Sends word of the first attempt's, its reading held at `method` until the later attempt's has run there. */
		async function overtaken(method: "getPlacement" | "getHost", state: "deleted" | "stopped") {
			const { service, store, host } = await setup(features);
			const id = "sbx-word";
			const make = (attempt: number) => service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt });
			await make(0);
			const { admission, createdAt = 0 } = (await service.sandboxes.placement(id)) ?? {};
			const reads = holding("read");
			const read = store[method].bind(store) as (id: string) => Promise<never>;
			vi.spyOn(store, method).mockImplementationOnce(async (what: string) => {
				await reads.hold("read");
				return read(what);
			});
			const named = features === NAMES ? { admission } : {};
			host.send({ type: "event", event: { kind: "sandbox", sandbox: { id, ...named, ...DELETED, state } } });
			await reads.held();
			// Retired and placed again as another gateway would, which the host has connected to since: nothing here waits.
			await store.removePlacement(id);
			await make(2);
			// By a clock that says it was then too: the two are told apart by name.
			await store.updatePlacement(id, (latest) => ({ ...latest, createdAt }));
			reads.letGo();
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(await service.sandboxes.placement(id)).toMatchObject({ state: "running", attempt: 2 });
		}

		if (features === NAMES) {
			it("is never taken for word on a later attempt's: that it is deleted", () =>
				overtaken("getPlacement", "deleted"));
		}

		it("is never taken for word on a later attempt's: that it stopped", () => overtaken("getHost", "stopped"));
	});

	it("find out whose machine holds the ID before it is deleted, however long the host takes to say", async () => {
		const { service, store, host } = await setup(NAMES);
		const id = "sbx-whose";
		host.sandboxes.set(id, { ...DELETED, id, admission: "adm_gone", state: "running" });
		let silent = true;
		host.refuse = (method) => {
			if (method === "sandbox.get" && silent) return { code: "internal", message: "busy" };
			return method === "sandbox.create" && host.sandboxes.has(id)
				? { code: "conflict", message: "already exists on this host" }
				: undefined;
		};
		const make = (attempt: number) => service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt });
		const asked = () => host.calls.filter((call) => call.method === "sandbox.delete").map((call) => call.params);
		await expect(make(2)).rejects.toThrow(/already exists on this host/);
		await vi.waitFor(async () => {
			const left = await store.getPlacement(id);
			expect(left).toMatchObject({ orphan: true, unidentified: true });
			expect(left?.deleter).toBeUndefined();
		});
		// Nothing is deleted on a guess, and nothing placed there meanwhile.
		expect(asked()).toEqual([]);
		await expect(make(2)).rejects.toThrow(/still being deleted/);
		silent = false;
		await service.sandboxes.fence(host.hostId, [], undefined);
		expect(asked()).toEqual([{ sandboxId: id, admission: "adm_gone" }]);
		await make(2);
		expect(host.sandboxes.get(id)?.state).toBe("running");
	});

	it("delete one that names no placement only while it is that one", async () => {
		const { service, host } = await setup(NAMES);
		const id = "sbx-unnamed";
		host.sandboxes.set(id, { ...DELETED, id, state: "running" });
		host.refuse = (method) =>
			method === "sandbox.create" && host.sandboxes.has(id)
				? { code: "conflict", message: "already exists on this host" }
				: undefined;
		const make = () => service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 2 });
		await expect(make()).rejects.toThrow(/already exists on this host/);
		await vi.waitFor(async () => expect(await service.sandboxes.placement(id)).toBeUndefined());
		await make();
		const late = host.calls.find((call) => call.method === "sandbox.delete")?.params;
		expect(late).toEqual({ sandboxId: id, unnamed: true });
		// The same delete, sent late: what is there now has a name.
		await expect(service.hub.call(host.hostId, "sandbox.delete", late)).rejects.toMatchObject({ code: "not_found" });
		expect(host.sandboxes.get(id)?.state).toBe("running");
	});

	describe("and what comes late of a call for it, once another is placed at the same time by the clock", () => {
		const id = "sbx-same-time";
		/** Another attempt's placement in its place, told apart by its name alone. */
		const replace = async (store: Setup["store"], state: string) => {
			const next = await store.updatePlacement(id, (latest) => ({ ...latest, admission: "adm_next", state }));
			return { stands: async () => expect(await store.getPlacement(id)).toEqual(next) };
		};

		it("leaves it as it is: what its host has", async () => {
			const { service, store, host } = await setup(NAMES);
			await service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 0 });
			const read = await store.updatePlacement(id, (latest) => ({ ...latest, state: "starting" }));
			if (read === undefined) throw new Error("not placed");
			const gets = holding("sandbox.get");
			host.hold = gets.hold;
			const asked = service.sandboxes.ask(read);
			await gets.held();
			const { stands } = await replace(store, "starting");
			gets.letGo();
			expect(await asked).toBe("unsure");
			await stands();
		});

		it.each(["made", "refused"])("leaves it as it is: one made again after its host was lost, %s", async (came) => {
			const { service, store, host } = await setup(NAMES);
			const creates = holding("sandbox.create");
			host.hold = creates.hold;
			const again = service.sandboxes.create({
				tier: "microvm",
				sandboxId: id,
				attempt: 1,
				replacesLost: { hostId: "host_gone" },
			});
			const refused = expect(again).rejects.toThrow();
			await creates.held();
			const { stands } = await replace(store, "starting");
			if (came === "refused") host.refuse = () => ({ code: "internal", message: "no such luck" });
			creates.letGo();
			await refused;
			await stands();
		});

		it("leaves it as it is: a create its host's link lost, never asked again", async () => {
			const { service, store, host } = await setup([...NAMES, HOST_FEATURES.operations], { reconnectWaitMs: 2_000 });
			let replaced: ReturnType<typeof replace> | undefined;
			host.cut = (message) => {
				if (message.method !== "sandbox.create" || replaced !== undefined) return undefined;
				replaced = replace(store, "lost");
				return "received";
			};
			await expect(service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 0 })).rejects.toThrow();
			await (await replaced)?.stands();
		});
	});

	it("clear what holds a sandbox's ID there, whoever made it, so it can be made again", async () => {
		const { service, host } = await setup(NAMES);
		const id = "sbx-held";
		// Made late by an attempt whose gateway is gone: nothing here knows of it.
		host.sandboxes.set(id, { ...DELETED, id, admission: "adm_gone", state: "running" });
		host.refuse = (method) =>
			method === "sandbox.create" && host.sandboxes.has(id)
				? { code: "conflict", message: "already exists on this host" }
				: undefined;
		const make = () => service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 2 });
		await expect(make()).rejects.toThrow(/already exists on this host/);
		await vi.waitFor(async () => expect(await service.sandboxes.placement(id)).toBeUndefined());
		expect(host.sandboxes.has(id)).toBe(false);
		await make();
		expect(host.sandboxes.get(id)?.state).toBe("running");
	});

	it.each(["deleted", "stopped"])(
		"take their host's word of one, %s, before its place is free, on a host that names none",
		async (state) => {
			const { service, store, host } = await setup();
			const id = "sbx-word";
			await service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 0 });
			const deletes = holding("sandbox.delete");
			host.hold = deletes.hold;
			const ending = service.sandboxes.delete(id, { attempt: 0 });
			await deletes.held();
			const reads = holding("read");
			const read = store.getPlacement.bind(store);
			vi.spyOn(store, "getPlacement").mockImplementationOnce(async (sandboxId) => {
				await reads.hold("read");
				return read(sandboxId);
			});
			host.send({ type: "event", event: { kind: "sandbox", sandbox: { id, ...DELETED, state } } });
			await reads.held();
			deletes.letGo();
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(await service.sandboxes.placement(id)).toMatchObject({ orphan: true });
			reads.letGo();
			await ending;
			expect(await service.sandboxes.placement(id)).toBeUndefined();
		},
	);

	it("are done as its host says hello with it, where no gateway was left to do them", async () => {
		const { service, store, host, id, stands } = await leftOver();
		host.hold = undefined;
		// Placed again, its host asked for nothing yet: what it has is the first attempt's.
		await store.updatePlacement(id, (latest) => ({ ...latest, admission: "adm_later", attempt: 2, state: "starting" }));
		host.sent.length = 0;
		host.drop();
		await vi.waitFor(() => expect(host.welcomed()).toBe(true));
		await vi.waitFor(() => expect(host.sandboxes.has(id)).toBe(false));
		expect(await service.sandboxes.placement(id)).toMatchObject({ attempt: 2, state: "lost" });
		await service.sandboxes.create({ tier: "microvm", sandboxId: id, attempt: 2 });
		await stands();
	});

	it("keep its place while a lost host's fence is deleting it there", async () => {
		const { service, store, host, id, deletes, again, stands } = await leftOver();
		await store.updatePlacement(id, (latest) => ({ ...latest, state: "lost", fenced: 1 }));
		const fencing = service.sandboxes.fence(host.hostId, [], undefined);
		await deletes.held();
		await expect(again()).rejects.toThrow(/still being deleted/);
		deletes.letGo();
		await fencing;
		await again();
		await stands();
	});

	it("are waited for by the start that takes the attempt's place", async () => {
		const { hosts, host, id, deletes, service, stands } = await leftOver();
		const ending = service.sandboxes.delete(id, { attempt: 0 });
		await deletes.held();
		const starting = hosts.create({
			sandboxId: id,
			attempt: 2,
			accountId: "acc_1",
			type: "microvm",
			subdomain: id,
			env: {},
			eligibleHosts: [host.hostId],
		});
		deletes.letGo();
		await ending;
		await starting;
		await stands();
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
			expect(await hosts.settling.create(id, 0, { lastAt: now(), gone: false })).toEqual({ state: "pending" }),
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
		await forged(api.store, id, (current) => ({ ...current, booting: undefined }));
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
