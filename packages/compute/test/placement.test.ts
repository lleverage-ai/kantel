/** Why a sandbox couldn't be placed. */
import { describe, expect, it, vi } from "vitest";
import type { BackendCapabilities, SandboxBackend } from "../src/backend.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";

describe("placement reasons", () => {
	/** The stub, its hosts as `hosts` says (the stub's own one, as it reports it, by default). */
	function placing(
		hosts: (own: BackendCapabilities) => BackendCapabilities = (own) => own,
		types?: Parameters<typeof createStubBackend>[0],
	): SandboxBackend {
		const stub = createStubBackend(types);
		return { ...stub, capabilities: async () => hosts(await stub.capabilities()) };
	}
	const reasonOf = async (call: Promise<unknown>) => {
		const error = await failure(call);
		return { status: error.status, code: error.code, reason: error.reason, details: error.details };
	};

	it("says no_host when no host is connected, and no_host_for_type when none runs the type", async () => {
		const { tom } = setup(placing(() => ({ types: [], sizes: [], hosts: [] })));
		expect(await reasonOf(tom.createSandbox({ type: "microvm" }))).toEqual({
			status: 503,
			code: "unavailable",
			reason: "no_host",
			details: { reason: "no_host" },
		});
		const isolates = setup(placing(undefined, { types: ["isolate"] }));
		expect(await reasonOf(isolates.tom.createSandbox({ type: "microvm" }))).toMatchObject({
			status: 503,
			code: "unavailable",
			reason: "no_host_for_type",
		});
		// The host is there, but offline.
		const offline = setup(
			placing((own) => ({ ...own, hosts: own.hosts.map((host) => ({ ...host, connected: false })) })),
		);
		expect(await reasonOf(offline.tom.createSandbox({ type: "microvm" }))).toMatchObject({
			status: 503,
			reason: "no_host",
		});
	});

	it("says no_host_with_labels and no_host_offers_size, the codes as before", async () => {
		const { tom } = setup(placing((own) => ({ ...own, sizes: own.sizes.filter((size) => size.name !== "xlarge") })));
		expect(await reasonOf(tom.createSandbox({ hostLabels: { zone: "ams" } }))).toMatchObject({
			status: 503,
			code: "unavailable",
			reason: "no_host_with_labels",
		});
		expect(await reasonOf(tom.createSandbox({ type: "microvm", size: "xlarge" }))).toMatchObject({
			status: 501,
			code: "not_supported",
			reason: "no_host_offers_size",
		});
	});

	it("says account_limit when the account runs as many sandboxes as it may", async () => {
		const { tom } = setup(placing(), { limits: { concurrentSandboxes: 1 } });
		await tom.createSandbox({ wait: true });
		expect(await reasonOf(tom.createSandbox({}))).toMatchObject({
			status: 429,
			code: "exhausted",
			reason: "account_limit",
		});
	});

	it("says host_unavailable when a stopped sandbox's host can't take it back", async () => {
		let hostUp = true;
		let otherHost = false;
		const backend = placing((own) => {
			const [stub] = own.hosts;
			if (stub === undefined) throw new Error("The stub has a host");
			return {
				...own,
				hosts: [
					{ ...stub, connected: hostUp },
					...(otherHost ? [{ ...stub, id: "host_other", name: "other", connected: true }] : []),
				],
			};
		});
		const { tom } = setup(backend);
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.stopSandbox(sandbox.id, { wait: true });
		hostUp = false;
		// No host at all: the start is refused, naming its own host as the trouble.
		expect(await reasonOf(tom.startSandbox(sandbox.id, { wait: true }))).toMatchObject({
			status: 503,
			code: "unavailable",
			reason: "host_unavailable",
		});
		// So are a fork of it and a sandbox made from its snapshot, bound to that host as it is, whatever the fleet has.
		expect(await reasonOf(tom.forkSandbox(sandbox.id, {}))).toMatchObject({
			status: 503,
			code: "unavailable",
			reason: "host_unavailable",
		});
		const snapshotId = (await tom.getSandbox(sandbox.id)).latestSnapshotId;
		expect(snapshotId).toBeDefined();
		expect(await reasonOf(tom.createSandbox({ type: "microvm", from: snapshotId }))).toMatchObject({
			status: 503,
			code: "unavailable",
			reason: "host_unavailable",
		});
		// Another host is up, but its disk is on its own: its boot fails, and the sandbox says why.
		otherHost = true;
		const started = await tom.startSandbox(sandbox.id, { wait: true });
		expect(started).toMatchObject({ state: "error", placementReason: "host_unavailable" });
		// Back on its host, it starts, and the reason goes with the error.
		hostUp = true;
		const again = await tom.startSandbox(sandbox.id, { wait: true });
		expect(again.state).toBe("running");
		expect(again.placementReason).toBeUndefined();
	});

	it("strands nothing where shared hosts come to be asked to confine their VMs, and says which are left out", async () => {
		const planMove = vi.fn<NonNullable<SandboxBackend["planMove"]>>(async () => []);
		const backend: SandboxBackend = {
			...placing((own) => ({
				...own,
				hosts: own.hosts.flatMap((stub) => [
					{ ...stub, vmsConfined: false },
					{ ...stub, id: "host_not", name: "not", vmsConfined: false },
					{ ...stub, id: "host_silent", name: "silent", vmsConfined: undefined },
					{ ...stub, id: "host_confined", name: "confined", vmsConfined: true },
				]),
			})),
			move: async () => {
				throw new Error("nothing moves here");
			},
			planMove,
		};
		const store = createMemoryStore();
		const before = setup(backend, { store });
		const sandbox = await before.tom.createSandbox({ type: "microvm", wait: true });
		expect((await before.root.listHosts()).items.some((host) => host.refusesNewMicrovms)).toBe(false);

		const { tom, root } = setup(backend, { store, requireConfinedVms: true });
		const leftOut = (await root.listHosts()).items.filter((host) => host.refusesNewMicrovms).map((host) => host.id);
		expect(leftOut.sort()).toEqual([STUB_HOST_ID, "host_not", "host_silent"].sort());
		// It runs on, and forks, stops and starts where it is; it moves only to a host that confines its VMs.
		expect((await tom.forkSandbox(sandbox.id, { wait: true })).items[0]?.state).toBe("running");
		await tom.planSandboxMove(sandbox.id);
		expect(planMove.mock.lastCall?.[1].eligibleHosts).toEqual(["host_confined"]);
		await tom.stopSandbox(sandbox.id, { wait: true });
		expect((await tom.startSandbox(sandbox.id, { wait: true })).state).toBe("running");
	});

	it("names a refusal for the type by the hosts the caller may use, and a snapshot's by its host", async () => {
		let microvmHost = true;
		let isolatesUp = true;
		const backend = placing((own) => {
			const [stub] = own.hosts;
			if (stub === undefined) throw new Error("The stub has a host");
			const isolates = {
				...stub,
				id: "host_isolates",
				name: "isolates",
				tiers: ["isolate" as const],
				connected: isolatesUp,
			};
			return {
				...own,
				types: microvmHost ? ["isolate", "microvm"] : ["isolate"],
				hosts: microvmHost ? [stub, isolates] : [isolates],
			};
		});
		const { tom } = setup(backend);
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.stopSandbox(sandbox.id, { wait: true });
		const from = (await tom.getSandbox(sandbox.id)).latestSnapshotId;
		// The microVM host is gone (revoked, say): only an isolate host is left.
		microvmHost = false;
		expect(await reasonOf(tom.createSandbox({ type: "microvm", from }))).toMatchObject({
			status: 503,
			code: "unavailable",
			reason: "host_unavailable",
		});
		expect(await reasonOf(tom.createSandbox({ type: "microvm" }))).toMatchObject({
			status: 503,
			reason: "no_host_for_type",
		});
		// And with that one offline too, none is connected at all.
		isolatesUp = false;
		expect(await reasonOf(tom.createSandbox({ type: "microvm" }))).toMatchObject({ status: 503, reason: "no_host" });
	});

	it("carries no reason on other errors", async () => {
		const { tom } = setup();
		const error = await failure(tom.getSandbox("sbx_missing"));
		expect([error.code, error.reason, error.details]).toEqual(["not_found", undefined, undefined]);
	});
});
