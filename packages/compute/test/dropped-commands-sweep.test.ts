// The sweep's part in ending the commands of a memory its sandbox let go of: it is woken for them, tries again where that
// fails, and once none is left reads nothing of the sandbox for it, on any gateway.
import type { SqlDriver } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { afterAll, describe, expect, it, vi } from "vitest";
import { DetachedWaitEnded, type SandboxBackend } from "../src/backend.ts";
import { ENDED_SETTLES_MS } from "../src/commands/command-ends.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import type { ComputeStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { opened, setup } from "./service-fixture.ts";

const databases: (() => Promise<void>)[] = [];
afterAll(async () => {
	for (const close of databases) await close();
});

/** Gateways over one SQL store, whose statements and sweep's wakes are kept, and whose commands run until killed. */
async function gateways() {
	const database = await nodeSqliteDatabase.open();
	databases.push(() => database.close());
	await migrateComputeStore(database.driver);
	const statements: string[] = [];
	const driver: SqlDriver = {
		...database.driver,
		dialect: database.driver.dialect,
		query: (sql, params) => {
			statements.push(sql);
			return database.driver.query(sql, params);
		},
	};
	const sql = createSqlComputeStore(driver);
	let clock = Date.now();
	let gone = false;
	let failing = 0;
	const never = new Promise<never>(() => undefined);
	const backend: SandboxBackend = {
		...createStubBackend(),
		exec: (_id, { signal }) =>
			new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new DetachedWaitEnded()))),
	};
	const wakes: number[] = [];
	const gateway = (goes = false) => {
		const store: ComputeStore = {
			...sql,
			unendedCommands: (id) => {
				if (goes && gone) return never;
				if (failing-- > 0) return Promise.reject(new Error("the store went away"));
				return sql.unendedCommands(id);
			},
		};
		const duties = { mode: "alarm", wakeAt: (at: number) => void wakes.push(at) } as const;
		return setup(backend, { store, now: () => clock, duties });
	};
	// What runs the commands waits for them, so it is neither of the others.
	const [runs, going, next] = [gateway(), gateway(true), gateway()];
	// It never does what it had begun, which closing it would wait for.
	opened.splice(opened.indexOf(going.api), 1);
	return {
		next,
		wakes,
		gateway,
		run: (id: string) => runs.tom.runCommand(id, { command: "sleep 600", detached: true }),
		now: () => clock,
		stored: async (id: string) => sql.commands.get(id),
		passes: (ms: number) => (clock += ms),
		fails: (times: number) => (failing = times),
		/** A sandbox with a command, whose machine ends and is heard of by a gateway that goes once it has written that. */
		async ended() {
			gone = false;
			const { id } = await next.tom.createSandbox({ type: "microvm", wait: true });
			const command = await runs.tom.runCommand(id, { command: "sleep 600", detached: true });
			gone = true;
			await going.api.service.reportExit(STUB_HOST_ID, id, "out of memory");
			return { id, command: command.id };
		},
		/** How many statements a gateway's sweep takes, with all it begins. */
		async sweeps({ api }: ReturnType<typeof setup>) {
			const from = statements.length;
			await api.service.sweep();
			await api.service.idle();
			return statements.length - from;
		},
	};
}

describe("the commands a sandbox's memory went with", () => {
	it("are ended by a sweep the deployment is woken for, as soon as their host has had its say", async () => {
		const { ended, now, wakes, sweeps, next, passes, stored } = await gateways();
		const { command } = await ended();
		expect(Math.min(...wakes.filter((at) => at > now()))).toBe(now() + ENDED_SETTLES_MS);
		passes(ENDED_SETTLES_MS + 1_000);
		await sweeps(next);
		expect((await stored(command))?.state).toBe("killed");
	});

	it("are looked for again where that failed", async () => {
		const { ended, sweeps, next, passes, fails, stored } = await gateways();
		const { command } = await ended();
		passes(ENDED_SETTLES_MS + 1_000);
		fails(1);
		await sweeps(next);
		expect((await stored(command))?.state).toBe("running");
		await sweeps(next);
		expect((await stored(command))?.state).toBe("killed");
	});

	it("cost no sweep a read once none is left, on a gateway just started too", async () => {
		const { ended, sweeps, next, gateway, passes, stored } = await gateways();
		// A gateway's first sweep does more than those after it, and the first of all more still.
		await sweeps(next);
		const [idle, first] = [await sweeps(next), await sweeps(gateway())];
		const sandboxes = [];
		for (let each = 0; each < 5; each++) sandboxes.push(await ended());
		// Too soon for them to be ended, so nothing of them is read.
		expect(await sweeps(next)).toBe(idle);
		passes(ENDED_SETTLES_MS + 1_000);
		expect(await sweeps(next)).toBeGreaterThan(idle);
		for (const { command } of sandboxes) expect((await stored(command))?.state).toBe("killed");
		expect(await sweeps(next)).toBe(idle);
		expect(await sweeps(gateway())).toBe(first);
	});

	it("are looked for again once its memory goes once more", async () => {
		const { ended, run, sweeps, next, passes, stored } = await gateways();
		const { id } = await ended();
		passes(ENDED_SETTLES_MS + 1_000);
		await sweeps(next);
		await next.tom.startSandbox(id, { wait: true });
		const later = await run(id);
		await next.api.service.reportExit(STUB_HOST_ID, id, "out of memory");
		await vi.waitFor(async () => expect((await stored(later.id))?.state).toBe("killed"));
		expect((await next.api.store.sandboxes.get(id))?.memoryDropped).toMatchObject({ generation: 2 });
	});
});
