/** A save's bytes are on record before its host is asked for them, whatever stops on the way. */
import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import type { SandboxBackend, TakenSnapshot } from "../src/backend.ts";
import { SAVE_ADMISSION_LEASE_MS, SAVE_TAKING_MS, SNAPSHOT_EXPIRY_EVERY_MS } from "../src/snapshot-bytes.ts";
import type { ComputeStore } from "../src/store.ts";
import { failure, going, setup } from "./service-fixture.ts";
import { sizedBackend } from "./snapshot-fixture.ts";
import { STORES, sqlTimeout } from "./stores-fixture.ts";

const WAYS = (["microvm", "isolate"] as const).flatMap((type) =>
	(["as it runs", "from its history"] as const).map((way) => ({ type, way })),
);

describe.each(STORES)("a save, stored $name", sqlTimeout, ({ make }) => {
	async function gateways() {
		const store = await make();
		const clock = { at: Date.UTC(2027, 0, 1) };
		const { backend: sized, released, failing } = sizedBackend();
		/** Every ref the host made, and what it does once it has made one. */
		const made: string[] = [];
		const host = { after: async () => {} };
		const answers = async <Taken extends TakenSnapshot | undefined>(taken: Taken): Promise<Taken> => {
			if (taken !== undefined) made.push(taken.ref);
			await host.after();
			return taken;
		};
		const backend: SandboxBackend = {
			...sized,
			takeSnapshot: async (...asked) => answers(await sized.takeSnapshot(...asked)),
			keepSnapshot: async (...asked) => answers(await sized.keepSnapshot(...asked)),
		};
		const gateway = (on: ComputeStore) => setup(backend, { store: on, now: () => clock.at });
		const { api, tom } = gateway(store);
		const sweep = async (after: number) => {
			clock.at += after;
			await api.service.sweep();
			await api.service.idle();
		};
		const source = async ({ type, way }: (typeof WAYS)[number]) => {
			const sandboxId = (await tom.createSandbox({ type, autoStopMinutes: null, wait: true })).id;
			if (way === "as it runs") return { sandboxId };
			const { id: snapshotId } = await tom.takeSnapshot(sandboxId, {});
			await tom.takeSnapshot(sandboxId, {});
			return { sandboxId, snapshotId };
		};
		return { store, made, released, failing, host, gateway, tom, sweep, source };
	}

	it.each(WAYS)("leaves no bytes unrecorded wherever its gateway went: $type, $way", async (one) => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { store, made, released, gateway, sweep, source } = await gateways();
		for (let calls = 0, went = true; went; calls++) {
			const from = await source(one);
			const before = made.length;
			const dying = going(store);
			const { tom: through } = gateway(dying.store);
			dying.gateway.left = calls;
			await through.saveSnapshot({ name: `save-${calls}`, ...from }).catch(() => undefined);
			went = dying.gateway.gone;

			const recorded = async () => new Set((await store.snapshots.list()).map(({ ref }) => ref));
			const on = await recorded();
			for (const ref of made.slice(before)) {
				expect(on.has(ref) || released.includes(ref), `${ref}, gone at call ${calls}`).toBe(true);
			}
			await sweep(SAVE_TAKING_MS + SAVE_ADMISSION_LEASE_MS + SNAPSHOT_EXPIRY_EVERY_MS);
			expect(await store.snapshots.list({ state: "creating" }), `swept, gone at call ${calls}`).toEqual([]);
			const left = await recorded();
			for (const ref of made.slice(before)) {
				expect(left.has(ref), `${ref} swept, gone at call ${calls}`).toBe(!released.includes(ref));
			}
		}
	});

	it.each(WAYS)("whose host's answer is lost is taken back once the host is done: $type, $way", async (one) => {
		const { store, made, released, host, tom, sweep, source } = await gateways();
		const from = await source(one);
		const before = made.length;
		host.after = async () => {
			throw new KantelError("unavailable", "The host didn't answer in time");
		};
		expect((await failure(tom.saveSnapshot({ name: "one", ...from }))).code).toBe("unavailable");
		const [ref = ""] = made.slice(before);
		// The host may be at it yet: nothing it could still make is left behind.
		await sweep(SAVE_TAKING_MS);
		expect(released).not.toContain(ref);
		expect(await store.snapshots.list({ ref })).toHaveLength(1);
		expect((await tom.listSnapshots({ kind: "saved" })).items).toEqual([]);
		await sweep(SAVE_ADMISSION_LEASE_MS + SNAPSHOT_EXPIRY_EVERY_MS);
		expect(released).toContain(ref);
		expect(await store.snapshots.list({ ref })).toEqual([]);
		// Nor does it hold the name.
		host.after = async () => {};
		await tom.saveSnapshot({ name: "one", ...from });
	});

	it("whose host's answer is lost keeps no one from deleting its organisation", async () => {
		const { store, made, released, host, tom } = await gateways();
		const { id: account } = await tom.createOrganisation({ name: "Acme" });
		const { id: sandboxId } = await tom.createSandbox({ account, autoStopMinutes: null, wait: true });
		host.after = async () => {
			throw new KantelError("unavailable", "The host didn't answer in time");
		};
		await failure(tom.saveSnapshot({ name: "one", sandboxId }));
		await tom.deleteSandbox(sandboxId);
		await tom.deleteOrganisation(account);
		expect(released).toEqual(made);
		expect(await store.snapshots.list({ accountId: account })).toEqual([]);
	});

	it("that its host refuses leaves nothing", async () => {
		const { store, host, tom, source } = await gateways();
		const from = await source({ type: "microvm", way: "as it runs" });
		host.after = async () => {
			throw new KantelError("exhausted", "No room on the disk");
		};
		expect((await failure(tom.saveSnapshot({ name: "one", ...from }))).code).toBe("exhausted");
		expect(await store.snapshots.list({ kind: "saved" })).toEqual([]);
	});

	it("still being made outlasts a sweep, and is no snapshot until it is", async () => {
		const { store, host, tom, sweep, source } = await gateways();
		const from = await source({ type: "microvm", way: "as it runs" });
		host.after = async () => {
			host.after = async () => {};
			await sweep(SAVE_TAKING_MS);
			expect(await store.snapshots.list({ state: "creating" })).toHaveLength(1);
			expect((await tom.listSnapshots({ sandboxId: from.sandboxId })).items).toEqual([]);
		};
		const saved = await tom.saveSnapshot({ name: "one", ...from });
		expect(saved.state).toBe("ready");
		expect((await tom.listSnapshots({ sandboxId: from.sandboxId })).items.map(({ id }) => id)).toEqual([saved.id]);
	});

	it("whose record went as its host was at it is refused, its bytes going again", async () => {
		const { store, made, released, host, tom, source } = await gateways();
		const from = await source({ type: "microvm", way: "as it runs" });
		host.after = async () => {
			for (const { id } of await store.snapshots.list({ state: "creating" })) await store.snapshots.delete(id);
		};
		expect((await failure(tom.saveSnapshot({ name: "one", ...from }))).code).toBe("conflict");
		expect(released).toEqual(made);
		expect(await store.snapshots.list({ kind: "saved" })).toEqual([]);
	});
});
