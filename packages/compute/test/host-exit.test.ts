// A microVM its host ends without Kantel asking (its memory guard, the kernel's OOM killer at its limit, a crash) is in
// error, saying why, rather than left running until something else touches it (#808).
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import { DetachedWaitEnded, type SandboxBackend } from "../src/backend.ts";
import { ENDED_SETTLES_MS } from "../src/commands/command-ends.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { hostExitReason } from "../src/service.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";

const BASE_URL = "http://compute.test/v1";
const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom", email: "tom@example.com" },
};
const opened: ComputeApi[] = [];

afterEach(async () => {
	for (const api of opened.splice(0)) await api.close();
});

function setup() {
	const api = createComputeApi({
		backend: createStubBackend(),
		authenticatePerson: async (request) => {
			const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
			return token === undefined ? undefined : PEOPLE[token];
		},
		fetch: async () => new Response(null, { status: 204 }),
	});
	opened.push(api);
	const tom = createKantelClient({
		baseUrl: BASE_URL,
		token: "tom-token",
		fetch: (input, init) =>
			api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
	});
	return { api, tom };
}

async function failure(call: Promise<unknown>): Promise<KantelApiError> {
	try {
		await call;
	} catch (error) {
		if (error instanceof KantelApiError) return error;
		throw error;
	}
	throw new Error("Expected the call to fail");
}

/** kantel-host's `microvm.KilledForMemory`: its memory guard's last step. */
const GUARD_KILL =
	"out of memory: the host ran short of memory, and Kantel stopped this sandbox's VM, the largest, to protect it";

describe("a running sandbox whose host ended its VM", () => {
	it("is in error with the host's reason, its run and ports ended, and starts again from its disk", async () => {
		const { api, tom } = setup();
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true, autoStopMinutes: 30 });
		await tom.exposePort(sandbox.id, { port: 3000 });
		expect((await api.store.sandboxes.get(sandbox.id))?.ports).toHaveLength(1);
		await api.service.reportExit(STUB_HOST_ID, sandbox.id, GUARD_KILL);

		const ended = await tom.getSandbox(sandbox.id);
		expect(ended).toMatchObject({ state: "error", reason: hostExitReason(GUARD_KILL) });
		expect((await api.store.sandboxes.get(sandbox.id))?.ports).toEqual([]);
		expect(ended.reason).toMatch(/^Out of memory: the host ran short of memory/);
		expect(ended.reason).toContain("Start it again");
		expect(ended.stopsAt).toBeUndefined();
		const events = (await tom.listEvents({ sandboxId: sandbox.id })).items;
		const errored = events.find((event) => event.type === "sandbox.error");
		expect(errored?.data).toMatchObject({ previousState: "running", reason: hostExitReason(GUARD_KILL) });

		// Its calls say it is in error, with why, rather than hanging on a machine that isn't there.
		const refused = await failure(tom.runCommand(sandbox.id, { command: "echo hi" }));
		expect(refused.status).toBe(409);
		expect(refused.message).toContain("Out of memory");
		expect(refused.details).toMatchObject({ code: "sandbox_error", state: "error" });

		expect(await tom.startSandbox(sandbox.id, { wait: true })).toMatchObject({ state: "running" });
		expect((await tom.getSandbox(sandbox.id)).reason).toBeUndefined();
	});

	it("says its host stopped it when the host gives no reason, and can be stopped from error", async () => {
		const { api, tom } = setup();
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		await api.service.reportExit(STUB_HOST_ID, sandbox.id, undefined);
		expect(await tom.getSandbox(sandbox.id)).toMatchObject({ state: "error", reason: hostExitReason(undefined) });
		expect(hostExitReason(undefined)).toMatch(/^Its host stopped its VM\. /);
		expect((await tom.stopSandbox(sandbox.id, { wait: true })).state).toBe("stopped");
	});

	it("ends the commands that ran on the machine that ended, and not those of its next run", async () => {
		const { api, tom } = setup();
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		const before = await tom.runCommand(sandbox.id, { command: "sleep 600", detached: true });
		await api.service.reportExit(STUB_HOST_ID, sandbox.id, GUARD_KILL);
		await vi.waitFor(async () => expect((await tom.getCommand(sandbox.id, before.id)).state).toBe("killed"));

		await tom.startSandbox(sandbox.id, { wait: true });
		const after = await tom.runCommand(sandbox.id, { command: "sleep 600", detached: true });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect((await tom.getCommand(sandbox.id, after.id)).state).toBe("running");
	});

	it("is dropped for another host, for a sandbox Kantel stopped, and for one that isn't there", async () => {
		const { api, tom } = setup();
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });

		await api.service.reportExit("host_other", sandbox.id, GUARD_KILL);
		expect((await tom.getSandbox(sandbox.id)).state).toBe("running");

		// A stop Kantel asked for is that stop's.
		await tom.stopSandbox(sandbox.id, { wait: true });
		await api.service.reportExit(STUB_HOST_ID, sandbox.id, GUARD_KILL);
		expect((await tom.getSandbox(sandbox.id)).state).toBe("stopped");

		await expect(api.service.reportExit(STUB_HOST_ID, "sbx_gone", GUARD_KILL)).resolves.toBeUndefined();
	});
});

/** A command that runs until nobody waits for it here. */
const untilKilled: SandboxBackend["exec"] = (_id, request) =>
	new Promise((_resolve, reject) => request.signal?.addEventListener("abort", () => reject(new DetachedWaitEnded())));

describe("the commands of a sandbox whose host ended its VM, its gateway gone before they were", () => {
	/** Two gateways over one store. What the first does in the background never gets done, as where it goes. */
	async function setupGone() {
		const memory = createMemoryStore();
		const stub = createStubBackend();
		let clock = Date.now();
		let gone = false;
		const never = new Promise<never>(() => undefined);
		const gateway = (goes: boolean) => {
			const api = createComputeApi({
				backend: {
					...stub,
					// Runs until it is killed.
					exec: untilKilled,
				},
				store: {
					...memory,
					commands: {
						...memory.commands,
						update: (...args) => (goes && gone ? never : memory.commands.update(...args)),
					},
				},
				authenticatePerson: async () => PEOPLE["tom-token"],
				now: () => clock,
			});
			const client = createKantelClient({
				baseUrl: BASE_URL,
				token: "tom-token",
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
			return { api, client };
		};
		const first = gateway(true);
		const next = gateway(false);
		opened.push(next.api);
		const { id } = await next.client.createSandbox({ type: "microvm", wait: true });
		const run = () => next.client.runCommand(id, { command: "sleep 600", detached: true });
		return {
			id,
			run,
			next,
			stored: async (command: string) => memory.commands.get(command),
			/** Its host has had its time to say how its commands ended. */
			settles: () => {
				clock += ENDED_SETTLES_MS;
			},
			/** The first gateway hears that its VM ended, and goes once that is written. */
			async ends(how: "exit" | "gone" = "exit") {
				gone = true;
				const still = async () => true;
				if (how === "exit") await first.api.service.reportExit(STUB_HOST_ID, id, GUARD_KILL);
				else await first.api.service.reportGone(STUB_HOST_ID, id, { at: clock + 1, still });
			},
		};
	}

	it.each(["exit", "gone"] as const)("are ended by the next gateway's sweep, saying why (%s)", async (how) => {
		const { id, run, next, stored, settles, ends } = await setupGone();
		const command = await run();
		await ends(how);
		expect((await next.client.getSandbox(id)).state).toBe("error");
		expect((await stored(command.id))?.state).toBe("running");
		// One too soon forgets nothing.
		await next.api.service.sweep();
		settles();
		await next.api.service.sweep();
		await next.api.service.idle();
		const ended = await stored(command.id);
		expect(ended?.state).toBe("killed");
		expect(ended?.stderr).toMatch(how === "exit" ? /out of memory: the host ran short/i : /no longer has it/);
	});

	it("are ended by a read of one, and those of its next run never are", async () => {
		const { id, run, next, stored, settles, ends } = await setupGone();
		const [read, unread] = [await run(), await run()];
		await ends();
		expect((await next.client.getCommand(id, read.id)).state).toBe("running");
		settles();
		expect((await next.client.getCommand(id, read.id)).state).toBe("killed");
		await next.client.startSandbox(id, { wait: true });
		const later = await run();
		await next.api.service.sweep();
		await vi.waitFor(async () => expect((await stored(unread.id))?.state).toBe("killed"));
		expect((await stored(later.id))?.state).toBe("running");
	});
});

describe("the commands of a sandbox whose VM ended, its host still being asked how they did,", () => {
	/** A host's answers, once `answers` is called: until then whoever asks waits, for as long as they care to. */
	async function setupAsked() {
		const memory = createMemoryStore();
		const stub = createStubBackend();
		const ends = new Map<string, () => unknown>();
		let answers = () => {};
		const answered = new Promise<void>((resolve) => {
			answers = resolve;
		});
		/** Breaks a foreground command's call, as its VM's end does. */
		let breaks = () => {};
		const broken = new Promise<never>((_, reject) => {
			breaks = () => reject(new KantelError("unavailable", "guest: EOF"));
		});
		broken.catch(() => undefined);
		const result = async (_sandbox: string, command: string, how?: { readonly signal?: AbortSignal }) => {
			await Promise.race([
				answered,
				new Promise((_, reject) => how?.signal?.addEventListener("abort", () => reject(new Error("let go")))),
			]);
			return ends.get(command)?.() ?? { running: true };
		};
		/** Whether the gateway that hears of the end has gone: what it does next never gets done. */
		let gone = false;
		const never = new Promise<never>(() => undefined);
		const gateway = (goes = false) => {
			const api = createComputeApi({
				backend: {
					...stub,
					exec: (sandbox, request) =>
						request.detached === true
							? untilKilled(sandbox, request)
							: Promise.race([untilKilled(sandbox, request), broken]),
					// As a host says of one whose VM had ended.
					start: async (...start) => ({ ...(await stub.start(...start)), bootedCold: true }),
					keptCommands: { result, output: async () => ({ data: "", size: 0, ended: true }) } as never,
				},
				store: {
					...memory,
					unendedCommands: (sandbox) => (goes && gone ? never : memory.unendedCommands(sandbox)),
				},
				authenticatePerson: async () => PEOPLE["tom-token"],
			});
			opened.push(api);
			const client = createKantelClient({
				baseUrl: BASE_URL,
				token: "tom-token",
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
			return { api, client };
		};
		// What runs the commands, what hears that the VM ended, and another.
		const [runs, hears, other] = [gateway(), gateway(true), gateway()];
		const { id } = await runs.client.createSandbox({ type: "microvm", wait: true });
		const run = async () => (await runs.client.runCommand(id, { command: "make", detached: true })).id;
		const commands = { succeeded: await run(), failed: await run(), forgotten: await run(), cut: await run() };
		const said = (exitCode: number) => () => ({ exitCode, stdout: "built\n", stderr: "", timedOut: false });
		ends.set(commands.succeeded, said(0)).set(commands.failed, said(2));
		ends.set(commands.forgotten, () => {
			throw new KantelError("not_found", "no such command");
		});
		const states = async () =>
			Object.fromEntries(
				await Promise.all(
					Object.entries(commands).map(async ([name, command]) => [name, (await memory.commands.get(command))?.state]),
				),
			);
		const goes = () => {
			gone = true;
			// Nor is it waited for.
			opened.splice(opened.indexOf(hears.api), 1);
		};
		return { id, run, commands, memory, hears, other, states, ends, said, breaks, goes, answers: () => answers() };
	}

	const MEANWHILE = {
		"a read of each": ({ client }: Gateway, id: string, commands: readonly string[]) =>
			Promise.all(commands.map((command) => client.getCommand(id, command))),
		"a list of them": ({ client }: Gateway, id: string) => client.listCommands(id),
		"a sweep": ({ api }: Gateway) => api.service.sweep(),
		"a start of it": ({ client }: Gateway, id: string) => client.startSandbox(id, { wait: true }),
		"a stop of it": ({ client }: Gateway, id: string) => client.stopSandbox(id, { wait: true }),
		"a delete of it": ({ client }: Gateway, id: string) => client.deleteSandbox(id),
	};
	type Gateway = { readonly api: ComputeApi; readonly client: ReturnType<typeof createKantelClient> };

	it.each(
		(Object.keys(MEANWHILE) as (keyof typeof MEANWHILE)[]).flatMap((what) =>
			(["hears", "other"] as const).map((by) => ({ what, by })),
		),
	)("are ended as it says, whatever $what by the gateway that $by finds first", async ({ what, by }) => {
		const made = await setupAsked();
		const { id, commands, memory, hears, states, answers } = made;
		await hears.api.service.reportExit(STUB_HOST_ID, id, GUARD_KILL);
		// A start by the gateway that asks is its next work on the sandbox, and waits for the answer.
		const doing = Promise.resolve(MEANWHILE[what](made[by], id, Object.values(commands)));
		await Promise.race([doing, new Promise((resolve) => setTimeout(resolve, 2_000))]);
		expect(await states()).toEqual({ succeeded: "running", failed: "running", forgotten: "running", cut: "running" });
		answers();
		await doing;
		const later = what === "a start of it" ? await made.run() : undefined;
		await vi.waitFor(async () =>
			expect(await states()).toEqual({ succeeded: "exited", failed: "killed", forgotten: "killed", cut: "killed" }),
		);
		expect(await memory.commands.get(commands.succeeded)).toMatchObject({ exitCode: 0, stdout: "built\n" });
		for (const command of [commands.failed, commands.forgotten, commands.cut]) {
			// Booted again before its host had said, what went last is what it is said to have ended with.
			const why = what === "a start of it" ? /killed: the sandbox/ : /out of memory: the host ran short/i;
			expect((await memory.commands.get(command))?.stderr).toMatch(why);
		}
		if (later !== undefined) expect((await memory.commands.get(later))?.state).toBe("running");
	});

	it.each(["hears", "other"] as const)(
		"is answered as its host says, to the call that ran it through the gateway that %s and broke as the VM ended",
		async (by) => {
			for (const succeeds of [true, false]) {
				const made = await setupAsked();
				const call = made[by].client.runCommand(made.id, { command: "make test" });
				const id = await vi.waitFor(async () => {
					const found = (await made.memory.unendedCommands(made.id)).find(({ command }) => command === "make test");
					if (found === undefined) throw new Error("not run yet");
					return found.id;
				});
				made.ends.set(id, made.said(succeeds ? 0 : 137));
				made.breaks();
				await made.hears.api.service.reportExit(STUB_HOST_ID, made.id, GUARD_KILL);
				await new Promise((resolve) => setTimeout(resolve, 50));
				made.answers();
				expect(await call).toMatchObject(succeeds ? { state: "exited", exitCode: 0 } : { state: "killed" });
			}
		},
	);

	it.each(["a stop of it", "a delete of it"] as const)(
		"%s is no reason to take a failure for its own",
		async (what) => {
			const { id, commands, memory, hears, other, states, goes, answers } = await setupAsked();
			goes();
			await hears.api.service.reportExit(STUB_HOST_ID, id, GUARD_KILL);
			answers();
			await MEANWHILE[what](other, id);
			await vi.waitFor(async () =>
				expect(await states()).toEqual({ succeeded: "exited", failed: "killed", forgotten: "killed", cut: "killed" }),
			);
			expect((await memory.commands.get(commands.failed))?.stderr).toMatch(/out of memory: the host ran short/i);
		},
	);

	it("a read is told of a success by the host itself, and never waits long for one that doesn't answer", async () => {
		const { id, commands, hears, other, goes, answers } = await setupAsked();
		const began = performance.now();
		goes();
		await hears.api.service.reportExit(STUB_HOST_ID, id, GUARD_KILL);
		expect((await other.client.getCommand(id, commands.succeeded)).state).toBe("running");
		expect(performance.now() - began).toBeLessThan(3_000);
		answers();
		expect((await other.client.getCommand(id, commands.succeeded)).state).toBe("exited");
		expect((await other.client.getCommand(id, commands.failed)).state).toBe("killed");
	});
});
