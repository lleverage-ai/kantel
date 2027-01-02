// A microVM its host ends without Kantel asking (its memory guard, the kernel's OOM killer at its limit, a crash) is in
// error, saying why, rather than left running until something else touches it (#808).
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import { DetachedWaitEnded, type SandboxBackend } from "../src/backend.ts";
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
			/** The first gateway hears that its VM ended, and goes once that is written. */
			async ends(how: "exit" | "gone" = "exit") {
				gone = true;
				const still = async () => true;
				if (how === "exit") await first.api.service.reportExit(STUB_HOST_ID, id, GUARD_KILL);
				else await first.api.service.reportGone(STUB_HOST_ID, id, { at: Date.now() + 1, still });
			},
		};
	}

	it.each(["exit", "gone"] as const)("are ended by the next gateway's sweep, saying why (%s)", async (how) => {
		const { id, run, next, stored, ends } = await setupGone();
		const command = await run();
		await ends(how);
		expect((await next.client.getSandbox(id)).state).toBe("error");
		expect((await stored(command.id))?.state).toBe("running");
		await next.api.service.sweep();
		await next.api.service.idle();
		const ended = await stored(command.id);
		expect(ended?.state).toBe("killed");
		expect(ended?.stderr).toMatch(how === "exit" ? /out of memory: the host ran short/i : /no longer has it/);
	});

	it("are ended by a read of one, and those of its next run never are", async () => {
		const { id, run, next, stored, ends } = await setupGone();
		const [read, unread] = [await run(), await run()];
		await ends();
		expect((await next.client.getCommand(id, read.id)).state).toBe("killed");
		await next.client.startSandbox(id, { wait: true });
		const later = await run();
		await next.api.service.sweep();
		await vi.waitFor(async () => expect((await stored(unread.id))?.state).toBe("killed"));
		expect((await stored(later.id))?.state).toBe("running");
	});
});

it("a command that succeeded before its sandbox's VM ended keeps that end, where its host can still say so", async () => {
	const memory = createMemoryStore();
	const ends = new Map<string, unknown>();
	const api = createComputeApi({
		backend: {
			...createStubBackend(),
			exec: untilKilled,
			keptCommands: {
				result: async (_sandbox: string, command: string) => ends.get(command) ?? { running: true },
				output: async () => ({ data: "", size: 0, ended: true }),
			} as never,
		},
		store: memory,
		authenticatePerson: async () => PEOPLE["tom-token"],
	});
	opened.push(api);
	const tom = createKantelClient({
		baseUrl: BASE_URL,
		token: "tom-token",
		fetch: (input, init) =>
			api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
	});
	const { id } = await tom.createSandbox({ type: "microvm", wait: true });
	const run = async () => (await tom.runCommand(id, { command: "make", detached: true })).id;
	const [done, cut] = [await run(), await run()];
	ends.set(done, { exitCode: 0, stdout: "built\n", stderr: "", timedOut: false });
	await api.service.reportExit(STUB_HOST_ID, id, GUARD_KILL);
	await vi.waitFor(async () => expect((await memory.commands.get(cut))?.state).toBe("killed"));
	await vi.waitFor(async () =>
		expect(await memory.commands.get(done)).toMatchObject({ state: "exited", exitCode: 0, stdout: "built\n" }),
	);
});
