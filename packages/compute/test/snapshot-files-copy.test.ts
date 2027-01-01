/** A saved snapshot's files are read on the host it was taken on, or while that's away on another that holds its disk. */
import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import { diskHolderId, type StoredDiskHolder, type StoredHost } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";

const REF = "ssnap_0123456789abcdef0123456789abcdef";

async function saved() {
	const stub = createStubBackend();
	/** Whether each host is connected: undefined for one that is gone, as a revoked one is. */
	const connected = new Map<string, boolean | undefined>([
		["host_a", true],
		["host_b", true],
	]);
	const asked: string[] = [];
	const { api, tom } = setup({
		...stub,
		hostConnected: async (hostId) => (connected.has(hostId) ? connected.get(hostId) : true),
		hostReached: async (hostId) => connected.get(hostId) === true,
		listSnapshotFiles: async (ref) => {
			asked.push(ref);
			if (connected.get(ref.split("/")[0] ?? "") !== true) throw new KantelError("unavailable", "away");
			return { entries: [{ name: "notes", type: "file", size: 2, mtimeMs: 1 }] } as never;
		},
		readSnapshotFile: async (ref) => {
			asked.push(ref);
			return { bytes: new TextEncoder().encode("hi"), size: 2 };
		},
	});
	const { id: sandboxId } = await tom.createSandbox({ autoStopMinutes: null, wait: true });
	const { id } = await tom.saveSnapshot({ name: "one", sandboxId });
	await api.store.snapshots.update(id, (current) => ({ ...current, ref: REF, hostId: "host_a", poolId: "pool_1" }));
	const host = (hostId: string, over: Partial<StoredHost> = {}) =>
		api.store.hosts.put({ id: hostId, name: hostId, state: "online", poolId: "pool_1", ...over } as StoredHost);
	const holds = (hostId: string, over: Partial<StoredDiskHolder> = {}) =>
		api.store.diskHolders.put({
			id: diskHolderId("snapshot", REF, "disk", hostId),
			kind: "snapshot",
			objectId: REF,
			version: "disk",
			hostId,
			state: "held",
			since: 1,
			ref: REF,
			...over,
		} as StoredDiskHolder);
	await host("host_a");
	await host("host_b");
	await holds("host_a");
	await holds("host_b");
	return { tom, id, connected, asked, host, holds };
}

describe("a saved snapshot's files", () => {
	it("are read where it was taken while that host is there", async () => {
		const { tom, id, asked } = await saved();
		await tom.listSnapshotFiles(id);
		await tom.readSnapshotFile(id, { path: "/notes" });
		expect(asked).toEqual([`host_a/${REF}`, `host_a/${REF}`]);
	});

	it.each([
		{ it: "away", now: false },
		{ it: "gone", now: undefined },
	])("are read on another that holds it with that one $it", async ({ now }) => {
		const { tom, id, connected, asked } = await saved();
		connected.set("host_a", now);
		expect((await tom.listSnapshotFiles(id)).items.map(({ name }) => name)).toEqual(["notes"]);
		expect((await tom.readSnapshotFile(id, { path: "/notes" })).content).toBe("hi");
		expect(asked).toEqual([`host_b/${REF}`, `host_b/${REF}`]);
	});

	it.each([
		{
			why: "is away too",
			change: async ({ connected }: Awaited<ReturnType<typeof saved>>) => void connected.set("host_b", false),
		},
		{
			why: "is in another pool",
			change: ({ host }: Awaited<ReturnType<typeof saved>>) => host("host_b", { poolId: "pool_2" }),
		},
		{
			why: "is revoked",
			change: ({ host }: Awaited<ReturnType<typeof saved>>) => host("host_b", { state: "revoked" }),
		},
		{
			why: "is fetching it still",
			change: ({ holds }: Awaited<ReturnType<typeof saved>>) => holds("host_b", { state: "fetching" }),
		},
		{
			why: "holds another ref's of the same ID",
			change: ({ holds }: Awaited<ReturnType<typeof saved>>) => holds("host_b", { ref: `host_b/${REF}` }),
		},
	])("aren't where the other $why", async ({ change }) => {
		const all = await saved();
		all.connected.set("host_a", false);
		await change(all);
		for (const call of [all.tom.listSnapshotFiles(all.id), all.tom.readSnapshotFile(all.id, { path: "/notes" })]) {
			const refused = await failure(call);
			expect(refused.code).toBe("unavailable");
			expect(refused.message).not.toMatch(/host_[ab]/);
		}
		expect(all.asked).toEqual([]);
	});
});
