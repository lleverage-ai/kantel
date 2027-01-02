// Hosts' records brought up to date, and a store that fails part way through it.
import { expect, it } from "vitest";
import { createHostRefresh } from "../src/hosts/host-refresh.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

it("answers a write that fails as other reads go on, and leaves no failure nobody handles", async () => {
	const base = createMemoryStore();
	const stub = createStubBackend();
	const [stubHost] = (await stub.capabilities()).hosts;
	if (stubHost === undefined) throw new Error("no stub host");
	let connected = true;
	const hosts = () =>
		["host_a", "host_b"].slice(0, connected ? 1 : 2).map((id) => ({ ...stubHost, id, name: id, connected }));
	const store: ComputeStore = {
		...base,
		hosts: {
			...base.hosts,
			update: async (...args) => {
				if (!connected) throw new Error("the store is away");
				return base.hosts.update(...args);
			},
		},
		joinTokens: {
			...base.joinTokens,
			list: async (...args) => {
				// The second host's enrolment is read after the first's write has failed.
				await new Promise((resolve) => setTimeout(resolve, 20));
				return base.joinTokens.list(...args);
			},
		},
	};
	const refresh = createHostRefresh({
		store,
		backend: { ...stub, capabilities: async () => ({ ...(await stub.capabilities()), hosts: hosts() }) },
		now: () => 1_000,
		work: { keepGoing: () => undefined },
		pools: { poolsOf: async () => [] },
		templates: { markDirty: () => undefined },
	});
	await refresh.ensureHosts();
	const unhandled: unknown[] = [];
	const note = (error: unknown) => unhandled.push(error);
	process.on("unhandledRejection", note);
	try {
		connected = false;
		await expect(refresh.ensureHosts()).rejects.toThrow("the store is away");
		await new Promise((resolve) => setTimeout(resolve, 20));
	} finally {
		process.off("unhandledRejection", note);
	}
	expect(unhandled).toEqual([]);
});

it("batches unseen host enrolment lookups and isolates account host reads from unrelated joining fleets", async () => {
	const base = createMemoryStore();
	const stub = createStubBackend();
	const [stubHost] = (await stub.capabilities()).hosts;
	if (stubHost === undefined) throw new Error("no stub host");
	for (const accountId of ["acc_a", "acc_b"]) {
		await base.accounts.put({
			id: accountId,
			kind: "organisation",
			name: accountId,
			defaultVisibility: "organisation",
			createdAt: 1,
		});
	}
	for (let i = 0; i < 6; i++) {
		await base.joinTokens.put({
			id: `enr_${i}`,
			tokenHash: `hash_${i}`,
			labels: {},
			accountId: "acc_a",
			hostId: `host_a_${i}`,
			usedAt: 1,
			expiresAt: 10_000,
			createdAt: 1,
		});
	}
	await base.hosts.put({
		id: "host_b_0",
		name: "host_b_0",
		state: "online",
		tiers: ["microvm"],
		kvm: true,
		nestedVirtualisation: false,
		capacity: { vcpus: 4, memoryMb: 8192, diskGb: 100 },
		allocated: { sandboxes: 0, vcpus: 0, memoryMb: 0, diskGb: 0 },
		labels: {},
		accountId: "acc_b",
		poolId: "pool_b",
		joinedAt: 1,
		lastSeenAt: 1_000,
	});
	await base.pools.put({ id: "pool_b", owner: "acc_b", name: "default", defaultAt: 1, createdAt: 1 });

	let joinTokenListCalls = 0;
	let hostInserts = 0;
	const store: ComputeStore = {
		...base,
		joinTokens: {
			...base.joinTokens,
			list: async (...args) => {
				joinTokenListCalls++;
				return base.joinTokens.list(...args);
			},
		},
		hosts: {
			...base.hosts,
			insert: async (record) => {
				hostInserts++;
				return base.hosts.insert(record);
			},
		},
	};
	const allHosts = [
		{ ...stubHost, id: "host_b_0", name: "host_b_0", accountId: "acc_b", poolId: "pool_b", connected: true },
		...Array.from({ length: 6 }, (_, i) => ({
			...stubHost,
			id: `host_a_${i}`,
			name: `host_a_${i}`,
			accountId: "acc_a",
			connected: true,
		})),
	];
	const refresh = createHostRefresh({
		store,
		backend: { ...stub, capabilities: async () => ({ ...(await stub.capabilities()), hosts: allHosts }) },
		now: () => 1_000,
		work: { keepGoing: () => undefined },
		pools: {
			poolsOf: async (owner) => {
				const existing = await base.pools.list({ owner });
				if (existing.length > 0) return existing;
				const made = { id: `pool_${owner}`, owner, name: "default", defaultAt: 1, createdAt: 1 };
				await base.pools.put(made);
				return [made];
			},
		},
		templates: { markDirty: () => undefined },
	});

	// Account B reads its own hosts without querying joinTokens or inserting Account A's 6 unseen hosts.
	const bHosts = await refresh.ensureAccountHosts("acc_b");
	expect(bHosts.map((host) => host.id)).toEqual(["host_b_0"]);
	expect(joinTokenListCalls).toBe(0);
	expect(hostInserts).toBe(0);

	// Single-host refresh reconciles only that host without touching Account A's unseen hosts.
	const single = await refresh.ensureHost("host_b_0");
	expect(single?.id).toBe("host_b_0");
	expect(joinTokenListCalls).toBe(0);
	expect(hostInserts).toBe(0);

	// Deployment-wide refresh batches all 6 unseen hosts' join-token lookups into one store query.
	const full = await refresh.ensureHosts();
	expect(full).toHaveLength(7);
	expect(joinTokenListCalls).toBe(1);
	expect(hostInserts).toBe(6);
	expect(full.find((host) => host.id === "host_a_3")?.joinTokenId).toBe("enr_3");
});
