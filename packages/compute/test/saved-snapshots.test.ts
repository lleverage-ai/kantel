/** Snapshots saved by name: their refs, memory, sizes and uses. */
import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import { type SandboxBackend, stopLeft, type TakenSnapshot } from "../src/backend.ts";
import { attributeSnapshotBytes } from "../src/snapshot-bytes.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";
import { asOlderSave } from "./snapshot-fixture.ts";

describe("sandboxes", () => {
	it("says when its latest snapshot was taken, from the snapshot, for a snapshot taken while it runs and an older record", async () => {
		const { api, tom } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		const taken = await tom.takeSnapshot(sandbox.id, {});
		const running = await tom.getSandbox(sandbox.id);
		expect(running).toMatchObject({ latestSnapshotId: taken.id, latestSnapshotAt: taken.createdAt });
		// A record kept before it had the time: the list and the sandbox read it from the snapshot's own record.
		const stored = await api.store.sandboxes.get(sandbox.id);
		if (stored === undefined) expect.fail("no sandbox");
		const { latestSnapshotAt: _, ...older } = stored;
		await api.store.sandboxes.put(older);
		expect((await tom.getSandbox(sandbox.id)).latestSnapshotAt).toBe(taken.createdAt);
		const listed = (await tom.listSandboxes()).items.find((item) => item.id === sandbox.id);
		expect(listed?.latestSnapshotAt).toBe(taken.createdAt);
	});

	it("saves a stopped or paused sandbox whose stop couldn't save it, and says what memory each snapshot holds", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		let how: "stopped" | "paused" | "apart" = "stopped";
		// The disk its host still has.
		const disks = new Map<string, TakenSnapshot>();
		const backend: SandboxBackend = {
			...stub,
			stop: async (id, options) => {
				const taken = await stub.stop(id, options);
				if (how === "apart") return { ...taken, memory: false, memoryKept: true };
				disks.set(id, taken);
				throw stopLeft(new KantelError("unavailable", "no space left on device"), how);
			},
			takeSnapshot: async (id) => disks.get(id) ?? expect.fail("no disk of it"),
		};
		const { tom } = setup(backend, { store });
		for (how of ["stopped", "paused"] as const) {
			const vm = await tom.createSandbox({ type: "microvm", wait: true });
			const why = "but the stop couldn't be finished: no space left on device";
			await expect(tom.stopSandbox(vm.id, { wait: true, keepMemory: how === "paused" })).rejects.toMatchObject({
				code: "unavailable",
				message: `It is ${how}, its disk kept on its host, ${why}`,
			});
			expect(await tom.getSandbox(vm.id)).toMatchObject({
				state: how,
				reason: `Its disk is kept on its host, ${why}`,
			});
			expect((await tom.getSandbox(vm.id)).latestSnapshotId).toBeUndefined();
			expect(await tom.saveSnapshot({ sandboxId: vm.id, name: how })).toMatchObject({ state: "ready", name: how });
		}
		// A pause that kept its memory, where its snapshot couldn't: a fork from that one gets no memory, and isn't told so.
		how = "apart";
		const vm = await tom.createSandbox({ type: "microvm", wait: true });
		const paused = await tom.stopSandbox(vm.id, { wait: true, keepMemory: true });
		expect(paused.state).toBe("paused");
		expect((await store.snapshots.get(paused.latestSnapshotId ?? ""))?.memory).toBe(false);
	});

	it("says why Kantel stopped a sandbox as well as why its snapshot couldn't be saved", async () => {
		const stub = createStubBackend();
		const backend: SandboxBackend = {
			...stub,
			stop: async (id, options) => {
				await stub.stop(id, options);
				throw stopLeft(new KantelError("exhausted", "the host's disk is full"), "stopped");
			},
		};
		let at = Date.UTC(2026, 0, 1);
		const { api, tom } = setup(backend, { store: createMemoryStore(), now: () => at });
		const vm = await tom.createSandbox({ type: "microvm", wait: true, autoStopMinutes: 5 });
		at += 6 * 60_000;
		await api.service.sweep();
		await api.service.idle();
		expect(await tom.getSandbox(vm.id)).toMatchObject({
			state: "stopped",
			reason:
				"Its auto-stop time came. Its disk is kept on its host, but the stop couldn't be finished: the host's disk is full",
		});
	});

	it("keeps a stopped sandbox's save, and a history entry's, under refs of their own", async () => {
		const store = createMemoryStore();
		const backend = createStubBackend();
		const keep = vi.spyOn(backend, "keepSnapshot");
		const take = vi.spyOn(backend, "takeSnapshot");
		const drop = vi.spyOn(backend, "deleteSnapshot");
		const { tom } = setup(backend, { store });
		const vm = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.writeFile(vm.id, { path: "app.txt", content: "v1" });
		const first = await tom.stopSandbox(vm.id, { wait: true });
		const refOf = async (id: string | undefined) => (await store.snapshots.get(id ?? ""))?.ref;
		const firstRef = await refOf(first.latestSnapshotId);

		// The stopped sandbox's newest snapshot, kept: the save's ref is the kept one, not the stop's.
		const stopped = await tom.saveSnapshot({ name: "stopped", sandboxId: vm.id });
		expect(keep).toHaveBeenCalledTimes(1);
		expect(keep).toHaveBeenLastCalledWith(firstRef);
		const stoppedRef = await refOf(stopped.id);
		expect(stoppedRef).toBe((await keep.mock.results[0]?.value)?.ref);
		expect(stoppedRef).not.toBe(firstRef);
		expect(take).not.toHaveBeenCalled();
		// The stop's entry stays in the history, automatic, on its own ref.
		expect(await store.snapshots.get(first.latestSnapshotId ?? "")).toMatchObject({ kind: "automatic", ref: firstRef });

		// A later run, and a save of the first stop from the history: kept from that entry's ref.
		await tom.resumeSandbox(vm.id, { wait: true });
		await tom.writeFile(vm.id, { path: "app.txt", content: "v2" });
		await tom.stopSandbox(vm.id, { wait: true });
		const history = await tom.saveSnapshot({ name: "history", sandboxId: vm.id, snapshotId: first.latestSnapshotId });
		expect(keep).toHaveBeenLastCalledWith(firstRef);
		const historyRef = await refOf(history.id);
		expect(new Set([firstRef, stoppedRef, historyRef]).size).toBe(3);

		// Deleting the history entry lets its bytes go, and each save keeps its own.
		await tom.deleteSnapshot(first.latestSnapshotId ?? "");
		expect(drop).toHaveBeenLastCalledWith(firstRef);
		for (const saved of [stopped, history]) {
			expect((await tom.readSnapshotFile(saved.id, { path: "app.txt" })).content).toBe("v1");
		}
		// Replacing a save lets its own bytes go, never the history's it was kept from.
		const latestRef = await refOf((await tom.getSandbox(vm.id)).latestSnapshotId);
		const replaced = await tom.saveSnapshot({ name: "history", sandboxId: vm.id, replace: true });
		expect(drop).toHaveBeenLastCalledWith(historyRef);
		expect(drop).not.toHaveBeenCalledWith(latestRef);
		// Deleting the sandbox lets its automatic snapshots' bytes go; the saves' are their own.
		await tom.deleteSandbox(vm.id);
		expect(drop).toHaveBeenLastCalledWith(latestRef);
		expect(drop).not.toHaveBeenCalledWith(stoppedRef);
		expect((await tom.readSnapshotFile(stopped.id, { path: "app.txt" })).content).toBe("v1");
		expect((await tom.readSnapshotFile(replaced.id, { path: "app.txt" })).content).toBe("v2");
	});

	it("keeps a snapshot's labels, and when the state it holds was taken beside when it was saved", async () => {
		let clock = Date.UTC(2026, 10, 6, 9);
		const { tom } = setup(createStubBackend(), { now: () => clock });
		const vm = await tom.createSandbox({ type: "microvm", wait: true });
		const taken = await tom.takeSnapshot(vm.id, { labels: { "git.base": "aaa" } });
		expect(taken).toMatchObject({ labels: { "git.base": "aaa" }, createdAt: clock, takenAt: clock });

		// Saved from the running sandbox: its state is the save's.
		clock += 60_000;
		const live = await tom.saveSnapshot({ name: "live", sandboxId: vm.id, labels: { "git.base": "bbb" } });
		expect(live).toMatchObject({ labels: { "git.base": "bbb" }, createdAt: clock, takenAt: clock });

		// Saved an hour after the sandbox stopped: its state is the stop's, which the save's own time would hide.
		clock += 60_000;
		const stopped = await tom.stopSandbox(vm.id, { wait: true });
		const stoppedAt = (await tom.getSnapshot(stopped.latestSnapshotId ?? "")).createdAt;
		clock += 3_600_000;
		const later = await tom.saveSnapshot({ name: "later", sandboxId: vm.id });
		expect(later.createdAt).toBe(clock);
		expect(later.takenAt).toBe(stoppedAt);
		expect(later.labels).toBeUndefined();
		// One of its history: that entry's time.
		const history = await tom.saveSnapshot({ name: "history", sandboxId: vm.id, snapshotId: taken.id });
		expect(history.takenAt).toBe(taken.createdAt);

		// Read back, one at a time and in the list.
		expect(await tom.getSnapshot(live.id)).toMatchObject({ labels: { "git.base": "bbb" }, takenAt: live.createdAt });
		const listed = (await tom.listSnapshots({ kind: "saved" })).items;
		expect(listed.find((snapshot) => snapshot.id === later.id)?.takenAt).toBe(stoppedAt);

		// Labels are bounded, as a description is.
		const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, "v"]));
		expect((await failure(tom.saveSnapshot({ name: "many", sandboxId: vm.id, labels: many }))).code).toBe("invalid");
		const long = { "git.base": "x".repeat(501) };
		expect((await failure(tom.takeSnapshot(vm.id, { labels: long }))).code).toBe("invalid");
	});

	it("records a kept save's memory as its backend says, and stores none it couldn't keep", async () => {
		const stub = createStubBackend();
		let answer: "pruned" | "refused" = "pruned";
		const backend: SandboxBackend = {
			...stub,
			async keepSnapshot(ref) {
				if (answer === "refused") throw new KantelError("not_supported", "This snapshot's host is too old");
				// A host whose source has lost its memory to pruning.
				const kept = await stub.keepSnapshot?.(ref);
				return kept && { ...kept, memory: false };
			},
		};
		const { tom } = setup(backend);
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const [pause] = (await tom.listSnapshots({ sandboxId: vm.id })).items;
		expect(pause?.memory).toBe(true);
		expect((await tom.saveSnapshot({ name: "pruned", sandboxId: vm.id })).memory).toBe(false);
		answer = "refused";
		expect((await failure(tom.saveSnapshot({ name: "refused", sandboxId: vm.id }))).code).toBe("not_supported");
		expect((await tom.listSnapshots({ kind: "saved" })).items.map((item) => item.name)).toEqual(["pruned"]);
	});

	it("shares its source's ref where the backend never drops a snapshot's bytes on its own", async () => {
		const store = createMemoryStore();
		const { keepSnapshot: _none, ...stub } = createStubBackend();
		const { tom } = setup(stub, { store });
		const vm = await tom.createSandbox({ type: "microvm", wait: true });
		const stopped = await tom.stopSandbox(vm.id, { wait: true });
		const saved = await tom.saveSnapshot({ name: "shared", sandboxId: vm.id });
		expect((await store.snapshots.get(saved.id))?.ref).toBe(
			(await store.snapshots.get(stopped.latestSnapshotId ?? ""))?.ref,
		);
	});

	it("saves a running sandbox's disk only, unless memory is asked for", async () => {
		const backend = createStubBackend();
		const take = vi.spyOn(backend, "takeSnapshot");
		const { tom } = setup(backend);
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.saveSnapshot({ name: "disk-only", sandboxId: vm.id });
		await tom.saveSnapshot({ name: "with-memory", sandboxId: vm.id, memory: true });
		await tom.takeSnapshot(vm.id, {});
		await tom.takeSnapshot(vm.id, { memory: true });
		expect(take.mock.calls.map(([, options]) => options)).toEqual([
			{ memory: false },
			{ memory: true },
			{ memory: false },
			{ memory: true },
		]);
	});

	it("keeps a pause's memory when it is saved, so a sandbox made from the save is its machine too", async () => {
		const { tom } = setup();
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const saved = await tom.saveSnapshot({ name: "paused", sandboxId: vm.id });
		expect(saved).toMatchObject({ memory: true, size: "large" });
		const refused = await failure(
			tom.createSandbox({ type: "microvm", from: "paused", resources: { vcpus: 2, memoryMb: 4096 } }),
		);
		expect(refused.code).toBe("invalid");
		expect((await tom.createSandbox({ from: "paused", size: "large", wait: true })).size).toBe("large");
	});

	it("treats a save made before saves kept memory as holding it when its bytes are a pause's", async () => {
		const store = createMemoryStore();
		const { tom } = setup(createStubBackend(), { store });
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const saved = await tom.saveSnapshot({ name: "old-save", sandboxId: vm.id });
		await asOlderSave(store, saved.id);
		// Reads say what a create from it is held to; a snapshot of the disk alone still says no.
		expect((await tom.getSnapshot(saved.id)).memory).toBe(true);
		const listed = (await tom.listSnapshots({ kind: "saved" })).items.find((item) => item.id === saved.id);
		expect(listed?.memory).toBe(true);
		const other = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.stopSandbox(other.id, { wait: true });
		const disk = await tom.saveSnapshot({ name: "disk-only", sandboxId: other.id });
		expect((await tom.getSnapshot(disk.id)).memory).toBe(false);
		const refused = await failure(
			tom.createSandbox({ type: "microvm", from: "old-save", resources: { vcpus: 2, memoryMb: 4096 } }),
		);
		expect(refused.code).toBe("invalid");
	});

	it("keeps snapshots' sizes as their host measures them now, for every record of the same bytes", async () => {
		const store = createMemoryStore();
		const { api, tom } = setup(createStubBackend(), { store });
		const vm = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const taken = await tom.takeSnapshot(vm.id, {});
		const saved = await tom.saveSnapshot({ name: "golden", sandboxId: vm.id, snapshotId: taken.id });
		const other = await tom.takeSnapshot(vm.id, {});
		// As a host's snapshots are named: `<hostId>/<id>`, the save sharing its source's.
		const ref = `${STUB_HOST_ID}/snap-1`;
		for (const id of [taken.id, saved.id]) {
			await store.snapshots.update(id, (current) => ({ ...current, ref, sizeBytes: 9_999 }));
		}
		// Another host can't say what this one's snapshots take.
		await api.service.recordSnapshotSizes("host_other", [{ ref, sizeBytes: 1 }]);
		expect((await tom.getSnapshot(saved.id)).sizeBytes).toBe(9_999);
		await api.service.recordSnapshotSizes(STUB_HOST_ID, [
			{ ref, sizeBytes: 4_096 },
			{ ref: `${STUB_HOST_ID}/snap-gone`, sizeBytes: 7 },
		]);
		expect((await tom.getSnapshot(taken.id)).sizeBytes).toBe(4_096);
		expect((await tom.getSnapshot(saved.id)).sizeBytes).toBe(4_096);
		expect((await tom.getSnapshot(other.id)).sizeBytes).toBe(other.sizeBytes);
	});

	it("counts each shared file once, for a saved record before an automatic one, then the one recorded first", () => {
		const records = [
			{ ref: "h/auto", kind: "automatic" as const, createdAt: 1, state: "ready" as const },
			{ ref: "h/kept", kind: "saved" as const, createdAt: 2, state: "ready" as const },
			// A manual take: saved on its host, automatic here.
			{ ref: "h/manual", kind: "automatic" as const, createdAt: 3, state: "ready" as const },
			{ ref: "h/older", kind: "automatic" as const, createdAt: 0, state: "ready" as const },
		];
		const unique = new Map([
			["h/auto", 10],
			["h/kept", 4],
			["h/manual", 6],
			["h/older", 1],
		]);
		const sizes = attributeSnapshotBytes(records, unique, [
			{ refs: ["h/auto", "h/kept"], bytes: 100 },
			{ refs: ["h/manual", "h/older"], bytes: 50 },
			// Held by nothing recorded: counted for none.
			{ refs: ["h/gone", "h/lost"], bytes: 7 },
		]);
		expect(Object.fromEntries(sizes)).toEqual({ "h/auto": 10, "h/kept": 104, "h/manual": 6, "h/older": 51 });
	});

	it("records a kept copy's size as the next refresh counts it", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		const source = `${STUB_HOST_ID}/snap-auto`;
		const kept = `${STUB_HOST_ID}/snap-kept`;
		// A host that keeps by linking: the copy's 100 bytes of disk are its source's file.
		const backend: SandboxBackend = {
			...stub,
			keepSnapshot: async () => ({
				ref: kept,
				sizeBytes: 104,
				uniqueBytes: 4,
				shared: [{ refs: [source, kept], bytes: 100 }],
			}),
		};
		const { api, tom } = setup(backend, { store });
		const vm = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const taken = await tom.takeSnapshot(vm.id, {});
		await store.snapshots.update(taken.id, (current) => ({ ...current, ref: source }));
		const saved = await tom.saveSnapshot({ name: "golden", sandboxId: vm.id, snapshotId: taken.id });
		expect(saved.sizeBytes).toBe(104);
		await api.service.recordSnapshotSizes(
			STUB_HOST_ID,
			[
				{ ref: source, sizeBytes: 110, uniqueBytes: 10 },
				{ ref: kept, sizeBytes: 104, uniqueBytes: 4 },
			],
			[{ refs: [source, kept], bytes: 100 }],
		);
		expect((await tom.getSnapshot(saved.id)).sizeBytes).toBe(104);
		// Its source, automatic, is left what is its own.
		expect((await tom.getSnapshot(taken.id)).sizeBytes).toBe(10);
		// Each keeps its full size too, shared files included, which a host's limit on saved bytes counts.
		expect((await store.snapshots.get(saved.id))?.fullSizeBytes).toBe(104);
		expect((await store.snapshots.get(taken.id))?.fullSizeBytes).toBe(110);

		// A host with isolates too: their snapshots say nothing of what is their own, and keep their reported size, while
		// the microVM ones are still counted by their shared files.
		const isolate = await tom.createSandbox({ type: "isolate", autoStopMinutes: null, wait: true });
		const iso = await tom.takeSnapshot(isolate.id, {});
		const isoRef = `${STUB_HOST_ID}/snap-isolate`;
		await store.snapshots.update(iso.id, (current) => ({ ...current, ref: isoRef }));
		await api.service.recordSnapshotSizes(
			STUB_HOST_ID,
			[
				{ ref: source, sizeBytes: 110, uniqueBytes: 10 },
				{ ref: kept, sizeBytes: 104, uniqueBytes: 4 },
				{ ref: isoRef, sizeBytes: 77 },
			],
			[{ refs: [source, kept], bytes: 100 }],
		);
		expect((await tom.getSnapshot(saved.id)).sizeBytes).toBe(104);
		expect((await tom.getSnapshot(taken.id)).sizeBytes).toBe(10);
		expect((await tom.getSnapshot(iso.id)).sizeBytes).toBe(77);
	});

	it("records a replacement's size without the save it replaces, which shares its files", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		const source = `${STUB_HOST_ID}/snap-auto`;
		let keeps = 0;
		// Each keep links the source's 100 bytes of disk: every kept copy shares them with it, and with each other.
		const backend: SandboxBackend = {
			...stub,
			keepSnapshot: async () => {
				keeps += 1;
				const refs = [source, ...Array.from({ length: keeps }, (_, at) => `${STUB_HOST_ID}/snap-kept-${at + 1}`)];
				return {
					ref: `${STUB_HOST_ID}/snap-kept-${keeps}`,
					sizeBytes: 104,
					uniqueBytes: 4,
					shared: [{ refs, bytes: 100 }],
				};
			},
		};
		const { tom } = setup(backend, { store });
		const vm = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const taken = await tom.takeSnapshot(vm.id, {});
		await store.snapshots.update(taken.id, (current) => ({ ...current, ref: source }));
		const first = await tom.saveSnapshot({ name: "golden", sandboxId: vm.id, snapshotId: taken.id });
		expect(first.sizeBytes).toBe(104);
		// The replacement keeps the shared files once the first goes: they are its.
		const replaced = await tom.saveSnapshot({ name: "golden", sandboxId: vm.id, snapshotId: taken.id, replace: true });
		expect(replaced.sizeBytes).toBe(104);
	});

	it("counts the sandboxes made or forked from a snapshot as its uses, deleted ones included", async () => {
		const { tom } = setup();
		const vm = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const saved = await tom.saveSnapshot({ name: "golden", sandboxId: vm.id });
		expect(saved.uses).toBe(0);
		const first = await tom.createSandbox({ from: "golden", wait: true });
		await tom.createSandbox({ from: "golden", wait: true });
		await tom.deleteSandbox(first.id);
		const listed = (await tom.listSnapshots({ kind: "saved" })).items.find((item) => item.id === saved.id);
		expect(listed?.uses).toBe(2);
		expect((await tom.getSnapshot(saved.id)).uses).toBe(2);
		const taken = await tom.takeSnapshot(vm.id, {});
		await tom.forkSandbox(vm.id, { snapshotId: taken.id, wait: true });
		expect((await tom.getSnapshot(taken.id)).uses).toBe(1);
	});

	it("keeps an older save holding memory once the pause it shares bytes with is deleted", async () => {
		const store = createMemoryStore();
		const { tom } = setup(createStubBackend(), { store });
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const [pause] = (await tom.listSnapshots({ sandboxId: vm.id })).items;
		const saved = await tom.saveSnapshot({ name: "old-save", sandboxId: vm.id });
		if (pause === undefined) throw new Error("no pause");
		await asOlderSave(store, saved.id);
		// The source resumes, and its pause is deleted: the save is the bytes' last record.
		await tom.resumeSandbox(vm.id, { wait: true });
		await tom.deleteSnapshot(pause.id);
		expect((await store.snapshots.get(saved.id))?.memory).toBe(true);
		expect((await tom.getSnapshot(saved.id)).memory).toBe(true);
		const listed = (await tom.listSnapshots({ kind: "saved" })).items.find((item) => item.id === saved.id);
		expect(listed?.memory).toBe(true);
		const before = (await tom.listSandboxes({ all: true })).items.length;
		const refused = await failure(
			tom.createSandbox({ type: "microvm", from: "old-save", resources: { vcpus: 2, memoryMb: 4096 } }),
		);
		expect(refused.code).toBe("invalid");
		expect((await tom.listSandboxes({ all: true })).items).toHaveLength(before);
	});

	it("keeps an older save holding memory when its sandbox is deleted, and its own size when hosts stop naming it", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		let dropLarge = false;
		const backend: SandboxBackend = {
			...stub,
			capabilities: async () => {
				const read = await stub.capabilities();
				if (!dropLarge) return read;
				const offered = <T extends { readonly name: string }>(sizes: readonly T[]) =>
					sizes.filter((size) => size.name !== "large");
				return {
					...read,
					sizes: offered(read.sizes),
					hosts: read.hosts.map((host) => ({ ...host, ...(host.sizes ? { sizes: offered(host.sizes) } : {}) })),
				};
			},
		};
		const { tom } = setup(backend, { store });
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const saved = await tom.saveSnapshot({ name: "old-save", sandboxId: vm.id });
		await asOlderSave(store, saved.id);
		// Deleting the sandbox forgets its pause and detaches the save, which keeps the flag it was just given.
		await tom.deleteSandbox(vm.id);
		expect(await store.snapshots.get(saved.id)).toMatchObject({ memory: true });
		expect((await store.snapshots.get(saved.id))?.sandboxId).toBeUndefined();
		expect((await tom.getSnapshot(saved.id)).memory).toBe(true);
		// The hosts stop naming its size: asking for it by name is still its own machine.
		dropLarge = true;
		const made = await tom.createSandbox({ type: "microvm", from: "old-save", size: "large", wait: true });
		expect(made).toMatchObject({ size: "large", state: "running" });
	});
});
