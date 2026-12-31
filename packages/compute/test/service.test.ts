import { createKantelClient, type KantelApiError } from "@kantel/api/sdk";
import { AUTOMATIC_SNAPSHOT_TTL_MS, KantelError } from "@kantel/contracts";
import { pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SandboxBackend, SharedSnapshotBytes, TakenSnapshot } from "../src/backend.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import {
	attributeSnapshotBytes,
	RETIRE_LEASE_MS,
	SAVE_ADMISSION_LEASE_MS,
	SNAPSHOT_EXPIRY_EVERY_MS,
} from "../src/snapshot-bytes.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { BASE_URL, failure, opened, PEOPLE, setup } from "./service-fixture.ts";

const MiB = 2 ** 20;

/** A snapshot's ref on its backend; fails the test when it has none. */
async function refOf(store: ComputeStore, snapshotId: string): Promise<string> {
	const ref = (await store.snapshots.get(snapshotId))?.ref;
	if (ref === undefined) throw new Error(`no ref for ${snapshotId}`);
	return ref;
}

/**
 * The stub, its keeps and live saves `next.bytes` big (and with `next.unique`, that much their own and the files
 * `next.shared` names shared), recording the refs it deletes and counting live saves. `oldHost`: no `snapshot.keep`,
 * so a save shares its source's bytes. `failing.deletes`: a delete fails, as with its host away. `gate`: a live save
 * waits for it.
 */
function sizedBackend(options: { oldHost?: boolean } = {}) {
	const stub = createStubBackend();
	const next: { bytes: number; unique?: number; shared: (ref: string) => SharedSnapshotBytes[] } = {
		bytes: 0,
		shared: () => [],
	};
	const released: string[] = [];
	const failing = { deletes: false };
	const takes = { count: 0, gate: undefined as Promise<void> | undefined };
	// What the host says each snapshot takes in full now (`snapshotSizes`), or that it can't answer.
	const measured = { sizes: undefined as Map<string, number> | undefined, offline: false };
	const sized = (taken: TakenSnapshot): TakenSnapshot => ({
		...taken,
		sizeBytes: next.bytes,
		...(next.unique === undefined ? {} : { uniqueBytes: next.unique, shared: next.shared(taken.ref) }),
	});
	const { keepSnapshot, ...withoutKeep } = stub;
	const backend: SandboxBackend = {
		...withoutKeep,
		...(options.oldHost === true || keepSnapshot === undefined
			? {}
			: { keepSnapshot: async (ref: string) => sized((await keepSnapshot(ref)) ?? { ref, sizeBytes: 0 }) }),
		takeSnapshot: async (sandboxId, taking) => {
			takes.count += 1;
			const taken = sized(await stub.takeSnapshot(sandboxId, taking));
			await takes.gate;
			return taken;
		},
		snapshotSizes: async () => {
			if (measured.offline) throw new KantelError("unavailable", "The host is away");
			return measured.sizes;
		},
		deleteSnapshot: async (ref) => {
			if (failing.deletes) throw new KantelError("unavailable", "The host is away");
			released.push(ref);
			await stub.deleteSnapshot(ref);
		},
	};
	return { backend, next, released, failing, takes, measured };
}

/**
 * A save of a stopped sandbox as an older control plane stored it: its pause's bytes (the pause's ref, shared), said to
 * hold no memory. Saves now keep their own ref (`keepSnapshot`), so the records sharing one are older ones.
 */
async function asOlderSave(store: ReturnType<typeof createMemoryStore>, savedId: string): Promise<void> {
	const stored = await store.snapshots.get(savedId);
	if (stored?.sandboxId === undefined) throw new Error("no saved snapshot");
	const sandbox = await store.sandboxes.get(stored.sandboxId);
	const pause =
		sandbox?.latestSnapshotId === undefined ? undefined : await store.snapshots.get(sandbox.latestSnapshotId);
	if (pause?.ref === undefined) throw new Error("no pause");
	await store.snapshots.put({ ...stored, ref: pause.ref, memory: false });
}

describe("sandboxes", () => {
	it("creates an isolate, runs a command and reads, writes and lists files", async () => {
		const { tom } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		expect(sandbox.type).toBe("isolate");
		expect(sandbox.state).toBe("running");
		expect(sandbox.visibility).toBe("private");
		expect(sandbox.stopsAt).toBeTypeOf("number");

		const command = await tom.runCommand(sandbox.id, { command: "echo hello > f.txt && cat f.txt" });
		expect(command.state).toBe("exited");
		expect(command.exitCode).toBe(0);
		expect(command.stdout).toBe("hello\n");
		expect((await tom.listCommands(sandbox.id)).items.map((item) => item.id)).toEqual([command.id]);
		// An isolate keeps only /workspace, so its commands start there, and relative paths are from there.
		expect(command.cwd).toBe("/workspace");
		expect((await tom.runCommand(sandbox.id, { command: "pwd; echo $HOME" })).stdout).toBe("/workspace\n/workspace\n");
		expect((await tom.runCommand(sandbox.id, { command: "pwd", cwd: "notes" })).cwd).toBe("/workspace/notes");

		const read = await tom.readFile(sandbox.id, { path: "f.txt" });
		expect(read).toMatchObject({ path: "/workspace/f.txt", encoding: "utf8", content: "hello\n", size: 6 });

		const written = await tom.writeFile(sandbox.id, { path: "notes/todo.md", content: "# To do" });
		expect(written).toMatchObject({ path: "/workspace/notes/todo.md", kind: "file", size: 7 });
		const listing = await tom.listFiles(sandbox.id, { path: "notes" });
		expect(listing.items.map((entry) => entry.name)).toEqual(["todo.md"]);
		const encoded = await tom.readFile(sandbox.id, { path: "/workspace/notes/todo.md", encoding: "base64" });
		expect(atob(encoded.content)).toBe("# To do");

		await tom.deleteFile(sandbox.id, { path: "notes/todo.md" });
		expect((await failure(tom.readFile(sandbox.id, { path: "notes/todo.md" }))).code).toBe("not_found");
	});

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

	it("forks, saves a named snapshot, creates from it and deletes for good", async () => {
		const { tom } = setup();
		const source = await tom.createSandbox({ name: "source", wait: true });
		await tom.writeFile(source.id, { path: "app.txt", content: "v1" });

		const forks = await tom.forkSandbox(source.id, { count: 2, wait: true });
		expect(forks.items).toHaveLength(2);
		for (const fork of forks.items) {
			expect(fork.state).toBe("running");
			expect(fork.source?.sandboxId).toBe(source.id);
			expect((await tom.readFile(fork.id, { path: "app.txt" })).content).toBe("v1");
		}

		const saved = await tom.saveSnapshot({ name: "base", sandboxId: source.id });
		expect(saved).toMatchObject({ kind: "saved", name: "base", trigger: "save" });
		// Who saved it, as the list answers it too.
		expect(saved.createdBy).toMatchObject({ kind: "user", id: "usr_tom" });
		expect((await tom.listSnapshots({ kind: "saved" })).items[0]?.createdBy).toEqual(saved.createdBy);
		expect((await failure(tom.saveSnapshot({ name: "base", sandboxId: source.id }))).code).toBe("conflict");

		const fromSaved = await tom.createSandbox({ from: "base", wait: true });
		expect(fromSaved.source?.snapshotId).toBe(saved.id);
		expect((await tom.readFile(fromSaved.id, { path: "app.txt" })).content).toBe("v1");

		await tom.stopSandbox(source.id, { wait: true });
		const deleted = await tom.deleteSandbox(source.id);
		expect(deleted.state).toBe("deleted");
		expect((await tom.getSandbox(source.id)).state).toBe("deleted");
		expect((await failure(tom.runCommand(source.id, { command: "true" }))).code).toBe("not_found");
		expect((await tom.listSandboxes({ all: true })).items.map((item) => item.id)).not.toContain(source.id);
		expect((await tom.listSnapshots({ sandboxId: source.id })).items).toEqual([]);
		const kept = await tom.listSnapshots({ kind: "saved" });
		expect(kept.items.map((item) => item.id)).toEqual([saved.id]);
		expect(kept.items[0]?.sandboxId).toBeUndefined();
	});

	it("answers the first sandbox again for a repeated idempotency key", async () => {
		const { tom } = setup();
		const first = await tom.createSandbox({ name: "once" }, { idempotencyKey: "create-1" });
		const again = await tom.createSandbox({ name: "once" }, { idempotencyKey: "create-1" });
		expect(again.id).toBe(first.id);
		const named = (await tom.listSandboxes({ all: true })).items.filter((item) => item.name === "once");
		expect(named).toHaveLength(1);
	});

	it("refuses microVM-only features on an isolate and gives them to a microVM", async () => {
		const { tom } = setup();
		const isolate = await tom.createSandbox({ wait: true });
		const refused = await failure(tom.openSsh(isolate.id, {}));
		expect(refused.status).toBe(501);
		expect(refused.code).toBe("not_supported");
		expect((await failure(tom.stopSandbox(isolate.id, { keepMemory: true }))).code).toBe("not_supported");

		const vm = await tom.createSandbox({ type: "microvm", wait: true });
		expect(vm.size).toBe("default");
		const ssh = await tom.openSsh(vm.id, {});
		expect(ssh.command).toContain("ssh");
		const port = await tom.exposePort(vm.id, { port: 3000 });
		expect(port.url).toBe(`http://3000-${vm.subdomain}.sandbox.localhost`);
		const paused = await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		expect(paused.state).toBe("paused");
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

	it("refuses forks of a pause at another size before storing any", async () => {
		const { tom } = setup();
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const before = (await tom.listSandboxes({ all: true })).items.length;
		expect((await failure(tom.forkSandbox(vm.id, { size: "small", count: 2 }))).code).toBe("invalid");
		expect((await tom.listSandboxes({ all: true })).items).toHaveLength(before);
		const [fork] = (await tom.forkSandbox(vm.id, { size: "large", wait: true })).items;
		expect(fork?.size).toBe("large");
	});

	it("gives a fork its source's machine from the moment it is made, a custom shape too, not only once it runs", async () => {
		const stub = createStubBackend();
		// Forks are held as a host copying a big machine holds them, so they can be read while they start.
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const backend: SandboxBackend = {
			...stub,
			fork: async (source, targets) => {
				await held;
				return stub.fork(source, targets);
			},
		};
		const { tom } = setup(backend);
		const custom = await tom.createSandbox({ type: "microvm", resources: { vcpus: 4, memoryMb: 16_384 }, wait: true });
		const preset = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		// Stopped before any fork is held: a source's stop waits for its live forks.
		const cold = await tom.createSandbox({ type: "microvm", resources: { vcpus: 4, memoryMb: 16_384 }, wait: true });
		await tom.stopSandbox(cold.id, { wait: true });
		const other = await tom.createSandbox({ type: "microvm", resources: { vcpus: 4, memoryMb: 16_384 }, wait: true });
		await tom.stopSandbox(other.id, { wait: true });
		expect(custom.size).toBeUndefined();
		expect(custom.resources).toMatchObject({ vcpus: 4, memoryMb: 16_384 });

		const forks: { readonly id: string }[] = [];
		const starting = async (sourceId: string) => {
			const [fork] = (await tom.forkSandbox(sourceId, {})).items;
			if (fork === undefined) throw new Error("no fork");
			return fork;
		};
		// Forked live, and from a snapshot of the disk alone that asks for no other size: the source's machine, disk and all,
		// in the fork's answer, its read and the list while it starts.
		try {
			const live = await starting(custom.id);
			const named = await starting(preset.id);
			const stopped = await starting(cold.id);
			const listed = (await tom.listSandboxes({})).items;
			for (const [fork, source] of [
				[live, custom],
				[named, preset],
				[stopped, cold],
			] as const) {
				expect(fork).toMatchObject({ state: "starting", resources: source.resources });
				expect(fork.size).toBe(source.size);
				expect(await tom.getSandbox(fork.id)).toMatchObject({ state: "starting", resources: source.resources });
				expect(listed.find((item) => item.id === fork.id)?.resources).toEqual(source.resources);
			}
			// Another size asked for is that size's, which its host says: no resources are guessed for it.
			const [resized] = (await tom.forkSandbox(other.id, { size: "small" })).items;
			expect(resized).toMatchObject({ state: "starting", size: "small" });
			expect(resized?.resources).toBeUndefined();
			forks.push(live, named, stopped);
		} finally {
			release();
		}
		const [live, named, stopped] = forks;
		if (live === undefined || named === undefined || stopped === undefined) throw new Error("no forks");
		for (const fork of [live, named, stopped]) {
			await vi.waitFor(async () => expect((await tom.getSandbox(fork.id)).state).toBe("running"));
		}
		expect((await tom.getSandbox(live.id)).resources).toEqual(custom.resources);
		expect((await tom.getSandbox(named.id)).resources).toEqual(preset.resources);
		expect((await tom.getSandbox(stopped.id)).resources).toEqual(cold.resources);
	});

	it("answers forks waited for as they are once the last has booted, not as each one's own boot left it", async () => {
		const stub = createStubBackend();
		const store = createMemoryStore();
		let first: string | undefined;
		const backend: SandboxBackend = {
			...stub,
			fork: async (source, targets) => {
				const id = targets[0]?.sandboxId ?? "";
				if (first === undefined) {
					first = id;
					return stub.fork(source, targets);
				}
				// Another gateway stops the first, once it runs, while this one is still being made.
				await vi.waitFor(async () => expect((await store.sandboxes.get(first ?? ""))?.state).toBe("running"));
				await store.sandboxes.update(first, (current) => ({ ...current, state: "stopped" }));
				return stub.fork(source, targets);
			},
		};
		const { tom } = setup(backend, { store });
		const source = await tom.createSandbox({ wait: true });
		const { items } = await tom.forkSandbox(source.id, { count: 2, wait: true });
		expect(items.map(({ id, state }) => [id === first, state])).toEqual([
			[true, "stopped"],
			[false, "running"],
		]);
	});

	it("gives a fork its source's exposed ports, each public or gated as it was, under the fork's own name", async () => {
		const backend = createStubBackend();
		const expose = vi.spyOn(backend, "exposePort");
		const harness = setup(backend);
		const { tom } = harness;
		const source = await tom.createSandbox({ type: "microvm", resources: { vcpus: 4, memoryMb: 16_384 }, wait: true });
		await tom.exposePort(source.id, { port: 8080, public: true });
		await tom.exposePort(source.id, { port: 3000 });
		const before = (await tom.listPorts(source.id)).items;

		const forks = (await tom.forkSandbox(source.id, { count: 2, wait: true })).items;
		for (const fork of forks) {
			const ports = [...(await tom.listPorts(fork.id)).items].sort((a, b) => a.port - b.port);
			expect(ports).toMatchObject([
				{ port: 3000, public: false, url: `http://3000-${fork.subdomain}.sandbox.localhost` },
				{ port: 8080, public: true, url: `http://8080-${fork.subdomain}.sandbox.localhost` },
			]);
			// Exposed on the fork's own machine, by whoever forked it, each as it was on the source.
			for (const { port, public: isPublic } of ports) {
				expect(expose).toHaveBeenCalledWith(
					fork.id,
					port,
					expect.objectContaining({
						public: isPublic,
						subdomain: fork.subdomain,
						grantee: expect.any(String),
						ifAbsent: true,
					}),
				);
			}
		}
		// The source keeps its own.
		expect((await tom.listPorts(source.id)).items).toEqual(before);

		// A key that may fork but not open ports (no `access`) still forks, and its forks get no ports: copied under it,
		// they would refuse everyone. One with `access` gets them.
		const { client } = harness;
		const lifecycle = client(
			(await tom.createApiKey({ name: "lifecycle", scopes: ["sandboxes:read", "sandboxes:write"] })).secret,
		);
		const [bare] = (await lifecycle.forkSandbox(source.id, { wait: true })).items;
		expect(bare?.state).toBe("running");
		expect((await tom.listPorts(bare?.id ?? "")).items).toEqual([]);
		const opener = client(
			(await tom.createApiKey({ name: "opener", scopes: ["sandboxes:read", "sandboxes:write", "access"] })).secret,
		);
		const [opened] = (await opener.forkSandbox(source.id, { wait: true })).items;
		expect((await tom.listPorts(opened?.id ?? "")).items.map((port) => port.port).sort()).toEqual([3000, 8080]);

		// A stopped sandbox keeps its exposed ports, so a fork of one gets them too.
		await tom.stopSandbox(source.id, { wait: true });
		const [fromStopped] = (await tom.forkSandbox(source.id, { wait: true })).items;
		expect((await tom.listPorts(fromStopped?.id ?? "")).items.map((port) => port.port).sort()).toEqual([3000, 8080]);
	});

	it("keeps a port exposed on a fork by hand while its source's ports are copied, whichever lands first", async () => {
		const stub = createStubBackend();
		const store = createMemoryStore();
		// Two control planes over the same records and machines, as replicas are: a call on one doesn't wait for work queued
		// on the other. On the second, someone exposes the fork's 3000 gated by hand around the first's copy of it (public):
		// before its exposure (the copy is then refused) or after it (theirs replaces the copy, and its record stands).
		let order: "before" | "after" = "before";
		let byHand: ((sandboxId: string) => Promise<void>) | undefined;
		const backend: SandboxBackend = {
			...stub,
			exposePort: async (sandboxId, port, how) => {
				const race = how.ifAbsent === true && port === 3000 ? byHand : undefined;
				if (race !== undefined && order === "before") await race(sandboxId);
				const made = await stub.exposePort(sandboxId, port, how);
				if (race !== undefined && order === "after") await race(sandboxId);
				return made;
			},
		};
		const { tom } = setup(backend, { store });
		const other = setup(stub, { store }).tom;
		const source = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.exposePort(source.id, { port: 3000, public: true });
		for (const each of ["before", "after"] as const) {
			order = each;
			let manual: { readonly port: number; readonly public: boolean; readonly createdAt: number } | undefined;
			byHand = async (sandboxId) => {
				manual = await other.exposePort(sandboxId, { port: 3000 });
			};
			const [fork] = (await tom.forkSandbox(source.id, { wait: true })).items;
			byHand = undefined;
			expect(manual).toMatchObject({ port: 3000, public: false });
			// The fork's record keeps the port as exposed by hand, gated (the relay's own store keeps its gate and token alike:
			// @kantel/hosts' ports tests).
			const ports = (await tom.listPorts(fork?.id ?? "")).items;
			expect(ports).toEqual([expect.objectContaining({ port: 3000, public: false, createdAt: manual?.createdAt })]);
		}
	});

	it("boots every fork in a batch when recording one's copied port fails", async () => {
		const memory = createMemoryStore();
		let failNext = false;
		const store: typeof memory = {
			...memory,
			sandboxes: {
				...memory.sandboxes,
				// The store fails the first write that adds a port once armed: the first fork's copied port.
				update: (id, change) =>
					memory.sandboxes.update(id, (current) => {
						const next = change(current);
						if (failNext && next !== undefined && next.ports.length > current.ports.length) {
							failNext = false;
							throw new Error("database down");
						}
						return next;
					}),
			},
		};
		const { tom } = setup(createStubBackend(), { store });
		const source = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.exposePort(source.id, { port: 3000, public: true });
		failNext = true;
		const forks = (await tom.forkSandbox(source.id, { count: 2, wait: true })).items;
		expect(failNext).toBe(false);
		expect(forks.map((fork) => fork.state)).toEqual(["running", "running"]);
		const ports = await Promise.all(forks.map(async (fork) => (await tom.listPorts(fork.id)).items.length));
		expect(ports).toEqual([0, 1]);
	});

	it("refuses a screen the image reports it lacks once placed, even when asked for before then", async () => {
		const stub = createStubBackend();
		const reason = "No desktop in this image: it has no Xvfb";
		let screens = 0;
		const backend: SandboxBackend = {
			...stub,
			// An injected Alpine image: it says what it has when it boots, after the create returned.
			create: async (spec) => {
				const placement = await stub.create(spec);
				await new Promise((resolve) => setTimeout(resolve, 20));
				const unavailable = { available: false, reason };
				return {
					...placement,
					capabilities: {
						...placement.capabilities,
						desktop: false,
						browser: false,
						guest: {
							reportedAt: Date.now(),
							os: { id: "alpine", name: "Alpine Linux v3.22", version: "3.22.0" },
							arch: "x86_64",
							libc: "musl",
							shell: "/bin/sh",
							init: "kantel",
							agent: { version: "test", injected: true },
							desktop: unavailable,
							browser: { available: false, reason: "No browser in this image" },
							docker: { available: false, reason: "No Docker in this image", kvm: false },
						},
					},
				};
			},
			openDesktop: async (...args) => {
				screens++;
				return stub.openDesktop(...args);
			},
			openBrowser: async (...args) => {
				screens++;
				return stub.openBrowser(...args);
			},
		};
		const { tom } = setup(backend);
		const vm = await tom.createSandbox({ type: "microvm" });
		const desktop = await failure(tom.openDesktop(vm.id, {}));
		expect(desktop.code).toBe("not_supported");
		expect(desktop.message).toBe(reason);
		expect((await failure(tom.openBrowser(vm.id, {}))).code).toBe("not_supported");
		expect(screens).toBe(0);
	});
});

/** The stores the deletion races are run on: they coordinate only through the store, so each must hold them off. */
const databases: { close(): Promise<void> }[] = [];
afterEach(async () => {
	for (const database of databases.splice(0)) await database.close();
});
const STORES: readonly { readonly name: string; readonly make: () => Promise<ComputeStore> }[] = [
	{ name: "in memory", make: async () => createMemoryStore() },
	{
		name: "in SQL",
		make: async () => {
			const database = await pgliteDatabase.open();
			databases.push(database);
			await migrateComputeStore(database.driver);
			return createSqlComputeStore(database.driver);
		},
	},
];
const sqlTimeout = pgliteDatabase.testTimeoutMs === undefined ? {} : { timeout: pgliteDatabase.testTimeoutMs };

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
		// The gateway dies once the save is stored `creating`: nothing it writes after lands.
		const died = { yes: false };
		const store: ComputeStore = {
			...memory,
			snapshots: {
				...memory.snapshots,
				put: async (record) => {
					if (died.yes) throw new Error("the gateway died");
					await memory.snapshots.put(record);
					if (record.state === "creating") died.yes = true;
				},
				update: async (id, change) => {
					if (died.yes) throw new Error("the gateway died");
					return memory.snapshots.update(id, change);
				},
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
				put: async (record) => {
					await memory.snapshots.put(record);
					if (record.state === "creating") stored = true;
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

	/**
	 * A stub whose first create is read as placed on `placedOn()` by a revocation, and ends on `endsOn`; with `reconcile`,
	 * its egress changes while it boots, and the revocation lands while that egress is being sent.
	 */
	function _revokedMidBoot(options: { endsOn: string; reconcile?: boolean; alsoRevoke?: string; refuse?: boolean }) {
		const stub = createStubBackend();
		const store = createMemoryStore();
		const delivered: (number | undefined)[] = [];
		let placedNow = STUB_HOST_ID;
		let revoke: (hostId: string) => Promise<unknown> = async () => undefined;
		const revokeAll = async () => {
			await revoke(STUB_HOST_ID);
			if (options.alsoRevoke !== undefined) {
				placedNow = options.alsoRevoke;
				await revoke(options.alsoRevoke);
			}
		};
		const api = setup(
			{
				...stub,
				async capabilities() {
					const known = await stub.capabilities();
					const [only] = known.hosts;
					return only === undefined || options.alsoRevoke === undefined
						? known
						: { ...known, hosts: [...known.hosts, { ...only, id: options.alsoRevoke, name: options.alsoRevoke }] };
				},
				placedOn: async () => placedNow,
				async create(spec) {
					const placement = await stub.create(spec);
					if (options.reconcile === true) {
						// Its egress changes while it starts: its boot has it sent before it may run.
						await store.sandboxes.update(spec.sandboxId, (current) => ({
							...current,
							egressRevision: (current.egressRevision ?? 0) + 1,
						}));
					} else {
						await revokeAll();
					}
					return { ...placement, hostId: options.endsOn };
				},
				async updateEgress(_sandboxId, _egress, revision) {
					delivered.push(revision);
					// The revocation's scan lands while this egress is on its way.
					if (options.reconcile === true && delivered.length === 1) await revokeAll();
					// Its host then refuses the egress, which would have it stopped.
					if (options.refuse === true) throw new KantelError("not_supported", "This host can't enforce it");
				},
			},
			{ store },
		);
		revoke = (hostId) => api.root.revokeHost(hostId);
		return { ...api, store, delivered };
	}
});

describe("snapshot expiry", () => {
	/**
	 * A gateway on a clock, whose backend records the bytes it deletes. `oldHost`: no `snapshot.keep`, so a save shares
	 * its source's bytes. `failDeletes`: a delete fails, as with its host away.
	 */
	function expiring(options: { oldHost?: boolean; store?: ReturnType<typeof createMemoryStore> } = {}) {
		const store = options.store ?? createMemoryStore();
		const stub = createStubBackend();
		const released: string[] = [];
		const failing = { deletes: false };
		const { keepSnapshot: _keep, ...withoutKeep } = stub;
		const backend: SandboxBackend = {
			...(options.oldHost === true ? withoutKeep : stub),
			deleteSnapshot: async (ref) => {
				if (failing.deletes) throw new KantelError("unavailable", "The host is away");
				released.push(ref);
				await stub.deleteSnapshot(ref);
			},
		};
		const clock = { at: Date.UTC(2026, 0, 1) };
		const api = createComputeApi({
			backend,
			store,
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
			now: () => clock.at,
			snapshotExpiry: true,
			snapshotExpiryDelayMs: 0,
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const sweep = async () => {
			await api.service.sweep();
			await api.service.idle();
		};
		/** Past the automatic snapshots' time, and the next expiry pass's. */
		const expire = async () => {
			clock.at += AUTOMATIC_SNAPSHOT_TTL_MS + SNAPSHOT_EXPIRY_EVERY_MS;
			await sweep();
		};
		const refOf = async (id: string) => (await store.snapshots.get(id))?.ref;
		return { store, api, tom, clock, sweep, expire, released, failing, refOf };
	}

	it("deletes automatic snapshots past their time, keeping a sandbox's newest, a save's copy and shared bytes", async () => {
		const { store, tom, clock, sweep, released, refOf } = expiring();
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const savedFrom = await tom.takeSnapshot(running.id, {});
		const own = await tom.takeSnapshot(running.id, {});
		const legacy = await tom.takeSnapshot(running.id, {});
		const newest = await tom.takeSnapshot(running.id, {});
		// A save keeps a copy of its own (snapshot.keep): its source's expiry doesn't touch it.
		const saved = await tom.saveSnapshot({ name: "kept", sandboxId: running.id, snapshotId: savedFrom.id });
		expect(await refOf(saved.id)).not.toBe(await refOf(savedFrom.id));
		// A save from before its host kept copies shares its source's ref: expiry leaves that source be.
		const legacyRef = await refOf(legacy.id);
		const sharing = await tom.saveSnapshot({ name: "legacy", sandboxId: running.id, snapshotId: legacy.id });
		await store.snapshots.update(sharing.id, (current) => ({ ...current, ref: legacyRef }));
		const stopped = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		await tom.stopSandbox(stopped.id, { wait: true });
		const resumesFrom = (await tom.getSandbox(stopped.id)).latestSnapshotId;
		if (resumesFrom === undefined) throw new Error("the stop took no snapshot");
		const [fromRef, ownRef] = [await refOf(savedFrom.id), await refOf(own.id)];

		// Within its time, nothing goes.
		clock.at += AUTOMATIC_SNAPSHOT_TTL_MS - 60_000;
		await sweep();
		expect(await store.snapshots.get(own.id)).toBeDefined();

		clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
		await sweep();
		expect(await store.snapshots.get(own.id)).toBeUndefined();
		expect(released).toContain(ownRef);
		expect(await store.snapshots.get(savedFrom.id)).toBeUndefined();
		expect(released).toContain(fromRef);
		expect((await tom.getSnapshot(saved.id)).id).toBe(saved.id);
		// The shared one stays, record and bytes.
		expect((await store.snapshots.get(legacy.id))?.state).toBe("ready");
		expect(released).not.toContain(legacyRef);
		// The running sandbox's newest, and the one the stopped sandbox resumes from, stay.
		expect(await store.snapshots.get(newest.id)).toBeDefined();
		expect(await store.snapshots.get(resumesFrom)).toBeDefined();
		expect((await tom.resumeSandbox(stopped.id, { wait: true })).state).toBe("running");
		// A save is never expired.
		clock.at += 30 * 24 * 3_600_000;
		await sweep();
		expect(await store.snapshots.get(saved.id)).toBeDefined();
	});

	it("rolls an adoption back when its check of the snapshot can't be read", async () => {
		const base = createMemoryStore();
		let armed = false;
		let failReads = false;
		const store = {
			...base,
			snapshots: {
				...base.snapshots,
				get: async (id: string) => {
					if (failReads) throw new KantelError("unavailable", "An injected failure");
					return base.snapshots.get(id);
				},
			},
			// Once the fork is stored, the check of its snapshot fails.
			insertSandboxesWithinLimit: async (...args: Parameters<typeof base.insertSandboxesWithinLimit>) => {
				const inserted = await base.insertSandboxesWithinLimit(...args);
				if (armed) failReads = true;
				return inserted;
			},
		} as ReturnType<typeof createMemoryStore>;
		const { tom } = expiring({ store });
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const snapshot = await tom.takeSnapshot(running.id, {});
		const before = (await base.sandboxes.list()).length;
		armed = true;
		const refused = await failure(tom.forkSandbox(running.id, { snapshotId: snapshot.id }));
		armed = false;
		failReads = false;
		expect(refused.code).toBe("conflict");
		expect((await base.sandboxes.list()).length).toBe(before);
	});

	it("settles only the mark whose dependents it read, not one made again by the same process meanwhile", async () => {
		const base = createMemoryStore();
		let target: string | undefined;
		let remarks = 0;
		const store = {
			...base,
			sandboxes: {
				...base.sandboxes,
				// Every read of what depends on it, the mark is put back and made again (another token) while it reads.
				list: async (
					where?: Parameters<typeof base.sandboxes.list>[0],
					anyOf?: Parameters<typeof base.sandboxes.list>[1],
				) => {
					const read = await base.sandboxes.list(where, anyOf);
					if (where === undefined && target !== undefined) {
						remarks += 1;
						const token = `ret_again_${remarks}`;
						await base.snapshots.update(target, (current) =>
							current.retiring === undefined ? undefined : { ...current, retiring: { ...current.retiring, token } },
						);
					}
					return read;
				},
			},
		} as ReturnType<typeof createMemoryStore>;
		const { tom, expire, released, refOf } = expiring({ store });
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const old = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		const ref = await refOf(old.id);
		target = old.id;
		await expire();
		target = undefined;
		expect(remarks).toBeGreaterThan(1);
		expect(released).not.toContain(ref);
		expect((await base.snapshots.get(old.id))?.retiring?.settling).not.toBe(true);
	});

	it("expires nothing with expiry off, and nothing before its start delay once it is on", async () => {
		for (const [on, delay] of [
			[false, 0],
			[true, 60 * 60_000],
		] as const) {
			const store = createMemoryStore();
			const clock = { at: Date.UTC(2026, 0, 1) };
			const api = createComputeApi({
				backend: createStubBackend(),
				store,
				authenticatePerson: async (request) =>
					request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
				now: () => clock.at,
				snapshotExpiry: on,
				snapshotExpiryDelayMs: delay,
			});
			opened.push(api);
			const tom = createKantelClient({
				baseUrl: BASE_URL,
				token: "tom-token",
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
			const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
			const old = await tom.takeSnapshot(running.id, {});
			await tom.takeSnapshot(running.id, {});
			await store.snapshots.update(old.id, (current) => ({ ...current, expiresAt: clock.at - 1 }));
			const sweep = async (by: number) => {
				clock.at += by;
				await api.service.sweep();
				await api.service.idle();
			};
			if (on) {
				// Within the delay: kept; past it: expired.
				await sweep(delay - 1);
				expect((await store.snapshots.get(old.id))?.state).toBe("ready");
				await sweep(2);
				expect(await store.snapshots.get(old.id)).toBeUndefined();
			} else {
				await sweep(SNAPSHOT_EXPIRY_EVERY_MS);
				await sweep(365 * 24 * 3_600_000);
				expect((await store.snapshots.get(old.id))?.state).toBe("ready");
			}
		}
	});

	it("leaves the source of an older gateway's create alone while expiry waits out its start delay", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		const clock = { at: Date.UTC(2026, 0, 1) };
		const delay = SNAPSHOT_EXPIRY_EVERY_MS * 3;
		const api = createComputeApi({
			backend: stub,
			store,
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
			now: () => clock.at,
			snapshotExpiry: true,
			snapshotExpiryDelayMs: delay,
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		// Taken long ago (already past its expiry), as by the gateway this one replaced.
		const old = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		await store.snapshots.update(old.id, (current) => ({ ...current, expiresAt: clock.at - 1 }));
		// An older gateway's fork, which doesn't adopt: it has read the snapshot ready, and is held before it stores
		// its sandbox. This gateway sweeps meanwhile, within its start delay.
		const read = await store.snapshots.get(old.id);
		expect(read?.state).toBe("ready");
		for (let pass = 0; pass < 2; pass += 1) {
			clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
			await api.service.sweep();
			await api.service.idle();
		}
		expect((await store.snapshots.get(old.id))?.state).toBe("ready");
		// The older gateway stores its fork, never placed yet, made from it.
		const [made] = (await tom.forkSandbox(running.id, { snapshotId: old.id, wait: true })).items;
		if (made === undefined) throw new Error("no fork");
		await store.sandboxes.update(made.id, (current) => ({
			...current,
			hostId: undefined,
			latestSnapshotId: undefined,
		}));
		// Past the delay, expiry sees what depends on it, and keeps it.
		clock.at += delay;
		await api.service.sweep();
		await api.service.idle();
		expect((await store.snapshots.get(old.id))?.state).toBe("ready");
	});

	it("expires nothing on a host that can't keep copies, which prunes its own", async () => {
		const { store, tom, expire, released } = expiring({ oldHost: true });
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const old = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		await expire();
		expect((await store.snapshots.get(old.id))?.state).toBe("ready");
		expect(released).toEqual([]);
	});

	it("keeps the snapshot a sandbox is made from only until it is placed", async () => {
		const { store, tom, expire } = expiring();
		const source = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const history = await tom.takeSnapshot(source.id, {});
		await tom.takeSnapshot(source.id, {});
		// A fork of history: placed, with snapshots of its own once it stops.
		const [fork] = (await tom.forkSandbox(source.id, { snapshotId: history.id, wait: true })).items;
		if (fork === undefined) throw new Error("no fork");
		expect((await store.sandboxes.get(fork.id))?.source?.snapshotId).toBe(history.id);
		await expire();
		expect(await store.snapshots.get(history.id)).toBeUndefined();
	});

	it("keeps a snapshot whose bytes its host couldn't delete, hidden, and deletes them on a later sweep", async () => {
		const { store, tom, expire, sweep, clock, released, failing, refOf } = expiring();
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const old = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		const ref = await refOf(old.id);
		failing.deletes = true;
		await expire();
		// Gone to every read, its record kept with its ref for the retry.
		expect((await store.snapshots.get(old.id))?.state).toBe("deleting");
		expect((await failure(tom.getSnapshot(old.id))).code).toBe("not_found");
		expect((await tom.listSnapshots({ sandboxId: running.id })).items.map((item) => item.id)).not.toContain(old.id);
		failing.deletes = false;
		clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
		await sweep();
		expect(await store.snapshots.get(old.id)).toBeUndefined();
		expect(released).toContain(ref);
	});

	for (const when of ["before", "after"] as const) {
		it(`refuses a fork from a snapshot expiry marked, stored ${when} expiry reads the sandboxes`, async () => {
			const base = createMemoryStore();
			let hook: (() => Promise<unknown>) | undefined;
			const sandboxes = base.sandboxes;
			const store = {
				...base,
				sandboxes: {
					...sandboxes,
					// Expiry's read of every sandbox, once its snapshots are marked: the fork lands just before or just after it.
					list: async (where?: Parameters<typeof sandboxes.list>[0], anyOf?: Parameters<typeof sandboxes.list>[1]) => {
						const run = where === undefined ? hook : undefined;
						if (run !== undefined) hook = undefined;
						if (run !== undefined && when === "before") await run();
						const read = await sandboxes.list(where, anyOf);
						if (run !== undefined && when === "after") await run();
						return read;
					},
				},
			} as ReturnType<typeof createMemoryStore>;
			const { tom, expire, released, refOf } = expiring({ store });
			const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
			const old = await tom.takeSnapshot(running.id, {});
			await tom.takeSnapshot(running.id, {});
			const ref = await refOf(old.id);
			const before = (await sandboxes.list()).length;
			let refused: KantelApiError | undefined;
			hook = async () => {
				refused = await failure(tom.forkSandbox(running.id, { snapshotId: old.id }));
			};
			await expire();
			// The fork saw the mark and let its record go; the snapshot, which nothing then depends on, is deleted.
			expect(refused?.code).toBe("conflict");
			expect((await sandboxes.list()).length).toBe(before);
			expect(await base.snapshots.get(old.id)).toBeUndefined();
			expect(released).toContain(ref);
		});
	}

	it("keeps the snapshot a never-placed fork is to be made from, marked and put back", async () => {
		const { tom, expire, store } = expiring();
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const old = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		// A fork whose create failed: never placed, it is to be made from the snapshot (`latestRef`).
		const [stored] = (await tom.forkSandbox(running.id, { snapshotId: old.id, wait: true })).items;
		if (stored === undefined) throw new Error("no fork");
		await store.sandboxes.update(stored.id, (current) => ({
			...current,
			hostId: undefined,
			latestSnapshotId: undefined,
		}));
		await expire();
		expect((await store.snapshots.get(old.id))?.state).toBe("ready");
	});
});

describe("snapshot expiry across gateways", () => {
	/** Two gateways on one store, one backend and one clock, as replicas are; the backend records what it deletes. */
	function replicas() {
		const store = createMemoryStore();
		const stub = createStubBackend();
		const released: string[] = [];
		const backend: SandboxBackend = {
			...stub,
			deleteSnapshot: async (ref) => {
				released.push(ref);
				await stub.deleteSnapshot(ref);
			},
		};
		const clock = { at: Date.UTC(2026, 0, 1) };
		const gateway = () => {
			const api = createComputeApi({
				backend,
				store,
				authenticatePerson: async (request) =>
					request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
				now: () => clock.at,
				snapshotExpiry: true,
				snapshotExpiryDelayMs: 0,
			});
			opened.push(api);
			return api;
		};
		const [a, b] = [gateway(), gateway()];
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				a.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const sweep = async (api: ComputeApi) => {
			await api.service.sweep();
			await api.service.idle();
		};
		return { store, released, clock, a, b, tom, sweep };
	}

	it("keeps the source of a never-placed sandbox whose delete is under way, which may fail back to error", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		let hook: (() => Promise<void>) | undefined;
		let failing: string | undefined;
		const backend: SandboxBackend = {
			...stub,
			destroy: async (sandboxId) => {
				if (sandboxId === failing) {
					const run = hook;
					hook = undefined;
					if (run !== undefined) await run();
					throw new KantelError("unavailable", "The host is away");
				}
				await stub.destroy(sandboxId);
			},
		};
		const clock = { at: Date.UTC(2026, 0, 1) };
		const gateway = () => {
			const api = createComputeApi({
				backend,
				store,
				authenticatePerson: async (request) =>
					request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
				now: () => clock.at,
				snapshotExpiry: true,
				snapshotExpiryDelayMs: 0,
			});
			opened.push(api);
			return api;
		};
		const [a, b] = [gateway(), gateway()];
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				a.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const source = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		// A fork whose create failed: never placed, it is to be made from the snapshot.
		const [fork] = (await tom.forkSandbox(running.id, { snapshotId: source.id, wait: true })).items;
		if (fork === undefined) throw new Error("no fork");
		await store.sandboxes.update(fork.id, (current) => ({
			...current,
			state: "error",
			hostId: undefined,
			latestSnapshotId: undefined,
		}));
		await store.snapshots.update(source.id, (current) => ({ ...current, expiresAt: clock.at - 1 }));
		// Its delete is under way (deleting) when the other gateway expires snapshots; then its destroy fails.
		failing = fork.id;
		clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
		hook = async () => {
			expect((await store.sandboxes.get(fork.id))?.state).toBe("deleting");
			await b.service.sweep();
			await b.service.idle();
		};
		await tom.deleteSandbox(fork.id).catch(() => undefined);
		await a.service.idle();
		expect(hook).toBeUndefined();
		expect((await store.sandboxes.get(fork.id))?.state).toBe("error");
		expect((await store.snapshots.get(source.id))?.state).toBe("ready");
	});

	it("leaves another gateway's mark alone, and expires what it puts back on a later pass", async () => {
		const { store, released, clock, b, tom, sweep } = replicas();
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const old = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		const ref = (await store.snapshots.get(old.id))?.ref;
		// Gateway A has marked it, and is checking what depends on it: B's sweep finds it deleting, not B's to settle.
		await store.snapshots.update(old.id, (current) => ({
			...current,
			state: "deleting",
			retiring: { by: "gateway-a", at: clock.at },
		}));
		await sweep(b);
		expect((await store.snapshots.get(old.id))?.state).toBe("deleting");
		expect(released).not.toContain(ref);
		// A puts it back (something depended on it then); B expires it on a later pass.
		await store.snapshots.update(old.id, ({ retiring: _, ...current }) => ({ ...current, state: "ready" }));
		clock.at += AUTOMATIC_SNAPSHOT_TTL_MS + SNAPSHOT_EXPIRY_EVERY_MS;
		await sweep(b);
		expect(await store.snapshots.get(old.id)).toBeUndefined();
		expect(released).toContain(ref);
	});

	it("takes over a mark whose gateway went past its lease, checking what depends on it again", async () => {
		const { store, released, clock, b, tom, sweep } = replicas();
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const kept = await tom.takeSnapshot(running.id, {});
		const gone = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		const [keptRef, goneRef] = [(await store.snapshots.get(kept.id))?.ref, (await store.snapshots.get(gone.id))?.ref];
		// A never-placed fork is to be made from one of them.
		const [fork] = (await tom.forkSandbox(running.id, { snapshotId: kept.id, wait: true })).items;
		if (fork === undefined) throw new Error("no fork");
		await store.sandboxes.update(fork.id, (current) => ({
			...current,
			hostId: undefined,
			latestSnapshotId: undefined,
		}));
		// Both marked by a gateway that then died.
		for (const id of [kept.id, gone.id]) {
			await store.snapshots.update(id, (current) => ({
				...current,
				state: "deleting",
				retiring: { by: "gateway-gone", at: clock.at },
			}));
		}
		// Within the lease, B leaves them be.
		clock.at += RETIRE_LEASE_MS / 2;
		await sweep(b);
		expect((await store.snapshots.get(gone.id))?.state).toBe("deleting");
		clock.at += RETIRE_LEASE_MS;
		await sweep(b);
		expect((await store.snapshots.get(kept.id))?.state).toBe("ready");
		expect(released).not.toContain(keptRef);
		expect(await store.snapshots.get(gone.id)).toBeUndefined();
		expect(released).toContain(goneRef);
	});

	it("deletes an expired snapshot once when both gateways sweep at once, and keeps one something depends on", async () => {
		const { store, released, clock, a, b, tom, sweep } = replicas();
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const gone = await tom.takeSnapshot(running.id, {});
		const kept = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		const [fork] = (await tom.forkSandbox(running.id, { snapshotId: kept.id, wait: true })).items;
		if (fork === undefined) throw new Error("no fork");
		await store.sandboxes.update(fork.id, (current) => ({
			...current,
			hostId: undefined,
			latestSnapshotId: undefined,
		}));
		const goneRef = (await store.snapshots.get(gone.id))?.ref;
		clock.at += AUTOMATIC_SNAPSHOT_TTL_MS + SNAPSHOT_EXPIRY_EVERY_MS;
		await Promise.all([sweep(a), sweep(b)]);
		expect(await store.snapshots.get(gone.id)).toBeUndefined();
		expect(released.filter((ref) => ref === goneRef)).toHaveLength(1);
		expect((await store.snapshots.get(kept.id))?.state).toBe("ready");
	});
});

describe("snapshot deletes under random interleavings", () => {
	/** A small seeded generator (mulberry32), so a failing seed can be run again. */
	function random(seed: number) {
		let state = seed >>> 0;
		const next = () => {
			state = (state + 0x6d2b79f5) >>> 0;
			let t = state;
			t = Math.imul(t ^ (t >>> 15), t | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
		};
		return { next, pick: <T>(items: readonly T[]): T | undefined => items[Math.floor(next() * items.length)] };
	}

	async function run(seed: number) {
		const rng = random(seed);
		const base = createMemoryStore();
		const faults = { on: false };
		const flaky = () => faults.on && rng.next() < 0.3;
		const fail = () => new KantelError("unavailable", "An injected failure");
		// Transient failures of the reads expiry and deletes depend on: every sandbox, and a ref's records.
		const store = {
			...base,
			sandboxes: {
				...base.sandboxes,
				list: async (where?: Parameters<typeof base.sandboxes.list>[0]) => {
					if (where === undefined && flaky()) throw fail();
					return base.sandboxes.list(where);
				},
			},
			snapshots: {
				...base.snapshots,
				list: async (where?: Parameters<typeof base.snapshots.list>[0]) => {
					if (where?.ref !== undefined && flaky()) throw fail();
					return base.snapshots.list(where);
				},
			},
		} as ReturnType<typeof createMemoryStore>;
		const stub = createStubBackend();
		const deleted = new Set<string>();
		const violations: string[] = [];
		const oldHost = seed % 2 === 0;
		// Half the seeds on a host without snapshot.keep, where a save shares its source's bytes.
		const { keepSnapshot: _keep, ...withoutKeep } = stub;
		const backend: SandboxBackend = {
			...(seed % 2 === 0 ? withoutKeep : stub),
			deleteSnapshot: async (ref) => {
				if (flaky()) throw fail();
				// Bytes are deleted only once every record that names them is settling; and expiry deletes nothing on a
				// host that can't keep copies (what a sweep there settles is a delete asked for by hand).
				for (const record of await base.snapshots.list({ ref })) {
					const settling = record.state === "deleting" && record.retiring?.settling === true;
					if (!settling) violations.push(`seed ${seed}: ${ref} deleted under ${record.id} (${record.state})`);
					else if (oldHost) {
						violations.push(`seed ${seed}: expiry deleted ${ref} on a host that can't keep copies`);
					}
				}
				deleted.add(ref);
				await stub.deleteSnapshot(ref);
			},
		};
		const clock = { at: Date.UTC(2026, 0, 1) };
		const gateway = () => {
			const api = createComputeApi({
				backend,
				store,
				authenticatePerson: async (request) =>
					request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
				now: () => clock.at,
				snapshotExpiry: true,
				snapshotExpiryDelayMs: 0,
			});
			opened.push(api);
			return api;
		};
		const gateways = [gateway(), gateway()] as const;
		const clients = gateways.map((api) =>
			createKantelClient({
				baseUrl: BASE_URL,
				token: "tom-token",
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			}),
		);
		const [primary] = clients;
		if (primary === undefined) throw new Error("no client");
		const client = () => rng.pick(clients) ?? primary;
		const seen = new Set<string>();
		const deletedByHand = new Set<string>();
		const refsDeletedByHand = new Set<string>();

		const check = async (step: string) => {
			const records = await base.snapshots.list();
			const byIdNow = new Map(records.map((record) => [record.id, record]));
			for (const event of await base.events.list()) {
				if (event.type !== "snapshot.deleted" || event.snapshotId === undefined) continue;
				const record = byIdNow.get(event.snapshotId);
				if (record !== undefined && record.state !== "deleting") {
					throw new Error(`seed ${seed}, ${step}: ${record.id} said deleted, but ${record.state}`);
				}
			}
			for (const record of records) {
				if (record.ref !== undefined) seen.add(record.ref);
				const settling = record.state === "deleting" && record.retiring?.settling === true;
				if (!settling && record.ref !== undefined && deleted.has(record.ref)) {
					throw new Error(`seed ${seed}, ${step}: ${record.id} (${record.state}) names deleted bytes ${record.ref}`);
				}
			}
			const byId = new Map(records.map((record) => [record.id, record]));
			for (const sandbox of await base.sandboxes.list()) {
				if (sandbox.state === "deleted" || sandbox.state === "deleting") continue;
				const needed = [
					sandbox.latestSnapshotId,
					sandbox.state === "paused" ? sandbox.pausedSnapshotId : undefined,
					sandbox.hostId === undefined && sandbox.latestSnapshotId === undefined
						? sandbox.source?.snapshotId
						: undefined,
				];
				for (const id of needed) {
					// A delete by hand removes what it is asked to, as it always has; expiry never removes what is needed.
					if (id === undefined || deletedByHand.has(id)) continue;
					const record = byId.get(id);
					if (record === undefined || record.retiring?.settling === true) {
						throw new Error(`seed ${seed}, ${step}: ${sandbox.id} (${sandbox.state}) depends on ${id}, which is gone`);
					}
				}
			}
		};

		await primary.createSandbox({ autoStopMinutes: null, wait: true });
		await primary.createSandbox({ autoStopMinutes: null, wait: true });
		for (let step = 0; step < 60; step += 1) {
			faults.on = rng.next() < 0.5;
			const sandboxes = (await base.sandboxes.list()).filter(
				(sandbox) => sandbox.state !== "deleted" && sandbox.state !== "deleting",
			);
			const running = sandboxes.filter((sandbox) => sandbox.state === "running");
			const stopped = sandboxes.filter((sandbox) => sandbox.state === "stopped" || sandbox.state === "paused");
			const snapshots = (await base.snapshots.list()).filter((record) => record.state === "ready");
			// One to three actors at once, interleaved at every await: the gateways' requests and sweeps alike.
			const choices = [
				"take",
				"take",
				"delete",
				"crash",
				"fork",
				"stop",
				"resume",
				"fail",
				"advance",
				"sweep",
				"sweep",
			] as const;
			const actions = Array.from({ length: 1 + Math.floor(rng.next() * 3) }, () => rng.pick(choices) ?? "sweep");
			const action = actions.join("+");
			const done = async (call: () => Promise<unknown>) => {
				await call().catch(() => undefined);
				for (const api of gateways) await api.service.idle();
			};
			const act = async (action: (typeof choices)[number]) => {
				switch (action) {
					case "take": {
						const sandbox = rng.pick(running);
						if (sandbox !== undefined) await done(() => client().takeSnapshot(sandbox.id, {}));
						break;
					}
					case "delete": {
						const snapshot = rng.pick(snapshots);
						if (snapshot !== undefined) {
							deletedByHand.add(snapshot.id);
							// A delete by hand gives up on bytes its host couldn't delete, as it always has: not expiry's leak.
							if (snapshot.ref !== undefined) refsDeletedByHand.add(snapshot.ref);
							await done(() => client().deleteSnapshot(snapshot.id));
						}
						break;
					}
					case "crash": {
						// An expiry whose gateway died between its mark and its settling (on a host that keeps copies, where
						// expiry runs): the mark is left, for the sweep after its lease.
						const snapshot = rng.pick(
							snapshots.filter(
								(record) =>
									record.kind === "automatic" && record.expiresAt !== undefined && record.expiresAt <= clock.at,
							),
						);
						if (snapshot !== undefined && !oldHost) {
							await base.snapshots.update(snapshot.id, (current) =>
								current.state !== "ready"
									? undefined
									: {
											...current,
											state: "deleting",
											retiring: { by: "gateway-dead", token: "ret_dead", at: clock.at },
										},
							);
						}
						break;
					}
					case "fork": {
						const snapshot = rng.pick(snapshots.filter((record) => record.kind === "automatic"));
						if (snapshot?.sandboxId !== undefined) {
							const sandboxId = snapshot.sandboxId;
							await done(() => client().forkSandbox(sandboxId, { snapshotId: snapshot.id, wait: true }));
						}
						break;
					}
					case "stop": {
						const sandbox = rng.pick(running);
						if (sandbox !== undefined) {
							await done(() => client().stopSandbox(sandbox.id, { keepMemory: rng.next() < 0.5, wait: true }));
						}
						break;
					}
					case "resume": {
						const sandbox = rng.pick(stopped);
						if (sandbox !== undefined) await done(() => client().resumeSandbox(sandbox.id, { wait: true }));
						break;
					}
					case "fail": {
						// A fork whose create failed: never placed, it is to be made from its source (still there, as a create
						// that failed after it adopted its source would find it).
						const ready = new Set(snapshots.map((record) => record.id));
						const sandbox = rng.pick(
							sandboxes.filter((each) => each.source?.snapshotId !== undefined && ready.has(each.source.snapshotId)),
						);
						if (sandbox !== undefined) {
							await base.sandboxes.update(sandbox.id, (current) => ({
								...current,
								state: "error",
								hostId: undefined,
								latestSnapshotId: undefined,
							}));
						}
						break;
					}
					case "advance":
						clock.at += Math.floor(rng.next() * 3 * 24 * 3_600_000);
						break;
					default: {
						clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
						const api = rng.pick(gateways) ?? gateways[0];
						await done(async () => {
							await api.service.sweep();
						});
					}
				}
			};
			await Promise.all(actions.map(act));
			faults.on = false;
			expect(violations).toEqual([]);
			await check(`step ${step} (${action})`);
		}
		// Everything settles once nothing fails: no delete left under way, and no bytes nothing names.
		faults.on = false;
		for (let round = 0; round < 4; round += 1) {
			clock.at += RETIRE_LEASE_MS + SNAPSHOT_EXPIRY_EVERY_MS;
			for (const api of gateways) {
				await api.service.sweep();
				await api.service.idle();
			}
			await check(`settling round ${round}`);
		}
		expect(violations).toEqual([]);
		const records = await base.snapshots.list();
		const settling = records.filter((record) => record.state === "deleting");
		expect(
			settling.map((record) => record.id),
			`seed ${seed}: deletes left settling`,
		).toEqual([]);
		const named = new Set(records.flatMap((record) => (record.ref === undefined ? [] : [record.ref])));
		const leaked = [...seen].filter((ref) => !named.has(ref) && !deleted.has(ref) && !refsDeletedByHand.has(ref));
		expect(leaked, `seed ${seed}: bytes no record names`).toEqual([]);
	}

	// KANTEL_SNAPSHOT_SEEDS runs more (200, say) locally.
	const seeds = Number(process.env.KANTEL_SNAPSHOT_SEEDS ?? 16);
	for (let seed = 1; seed <= seeds; seed += 1) {
		it(`keeps every snapshot something names and leaks no bytes (seed ${seed})`, async () => {
			await run(seed);
		});
	}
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
