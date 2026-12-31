import { createKantelClient } from "@kantel/api/sdk";
import { afterEach, expect, it, vi } from "vitest";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

let api: ComputeApi | undefined;
afterEach(() => api?.close());

it.each([
	{ what: "killed" },
	{ what: "forgotten with its sandbox's record" },
	{ what: "forgotten as a boot dropped its sandbox's memory", dropped: true },
])("never runs a command $what while the checks before it are waited for", async ({ what, dropped }) => {
	const memory = createMemoryStore();
	const stub = createStubBackend();
	const exec = vi.fn(stub.exec.bind(stub));
	let stored = "";
	let arrived = () => {};
	let release = () => {};
	const checking = new Promise<void>((resolve) => {
		arrived = resolve;
	});
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const store: ComputeStore = {
		...memory,
		commands: {
			...memory.commands,
			put: async (command) => {
				await memory.commands.put(command);
				stored = command.id;
			},
		},
		sandboxes: {
			...memory.sandboxes,
			// Read with its memory dropped once its command is stored.
			get: async (id) => {
				const sandbox = await memory.sandboxes.get(id);
				return dropped === true && stored !== "" && sandbox !== undefined
					? { ...sandbox, memoryDropped: { at: 0, generation: 1, why: "restarted" } }
					: sandbox;
			},
		},
	};
	let held = false;
	api = createComputeApi({
		store,
		backend: { ...stub, exec },
		authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom" }),
		// Whether they may use the shared hosts, looked up once more after the command is stored: that look-up is held.
		sharedHosts: async () => {
			if (stored !== "" && !held) {
				held = true;
				arrived();
				await released;
			}
			return true;
		},
	});
	const { fetch } = api;
	const tom = createKantelClient({
		baseUrl: "http://compute.test/v1",
		token: "tom",
		fetch: async (input, init) => (await fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
	});
	const sandbox = await tom.createSandbox({ wait: true, autoStopMinutes: 600 });
	exec.mockClear();

	const running = tom.runCommand(sandbox.id, { command: "echo never" });
	await checking;
	if (what === "killed") await tom.killCommand(sandbox.id, stored);
	else await memory.commands.delete(stored);
	release();
	if (what === "killed") expect((await running).state).toBe("killed");
	else await expect(running).rejects.toMatchObject({ code: "not_found" });
	expect(exec).not.toHaveBeenCalled();
});

it("looks for a sandbox's commands from before its memory went once, and forgets it has after an hour", async () => {
	const memory = createMemoryStore();
	const stub = createStubBackend();
	let clock = Date.UTC(2026, 10, 1, 12, 0, 0);
	let commandLists = 0;
	const store: ComputeStore = {
		...memory,
		commands: {
			...memory.commands,
			list: async (where, anyOf) => {
				if (where?.state === "running" && where.sandboxId !== undefined) commandLists += 1;
				return memory.commands.list(where, anyOf);
			},
		},
	};
	api = createComputeApi({
		store,
		backend: stub,
		now: () => clock,
		authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom" }),
	});
	const { fetch } = api;
	const tom = createKantelClient({
		baseUrl: "http://compute.test/v1",
		token: "tom",
		fetch: async (input, init) => (await fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
	});
	const sandbox = await tom.createSandbox({ wait: true, autoStopMinutes: 600 });
	await store.sandboxes.update(sandbox.id, (cur) => ({
		...cur,
		memoryDropped: { at: clock, generation: 1, why: "restarted" },
	}));

	commandLists = 0;
	await api.service.sweep();
	await api.service.idle();
	expect(commandLists).toBe(1);
	await api.service.sweep();
	await api.service.idle();
	expect(commandLists).toBe(1);

	// Nothing is kept of it past the hour the sweep looks for: one looked at again then is looked for again.
	clock += 60 * 60_000;
	await store.sandboxes.update(sandbox.id, (cur) => ({
		...cur,
		memoryDropped: { at: clock, generation: 1, why: "restarted" },
	}));
	commandLists = 0;
	await api.service.sweep();
	await api.service.idle();
	expect(commandLists).toBe(1);
});
