import type { computeSchema } from "@kantel/api";
import { createKantelClient, type KantelApiError } from "@kantel/api/sdk";
import { AUTOMATIC_SNAPSHOT_TTL_MS, KantelError } from "@kantel/contracts";
import { pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type BackendDiskUsage,
	DetachedWaitEnded,
	type ExecRequest,
	type ExecResult,
	type SandboxBackend,
	type SharedSnapshotBytes,
	type TakenSnapshot,
} from "../src/backend.ts";
import { HOST_REVOKED_REASON, isLoopbackUrl, publicOrigin } from "../src/host-admin.ts";
import { HOST_SEEN_PRECISION_MS } from "../src/host-records.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { memoryOf, restoreAsked } from "../src/machine.ts";
import { PLACEHOLDER_RATES } from "../src/service.ts";
import { checkShape, microvmShapes, shapeFor } from "../src/shapes.ts";
import {
	attributeSnapshotBytes,
	RETIRE_LEASE_MS,
	SAVE_ADMISSION_LEASE_MS,
	SNAPSHOT_EXPIRY_EVERY_MS,
} from "../src/snapshot-bytes.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore, type StoredCommand } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { hourlyRate } from "../src/usage.ts";
import { BASE_URL, failure, opened, PEOPLE, setup, unanswered } from "./service-fixture.ts";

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

	it("reads a file over 1 MiB in parts with offset and length", async () => {
		const { tom } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		const half = 768 * 1024;
		await tom.writeFile(sandbox.id, { path: "a.txt", content: "a".repeat(half) });
		await tom.writeFile(sandbox.id, { path: "b.txt", content: "b".repeat(half) });
		await tom.runCommand(sandbox.id, { command: "cat a.txt b.txt > big.txt" });

		const whole = await failure(tom.readFile(sandbox.id, { path: "big.txt" }));
		expect(whole.code).toBe("invalid");
		expect(whole.message).toContain("read it in parts with offset and length");

		const first = await tom.readFile(sandbox.id, { path: "big.txt", offset: 0 });
		expect(first).toMatchObject({ size: 2 * half, offset: 0 });
		expect(first.content).toBe("a".repeat(half) + "b".repeat(1024 * 1024 - half));
		const rest = await tom.readFile(sandbox.id, { path: "big.txt", offset: 1024 * 1024, length: 1024 * 1024 });
		expect(rest).toMatchObject({ size: 2 * half, offset: 1024 * 1024 });
		expect(rest.content).toBe("b".repeat(2 * half - 1024 * 1024));
		const some = await tom.readFile(sandbox.id, { path: "big.txt", offset: half - 2, length: 4, encoding: "base64" });
		expect(atob(some.content)).toBe("aabb");
		const past = await tom.readFile(sandbox.id, { path: "big.txt", offset: 5 * half, length: 10 });
		expect(past).toMatchObject({ content: "", size: 2 * half, offset: 2 * half });
		// A small file read with a range says where its part starts; without one, it answers no offset.
		expect(await tom.readFile(sandbox.id, { path: "a.txt", length: 3 })).toMatchObject({ content: "aaa", offset: 0 });
		expect(await tom.readFile(sandbox.id, { path: "a.txt" })).not.toHaveProperty("offset");
		expect((await failure(tom.readFile(sandbox.id, { path: "a.txt", length: 1024 * 1024 + 1 }))).code).toBe("invalid");
	});

	it("reads a command's output past 1 MiB from its sandbox, and from its record where the sandbox keeps none", async () => {
		const stub = createStubBackend();
		const kept = new TextEncoder().encode("x".repeat(3 * MiB));
		const asked: { commandId: string; stream: string; offset: number; length: number }[] = [];
		let keeps = true;
		const backend: SandboxBackend = {
			...stub,
			exec: async (id, request) =>
				request.command === "big"
					? { exitCode: 0, stdout: "x".repeat(MiB + 10), stderr: "", timedOut: false }
					: stub.exec(id, request),
			commandOutput: async (_id, commandId, stream, range) => {
				if (!keeps) throw new KantelError("not_supported", "This sandbox's host keeps no command output");
				asked.push({ commandId, stream, ...range });
				const offset = Math.min(range.offset, kept.byteLength);
				return {
					bytes: kept.subarray(offset, offset + range.length),
					offset,
					size: kept.byteLength,
					ended: true,
					truncated: false,
					limit: 64 * MiB,
				};
			},
		};
		const { api, tom } = setup(backend);
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		const big = await tom.runCommand(sandbox.id, { command: "big" });
		expect(big).toMatchObject({ truncated: true });
		expect(big.stdout.length).toBe(MiB);

		// Past its record's 1 MiB, from its sandbox.
		const part = await tom.readCommandOutput(sandbox.id, big.id, { offset: 2 * MiB, length: 5, encoding: "base64" });
		expect(part).toMatchObject({ commandId: big.id, stream: "stdout", offset: 2 * MiB, size: 3 * MiB, ended: true });
		expect(part).toMatchObject({ truncated: false, limit: 64 * MiB, encoding: "base64" });
		expect(atob(part.content)).toBe("xxxxx");
		expect(asked).toEqual([{ commandId: big.id, stream: "stdout", offset: 2 * MiB, length: 5 }]);
		// No length is a read's most, 1 MiB.
		expect((await tom.readCommandOutput(sandbox.id, big.id, { stream: "stderr" })).content.length).toBe(MiB);
		expect(asked.at(-1)).toMatchObject({ stream: "stderr", offset: 0, length: MiB });

		// A sandbox that keeps none (an older kantel-host): its record's first 1 MiB, cut.
		keeps = false;
		const recorded = await tom.readCommandOutput(sandbox.id, big.id, { offset: MiB - 2 });
		expect(recorded).toMatchObject({
			content: "xx",
			offset: MiB - 2,
			size: MiB,
			ended: true,
			truncated: true,
			limit: MiB,
		});
		expect(await tom.readCommandOutput(sandbox.id, big.id, { stream: "stderr" })).toMatchObject({
			content: "",
			size: 0,
			truncated: false,
		});

		// Running, the sandbox answers even for one its record holds whole, so a reader's offsets are always its bytes.
		keeps = true;
		const small = await tom.runCommand(sandbox.id, { command: "echo small" });
		asked.length = 0;
		await tom.readCommandOutput(sandbox.id, small.id);
		expect(asked).toHaveLength(1);
		// Killed: its record may lack what it wrote as it was killed, so a stopped sandbox doesn't answer from it.
		const held = await tom.runCommand(sandbox.id, { command: "sleep 600", detached: true });
		await tom.killCommand(sandbox.id, held.id);
		// Stopped: one its record holds whole is read from there; one cut, or killed, needs the sandbox running.
		await tom.stopSandbox(sandbox.id, { wait: true });
		expect((await failure(tom.readCommandOutput(sandbox.id, held.id))).code).toBe("conflict");
		expect(await tom.readCommandOutput(sandbox.id, small.id)).toMatchObject({ content: "small\n", ended: true });
		const stopped = await failure(tom.readCommandOutput(sandbox.id, big.id, { offset: 2 * MiB }));
		expect(stopped.code).toBe("conflict");
		expect(stopped.details).toMatchObject({ code: "sandbox_stopped" });
		expect((await failure(tom.readCommandOutput(sandbox.id, "cmd_none"))).code).toBe("not_found");
		// A record with U+FFFD may stand for bytes that weren't UTF-8: it doesn't answer for the sandbox's own.
		await api.store.commands.update(small.id, (command) => ({ ...command, stdout: "\uFFFDsmall\n" }));
		expect((await failure(tom.readCommandOutput(sandbox.id, small.id))).code).toBe("conflict");
	});

	it("writes a file in parts through a backend that takes them, and refuses where none does", async () => {
		// The stub keeps files in the gateway's memory and takes no parts; a host's guest stages and checks them
		// (apps/host/internal/guest/parts.go). This one records what the service asks of it.
		const asked: unknown[][] = [];
		const stub = createStubBackend();
		const backend: SandboxBackend = {
			...stub,
			async writeFilePart(_sandboxId, path, upload, offset, body) {
				const bytes = new Uint8Array(await new Response(body).arrayBuffer());
				asked.push(["part", path, upload, offset, new TextDecoder().decode(bytes)]);
				return { size: bytes.byteLength };
			},
			async completeFileParts(_sandboxId, path, upload, size, sha256, mode) {
				asked.push(["complete", path, upload, size, sha256, mode]);
				return { name: "f.bin", path, kind: "file", size, modifiedAt: 1 };
			},
			async abortFileParts(_sandboxId, path, upload) {
				asked.push(["abort", path, upload]);
			},
		};
		const { tom } = setup(backend);
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		const content = new TextEncoder().encode("the first part");
		const query = { path: "big/f.bin", upload: "upload-one", offset: 30 };
		expect(await tom.writeFilePart(sandbox.id, content, query)).toEqual({
			path: "/home/user/big/f.bin",
			upload: "upload-one",
			offset: 30,
			size: 14,
		});
		const sha256 = "AB".repeat(32);
		const done = { path: "big/f.bin", upload: "upload-one", size: 44, sha256, mode: "0640" };
		expect(await tom.completeFileParts(sandbox.id, done)).toMatchObject({ path: "/home/user/big/f.bin", size: 44 });
		await tom.abortFileParts(sandbox.id, { path: "/tmp/x", upload: "upload-two" });
		expect(asked).toEqual([
			["part", "/home/user/big/f.bin", "upload-one", 30, "the first part"],
			["complete", "/home/user/big/f.bin", "upload-one", 44, "ab".repeat(32), 0o640],
			["abort", "/tmp/x", "upload-two"],
		]);

		// No permissions at all is refused rather than read as none given; past the largest file, refused.
		expect((await failure(tom.completeFileParts(sandbox.id, { ...done, mode: "0000" }))).code).toBe("invalid");
		const past = { ...query, offset: 64 * 1024 * MiB - 2 };
		expect((await failure(tom.writeFilePart(sandbox.id, content, past))).code).toBe("invalid");
		expect(asked).toHaveLength(3);

		// An isolate, and a deployment whose backend takes no parts (the stub's stand-ins): not_supported.
		const isolate = await tom.createSandbox({ wait: true });
		expect((await failure(tom.writeFilePart(isolate.id, content, query))).code).toBe("not_supported");
		const plain = setup().tom;
		const standIn = await plain.createSandbox({ type: "microvm", wait: true });
		expect((await failure(plain.writeFilePart(standIn.id, content, query))).code).toBe("not_supported");
		expect((await failure(plain.completeFileParts(standIn.id, done))).code).toBe("not_supported");
	});

	it("runs a detached command in the background and records how it ended", async () => {
		const { api, tom } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		const detached = await tom.runCommand(sandbox.id, { command: "echo later", detached: true });
		expect(detached.state).toBe("running");
		await api.service.idle();
		const ended = await tom.getCommand(sandbox.id, detached.id);
		expect(ended.state).toBe("exited");
		expect(ended.stdout).toBe("later\n");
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

	it("sends a detached command with its ID and no limit but the caller's, and a kill to its backend", async () => {
		const stub = createStubBackend();
		const requests: ExecRequest[] = [];
		const kills: string[] = [];
		const backend: SandboxBackend = {
			...stub,
			exec: (id, request) => {
				requests.push(request);
				return stub.exec(id, request);
			},
			killCommand: async (id, commandId) => {
				kills.push(commandId);
				await stub.killCommand?.(id, commandId);
			},
		};
		const { api, tom } = setup(backend);
		const sandbox = await tom.createSandbox({ wait: true });
		const free = await tom.runCommand(sandbox.id, { command: "echo free", detached: true });
		const capped = await tom.runCommand(sandbox.id, { command: "echo capped", detached: true, timeoutMs: 5_000 });
		await api.service.idle();
		expect(requests.map(({ commandId, detached, timeoutMs }) => ({ commandId, detached, timeoutMs }))).toEqual([
			{ commandId: free.id, detached: true, timeoutMs: undefined },
			{ commandId: capped.id, detached: true, timeoutMs: 5_000 },
		]);
		// A foreground command has its ID too (a kill names it), and the default limit.
		const foreground = await tom.runCommand(sandbox.id, { command: "echo now" });
		expect(requests.at(-1)).toMatchObject({ commandId: foreground.id, timeoutMs: 30_000 });
		expect(requests.at(-1)?.detached).toBeUndefined();

		// A kill goes to the backend by the command's ID, once it is recorded killed.
		const held = await tom.runCommand(sandbox.id, { command: "sleep 600", detached: true });
		const killed = await tom.killCommand(sandbox.id, held.id);
		expect(killed).toMatchObject({ state: "killed", exitCode: 137, stderr: "" });
		expect(kills).toEqual([held.id]);
		await api.service.idle();
		expect((await tom.getCommand(sandbox.id, held.id)).state).toBe("killed");
		// One that has ended isn't killed again.
		expect((await tom.killCommand(sandbox.id, free.id)).state).toBe("exited");
		expect(kills).toEqual([held.id]);
	});

	it("lists a running microVM's busiest processes from its backend, and says when they can't be listed", async () => {
		const stub = createStubBackend();
		const asked: { id: string; limit: number }[] = [];
		const backend: SandboxBackend = {
			...stub,
			processes: async (id, limit) => {
				asked.push({ id, limit });
				return {
					processes: [
						{ pid: 812, command: "yes", cpuPercent: 99.5, memoryBytes: 1_048_576 },
						{ pid: 1, command: "/sbin/init", cpuPercent: 0, memoryBytes: 8_388_608 },
					],
					total: 37,
				};
			},
		};
		const { tom, client } = setup(backend);
		const vm = await tom.createSandbox({ type: "microvm", wait: true });
		expect(await tom.listSandboxProcesses(vm.id)).toEqual({
			items: [
				{ pid: 812, command: "yes", cpuPercent: 99.5, memoryBytes: 1_048_576 },
				{ pid: 1, command: "/sbin/init", cpuPercent: 0, memoryBytes: 8_388_608 },
			],
			total: 37,
		});
		await tom.listSandboxProcesses(vm.id, { limit: 3 });
		expect(asked).toEqual([
			{ id: vm.id, limit: 10 },
			{ id: vm.id, limit: 3 },
		]);
		expect((await failure(tom.listSandboxProcesses(vm.id, { limit: 51 }))).code).toBe("invalid");

		// Command lines are what `ps` shows: a key needs `exec`, as running it would.
		const reader = client((await tom.createApiKey({ name: "reader", preset: "read-only" })).secret);
		expect((await failure(reader.listSandboxProcesses(vm.id))).code).toBe("forbidden");
		const runner = client((await tom.createApiKey({ name: "runner", scopes: ["sandboxes:read", "exec"] })).secret);
		expect((await runner.listSandboxProcesses(vm.id)).total).toBe(37);

		// An isolate's aren't listed, and nor are any where the backend can't list them.
		const isolate = await tom.createSandbox({ type: "isolate", wait: true });
		const refused = await failure(tom.listSandboxProcesses(isolate.id));
		expect(refused.code).toBe("not_supported");
		expect(refused.message).toContain("isolate");
		const plain = setup(stub).tom;
		const elsewhere = await plain.createSandbox({ type: "microvm", wait: true });
		expect((await failure(plain.listSandboxProcesses(elsewhere.id))).code).toBe("not_supported");

		// A stopped one has none to list.
		await tom.stopSandbox(vm.id, { wait: true });
		expect((await failure(tom.listSandboxProcesses(vm.id))).details).toMatchObject({ code: "sandbox_stopped" });
		expect(asked).toHaveLength(3);
	});

	it("says who ran a command to whoever ran it and to those who may read the account's people and keys", async () => {
		const { api, tom, client } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		const issue = async (name: string, scopes: ("exec" | "account:read")[]) =>
			client((await tom.createApiKey({ name, scopes })).secret);
		const runner = await issue("runner", ["exec"]);
		const reader = await issue("reader", ["exec", "account:read"]);
		const toms = await tom.runCommand(sandbox.id, { command: "echo tom" });
		const keys = await runner.runCommand(sandbox.id, { command: "echo key" });
		expect([toms.createdBy, keys.createdBy]).toMatchObject([
			{ kind: "user", id: "usr_tom", name: "Tom" },
			{ kind: "api_key", name: "runner" },
		]);
		// From before Kantel kept it.
		const { createdBy: _, ...older } = (await api.store.commands.get(toms.id)) as StoredCommand;
		await api.store.commands.put({ ...older, id: "cmd_older", startedAt: older.startedAt - 1 });

		const names = async (sdk: typeof tom) => {
			const { items } = await sdk.listCommands(sandbox.id);
			const by = (id: string) => items.find((item) => item.id === id)?.createdBy?.name;
			return [by(toms.id), by(keys.id), by("cmd_older")];
		};
		expect(await names(tom)).toEqual(["Tom", "runner", undefined]);
		expect(await names(reader)).toEqual(["Tom", "runner", undefined]);
		// A key let only run commands: its own, and nobody else's, however it asks.
		expect(await names(runner)).toEqual([undefined, "runner", undefined]);
		expect((await runner.getCommand(sandbox.id, toms.id)).createdBy).toBeUndefined();
		expect((await runner.followCommand(sandbox.id, toms.id)).command.createdBy).toBeUndefined();
		expect((await runner.killCommand(sandbox.id, toms.id)).createdBy).toBeUndefined();
		expect((await reader.followCommand(sandbox.id, toms.id)).command.createdBy?.name).toBe("Tom");
	});

	it("marks a command killed when its backend can't stop it, and says so", async () => {
		const stub = createStubBackend();
		const backend: SandboxBackend = {
			...stub,
			exec: (_id, request) =>
				new Promise((resolve) =>
					request.signal?.addEventListener("abort", () =>
						resolve({ exitCode: 1, stdout: "", stderr: "", timedOut: false }),
					),
				),
			killCommand: async () => {
				throw new KantelError("not_supported", "this sandbox's host can't stop a command; upgrade its kantel-host");
			},
		};
		const { tom } = setup(backend);
		const sandbox = await tom.createSandbox({ wait: true });
		const held = await tom.runCommand(sandbox.id, { command: "./serve", detached: true });
		const killed = await tom.killCommand(sandbox.id, held.id);
		expect(killed.state).toBe("killed");
		expect(killed.stderr).toBe(
			"Kantel marked this command killed but couldn't stop it, so it may still be running: this sandbox's host can't stop a command; upgrade its kantel-host\n",
		);
		expect((await tom.getCommand(sandbox.id, held.id)).stderr).toBe(killed.stderr);
	});

	it("fetches a detached command's end from its backend once the gateway that started it has gone", async () => {
		const stub = createStubBackend();
		const results = new Map<string, ExecResult | undefined>();
		const backend: SandboxBackend = {
			...stub,
			// The command runs on in the sandbox; only the gateway's wait for it ends.
			exec: (_id, request) =>
				new Promise((_resolve, reject) =>
					request.signal?.addEventListener("abort", () => reject(new DetachedWaitEnded())),
				),
			commandResult: async (_id, commandId) => {
				if (!results.has(commandId)) throw new KantelError("not_found", "no such command");
				return results.get(commandId);
			},
		};
		const store = createMemoryStore();
		const first = createComputeApi({ backend, store, authenticatePerson: async () => PEOPLE["tom-token"] });
		const client = (api: ComputeApi) =>
			createKantelClient({
				baseUrl: BASE_URL,
				token: "tom-token",
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
		const sandbox = await client(first).createSandbox({ wait: true });
		const started = await client(first).runCommand(sandbox.id, { command: "./build", detached: true });
		results.set(started.id, undefined);
		// The gateway closes (a restart, or another replica serves the next call): the command isn't failed for it.
		await first.close();
		const second = createComputeApi({ backend, store, authenticatePerson: async () => PEOPLE["tom-token"] });
		opened.push(second);
		expect((await client(second).getCommand(sandbox.id, started.id)).state).toBe("running");
		results.set(started.id, { exitCode: 0, stdout: "built\n", stderr: "", timedOut: false });
		expect(await client(second).getCommand(sandbox.id, started.id)).toMatchObject({
			state: "exited",
			exitCode: 0,
			stdout: "built\n",
		});
	});

	it("brings an unfollowed detached command's end in before listing it, killing it or stopping its sandbox", async () => {
		const stub = createStubBackend();
		const results = new Map<string, ExecResult | undefined>();
		const kills: string[] = [];
		const backend: SandboxBackend = {
			...stub,
			exec: (_id, request) =>
				new Promise((_resolve, reject) =>
					request.signal?.addEventListener("abort", () => reject(new DetachedWaitEnded())),
				),
			killCommand: async (_id, commandId) => void kills.push(commandId),
			commandResult: async (_id, commandId) => results.get(commandId),
		};
		const store = createMemoryStore();
		const first = createComputeApi({ backend, store, authenticatePerson: async () => PEOPLE["tom-token"] });
		const client = (api: ComputeApi) =>
			createKantelClient({
				baseUrl: BASE_URL,
				token: "tom-token",
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
		const sandbox = await client(first).createSandbox({ wait: true });
		const listed = await client(first).runCommand(sandbox.id, { command: "./a", detached: true });
		const killed = await client(first).runCommand(sandbox.id, { command: "./b", detached: true });
		const stopped = await client(first).runCommand(sandbox.id, { command: "./c", detached: true });
		const running = await client(first).runCommand(sandbox.id, { command: "./d", detached: true });
		await first.close();
		const second = createComputeApi({ backend, store, authenticatePerson: async () => PEOPLE["tom-token"] });
		opened.push(second);
		const tom = client(second);
		const built = { exitCode: 0, stdout: "built\n", stderr: "", timedOut: false };
		// Each ends just before the call that has to bring its end in, so each call is what does.
		results.set(listed.id, built);
		const items = (await tom.listCommands(sandbox.id)).items;
		expect(items.find((item) => item.id === listed.id)).toMatchObject({ state: "exited", stdout: "built\n" });
		expect(items.find((item) => item.id === killed.id)?.state).toBe("running");
		expect(items.find((item) => item.id === running.id)?.state).toBe("running");
		// Ended already: a kill answers its end, and sends nothing.
		results.set(killed.id, built);
		expect(await tom.killCommand(sandbox.id, killed.id)).toMatchObject({ state: "exited", stdout: "built\n" });
		expect(kills).toEqual([]);
		// A stop keeps the end of one that ended, and marks the one still running killed.
		expect((await store.commands.get(stopped.id))?.state).toBe("running");
		results.set(stopped.id, built);
		await tom.stopSandbox(sandbox.id, { wait: true });
		expect(await tom.getCommand(sandbox.id, stopped.id)).toMatchObject({ state: "exited", stdout: "built\n" });
		expect((await tom.getCommand(sandbox.id, running.id)).state).toBe("killed");
	});

	it("sends a kill again when the first never reached the backend, until it does", async () => {
		const stub = createStubBackend();
		const kills: string[] = [];
		let reachable = false;
		const backend: SandboxBackend = {
			...stub,
			exec: (_id, request) =>
				new Promise((resolve) =>
					request.signal?.addEventListener("abort", () =>
						resolve({ exitCode: 137, stdout: "", stderr: "", timedOut: false }),
					),
				),
			killCommand: async (_id, commandId) => {
				kills.push(commandId);
				if (!reachable) throw new KantelError("unavailable", "the host disconnected");
			},
		};
		const { tom } = setup(backend);
		const sandbox = await tom.createSandbox({ wait: true });
		const held = await tom.runCommand(sandbox.id, { command: "./serve", detached: true });
		const first = await tom.killCommand(sandbox.id, held.id);
		expect(first.state).toBe("killed");
		expect(first.stderr).toContain("may still be running: the host disconnected; kill it again to retry");
		// The host is back: the next kill sends it again, and says nothing more.
		reachable = true;
		const again = await tom.killCommand(sandbox.id, held.id);
		expect(again.state).toBe("killed");
		expect(kills).toEqual([held.id, held.id]);
		// Delivered: a third kill sends nothing.
		await tom.killCommand(sandbox.id, held.id);
		expect(kills).toEqual([held.id, held.id]);
	});

	it("doesn't reopen a delivered kill when an older attempt fails after it", async () => {
		const stub = createStubBackend();
		const deliveries: { resolve: () => void; reject: (error: Error) => void }[] = [];
		const backend: SandboxBackend = {
			...stub,
			exec: (_id, request) =>
				new Promise((_resolve, reject) =>
					request.signal?.addEventListener("abort", () => reject(new DetachedWaitEnded())),
				),
			killCommand: () =>
				new Promise<void>((resolve, reject) => {
					deliveries.push({ resolve, reject });
				}),
		};
		const { api, tom } = setup(backend);
		const sandbox = await tom.createSandbox({ wait: true });
		const held = await tom.runCommand(sandbox.id, { command: "./serve", detached: true });
		// Two kills at once: the first marks it killed, pending; the second retries the pending kill.
		const first = tom.killCommand(sandbox.id, held.id);
		await vi.waitFor(() => expect(deliveries).toHaveLength(1));
		const second = tom.killCommand(sandbox.id, held.id);
		await vi.waitFor(() => expect(deliveries).toHaveLength(2));
		// The second is delivered, then the first fails.
		deliveries[1]?.resolve();
		expect((await second).stderr).toBe("");
		deliveries[0]?.reject(new KantelError("unavailable", "the host disconnected"));
		const late = await first;
		expect(late.stderr).toBe("");
		const stored = await api.store.commands.get(held.id);
		expect(stored?.killPending).toBeUndefined();
		expect(stored?.stderr).toBe("");
		// Delivered: another kill sends nothing.
		await tom.killCommand(sandbox.id, held.id);
		expect(deliveries).toHaveLength(2);
	});

	it("keeps an end recorded while a kill was on its way, and sends that kill nowhere", async () => {
		const stub = createStubBackend();
		const kills: string[] = [];
		const backend: SandboxBackend = { ...stub, killCommand: async (_id, commandId) => void kills.push(commandId) };
		const store = createMemoryStore();
		// The kill reads the command while it still runs; its end lands before the kill writes.
		let stale: StoredCommand | undefined;
		const commands = {
			...store.commands,
			get: async (id: string) => {
				const read = stale?.id === id ? stale : await store.commands.get(id);
				stale = undefined;
				return read;
			},
		};
		const api = createComputeApi({
			backend,
			store: { ...store, commands },
			authenticatePerson: async () => PEOPLE["tom-token"],
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const sandbox = await tom.createSandbox({ wait: true });
		const ran = await tom.runCommand(sandbox.id, { command: "echo done" });
		expect(ran.state).toBe("exited");
		stale = { ...((await store.commands.get(ran.id)) as StoredCommand), state: "running" };
		const answer = await tom.killCommand(sandbox.id, ran.id);
		expect(answer).toMatchObject({ state: "exited", exitCode: 0, stdout: "done\n" });
		expect((await store.commands.get(ran.id))?.state).toBe("exited");
		expect(kills).toEqual([]);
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

	it("makes a microVM of any shape, matching a preset by its numbers, and an isolate of the memory it asks", async () => {
		const { tom } = setup();
		const custom = await tom.createSandbox({ type: "microvm", resources: { vcpus: 3, memoryMb: 6144 }, wait: true });
		expect(custom.size).toBeUndefined();
		expect(custom.resources).toMatchObject({ vcpus: 3, memoryMb: 6144 });
		expect(custom.cost.ratePerHour).toBe(hourlyRate(PLACEHOLDER_RATES, "microvm", { vcpus: 3, memoryMb: 6144 }));
		// A fork is its source's shape.
		const [fork] = (await tom.forkSandbox(custom.id, { wait: true })).items;
		expect(fork?.resources).toMatchObject({ vcpus: 3, memoryMb: 6144 });

		const preset = await tom.createSandbox({ type: "microvm", resources: { vcpus: 4, memoryMb: 8192 }, wait: true });
		expect(preset.size).toBe("large");

		const isolate = await tom.createSandbox({ resources: { memoryMb: 384 }, wait: true });
		expect(isolate.resources).toMatchObject({ vcpus: 0, memoryMb: 384 });
		expect(isolate.cost.ratePerHour).toBe(hourlyRate(PLACEHOLDER_RATES, "isolate", { vcpus: 0, memoryMb: 384 }));
		const plain = await tom.createSandbox({ wait: true });
		expect(plain.resources).toMatchObject({ memoryMb: 256 });
	});

	it("makes a sandbox from a snapshot holding memory as the snapshot's machine, refusing another before storing it", async () => {
		const backend = createStubBackend();
		const create = vi.spyOn(backend, "create");
		const { tom } = setup(backend);
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const [paused] = (await tom.listSnapshots({ sandboxId: vm.id })).items;
		expect(paused).toMatchObject({ memory: true, size: "large" });
		const id = paused?.id ?? "";
		const before = (await tom.listSandboxes({ all: true })).items.length;

		for (const body of [
			{ resources: { vcpus: 4, memoryMb: 16_384 } },
			{ resources: { vcpus: 2, memoryMb: 8192 } },
			{ size: "small" as const },
		]) {
			const refused = await failure(tom.createSandbox({ type: "microvm", from: id, ...body }));
			expect(refused.code).toBe("invalid");
			expect(refused.message).toContain("holds its sandbox's memory");
		}
		// Nothing is stored for a refused create.
		expect((await tom.listSandboxes({ all: true })).items).toHaveLength(before);

		// Its own machine, asked by its numbers or not at all, is the snapshot's size.
		const same = await tom.createSandbox({ from: id, resources: { vcpus: 4, memoryMb: 8192 }, wait: true });
		expect(same).toMatchObject({ size: "large", state: "running" });
		const plain = await tom.createSandbox({ from: id, wait: true });
		expect(plain).toMatchObject({ size: "large", state: "running" });
		// Its backend is asked for the snapshot's own vCPUs and memory, and the disk it copies, which its host makes as the
		// snapshot's size.
		const restore = create.mock.calls.find(([spec]) => spec.sandboxId === plain.id)?.[0];
		expect(restore?.shape).toEqual(
			paused?.resources && {
				vcpus: paused.resources.vcpus,
				memoryMb: paused.resources.memoryMb,
				diskGb: paused.resources.diskGb,
			},
		);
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

	it("checks an ask against a memory snapshot's own record, never another host's sizes", () => {
		const pause = {
			id: "snap_p",
			memory: true,
			size: "large" as const,
			resources: { vcpus: 4, memoryMb: 8192, diskGb: 50 },
		};
		expect(restoreAsked(pause, {})).toEqual({});
		expect(restoreAsked(pause, { size: "large" })).toEqual({});
		expect(restoreAsked(pause, { shape: { vcpus: 4, memoryMb: 8192 } })).toEqual({});
		expect(restoreAsked(pause, { size: "large", shape: { vcpus: 4, memoryMb: 8192 } })).toEqual({});
		// Another name is another machine, whatever its numbers somewhere.
		expect(() => restoreAsked(pause, { size: "default" })).toThrow(/holds its sandbox's memory/);
		expect(() => restoreAsked(pause, { shape: { vcpus: 4, memoryMb: 16_384 } })).toThrow(/size large, 4 vCPU/);
		// One recording a size alone can't be checked against numbers: only its name or nothing.
		const named = { id: "snap_n", memory: true, size: "large" as const };
		expect(restoreAsked(named, { size: "large" })).toEqual({});
		expect(() => restoreAsked(named, { shape: { vcpus: 4, memoryMb: 8192 } })).toThrow(/size large\)/);
		// The disk alone, or no machine recorded: any ask, as before.
		expect(restoreAsked({ ...pause, memory: false }, { size: "small" })).toEqual({ size: "small" });
		expect(restoreAsked({ id: "snap_o", memory: true }, { size: "small" })).toEqual({ size: "small" });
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

	it("resizes a sandbox made from a snapshot of the disk alone", async () => {
		const { tom } = setup();
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { wait: true });
		const [stopped] = (await tom.listSnapshots({ sandboxId: vm.id })).items;
		expect(stopped?.memory).toBe(false);
		const bigger = await tom.createSandbox({
			from: stopped?.id ?? "",
			resources: { vcpus: 4, memoryMb: 16_384 },
			wait: true,
		});
		expect(bigger.resources).toMatchObject({ vcpus: 4, memoryMb: 16_384 });
	});

	it("refuses a sandbox with less memory than its saved snapshot's least, and keeps the least through a replace", async () => {
		const { tom } = setup();
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		const saved = await tom.saveSnapshot({ name: "monorepo-checks", sandboxId: vm.id, minMemoryMb: 16_384 });
		expect(saved.minMemoryMb).toBe(16_384);
		expect((await tom.getSnapshot(saved.id)).minMemoryMb).toBe(16_384);

		const before = (await tom.listSandboxes({ all: true })).items.length;
		// Its own machine (large, 8 GB), another size and a smaller shape: each refused before anything is made.
		for (const body of [{}, { size: "small" as const }, { resources: { vcpus: 8, memoryMb: 8192 } }]) {
			const refused = await failure(tom.createSandbox({ from: saved.id, ...body }));
			expect(refused.code).toBe("invalid");
			expect(refused.message).toContain("needs at least 16 GB of memory (16384 MB)");
		}
		expect((await tom.listSandboxes({ all: true })).items.length).toBe(before);

		const enough = await tom.createSandbox({ from: saved.id, resources: { vcpus: 8, memoryMb: 16_384 }, wait: true });
		expect(enough.resources).toMatchObject({ vcpus: 8, memoryMb: 16_384 });

		// A replace keeps it unless it says otherwise; 0 is none.
		const replaced = await tom.saveSnapshot({ name: "monorepo-checks", sandboxId: vm.id, replace: true });
		expect(replaced.minMemoryMb).toBe(16_384);
		const cleared = await tom.saveSnapshot({
			name: "monorepo-checks",
			sandboxId: vm.id,
			replace: true,
			minMemoryMb: 0,
		});
		expect(cleared.minMemoryMb).toBeUndefined();
		const any = await tom.createSandbox({ from: cleared.id, wait: true });
		expect(any.state).toBe("running");

		const isolate = await tom.createSandbox({ type: "isolate", wait: true });
		const wrongType = await failure(tom.saveSnapshot({ name: "iso", sandboxId: isolate.id, minMemoryMb: 1024 }));
		expect(wrongType.code).toBe("invalid");

		// Its source sandbox deleted: still checked, on the host that holds it.
		const kept = await tom.saveSnapshot({ name: "kept", sandboxId: vm.id, minMemoryMb: 16_384 });
		await tom.deleteSandbox(vm.id);
		for (const body of [{}, { size: "large" as const }]) {
			expect((await failure(tom.createSandbox({ from: kept.id, ...body }))).message).toContain("needs at least 16 GB");
		}
	});

	it("knows a size's memory only where the hosts it may go to agree on it", () => {
		const large = (memoryMb: number) => ({ name: "large" as const, vcpus: 4, memoryMb, diskGb: 40 });
		expect(memoryOf({ size: "large" }, [large(8192)])).toBe(8192);
		expect(memoryOf({ size: "large" }, [large(8192), large(8192)])).toBe(8192);
		expect(memoryOf({ size: "large" }, [large(16_384), large(8192)])).toBeUndefined();
		expect(memoryOf({ size: "large", shape: { vcpus: 8, memoryMb: 16_384 } }, [large(8192)])).toBe(16_384);
		// Its copied machine's, where it is that one.
		const copies = { size: "large" as const, resources: { vcpus: 4, memoryMb: 12_288, diskGb: 40 } };
		expect(memoryOf({ size: "large" }, [large(8192)], copies)).toBe(12_288);
		expect(memoryOf(undefined, [large(8192)])).toBeUndefined();
	});

	it("refuses a shape it can't make", async () => {
		const { tom } = setup();
		const refusals = [
			{ resources: { memoryMb: 600 } },
			{ resources: { memoryMb: 1024 } },
			{ resources: { vcpus: 2, memoryMb: 256 } },
			{ type: "microvm", resources: { memoryMb: 2048 } },
			{ type: "microvm", resources: { vcpus: 1, memoryMb: 16_384 } },
			{ type: "microvm", resources: { vcpus: 2, memoryMb: 3000 } },
			{ type: "microvm", resources: { vcpus: 2, memoryMb: 2048 }, size: "small" },
		] as const;
		for (const body of refusals) expect((await failure(tom.createSandbox(body))).code).toBe("invalid");
	});

	it("prices by vCPU and GB an hour", () => {
		const rates = { currency: "USD", microvmPerVcpuHour: 0.01, microvmPerGbHour: 0.002, isolatePerGbHour: 0.02 };
		expect(hourlyRate(rates, "microvm", { vcpus: 2, memoryMb: 4096 })).toBe(0.028);
		expect(hourlyRate(rates, "isolate", { vcpus: 0, memoryMb: 512 })).toBe(0.01);
		expect(checkShape("microvm", { vcpus: 2, memoryMb: 768 }, [{ vcpus: 2, memoryMb: 768 }])).toEqual({
			vcpus: 2,
			memoryMb: 768,
		});
	});

	it("makes a microVM with the disk it asks for, apart from its vCPUs and memory, and keeps it through fork and start", async () => {
		const { tom } = setup();
		const shapes = await tom.getSandboxShapes();
		// From the least the hosts give (the smallest preset's) to the most, the default preset's by default.
		expect(shapes.microvm?.diskGb).toEqual({ min: 10, max: 1024, step: 1, default: 20 });

		const custom = await tom.createSandbox({
			type: "microvm",
			resources: { vcpus: 2, memoryMb: 4096, diskGb: 64 },
			wait: true,
		});
		// Named by the preset its vCPUs and memory are, whatever its disk.
		expect(custom.size).toBe("default");
		expect(custom.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 64 });
		// Disk isn't priced.
		expect(custom.cost.ratePerHour).toBe(hourlyRate(PLACEHOLDER_RATES, "microvm", { vcpus: 2, memoryMb: 4096 }));

		// A disk alone goes to the default size's vCPUs and memory, or a named size's.
		const alone = await tom.createSandbox({ type: "microvm", resources: { diskGb: 100 }, wait: true });
		expect(alone.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 100 });
		const sized = await tom.createSandbox({ type: "microvm", size: "large", resources: { diskGb: 120 }, wait: true });
		expect(sized.resources).toEqual({ vcpus: 4, memoryMb: 8192, diskGb: 120 });

		// A fork, from a snapshot or live, has its source's disk; so does a start fresh from its snapshot.
		const [fork] = (await tom.forkSandbox(custom.id, { wait: true })).items;
		expect(fork?.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 64 });
		await tom.stopSandbox(custom.id, { wait: true });
		const started = await tom.startSandbox(custom.id, { wait: true });
		expect(started.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 64 });
		const saved = await tom.saveSnapshot({ name: "disk", sandboxId: custom.id });
		const fromSaved = await tom.createSandbox({ type: "microvm", from: saved.id, wait: true });
		expect(fromSaved.resources).toMatchObject({ diskGb: 64 });
		// Another vCPU count and memory, as the console sends them, or another size: still the snapshot's disk, where it
		// is bigger than theirs.
		const reshaped = await tom.createSandbox({
			type: "microvm",
			from: saved.id,
			resources: { vcpus: 2, memoryMb: 4096 },
			wait: true,
		});
		expect(reshaped.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 64 });
		const larger = await tom.createSandbox({
			type: "microvm",
			from: saved.id,
			resources: { vcpus: 4, memoryMb: 8192 },
			wait: true,
		});
		expect(larger.resources).toEqual({ vcpus: 4, memoryMb: 8192, diskGb: 64 });
		const [sizedFork] = (await tom.forkSandbox(custom.id, { snapshotId: saved.id, size: "large", wait: true })).items;
		expect(sizedFork?.resources).toEqual({ vcpus: 4, memoryMb: 8192, diskGb: 64 });
		// A size whose own disk is bigger: that size, whole.
		const [xlarge] = (await tom.forkSandbox(custom.id, { snapshotId: saved.id, size: "xlarge", wait: true })).items;
		expect(xlarge?.resources).toEqual({ vcpus: 8, memoryMb: 16384, diskGb: 80 });
		expect(xlarge?.size).toBe("xlarge");
		// A disk another preset has too (large's 40 GB), or smaller than its own size's: still the snapshot's, with its own
		// vCPUs and memory as the console sends them, or with others.
		for (const [size, diskGb, vcpus, memoryMb] of [
			["small", 40, 1, 1024],
			["default", 15, 2, 4096],
		] as const) {
			const made = await tom.createSandbox({ type: "microvm", size, resources: { diskGb }, wait: true });
			const kept = await tom.saveSnapshot({ name: `${size}-${diskGb}`, sandboxId: made.id });
			const same = await tom.createSandbox({
				type: "microvm",
				from: kept.id,
				resources: { vcpus, memoryMb },
				wait: true,
			});
			expect(same.resources).toEqual({ vcpus, memoryMb, diskGb });
		}
		const small = await tom.createSandbox({ type: "microvm", size: "small", resources: { diskGb: 40 }, wait: true });
		const smallKept = await tom.saveSnapshot({ name: "small-kept", sandboxId: small.id });
		const wider = await tom.createSandbox({
			type: "microvm",
			from: smallKept.id,
			resources: { vcpus: 2, memoryMb: 4096 },
			wait: true,
		});
		expect(wider.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 40 });
		const [defaultFork] = (await tom.forkSandbox(small.id, { snapshotId: smallKept.id, size: "default", wait: true }))
			.items;
		expect(defaultFork?.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 40 });
	});

	it("grows a snapshot's disk to the disk a create from it asks for, never shrinking it", async () => {
		const backend = createStubBackend();
		const create = vi.spyOn(backend, "create");
		const { tom } = setup(backend);
		const custom = await tom.createSandbox({
			type: "microvm",
			resources: { vcpus: 2, memoryMb: 4096, diskGb: 64 },
			wait: true,
		});
		const saved = await tom.saveSnapshot({ name: "disk", sandboxId: custom.id });
		expect(saved.resources).toMatchObject({ diskGb: 64 });
		const sentShape = () => create.mock.calls.at(-1)?.[0].shape;

		// A disk alone: the snapshot's machine, its disk grown; the host is asked for that disk.
		const alone = await tom.createSandbox({ type: "microvm", from: saved.id, resources: { diskGb: 200 }, wait: true });
		expect(alone.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 200 });
		expect(sentShape()).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 200 });
		// Beside its own vCPUs and memory, as rebuild scripts send them, or others.
		const own = await tom.createSandbox({
			from: saved.id,
			resources: { vcpus: 2, memoryMb: 4096, diskGb: 100 },
			wait: true,
		});
		expect(own.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 100 });
		const wider = await tom.createSandbox({
			from: saved.id,
			resources: { vcpus: 4, memoryMb: 8192, diskGb: 100 },
			wait: true,
		});
		expect(wider.resources).toEqual({ vcpus: 4, memoryMb: 8192, diskGb: 100 });
		expect(sentShape()).toEqual({ vcpus: 4, memoryMb: 8192, diskGb: 100 });
		// Beside a size: that size's vCPUs and memory, the disk asked for.
		const sized = await tom.createSandbox({
			from: saved.id,
			size: "xlarge",
			resources: { diskGb: 120 },
			wait: true,
		});
		expect(sized.resources).toEqual({ vcpus: 8, memoryMb: 16_384, diskGb: 120 });
		// Its own disk changes nothing.
		const same = await tom.createSandbox({ from: saved.id, resources: { diskGb: 64 }, wait: true });
		expect(same.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 64 });
		// A fork of the grown one, and a snapshot of it, keep the grown disk.
		const regrown = await tom.saveSnapshot({ name: "grown", sandboxId: alone.id });
		expect(regrown.resources).toMatchObject({ diskGb: 200 });
		const fromGrown = await tom.createSandbox({ from: regrown.id, wait: true });
		expect(fromGrown.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 200 });

		const before = (await tom.listSandboxes({ all: true })).items.length;
		// Smaller than the snapshot's, or out of range: refused, nothing stored.
		const smaller = await failure(tom.createSandbox({ from: saved.id, resources: { diskGb: 32 } }));
		expect(smaller.code).toBe("invalid");
		expect(smaller.message).toBe(
			"Snapshot disk has a 64 GB disk, and a sandbox made from it can't have less: ask for diskGb of at least 64, or leave it out",
		);
		for (const diskGb of [0, 70.5, 5000]) {
			expect((await failure(tom.createSandbox({ from: saved.id, resources: { diskGb } }))).code).toBe("invalid");
		}
		// More than any host gives a fresh custom disk (getSandboxShapes' microvm.diskGb.max): not_supported, as for one.
		const shapes = await tom.getSandboxShapes();
		const max = shapes.microvm?.diskGb?.max ?? 0;
		const big = await failure(tom.createSandbox({ from: saved.id, resources: { diskGb: max + 1 } }));
		expect(big.code).toBe("not_supported");
		expect(big.message).toContain(`a ${max + 1} GB disk`);
		expect((await tom.listSandboxes({ all: true })).items).toHaveLength(before);
	});

	it("refuses a grown disk from a snapshot that holds memory, which restores into its own machine", async () => {
		const { tom } = setup();
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const [paused] = (await tom.listSnapshots({ sandboxId: vm.id })).items;
		expect(paused).toMatchObject({ memory: true, size: "large" });
		const own = paused?.resources?.diskGb ?? 0;
		const refused = await failure(
			tom.createSandbox({ type: "microvm", from: paused?.id ?? "", resources: { diskGb: own + 10 } }),
		);
		expect(refused.code).toBe("invalid");
		expect(refused.message).toContain("holds its sandbox's memory, so a sandbox made from it keeps its");
		// Its own disk is that machine's: allowed.
		const same = await tom.createSandbox({ from: paused?.id ?? "", resources: { diskGb: own }, wait: true });
		expect(same.resources).toMatchObject({ vcpus: 4, memoryMb: 8192, diskGb: own });
	});

	it("refuses a disk out of range, on an isolate, or beside a size's vCPUs and memory", async () => {
		const { tom } = setup();
		const invalid = [
			{ type: "microvm", resources: { vcpus: 2, memoryMb: 4096, diskGb: 0 } },
			{ type: "microvm", resources: { vcpus: 2, memoryMb: 4096, diskGb: 2.5 } },
			{ type: "microvm", resources: { diskGb: 5000 } },
			{ resources: { memoryMb: 256, diskGb: 20 } },
			{ resources: { diskGb: 20 } },
			{ type: "microvm", size: "large", resources: { memoryMb: 8192, diskGb: 60 } },
		] as const;
		for (const body of invalid) expect((await failure(tom.createSandbox(body))).code).toBe("invalid");
		// Within what the API takes but more than any host gives: not_supported, before anything is stored.
		const big = await failure(
			tom.createSandbox({ type: "microvm", resources: { vcpus: 2, memoryMb: 4096, diskGb: 2000 } }),
		);
		expect(big.code).toBe("not_supported");
		expect(big.message).toMatch(/2000 GB disk/);
		const tiny = await failure(tom.createSandbox({ type: "microvm", resources: { diskGb: 4 } }));
		expect(tiny.code).toBe("not_supported");
	});

	it("offers a disk apart from the vCPUs and memory only where a host makes custom shapes", () => {
		const host = {
			id: "h",
			name: "h",
			version: "1",
			os: "linux",
			arch: "x86_64",
			tiers: ["microvm"],
			kvm: true,
			nestedVirtualisation: false,
			capacity: { vcpus: 8, memoryMb: 16_384, diskGb: 300 },
			labels: {},
		} as const;
		const sizes = [
			{ name: "small", vcpus: 1, memoryMb: 1024, diskGb: 10 },
			{ name: "default", vcpus: 2, memoryMb: 2048, diskGb: 20 },
		] as const;
		expect(microvmShapes([host], sizes)).not.toHaveProperty("diskGb");
		const custom = { ...host, features: ["custom-shapes"] };
		// A host from before it said its limits: its smallest preset's disk, at most its free disk.
		expect(microvmShapes([custom], sizes)?.diskGb).toEqual({ min: 10, max: 300, step: 1, default: 20 });
		// One that says: its limits, the most no more than its free disk; across hosts, the least and the most.
		const said = { ...custom, disk: { minGb: 15, maxGb: 200 } };
		expect(microvmShapes([said], sizes)?.diskGb).toEqual({ min: 15, max: 200, step: 1, default: 20 });
		// One without room for its least offers none, and with no other host, no disk may be chosen.
		const full = { ...said, id: "full", capacity: { ...host.capacity, diskGb: 5 } };
		expect(microvmShapes([full], sizes)).not.toHaveProperty("diskGb");
		// The free disk it last reported, not what it had when it started: more or less, and none free as none.
		expect(microvmShapes([{ ...said, freeDiskGb: 120 }], sizes)?.diskGb).toMatchObject({ max: 120 });
		expect(microvmShapes([{ ...full, freeDiskGb: 180 }], sizes)?.diskGb).toMatchObject({ max: 180 });
		expect(microvmShapes([{ ...said, freeDiskGb: 0 }], sizes)).not.toHaveProperty("diskGb");
		expect(microvmShapes([{ ...said, freeDiskGb: 0 }], sizes)?.custom).toBe(true);
		// A full host with a big least adds nothing to another's range.
		const bigFull = { ...said, id: "big", disk: { minGb: 1000, maxGb: 2000 }, freeDiskGb: 0 };
		const small = { ...said, id: "small", disk: { minGb: 10, maxGb: 100 }, freeDiskGb: 100 };
		expect(microvmShapes([bigFull, small], sizes)?.diskGb).toEqual({ min: 10, max: 100, step: 1, default: 20 });
		const roomy = {
			...said,
			id: "roomy",
			disk: { minGb: 30, maxGb: 2000 },
			capacity: { ...host.capacity, diskGb: 900 },
		};
		expect(microvmShapes([said, roomy], sizes)?.diskGb).toEqual({ min: 15, max: 900, step: 1, default: 20 });

		// A whole shape with a disk, checked against the hosts' limits.
		expect(shapeFor("microvm", { vcpus: 3, memoryMb: 4096, diskGb: 150 }, [said], sizes)).toEqual({
			vcpus: 3,
			memoryMb: 4096,
			diskGb: 150,
		});
		expect(() => shapeFor("microvm", { vcpus: 3, memoryMb: 4096, diskGb: 250 }, [said], sizes)).toThrow(/250 GB disk/);
		// A preset's own numbers and disk need no custom shapes; another disk does.
		expect(shapeFor("microvm", { vcpus: 2, memoryMb: 2048, diskGb: 20 }, [host], sizes)).toMatchObject({ diskGb: 20 });
		expect(() => shapeFor("microvm", { vcpus: 2, memoryMb: 2048, diskGb: 40 }, [host], sizes)).toThrow(
			/No host this sandbox may use/,
		);
		// A disk alone is the default size's (`sandboxMachine`).
		expect(shapeFor("microvm", { diskGb: 40 }, [said], sizes)).toBeUndefined();
		// A host from before it said its limits is admitted as placement admits it, 1 to 4096 GB, whatever the slider
		// offers.
		for (const diskGb of [5, 1500, 4096]) {
			expect(shapeFor("microvm", { vcpus: 3, memoryMb: 4096, diskGb }, [custom], sizes)).toMatchObject({ diskGb });
		}
		// A preset's disk outside the limits, as a custom shape given it by default records it: admitted, as placement does.
		const high = { ...custom, disk: { minGb: 60, maxGb: 200 } };
		expect(shapeFor("microvm", { vcpus: 3, memoryMb: 4096, diskGb: 20 }, [high], sizes)).toMatchObject({ diskGb: 20 });
		expect(() => shapeFor("microvm", { vcpus: 3, memoryMb: 4096, diskGb: 30 }, [high], sizes)).toThrow(/30 GB disk/);
	});

	it("offers a host's presets, and any shape where it makes them", () => {
		const host = {
			id: "h",
			name: "h",
			version: "1",
			os: "linux",
			arch: "x86_64",
			tiers: ["microvm"],
			kvm: true,
			nestedVirtualisation: false,
			capacity: { vcpus: 8, memoryMb: 16_384, diskGb: 200 },
			labels: {},
		} as const;
		const sizes = [{ name: "default", vcpus: 2, memoryMb: 2048, diskGb: 20 }] as const;
		const named = microvmShapes([host], sizes);
		expect(named).toMatchObject({ vcpus: { max: 2 }, memoryMb: { max: 2048 }, custom: false });
		const custom = microvmShapes([{ ...host, features: ["custom-shapes"] }], sizes);
		expect(custom).toMatchObject({ vcpus: { max: 8 }, memoryMb: { max: 16_384 }, custom: true });
		expect(custom?.presets).toEqual([{ name: "default", vcpus: 2, memoryMb: 2048, diskGb: 20 }]);
		expect(microvmShapes([], sizes)).toBeUndefined();
	});

	it("keeps hosts' different shapes under one name apart", () => {
		const host = {
			id: "a",
			name: "a",
			version: "1",
			os: "linux",
			arch: "x86_64",
			tiers: ["microvm"],
			kvm: true,
			nestedVirtualisation: false,
			capacity: { vcpus: 8, memoryMb: 16_384, diskGb: 200 },
			labels: {},
			features: ["custom-shapes"],
		} as const;
		const four = { ...host, sizes: [{ name: "default" as const, vcpus: 4, memoryMb: 2048, diskGb: 20 }] };
		const two = { ...host, id: "b", sizes: [{ name: "default" as const, vcpus: 2, memoryMb: 4096, diskGb: 40 }] };
		const shapes = microvmShapes([four, two], []);
		expect(shapes?.presets).toEqual([
			{ name: "default", vcpus: 2, memoryMb: 4096, diskGb: 40 },
			{ name: "default", vcpus: 4, memoryMb: 2048, diskGb: 20 },
		]);
		// The same shape on both: one entry.
		const same = microvmShapes([four, { ...four, id: "c" }], []);
		expect(same?.presets).toEqual([{ name: "default", vcpus: 4, memoryMb: 2048, diskGb: 20 }]);
	});

	it("checks a shape against the hosts this create may use only, however full they are", () => {
		const host = {
			id: "named",
			name: "named",
			version: "1",
			os: "linux",
			arch: "x86_64",
			tiers: ["microvm"],
			kvm: true,
			nestedVirtualisation: false,
			capacity: { vcpus: 8, memoryMb: 16_384, diskGb: 200 },
			labels: {},
		} as const;
		const sizes = [{ name: "default", vcpus: 2, memoryMb: 2048, diskGb: 20 }] as const;
		const custom = { vcpus: 3, memoryMb: 6144 };
		// Only named sizes where it may go: another account's upgraded host doesn't count.
		expect(() => shapeFor("microvm", custom, [host], sizes)).toThrow(/No host this sandbox may use/);
		expect(shapeFor("microvm", { vcpus: 2, memoryMb: 2048 }, [host], sizes)).toEqual({ vcpus: 2, memoryMb: 2048 });
		expect(shapeFor("microvm", custom, [{ ...host, features: ["custom-shapes"] }], sizes)).toEqual(custom);
		// From a snapshot it boots on the snapshot's host as it was.
		expect(shapeFor("microvm", custom, [host], sizes, false)).toEqual(custom);
		expect(shapeFor("isolate", undefined, [], sizes)).toEqual({ vcpus: 0, memoryMb: 256 });
		expect(shapeFor("microvm", undefined, [], sizes)).toBeUndefined();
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

	it.each([
		{ how: "stopped", keepMemory: false, state: "stopped", reason: "A stop was asked for" },
		{ how: "paused", keepMemory: true, state: "paused", reason: "A stop was asked for" },
		{ how: "stopped for idling", idle: true, keepMemory: false, state: "stopped", reason: "idle-stop" },
	])("makes a stop again whose gateway went before its host was asked: $how", async (each) => {
		let clock = Date.UTC(2026, 0, 1);
		const store = createMemoryStore();
		const stub = createStubBackend({ now: () => clock });
		const wakes: number[] = [];
		// The gateway goes as it asks: what it hears of it, long after, is nobody's.
		const asked = unanswered();
		const gone = setup(
			{ ...stub, stop: () => asked.promise },
			{
				now: () => clock,
				store,
				duties: { mode: "alarm", wakeAt: (at) => void wakes.push(at) },
			},
		);
		const box = await gone.tom.createSandbox({
			type: "microvm",
			autoStopMinutes: null,
			wait: true,
			...(each.idle === true ? { idleStopMinutes: 1 } : {}),
		});
		if (each.idle === true) {
			clock += 10 * 60_000;
			await gone.api.service.sweep();
		} else await gone.tom.stopSandbox(box.id, { keepMemory: each.keepMemory });
		expect((await store.sandboxes.get(box.id))?.state).toBe("stopping");
		const lapses = clock + 5 * 60_000;
		expect(wakes).toContain(lapses);

		const next = setup(stub, { now: () => clock, store });
		// Its gateway may still be at it until its claim lapses.
		expect(await next.api.service.runDuties()).toBe(lapses);
		expect((await store.sandboxes.get(box.id))?.state).toBe("stopping");
		clock = lapses;
		await next.api.service.runDuties();
		await next.api.service.idle();
		expect(await store.sandboxes.get(box.id)).toMatchObject({ state: each.state, reason: each.reason });
		expect(await next.api.service.runDuties()).toBeUndefined();
		asked.reject(new KantelError("not_found", "No such sandbox"));
		await gone.api.service.idle();
		expect((await store.sandboxes.get(box.id))?.state).toBe(each.state);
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
	it("needs hosts:admin", async () => {
		const { api, client, root, tom } = setup();
		expect((await failure(tom.listHosts())).code).toBe("forbidden");
		const plain = client((await root.createApiKey({ name: "plain", preset: "admin" })).secret);
		expect((await failure(plain.listHosts())).code).toBe("forbidden");

		const ops = client((await root.createApiKey({ name: "ops", scopes: ["hosts:admin"] })).secret);
		const hosts = await ops.listHosts();
		expect(hosts.items.map((host) => host.id)).toEqual([STUB_HOST_ID]);
		const token = await ops.createHostJoinToken({ name: "box" });
		expect(token.token).toMatch(/^kth_/);
		expect(token.command).toBe(
			`curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url http://compute.test --token ${token.token}`,
		);

		const drained = await ops.updateHost(STUB_HOST_ID, { draining: true });
		expect(drained.state).toBe("draining");
		expect((await failure(tom.createSandbox({}))).code).toBe("unavailable");

		expect(await api.fetch(new Request("http://compute.test/v1/sessions"))).toBeUndefined();
		expect(await api.fetch(new Request("http://compute.test/elsewhere"))).toBeUndefined();
	});

	it("shows a host's memory as the backend last said, without writing it to the host's record", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		const report: computeSchema.HostMemory = {
			mode: "used",
			state: "ok",
			totalMiB: 128_000,
			reserveMiB: 12_800,
			capacityMiB: 115_200,
			reservedMiB: 131_072,
			committedMiB: 45_056,
			guestUsedMiB: 12_288,
			residentMiB: 24_576,
			availableMiB: 100_000,
			swapUsedMiB: 0,
			pressureSome: 0,
			pressureFull: 0,
			maxRatio: 2.5,
			measuredAt: 1_700_000_000_000,
		};
		let memory: computeSchema.HostMemory | undefined;
		const backend: SandboxBackend = {
			...stub,
			capabilities: async () => {
				const read = await stub.capabilities();
				return {
					...read,
					hosts: (read.hosts ?? []).map((host) => (memory === undefined ? host : { ...host, memory })),
				};
			},
		};
		const { root } = setup(backend, { store });
		expect((await root.getHost(STUB_HOST_ID)).memory).toBeUndefined();
		memory = report;
		expect((await root.listHosts()).items[0]?.memory).toEqual(report);
		// It moves on every heartbeat: the record is never written for it.
		const written = await store.hosts.get(STUB_HOST_ID);
		memory = { ...report, committedMiB: 50_000 };
		expect((await root.listHosts()).items[0]?.memory?.committedMiB).toBe(50_000);
		expect(await store.hosts.get(STUB_HOST_ID)).toEqual(written);
		expect(written).not.toHaveProperty("memory");
		// A host that stops saying has none.
		memory = undefined;
		expect((await root.listHosts()).items[0]?.memory).toBeUndefined();
	});

	it("shows how a host reaches its mesh peers as the backend last said, without writing it to the host's record", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		const report: computeSchema.HostMesh = {
			address: "fd4b:91c2:7e10:0:5a1e:3f20:9c4d:1b07",
			peers: [
				{
					hostId: "host_b",
					path: "direct",
					endpoint: "203.0.113.24:51820",
					lastHandshake: 1_700_000_000_000,
					rttMs: 0.4,
				},
				{ hostId: "host_c", path: "none" },
			],
		};
		let mesh: computeSchema.HostMesh | undefined;
		const backend: SandboxBackend = {
			...stub,
			capabilities: async () => {
				const read = await stub.capabilities();
				return {
					...read,
					hosts: (read.hosts ?? []).map((host) => (mesh === undefined ? host : { ...host, mesh })),
				};
			},
		};
		const { root } = setup(backend, { store });
		expect((await root.getHost(STUB_HOST_ID)).mesh).toBeUndefined();
		mesh = report;
		expect((await root.getHost(STUB_HOST_ID)).mesh).toEqual(report);
		expect((await root.listHosts()).items[0]?.mesh).toEqual(report);
		const written = await store.hosts.get(STUB_HOST_ID);
		expect(written).not.toHaveProperty("mesh");
		// A host whose mesh went down (its pool's sync off) has none.
		mesh = undefined;
		expect((await root.listHosts()).items[0]?.mesh).toBeUndefined();
		// Nor has a revoked one, though its last report is still read.
		mesh = report;
		expect((await root.listHosts()).items[0]?.mesh).toEqual(report);
		const revoked = await root.revokeHost(STUB_HOST_ID);
		expect(revoked.state).toBe("revoked");
		expect(revoked.mesh).toBeUndefined();
	});

	it("shows what takes a host's disk as the host last measured it, its snapshots split by their records", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		const rest = {
			totalBytes: 1_000,
			usedBytes: 600,
			sandboxesBytes: 150,
			imagesBytes: 50,
			templatesBytes: 40,
			bundlesBytes: 10,
			otherBytes: 50,
			measuredAt: 1_700_000_000_000,
		};
		const measured = { ...rest, snapshotsBytes: 300 };
		let disk: BackendDiskUsage | undefined;
		const backend: SandboxBackend = {
			...stub,
			capabilities: async () => {
				const read = await stub.capabilities();
				return {
					...read,
					hosts: (read.hosts ?? []).map((host) => (disk === undefined ? host : { ...host, diskUsage: disk })),
				};
			},
		};
		const { root, tom } = setup(backend, { store });
		expect((await root.getHost(STUB_HOST_ID)).diskUsage).toBeUndefined();
		disk = measured;
		await root.createHostJoinToken({});
		// No saved snapshots: all of it is automatic, a manual take (which a host keeps as saved) included.
		const sandbox = await tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
		await tom.takeSnapshot(sandbox.id, {});
		// An isolate's save is among its sandbox's files on the host, not its snapshots: it counts for neither.
		const isolate = await tom.createSandbox({ type: "isolate", autoStopMinutes: null, wait: true });
		const isolateSave = await tom.saveSnapshot({ name: "isolate", sandboxId: isolate.id });
		await store.snapshots.update(isolateSave.id, (current) => ({ ...current, sizeBytes: 100 }));
		expect((await root.listHosts()).items[0]?.diskUsage).toEqual({
			...rest,
			savedSnapshotsBytes: 0,
			automaticSnapshotsBytes: 300,
		});
		// A save counts its size as saved, and the rest stays automatic.
		const saved = await tom.saveSnapshot({ name: "golden", sandboxId: sandbox.id });
		await store.snapshots.update(saved.id, (current) => ({ ...current, sizeBytes: 100 }));
		expect((await root.getHost(STUB_HOST_ID)).diskUsage).toMatchObject({
			savedSnapshotsBytes: 100,
			automaticSnapshotsBytes: 200,
		});
		// Never more than the host measured for its snapshots.
		await store.snapshots.update(saved.id, (current) => ({ ...current, sizeBytes: 1_000 }));
		expect((await root.getHost(STUB_HOST_ID)).diskUsage).toMatchObject({
			savedSnapshotsBytes: 300,
			automaticSnapshotsBytes: 0,
		});

		// A host that splits its snapshots by snapshot: saved is what the saved ones hold of those files, each group once,
		// whatever their sizes say (memory the save shares with its sandbox, say, is the sandbox's).
		const savedRef = await refOf(store, saved.id);
		const autoRef = `${STUB_HOST_ID}/snap-auto`;
		const otherRef = `${STUB_HOST_ID}/snap-other`;
		disk = {
			...measured,
			snapshotOwnBytes: { [savedRef]: 40, [autoRef]: 100, [otherRef]: 60 },
			snapshotShared: [
				{ refs: [savedRef, autoRef], bytes: 70 },
				{ refs: [autoRef, otherRef], bytes: 30 },
			],
		};
		await root.createHostJoinToken({});
		expect((await root.getHost(STUB_HOST_ID)).diskUsage).toEqual({
			...rest,
			savedSnapshotsBytes: 110,
			automaticSnapshotsBytes: 190,
		});
	});

	it("answers a host's room as it is now, and writes it down once a minute", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		let [clock, diskGb] = [Date.now(), 500];
		const held = {
			snapshotsBytes: 0,
			sandboxesBytes: 0,
			imagesBytes: 0,
			templatesBytes: 0,
			bundlesBytes: 0,
			otherBytes: 0,
		};
		const backend: SandboxBackend = {
			...stub,
			capabilities: async () => {
				const read = await stub.capabilities();
				return {
					...read,
					hosts: read.hosts.map((host) => ({
						...host,
						capacity: { ...host.capacity, diskGb },
						diskUsage: { ...held, totalBytes: 1_000, usedBytes: 1_000 - diskGb, measuredAt: clock },
					})),
				};
			},
		};
		const { root } = setup(backend, { store, now: () => clock });
		const kept = async () => (await store.hosts.get(STUB_HOST_ID))?.capacity.diskGb;
		// The second read writes the new record once more, its fields in another order.
		await root.listHosts();
		await root.listHosts();
		const written = vi.spyOn(store.hosts, "update");
		clock += HOST_SEEN_PRECISION_MS - 1;
		diskGb = 400;
		const now = { capacity: { diskGb: 400 }, diskUsage: { usedBytes: 600 } };
		expect((await root.listHosts()).items[0]).toMatchObject(now);
		expect(written).not.toHaveBeenCalled();
		// A change to the host answers it as fresh, though its record has the older.
		expect(await root.updateHost(STUB_HOST_ID, { savedSnapshotBytesLimit: 5 })).toMatchObject(now);
		expect(await kept()).toBe(500);
		clock += 1;
		await root.listHosts();
		expect(await kept()).toBe(400);
	});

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

	it("sets the public URL join commands use, and goes back to the deployment's own", async () => {
		const { root, tom } = setup();
		const before = await root.getPublicUrl();
		expect(before).toEqual({
			publicUrl: "http://compute.test",
			source: "deployment",
			deploymentUrl: "http://compute.test",
			loopback: false,
		});
		expect((await failure(tom.getPublicUrl())).code).toBe("forbidden");
		expect((await failure(tom.setPublicUrl({ publicUrl: "https://kantel.example.com" }))).code).toBe("forbidden");

		const set = await root.setPublicUrl({ publicUrl: "https://kantel.example.com/" });
		expect(set).toEqual({
			publicUrl: "https://kantel.example.com",
			source: "console",
			deploymentUrl: "http://compute.test",
			loopback: false,
		});
		const token = await root.createHostJoinToken({});
		expect(token.command).toContain(`--url https://kantel.example.com --token ${token.token}`);

		for (const bad of ["kantel.example.com", "ftp://kantel.example.com", "https://kantel.example.com/console"]) {
			expect((await failure(root.setPublicUrl({ publicUrl: bad }))).code).toBe("invalid");
		}
		// A host the URL parser allows but a shell would run, when the join command is pasted.
		for (const bad of [
			"https://$(id).example.com",
			"https://`id`.example.com",
			"http://a;id.example.com",
			"http://a&b.com",
		]) {
			expect((await failure(root.setPublicUrl({ publicUrl: bad }))).code).toBe("invalid");
		}
		expect((await root.getPublicUrl()).publicUrl).toBe("https://kantel.example.com");
		const safe = await root.createHostJoinToken({});
		expect(safe.command).toContain(`--url https://kantel.example.com --token ${safe.token}`);

		expect(await root.setPublicUrl({ publicUrl: "http://127.0.0.1:58090" })).toMatchObject({ loopback: true });
		expect(await root.setPublicUrl({ publicUrl: null })).toEqual(before);
		expect((await root.createHostJoinToken({})).command).toContain("--url http://compute.test --token");
	});

	it("tells a loopback public URL from one other machines can reach", () => {
		for (const url of ["http://127.0.0.1:58090", "http://localhost:8080", "http://[::1]:58090", "http://0.0.0.0"]) {
			expect(isLoopbackUrl(url)).toBe(true);
		}
		for (const url of ["https://kantel.example.com", "http://10.0.0.5:58090", "http://kantel.tail1234.ts.net"]) {
			expect(isLoopbackUrl(url)).toBe(false);
		}
		expect(publicOrigin(" https://Kantel.Example.com/ ")).toBe("https://kantel.example.com");
		// DNS names, ports, IPv4 and IPv6, and an international name in its punycode form.
		expect(publicOrigin("http://10.0.0.5:58090")).toBe("http://10.0.0.5:58090");
		expect(publicOrigin("http://[fd00::5]:58090/")).toBe("http://[fd00::5]:58090");
		expect(publicOrigin("https://kantel.tail1234.ts.net:8443")).toBe("https://kantel.tail1234.ts.net:8443");
		expect(publicOrigin("https://bücher.example")).toBe("https://xn--bcher-kva.example");
		for (const bad of ["https://$(id).example.com", "https://a'b.example.com", "https://a!b.example.com"]) {
			expect(() => publicOrigin(bad)).toThrow("domain name or an IP address");
		}
	});

	it("says a revoked host's sandboxes can't be reached, and lets them be deleted", async () => {
		const { tom, root } = setup();
		const running = await tom.createSandbox({ wait: true });
		const stopped = await tom.createSandbox({ wait: true });
		await tom.stopSandbox(stopped.id, { wait: true });
		await root.revokeHost(STUB_HOST_ID);
		for (const id of [running.id, stopped.id]) {
			const after = await tom.getSandbox(id);
			expect(after).toMatchObject({ state: "error", reason: HOST_REVOKED_REASON });
		}
		const deleted = await tom.deleteSandbox(running.id);
		expect(deleted.state).toBe("deleted");
	});

	it("says which hosts are out of date, updates one, and shows it updating until it's back on the version", async () => {
		const stub = createStubBackend();
		let version = "0.4.1";
		const asked: string[] = [];
		const backend: SandboxBackend = {
			...stub,
			async capabilities() {
				const caps = await stub.capabilities();
				return {
					...caps,
					hosts: caps.hosts.map((host) => ({
						...host,
						version,
						latestVersion: "0.4.2",
						...(version === "0.4.2" ? {} : { updateAvailable: true }),
					})),
				};
			},
			async updateHostAgent(hostId) {
				asked.push(hostId);
				return { version: "0.4.2" };
			},
		};
		const { root, tom } = setup(backend);
		const listed = await root.listHosts();
		expect(listed.items[0]).toMatchObject({ version: "0.4.1", latestVersion: "0.4.2", updateAvailable: true });
		expect(listed.items[0]?.updating).toBeUndefined();
		// Only the deployment's super-admin updates its hosts.
		expect((await failure(tom.updateHostAgent(STUB_HOST_ID))).code).toBe("forbidden");

		const started = Date.now();
		const updating = await root.updateHostAgent(STUB_HOST_ID);
		expect(asked).toEqual([STUB_HOST_ID]);
		expect(updating.updating).toEqual({ version: "0.4.2", requestedAt: expect.any(Number) });
		expect((await root.getHost(STUB_HOST_ID)).updating?.version).toBe("0.4.2");
		// Ten minutes on without coming back on it, it isn't said to be updating any more.
		const clock = vi.spyOn(Date, "now").mockReturnValue(started + 11 * 60 * 1000);
		try {
			expect((await root.getHost(STUB_HOST_ID)).updating).toBeUndefined();
		} finally {
			clock.mockRestore();
		}
		await root.updateHostAgent(STUB_HOST_ID);
		// Back on the new version: no longer updating, nor out of date.
		version = "0.4.2";
		const back = await root.getHost(STUB_HOST_ID);
		expect(back).toMatchObject({ version: "0.4.2", latestVersion: "0.4.2" });
		expect(back.updating).toBeUndefined();
		expect(back.updateAvailable).toBeUndefined();
	});

	it("ends an update once the host says it failed since it was asked for, and says why", async () => {
		const stub = createStubBackend();
		let updateFailed: { version: string; reason: string; at: number } | undefined;
		const { root } = setup({
			...stub,
			async capabilities() {
				const capabilities = await stub.capabilities();
				return {
					...capabilities,
					hosts: (capabilities.hosts ?? []).map((host) => ({
						...host,
						version: "0.4.1",
						latestVersion: "0.4.2",
						updateAvailable: true,
						...(updateFailed === undefined ? {} : { updateFailed }),
					})),
				};
			},
			updateHostAgent: async () => ({ version: "0.4.2" }),
		});
		await root.listHosts();
		// Its last one's failure, which its next report no longer has, doesn't end this one.
		updateFailed = { version: "0.4.2", reason: "GitHub is down", at: Date.now() - 60_000 };
		expect((await root.getHost(STUB_HOST_ID)).updateFailed).toEqual(updateFailed);
		await root.updateHostAgent(STUB_HOST_ID);
		const under = await root.getHost(STUB_HOST_ID);
		expect(under.updating?.version).toBe("0.4.2");
		expect(under.updateFailed).toBeUndefined();

		updateFailed = { version: "0.4.2", reason: "it isn't Kantel's", at: Date.now() + 1 };
		const failed = await root.getHost(STUB_HOST_ID);
		expect(failed.updating).toBeUndefined();
		expect(failed.updateFailed).toEqual(updateFailed);
	});

	it("checks for host updates for the super-admin only, where the backend reads releases", async () => {
		const stub = createStubBackend();
		let checks = 0;
		const { root, tom } = setup({
			...stub,
			async checkHostUpdates() {
				checks += 1;
				return checks === 1 ? { checked: true, latestVersion: "0.3.1" } : { checked: false };
			},
		});
		expect((await failure(tom.checkHostUpdates())).code).toBe("forbidden");
		expect(checks).toBe(0);
		expect(await root.checkHostUpdates()).toEqual({ checked: true, latestVersion: "0.3.1" });
		expect(await root.checkHostUpdates()).toEqual({ checked: false });
		expect((await failure(setup().root.checkHostUpdates())).code).toBe("not_supported");
	});

	it("refuses an update where the backend doesn't update hosts", async () => {
		const { root } = setup();
		expect((await failure(root.updateHostAgent(STUB_HOST_ID))).code).toBe("not_supported");
		// A host the stub reports names no version to run, so it isn't said to be out of date.
		const [host] = (await root.listHosts()).items;
		expect(host?.latestVersion).toBeUndefined();
		expect(host?.updateAvailable).toBeUndefined();
	});

	it("doesn't run a first create on a host revoked while the host made it", async () => {
		const stub = createStubBackend();
		let revokeMeanwhile: (() => Promise<unknown>) | undefined;
		const { tom, root } = setup({
			...stub,
			// Where it is placed while it boots, as a host backend records it before asking the host.
			placedOn: async () => STUB_HOST_ID,
			// The host makes it, and before its record names the host, the host is revoked and its sandboxes scanned.
			async create(spec) {
				const placement = await stub.create(spec);
				await revokeMeanwhile?.();
				return placement;
			},
		});
		revokeMeanwhile = () => root.revokeHost(STUB_HOST_ID);
		const sandbox = await tom.createSandbox({ wait: true });
		expect(sandbox).toMatchObject({ state: "error", reason: HOST_REVOKED_REASON });
		expect((await tom.getSandbox(sandbox.id)).state).toBe("error");
	});

	it("fails a revocation whose sandbox write failed, and finishes it when it is made again", async () => {
		const store = createMemoryStore();
		const sandboxes = store.sandboxes;
		let failNext = false;
		const { tom, root } = setup(createStubBackend(), {
			store: {
				...store,
				sandboxes: {
					...sandboxes,
					async update(id, change, ...rest) {
						if (failNext) {
							failNext = false;
							throw new Error("The database is away");
						}
						return sandboxes.update(id, change, ...rest);
					},
				},
			},
		});
		const sandbox = await tom.createSandbox({ wait: true });
		failNext = true;
		await failure(root.revokeHost(STUB_HOST_ID));
		// Not claimed done: it still says what it was, and the host is revoked.
		expect((await tom.getSandbox(sandbox.id)).state).toBe("running");
		expect((await root.listHosts()).items.find((host) => host.id === STUB_HOST_ID)?.state).toBe("revoked");
		await root.revokeHost(STUB_HOST_ID);
		expect(await tom.getSandbox(sandbox.id)).toMatchObject({ state: "error", reason: HOST_REVOKED_REASON });
	});

	it("runs a first create stranded for a revoked host its boot didn't end up on", async () => {
		const stub = createStubBackend();
		let revokeMeanwhile: (() => Promise<unknown>) | undefined;
		const { tom, root } = setup({
			...stub,
			// Its placement read as the revoked host (as a template restore's, before it booted fresh elsewhere).
			placedOn: async () => STUB_HOST_ID,
			async create(spec) {
				const placement = await stub.create(spec);
				await revokeMeanwhile?.();
				return { ...placement, hostId: "host_elsewhere" };
			},
		});
		revokeMeanwhile = () => root.revokeHost(STUB_HOST_ID);
		const sandbox = await tom.createSandbox({ wait: true });
		expect(sandbox.state).toBe("running");
		expect(sandbox.reason).toBeUndefined();
	});

	/**
	 * A stub whose first create is read as placed on `placedOn()` by a revocation, and ends on `endsOn`; with `reconcile`,
	 * its egress changes while it boots, and the revocation lands while that egress is being sent.
	 */
	function revokedMidBoot(options: { endsOn: string; reconcile?: boolean; alsoRevoke?: string; refuse?: boolean }) {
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

	it("doesn't run a first create whose host is revoked while its egress is being reconciled", async () => {
		const { tom, delivered } = revokedMidBoot({ endsOn: STUB_HOST_ID, reconcile: true });
		const sandbox = await tom.createSandbox({ wait: true });
		expect(delivered.length).toBeGreaterThan(0);
		expect(sandbox).toMatchObject({ state: "error", reason: HOST_REVOKED_REASON });
	});

	it("runs, with its egress as it is now, a first create whose egress was reconciled on a host that wasn't revoked", async () => {
		const { tom, store, delivered } = revokedMidBoot({ endsOn: "host_elsewhere", reconcile: true });
		const sandbox = await tom.createSandbox({ wait: true });
		expect(sandbox.state).toBe("running");
		const stored = await store.sandboxes.get(sandbox.id);
		expect(delivered).toContain(stored?.egressRevision);
		expect(stored?.egressApplied).toBe(stored?.egressRevision);
	});

	it("ends a first create whose host is revoked before its egress is refused in error, not handed back from a stop", async () => {
		const { tom } = revokedMidBoot({ endsOn: STUB_HOST_ID, reconcile: true, refuse: true });
		const sandbox = await tom.createSandbox({ wait: true });
		expect(sandbox).toMatchObject({ state: "error", reason: HOST_REVOKED_REASON });
	});

	it("sends egress its host failed to take again within seconds, on the deployment's alarm", async () => {
		const clock = Date.now();
		const wakes: number[] = [];
		const store = createMemoryStore();
		let failing = false;
		const taken: (number | undefined)[] = [];
		const { api, tom } = setup(
			{
				...createStubBackend(),
				async updateEgress(_sandboxId, _egress, revision) {
					if (failing) throw new KantelError("unavailable", "It didn't answer");
					taken.push(revision);
				},
			},
			{ store, now: () => clock, duties: { mode: "alarm", wakeAt: (at) => void wakes.push(at) } },
		);
		const sandbox = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		failing = true;
		await store.sandboxes.update(sandbox.id, (current) => ({
			...current,
			egressRevision: (current.egressRevision ?? 0) + 1,
		}));
		const revision = (await store.sandboxes.get(sandbox.id))?.egressRevision;
		wakes.length = 0;
		await api.service.runDuties();
		await api.service.idle();
		expect(wakes).toContain(clock + 10_000);

		failing = false;
		await api.service.runDuties();
		await api.service.idle();
		expect(taken.at(-1)).toBe(revision);
		expect((await store.sandboxes.get(sandbox.id))?.egressApplied).toBe(revision);
	});

	it("doesn't run a first create that moved to another host revoked too", async () => {
		const { tom } = revokedMidBoot({ endsOn: "host_elsewhere", alsoRevoke: "host_elsewhere" });
		const sandbox = await tom.createSandbox({ wait: true });
		expect(sandbox).toMatchObject({ state: "error", reason: HOST_REVOKED_REASON });
	});

	it("doesn't strand a boot whose record moved on after its placement was read", async () => {
		const stub = createStubBackend();
		const store = createMemoryStore();
		let revokeMeanwhile: (() => Promise<unknown>) | undefined;
		let moveOn: ((sandboxId: string) => Promise<unknown>) | undefined;
		const { tom, root } = setup(
			{
				...stub,
				// Read as the revoked host; then, before the scan writes, the sandbox moves on (a recovery, say).
				async placedOn(sandboxId) {
					await moveOn?.(sandboxId);
					return STUB_HOST_ID;
				},
				async create(spec) {
					const placement = await stub.create(spec);
					await revokeMeanwhile?.();
					return { ...placement, hostId: "host_elsewhere" };
				},
			},
			{ store },
		);
		moveOn = (sandboxId) =>
			store.sandboxes.update(sandboxId, (current) => ({ ...current, lifecycle: (current.lifecycle ?? 0) + 2 }));
		revokeMeanwhile = () => root.revokeHost(STUB_HOST_ID);
		const sandbox = await tom.createSandbox({ wait: true });
		// Neither the scan's nor the first boot's to end: it is the later boot's.
		expect(sandbox.state).toBe("starting");
		const events = (await tom.listEvents({ sandboxId: sandbox.id })).items.map((event) => event.type);
		expect(events).not.toContain("sandbox.error");
		expect(events).not.toContain("sandbox.running");
	});

	it("keeps a revocation that lands while a drain is in flight", async () => {
		const stub = createStubBackend();
		let revokeMeanwhile: (() => Promise<unknown>) | undefined;
		const { client, root } = setup({
			...stub,
			// Between the drain reading the host and writing it, another call revokes it. (The registry is also told the
			// host's pool, which is no drain.)
			async updateHost(hostId, change) {
				const revoke = change.draining === undefined ? undefined : revokeMeanwhile;
				if (revoke !== undefined) revokeMeanwhile = undefined;
				await revoke?.();
				return stub.updateHost?.(hostId, change);
			},
		});
		const ops = client((await root.createApiKey({ name: "ops", scopes: ["hosts:admin"] })).secret);
		revokeMeanwhile = () => ops.revokeHost(STUB_HOST_ID);
		expect((await failure(ops.updateHost(STUB_HOST_ID, { draining: true }))).code).toBe("conflict");
		const listed = await ops.listHosts();
		expect(listed.items.find((host) => host.id === STUB_HOST_ID)?.state).toBe("revoked");
		// And the next capabilities refresh doesn't bring it back.
		expect((await ops.listHosts()).items.find((host) => host.id === STUB_HOST_ID)?.state).toBe("revoked");
	});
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
