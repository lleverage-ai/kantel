/** A host's limit on what an account keeps in saved snapshots there. */
import type { KantelApiError } from "@kantel/api/sdk";
import { describe, expect, it } from "vitest";
import { SAVE_ADMISSION_LEASE_MS, SNAPSHOT_EXPIRY_EVERY_MS } from "../src/snapshots/snapshot-bytes.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { STUB_HOST_ID } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";
import { refOf, sizedBackend } from "./snapshot-fixture.ts";
import { STORES, sqlTimeout } from "./stores-fixture.ts";

const MiB = 2 ** 20;

describe("hosts", () => {
	it("refuses a save past a host's limit on each account's saved snapshots, set by its admin", async () => {
		const store = createMemoryStore();
		const { backend, next, released, takes } = sizedBackend();
		const { root, tom, ann } = setup(backend, { store });
		const sandbox = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		next.bytes = 40 * MiB;
		const first = await tom.saveSnapshot({ name: "first", sandboxId: sandbox.id });
		expect(first.sizeBytes).toBe(40 * MiB);
		expect((await failure(tom.updateHost(STUB_HOST_ID, { savedSnapshotBytesLimit: 1 }))).code).toBe("forbidden");
		const limited = await root.updateHost(STUB_HOST_ID, { savedSnapshotBytesLimit: 50 * MiB });
		expect(limited.savedSnapshotBytesLimit).toBe(50 * MiB);
		// Another write keeps it.
		expect((await root.updateHost(STUB_HOST_ID, { name: "renamed" })).savedSnapshotBytesLimit).toBe(50 * MiB);

		// A history entry's copy of another 20 MiB would take it past: refused, and the copy's bytes go again, while the
		// entry's stay.
		const taken = await tom.takeSnapshot(sandbox.id, {});
		const takenRef = await refOf(store, taken.id);
		const firstRef = await refOf(store, first.id);
		next.bytes = 20 * MiB;
		const refused = await failure(tom.saveSnapshot({ name: "second", sandboxId: sandbox.id, snapshotId: taken.id }));
		expect(refused.code).toBe("exhausted");
		expect(refused.message).toContain("50 MiB of saved snapshots on this host");
		expect(refused.message).toContain("has 40 MiB; this one is 20 MiB");
		expect(released).toHaveLength(1);
		expect(released).not.toContain(takenRef);
		expect((await store.snapshots.list()).filter((snapshot) => snapshot.name === "second")).toEqual([]);
		expect((await tom.getSnapshot(taken.id)).state).toBe("ready");

		// Replacing the first with it fits: the first's bytes go.
		const replaced = await tom.saveSnapshot({
			name: "first",
			sandboxId: sandbox.id,
			snapshotId: taken.id,
			replace: true,
		});
		expect(replaced.name).toBe("first");
		expect(released).toContain(firstRef);
		// Another account's saves count against its own.
		const own = await ann.createSandbox({ autoStopMinutes: null, wait: true });
		next.bytes = 45 * MiB;
		await ann.saveSnapshot({ name: "anns", sandboxId: own.id });

		// The limit reached: a save of a running sandbox's state now is refused before it's taken.
		await store.snapshots.update(replaced.id, (current) => ({
			...current,
			sizeBytes: 50 * MiB,
			fullSizeBytes: 50 * MiB,
		}));
		const before = takes.count;
		expect((await failure(tom.saveSnapshot({ name: "third", sandboxId: sandbox.id }))).code).toBe("exhausted");
		expect(takes.count).toBe(before);

		// Removed, saves go through again.
		const unlimited = await root.updateHost(STUB_HOST_ID, { savedSnapshotBytesLimit: null });
		expect(unlimited.savedSnapshotBytesLimit).toBeUndefined();
		expect((await tom.saveSnapshot({ name: "third", sandboxId: sandbox.id })).name).toBe("third");
	});

	/**
	 * A host whose keeps link an entry's 60 MiB of files into each copy, 1 MiB of each copy its own: a keep's answer
	 * names, as a host does, only the snapshots still there (none whose bytes were deleted).
	 */
	async function linkingCopies() {
		const store = createMemoryStore();
		const sized = sizedBackend();
		const { root, tom } = setup(sized.backend, { store });
		const sandbox = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const entry = await tom.takeSnapshot(sandbox.id, {});
		const entryRef = await refOf(store, entry.id);
		const copies: string[] = [];
		sized.next.bytes = 61 * MiB;
		sized.next.unique = MiB;
		sized.next.shared = (ref) => {
			copies.push(ref);
			const there = copies.filter((copy) => !sized.released.includes(copy));
			return [{ refs: [entryRef, ...there], bytes: 60 * MiB }];
		};
		const copy = (name: string, replace = false) =>
			tom.saveSnapshot({ name, sandboxId: sandbox.id, snapshotId: entry.id, ...(replace ? { replace } : {}) });
		const limit = (mib: number | null) =>
			root.updateHost(STUB_HOST_ID, { savedSnapshotBytesLimit: mib === null ? null : mib * MiB });
		return { ...sized, store, tom, sandbox, copy, limit };
	}

	it("counts each save at its full size: copies that share files count apart", async () => {
		const { store, released, copy, limit } = await linkingCopies();
		await limit(100);
		const first = await copy("first");
		// Its size counts the files it shares (it holds them); its full size is the same 61 MiB.
		expect(first.sizeBytes).toBe(61 * MiB);
		// A second copy sharing the same 60 MiB counts its full 61 MiB too: 122 MiB, past 100.
		const refused = await failure(copy("second"));
		expect(refused.code).toBe("exhausted");
		expect(refused.message).toContain("has 61 MiB; this one is 61 MiB");
		expect(released).toHaveLength(1);
		expect((await store.snapshots.list()).filter((snapshot) => snapshot.name === "second")).toEqual([]);
		// Up to 122 MiB, both fit.
		await limit(122);
		const second = await copy("second");
		expect(second.state).toBe("ready");
	});

	it("reads the full size of a save recorded before full sizes were from its host, refusing when it can't", async () => {
		const { store, next, measured, takes, tom, sandbox, copy, limit } = await linkingCopies();
		// A holds the 60 MiB both copies share; B, beside it, was recorded at its own 1 MiB, before full sizes were.
		const a = await copy("a");
		const b = await copy("b");
		const bRef = await refOf(store, b.id);
		for (const old of [a, b]) {
			await store.snapshots.update(old.id, ({ fullSizeBytes: _, ...current }) => current);
		}
		await tom.deleteSnapshot(a.id);
		await limit(100);
		// An unrelated 70 MiB would fit were B counted at 1 MiB; the host says it takes 61, so it doesn't.
		measured.sizes = new Map([[bRef, 61 * MiB]]);
		next.bytes = 70 * MiB;
		next.unique = undefined;
		const refused = await failure(tom.saveSnapshot({ name: "big", sandboxId: sandbox.id }));
		expect(refused.code).toBe("exhausted");
		expect(refused.message).toContain("has 61 MiB; this one is 70 MiB");
		expect((await store.snapshots.get(b.id))?.fullSizeBytes).toBe(61 * MiB);
		// A host that can't answer refuses the save, nothing taken, rather than count less.
		await store.snapshots.update(b.id, ({ fullSizeBytes: _, ...current }) => current);
		measured.offline = true;
		const before = takes.count;
		expect((await failure(tom.saveSnapshot({ name: "big", sandboxId: sandbox.id }))).code).toBe("unavailable");
		expect(takes.count).toBe(before);
		// With no limit, the host isn't asked.
		await limit(null);
		expect((await tom.saveSnapshot({ name: "big", sandboxId: sandbox.id })).state).toBe("ready");
	});

	it("counts a save still being admitted at its full size, and frees it once withdrawn", async () => {
		const { store, backend, copy, limit } = await linkingCopies();
		const first = await copy("first");
		// The first still being admitted (on another gateway, say): it counts, so a second copy doesn't fit 100 MiB.
		await store.snapshots.update(first.id, (current) => ({ ...current, state: "creating" }));
		await limit(100);
		expect((await failure(copy("second"))).message).toContain("has 61 MiB; this one is 61 MiB");
		// Withdrawn, its bytes deleted: the second fits.
		await backend.deleteSnapshot(await refOf(store, first.id));
		await store.snapshots.delete(first.id);
		expect((await copy("second")).state).toBe("ready");
	});

	it("counts the bytes a save shares with its source once, on a host that can't keep copies", async () => {
		const store = createMemoryStore();
		const { backend, released } = sizedBackend({ oldHost: true });
		const { root, tom } = setup(backend, { store });
		const sandbox = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const entry = await tom.takeSnapshot(sandbox.id, {});
		const other = await tom.takeSnapshot(sandbox.id, {});
		await store.snapshots.update(entry.id, (current) => ({ ...current, sizeBytes: 40 * MiB }));
		await store.snapshots.update(other.id, (current) => ({ ...current, sizeBytes: 20 * MiB }));
		await root.updateHost(STUB_HOST_ID, { savedSnapshotBytesLimit: 50 * MiB });
		// Both saves of the entry share its ref: 40 MiB in all.
		await tom.saveSnapshot({ name: "one", sandboxId: sandbox.id, snapshotId: entry.id });
		await tom.saveSnapshot({ name: "two", sandboxId: sandbox.id, snapshotId: entry.id });
		// Refused, a save sharing its source's bytes leaves them be.
		expect((await failure(tom.saveSnapshot({ name: "three", sandboxId: sandbox.id, snapshotId: other.id }))).code).toBe(
			"exhausted",
		);
		expect(released).toEqual([]);
		expect((await tom.getSnapshot(other.id)).state).toBe("ready");
		expect((await store.snapshots.list()).filter((snapshot) => snapshot.name === "three")).toEqual([]);
	});

	it("takes back a save its gateway left being admitted, once its lease is past, freeing its bytes", async () => {
		const memory = createMemoryStore();
		// The gateway dies once the save is stored `creating` with its bytes: nothing it writes after lands.
		const died = { yes: false };
		const store: ComputeStore = {
			...memory,
			snapshots: {
				...memory.snapshots,
				put: async (record) => {
					if (died.yes) throw new Error("the gateway died");
					await memory.snapshots.put(record);
				},
				update: async (id, change) => {
					if (died.yes) throw new Error("the gateway died");
					const written = await memory.snapshots.update(id, change);
					if (written?.state === "creating") died.yes = true;
					return written;
				},
			},
			admitSavedSnapshot: async (saving, admit) => {
				if (died.yes) throw new Error("the gateway died");
				return memory.admitSavedSnapshot(saving, admit);
			},
		};
		const { backend, next, released } = sizedBackend();
		const clock = { at: Date.UTC(2026, 0, 1) };
		const dying = setup(backend, { store, now: () => clock.at });
		const sandbox = await dying.tom.createSandbox({ autoStopMinutes: null, wait: true });
		await dying.root.updateHost(STUB_HOST_ID, { savedSnapshotBytesLimit: 50 * MiB });
		next.bytes = 40 * MiB;
		await failure(dying.tom.saveSnapshot({ name: "lost", sandboxId: sandbox.id }));
		const [left] = (await memory.snapshots.list()).filter((snapshot) => snapshot.name === "lost");
		expect(left?.state).toBe("creating");

		// Another gateway: the stranded save counts against the limit while its lease runs.
		const { api, tom } = setup(backend, { store: memory, now: () => clock.at });
		next.bytes = 20 * MiB;
		expect((await failure(tom.saveSnapshot({ name: "next", sandboxId: sandbox.id }))).code).toBe("exhausted");
		clock.at += SAVE_ADMISSION_LEASE_MS - 60_000;
		await api.service.sweep();
		await api.service.idle();
		expect((await memory.snapshots.get(left?.id ?? ""))?.state).toBe("creating");
		// Past it, the sweep takes it back, its bytes with it, and the next save fits.
		clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
		await api.service.sweep();
		await api.service.idle();
		expect(released).toContain(left?.ref);
		expect(await memory.snapshots.get(left?.id ?? "")).toBeUndefined();
		expect((await tom.saveSnapshot({ name: "next", sandboxId: sandbox.id })).state).toBe("ready");
	});

	it("fails an admission the sweep took back meanwhile, its bytes released once", async () => {
		const memory = createMemoryStore();
		// The admission's read of the host's limit waits, once the save is stored `creating`.
		let stored = false;
		let resume = () => {};
		const held = new Promise<void>((resolve) => {
			resume = resolve;
		});
		let waiting = false;
		const store: ComputeStore = {
			...memory,
			snapshots: {
				...memory.snapshots,
				update: async (id, change) => {
					const written = await memory.snapshots.update(id, change);
					if (written?.state === "creating") stored = true;
					return written;
				},
			},
			hosts: {
				...memory.hosts,
				get: async (id) => {
					if (stored) {
						stored = false;
						waiting = true;
						await held;
					}
					return memory.hosts.get(id);
				},
			},
		};
		const { backend, next, released } = sizedBackend();
		const clock = { at: Date.UTC(2026, 0, 1) };
		const { api, root, tom } = setup(backend, { store, now: () => clock.at });
		const sandbox = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		await root.updateHost(STUB_HOST_ID, { savedSnapshotBytesLimit: 50 * MiB });
		next.bytes = 10 * MiB;
		const saving = failure(tom.saveSnapshot({ name: "slow", sandboxId: sandbox.id }));
		while (!waiting) await new Promise((resolve) => setTimeout(resolve, 5));
		const [record] = (await memory.snapshots.list()).filter((snapshot) => snapshot.name === "slow");
		clock.at += SAVE_ADMISSION_LEASE_MS + SNAPSHOT_EXPIRY_EVERY_MS;
		await api.service.sweep();
		await api.service.idle();
		expect(released).toEqual([record?.ref]);
		resume();
		expect((await saving).code).toBe("conflict");
		expect(released).toEqual([record?.ref]);
		expect((await memory.snapshots.list()).filter((snapshot) => snapshot.name === "slow")).toEqual([]);
	});

	it("keeps a refused save's bytes recorded until its host deletes them, and tries again", async () => {
		const store = createMemoryStore();
		const { backend, next, released, failing } = sizedBackend();
		const clock = { at: Date.UTC(2026, 0, 1) };
		// An account may keep one saved snapshot: a refused save still settling doesn't count as one.
		const { api, root, tom } = setup(backend, { store, now: () => clock.at, limits: { savedSnapshots: 1 } });
		const sandbox = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		await root.updateHost(STUB_HOST_ID, { savedSnapshotBytesLimit: 10 * MiB });
		next.bytes = 20 * MiB;
		failing.deletes = true;
		expect((await failure(tom.saveSnapshot({ name: "big", sandboxId: sandbox.id }))).code).toBe("exhausted");
		// The host couldn't delete them: the record stays, settling, counted for nothing and not in the name's way.
		const [left] = (await store.snapshots.list()).filter((snapshot) => snapshot.name === "big");
		expect(left?.state).toBe("deleting");
		expect(left?.retiring?.settling).toBe(true);
		next.bytes = 5 * MiB;
		failing.deletes = false;
		const fits = await tom.saveSnapshot({ name: "big", sandboxId: sandbox.id });
		expect(fits.state).toBe("ready");
		// Its name names the new one, not the one being deleted.
		const made = await tom.createSandbox({ from: "big", autoStopMinutes: null, wait: true });
		expect(made.state).toBe("running");
		// The sweep deletes them once the host can, even with expiry off.
		clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
		await api.service.sweep();
		await api.service.idle();
		expect(released).toContain(left?.ref);
		expect(await store.snapshots.get(left?.id ?? "")).toBeUndefined();
		expect((await tom.getSnapshot(fits.id)).state).toBe("ready");
	});
});

describe.each(STORES)("saves at once against a host's limit, stored $name", sqlTimeout, ({ make }) => {
	it("never lets saves on two gateways at once past the limit together, and releases the refused ones' bytes", async () => {
		const store = await make();
		const { backend, next, released, takes } = sizedBackend();
		const one = setup(backend, { store });
		const two = setup(backend, { store });
		const a = await one.tom.createSandbox({ autoStopMinutes: null, wait: true });
		const b = await two.tom.createSandbox({ autoStopMinutes: null, wait: true });
		next.bytes = 40 * MiB;
		await one.tom.saveSnapshot({ name: "base", sandboxId: a.id });
		await one.root.updateHost(STUB_HOST_ID, { savedSnapshotBytesLimit: 50 * MiB });

		// Two live saves of 8 MiB, each through its own gateway, both taken before either is stored: only one fits.
		next.bytes = 8 * MiB;
		const before = takes.count;
		let open = () => {};
		takes.gate = new Promise((resolve) => {
			open = resolve;
		});
		const saving = Promise.allSettled([
			one.tom.saveSnapshot({ name: "a", sandboxId: a.id }),
			two.tom.saveSnapshot({ name: "b", sandboxId: b.id }),
		]);
		while (takes.count < before + 2) await new Promise((resolve) => setTimeout(resolve, 5));
		open();
		const results = await saving;
		const saved = results.filter((result) => result.status === "fulfilled");
		const refused = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
		expect(saved.length).toBeLessThanOrEqual(1);
		expect(refused.length).toBeGreaterThanOrEqual(1);
		for (const reason of refused) expect((reason as KantelApiError).code).toBe("exhausted");
		const kept = (await store.snapshots.list({ kind: "saved" })).filter((snapshot) => snapshot.state !== "deleting");
		expect(kept.every((snapshot) => snapshot.state === "ready")).toBe(true);
		expect(kept.reduce((total, snapshot) => total + (snapshot.sizeBytes ?? 0), 0)).toBeLessThanOrEqual(50 * MiB);
		// Each refused one's new bytes went again, and its record with them.
		expect(released).toHaveLength(refused.length);
		expect(await store.snapshots.list({ state: "deleting" })).toEqual([]);
	});
});
