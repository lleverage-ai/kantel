/** The bytes of a snapshot deleted by hand or replaced: on record until they are deleted, whatever stops on the way. */
import { describe, expect, it, vi } from "vitest";
import { SNAPSHOT_EXPIRY_EVERY_MS } from "../src/snapshot-bytes.ts";
import type { ComputeStore } from "../src/store.ts";
import { STUB_HOST_ID } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";
import { refOf, sizedBackend } from "./snapshot-fixture.ts";
import { STORES, sqlTimeout } from "./stores-fixture.ts";

type Client = ReturnType<typeof setup>["tom"];
type Asked = { readonly sandboxId: string; readonly snapshotId: string };

const WAYS = [
	{
		way: "a history entry deleted",
		make: async (tom: Client, sandboxId: string) => {
			const { id } = await tom.takeSnapshot(sandboxId, {});
			await tom.takeSnapshot(sandboxId, {});
			return id;
		},
		remove: (tom: Client, { snapshotId }: Asked) => tom.deleteSnapshot(snapshotId),
	},
	{
		way: "a running sandbox's newest deleted",
		make: async (tom: Client, sandboxId: string) => {
			await tom.takeSnapshot(sandboxId, {});
			return (await tom.takeSnapshot(sandboxId, {})).id;
		},
		remove: (tom: Client, { snapshotId }: Asked) => tom.deleteSnapshot(snapshotId),
	},
	{
		way: "a saved one deleted",
		make: async (tom: Client, sandboxId: string) => (await tom.saveSnapshot({ name: "one", sandboxId })).id,
		remove: (tom: Client, { snapshotId }: Asked) => tom.deleteSnapshot(snapshotId),
	},
	{
		way: "a saved one replaced",
		make: async (tom: Client, sandboxId: string) => (await tom.saveSnapshot({ name: "one", sandboxId })).id,
		remove: (tom: Client, { sandboxId }: Asked) => tom.saveSnapshot({ name: "one", sandboxId, replace: true }),
	},
] as const;
const CASES = WAYS.flatMap((way) => (["microvm", "isolate"] as const).map((type) => ({ ...way, type })));

/** `store`, for a gateway that goes at its `left`th call from when it is armed: nothing it asks from then on lands. */
function going(store: ComputeStore) {
	const gateway = { left: Number.POSITIVE_INFINITY, gone: false };
	const wrap = (value: unknown): unknown => {
		if (typeof value === "function") {
			return async (...args: unknown[]) => {
				gateway.gone ||= gateway.left-- <= 0;
				if (gateway.gone) throw new Error("the gateway went");
				return value(...args);
			};
		}
		if (typeof value !== "object" || value === null) return value;
		return Object.fromEntries(Object.entries(value).map(([name, part]) => [name, wrap(part)]));
	};
	return { gateway, store: wrap(store) as ComputeStore };
}

describe.each(STORES)("a snapshot's bytes, stored $name", sqlTimeout, ({ make: makeStore }) => {
	async function gateways(limits: { savedSnapshots?: number } = {}) {
		const store = await makeStore();
		const clock = { at: Date.UTC(2026, 0, 1) };
		const sized = sizedBackend();
		const gateway = (on: ComputeStore) => setup(sized.backend, { store: on, limits, now: () => clock.at++ });
		const { api, tom } = gateway(store);
		/** The sweep of a gateway that stays, once what one that went was at is up for another to take. */
		const swept = async () => {
			clock.at += 3 * SNAPSHOT_EXPIRY_EVERY_MS;
			await api.service.sweep();
			await api.service.idle();
		};
		return { ...sized, store, clock, gateway, api, tom, swept };
	}

	it.each(CASES)("are deleted or on record, wherever the gateway went: $way, $type", async ({ make, remove, type }) => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { store, gateway, tom, released, swept } = await gateways();
		for (let calls = 0, went = true; went; calls++) {
			const sandboxId = (await tom.createSandbox({ type, autoStopMinutes: null, wait: true })).id;
			const snapshotId = await make(tom, sandboxId);
			const ref = await refOf(store, snapshotId);
			const dying = going(store);
			const { tom: through } = gateway(dying.store);
			dying.gateway.left = calls;
			await remove(through, { sandboxId, snapshotId }).catch(() => undefined);
			went = dying.gateway.gone;

			const left = await store.snapshots.get(snapshotId);
			expect(left !== undefined || released.includes(ref), `gone at call ${calls}`).toBe(true);
			const shown = (await tom.listSnapshots({ sandboxId })).items.map(({ id }) => id);
			expect(shown.includes(snapshotId), `gone at call ${calls}`).toBe(left?.state === "ready");
			const newest = (await store.sandboxes.get(sandboxId))?.latestSnapshotId;
			if (newest !== undefined) expect((await store.snapshots.get(newest))?.state, `at call ${calls}`).toBe("ready");

			await swept();
			const after = await store.snapshots.get(snapshotId);
			expect(after?.state, `swept, gone at call ${calls}`).toBe(left?.state === "ready" ? "ready" : undefined);
			expect(released.includes(ref), `swept, gone at call ${calls}`).toBe(after === undefined);
			for (const { id } of await store.snapshots.list({ kind: "saved" })) await tom.deleteSnapshot(id);
		}
	});

	it.each(CASES)("stay on record while their host refuses, and nothing else waits: $way, $type", async (one) => {
		const { store, tom, released, failing, swept } = await gateways({ savedSnapshots: 1 });
		const sandboxId = (await tom.createSandbox({ type: one.type, autoStopMinutes: null, wait: true })).id;
		const snapshotId = await one.make(tom, sandboxId);
		const ref = await refOf(store, snapshotId);
		failing.deletes = true;
		await one.remove(tom, { sandboxId, snapshotId });

		expect((await store.snapshots.get(snapshotId))?.ref).toBe(ref);
		expect((await tom.listSnapshots({ sandboxId })).items.map(({ id }) => id)).not.toContain(snapshotId);
		const refusals = [
			tom.getSnapshot(snapshotId),
			tom.deleteSnapshot(snapshotId),
			tom.createSandbox({ from: snapshotId }),
			tom.forkSandbox(sandboxId, { snapshotId }),
		];
		for (const refused of refusals) expect((await failure(refused)).code).toBe("not_found");
		// Its name and its account's place for it are free.
		const [saved] = (await tom.listSnapshots({ kind: "saved" })).items;
		if (saved !== undefined) await tom.deleteSnapshot(saved.id);
		expect((await failure(tom.saveSnapshot({ name: "one", sandboxId, snapshotId }))).code).toBe("not_found");
		await tom.saveSnapshot({ name: "one", sandboxId });

		await swept();
		expect((await store.snapshots.get(snapshotId))?.state).toBe("deleting");
		// Not its sandbox's to forget either.
		await tom.deleteSandbox(sandboxId);
		expect((await store.snapshots.get(snapshotId))?.ref).toBe(ref);
		failing.deletes = false;
		await swept();
		expect(await store.snapshots.list({ state: "deleting" })).toEqual([]);
		expect(released).toContain(ref);
	});

	it("go with the last of two records of them, both deleted at once", async () => {
		const { store, tom, released } = await gateways();
		const sandboxId = (await tom.createSandbox({ autoStopMinutes: null, wait: true })).id;
		const ids = [await tom.takeSnapshot(sandboxId, {}), await tom.takeSnapshot(sandboxId, {})].map(({ id }) => id);
		await tom.takeSnapshot(sandboxId, {});
		const ref = await refOf(store, ids[0] ?? "");
		await store.snapshots.update(ids[1] ?? "", (current) => ({ ...current, ref }));
		await Promise.all(ids.map((id) => tom.deleteSnapshot(id)));
		expect(released).toContain(ref);
		expect((await store.snapshots.list({ sandboxId })).map(({ state }) => state)).toEqual(["ready"]);
	});

	it("are forgotten once their host is revoked, which never answers again", async () => {
		const { store, tom, failing, swept } = await gateways();
		const sandboxId = (await tom.createSandbox({ autoStopMinutes: null, wait: true })).id;
		const { id } = await tom.saveSnapshot({ name: "one", sandboxId });
		await store.snapshots.update(id, (current) => ({ ...current, hostId: STUB_HOST_ID }));
		failing.deletes = true;
		await tom.deleteSnapshot(id);
		await swept();
		expect((await store.snapshots.get(id))?.state).toBe("deleting");
		const host = { id: STUB_HOST_ID, state: "revoked" } as Parameters<typeof store.hosts.put>[0];
		await store.hosts.put({ ...(await store.hosts.get(STUB_HOST_ID)), ...host });
		await swept();
		expect(await store.snapshots.get(id)).toBeUndefined();
	});

	it("still to be deleted keep no one from deleting their account", async () => {
		const { tom, failing } = await gateways();
		const sandboxId = (await tom.createSandbox({ autoStopMinutes: null, wait: true })).id;
		const { id } = await tom.saveSnapshot({ name: "one", sandboxId });
		await tom.deleteSandbox(sandboxId);
		failing.deletes = true;
		await tom.deleteSnapshot(id);
		await tom.deleteCaller();
	});
});
