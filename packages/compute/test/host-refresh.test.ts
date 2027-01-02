// Hosts' records brought up to date, and a store that fails part way through it.
import { expect, it } from "vitest";
import type { BackendHost } from "../src/backend.ts";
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

it("keeps newer host observations when overlapping account, single-host, full and shared refreshes finish out of order", async () => {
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
	await base.pools.put({ id: "pool_a", owner: "acc_a", name: "default", defaultAt: 1, sync: true, createdAt: 1 });
	await base.pools.put({ id: "pool_b", owner: "acc_b", name: "default", defaultAt: 1, createdAt: 1 });
	await base.pools.put({
		id: "pool_shared",
		owner: "operator",
		name: "default",
		defaultAt: 1,
		sync: true,
		createdAt: 1,
	});
	const seedHost = async (id: string, accountId: string | undefined, poolId: string) => {
		await base.hosts.put({
			id,
			name: id,
			state: "online",
			version: "1.0.0",
			tiers: ["microvm"],
			kvm: true,
			nestedVirtualisation: false,
			capacity: { vcpus: 4, memoryMb: 8192, diskGb: 100 },
			allocated: { sandboxes: 0, vcpus: 0, memoryMb: 0, diskGb: 0 },
			labels: {},
			...(accountId === undefined ? {} : { accountId }),
			poolId,
			joinedAt: 1,
			lastSeenAt: 1_000,
		});
	};
	await seedHost("host_a", "acc_a", "pool_a");
	await seedHost("host_b", "acc_b", "pool_b");
	await seedHost("host_shared", undefined, "pool_shared");

	let holdPoolOwner: string | undefined;
	let holdAllPools = false;
	let releaseHeldPool: (() => void) | undefined;
	let poolHit = () => {};
	const store: ComputeStore = {
		...base,
		pools: {
			...base.pools,
			list: async (filter, multi) => {
				const owner = filter?.owner ?? multi?.owner?.[0];
				if (
					(holdPoolOwner !== undefined && owner === holdPoolOwner) ||
					(holdAllPools && filter === undefined && multi === undefined)
				) {
					const held = new Promise<void>((resolve) => {
						releaseHeldPool = resolve;
					});
					poolHit();
					await held;
				}
				return base.pools.list(filter, multi);
			},
		},
	};

	const memoryReport = (availableMiB: number): NonNullable<BackendHost["memory"]> => ({
		mode: "used",
		state: "ok",
		totalMiB: 8192,
		reserveMiB: 512,
		capacityMiB: 7680,
		reservedMiB: 2048,
		committedMiB: 1024,
		guestUsedMiB: 512,
		residentMiB: 512,
		availableMiB,
		swapUsedMiB: 0,
		pressureSome: 0,
		pressureFull: 0,
		maxRatio: 2,
	});

	let currentHosts: BackendHost[] = [
		{
			...stubHost,
			id: "host_a",
			name: "host_a",
			accountId: "acc_a",
			poolId: "pool_a",
			connected: false,
			version: "1.0.0",
			lastSeenAt: 1_000,
			memory: memoryReport(1024),
			meshAddress: "10.0.0.1",
		},
		{
			...stubHost,
			id: "host_b",
			name: "host_b",
			accountId: "acc_b",
			poolId: "pool_b",
			connected: true,
			version: "1.0.0",
			lastSeenAt: 1_000,
		},
		{
			...stubHost,
			id: "host_shared",
			name: "host_shared",
			poolId: "pool_shared",
			connected: false,
			version: "1.0.0",
			lastSeenAt: 1_000,
		},
	];
	const refresh = createHostRefresh({
		store,
		backend: { ...stub, capabilities: async () => ({ ...(await stub.capabilities()), hosts: currentHosts }) },
		now: () => 2_000,
		work: { keepGoing: () => undefined },
		pools: { poolsOf: async (owner) => base.pools.list({ owner }) },
		templates: { markDirty: () => undefined },
	});

	// 1. Account refresh reads stale disconnected `host_a`, then pauses while `ensureHost` observes it reconnected.
	//    Meanwhile unrelated `acc_b` completes independently without blocking on `acc_a`.
	holdPoolOwner = "acc_a";
	const paused = new Promise<void>((resolve) => {
		poolHit = resolve;
	});
	const staleAccountPass = refresh.ensureAccountHosts("acc_a");
	await paused;

	// Disjoint account B does not block on account A.
	const bResult = await refresh.ensureAccountHosts("acc_b");
	expect(bResult.map((h) => h.id)).toEqual(["host_b"]);

	// Host A reconnects with newer version, heartbeat, memory and mesh; single-host refresh publishes it first.
	holdPoolOwner = undefined;
	currentHosts = currentHosts.map((h) =>
		h.id === "host_a"
			? {
					...h,
					connected: true,
					version: "2.0.0",
					lastSeenAt: 2_500,
					memory: memoryReport(6000),
					meshAddress: "10.0.0.2",
				}
			: h,
	);
	const freshSingle = await refresh.ensureHost("host_a");
	expect(freshSingle).toMatchObject({ state: "online", version: "2.0.0", lastSeenAt: 2_500 });

	// Release the older account pass: it must not regress the stored record or transient caches.
	releaseHeldPool?.();
	const staleResolved = await staleAccountPass;
	expect(staleResolved.find((h) => h.id === "host_a")).toMatchObject({
		state: "online",
		version: "2.0.0",
		lastSeenAt: 2_500,
	});
	expect(await base.hosts.get("host_a")).toMatchObject({ state: "online", version: "2.0.0", lastSeenAt: 2_500 });
	expect(refresh.hostMemoryOf("host_a").memory?.availableMiB).toBe(6000);
	expect(refresh.hostMeshAddress.get("host_a")).toBe("10.0.0.2");

	// 2. Overlapping `includeShared` account refreshes and full refresh coordinate on shared hosts too.
	holdPoolOwner = "acc_a";
	const pausedShared = new Promise<void>((resolve) => {
		poolHit = resolve;
	});
	const staleSharedPass = refresh.ensureAccountHosts("acc_a", { includeShared: true });
	await pausedShared;

	holdPoolOwner = undefined;
	currentHosts = currentHosts.map((h) =>
		h.id === "host_shared"
			? { ...h, connected: true, version: "3.0.0", lastSeenAt: 3_000, meshAddress: "10.0.1.9" }
			: h,
	);
	// Concurrent admin drain on host_shared must also be preserved when the newer pass writes.
	await base.hosts.update("host_shared", (cur) => ({ ...cur, state: "draining", drainedAt: 2_900 }));
	const freshSharedPass = await refresh.ensureAccountHosts("acc_b", { includeShared: true });
	expect(freshSharedPass.find((h) => h.id === "host_shared")).toMatchObject({
		state: "draining",
		version: "3.0.0",
		lastSeenAt: 3_000,
	});

	releaseHeldPool?.();
	await staleSharedPass;
	expect(await base.hosts.get("host_shared")).toMatchObject({
		state: "draining",
		version: "3.0.0",
		lastSeenAt: 3_000,
	});
	expect(refresh.hostMeshAddress.get("host_shared")).toBe("10.0.1.9");

	// 3. Full refresh (`ensureHosts`) delayed behind a newer account refresh does not overwrite or clear caches.
	holdAllPools = true;
	const pausedFull = new Promise<void>((resolve) => {
		poolHit = resolve;
	});
	const staleFullPass = refresh.ensureHosts();
	await pausedFull;

	holdAllPools = false;
	currentHosts = currentHosts.map((h) =>
		h.id === "host_a"
			? {
					...h,
					connected: true,
					version: "4.0.0",
					lastSeenAt: 4_000,
					memory: memoryReport(7500),
					meshAddress: "10.0.0.4",
				}
			: h,
	);
	await refresh.ensureAccountHosts("acc_a");
	releaseHeldPool?.();
	const fullResolved = await staleFullPass;
	expect(fullResolved.find((h) => h.id === "host_a")).toMatchObject({
		state: "online",
		version: "4.0.0",
		lastSeenAt: 4_000,
	});
	expect(await base.hosts.get("host_a")).toMatchObject({ state: "online", version: "4.0.0", lastSeenAt: 4_000 });
	expect(refresh.hostMemoryOf("host_a").memory?.availableMiB).toBe(7500);
	expect(refresh.hostMeshAddress.get("host_a")).toBe("10.0.0.4");
});
