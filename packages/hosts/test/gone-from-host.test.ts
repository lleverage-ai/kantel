// A sandbox its host connects without, because the host can't read its record, say: what the host is given of it while it
// is gone, how the compute plane comes to hear of it whatever fails, and what becomes of it once the host has it again.
import { createKantelClient } from "@kantel/api/sdk";
import {
	BACK_ON_HOST_REASON,
	createComputeApi,
	createMemoryStore,
	createRoutedBackend,
	createStubBackend,
	GONE_FROM_HOST_REASON,
	HOST_REVOKED_REASON,
	hostExitReason,
	joinTokenSpender,
} from "@kantel/compute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend, hostOfPlacement } from "../src/backend.ts";
import { HOST_FEATURES, HostMethods, type HostSandbox } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { heldStore } from "./barrier.ts";
import { FakeHost } from "./fake-host.ts";

const ROOT = { userId: "usr_root", name: "Root", superAdmin: true };
const ENV = { TOKEN: "only for its host" };
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

async function setup(...features: readonly string[]) {
	const memory = createMemoryStore();
	/** How many of the next writes of a sandbox's record fail. */
	const failing = { writes: 0 };
	const store: typeof memory = {
		...memory,
		sandboxes: {
			...memory.sandboxes,
			async update(...args) {
				if (failing.writes > 0) {
					failing.writes -= 1;
					throw new Error("the store is away");
				}
				return memory.sandboxes.update(...args);
			},
		},
	};
	const hosts = createMemoryHostStore();
	const { store: through, hold, quiet } = heldStore(hosts);
	const logged: string[] = [];
	const service = createHostsService({
		store: through,
		publicUrl: "https://kantel.test",
		log: (line) => logged.push(line),
	});
	const backend = createHostBackend({
		hosts: service,
		publicUrl: "https://kantel.test",
		tickets: createTunnelTickets(createMemoryRelayStore()),
	});
	const api = createComputeApi({
		store,
		backend,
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
	const host = new FakeHost(service, hostId, [
		HOST_FEATURES.egressPolicy,
		HOST_FEATURES.guestHealth,
		HOST_FEATURES.exitStamps,
		...features,
	]);
	host.connect();
	await vi.waitFor(() => expect(host.welcomed()).toBe(true));
	const sandbox = await root.createSandbox({ type: "microvm", env: ENV, wait: true });
	const held = host.sandboxes.get(sandbox.id);
	if (held === undefined) throw new Error("not held");

	/** The host connects with these, as it does once its agent has started again. */
	const connectsWith = async (...sandboxes: HostSandbox[]) => {
		host.sandboxes.clear();
		for (const each of sandboxes) host.sandboxes.set(each.id, each);
		const welcomes = () => host.sent.filter(({ type }) => type === "welcome").length;
		const before = welcomes();
		host.connect(sandboxes);
		await vi.waitFor(() => expect(welcomes()).toBeGreaterThan(before));
		await api.service.idle();
	};
	const beats = () =>
		host.send({
			type: "heartbeat",
			heartbeat: { capacity: { freeMemoryMiB: 20_000, freeDiskGiB: 400, running: 0, stopped: 0, load1: 0.1 } },
		});
	return {
		service,
		backend,
		hostId,
		api,
		root,
		host,
		failing,
		hosts,
		hold,
		quiet,
		logged,
		connectsWith,
		beats,
		id: sandbox.id,
		/** As its host has it once it doesn't run. */
		stopped: { ...held, state: "stopped" } as HostSandbox,
		held,
		/** What its host is given of it now. */
		given: () => api.service.sandboxEnv(hostId, sandbox.id),
		now: () => root.getSandbox(sandbox.id),
	};
}

describe("a sandbox its host no longer has", () => {
	it("gives its host nothing of it until the host has it again, through a start that fails", async () => {
		const { root, host, connectsWith, id, stopped, given, now } = await setup();
		expect(await given()).toMatchObject({ env: ENV });

		await connectsWith();
		expect(await now()).toMatchObject({ state: "error", reason: GONE_FROM_HOST_REASON, nextStep: "wait" });
		expect(await given()).toBeUndefined();

		const before = host.calls.length;
		for (const boot of [root.startSandbox, root.resumeSandbox]) {
			expect(await boot(id, { wait: true })).toMatchObject({ state: "error", reason: GONE_FROM_HOST_REASON });
			expect(await given()).toBeUndefined();
		}
		await root.recoverSandbox(id, { wait: true });
		await root.stopSandbox(id, { wait: true }).catch(() => undefined);
		expect(await now()).toMatchObject({ state: "error", reason: GONE_FROM_HOST_REASON });
		// Its boot's call has its env in it, so none was sent.
		expect(JSON.stringify(host.calls.slice(before))).not.toContain(ENV.TOKEN);
		expect(await given()).toBeUndefined();

		await connectsWith(stopped);
		expect(await now()).toMatchObject({ state: "error", reason: BACK_ON_HOST_REASON, nextStep: "resume" });
		expect(await given()).toMatchObject({ env: ENV });
		const resumed = await root.resumeSandbox(id, { wait: true });
		expect(resumed.state).toBe("running");
		expect(resumed.reason).toBeUndefined();
	});

	it("is sent nothing for it by what still has it running, as it couldn't be recorded yet", async () => {
		const { root, api, host, failing, connectsWith, id, given, now } = await setup();
		failing.writes = 1;
		await connectsWith();
		expect((await now()).state).toBe("running");
		expect(await given()).toBeUndefined();
		const before = host.calls.length;
		await root.runCommand(id, { command: "env", env: ENV }).catch(() => undefined);
		await root.writeFile(id, { path: "/home/user/.token", content: ENV.TOKEN }).catch(() => undefined);
		await root.forkSandbox(id, { wait: true }).catch(() => undefined);
		await api.service.idle();
		expect(host.calls.slice(before)).toEqual([]);
	});

	it("gives its host nothing of one that was stopped either, and says why once it is started", async () => {
		const { root, connectsWith, id, stopped, given, now } = await setup();
		await root.stopSandbox(id, { wait: true });
		expect(await given()).toMatchObject({ env: ENV });
		await connectsWith();
		expect((await now()).state).toBe("stopped");
		expect(await given()).toBeUndefined();
		expect(await root.startSandbox(id, { wait: true })).toMatchObject({
			state: "error",
			reason: GONE_FROM_HOST_REASON,
		});
		await connectsWith(stopped);
		expect((await root.startSandbox(id, { wait: true })).state).toBe("running");
	});

	it("is said again on the host's heartbeats where it couldn't be recorded, until it is", async () => {
		const { root, failing, connectsWith, beats, id, now } = await setup();
		failing.writes = 2;
		await connectsWith();
		expect((await now()).state).toBe("running");
		beats();
		await vi.waitFor(() => expect(failing.writes).toBe(0));
		expect((await now()).state).toBe("running");
		await vi.waitFor(async () => {
			beats();
			expect(await now()).toMatchObject({ state: "error", reason: GONE_FROM_HOST_REASON });
		});
		for (let beat = 0; beat < 3; beat++) beats();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect((await root.listEvents({ sandboxId: id, type: "sandbox.error" })).items).toHaveLength(1);
	});

	it("isn't said again once the host has connected with it", async () => {
		const { root, failing, connectsWith, beats, id, held, now } = await setup();
		failing.writes = 1;
		await connectsWith();
		await connectsWith(held);
		beats();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect((await now()).state).toBe("running");
		expect((await root.listEvents({ sandboxId: id, type: "sandbox.error" })).items).toEqual([]);
	});

	it("isn't said again once the host has said since that it has it", async () => {
		const { failing, host, connectsWith, beats, held, given, now } = await setup();
		failing.writes = 1;
		await connectsWith();
		expect(await given()).toBeUndefined();
		host.send({ type: "event", event: { kind: "sandbox", at: Date.now(), sandbox: held } });
		await vi.waitFor(async () => expect(await given()).toBeDefined());
		beats();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect((await now()).state).toBe("running");
	});

	it("is said to be back on a heartbeat too, and can be resumed before that", async () => {
		const { root, failing, connectsWith, beats, id, stopped, now } = await setup();
		await connectsWith();
		failing.writes = 1;
		await connectsWith(stopped);
		expect((await now()).reason).toBe(GONE_FROM_HOST_REASON);
		beats();
		await vi.waitFor(async () => expect((await now()).reason).toBe(BACK_ON_HOST_REASON));

		await connectsWith();
		failing.writes = 1;
		await connectsWith(stopped);
		expect((await root.resumeSandbox(id, { wait: true })).state).toBe("running");
		beats();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(await now()).toMatchObject({ state: "running" });
	});

	it("leaves one in error for another reason as it is, by a host that has had it all along", async () => {
		const { api, connectsWith, stopped, now } = await setup();
		const exited = { ...stopped, error: "the VM exited" };
		await connectsWith(exited);
		await connectsWith(exited);
		await api.service.idle();
		expect((await now()).reason).toBe(hostExitReason("the VM exited"));
	});

	it("says so each time its host loses it, whatever it was in error for before, and can be resumed each time it is back", async () => {
		const { root, connectsWith, id, held, stopped, now } = await setup();
		const gone = { state: "error", reason: GONE_FROM_HOST_REASON, nextStep: "wait" };
		await connectsWith({ ...held, state: "stopped", error: "the VM exited" });
		expect(await now()).toMatchObject({ reason: hostExitReason("the VM exited"), nextStep: "resume" });
		for (const _ of [1, 2]) {
			await connectsWith();
			expect(await now()).toMatchObject(gone);
			await connectsWith(stopped);
			expect(await now()).toMatchObject({ state: "error", reason: BACK_ON_HOST_REASON, nextStep: "resume" });
		}
		// Its state is as it was: only the exit that put it in error is an event.
		expect((await root.listEvents({ sandboxId: id, type: "sandbox.error" })).items).toHaveLength(1);
		expect((await root.resumeSandbox(id, { wait: true })).state).toBe("running");
	});

	it("isn't written again by a hello that says what its record does", async () => {
		const { api, connectsWith, id } = await setup();
		await connectsWith();
		const written = await api.store.sandboxes.get(id);
		await connectsWith();
		expect(await api.store.sandboxes.get(id)).toEqual(written);
	});

	it.each([
		{ as: "on a revoked host", with: { errorCause: "host_revoked", reason: HOST_REVOKED_REASON } },
		{ as: "on a host revoked before causes were kept", with: { reason: HOST_REVOKED_REASON } },
		{ as: "owed its delete", with: { reason: "Couldn't be deleted", deleteOwed: { at: 1, previousState: "running" } } },
		{
			as: "owed its delete since it went",
			with: {
				errorCause: "gone_from_host",
				reason: GONE_FROM_HOST_REASON,
				deleteOwed: { at: 1, previousState: "running" },
			},
		},
	] as const)("leaves one $as as it is, whether its host says it is gone or back", async ({ with: record }) => {
		const { api, hostId, id } = await setup();
		await api.store.sandboxes.update(id, (current) => ({
			...current,
			state: "error",
			errorCause: undefined,
			...record,
		}));
		const before = await api.store.sandboxes.get(id);
		const still = async () => true;
		await api.service.reportGone(hostId, id, { at: Date.now(), still });
		expect(await api.store.sandboxes.get(id)).toEqual(before);
		await api.service.reportBack(hostId, id, { still });
		expect(await api.store.sandboxes.get(id)).toEqual(before);
	});

	it("can only be deleted once its host is revoked, whatever is tried with it", async () => {
		const { root, hostId, connectsWith, id, now } = await setup();
		await connectsWith();
		await root.revokeHost(hostId);
		const revoked = { state: "error", reason: HOST_REVOKED_REASON, nextStep: "delete" };
		expect(await now()).toMatchObject(revoked);
		for (const attempt of [root.stopSandbox, root.resumeSandbox, root.startSandbox, root.stopSandbox]) {
			await attempt(id, { wait: true }).catch(() => undefined);
			expect(await now()).toMatchObject(revoked);
		}
	});

	it("is sent nothing for it through a router, which reads where it is itself, but is asked whether it has it", async () => {
		const { service, backend, host, failing, connectsWith, id, held } = await setup();
		const routed = createRoutedBackend({
			primary: backend,
			fallback: createStubBackend(),
			hostOf: async (sandboxId) => hostOfPlacement(await service.sandboxes.placement(sandboxId)),
			holdsSnapshot: () => true,
		});
		const run = { command: "env", env: ENV };
		failing.writes = 1;
		await connectsWith();
		const before = host.calls.length;
		for (const request of [run, { ...run, commandId: "cmd_1" }]) {
			await expect(routed.exec(id, request)).rejects.toThrow("no longer has it");
		}
		await expect(routed.updateEnv(id, ENV)).rejects.toThrow("no longer has it");
		await service.sandboxes.call(id, HostMethods.get).catch(() => undefined);
		expect(host.calls.slice(before).map(({ method }) => method)).toEqual([HostMethods.get]);

		await connectsWith(held);
		expect((await routed.exec(id, run)).exitCode).toBe(0);
		expect(JSON.stringify(host.calls.at(-1))).toContain(ENV.TOKEN);
	});

	it("isn't asked about a command it was running, which ends as one its host no longer knows", async () => {
		const { root, host, failing, connectsWith, id } = await setup(HOST_FEATURES.execControl);
		host.hold = (method) => (method === HostMethods.execGet ? new Promise<void>(() => undefined) : undefined);
		const { id: commandId } = await root.runCommand(id, { command: "sleep 60", detached: true });
		const polls = () => host.calls.filter(({ method }) => method === HostMethods.execGet).length;
		await vi.waitFor(() => expect(polls()).toBeGreaterThan(0));
		// What is running is said to run still, as that couldn't be recorded yet.
		failing.writes = 1;
		const before = polls();
		await connectsWith();
		await vi.waitFor(async () => expect((await root.getCommand(id, commandId)).state).not.toBe("running"));
		expect(polls()).toBe(before);
	});

	it("is sent nothing for it by a call that waited for the host to be back, and that is sent where it has it", async () => {
		const { service, hostId, host, connectsWith, id, held } = await setup();
		const { call } = service.sandboxes;
		for (const options of [{}, { hostId }]) {
			await connectsWith(held);
			for (const back of [[held], []]) {
				service.hub.disconnect(hostId, 1001, "gone");
				const before = host.calls.length;
				const waiting = call(id, HostMethods.env, { env: ENV }, options).then(
					() => "sent",
					(error: Error) => error.message,
				);
				await new Promise((resolve) => setTimeout(resolve, 20));
				await connectsWith(...back);
				expect(await waiting).toBe(back.length === 0 ? "The sandbox's host no longer has it" : "sent");
				expect(JSON.stringify(host.calls.slice(before)).includes(ENV.TOKEN)).toBe(back.length > 0);
			}
		}
	});

	it("isn't sent again what its link lost, once the host is back without it", async () => {
		const { service, hostId, host, connectsWith, id } = await setup();
		host.hold = (method) => (method === HostMethods.env ? new Promise<void>(() => undefined) : undefined);
		const sent = () => host.calls.filter(({ method }) => method === HostMethods.env).length;
		const lost = service.sandboxes.call(id, HostMethods.env, { env: ENV }).then(
			() => "sent",
			() => "failed",
		);
		await vi.waitFor(() => expect(sent()).toBe(1));
		service.hub.disconnect(hostId, 1001, "gone");
		await connectsWith();
		expect(await lost).toBe("failed");
		expect(sent()).toBe(1);
	});

	it("is said again by the later of two hellos, though the earlier one's report is still being told as it comes, and both fail", async () => {
		const { api, logged, connectsWith, beats, now } = await setup();
		const real = api.service.reportGone;
		const said: ((error?: Error) => void)[] = [];
		const reports = vi.spyOn(api.service, "reportGone").mockImplementation(
			() =>
				new Promise((resolve, reject) => {
					said.push((error) => (error === undefined ? resolve() : reject(error)));
				}),
		);
		const away = new Error("the store is away");
		const earlier = connectsWith();
		await vi.waitFor(() => expect(said).toHaveLength(1));
		// Welcomed though the earlier one's is still being told, which its own then follows.
		await connectsWith();
		expect(said).toHaveLength(1);
		said[0]?.(away);
		await earlier;
		await vi.waitFor(() => expect(said).toHaveLength(2));
		said[1]?.(away);
		await vi.waitFor(() => expect(logged.filter((line) => line.includes("couldn't report"))).toHaveLength(2));
		reports.mockImplementation(real);
		expect((await now()).state).toBe("running");
		beats();
		await vi.waitFor(async () => expect(await now()).toMatchObject({ state: "error", reason: GONE_FROM_HOST_REASON }));
	});

	it("stays gone where an earlier hello, that had it again, is only then written", async () => {
		const { root, hosts, host, hold, quiet, connectsWith, beats, id, stopped, given, now } = await setup();
		await connectsWith();
		const earlier = hold("updatePlacement");
		host.connect([stopped]);
		await earlier.entered;
		await connectsWith();
		earlier.open();
		await quiet();
		beats();
		await quiet();
		expect(await hosts.getPlacement(id)).toMatchObject({ state: "lost" });
		expect(await now()).toMatchObject({ state: "error", reason: GONE_FROM_HOST_REASON });
		expect(await given()).toBeUndefined();
		await connectsWith(stopped);
		expect((await root.resumeSandbox(id, { wait: true })).state).toBe("running");
	});

	it("is said again by the later of two hellos, though the earlier one is only then looked at", async () => {
		const { host, hold, quiet, failing, connectsWith, beats, now } = await setup();
		const earlier = hold("updateHost");
		host.connect([]);
		await earlier.entered;
		failing.writes = 1;
		await connectsWith();
		expect(failing.writes).toBe(0);
		earlier.open();
		await quiet();
		expect((await now()).state).toBe("running");
		beats();
		await vi.waitFor(async () => expect(await now()).toMatchObject({ state: "error", reason: GONE_FROM_HOST_REASON }));
	});
});
