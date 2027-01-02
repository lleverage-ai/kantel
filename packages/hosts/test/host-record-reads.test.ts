// How often one call to a host reads that host's record: once for all its checks, and again only where what was read may
// have changed meanwhile.
import type { SqlDriver } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBackendCalls } from "../src/backend-calls.ts";
import { createBackendPlacements } from "../src/backend-placements.ts";
import { HOST_FEATURES, type HostEgress, type HostGitSigning } from "../src/protocol.ts";
import { createHostsService } from "../src/service.ts";
import { createSqlHostStore, migrateHosts } from "../src/store.ts";
import { FakeHost, facts } from "./fake-host.ts";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

const EGRESS: HostEgress = {
	upstream: "https://proxy.test",
	headers: { "x-account-secret": "s3cret" },
	attributionKey: "key",
	grants: [{ action: "allow", host: "example.com", rule: "allow example.com" }],
};
const SIGNING: HostGitSigning = { format: "ssh", keyId: "k", fingerprint: "f", publicKey: "p", version: 1 };

const SIZES = [
	{ name: "default", vcpus: 2, memoryMiB: 2048, diskGiB: 20 },
	{ name: "large", vcpus: 8, memoryMiB: 8192, diskGiB: 40 },
];

/** A gateway over SQL with a sandbox, `sbx-a`, on its one host; `counted` counts a call's reads of a host's record. */
async function setup() {
	const features = Object.values(HOST_FEATURES);
	const database = await nodeSqliteDatabase.open();
	closers.push(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
		await database.close();
	});
	await migrateHosts(database.driver);
	const reads: string[] = [];
	const driver: SqlDriver = {
		...database.driver,
		query: (sql, params) => {
			if (/^\s*SELECT data FROM compute_hosts WHERE id/.test(sql)) reads.push(sql);
			return database.driver.query(sql, params);
		},
	};
	const service = createHostsService({ store: createSqlHostStore(driver), publicUrl: "https://kantel.test" });
	closers.push(() => service.close());
	const { token } = await service.createJoinToken({ name: "box" });
	const { hostId } = await service.register({ token, facts: facts({}, features) });
	const host = new FakeHost(service, hostId, features);
	host.moreFacts = { sizes: SIZES };
	host.connect();
	await vi.waitFor(() => expect(host.welcomed()).toBe(true));
	await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-a" });
	const counted = async (call: () => Promise<unknown>) => {
		await new Promise((resolve) => setTimeout(resolve, 20));
		reads.length = 0;
		await call();
		return reads.length;
	};
	return { service, host, hostId, counted };
}

describe("a call to a host", () => {
	// Before: 5, 5 and 3 for a boot and an egress with upstream credentials, 4 for such a fork, and 1 for any call whose
	// answer says the sandbox's state.
	it("reads its host's record once for all its checks, and not where it needs none of it", async () => {
		const { service, counted } = await setup();
		const all = { egress: EGRESS, gitSigning: SIGNING };
		const counts: { [call: string]: number } = {};
		for (const [method, params] of [
			["sandbox.resume", all],
			["sandbox.start", all],
			["sandbox.egress", { egress: EGRESS }],
			["sandbox.get", {}],
			["sandbox.stop", {}],
		] as const) {
			counts[method] = await counted(() => service.sandboxes.call("sbx-a", method, params));
		}
		// Placed by the hosts as listed, and sent by what its host said on the link it goes over.
		counts.create = await counted(() =>
			service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-b", egress: EGRESS, gitSigning: SIGNING }),
		);
		counts.fork = await counted(() =>
			service.sandboxes.fork("sbx-b", { newId: "sbx-c", egress: EGRESS, gitSigning: SIGNING }),
		);
		expect(counts).toEqual({
			"sandbox.resume": 1,
			"sandbox.start": 1,
			"sandbox.egress": 1,
			"sandbox.get": 0,
			"sandbox.stop": 0,
			create: 0,
			fork: 1,
		});
	});

	it("reads it after a call whose answer names another size than the one placed", async () => {
		const { service, host, counted } = await setup();
		host.answer = (method) => (method === "sandbox.get" ? { id: "sbx-a", state: "running", size: "large" } : undefined);
		expect(await counted(() => service.sandboxes.call("sbx-a", "sandbox.get"))).toBe(1);
		expect(await service.sandboxes.placement("sbx-a")).toMatchObject({ size: "large", vcpus: 8, memoryMiB: 8192 });
	});

	// What a host is sent of its upstream's credentials is by what it says it can do, which its next version may not.
	it.each(["before the call is sent", "under the call"])(
		"is sent what its host can take as it is once back, its link dropped %s",
		async (when) => {
			const { service, host, hostId } = await setup();
			const older = new FakeHost(service, hostId, [HOST_FEATURES.egressPolicy, HOST_FEATURES.operations]);
			for (const [id, sandbox] of host.sandboxes) older.sandboxes.set(id, sandbox);
			const comesBack = () => {
				host.connection.closed(1006, "gone");
				setTimeout(() => older.connect(), 30);
			};
			if (when === "under the call") {
				host.hold = (method) => {
					if (method !== "sandbox.egress") return undefined;
					comesBack();
					return new Promise(() => undefined);
				};
			} else comesBack();
			await service.sandboxes.call("sbx-a", "sandbox.egress", { egress: EGRESS, revision: 2 });
			expect(older.calls.find(({ method }) => method === "sandbox.egress")?.params.egress).toMatchObject({
				headers: EGRESS.headers,
				attributionKey: EGRESS.attributionKey,
			});
		},
	);
});

describe("what backend calls read of a host's features", () => {
	it("uses the connected host's hello in memory, updates on reconnect, and falls back when absent", async () => {
		const { service, host, hostId, counted } = await setup();
		const calls = createBackendCalls({ hosts: service });
		const placements = createBackendPlacements({ hosts: service });

		// Connected host: 0 SQL reads of `compute_hosts`.
		let features: readonly string[] = [];
		expect(
			await counted(async () => {
				features = await calls.featuresOf(hostId);
			}),
		).toBe(0);
		expect(features).toContain(HOST_FEATURES.execControl);

		// Placement with known nesting and stamped health also skips `compute_hosts` when connected.
		const placement = await service.sandboxes.placement("sbx-a");
		let placedMachineAt: number | undefined;
		expect(
			await counted(async () => {
				const placed = await placements.placed(
					"sbx-a",
					{ id: "sbx-a", tier: "microvm", size: "default", state: "running", createdAt: 1, healthAt: 123_456 },
					hostId,
					{ placement, nestedVirtualisation: true },
				);
				placedMachineAt = placed.machineAt;
			}),
		).toBe(0);
		expect(placedMachineAt).toBe(123_456);

		// Disconnected (or held by another replica): falls back to the stored host record.
		host.connection.closed(1006, "gone");
		await vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(false));
		expect(
			await counted(async () => {
				features = await calls.featuresOf(hostId);
			}),
		).toBe(1);
		expect(features).toContain(HOST_FEATURES.execControl);

		// Reconnecting with a different feature set updates what `featuresOf` and `placed` see with 0 SQL reads.
		const reduced = [HOST_FEATURES.operations];
		const newer = new FakeHost(service, hostId, reduced);
		newer.connect();
		await vi.waitFor(() => expect(newer.welcomed()).toBe(true));
		expect(
			await counted(async () => {
				features = await calls.featuresOf(hostId);
			}),
		).toBe(0);
		expect(features).toEqual(reduced);

		expect(
			await counted(async () => {
				const placed = await placements.placed(
					"sbx-a",
					{ id: "sbx-a", tier: "microvm", size: "default", state: "running", createdAt: 1, healthAt: 123_456 },
					hostId,
					{ placement, nestedVirtualisation: true },
				);
				placedMachineAt = placed.machineAt;
			}),
		).toBe(0);
		expect(placedMachineAt).toBeUndefined();
	});
});
