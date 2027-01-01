/** A save's bytes, and a manual snapshot's, are on record before their host is asked for them, whatever stops on the way. */
import type { KantelApiError } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import { type SandboxBackend, SNAPSHOT_MAKING_FEATURE, type TakenSnapshot } from "../src/backend.ts";
import { SAVE_ADMISSION_LEASE_MS, SAVE_TAKING_MS, SNAPSHOT_EXPIRY_EVERY_MS } from "../src/snapshots/snapshot-bytes.ts";
import type { ComputeStore } from "../src/store.ts";
import { STUB_HOST_ID } from "../src/stub-backend.ts";
import { failure, going, setup } from "./service-fixture.ts";
import { sizedBackend } from "./snapshot-fixture.ts";
import { STORES, sqlTimeout } from "./stores-fixture.ts";

const WAYS = (["microvm", "isolate"] as const).flatMap((type) =>
	(["as it runs", "from its history"] as const).map((way) => ({ type, way })),
);

/** A gateway over a store of `make`'s, whose host's answers a test comes between. */
async function gatewaysOver(make: () => Promise<ComputeStore>) {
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
	const backend: { -readonly [part in keyof SandboxBackend]: SandboxBackend[part] } = {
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
	return { store, made, released, failing, backend, host, gateway, tom, sweep, source };
}

describe.each(STORES)("a save, stored $name", sqlTimeout, ({ make }) => {
	const gateways = () => gatewaysOver(make);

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

	it.each(["before", "after"] as const)(
		"and its organisation's deletion never both go through: the deletion decided just %s it",
		async (when) => {
			const { store, made, released, gateway, tom } = await gateways();
			const { id: account } = await tom.createOrganisation({ name: "Acme" });
			const { id: sandboxId } = await tom.createSandbox({ account, autoStopMinutes: null, wait: true });
			let deletion: Promise<KantelApiError | undefined> | undefined;
			const through = gateway({
				...store,
				async admitSavedSnapshot(...asked) {
					// The sandbox goes as its save ends, so nothing else keeps the organisation.
					const remove = async () => {
						await tom.deleteSandbox(sandboxId);
						deletion = tom.deleteOrganisation(account).then(
							() => undefined,
							(error) => error,
						);
						await deletion;
					};
					if (when === "before") await remove();
					const admitted = await store.admitSavedSnapshot(...asked);
					if (when === "after") await remove();
					return admitted;
				},
			});
			const saving = through.tom.saveSnapshot({ name: "one", sandboxId });
			if (when === "before") {
				expect((await failure(saving)).code).toBe("conflict");
				expect(await deletion).toBeUndefined();
				expect(released).toEqual(made);
			} else {
				const saved = await saving;
				expect((await deletion)?.code).toBe("conflict");
				expect((await tom.getSnapshot(saved.id)).state).toBe("ready");
				expect(released).toEqual([]);
			}
		},
	);

	it("whose host can't say none is coming stays on record until its bytes are found", async () => {
		const { store, made, released, backend, tom, sweep, source } = await gateways();
		const from = await source({ type: "microvm", way: "as it runs" });
		const { capabilities } = backend;
		const older = { yes: true };
		// Its ref names its host, as hosts' do, whose delete finds nothing until the copy lands.
		const landed = { yes: false };
		backend.capabilities = async () => {
			const known = await capabilities();
			const features = (all: readonly string[] = []) =>
				older.yes ? all.filter((each) => each !== SNAPSHOT_MAKING_FEATURE) : all;
			return { ...known, hosts: known.hosts.map((each) => ({ ...each, features: features(each.features) })) };
		};
		backend.takeSnapshot = async (_sandboxId, options) => {
			const ref = `${STUB_HOST_ID}/snap_late_${made.length}`;
			await options?.reserve?.({ ref, hostId: STUB_HOST_ID });
			made.push(ref);
			throw new KantelError("unavailable", "The host didn't answer in time");
		};
		backend.deleteSnapshot = async (ref) => {
			if (!landed.yes) throw new KantelError("not_found", "No such snapshot");
			released.push(ref);
		};
		await failure(tom.saveSnapshot({ name: "one", ...from }));
		const [late] = made;
		const due = SAVE_TAKING_MS + SAVE_ADMISSION_LEASE_MS + SNAPSHOT_EXPIRY_EVERY_MS;
		for (const wait of [due, due, 24 * 60 * 60_000]) {
			await sweep(wait);
			expect(await store.snapshots.list({ ref: late })).toMatchObject([{ state: "deleting" }]);
		}
		landed.yes = true;
		await sweep(SNAPSHOT_EXPIRY_EVERY_MS);
		expect(released).toEqual([late]);
		expect(await store.snapshots.list({ ref: late })).toEqual([]);

		// One that never comes goes once its host can say so.
		landed.yes = false;
		await failure(tom.saveSnapshot({ name: "one", ...from }));
		await sweep(due);
		expect(await store.snapshots.list({ ref: made[1] })).toHaveLength(1);
		older.yes = false;
		await sweep(SNAPSHOT_EXPIRY_EVERY_MS);
		expect(await store.snapshots.list({ ref: made[1] })).toEqual([]);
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

describe.each(STORES)("a snapshot taken by hand, stored $name", sqlTimeout, ({ make }) => {
	async function taking(type: "microvm" | "isolate" = "microvm") {
		const all = await gatewaysOver(make);
		const { id } = await all.tom.createSandbox({ type, autoStopMinutes: null, wait: true });
		return { ...all, id };
	}
	const lost = async () => {
		throw new KantelError("unavailable", "The host didn't answer in time");
	};

	it.each(["microvm", "isolate"] as const)("leaves no bytes unrecorded wherever its gateway went: %s", async (type) => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { store, made, released, gateway, tom, sweep, id } = await taking(type);
		for (let calls = 0, went = true; went; calls++) {
			const before = made.length;
			const dying = going(store);
			const { tom: through } = gateway(dying.store);
			dying.gateway.left = calls;
			await through.takeSnapshot(id, {}).catch(() => undefined);
			went = dying.gateway.gone;
			const recorded = async () => new Set((await store.snapshots.list()).map(({ ref }) => ref));
			const on = await recorded();
			for (const ref of made.slice(before)) expect(on.has(ref), `${ref}, gone at call ${calls}`).toBe(true);
			await sweep(SAVE_TAKING_MS + SAVE_ADMISSION_LEASE_MS + SNAPSHOT_EXPIRY_EVERY_MS);
			expect(await store.snapshots.list({ state: "creating" }), `swept, gone at call ${calls}`).toEqual([]);
			const left = await recorded();
			for (const ref of made.slice(before)) {
				expect(left.has(ref), `${ref} swept, gone at call ${calls}`).toBe(!released.includes(ref));
			}
			const { latestSnapshotId } = await tom.getSandbox(id);
			if (latestSnapshotId !== undefined) expect((await store.snapshots.get(latestSnapshotId))?.state).toBe("ready");
		}
	});

	it("is no snapshot until it is taken: not listed, named or counted, nor in the way of another's delete", async () => {
		const { store, host, tom, sweep, id } = await taking();
		const first = await tom.takeSnapshot(id, {});
		const second = await tom.takeSnapshot(id, {});
		host.after = async () => {
			host.after = async () => {};
			expect(await store.snapshots.list({ state: "creating" })).toHaveLength(1);
			for (const query of [{}, { sandboxId: id }, { kind: "automatic" as const }]) {
				expect((await tom.listSnapshots(query)).items.map((each) => each.id)).toEqual([second.id, first.id]);
			}
			// The sandbox's newest moves back to one there is.
			await tom.deleteSnapshot(second.id);
			expect((await tom.getSandbox(id)).latestSnapshotId).toBe(first.id);
			await sweep(SAVE_TAKING_MS);
			expect(await store.snapshots.list({ state: "creating" })).toHaveLength(1);
		};
		const taken = await tom.takeSnapshot(id, { description: "by hand", labels: { for: "test" } });
		expect(taken).toMatchObject({ state: "ready", description: "by hand", labels: { for: "test" } });
		expect(await store.snapshots.get(taken.id)).not.toHaveProperty("taking");
		expect((await tom.listSnapshots({ sandboxId: id })).items.map((each) => each.id)).toEqual([taken.id, first.id]);
		expect((await tom.getSandbox(id)).latestSnapshotId).toBe(taken.id);
	});

	it("is taken back once its host is done where its answer is lost, and at once where it is refused", async () => {
		const { store, made, released, host, tom, sweep, id } = await taking();
		host.after = lost;
		expect((await failure(tom.takeSnapshot(id, {}))).code).toBe("unavailable");
		await sweep(SAVE_TAKING_MS);
		expect(released).toEqual([]);
		await sweep(SAVE_ADMISSION_LEASE_MS + SNAPSHOT_EXPIRY_EVERY_MS);
		expect(released).toEqual(made);
		host.after = async () => {
			throw new KantelError("exhausted", "No room on the disk");
		};
		expect((await failure(tom.takeSnapshot(id, {}))).code).toBe("exhausted");
		expect(released).toEqual(made);
		expect(await store.snapshots.list()).toEqual([]);
		expect((await tom.getSandbox(id)).latestSnapshotId).toBeUndefined();
	});

	it("goes with its sandbox, where that is deleted after its answer is lost", async () => {
		const { store, made, released, host, tom, id } = await taking();
		host.after = lost;
		await failure(tom.takeSnapshot(id, {}));
		await tom.deleteSandbox(id);
		expect(released).toEqual(made);
		expect(await store.snapshots.list()).toEqual([]);
	});

	it.each(["given up on", "gone"] as const)("is refused, its bytes going, once its record is %s", async (how) => {
		const { store, made, released, host, tom, sweep, id } = await taking();
		const before = await tom.takeSnapshot(id, {});
		host.after = async () => {
			if (how === "given up on") await sweep(SAVE_TAKING_MS + SAVE_ADMISSION_LEASE_MS + SNAPSHOT_EXPIRY_EVERY_MS);
			else for (const each of await store.snapshots.list({ state: "creating" })) await store.snapshots.delete(each.id);
		};
		expect((await failure(tom.takeSnapshot(id, {}))).code).toBe("conflict");
		expect(released).toContain(made[1]);
		expect((await store.snapshots.list()).map((each) => each.id)).toEqual([before.id]);
		expect((await tom.getSandbox(id)).latestSnapshotId).toBe(before.id);
	});
});
