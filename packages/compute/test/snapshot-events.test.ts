/** A saved snapshot's events are written with what they say, so a gateway that goes straight after leaves them to be sent. */
import { testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore, OUTBOX_GRACE_MS, type StoredWebhook } from "../src/store.ts";
import { going, setup } from "./service-fixture.ts";
import { refOf, sizedBackend } from "./snapshot-fixture.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

const STORES: readonly { name: string; timeout?: number; make: () => Promise<ComputeStore> }[] = [
	{ name: "in memory", make: async () => createMemoryStore() },
	...testDatabaseKinds().map((kind) => ({
		name: `on ${kind.name}`,
		...(kind.testTimeoutMs === undefined ? {} : { timeout: kind.testTimeoutMs }),
		make: async () => {
			const database = await kind.open();
			closers.push(() => database.close());
			await migrateComputeStore(database.driver);
			return createSqlComputeStore(database.driver);
		},
	})),
];

type Client = ReturnType<typeof setup>["tom"];

const CHANGES = [
	{ change: "a save", act: (tom: Client, sandboxId: string) => tom.saveSnapshot({ name: "new", sandboxId }) },
	{
		change: "a replacement",
		act: (tom: Client, sandboxId: string) => tom.saveSnapshot({ name: "old", sandboxId, replace: true }),
	},
	{ change: "a deletion", act: (tom: Client, _: string, oldId: string) => tom.deleteSnapshot(oldId) },
];

describe.each(STORES)("a saved snapshot's events, stored $name", ({ make, timeout }) => {
	const limit = timeout === undefined ? {} : { timeout };

	async function gateways() {
		const store = await make();
		const clock = { at: Date.UTC(2027, 0, 1) };
		const sized = sizedBackend();
		const gateway = (on: ComputeStore) => setup(sized.backend, { store: on, now: () => clock.at });
		const { api, tom } = gateway(store);
		const sandbox = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		await store.webhooks.put({
			id: "whk_1",
			accountId: sandbox.accountId,
			name: "ours",
			url: "https://hooks.example/kantel",
			events: ["snapshot.saved", "snapshot.deleted"],
			enabled: true,
			createdAt: 1,
			consecutiveFailures: 0,
			secret: "whsec_test",
		} as StoredWebhook);
		/** What was said of each snapshot, and sent to the webhook once another gateway has looked. */
		const told = async () => {
			clock.at += OUTBOX_GRACE_MS;
			await api.dispatcher.drain();
			const events = (await store.events.list()).filter(({ type }) => type.startsWith("snapshot."));
			const sent = new Set((await store.deliveries.list({ webhookId: "whk_1" })).map(({ eventId }) => eventId));
			expect(events.filter(({ id }) => !sent.has(id))).toEqual([]);
			return events.map(({ type, snapshotId }) => `${type} ${snapshotId}`).sort();
		};
		return { ...sized, store, api, gateway, tom, sandboxId: sandbox.id, told };
	}

	it.each(CHANGES)("are said once, wherever the gateway went in $change", limit, async ({ act }) => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { store, gateway, tom, sandboxId, told } = await gateways();
		const expected: string[] = [];
		for (let calls = 0, went = true; went; calls++) {
			const { id: oldId } = await tom.saveSnapshot({ name: "old", sandboxId });
			expected.push(`snapshot.saved ${oldId}`);
			const dying = going(store);
			const { tom: through } = gateway(dying.store);
			dying.gateway.left = calls;
			await act(through, sandboxId, oldId).catch(() => undefined);
			went = dying.gateway.gone;

			const ready = (await store.snapshots.list({ kind: "saved", state: "ready" })).map(({ id }) => id);
			for (const id of ready) if (id !== oldId) expected.push(`snapshot.saved ${id}`);
			if (!ready.includes(oldId)) expected.push(`snapshot.deleted ${oldId}`);
			expect(await told(), `gone at call ${calls}`).toEqual([...expected].sort());

			for (const id of ready) {
				await tom.deleteSnapshot(id);
				expected.push(`snapshot.deleted ${id}`);
			}
		}
	});

	it("are said once of one that two calls delete at once", limit, async () => {
		const { store, gateway, tom, sandboxId, told } = await gateways();
		const { id } = await tom.saveSnapshot({ name: "old", sandboxId });
		await Promise.allSettled([tom.deleteSnapshot(id), gateway(store).tom.deleteSnapshot(id)]);
		expect(await told()).toEqual([`snapshot.deleted ${id}`, `snapshot.saved ${id}`]);
	});

	it("come with the answer to a replacement, which doesn't wait for the old one's host", limit, async () => {
		const { store, backend, released, api, tom, sandboxId, told } = await gateways();
		const { id: oldId } = await tom.saveSnapshot({ name: "old", sandboxId });
		const ref = await refOf(store, oldId);
		let open = () => {};
		const slow = new Promise<void>((resolve) => {
			open = resolve;
		});
		const remove = backend.deleteSnapshot;
		vi.spyOn(backend, "deleteSnapshot").mockImplementation(async (asked) => {
			await slow;
			await remove(asked);
		});
		const { id } = await tom.saveSnapshot({ name: "old", sandboxId, replace: true });
		expect(released).toEqual([]);
		expect(await told()).toEqual(
			[`snapshot.deleted ${oldId}`, `snapshot.saved ${id}`, `snapshot.saved ${oldId}`].sort(),
		);
		open();
		await api.service.idle();
		expect(released).toEqual([ref]);
		expect((await store.snapshots.list({ kind: "saved" })).map((each) => each.id)).toEqual([id]);
	});
});
