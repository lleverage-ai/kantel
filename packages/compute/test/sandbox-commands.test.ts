/** A sandbox's commands, attached and detached, their kills and ends, its processes, and its files. */
import { createKantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import { DetachedWaitEnded, type ExecRequest, type ExecResult, type SandboxBackend } from "../src/backend.ts";
import { mayBeRunning } from "../src/commands/command-views.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createMemoryStore, type StoredCommand } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { BASE_URL, failure, opened, PEOPLE, setup } from "./service-fixture.ts";
import { keptCommands } from "./whole.ts";

const MiB = 2 ** 20;

describe("sandboxes", () => {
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
			keptCommands: keptCommands({
				output: async (_id, commandId, stream, range) => {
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
			}),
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
			fileParts: {
				async write(_sandboxId, path, upload, offset, body) {
					const bytes = new Uint8Array(await new Response(body).arrayBuffer());
					asked.push(["part", path, upload, offset, new TextDecoder().decode(bytes)]);
					return { size: bytes.byteLength };
				},
				async complete(_sandboxId, path, upload, size, sha256, mode) {
					asked.push(["complete", path, upload, size, sha256, mode]);
					return { name: "f.bin", path, kind: "file", size, modifiedAt: 1 };
				},
				async abort(_sandboxId, path, upload) {
					asked.push(["abort", path, upload]);
				},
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
				await stub.killCommand(id, commandId);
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

	it("takes a limit of up to a day for a microVM's detached command, and 10 minutes for any other", async () => {
		const stub = createStubBackend();
		const limits: (number | undefined)[] = [];
		const backend: SandboxBackend = {
			...stub,
			exec: (id, request) => {
				limits.push(request.timeoutMs);
				return stub.exec(id, request);
			},
		};
		const { tom } = setup(backend);
		const vm = await tom.createSandbox({ type: "microvm", wait: true });
		const isolate = await tom.createSandbox({ type: "isolate", wait: true });
		const day = 86_400_000;
		await tom.runCommand(vm.id, { command: "echo long", detached: true, timeoutMs: day });
		expect(limits).toEqual([day]);

		const waited = await failure(tom.runCommand(vm.id, { command: "echo", timeoutMs: 600_001 }));
		expect(waited).toMatchObject({ code: "invalid", message: expect.stringContaining("start a longer one detached") });
		const shell = await failure(tom.runCommand(isolate.id, { command: "echo", detached: true, timeoutMs: 600_001 }));
		expect(shell).toMatchObject({
			code: "invalid",
			message: expect.stringContaining("An isolate runs a command for at most"),
		});
		const over = await failure(tom.runCommand(vm.id, { command: "echo", detached: true, timeoutMs: day + 1 }));
		expect(over.code).toBe("invalid");
		expect(limits).toEqual([day]);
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
		// It wasn't told, and is known not to have been, however often that is asked.
		const listed = (await tom.listCommands(sandbox.id)).items.find(({ id }) => id === held.id);
		for (const read of [killed, listed, await tom.getCommand(sandbox.id, held.id)]) {
			expect(read?.mayBeRunning).toBe(true);
		}
		expect((await tom.killCommand(sandbox.id, held.id)).mayBeRunning).toBe(true);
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
			keptCommands: keptCommands({
				result: async (_id, commandId) => {
					if (!results.has(commandId)) throw new KantelError("not_found", "no such command");
					return results.get(commandId);
				},
			}),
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
			keptCommands: keptCommands({
				result: async (_id, commandId) => results.get(commandId),
			}),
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
		// Which every read of it says, for as long as it is so.
		const reads = async () => [
			(await tom.listCommands(sandbox.id, {})).items[0],
			await tom.getCommand(sandbox.id, held.id),
			(await tom.followCommand(sandbox.id, held.id, { waitMs: 0 })).command,
		];
		expect(first.mayBeRunning).toBe(true);
		for (const read of await reads()) expect(read?.mayBeRunning).toBe(true);
		// The host is back: the next kill sends it again, and says nothing more.
		reachable = true;
		const again = await tom.killCommand(sandbox.id, held.id);
		expect(again.state).toBe("killed");
		expect(kills).toEqual([held.id, held.id]);
		// What it printed keeps the first failure, which says nothing of how it is now.
		expect(again.stderr).toContain("may still be running");
		for (const read of [again, ...(await reads())]) expect(read).not.toHaveProperty("mayBeRunning");
		// Delivered: a third kill sends nothing.
		await tom.killCommand(sandbox.id, held.id);
		expect(kills).toEqual([held.id, held.id]);
	});

	it("says a killed command may still run only while what it ran in is there", () => {
		const killed = { state: "killed", killPending: true } as StoredCommand;
		for (const state of ["running", "paused", "stopping"] as const) expect(mayBeRunning(killed, { state })).toBe(true);
		for (const state of ["stopped", "lost"] as const) expect(mayBeRunning(killed, { state })).toBe(false);
		// Told, or ended otherwise.
		expect(mayBeRunning({ ...killed, killPending: undefined }, { state: "running" })).toBe(false);
		expect(mayBeRunning({ ...killed, state: "exited" }, { state: "running" })).toBe(false);
		// Booted since without the memory it ran in.
		const memoryDropped = { at: 200, generation: 1, why: "" };
		expect(mayBeRunning(killed, { state: "running", memoryDropped })).toBe(false);
		expect(mayBeRunning({ ...killed, memoryGeneration: 1 }, { state: "running", memoryDropped })).toBe(true);
	});

	it("lets go of a kill that never arrived once its sandbox has stopped, however late it fails, and not in a pause", async () => {
		const stub = createStubBackend();
		let sent = 0;
		let fail: (() => void) | undefined;
		const unreachable = new KantelError("unavailable", "the host disconnected");
		const { tom } = setup({
			...stub,
			killCommand: () => {
				sent += 1;
				return fail === undefined
					? Promise.reject(unreachable)
					: new Promise<void>((_resolve, reject) => {
							fail = () => reject(unreachable);
						});
			},
		});
		const { id } = await tom.createSandbox({ type: "microvm", wait: true });
		const held = await tom.runCommand(id, { command: "sleep 600", detached: true });
		const said = async () => (await tom.getCommand(id, held.id)).mayBeRunning;
		expect((await tom.killCommand(id, held.id)).mayBeRunning).toBe(true);
		// Paused, its process is in its memory: told as it resumes, which fails here too.
		await tom.stopSandbox(id, { keepMemory: true, wait: true });
		expect(await said()).toBe(true);
		await tom.resumeSandbox(id, { wait: true });
		expect(sent).toBe(2);
		expect(await said()).toBe(true);
		// Sent once more, its answer still to come as the sandbox stops, and starts again.
		fail = () => undefined;
		const late = tom.killCommand(id, held.id);
		await vi.waitFor(() => expect(sent).toBe(3));
		await tom.stopSandbox(id, { wait: true });
		expect(await said()).toBeUndefined();
		await tom.startSandbox(id, { wait: true });
		fail();
		expect(await late).not.toHaveProperty("mayBeRunning");
		expect(await said()).toBeUndefined();
	});

	it.each(["after the stop has listed them", "as the stop is to list them"])(
		"lets go of a kill recorded %s",
		async (when) => {
			const memory = createMemoryStore();
			let killNow: (() => Promise<void>) | undefined;
			const store = {
				...memory,
				unendedCommands: async (sandboxId: string) => {
					if (when.startsWith("as")) await killNow?.();
					const unended = await memory.unendedCommands(sandboxId);
					await killNow?.();
					return unended;
				},
			};
			const killCommand = async () => {
				throw new KantelError("unavailable", "the host disconnected");
			};
			const { tom } = setup({ ...createStubBackend(), killCommand }, { store });
			const { id } = await tom.createSandbox({ wait: true });
			const held = await tom.runCommand(id, { command: "sleep 600", detached: true });
			const kill = vi.fn(async () => {
				killNow = undefined;
				expect((await tom.killCommand(id, held.id)).mayBeRunning).toBe(true);
			});
			killNow = kill;
			await tom.stopSandbox(id, { wait: true });
			expect(kill).toHaveBeenCalledTimes(1);
			await tom.startSandbox(id, { wait: true });
			expect(await tom.getCommand(id, held.id)).not.toHaveProperty("mayBeRunning");
		},
	);

	it("leaves an undelivered kill of the next machine's alone as the last one's commands are ended late", async () => {
		const store = createMemoryStore();
		let answer: (() => void) | undefined;
		const asked = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const stub = createStubBackend();
		const backend: SandboxBackend = {
			...stub,
			exec: (_id, request) =>
				new Promise((_resolve, reject) =>
					request.signal?.addEventListener("abort", () => reject(new DetachedWaitEnded())),
				),
			killCommand: async () => {
				throw new KantelError("unavailable", "the host disconnected");
			},
		};
		// Two gateways over one store. The first hears that the machine ended, and is slow to hear of its command.
		const slow = setup(
			{ ...backend, keptCommands: keptCommands({ result: () => asked.then(() => ({ running: true }) as never) }) },
			{ store },
		);
		const other = setup(backend, { store }).tom;
		const { id } = await other.createSandbox({ wait: true });
		const run = async () => (await other.runCommand(id, { command: "sleep 600", detached: true })).id;
		const [old, unheard] = [await run(), await run()];
		expect((await other.killCommand(id, unheard)).mayBeRunning).toBe(true);
		await slow.api.service.reportExit(STUB_HOST_ID, id, "it ended");
		expect((await other.getSandbox(id)).state).toBe("error");
		await other.startSandbox(id, { wait: true });
		const next = await run();
		expect((await other.killCommand(id, next)).mayBeRunning).toBe(true);
		answer?.();
		await slow.api.service.idle();
		const said = async (command: string) => (await other.getCommand(id, command)).mayBeRunning;
		expect((await other.getCommand(id, old)).state).toBe("killed");
		expect([await said(old), await said(unheard), await said(next)]).toEqual([undefined, undefined, true]);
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
});
