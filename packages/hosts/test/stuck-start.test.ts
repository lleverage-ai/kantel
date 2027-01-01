// A start, resume or recovery whose gateway went quiet (LLE-19101): its publish failed, its host's answer was lost, or
// the gateway itself went, leaving the sandbox `starting`. The sweep settles it from what its host has now, never on a
// guess: running there, it runs; stopped there still holding the memory it was paused with, it is paused again; failed
// there, or without that memory, it is `error`, a paused sandbox's commands killed with the memory they ran in; a host
// that can't say yet leaves it starting. A boot whose gateway is still at it is never settled under it. And one its host
// answers with a failure, which says whether the sandbox's memory went with it.
import { createKantelClient } from "@kantel/api/sdk";
import {
	type ComputeStore,
	createComputeApi,
	joinTokenSpender,
	type SandboxBackend,
	type StoredSandbox,
	UPGRADE_HEARTBEAT_MS,
	UPGRADE_STALE_MS,
} from "@kantel/compute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forged } from "../../compute/test/forged.ts";
import { createHostBackend, type HostBackend, START_ENDED } from "../src/backend.ts";
import { HOST_FEATURES, type HostSandbox } from "../src/protocol.ts";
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

/** A promise that never settles: a host that never answers. */
const never = () => new Promise<void>(() => undefined);

/** A store whose writes publishing a boot as `running` fail while `failing` says so (a gateway losing its store). */
const failingPublish =
	(failing: () => boolean) =>
	(shared: ComputeStore): ComputeStore => ({
		...shared,
		sandboxes: {
			...shared.sandboxes,
			update: (id, change, expected) =>
				shared.sandboxes.update(
					id,
					(current) => {
						const next = change(current);
						if (failing() && current.state === "starting" && next?.state === "running") {
							throw new Error("the store went");
						}
						return next;
					},
					expected,
				),
		},
	});

/** `store`, each of whose calls `fails` is asked of: one it answers true for fails (a gateway losing its store). */
function faulty<S extends object>(store: S, fails: () => boolean): S {
	return new Proxy(store, {
		get(target, name) {
			const value = Reflect.get(target, name);
			if (typeof value === "object" && value !== null) return faulty(value, fails);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) =>
				fails() ? Promise.reject(new Error("the store went")) : Reflect.apply(value, target, args);
		},
	});
}

/**
 * The compute API over one host, on a clock the test moves on, with a running microVM on it. Calls to the hosts' store
 * fail as `fails` says.
 */
async function setup(features?: readonly string[], stampsMachines = false, fails = () => false) {
	let skew = 0;
	const service = createHostsService({
		// The hosts here stay away: calls wait for none (host-calls.test.ts has those that come back).
		reconnectWaitMs: 0,
		store: faulty(createMemoryHostStore(), fails),
		publicUrl: "https://kantel.test",
		log: () => undefined,
	});
	services.push(service);
	const backend = createHostBackend({
		hosts: service,
		publicUrl: "https://kantel.test",
		tickets: createTunnelTickets(createMemoryRelayStore()),
	});
	/** A gateway over `store` (another over the same store is this one restarted, with none of its calls in flight). */
	const gateway = (store?: ComputeStore, wrap: (backend: HostBackend) => SandboxBackend = (backend) => backend) => {
		const made = createComputeApi({
			...(store === undefined ? {} : { store }),
			backend: wrap(backend),
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer root"
					? { userId: "usr_root", name: "Root", superAdmin: true }
					: undefined,
			fetch: async () => new Response(null, { status: 204 }),
			publicUrl: "https://kantel.test",
			now: () => Date.now() + skew,
		});
		closers.push(() => made.close());
		const client = createKantelClient({
			baseUrl: "https://kantel.test/v1",
			token: "root",
			fetch: (input, init) =>
				made.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		return { api: made, root: client };
	};
	const { api, root } = gateway();
	service.useJoinTokens(joinTokenSpender(api.store));
	service.useCompute({ secrets: async () => undefined, recordEgress: async () => undefined });
	const { hostId } = await service.register({ token: (await root.createHostJoinToken({ name: "box" })).token });
	const host = new FakeHost(service, hostId, features);
	host.stampsMachines = stampsMachines;
	host.connect();
	await vi.waitFor(() => expect(host.welcomed()).toBe(true));
	const { id } = await root.createSandbox({ type: "microvm", wait: true });
	/** The host back, holding `held`. */
	const reconnect = async (held: HostSandbox[], memories: readonly string[] = []) => {
		const back = new FakeHost(service, hostId, features);
		for (const sandboxId of memories) back.memories.set(sandboxId, "booted");
		back.connect(held);
		await vi.waitFor(() => expect(back.welcomed()).toBe(true));
		return back;
	};
	/** `on`'s sweep, run past every lease (one renewed a moment ago included), and what it set going. */
	const sweepPastLeases = async (on: ReturnType<typeof gateway> = { api, root }) => {
		skew += UPGRADE_STALE_MS + 1_000;
		await on.api.service.sweep();
		await on.api.service.idle();
	};
	const stored = async (): Promise<StoredSandbox> => {
		const sandbox = await api.store.sandboxes.get(id);
		if (sandbox === undefined) throw new Error("no sandbox");
		return sandbox;
	};
	/** A command its memory ran, kept running through its pause. */
	const keptCommand = async (commandId: string) => {
		await api.store.commands.put({
			id: commandId,
			sandboxId: id,
			accountId: (await stored()).accountId,
			command: "./serve",
			state: "running",
			stdout: "",
			stderr: "",
			truncated: false,
			startedAt: Date.now() - 120_000,
			detached: true,
		});
	};
	return {
		api,
		root,
		service,
		hostId,
		host,
		id,
		gateway,
		reconnect,
		sweepPastLeases,
		stored,
		keptCommand,
		skip: (ms: number) => {
			skew += ms;
		},
	};
}

const as = (id: string, state: HostSandbox["state"], more: Partial<HostSandbox> = {}): HostSandbox => ({
	id,
	tier: "microvm",
	size: "default",
	state,
	createdAt: 1,
	...more,
});

describe("a start whose gateway went quiet", () => {
	it("is published running once its lease goes quiet, when its own publish failed", async () => {
		const { api, root, host, id, gateway, sweepPastLeases, stored } = await setup();
		await root.stopSandbox(id, { wait: true });
		let failing = true;
		const lost = gateway(failingPublish(() => failing)(api.store));
		await lost.root.startSandbox(id);
		await lost.api.service.idle();
		failing = false;
		// The host booted it, and its publish never landed: starting, with its lease.
		expect(host.sandboxes.get(id)?.state).toBe("running");
		expect(await stored()).toMatchObject({ state: "starting", booting: { heartbeatAt: expect.any(Number) } });
		// Within its lease, another gateway's sweep leaves it to the gateway that may still be at it.
		await api.service.sweep();
		await api.service.idle();
		expect((await stored()).state).toBe("starting");
		expect(host.calls.some((call) => call.method === "sandbox.get" && call.params.sandboxId === id)).toBe(false);
		await sweepPastLeases();
		const settled = await stored();
		expect(settled).toMatchObject({ state: "running", hostId: host.hostId });
		expect(settled.booting).toBeUndefined();
		expect((await root.getSandbox(id)).state).toBe("running");
	});

	it("stays starting while its host's answer is lost, and runs once the host reports it running", async () => {
		const { api, root, host, id, reconnect, sweepPastLeases, stored, keptCommand } = await setup();
		await root.stopSandbox(id, { keepMemory: true, wait: true });
		expect((await stored()).state).toBe("paused");
		await keptCommand("cmd_kept");
		host.hold = (method) => (method === "sandbox.resume" ? never() : undefined);
		await root.resumeSandbox(id);
		await vi.waitFor(() => expect(host.calls.some((call) => call.method === "sandbox.resume")).toBe(true));
		host.connection.closed(1006, "gone");
		await api.service.idle();
		// Never failed on a guess: the host may have resumed it.
		expect((await stored()).state).toBe("starting");
		// Away: it can't say yet, so it stays starting, its lease quiet for the next sweep.
		await sweepPastLeases();
		expect((await stored()).state).toBe("starting");
		// It resumed it, with its memory.
		await reconnect([as(id, "running")]);
		await sweepPastLeases();
		expect(await stored()).toMatchObject({ state: "running", hostId: host.hostId });
		expect((await stored()).memoryDropped).toBeUndefined();
		// Its command ran on in the memory that came back.
		expect((await api.store.commands.get("cmd_kept"))?.state).toBe("running");
	});

	/** A paused sandbox with a command its memory kept, whose resume its host was sent and never answered. */
	async function lostResume(features?: readonly string[]) {
		const set = await setup(features);
		const { api, root, host, id, stored, keptCommand } = set;
		await root.stopSandbox(id, { keepMemory: true, wait: true });
		const paused = await stored();
		expect(paused.state).toBe("paused");
		await keptCommand("cmd_kept");
		host.hold = (method) => (method === "sandbox.resume" ? never() : undefined);
		await root.resumeSandbox(id);
		await vi.waitFor(() => expect(host.calls.some((call) => call.method === "sandbox.resume")).toBe(true));
		host.connection.closed(1006, "gone");
		await api.service.idle();
		return { ...set, paused };
	}

	it("fails, killing the commands its memory ran, when its host's memory image is gone though its record says kept", async () => {
		const { api, id, reconnect, sweepPastLeases, stored } = await lostResume([HOST_FEATURES.sandboxMoveMemory]);
		// Its record still says it kept its memory, and the image is gone (a reboot emptied the spool).
		const back = await reconnect([as(id, "stopped", { memory: true })]);
		await sweepPastLeases();
		expect(back.calls.some((call) => call.method === "sandbox.memory")).toBe(true);
		expect(await stored()).toMatchObject({
			state: "error",
			memoryDropped: { generation: 1, why: expect.stringContaining("start was never seen through") },
		});
		expect((await api.store.commands.get("cmd_kept"))?.state).toBe("killed");
	});

	it("fails without promising or writing off its memory when its host can't check it", async () => {
		const { api, id, reconnect, sweepPastLeases, stored } = await lostResume();
		await reconnect([as(id, "stopped", { memory: true })], [id]);
		await sweepPastLeases();
		const settled = await stored();
		expect(settled).toMatchObject({ state: "error", reason: expect.stringContaining(START_ENDED) });
		expect(settled.memoryDropped).toBeUndefined();
		expect((await api.store.commands.get("cmd_kept"))?.state).toBe("running");
	});

	it("is paused again, as it was, when its host still has it stopped with its memory", async () => {
		const { api, root, host, id, reconnect, sweepPastLeases, stored, keptCommand } = await setup([
			HOST_FEATURES.sandboxMoveMemory,
		]);
		await root.stopSandbox(id, { keepMemory: true, wait: true });
		const paused = await stored();
		expect(paused.state).toBe("paused");
		await keptCommand("cmd_kept");
		host.hold = (method) => (method === "sandbox.resume" ? never() : undefined);
		await root.resumeSandbox(id);
		await vi.waitFor(() => expect(host.calls.some((call) => call.method === "sandbox.resume")).toBe(true));
		host.connection.closed(1006, "gone");
		await api.service.idle();
		// The resume never reached the machine: still stopped there, holding its memory.
		await reconnect([as(id, "stopped", { memory: true })], [id]);
		await sweepPastLeases();
		const settled = await stored();
		expect(settled).toMatchObject({
			state: "paused",
			stoppedAt: paused.stoppedAt,
			reason: expect.stringContaining(START_ENDED),
		});
		expect(settled.booting).toBeUndefined();
		expect(settled.memoryDropped).toBeUndefined();
		expect((await api.store.commands.get("cmd_kept"))?.state).toBe("running");
		// So it resumes, as a paused sandbox does.
		await root.resumeSandbox(id, { wait: true });
		expect((await stored()).state).toBe("running");
	});

	it("fails, killing the commands its memory ran, when its host lost that memory", async () => {
		const { api, root, host, id, reconnect, sweepPastLeases, stored, keptCommand } = await setup();
		await root.stopSandbox(id, { keepMemory: true, wait: true });
		await keptCommand("cmd_kept");
		host.hold = (method) => (method === "sandbox.resume" ? never() : undefined);
		await root.resumeSandbox(id);
		await vi.waitFor(() => expect(host.calls.some((call) => call.method === "sandbox.resume")).toBe(true));
		host.connection.closed(1006, "gone");
		await api.service.idle();
		await reconnect([as(id, "error", { error: "firecracker exited" })]);
		await sweepPastLeases();
		const settled = await stored();
		expect(settled).toMatchObject({
			state: "error",
			reason: expect.stringContaining("firecracker exited"),
			memoryDropped: { generation: 1, why: expect.stringContaining("start was never seen through") },
		});
		expect(settled.booting).toBeUndefined();
		expect(await api.store.commands.get("cmd_kept")).toMatchObject({
			state: "killed",
			stderr: expect.stringContaining("start was never seen through"),
		});
	});

	it("fails a start from paused whose host stopped it without its memory, killing its commands as the start would", async () => {
		const { api, root, host, id, reconnect, sweepPastLeases, stored, keptCommand } = await setup();
		await root.stopSandbox(id, { keepMemory: true, wait: true });
		await keptCommand("cmd_kept");
		// A start (not a resume) from paused boots afresh from its disk, letting its memory go.
		host.hold = (method) => (method === "sandbox.start" ? never() : undefined);
		await root.startSandbox(id);
		expect((await stored()).memoryDropping).toBeDefined();
		await vi.waitFor(() => expect(host.calls.some((call) => call.method === "sandbox.start")).toBe(true));
		host.connection.closed(1006, "gone");
		await api.service.idle();
		expect((await stored()).state).toBe("starting");
		await reconnect([as(id, "stopped", { memory: false })]);
		await sweepPastLeases();
		const settled = await stored();
		expect(settled).toMatchObject({
			state: "error",
			reason: expect.stringContaining(START_ENDED),
			memoryDropped: { generation: 1, why: expect.stringContaining("started afresh from its disk") },
		});
		expect(settled.memoryDropping).toBeUndefined();
		expect(await api.store.commands.get("cmd_kept")).toMatchObject({
			state: "killed",
			stderr: expect.stringContaining("started afresh from its disk"),
		});
	});

	it("fails a start whose host no longer has the sandbox", async () => {
		const { api, root, host, id, reconnect, sweepPastLeases, stored } = await setup();
		await root.stopSandbox(id, { wait: true });
		host.hold = (method) => (method === "sandbox.start" ? never() : undefined);
		await root.startSandbox(id);
		await vi.waitFor(() => expect(host.calls.some((call) => call.method === "sandbox.start")).toBe(true));
		host.connection.closed(1006, "gone");
		await api.service.idle();
		await reconnect([]);
		await sweepPastLeases();
		expect(await stored()).toMatchObject({ state: "error", reason: expect.stringContaining(START_ENDED) });
		expect((await stored()).memoryDropped).toBeUndefined();
	});

	it("is never settled while its gateway is still at it, past the lease it began with", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const { api, root, host, id, gateway, skip, stored } = await setup();
		await root.stopSandbox(id, { wait: true });
		// Its host is slow to boot it: the gateway waits, keeping its lease.
		let release: () => void = () => undefined;
		host.hold = (method) =>
			method === "sandbox.start"
				? new Promise<void>((resolve) => {
						release = resolve;
					})
				: undefined;
		await root.startSandbox(id);
		await vi.waitFor(() => expect(host.calls.some((call) => call.method === "sandbox.start")).toBe(true));
		const other = gateway(api.store);
		for (let beat = 0; beat < 3; beat++) {
			skip(UPGRADE_HEARTBEAT_MS * 3);
			await vi.advanceTimersByTimeAsync(UPGRADE_HEARTBEAT_MS);
			await vi.waitFor(async () => expect((await stored()).booting?.heartbeatAt).toBeGreaterThan(Date.now()));
			await other.api.service.sweep();
			await other.api.service.idle();
			expect((await stored()).state).toBe("starting");
		}
		// Past the lease it began with, and never asked of its host by another gateway.
		expect(host.calls.some((call) => call.method === "sandbox.get" && call.params.sandboxId === id)).toBe(false);
		release();
		await api.service.idle();
		expect((await stored()).state).toBe("running");
	});

	it("is never settled while its gateway is still preparing it, past the lease it began with", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const { api, root, host, id, gateway, skip, stored } = await setup();
		await root.stopSandbox(id, { wait: true });
		// Its gateway's read of its egress, once it is starting, stalls.
		let release: () => void = () => undefined;
		let stalled = false;
		const stalling = (shared: ComputeStore): ComputeStore => ({
			...shared,
			proxies: {
				...shared.proxies,
				get: async (accountId) => {
					if (!stalled && (await shared.sandboxes.get(id))?.state === "starting") {
						stalled = true;
						await new Promise<void>((resolve) => {
							release = resolve;
						});
					}
					return shared.proxies.get(accountId);
				},
			},
		});
		const preparing = gateway(stalling(api.store));
		const started = preparing.root.startSandbox(id);
		await vi.waitFor(() => expect(stalled).toBe(true));
		const other = gateway(api.store);
		for (let beat = 0; beat < 3; beat++) {
			skip(UPGRADE_HEARTBEAT_MS * 3);
			await vi.advanceTimersByTimeAsync(UPGRADE_HEARTBEAT_MS);
			await vi.waitFor(async () => expect((await stored()).booting?.heartbeatAt).toBeGreaterThan(Date.now()));
			await other.api.service.sweep();
			await other.api.service.idle();
			expect((await stored()).state).toBe("starting");
		}
		// Past the lease it began with, and never asked of its host by another gateway.
		expect(host.calls.some((call) => call.method === "sandbox.get" && call.params.sandboxId === id)).toBe(false);
		release();
		await started;
		await preparing.api.service.idle();
		expect((await stored()).state).toBe("running");
		expect(host.sandboxes.get(id)?.state).toBe("running");
	});

	it("gives a lease to a start begun before leases were kept, and settles it once that goes quiet", async () => {
		const { api, root, host, id, sweepPastLeases, stored } = await setup();
		await root.stopSandbox(id, { wait: true });
		// As an older gateway left it: starting, with no lease, its host never asked.
		await forged(api.store, id, (current) => ({
			...current,
			state: "starting",
			lifecycle: (current.lifecycle ?? 0) + 1,
		}));
		await api.service.sweep();
		await api.service.idle();
		expect(await stored()).toMatchObject({ state: "starting", booting: { heartbeatAt: expect.any(Number) } });
		expect(host.calls.some((call) => call.method === "sandbox.get" && call.params.sandboxId === id)).toBe(false);
		await sweepPastLeases();
		// Its host has it stopped: it never booted, so it fails, saying so, for a start to try again.
		expect(await stored()).toMatchObject({ state: "error", reason: expect.stringContaining(START_ENDED) });
		await root.startSandbox(id, { wait: true });
		expect((await stored()).state).toBe("running");
	});

	it("records a lost memory for a paused resume begun before leases were kept, by the commands it kept", async () => {
		const { api, root, host, id, reconnect, sweepPastLeases, stored, keptCommand } = await setup();
		await root.stopSandbox(id, { keepMemory: true, wait: true });
		await keptCommand("cmd_kept");
		host.hold = (method) => (method === "sandbox.resume" ? never() : undefined);
		await root.resumeSandbox(id);
		await vi.waitFor(() => expect(host.calls.some((call) => call.method === "sandbox.resume")).toBe(true));
		host.connection.closed(1006, "gone");
		await api.service.idle();
		// As an older gateway would have left it: no lease, nothing saying it was paused.
		await forged(api.store, id, (current) => ({ ...current, booting: undefined }));
		await reconnect([as(id, "stopped", { memory: false })]);
		await api.service.sweep();
		await sweepPastLeases();
		expect(await stored()).toMatchObject({
			state: "error",
			memoryDropped: { generation: 1, why: expect.stringContaining("start was never seen through") },
		});
		expect((await api.store.commands.get("cmd_kept"))?.state).toBe("killed");
	});

	it("lets the original gateway keep a boot it comes back to while another gateway asks its host", async () => {
		const { api, root, host, id, gateway, sweepPastLeases, stored } = await setup();
		await root.stopSandbox(id, { wait: true });
		let failing = true;
		const lost = gateway(failingPublish(() => failing)(api.store));
		await lost.root.startSandbox(id);
		await lost.api.service.idle();
		failing = false;
		// While the sweep asks the host, the original gateway's heartbeat moves the lease on: it is at it again.
		const other = gateway(api.store, (backend) => ({
			...backend,
			settling: {
				...backend.settling,
				start: async (sandboxId) => {
					const outcome = await backend.settling.start(sandboxId);
					await api.store.sandboxes.update(sandboxId, (current) =>
						current.booting === undefined
							? undefined
							: { ...current, booting: { ...current.booting, heartbeatAt: current.booting.heartbeatAt + 1 } },
					);
					return outcome;
				},
			},
		}));
		await sweepPastLeases(other);
		expect((await stored()).state).toBe("starting");
		expect(host.calls.some((call) => call.method === "sandbox.get" && call.params.sandboxId === id)).toBe(true);
		// Once it goes quiet again, it is settled.
		await sweepPastLeases();
		expect((await stored()).state).toBe("running");
	});

	it("is settled once when two gateways sweep it at once", async () => {
		const { api, root, host, id, gateway, skip, stored } = await setup();
		await root.stopSandbox(id, { wait: true });
		let failing = true;
		const lost = gateway(failingPublish(() => failing)(api.store));
		await lost.root.startSandbox(id);
		await lost.api.service.idle();
		failing = false;
		const other = gateway(api.store);
		skip(UPGRADE_STALE_MS);
		await Promise.all([api.service.sweep(), other.api.service.sweep()]);
		await Promise.all([api.service.idle(), other.api.service.idle()]);
		expect((await stored()).state).toBe("running");
		expect(host.calls.filter((call) => call.method === "sandbox.get" && call.params.sandboxId === id)).toHaveLength(1);
	});
});

describe("a resume whose host booted it from its disk", () => {
	/** A paused sandbox with a command its memory kept. */
	async function paused() {
		const set = await setup();
		await set.root.stopSandbox(set.id, { keepMemory: true, wait: true });
		await set.keptCommand("cmd_kept");
		return { ...set, command: () => set.api.store.commands.get("cmd_kept") };
	}

	it("ends what ran in the memory it was paused with, saying why, as it runs", async () => {
		const { api, root, host, id, stored, command } = await paused();
		// Its host restarted while it was paused, and the memory it kept went.
		host.memories.delete(id);
		await root.resumeSandbox(id, { wait: true });
		const resumed = await stored();
		expect(resumed).toMatchObject({ state: "running", memoryDropped: { generation: 1 } });
		expect(resumed.pausedSnapshotId).toBeUndefined();
		expect(await command()).toMatchObject({
			state: "killed",
			stderr: expect.stringContaining("the memory it was paused with was gone"),
		});
		// What it runs from now on is of its new memory.
		await api.store.commands.put({
			...((await command()) as NonNullable<unknown>),
			id: "cmd_new",
			state: "running",
			memoryGeneration: 1,
		} as never);
		await api.service.sweep();
		await api.service.idle();
		expect((await api.store.commands.get("cmd_new"))?.state).toBe("running");
	});

	it("ends it too where an earlier resume had failed and kept the memory", async () => {
		const { root, host, id, stored, command } = await paused();
		host.refuse = (called) => (called === "sandbox.resume" ? { code: "internal", message: "no room" } : undefined);
		await root.resumeSandbox(id, { wait: true });
		host.refuse = undefined;
		expect((await stored()).state).toBe("error");
		expect((await command())?.state).toBe("running");
		host.memories.delete(id);
		await root.resumeSandbox(id, { wait: true });
		expect(await stored()).toMatchObject({ state: "running", memoryDropped: { generation: 1 } });
		expect((await command())?.state).toBe("killed");
	});

	it("ends nothing where its memory came back, or it had none", async () => {
		const { root, host, id, stored, command } = await paused();
		await root.resumeSandbox(id, { wait: true });
		expect(host.processes.get(id)).toBe("booted");
		expect((await stored()).memoryDropped).toBeUndefined();
		expect((await command())?.state).toBe("running");
		await root.stopSandbox(id, { wait: true });
		await root.resumeSandbox(id, { wait: true });
		expect(await stored()).toMatchObject({ state: "running" });
		expect((await stored()).memoryDropped).toBeUndefined();
	});
});

describe("a boot whose answer was lost, on a host that says when it booted a machine", () => {
	const FEATURES = [HOST_FEATURES.exitStamps, HOST_FEATURES.guestHealth, HOST_FEATURES.startMemoryDropped];

	/** A microVM whose memory runs a command. `lose`: its host's next boot, carried out or not, is never answered. */
	async function ran() {
		const set = await setup(FEATURES, true);
		const { api, host, id } = set;
		await set.keptCommand("cmd_kept");
		const command = () => api.store.commands.get("cmd_kept");
		const lose = (carriedOut = true) => {
			const boots = ["sandbox.start", "sandbox.resume"];
			host.cut = ({ method = "" }) => (boots.includes(method) ? (carriedOut ? "done" : "unsent") : undefined);
			vi.spyOn(host, "drop").mockImplementation(() => host.connection.closed(1006, "gone"));
		};
		/** Its host back, saying of the machine what it wrote down, and the sweep past the boot's lease. */
		const settled = async () => {
			await api.service.idle();
			expect((await set.stored()).state).toBe("starting");
			await set.reconnect([host.sandboxes.get(id) as HostSandbox]);
			await set.sweepPastLeases();
			return set.stored();
		};
		return { ...set, command, lose, settled };
	}

	it("ends what a paused sandbox ran where its resume found its memory gone", async () => {
		const { root, host, id, command, lose, settled } = await ran();
		await root.stopSandbox(id, { keepMemory: true, wait: true });
		host.memories.delete(id);
		lose();
		await root.resumeSandbox(id);
		expect(await settled()).toMatchObject({ state: "running", memoryDropped: { generation: 1 } });
		expect(await command()).toMatchObject({
			state: "killed",
			stderr: expect.stringContaining("the memory it was paused with was gone"),
		});
	});

	it("ends nothing where the resume brought its memory back, whenever that was booted", async () => {
		const { api, root, id, command, lose, settled } = await ran();
		await root.recoverSandbox(id, { wait: true });
		await api.store.commands.update("cmd_kept", (kept) => ({ ...kept, state: "running", memoryGeneration: 1 }));
		await root.stopSandbox(id, { keepMemory: true, wait: true });
		lose();
		await root.resumeSandbox(id);
		expect(await settled()).toMatchObject({ state: "running", memoryDropped: { generation: 1 } });
		expect((await command())?.state).toBe("running");
	});

	it("ends what a running sandbox ran where its recovery reset it", async () => {
		const { root, id, command, lose, settled } = await ran();
		lose();
		await root.recoverSandbox(id);
		expect(await settled()).toMatchObject({ state: "running", memoryDropped: { generation: 1 } });
		expect(await command()).toMatchObject({
			state: "killed",
			stderr: expect.stringContaining("started afresh from its disk"),
		});
	});

	it("ends nothing where the recovery never reached its host", async () => {
		const { root, id, command, lose, settled } = await ran();
		lose(false);
		await root.recoverSandbox(id);
		const sandbox = await settled();
		expect(sandbox.state).toBe("running");
		expect(sandbox.memoryDropped).toBeUndefined();
		expect((await command())?.state).toBe("running");
	});

	it("records no memory lost by a stopped sandbox's start, which had none", async () => {
		const { root, id, lose, settled } = await ran();
		await root.stopSandbox(id, { wait: true });
		lose();
		await root.startSandbox(id);
		const sandbox = await settled();
		expect(sandbox.state).toBe("running");
		expect(sandbox.memoryDropped).toBeUndefined();
	});
});

describe("a recovery its host answered", () => {
	it.each([true, false])("ends what the machine it reset ran (its boots stamped: %s)", async (stamps) => {
		const { api, root, id, stored, keptCommand } = await setup(
			[HOST_FEATURES.guestHealth, HOST_FEATURES.exitStamps],
			stamps,
		);
		await keptCommand("cmd_kept");
		await root.recoverSandbox(id, { wait: true });
		expect(await stored()).toMatchObject({ state: "running", memoryDropped: { generation: 1 } });
		expect(await api.store.commands.get("cmd_kept")).toMatchObject({
			state: "killed",
			stderr: expect.stringContaining("started afresh from its disk"),
		});
	});

	it("ends a command whose call the reset broke as its memory's, not as one that failed", async () => {
		const { api, root, host, id } = await setup([
			HOST_FEATURES.guestHealth,
			HOST_FEATURES.exitStamps,
			HOST_FEATURES.execControl,
		]);
		host.keepsCommands = true;
		const run = root.runCommand(id, { command: "make" });
		await vi.waitFor(() => expect(host.calls.some((call) => call.method === "sandbox.exec")).toBe(true));
		// Its host resets the machine at once, and answers for its boot a moment later.
		const send = host.send.bind(host);
		vi.spyOn(host, "send").mockImplementation((message) => {
			const boot = (message as { result?: { source?: string } }).result?.source === "boot";
			if (boot) setTimeout(() => send(message), 100);
			else send(message);
		});
		await root.recoverSandbox(id, { wait: true });
		expect(await run).toMatchObject({
			state: "killed",
			stderr: expect.stringContaining("started afresh from its disk"),
		});
		await api.service.idle();
	});

	it.each([false, true])(
		"never has a command sent before it run on the machine it boots (detached: %s)",
		async (detached) => {
			const { api, root, host, id } = await setup(
				[HOST_FEATURES.guestHealth, HOST_FEATURES.exitStamps, HOST_FEATURES.execControl],
				true,
			);
			host.keepsCommands = true;
			// Sent, and waiting on its host behind the recovery.
			let release: () => void = () => undefined;
			const behind = new Promise<void>((resolve) => {
				release = resolve;
			});
			host.hold = (method) => (method === "sandbox.exec" ? behind : undefined);
			const run = root.runCommand(id, { command: "./serve", detached });
			await vi.waitFor(() => expect(host.calls.some((call) => call.method === "sandbox.exec")).toBe(true));
			await root.recoverSandbox(id, { wait: true });
			host.hold = undefined;
			release();
			const { id: commandId } = await run;
			await vi.waitFor(async () => expect((await root.getCommand(id, commandId)).state).toBe("killed"));
			expect((await root.getCommand(id, commandId)).stderr).toContain("started afresh from its disk");
			expect(FakeHost.guestCommands.has(`${id}/${commandId}`)).toBe(false);
			// One sent once it runs is that machine's, and stays so.
			const next = await root.runCommand(id, { command: "./serve", detached: true });
			await vi.waitFor(() => expect(FakeHost.guestCommands.has(`${id}/${next.id}`)).toBe(true));
			await api.service.sweep();
			expect((await root.getCommand(id, next.id)).state).toBe("running");
			await root.killCommand(id, next.id);
			await api.service.idle();
		},
	);

	it("ends nothing on a host that resets none", async () => {
		const { api, root, id, stored, keptCommand } = await setup();
		await keptCommand("cmd_kept");
		await root.recoverSandbox(id, { wait: true });
		expect((await stored()).memoryDropped).toBeUndefined();
		expect((await api.store.commands.get("cmd_kept"))?.state).toBe("running");
	});

	it("ends it too where the recovery failed after the reset", async () => {
		const { api, root, host, id, stored, keptCommand } = await setup([HOST_FEATURES.startMemoryDropped]);
		await keptCommand("cmd_kept");
		host.refuse = (called) =>
			called === "sandbox.start" ? { code: "internal", message: "no room", memoryDropped: true } : undefined;
		await root.recoverSandbox(id, { wait: true });
		expect(await stored()).toMatchObject({ state: "error", memoryDropped: { generation: 1 } });
		const command = await api.store.commands.get("cmd_kept");
		expect(command).toMatchObject({ state: "killed", stderr: expect.stringContaining("let go of its memory") });
		expect(command?.stderr).not.toContain("paused");
	});
});

it("ends what a recovery's reset let go of where its host's features can't be read once it has failed", async () => {
	let failing = false;
	const { api, root, host, id, stored, keptCommand } = await setup(
		[HOST_FEATURES.startMemoryDropped],
		false,
		() => failing,
	);
	await keptCommand("cmd_kept");
	host.refuse = (called) => {
		if (called !== "sandbox.start") return undefined;
		failing = true;
		return { code: "internal", message: "no room", memoryDropped: true };
	};
	await root.recoverSandbox(id, { wait: true });
	expect(await stored()).toMatchObject({ state: "error", memoryDropped: { generation: 1 } });
	expect((await api.store.commands.get("cmd_kept"))?.state).toBe("killed");
});

describe("a boot its host says failed", () => {
	/** A paused sandbox with a command its memory kept, whose `method` its host refuses, its memory gone or not. */
	async function refused(method: "sandbox.resume" | "sandbox.start", memoryDropped: boolean) {
		const set = await setup([HOST_FEATURES.startMemoryDropped]);
		const { api, root, host, id, stored, keptCommand } = set;
		await root.stopSandbox(id, { keepMemory: true, wait: true });
		const { pausedSnapshotId } = await stored();
		expect(pausedSnapshotId).toBeDefined();
		await keptCommand("cmd_kept");
		host.refuse = (called) =>
			called === method
				? { code: "internal", message: "no space left on device", ...(memoryDropped ? { memoryDropped } : {}) }
				: undefined;
		await (method === "sandbox.resume"
			? root.resumeSandbox(id, { wait: true })
			: root.startSandbox(id, { wait: true }));
		await api.service.idle();
		host.refuse = undefined;
		expect(await stored()).toMatchObject({ state: "error", reason: "no space left on device" });
		return { ...set, pausedSnapshotId, command: await api.store.commands.get("cmd_kept") };
	}

	it.each(["sandbox.resume", "sandbox.start"] as const)(
		"ends what ran in the memory a failed %s let go of",
		async (method) => {
			const { api, root, id, stored, command } = await refused(method, true);
			const failed = await stored();
			expect(failed.memoryDropped?.generation).toBe(1);
			expect(failed.pausedSnapshotId).toBeUndefined();
			expect(command).toMatchObject({
				state: "killed",
				stderr: expect.stringContaining("let go of the memory it was paused with"),
			});
			// The next boot is of a new memory: a command it runs outlasts the sweep.
			await root.resumeSandbox(id, { wait: true });
			expect(await stored()).toMatchObject({ state: "running", memoryDropped: { generation: 1 } });
			await root.runCommand(id, { command: "true" });
			await api.service.sweep();
			expect((await api.store.commands.get("cmd_kept"))?.state).toBe("killed");
		},
	);

	it("keeps them where a failed resume kept the memory, for the next to carry on with", async () => {
		const { api, root, host, id, stored, pausedSnapshotId, command } = await refused("sandbox.resume", false);
		expect((await stored()).memoryDropped).toBeUndefined();
		expect((await stored()).pausedSnapshotId).toBe(pausedSnapshotId);
		expect(command?.state).toBe("running");
		await root.resumeSandbox(id, { wait: true });
		expect((await stored()).state).toBe("running");
		expect(host.processes.get(id)).toBe("booted");
		expect((await api.store.commands.get("cmd_kept"))?.state).toBe("running");
	});
});

describe("a boot its host answered, whose gateway then lost its store", () => {
	const FEATURES = [
		HOST_FEATURES.exitStamps,
		HOST_FEATURES.guestHealth,
		HOST_FEATURES.startMemoryDropped,
		HOST_FEATURES.admissions,
	];
	type Set = Awaited<ReturnType<typeof setup>>;
	/** How each boot is asked for, and what its answer leaves of the command its sandbox's memory ran. */
	const BOOTS: {
		readonly [name: string]: {
			readonly before?: (set: Set) => Promise<unknown>;
			readonly boot: (root: Set["root"], id: string) => Promise<unknown>;
			readonly kept: "running" | "killed";
		};
	} = {
		"a start from paused": {
			before: ({ root, id }) => root.stopSandbox(id, { keepMemory: true, wait: true }),
			boot: (root, id) => root.startSandbox(id),
			kept: "killed",
		},
		"a resume": {
			before: ({ root, id }) => root.stopSandbox(id, { keepMemory: true, wait: true }),
			boot: (root, id) => root.resumeSandbox(id),
			kept: "running",
		},
		"a resume that found its memory gone": {
			before: async ({ root, host, id }) => {
				await root.stopSandbox(id, { keepMemory: true, wait: true });
				host.memories.delete(id);
			},
			boot: (root, id) => root.resumeSandbox(id),
			kept: "killed",
		},
		"a recovery": { boot: (root, id) => root.recoverSandbox(id), kept: "killed" },
		"a fork": { boot: (root, id) => root.forkSandbox(id, { count: 1 }), kept: "running" },
		"a create": { boot: (root) => root.createSandbox({ type: "microvm" }), kept: "running" },
	};

	/**
	 * `name`'s boot, every store call from its host's answer on counted, those `fails` picks (by their number, from 0)
	 * failing until the boot has ended. Answers what it came to once the sweep has been past it, and how many there were.
	 */
	async function booted(name: string, fails: (call: number) => boolean, stamps: boolean) {
		const { before, boot, kept } = BOOTS[name] as (typeof BOOTS)[string];
		let calls: number | undefined;
		const failing = () => calls !== undefined && fails(calls++);
		const set = await setup(FEATURES, stamps, failing);
		const { api, host, id, gateway, keptCommand } = set;
		await keptCommand("cmd_kept");
		await before?.(set);
		const losing = gateway(faulty(api.store, failing));
		const send = host.send.bind(host);
		const sent = vi.spyOn(host, "send").mockImplementation((message) => {
			if ((message as { result?: { state?: string } }).result?.state === "running") calls ??= 0;
			send(message);
		});
		const answer = (await boot(losing.root, id)) as { id?: string; items?: { id: string }[] };
		const bootedId = answer.items?.[0]?.id ?? (answer.id as string);
		await losing.api.service.idle();
		const counted = calls ?? 0;
		calls = undefined;
		sent.mockRestore();
		const left = (await api.store.sandboxes.get(bootedId))?.state;
		await set.sweepPastLeases();
		const sandbox = await api.store.sandboxes.get(bootedId);
		return {
			counted,
			left,
			kept,
			sandbox,
			machine: host.sandboxes.get(bootedId),
			command: (await api.store.commands.get("cmd_kept"))?.state,
		};
	}

	it.each(["running", "stopped"] as const)("is of the size its host made, settled as it is %s", async (state) => {
		let failing = false;
		const { api, root, host, service, sweepPastLeases } = await setup(FEATURES, true, () => failing);
		// Admitted with a 20 GB disk; its host makes it as its snapshot was, with 30.
		host.madeSize = "custom-2c-2048m-30g";
		const send = host.send.bind(host);
		const sent = vi.spyOn(host, "send").mockImplementation((message) => {
			if ((message as { result?: { state?: string } }).result?.state === "running") failing = true;
			send(message);
		});
		const { id } = await root.createSandbox({ type: "microvm" });
		await api.service.idle();
		expect((await api.store.sandboxes.get(id))?.state).toBe("starting");
		failing = false;
		sent.mockRestore();
		expect(await service.sandboxes.placement(id)).toMatchObject({ diskGiB: 20 });
		const made = host.sandboxes.get(id);
		if (made === undefined) throw new Error("its host has none");
		host.sandboxes.set(id, { ...made, state });
		await sweepPastLeases();
		expect(await service.sandboxes.placement(id)).toMatchObject({ diskGiB: 30 });
		expect(await api.store.sandboxes.get(id)).toMatchObject({
			state: state === "running" ? "running" : "error",
			resources: { vcpus: 2, memoryMb: 2048, diskGb: 30 },
		});
	});

	describe.each(Object.keys(BOOTS))("%s", (name) => {
		it.each([
			{ failing: "one store call", stamps: true, from: (at: number) => (call: number) => call === at },
			{ failing: "every store call from one on", stamps: true, from: (at: number) => (call: number) => call >= at },
			// A host from before boots were stamped said what became of the memory only in its answer.
			{
				failing: "one store call, on an older host",
				stamps: false,
				from: (at: number) => (call: number) => call === at,
			},
		])("runs, what became of its memory known, whichever fails: $failing", async ({ stamps, from }) => {
			const { counted } = await booted(name, () => false, stamps);
			expect(counted).toBeGreaterThan(0);
			const ends = await Promise.all(
				Array.from({ length: counted }, async (_, at) => {
					const { left, kept, sandbox, machine, command } = await booted(name, from(at), stamps);
					return {
						at,
						left,
						state: sandbox?.state,
						stamped: sandbox?.machineAt === machine?.healthAt,
						ran: command === kept ? "known" : command,
						machine: machine?.state,
					};
				}),
			);
			for (const end of ends) {
				expect(end).toEqual({
					at: end.at,
					left: expect.stringMatching(/^(running|starting)$/),
					state: "running",
					stamped: true,
					ran: "known",
					machine: "running",
				});
			}
		});
	});
});
