// How a command ends when the store or its host fails as it does: a success that Kantel was told of is never said to be
// killed, and what nobody said of a command is no reason to kill it until its host has had its time.
import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import { DetachedWaitEnded, type ExecResult, type SandboxBackend } from "../src/backend.ts";
import { ENDED_SETTLES_MS } from "../src/commands/command-ends.ts";
import { createMemoryStore, type StoredCommand } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { opened, setup } from "./service-fixture.ts";
import { keptCommands } from "./whole.ts";

const SUCCESS: ExecResult = { exitCode: 0, stdout: "built\n", stderr: "", timedOut: false };
const until = vi.waitFor;

/** Gateways over one store, whose host answers for a command as `says` has it, and whose writes of an end can fail. */
async function gateways() {
	const store = createMemoryStore();
	let clock = Date.now();
	let says: (commandId: string, signal?: AbortSignal) => Promise<ExecResult | undefined> = async () => undefined;
	let failing = 0;
	let asked = 0;
	const calls: ((result: ExecResult) => void)[] = [];
	const stub = createStubBackend();
	const backend: SandboxBackend = {
		...stub,
		exec: (_id, { signal }) =>
			new Promise((resolve, reject) => {
				calls.push(resolve);
				signal?.addEventListener("abort", () => reject(new DetachedWaitEnded()));
			}),
		keptCommands: keptCommands({
			result: (_id, commandId, how) => {
				asked += 1;
				return says(commandId, how?.signal);
			},
		}),
	};
	const watched = {
		...store,
		commands: {
			...store.commands,
			// A write of a command's own end is refused while `failing`.
			update: async (
				id: string,
				change: (current: StoredCommand) => StoredCommand | undefined,
				expected?: StoredCommand,
			) =>
				store.commands.update(
					id,
					(latest) => {
						const next = change(latest);
						if (next?.state === "exited" && failing > 0) {
							failing -= 1;
							throw new Error("the store went away");
						}
						return next;
					},
					expected,
				),
		},
	};
	const gateway = () => setup(backend, { store: watched, now: () => clock });
	const first = gateway();
	const { id } = await first.tom.createSandbox({ type: "microvm", wait: true });
	return {
		store,
		id,
		first,
		gateway,
		calls,
		asked: () => asked,
		says: (how: typeof says) => (says = how),
		fails: (times: number) => (failing = times),
		passes: (ms: number) => (clock += ms),
		ends: (by = first) => by.api.service.reportExit(STUB_HOST_ID, id, "out of memory"),
		run: async () => (await first.tom.runCommand(id, { command: "make", detached: true })).id,
		stored: async (command: string) => store.commands.get(command),
		/** The gateway that ran them closes, so that its host is asked for their ends. */
		async nextGateway() {
			await first.api.close();
			opened.splice(opened.indexOf(first.api), 1);
			return gateway();
		},
	};
}

/** A host that never answers: only its caller's signal ends the wait. */
const silent = (_commandId: string, signal?: AbortSignal) =>
	new Promise<never>((_resolve, reject) =>
		signal?.addEventListener("abort", () => reject(new KantelError("unavailable", "its host didn't answer"))),
	);

describe("a success the store wouldn't take at first", () => {
	it("is kept when its machine ends", async () => {
		const made = await gateways();
		const command = await made.run();
		const next = await made.nextGateway();
		made.says(async () => SUCCESS);
		made.fails(1);
		await made.ends(next);
		await until(async () => expect((await made.stored(command))?.state).not.toBe("running"));
		expect(await made.stored(command)).toMatchObject({ state: "exited", exitCode: 0, stdout: "built\n" });
	});

	it.each(["stopped", "deleted"])("is kept when its sandbox is %s meanwhile", async (how) => {
		const made = await gateways();
		const command = await made.run();
		const next = await made.nextGateway();
		made.says(async () => SUCCESS);
		made.fails(1);
		if (how === "stopped") await next.tom.stopSandbox(made.id, { wait: true });
		else await next.tom.deleteSandbox(made.id);
		expect(await made.stored(command)).toMatchObject({ state: "exited", exitCode: 0, stdout: "built\n" });
	});

	describe("is kept, its host having forgotten it since,", () => {
		const forgotten = async () => {
			throw new KantelError("not_found", "no such command");
		};
		/** A read was told that it succeeded, and couldn't store that `times` times. Old enough to be taken as lost. */
		async function unstored(times: number) {
			const made = await gateways();
			const command = await made.run();
			const next = await made.nextGateway();
			made.passes(5 * 60_000);
			made.says(async () => SUCCESS);
			made.fails(times);
			await next.tom.getCommand(made.id, command).catch(() => undefined);
			made.says(forgotten);
			return { ...made, next, command };
		}
		const kept = { state: "exited", exitCode: 0, stdout: "built\n" };

		it.each<[string, (made: Awaited<ReturnType<typeof unstored>>) => Promise<unknown>]>([
			["read again", ({ next, id, command }) => next.tom.getCommand(id, command)],
			["listed", ({ next, id }) => next.tom.listCommands(id)],
			["killed", ({ next, id, command }) => next.tom.killCommand(id, command)],
			["stopped with its sandbox", ({ next, id }) => next.tom.stopSandbox(id, { wait: true })],
			["deleted with its sandbox", ({ next, id }) => next.tom.deleteSandbox(id)],
		])("when it is %s", async (_how, does) => {
			const made = await unstored(1);
			await does(made);
			expect(await made.stored(made.command)).toMatchObject(kept);
		});

		it("when it is read while the store still won't take it, and when nobody asks again", async () => {
			// Nor does it take what that read would say, which fails.
			const made = await unstored(3);
			await expect(made.next.tom.getCommand(made.id, made.command)).rejects.toThrow();
			expect((await made.stored(made.command))?.state).toBe("running");
			await until(async () => expect(await made.stored(made.command)).toMatchObject(kept));
		});

		it("but not over an end another gateway recorded first", async () => {
			const made = await unstored(1);
			await made.store.commands.update(made.command, (latest) => ({ ...latest, state: "killed", stderr: "stopped" }));
			expect(await made.next.tom.getCommand(made.id, made.command)).toMatchObject({ state: "killed" });
			await made.next.api.service.idle();
			expect(await made.stored(made.command)).toMatchObject({ state: "killed", stderr: "stopped" });
		});
	});

	it("is the answer of the call that ran it, which waits for it", async () => {
		const made = await gateways();
		const call = made.first.tom.runCommand(made.id, { command: "make" });
		await until(() => expect(made.calls).toHaveLength(1));
		made.fails(2);
		made.calls[0]?.(SUCCESS);
		expect(await call).toMatchObject({ state: "exited", exitCode: 0, stdout: "built\n" });
	});

	it("isn't killed by a caller before it is stored", async () => {
		const made = await gateways();
		const command = await made.run();
		const next = await made.nextGateway();
		made.says(async () => SUCCESS);
		made.fails(1);
		await next.tom.getCommand(made.id, command).catch(() => undefined);
		made.says(async () => undefined);
		expect(await next.tom.killCommand(made.id, command)).toMatchObject({ state: "exited", exitCode: 0 });
	});
});

describe("a command whose host doesn't say how it did as its machine ends", () => {
	it("is left to be asked about until its host has had its time, and ends with a success said late", async () => {
		const made = await gateways();
		const command = await made.run();
		const next = await made.nextGateway();
		made.says(silent);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await made.ends(next);
			await until(() => expect(made.asked()).toBeGreaterThan(0));
			await vi.advanceTimersByTimeAsync(6_000);
			await next.api.service.idle();
		} finally {
			vi.useRealTimers();
		}
		expect((await made.stored(command))?.state).toBe("running");
		made.says(async () => SUCCESS);
		expect(await next.tom.getCommand(made.id, command)).toMatchObject({ state: "exited", exitCode: 0 });
	});

	it("is killed, saying why, by the sweep once that time is up", async () => {
		const made = await gateways();
		const command = await made.run();
		const next = await made.nextGateway();
		made.says(async () => {
			throw new KantelError("unavailable", "its host is away");
		});
		await made.ends(next);
		await next.api.service.idle();
		expect((await made.stored(command))?.state).toBe("running");
		made.passes(ENDED_SETTLES_MS);
		await next.api.service.sweep();
		await next.api.service.idle();
		expect(await made.stored(command)).toMatchObject({
			state: "killed",
			stderr: expect.stringMatching(/out of memory/i),
		});
	});

	it("holds up a list of many for about a second in all", async () => {
		const made = await gateways();
		for (let each = 0; each < 24; each++) await made.run();
		const next = await made.nextGateway();
		// As the gateway that heard of it wrote it, and then went.
		const at = Date.now();
		const memoryDropped = { at, generation: 1, why: "its VM ended", settlesAt: at + ENDED_SETTLES_MS };
		await made.store.sandboxes.update(made.id, (sandbox) => ({ ...sandbox, state: "error", memoryDropped }));
		made.says(silent);
		const began = performance.now();
		const { items } = await next.tom.listCommands(made.id);
		expect(performance.now() - began).toBeLessThan(1_900);
		expect(items.map(({ state }) => state)).toEqual(items.map(() => "running"));
	});
});
