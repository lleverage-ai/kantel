import { createKantelClient } from "@kantel/api/sdk";
import { afterEach, expect, it, vi } from "vitest";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

let api: ComputeApi | undefined;
afterEach(() => api?.close());

it("never runs a command killed while the checks before it are waited for", async () => {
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
	const sandbox = await tom.createSandbox({ wait: true });
	exec.mockClear();

	const running = tom.runCommand(sandbox.id, { command: "echo never" });
	await checking;
	await tom.killCommand(sandbox.id, stored);
	release();
	expect((await running).state).toBe("killed");
	expect(exec).not.toHaveBeenCalled();
});
