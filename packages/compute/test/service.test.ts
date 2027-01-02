/** The compute service from end to end: a sandbox made, used, saved, forked and deleted. */
import { describe, expect, it } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";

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

	it("writes a file only where nothing is when asked to, one of several at once, and says what it found", async () => {
		const { tom } = setup();
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.runCommand(sandbox.id, { command: "mkdir folder; echo theirs > file; ln -s /nowhere link" });
		const put = (path: string, content = "ours") => tom.writeFile(sandbox.id, { path, content, ifAbsent: true });
		for (const path of ["file", "link"]) {
			expect(await failure(put(path))).toMatchObject({ code: "conflict", reason: "file_exists" });
		}
		const folder = await failure(put("folder"));
		expect(folder).toMatchObject({ code: "conflict", message: "/home/user/folder is a directory" });
		expect(folder.reason).toBeUndefined();
		expect((await tom.readFile(sandbox.id, { path: "file" })).content).toBe("theirs\n");
		const entries = (await tom.listFiles(sandbox.id)).items.map(({ name, kind }) => `${name} ${kind}`);
		expect(entries).toEqual(["file file", "folder directory", "link symlink"]);

		const writes = ["1", "2", "3"].map((content) =>
			put("new/one", content).then(
				() => content,
				() => undefined,
			),
		);
		const made = (await Promise.all(writes)).filter((content) => content !== undefined);
		expect(made).toHaveLength(1);
		expect((await tom.readFile(sandbox.id, { path: "new/one" })).content).toBe(made[0]);
		// Without it, as ever.
		await tom.writeFile(sandbox.id, { path: "file", content: "ours" });
		expect((await tom.readFile(sandbox.id, { path: "file" })).content).toBe("ours");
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
