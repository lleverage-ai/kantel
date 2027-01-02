/** Kills that haven't reached their commands as their sandbox boots, and how its commands are asked after as it stops. */
import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import { DetachedWaitEnded, type SandboxBackend } from "../src/backend.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { opened, setup } from "./service-fixture.ts";
import { keptCommands } from "./whole.ts";

/** A backend whose commands run until they are killed. */
const running = (): SandboxBackend => ({
	...createStubBackend(),
	exec: (_id, request) =>
		new Promise((_resolve, reject) => request.signal?.addEventListener("abort", () => reject(new DetachedWaitEnded()))),
});

/** Counts what is under way at once, and the most there was. */
function counted() {
	const count = { now: 0, most: 0, begun: 0 };
	return {
		count,
		over: async <T>(work: Promise<T>): Promise<T> => {
			count.begun += 1;
			count.now += 1;
			count.most = Math.max(count.most, count.now);
			try {
				return await work;
			} finally {
				count.now -= 1;
			}
		},
	};
}

/** A paused sandbox with `many` commands killed since, none of them told, and what its backend is told from now on. */
async function killedWhilePaused(many: number) {
	const told: string[] = [];
	let tell = async (_commandId: string): Promise<void> => undefined;
	const store = createMemoryStore();
	const backend: SandboxBackend = {
		...running(),
		killCommand: async (_id, commandId) => {
			told.push(commandId);
			await tell(commandId);
		},
	};
	const { api, tom } = setup(backend, { store });
	const { id } = await tom.createSandbox({ type: "microvm", wait: true });
	const ids: string[] = [];
	for (let each = 0; each < many; each++) {
		ids.push((await tom.runCommand(id, { command: "./serve", detached: true })).id);
	}
	await tom.stopSandbox(id, { keepMemory: true, wait: true });
	for (const command of ids) await tom.killCommand(id, command);
	expect(told).toEqual([]);
	const owed = async () => (await Promise.all(ids.map((each) => store.commands.get(each)))).map((c) => c?.killPending);
	return { api, tom, id, ids, told, owed, store, telling: (how: typeof tell) => (tell = how) };
}

describe("kills made while a sandbox was paused", () => {
	it("all go before its resume is answered, a few at a time", async () => {
		const { tom, id, ids, told, owed, telling } = await killedWhilePaused(20);
		const { count, over } = counted();
		telling(() => over(new Promise((resolve) => setTimeout(resolve, 5))));
		await tom.resumeSandbox(id, { wait: true });
		expect([...told].sort()).toEqual([...ids].sort());
		expect(await owed()).toEqual(ids.map(() => undefined));
		expect(count.most).toBeGreaterThan(1);
		expect(count.most).toBeLessThanOrEqual(8);
	});

	it("hold a resume whose host doesn't answer them for a few seconds in all, and still go once it does", async () => {
		const { api, tom, id, ids, told, owed, telling } = await killedWhilePaused(20);
		let answer: () => void = () => undefined;
		const answers = new Promise<void>((resolve) => {
			answer = resolve;
		});
		telling(() => answers);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const resumed = tom.resumeSandbox(id, { wait: true });
			await vi.waitFor(() => expect(told.length).toBeGreaterThan(0));
			expect((await tom.getSandbox(id)).state).toBe("starting");
			await vi.advanceTimersByTimeAsync(10_000);
			expect((await resumed).state).toBe("running");
		} finally {
			vi.useRealTimers();
		}
		answer();
		await api.service.idle();
		expect(told).toHaveLength(ids.length);
		expect(await owed()).toEqual(ids.map(() => undefined));
	});

	it("are let go, not sent, once a boot lets go of the memory their commands ran in", async () => {
		const { api, tom, id, told, owed } = await killedWhilePaused(2);
		await tom.startSandbox(id, { wait: true });
		await api.service.idle();
		expect(await owed()).toEqual([undefined, undefined]);
		// Nor by a later resume, on any gateway.
		await tom.stopSandbox(id, { keepMemory: true, wait: true });
		await tom.resumeSandbox(id, { wait: true });
		expect(told).toEqual([]);
	});

	it("reach what an upgrade ran a command again as, whose own kill was never recorded", async () => {
		const { api, tom, id, ids, told, store } = await killedWhilePaused(1);
		const [first = ""] = ids;
		const command = await store.commands.get(first);
		if (command === undefined) throw new Error("no command");
		await store.commands.put({ ...command, id: "cmd_rerun", state: "running", killPending: undefined, rerunOf: first });
		await store.commands.update(first, (latest) => ({ ...latest, rerunStarting: "cmd_rerun" }));
		await tom.resumeSandbox(id, { wait: true });
		await api.service.idle();
		expect([...told].sort()).toEqual([first, "cmd_rerun"].sort());
		expect((await tom.getCommand(id, "cmd_rerun")).state).toBe("killed");
	});

	it("aren't sent after that even where letting them go failed", async () => {
		const { api, tom, id, ids, told, store } = await killedWhilePaused(1);
		await tom.startSandbox(id, { wait: true });
		await api.service.idle();
		await store.commands.update(ids[0] as string, (command) => ({ ...command, killPending: true }));
		await tom.stopSandbox(id, { keepMemory: true, wait: true });
		await tom.resumeSandbox(id, { wait: true });
		expect(told).toEqual([]);
	});
});

describe("a stopping sandbox's commands", () => {
	it("are asked after a few at a time, and for no longer than the stop waits", async () => {
		const { count, over } = counted();
		const store = createMemoryStore();
		const backend = running();
		const first = setup(backend, { store });
		const { id } = await first.tom.createSandbox({ wait: true });
		for (let each = 0; each < 20; each++) await first.tom.runCommand(id, { command: "./serve", detached: true });
		await first.api.close();
		opened.splice(opened.indexOf(first.api), 1);
		const second = setup(
			{
				...backend,
				// A host that doesn't answer: only its caller's signal ends the wait.
				keptCommands: keptCommands({
					result: (_id, _command, how) =>
						over(
							new Promise((_resolve, reject) =>
								how?.signal?.addEventListener("abort", () => reject(new KantelError("unavailable", "aborted"))),
							),
						),
				}),
			},
			{ store },
		);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const stopped = second.tom.stopSandbox(id, { wait: true });
			await vi.waitFor(() => expect(count.now).toBeGreaterThan(0));
			await vi.advanceTimersByTimeAsync(6_000);
			expect((await stopped).state).toBe("stopped");
		} finally {
			vi.useRealTimers();
		}
		expect(count.most).toBeLessThanOrEqual(8);
		// None left waiting, and none begun once the stop's wait was over.
		expect(count.now).toBe(0);
		expect(count.begun).toBeLessThanOrEqual(8);
		expect((await second.tom.listCommands(id)).items.every(({ state }) => state === "killed")).toBe(true);
	});
});
