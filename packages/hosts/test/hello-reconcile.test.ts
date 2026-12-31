// A hello names every sandbox its host has: they are taken in a few at once, and one refused leaves nothing of itself
// still being written when the host's next is taken.
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_FEATURES } from "../src/protocol.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore, type HostStore } from "../src/store.ts";
import { FakeHost } from "./fake-host.ts";

const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

const IDS = Array.from({ length: 12 }, (_, index) => `sbx_${index}`);

/** A host with `IDS` running, away since; `writing` stands in the store's write of a placement once `slow` is set. */
async function setup() {
	const store = createMemoryHostStore();
	const writes = { slow: false, under: 0, most: 0, failing: new Set<string>() };
	const slowed: HostStore = {
		...store,
		async updatePlacement(sandboxId, change) {
			if (!writes.slow) return store.updatePlacement(sandboxId, change);
			writes.under++;
			writes.most = Math.max(writes.most, writes.under);
			try {
				await new Promise((resolve) => setTimeout(resolve, writes.failing.has(sandboxId) ? 1 : 20));
				if (writes.failing.has(sandboxId)) throw new Error("the database is away");
				return await store.updatePlacement(sandboxId, change);
			} finally {
				writes.under--;
			}
		},
	};
	const reported: string[] = [];
	const service = createHostsService({ store: slowed, publicUrl: "https://kantel.test", log: () => undefined });
	service.useCompute({
		secrets: async () => undefined,
		recordEgress: async () => undefined,
		reportExit: async (_host, sandboxId) => {
			reported.push(sandboxId);
		},
	});
	closers.push(() => service.close());
	const token = await service.createJoinToken({ name: "box" });
	const { hostId } = await service.register({ token: token.token });
	const host = new FakeHost(service, hostId, [HOST_FEATURES.exitStamps]);
	host.freeMemoryMiB = 1_000_000;
	host.moreFacts = { memoryMiB: 1_000_000, cpus: 1_000, diskGiB: 10_000 };
	host.connect();
	await vi.waitFor(() => expect(host.welcomed()).toBe(true));
	for (const sandboxId of IDS) await service.sandboxes.create({ sandboxId, tier: "microvm" });
	host.connection.closed(1006, "");
	host.sent.length = 0;
	for (const sandbox of host.sandboxes.values()) {
		Object.assign(sandbox, { state: "stopped", error: "the host restarted while it ran" });
	}
	writes.slow = true;
	const states = async () => (await store.placementsOn(hostId)).map((placement) => placement.state);
	return { host, writes, reported, states };
}

describe("a hello naming many sandboxes that changed", () => {
	it("takes in a few at once, all of them before its welcome", async () => {
		const { host, writes, reported, states } = await setup();
		host.connect();
		await vi.waitFor(() => expect(host.welcomed()).toBe(true));
		expect(writes.most).toBe(4);
		expect(new Set(await states())).toEqual(new Set(["stopped"]));
		expect([...reported].sort()).toEqual([...IDS].sort());
	});

	it("is refused when one can't be written, only once those under way are done, and the next has the rest", async () => {
		const { host, writes, reported, states } = await setup();
		writes.failing.add("sbx_0");
		host.connect();
		await vi.waitFor(() => expect(host.closedWith?.code).toBe(4002));
		expect(writes.under).toBe(0);
		expect(host.welcomed()).toBe(false);
		expect((await states()).filter((state) => state === "stopped")).toHaveLength(3);
		expect(reported).toEqual([]);

		writes.failing.clear();
		host.connect();
		await vi.waitFor(() => expect(host.welcomed()).toBe(true));
		expect(new Set(await states())).toEqual(new Set(["stopped"]));
		expect([...reported].sort()).toEqual([...IDS].sort());
	});
});
