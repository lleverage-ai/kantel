// What the registry's own looks at many hosts cost its database: a list of them with what is allocated on each, and a
// connected host told again which images to take.
import type { SqlDriver } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_FEATURES } from "../src/protocol.ts";
import { createHostsService } from "../src/service.ts";
import { createSqlHostStore, migrateHosts } from "../src/store.ts";
import { IMAGES_REFRESH_MS } from "../src/welcomes.ts";
import { FakeHost, facts } from "./fake-host.ts";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** A gateway over SQL with 12 hosts joined, its statements on their registry counted. */
async function setup() {
	const database = await nodeSqliteDatabase.open();
	closers.push(async () => {
		// The hosts' disconnects are recorded after the service closes: let them land first.
		await new Promise((resolve) => setTimeout(resolve, 10));
		await database.close();
	});
	await migrateHosts(database.driver);
	const statements: string[] = [];
	const driver: SqlDriver = {
		...database.driver,
		query: (sql, params) => {
			statements.push(sql.replace(/\s+/g, " ").trim());
			return database.driver.query(sql, params);
		},
	};
	const clock = { at: 1_000_000, now: () => clock.at };
	const store = createSqlHostStore(driver);
	const service = createHostsService({ store, publicUrl: "https://kantel.test", clock });
	closers.push(() => service.close());
	const hostIds: string[] = [];
	for (let at = 0; at < 12; at++) {
		const { token } = await service.createJoinToken({ name: `box-${at}` });
		hostIds.push((await service.register({ token, facts: facts({}, [HOST_FEATURES.mesh]) })).hostId);
	}
	return { service, store, database: database.driver, statements, clock, hostIds };
}

describe("12 hosts", () => {
	// Before, a statement for the hosts and one for each one's placements: 13.
	it.each([20, 2_000])("are listed with %i sandboxes placed on them in two statements", async (count) => {
		const { service, database, statements, hostIds } = await setup();
		await database.batch(
			Array.from({ length: count }, (_, at) => {
				const placement = {
					sandboxId: `sbx-${at}`,
					hostId: hostIds[at % 11],
					tier: "microvm",
					size: "default",
					vcpus: 2,
					memoryMiB: 2048,
					diskGiB: 20,
					state: at % 2 === 0 ? "running" : "stopped",
					createdAt: at,
					updatedAt: at,
				};
				return {
					sql: "INSERT INTO compute_placements (sandbox_id, host_id, created_at, data) VALUES (?, ?, ?, ?)",
					params: [placement.sandboxId, placement.hostId ?? "", at, JSON.stringify(placement)],
				};
			}),
		);
		statements.length = 0;
		const listed = await service.list();
		expect(statements, statements.join("\n")).toHaveLength(2);
		expect(listed.map((host) => host.id).sort()).toEqual([...hostIds].sort());
		expect(listed.reduce((sum, host) => sum + host.allocated.sandboxes, 0)).toBe(count);
		// Each as it is by itself.
		for (const host of listed) expect(host).toEqual(await service.get(host.id));
		statements.length = 0;
		await service.list({ allocations: false });
		expect(statements).toHaveLength(1);
	});

	// Before, its welcome was worked out twice, the first only to see whether it named any images: 4 statements, and two
	// reads each of the images, the grant keys and its pool's sync.
	it("are each told again which images to take by a welcome worked out once", async () => {
		const { service, store, statements, clock, hostIds } = await setup();
		const reads = { images: 0, grantKeys: 0, poolSync: 0 };
		service.useCompute({
			secrets: async () => undefined,
			recordEgress: async () => undefined,
			images: async () => {
				reads.images++;
				return { channel: "stable", version: `v${reads.images}`, url: "https://example.com" };
			},
			grantKeys: async () => {
				reads.grantKeys++;
				return [];
			},
			poolSync: async () => {
				reads.poolSync++;
				return true;
			},
		});
		for (const id of hostIds) await store.updateHost(id, (host) => ({ ...host, poolId: "pool_a" }));
		const hosts = hostIds.map((id) => new FakeHost(service, id, [HOST_FEATURES.mesh]));
		for (const [at, host] of hosts.entries()) {
			host.moreFacts = {
				mesh: {
					publicKey: btoa(String.fromCharCode(...new Uint8Array(32).fill(at + 1))),
					listenPort: 51820,
					endpoints: [],
				},
			};
			host.connect();
			await vi.waitFor(() => expect(host.welcomed()).toBe(true));
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
		const [host] = hosts;
		const welcomes = () => host?.sent.filter((message) => message.type === "welcome") ?? [];
		const heartbeat = async (after: number) => {
			clock.at += after;
			statements.length = 0;
			Object.assign(reads, { images: 0, grantKeys: 0, poolSync: 0 });
			host?.send({
				type: "heartbeat",
				heartbeat: { capacity: { freeMemoryMiB: 20_000, freeDiskGiB: 400, running: 0, stopped: 0, load1: 0 } },
			});
			await new Promise((resolve) => setTimeout(resolve, 50));
		};
		// What else a heartbeat does now and then is done with a second before the refresh is due.
		await heartbeat(IMAGES_REFRESH_MS - 1_000);
		const before = welcomes().length;
		await heartbeat(1_000);
		expect(welcomes()).toHaveLength(before + 1);
		expect(welcomes().at(-1)?.welcome?.images?.version).toBe(`v${reads.images}`);
		// The host as it is before the refresh and as its welcome is sent, and its peers.
		expect(statements, statements.join("\n")).toHaveLength(3);
		expect(reads).toEqual({ images: 2, grantKeys: 1, poolSync: 1 });
	});
});
