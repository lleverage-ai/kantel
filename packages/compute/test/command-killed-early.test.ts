import { createKantelClient } from "@kantel/api/sdk";
import { nodeSqliteDatabase, pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore, type StoredSandbox } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";

let api: ComputeApi | undefined;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	await api?.close();
	api = undefined;
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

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
			// Exercise the store-then-check fallback path where a command can be killed or forgotten mid-admission.
			admit: async () => false,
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

const STORES = [
	{ name: "memory", open: async () => createMemoryStore() },
	{
		name: "SQLite",
		open: async () => {
			const database = await nodeSqliteDatabase.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			return createSqlComputeStore(database.driver);
		},
	},
	{
		name: "Postgres",
		open: async () => {
			const database = await pgliteDatabase.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			return createSqlComputeStore(database.driver);
		},
	},
] as const;

describe.each(STORES)(
	"atomic command admission races ($name)",
	{ timeout: pgliteDatabase.testTimeoutMs },
	({ open }) => {
		it("catches account close, sandbox stop/delete/move/unresponsive/stopFor and memory drop before sending", async () => {
			const base = await open();
			const stub = createStubBackend();
			const exec = vi.fn(stub.exec.bind(stub));
			let beforeAdmit: (() => Promise<void>) | undefined;
			let allowShared = true;
			const store: ComputeStore = {
				...base,
				commands: {
					...base.commands,
					admit: async (command, expected) => {
						const hook = beforeAdmit;
						beforeAdmit = undefined;
						if (hook !== undefined) await hook();
						return base.commands.admit(command, expected);
					},
				},
			};
			api = createComputeApi({
				store,
				backend: { ...stub, exec },
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom" }),
				sharedHosts: async () => allowShared,
			});
			const { fetch } = api;
			const tom = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tom",
				fetch: async (input, init) => (await fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
			});
			const sandbox = await tom.createSandbox({ wait: true, autoStopMinutes: 600 });
			const accountId = sandbox.accountId;
			const baseline = (await base.sandboxes.get(sandbox.id)) as StoredSandbox;
			const restore = async () => {
				await base.accounts.update(accountId, ({ closedAt: _, ...account }) => account);
				await base.sandboxes.put(baseline);
				for (const cmd of await base.commands.list({ sandboxId: sandbox.id })) await base.commands.delete(cmd.id);
				exec.mockClear();
			};

			// 1. Account closed between requireRunning and admission -> conflict, no command left stored, exec not called.
			beforeAdmit = async () => {
				await base.accounts.update(accountId, (account) => ({ ...account, closedAt: Date.now() }));
			};
			await expect(tom.runCommand(sandbox.id, { command: "echo closed" })).rejects.toMatchObject({ code: "conflict" });
			expect(exec).not.toHaveBeenCalled();
			expect(await base.commands.list({ sandboxId: sandbox.id })).toEqual([]);
			await restore();

			// 2. Sandbox stopped between requireRunning and admission -> conflict, no command left stored.
			beforeAdmit = async () => {
				await base.sandboxes.update(sandbox.id, (cur) => ({ ...cur, state: "stopped" }));
			};
			await expect(tom.runCommand(sandbox.id, { command: "echo stopped" })).rejects.toMatchObject({ code: "conflict" });
			expect(exec).not.toHaveBeenCalled();
			expect(await base.commands.list({ sandboxId: sandbox.id })).toEqual([]);
			await restore();

			// 3. Sandbox deleted between requireRunning and admission -> not_found, no command left stored.
			beforeAdmit = async () => {
				await base.sandboxes.update(sandbox.id, (cur) => ({ ...cur, state: "deleted" }));
			};
			await expect(tom.runCommand(sandbox.id, { command: "echo deleted" })).rejects.toMatchObject({
				code: "not_found",
			});
			expect(exec).not.toHaveBeenCalled();
			expect(await base.commands.list({ sandboxId: sandbox.id })).toEqual([]);
			await restore();

			// 4. Sandbox became unresponsive -> conflict, exec not called.
			beforeAdmit = async () => {
				await base.sandboxes.update(sandbox.id, (cur) => ({ ...cur, health: "unresponsive" }));
			};
			await expect(tom.runCommand(sandbox.id, { command: "echo hang" })).rejects.toMatchObject({ code: "conflict" });
			expect(exec).not.toHaveBeenCalled();
			await restore();

			// 5. Sandbox owed a stop (`stopFor`) -> conflict, exec not called.
			beforeAdmit = async () => {
				await base.sandboxes.update(sandbox.id, (cur) => ({ ...cur, stopFor: "egress changed" }));
			};
			await expect(tom.runCommand(sandbox.id, { command: "echo stopfor" })).rejects.toMatchObject({ code: "conflict" });
			expect(exec).not.toHaveBeenCalled();
			await restore();

			// 6. Memory dropped between requireRunning and admission -> falls back and records the new generation.
			beforeAdmit = async () => {
				await base.sandboxes.update(sandbox.id, (cur) => ({
					...cur,
					memoryDropped: { at: Date.now(), generation: 2, why: "restarted" },
				}));
			};
			const ran = await tom.runCommand(sandbox.id, { command: "echo ok" });
			expect(ran.state).toBe("exited");
			expect((await base.commands.get(ran.id))?.memoryGeneration).toBe(2);
			await restore();

			// 7. Non-shared-host caller whose sandbox moved from an account host to a shared host mid-admission -> forbidden.
			await base.hosts.put({
				id: "host_own",
				name: "own",
				accountId,
				state: "online",
				tiers: ["microvm", "isolate"],
				kvm: true,
				nestedVirtualisation: false,
				capacity: { vcpus: 4, memoryMb: 8192, diskGb: 100 },
				allocated: { sandboxes: 0, vcpus: 0, memoryMb: 0, diskGb: 0 },
				labels: {},
				joinedAt: 0,
			});
			await base.sandboxes.put({ ...baseline, hostId: "host_own" });
			allowShared = false;
			beforeAdmit = async () => {
				await base.sandboxes.update(sandbox.id, (cur) => ({ ...cur, hostId: STUB_HOST_ID }));
			};
			await expect(tom.runCommand(sandbox.id, { command: "echo shared" })).rejects.toMatchObject({ code: "forbidden" });
			expect(exec).not.toHaveBeenCalled();
			expect(await base.commands.list({ sandboxId: sandbox.id })).toEqual([]);
		});
	},
);
