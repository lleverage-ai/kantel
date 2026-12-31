// Commands whose calls fail as their sandbox is stopped: each is recorded only once it is known whether the stop killed it.
import { KantelError } from "@kantel/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { setup } from "./service-fixture.ts";

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
afterEach(() => void vi.useRealTimers());

const COMMANDS = 5;

/** A sandbox whose commands' calls all fail as it is stopped, by a stop that ends when told to. */
async function stoppingUnderCommands() {
	const memory = createMemoryStore();
	let reads = 0;
	const store: ComputeStore = {
		...memory,
		sandboxes: {
			...memory.sandboxes,
			get: async (id) => {
				reads++;
				return memory.sandboxes.get(id);
			},
		},
	};
	const stub = createStubBackend();
	const calls: ((error: Error) => void)[] = [];
	let settle = (_error?: Error) => {};
	const settled = new Promise<void>((resolve, reject) => {
		settle = (error) => (error === undefined ? resolve() : reject(error));
	});
	const backend: SandboxBackend = {
		...stub,
		commandResult: undefined,
		exec: () => new Promise((_resolve, reject) => void calls.push(reject)),
		stop: async (...args) => {
			for (const fail of calls) fail(new KantelError("unavailable", "The connection went"));
			await settled;
			return stub.stop(...args);
		},
	};
	const { api, tom } = setup(backend, { store });
	const sandbox = await tom.createSandbox({ wait: true, autoStopMinutes: null });
	const running = Array.from({ length: COMMANDS }, () => tom.runCommand(sandbox.id, { command: "sleep 600" }));
	await vi.waitFor(() => expect(calls).toHaveLength(COMMANDS));
	await tom.stopSandbox(sandbox.id, {});
	await vi.advanceTimersByTimeAsync(0);
	reads = 0;
	return { api, store: memory, sandbox, running, settle: (error?: Error) => settle(error), reads: () => reads };
}

it("reads a stopping sandbox once for all its commands, less and less often", async () => {
	const { running, settle, reads } = await stoppingUnderCommands();
	await vi.advanceTimersByTimeAsync(100_000);
	// 2,000 before: every command's own read each 250 ms.
	expect(reads()).toBeLessThanOrEqual(30);
	settle();
	for (const command of await Promise.all(running)) expect(command.state).toBe("killed");
});

it("ends them as soon as the stop does, with no timer to wait for", async () => {
	const { running, settle } = await stoppingUnderCommands();
	await vi.advanceTimersByTimeAsync(20_000);
	// The host refuses it: the sandbox runs on, and its commands end as their calls did.
	settle(new KantelError("not_supported", "Not now"));
	const ended = await Promise.all(running);
	expect(ended.map(({ state, exitCode }) => [state, exitCode])).toEqual(Array(COMMANDS).fill(["exited", 1]));
	for (const { stderr } of ended) expect(stderr).toContain("The connection went");
});

it("waits for a stop that doesn't settle once, not twice over", async () => {
	const { running, settle, reads } = await stoppingUnderCommands();
	await vi.advanceTimersByTimeAsync(125_000);
	const waited = reads();
	await vi.advanceTimersByTimeAsync(100_000);
	// Past the wait each command follows its own end, from 1 s doubling to 30 s apart.
	expect(reads() - waited).toBeLessThanOrEqual(COMMANDS * 12);
	settle();
	await vi.advanceTimersByTimeAsync(30_000);
	for (const command of await Promise.all(running)) expect(command.state).toBe("killed");
});
