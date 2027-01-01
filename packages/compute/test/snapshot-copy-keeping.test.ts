/** Saved snapshots' copies kept by several gateways over one store: what each reads, and what an account's allowance lets through. */
import { KantelError } from "@kantel/contracts";
import type { SqlDriver, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase, pgliteDatabase, type TestDatabaseKind, testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendDiskSync } from "../src/backend.ts";
import { createDiskFetches } from "../src/disks/disk-fetches.ts";
import { createDiskHolderRecords } from "../src/disks/disk-holder-records.ts";
import type { DiskHolders } from "../src/disks/disk-holders.ts";
import type { DiskKind } from "../src/disks/grants.ts";
import { STICKY_REPORT_GRACE_MS } from "../src/disks/sticky-disk-sweep.ts";
import { createSnapshotCopyKeeping, SAVE_REPORTED_MS } from "../src/snapshots/snapshot-copy-keeping.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import {
	type ComputeStore,
	createMemoryStore,
	diskHolderId,
	type StoredAccount,
	type StoredDiskHolder,
	type StoredHost,
	type StoredSnapshot,
} from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { createGatewayWork, type GatewayWork } from "../src/work.ts";
import { whole } from "./whole.ts";

const GB = 1024 ** 3;
const DIGEST = `sha256:${"1".repeat(64)}`;
const EVERY_MS = 5 * 60_000;

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closing.splice(0)) await close();
});
async function opened(kind: TestDatabaseKind, wrap: (driver: SqlDriver) => SqlDriver = (driver) => driver) {
	const database = await kind.open();
	closing.push(() => database.close());
	await migrateComputeStore(database.driver);
	return { driver: database.driver, store: createSqlComputeStore(wrap(database.driver)) };
}

const hostRecord = (id: string, savedSnapshotBytesLimit?: number) =>
	({
		id,
		state: "online",
		poolId: "pool_1",
		arch: "x86_64",
		...(savedSnapshotBytesLimit === undefined ? {} : { savedSnapshotBytesLimit }),
	}) as StoredHost;

/**
 * A gateway over `store`, whose clock is `clock`, recording the copies it asks hosts for in `fetches`, each of which
 * answers once `answered` has.
 */
function gateway(
	store: ComputeStore,
	hosts: readonly StoredHost[],
	clock: { at: number },
	fetches: string[] = [],
	answered: () => Promise<void> = async () => {},
	work: Pick<GatewayWork, "closed" | "keepGoing" | "pauseUnlessClosed"> = createGatewayWork(),
) {
	const stub = createStubBackend();
	return createSnapshotCopyKeeping({
		store,
		backend: {
			...stub,
			capabilities: async () => {
				const known = await stub.capabilities();
				const [host] = known.hosts;
				if (host === undefined) throw new Error("the stub has no host");
				const features = ["disk-sync", "snapshot-sync"];
				return { ...known, hosts: hosts.map(({ id }) => ({ ...host, id, features, freeDiskGb: 900 })) };
			},
			diskSync: whole<BackendDiskSync>({
				fetch: async (hostId, { objectId }) => {
					fetches.push(`${hostId} ${objectId}`);
					await answered();
				},
			}),
		},
		now: () => clock.at,
		work,
		hosts: {
			ensureHosts: async () => [...hosts],
			hostMeshAddress: new Map(hosts.map(({ id }, at) => [id, `fd00::${at + 1}`])),
		},
		diskHolders: whole<DiskHolders>({
			...createDiskHolderRecords({
				store,
				now: () => clock.at,
				hosts: async () => hosts,
				reportGraceMs: 1,
				forgetHost: () => undefined,
			}),
			syncsSnapshots: true,
			locate: async () => ({ holders: [{ hostId: "host_a", address: "fd00::1" }], mapDigest: DIGEST, grant: "grant" }),
		}),
		hostOfSnapshot: async ({ hostId }) => hostId,
		holdsMemory: async () => false,
	});
}

/** A saved snapshot of 3 GB taken on host_a, its disk and memory held there and on each of `copies`. */
async function save(store: ComputeStore, at: number, copies: readonly string[] = []): Promise<string> {
	const ref = `ssnap_${String(at).padStart(32, "0")}`;
	await store.snapshots.put({
		id: `snap_${at}`,
		accountId: "acc_1",
		sandboxId: `sbx_${at}`,
		sandboxType: "microvm",
		kind: "saved",
		state: "ready",
		name: `saved-${at}`,
		description: "A sandbox with its tools installed",
		labels: { team: "a", purpose: "base" },
		memory: false,
		ref,
		poolId: "pool_1",
		hostId: "host_a",
		createdAt: at,
		sizeBytes: GB,
		fullSizeBytes: 3 * GB,
	} satisfies StoredSnapshot);
	for (const hostId of ["host_a", ...copies]) {
		for (const version of ["disk", "memory"]) {
			const id = diskHolderId("snapshot", ref, version, hostId);
			const holder = { id, kind: "snapshot", objectId: ref, version, hostId, state: "held", since: 1 } as const;
			await store.diskHolders.put({ ...holder, mapDigest: DIGEST, ref } satisfies StoredDiskHolder);
		}
	}
	return ref;
}
const putAccount = (store: ComputeStore, more: Partial<StoredAccount> = {}) =>
	store.accounts.put({ id: "acc_1", kind: "personal", name: "Tom", createdAt: 1, ...more } as StoredAccount);

/** Holds the first `count` who come until all have. */
function meeting(count: number): (() => Promise<void>) & { came(): number } {
	let open = () => {};
	const all = new Promise<void>((resolve) => {
		open = resolve;
	});
	let came = 0;
	const meet = () => {
		if (++came >= count) open();
		return all;
	};
	return Object.assign(meet, { came: () => came });
}

const STORES: readonly { readonly name: string; readonly make: () => Promise<ComputeStore> }[] = [
	{ name: "in memory", make: async () => createMemoryStore() },
	...testDatabaseKinds().map((kind) => ({ name: `in ${kind.name}`, make: async () => (await opened(kind)).store })),
];
const timeout = pgliteDatabase.testTimeoutMs ?? 30_000;

describe.each(STORES)("copies claimed by two gateways at once, stored $name", { timeout }, ({ make }) => {
	it.each([
		["once both have picked the host", "snapshots"],
		["once both are recorded there", "diskHolders"],
	] as const)("go no further than the account's allowance on a host: %s", async (_, written) => {
		const store = await make();
		await putAccount(store);
		const clock = { at: Date.UTC(2027, 0, 1) };
		// host_b lets the account keep 5 GB: room for a copy of one, not of both.
		const hosts = [hostRecord("host_a"), hostRecord("host_b", 5 * GB)];
		const refs = [await save(store, 1), await save(store, 2)];
		const fetches: string[] = [];
		const met = meeting(2);
		const meetingStore: ComputeStore =
			written === "snapshots"
				? {
						...store,
						snapshots: {
							...store.snapshots,
							update: async (...args) => {
								await met();
								return store.snapshots.update(...args);
							},
						},
					}
				: {
						...store,
						diskHolders: {
							...store.diskHolders,
							insert: async (holder) => {
								const inserted = await store.diskHolders.insert(holder);
								await met();
								return inserted;
							},
						},
					};
		await Promise.all(refs.map((ref) => gateway(meetingStore, hosts, clock, fetches).keepCopiesOf([ref])));
		expect(met.came()).toBeGreaterThanOrEqual(2);
		expect(fetches.length).toBeLessThanOrEqual(1);
		// What isn't asked for isn't counted, nor is its host passed over: a later pass asks for as many as there is room for.
		const recorded = async () =>
			(await store.diskHolders.list({ hostId: "host_b" })).map(({ hostId, objectId }) => `${hostId} ${objectId}`);
		expect(await recorded()).toEqual(fetches);
		clock.at += EVERY_MS;
		await gateway(store, hosts, clock, fetches).keepEverySnapshotsCopies();
		expect(fetches).toHaveLength(1);
		expect(await recorded()).toEqual(fetches);
	});

	it("are asked for together, none waiting for another's host to answer", async () => {
		const store = await make();
		await putAccount(store);
		const hosts = [hostRecord("host_a"), hostRecord("host_b")];
		const refs = [await save(store, 1), await save(store, 2), await save(store, 3)];
		const fetches: string[] = [];
		// Each answers only once all three have been asked.
		await gateway(store, hosts, { at: Date.UTC(2027, 0, 1) }, fetches, meeting(3)).keepCopiesOf(refs);
		expect(fetches.sort()).toEqual(refs.map((ref) => `host_b ${ref}`));
	});

	it("aren't asked for once the host's reports have let them go, and another has the room", async () => {
		const store = await make();
		await putAccount(store);
		const clock = { at: Date.UTC(2027, 0, 1) };
		const hosts = [hostRecord("host_a"), hostRecord("host_b", 5 * GB)];
		const [slow, other] = [await save(store, 1), await save(store, 2)];
		const fetches: string[] = [];
		const reports = createDiskFetches({
			store,
			reportGraceMs: STICKY_REPORT_GRACE_MS,
			synced: (kind): kind is DiskKind => kind === "snapshot",
			savedSnapshot: async () => undefined,
		});
		let counts = 0;
		const slowly: ComputeStore = {
			...store,
			async countedSnapshotsOf(accountId) {
				const counted = await store.countedSnapshotsOf(accountId);
				// Counted again after the claim, it is held up until host_b has reported, without the fetch it isn't told of.
				if (++counts === 2) {
					clock.at += STICKY_REPORT_GRACE_MS + 1;
					const current = await store.diskHolders.list({ hostId: "host_b" });
					const changes = { hold: [], release: [] as StoredDiskHolder[] };
					await reports.fetching("host_b", clock.at, [], current, changes, async () => hosts[1]);
					expect(changes.release.map(({ objectId }) => objectId)).toEqual([slow]);
					for (const { id } of changes.release) await store.diskHolders.delete(id);
					await gateway(store, hosts, clock, fetches).keepCopiesOf([other]);
				}
				return counted;
			},
		};
		await gateway(slowly, hosts, clock, fetches).keepCopiesOf([slow]);
		expect(counts).toBe(2);
		expect(fetches).toEqual([`host_b ${other}`]);
		const recorded = await store.diskHolders.list({ hostId: "host_b" });
		expect(recorded.map(({ objectId }) => objectId)).toEqual([other]);
		expect((await store.snapshots.get("snap_1"))?.copying).toBeUndefined();
	});

	it.each([
		["fetching it since it was asked before", "fetching"],
		["holding it by then", "held"],
	] as const)("leave a host as it was where they come too late to be asked for: %s", async (_, state) => {
		const store = await make();
		await putAccount(store);
		const clock = { at: Date.UTC(2027, 0, 1) };
		const hosts = [hostRecord("host_a"), hostRecord("host_b", 5 * GB)];
		const [slow, other] = [await save(store, 1), await save(store, 2)];
		// Asked four hours ago, long enough to be asked again.
		const copying = { hostId: "host_b", at: clock.at - 4 * 3_600_000 };
		await store.snapshots.update("snap_1", (snapshot) => ({ ...snapshot, copying }));
		const id = diskHolderId("snapshot", slow, "disk", "host_b");
		const asked: StoredDiskHolder = {
			...{ id, kind: "snapshot", objectId: slow, version: "disk", hostId: "host_b", ref: slow },
			...{ state: "fetching", since: copying.at },
		};
		await store.diskHolders.put(asked);
		const held: StoredDiskHolder = { ...asked, state: "held", since: clock.at, mapDigest: DIGEST };
		const fetches: string[] = [];
		let counts = 0;
		const slowly: ComputeStore = {
			...store,
			async countedSnapshotsOf(accountId) {
				const counted = await store.countedSnapshotsOf(accountId);
				if (++counts === 2) {
					expect(await store.diskHolders.get(id)).toMatchObject({ state: "fetching", since: clock.at });
					clock.at += STICKY_REPORT_GRACE_MS / 2;
					if (state === "held") await store.diskHolders.put(held);
				}
				return counted;
			},
		};
		await gateway(slowly, hosts, clock, fetches).keepCopiesOf([slow, other]);
		expect(counts).toBe(2);
		expect(await store.diskHolders.get(id)).toEqual(state === "held" ? held : asked);
		expect((await store.snapshots.get("snap_1"))?.copying).toEqual(copying);
		// Still counted there, so there is no room for the other.
		await gateway(store, hosts, clock, fetches).keepCopiesOf([other]);
		expect(fetches).toEqual([]);
	});

	it("are looked for by one gateway each time a pass is due, and by any at once when asked to", async () => {
		const store = await make();
		await putAccount(store);
		const hosts = [hostRecord("host_a"), hostRecord("host_b")];
		let pages = 0;
		const counting: ComputeStore = {
			...store,
			countedSnapshotsPage: (page) => {
				pages++;
				return store.countedSnapshotsPage(page);
			},
		};
		// The second gateway's clock is an hour ahead at first.
		const [behind, ahead] = [{ at: Date.UTC(2027, 0, 1) }, { at: Date.UTC(2027, 0, 1, 1) }];
		const [one, two] = [gateway(counting, hosts, behind), gateway(counting, hosts, ahead)];
		await two.keepEverySnapshotsCopies(EVERY_MS);
		expect(pages).toBe(1);
		await one.keepEverySnapshotsCopies(EVERY_MS);
		expect(pages).toBe(2);
		ahead.at = behind.at;
		await two.keepEverySnapshotsCopies(EVERY_MS);
		expect(pages).toBe(2);
		await two.keepEverySnapshotsCopies();
		expect(pages).toBe(3);
		for (const clock of [behind, ahead]) clock.at += EVERY_MS;
		await Promise.all([one.keepEverySnapshotsCopies(EVERY_MS), two.keepEverySnapshotsCopies(EVERY_MS)]);
		expect(pages).toBe(4);
	});
});

describe.each(STORES)("a copy a create is to have fetched, stored $name", { timeout }, ({ make }) => {
	/** host_a, where three snapshots of 3 GB were saved, and host_b, which lets the account keep 5 GB. */
	async function saved() {
		const store = await make();
		await putAccount(store);
		const hosts = [hostRecord("host_a"), hostRecord("host_b", 5 * GB)];
		for (const host of hosts) await store.hosts.put(host);
		const refs = [await save(store, 1), await save(store, 2), await save(store, 3)] as const;
		const clock = { at: Date.UTC(2027, 0, 1) };
		/** A gateway's claim of the snapshot saved at `at` on host_b, as a create makes it. */
		const claim = async (at: number, over: ComputeStore = store) => {
			const snapshot = await store.snapshots.get(`snap_${at}`);
			if (snapshot === undefined) throw new Error("no such snapshot");
			const copies = await gateway(over, hosts, clock).snapshotCopiesOf(snapshot, hosts, "pool_1");
			if (copies.claim === undefined) throw new Error("the snapshot can't be fetched");
			return copies.claim("host_b");
		};
		const recorded = async () => (await store.diskHolders.list({ hostId: "host_b" })).map(({ objectId }) => objectId);
		return { store, hosts, refs, clock, claim, recorded };
	}

	it("counts there from before its host is asked, and is refused with no room for it", async () => {
		const { store, hosts, refs, clock, claim, recorded } = await saved();
		await claim(1);
		expect(await recorded()).toEqual([refs[0]]);
		await expect(claim(2)).rejects.toMatchObject({
			code: "exhausted",
			message: expect.stringContaining(
				"may keep 5.0 GiB of saved snapshots on a host that could fetch this one, and has 3.0 GiB",
			),
		});
		// Nor does a pass find room beside it.
		const fetches: string[] = [];
		await gateway(store, hosts, clock, fetches).keepCopiesOf([refs[1], refs[2]]);
		expect(fetches).toEqual([]);
		// Another create of the same snapshot costs nothing more.
		await claim(1);
		expect(await recorded()).toEqual([refs[0]]);
	});

	it("makes room again once its host has refused it, and not for another create's still there", async () => {
		const { refs, claim, recorded } = await saved();
		await (await claim(1)).withdraw();
		expect(await recorded()).toEqual([]);
		// Two of the same snapshot, claimed at the same moment.
		const [one] = [await claim(2), await claim(2)];
		await one.withdraw();
		expect(await recorded()).toEqual([refs[1]]);
		await expect(claim(3)).rejects.toMatchObject({ code: "exhausted" });
	});

	it.each(["another create's", "a pass's"] as const)("never passes the allowance together with %s", async (other) => {
		const { store, hosts, refs, clock, claim, recorded } = await saved();
		const met = meeting(2);
		const meetingStore: ComputeStore = {
			...store,
			diskHolders: {
				...store.diskHolders,
				insert: async (holder) => {
					const inserted = await store.diskHolders.insert(holder);
					await met();
					return inserted;
				},
			},
		};
		const fetches: string[] = [];
		const letThrough = (claimed: Promise<unknown>) =>
			claimed.then(
				() => 1,
				() => 0,
			);
		const others =
			other === "a pass's"
				? gateway(meetingStore, hosts, clock, fetches)
						.keepCopiesOf([refs[1]])
						.then(() => fetches.length)
				: letThrough(claim(2, meetingStore));
		// The other has looked for room, and recorded its copy, before this one does either.
		await vi.waitFor(() => expect(met.came()).toBe(1), { timeout: 10_000 });
		const through = (await letThrough(claim(1, meetingStore))) + (await others);
		expect(met.came()).toBe(2);
		expect(through).toBeLessThanOrEqual(1);
		expect(await recorded()).toHaveLength(through);
	});
});

describe("a copy that isn't made", () => {
	/** What is logged by a gateway whose `store` and hosts' answers are as given, asked to keep two snapshots' copies. */
	async function logged(
		answered: () => Promise<void>,
		wrap: (store: ComputeStore) => ComputeStore = (store) => store,
	): Promise<string[]> {
		const store = createMemoryStore();
		await putAccount(store);
		const lines: string[] = [];
		const work = createGatewayWork({ onError: (line) => lines.push(line) });
		const hosts = [hostRecord("host_a"), hostRecord("host_b")];
		const refs = [await save(store, 1), await save(store, 2)];
		await gateway(wrap(store), hosts, { at: Date.UTC(2027, 0, 1) }, [], answered, work).keepCopiesOf(refs);
		await work.idle();
		return lines;
	}

	it.each(["unavailable", "exhausted", "conflict"] as const)(
		"is no one's to look into where its host answers %s",
		async (code) => {
			const refuses = async () => {
				throw new KantelError(code, "Not now");
			};
			expect(await logged(refuses)).toEqual([]);
		},
	);

	it("is reported with its snapshot and host where nothing expected it", async () => {
		const lines = await logged(async () => {
			throw new TypeError("a bug");
		});
		expect(lines).toEqual([
			expect.stringContaining('background work "snapshot-copy" failed for snapshot snap_1 on host host_b (TypeError)'),
		]);
	});

	it.each([
		["claimed", "snapshots", "update"],
		["recorded", "diskHolders", "insert"],
	] as const)("is reported where it can't be %s in the store", async (_, records, write) => {
		const fails = async () => {
			throw new Error("the store is away");
		};
		const lines = await logged(
			async () => {},
			(store) => ({ ...store, [records]: { ...store[records], [write]: fails } }),
		);
		expect(lines).toEqual([
			expect.stringContaining('"snapshot-copy" failed for snapshot snap_1 on host host_b (Error)'),
		]);
	});
});

it("reads a page of saved snapshots at a time, no more of each than counting its copies needs", async () => {
	const asked: { sql: string; params: readonly SqlValue[]; rows: number; bytes: number }[] = [];
	const { driver, store } = await opened(nodeSqliteDatabase, (inner) => ({
		dialect: inner.dialect,
		batch: (statements) => inner.batch(statements),
		async query(sql, params = []) {
			const rows = await inner.query(sql, params);
			asked.push({ sql, params, rows: rows.length, bytes: JSON.stringify(rows).length });
			return rows as never;
		},
	}));
	await putAccount(store);
	const fetches: string[] = [];
	const keeping = gateway(store, [hostRecord("host_a"), hostRecord("host_b", 9_000 * GB)], { at: 10 }, fetches);
	const spent = async () => {
		asked.length = 0;
		await keeping.keepEverySnapshotsCopies();
		const sum = (of: "rows" | "bytes") => asked.reduce((total, read) => total + read[of], 0);
		return { statements: asked.length, rows: sum("rows"), bytes: sum("bytes") };
	};
	for (let at = 0; at < 30; at++) await save(store, at, ["host_b"]);
	const few = await spent();
	expect([few.statements, few.rows]).toEqual([1, 30]);
	expect(few.bytes / 30).toBeLessThan(450);

	for (let at = 30; at < 1_000; at++) await save(store, at, ["host_b"]);
	const many = await spent();
	expect([many.statements, many.rows]).toEqual([3, 1_000]);
	expect(many.bytes / 1_000).toBeLessThan(450);
	expect(Math.max(...asked.map(({ rows }) => rows))).toBe(500);
	for (const { sql, params } of asked) {
		const plan = (await driver.query(`EXPLAIN QUERY PLAN ${sql}`, params)).map(({ detail }) => `${detail}`).join("; ");
		expect(plan).toContain("USING INDEX compute_api_records_snapshots_by_kind_state");
		expect(plan).toContain("USING INDEX compute_api_records_disk_holders_by_object");
		expect(plan).not.toMatch(/SCAN|TEMP B-TREE/);
	}

	// Nor are any read in full where there is nowhere for a copy, or their account wants none.
	const clock = { at: 10 };
	asked.length = 0;
	await gateway(store, [hostRecord("host_a")], clock).keepEverySnapshotsCopies();
	expect(asked).toHaveLength(3);
	await putAccount(store, { snapshotCopies: false });
	asked.length = 0;
	await gateway(
		store,
		["host_a", "host_c"].map((id) => hostRecord(id)),
		clock,
	).keepEverySnapshotsCopies();
	expect(asked).toHaveLength(4);
	await putAccount(store);

	// Ten short of a copy are read in full, and no others; the account's are counted before they are claimed and after.
	for (let at = 1_000; at < 1_010; at++) await save(store, at);
	const reads = await spent();
	expect(fetches).toHaveLength(10);
	expect(reads.rows - 3 * 1_010).toBeLessThanOrEqual(10 * 8);
	expect(asked.filter(({ rows }) => rows === 1_010)).toHaveLength(2);
}, 60_000);

describe("where a sandbox can start from a snapshot its host hasn't reported", () => {
	const at = Date.UTC(2027, 0, 1);
	async function saved(changes: Partial<StoredSnapshot> = {}, hosts = [hostRecord("host_a"), hostRecord("host_b")]) {
		const store = createMemoryStore();
		await save(store, at);
		const held = await store.diskHolders.list();
		for (const { id } of held) await store.diskHolders.delete(id);
		const snapshot = await store.snapshots.update(`snap_${at}`, (current) => ({ ...current, ...changes }));
		if (snapshot === undefined) throw new Error("no such snapshot");
		const clock = { at: at + 2_000 };
		const copies = () => gateway(store, hosts, clock).snapshotCopiesOf(snapshot, hosts, "pool_1");
		return { copies, report: () => Promise.all(held.map((holder) => store.diskHolders.put(holder))) };
	}

	it("is to be read again for a while after the save, and says it can be fetched once reported", async () => {
		const { copies, report } = await saved();
		const { fetch, due } = await copies();
		expect({ fetch, until: due?.until }).toEqual({ fetch: false, until: at + SAVE_REPORTED_MS });
		expect((await due?.read())?.fetch).toBe(false);
		await report();
		expect(await due?.read()).toMatchObject({ fetch: true });
		expect(await copies()).not.toHaveProperty("due");
	});

	it.each([
		["saved longer ago", { createdAt: at - SAVE_REPORTED_MS }, undefined],
		["under a ref that names its host, never fetched", { ref: "host_a/snap_1" }, undefined],
		["in a sandbox's history, which no host copies", { kind: "automatic" }, undefined],
		[
			"by a host that is away",
			{},
			[{ ...hostRecord("host_a"), state: "unreachable" } as StoredHost, hostRecord("host_b")],
		],
	] as const)("isn't for one %s", async (_, changes, hosts) => {
		const copies = await (await saved(changes, hosts === undefined ? undefined : [...hosts])).copies();
		expect(copies.fetch).toBe(false);
		expect(copies).not.toHaveProperty("due");
	});

	it("is, for one whose host is draining", async () => {
		const draining = { ...hostRecord("host_a"), state: "draining" } as StoredHost;
		expect(await (await saved({}, [draining, hostRecord("host_b")])).copies()).toHaveProperty("due");
	});
});
