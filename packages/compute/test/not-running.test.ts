/** Calls on a sandbox that isn't running. */
import { describe, expect, it, vi } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { portNotRunningText } from "../src/not-running.ts";
import { createSandboxAccess, type SandboxAccessOptions, SHARED_HOSTS_REFUSED } from "../src/sandbox-access.ts";
import { createMemoryStore, type StoredSandbox } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";

/** A backend whose resumes wait for `release` and then go on, or fail with `failWith`. */
function gatedResumes() {
	const stub = createStubBackend();
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const state = { resumes: 0, failWith: undefined as Error | undefined };
	const backend: SandboxBackend = {
		...stub,
		resume: async (sandboxId, options) => {
			state.resumes++;
			await gate;
			if (state.failWith !== undefined) throw state.failWith;
			return stub.resume(sandboxId, options);
		},
	};
	return { backend, release: () => release(), state };
}

describe("calls on a sandbox that isn't running", () => {
	it("refuses a stopped or paused sandbox with a stable code and the resume call, and stops nothing else", async () => {
		const { tom } = setup();
		const isolate = await tom.createSandbox({ wait: true });
		await tom.stopSandbox(isolate.id, { wait: true });
		const stopped = await failure(tom.readFile(isolate.id, { path: "f.txt" }));
		expect(stopped.status).toBe(409);
		expect(stopped.code).toBe("conflict");
		expect(stopped.message).toBe("The sandbox is stopped; resume it first");
		// A stop someone asked for records no reason.
		expect(stopped.details).toEqual({
			code: "sandbox_stopped",
			sandboxId: isolate.id,
			state: "stopped",
			hint: `Resume it with kantel resume ${isolate.id} or POST /v1/sandboxes/${isolate.id}/resume, then try again`,
		});
		for (const call of [
			tom.runCommand(isolate.id, { command: "true" }),
			tom.writeFile(isolate.id, { path: "f.txt", content: "x" }),
			tom.listFiles(isolate.id),
			tom.deleteFile(isolate.id, { path: "f.txt" }),
		]) {
			expect((await failure(call)).details).toMatchObject({ code: "sandbox_stopped", state: "stopped" });
		}

		const vm = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const paused = await failure(tom.runCommand(vm.id, { command: "true" }));
		expect(paused.code).toBe("conflict");
		expect(paused.message).toBe("The sandbox is paused; resume it first");
		expect(paused.details).toMatchObject({ code: "sandbox_paused", sandboxId: vm.id, state: "paused" });
		expect(paused.details?.hint).toContain(`kantel resume ${vm.id}`);
		expect((await tom.getSandbox(vm.id)).state).toBe("paused");
	});

	it("holds a call made while the sandbox starts and runs it once it is running", async () => {
		const gated = gatedResumes();
		const { api, tom } = setup(gated.backend);
		const sandbox = await tom.createSandbox({ wait: true });
		await tom.stopSandbox(sandbox.id, { wait: true });
		const starting = await tom.resumeSandbox(sandbox.id, { wait: false });
		expect(starting.state).toBe("starting");

		// Two callers wait on the one start; its own timeout starts only once it runs.
		const first = tom.runCommand(sandbox.id, { command: "echo one", timeoutMs: 50 });
		const second = tom.writeFile(sandbox.id, { path: "two.txt", content: "two" });
		await new Promise((resolve) => setTimeout(resolve, 150));
		gated.release();
		const command = await first;
		expect(command).toMatchObject({ state: "exited", exitCode: 0, stdout: "one\n" });
		expect(await second).toMatchObject({ path: "/workspace/two.txt" });
		expect(gated.state.resumes).toBe(1);
		await api.service.idle();
		const events = await tom.listEvents({ sandboxId: sandbox.id });
		expect(events.items.filter((event) => event.type === "sandbox.running")).toHaveLength(2);
	});

	it("holds a call while another gateway starts the sandbox, reading it again until it runs", async () => {
		const { api, tom } = setup(createStubBackend(), { startPollMs: 10 });
		const sandbox = await tom.createSandbox({ wait: true });
		const running = await api.store.sandboxes.get(sandbox.id);
		if (running === undefined) throw new Error("No record");
		// As this gateway sees a start another gateway carries out: starting, with no work of its own to wait on.
		await api.store.sandboxes.put({ ...running, state: "starting" });
		setTimeout(() => void api.store.sandboxes.put(running), 100);
		const command = await tom.runCommand(sandbox.id, { command: "echo ran" });
		expect(command).toMatchObject({ state: "exited", stdout: "ran\n" });
	});

	it("answers sandbox_starting once the hold runs out, so the caller sends it again", async () => {
		const gated = gatedResumes();
		const { api, tom } = setup(gated.backend, { startHoldMs: 100, startPollMs: 10 });
		const sandbox = await tom.createSandbox({ wait: true });
		await tom.stopSandbox(sandbox.id, { wait: true });
		await tom.resumeSandbox(sandbox.id, { wait: false });
		const refused = await failure(tom.runCommand(sandbox.id, { command: "true" }));
		expect(refused.status).toBe(409);
		expect(refused.code).toBe("conflict");
		expect(refused.message).toBe("The sandbox is still starting after 100 ms; send the call again");
		expect(refused.details).toEqual({
			code: "sandbox_starting",
			sandboxId: sandbox.id,
			state: "starting",
			hint: "It is still starting: send the call again in a moment",
		});
		// Nothing was run or recorded for it; the start carries on, and the call sent again runs.
		expect((await tom.listCommands(sandbox.id)).items).toEqual([]);
		gated.release();
		await api.service.idle();
		expect((await tom.runCommand(sandbox.id, { command: "true" })).exitCode).toBe(0);
	});

	it("refuses a held call with sandbox_error and its reason when the start fails", async () => {
		const gated = gatedResumes();
		const { tom } = setup(gated.backend);
		const sandbox = await tom.createSandbox({ wait: true });
		await tom.stopSandbox(sandbox.id, { wait: true });
		await tom.resumeSandbox(sandbox.id, { wait: false });
		gated.state.failWith = new Error("The host ran out of disk");
		const held = failure(tom.runCommand(sandbox.id, { command: "true" }));
		await new Promise((resolve) => setTimeout(resolve, 50));
		gated.release();
		const refused = await held;
		expect(refused.code).toBe("conflict");
		expect(refused.message).toBe("The sandbox is in error (The host ran out of disk); resume it first");
		expect(refused.details).toMatchObject({
			code: "sandbox_error",
			sandboxId: sandbox.id,
			state: "error",
			stopReason: "The host ran out of disk",
		});
		// Not `details.reason`, which the SDK reads as a placement's.
		expect(refused.details).not.toHaveProperty("reason");
		expect(refused.details?.hint).toContain(`kantel resume ${sandbox.id}`);
	});

	it("shares one boot poll across concurrent waiters and wakes immediately on relayed lifecycle changes", async () => {
		const raw = createMemoryStore();
		let gets = 0;
		const store = {
			...raw,
			sandboxes: {
				...raw.sandboxes,
				async get(id: string) {
					gets++;
					return raw.sandboxes.get(id);
				},
			},
		};
		let receiveRemote:
			| ((change: { sandboxId: string; accountId: string; state: "running"; at: number }) => void)
			| undefined;
		const { tom } = setup(createStubBackend(), {
			store,
			startPollMs: 5_000,
			liveRelay: {
				send() {},
				start(receive) {
					receiveRemote = receive;
				},
				stop() {},
			},
		});
		const sandbox = await tom.createSandbox({ wait: true });
		const running = await raw.sandboxes.get(sandbox.id);
		if (running === undefined) throw new Error("No record");
		await raw.sandboxes.put({ ...running, state: "starting" });

		// 10 callers wait on the same starting sandbox with a 5s poll timer; a relayed change wakes all 10 at once
		// with only a single shared poll read during the wait.
		gets = 0;
		const startedAt = Date.now();
		setTimeout(() => {
			void raw.sandboxes.put(running).then(() => {
				receiveRemote?.({ sandboxId: sandbox.id, accountId: running.accountId, state: "running", at: Date.now() });
			});
		}, 30);
		const results = await Promise.all(Array.from({ length: 10 }, () => tom.listFiles(sandbox.id)));
		expect(results).toHaveLength(10);
		expect(Date.now() - startedAt).toBeLessThan(1_000);
		// 10 initial `sandboxFor` reads + 1 shared poll read on wake (not 10 + 10).
		expect(gets).toBe(11);
	});

	it("still enforces each waiter's own access when a shared boot lands on a shared host", async () => {
		const raw = createMemoryStore();
		const { tom, ann } = setup(createStubBackend(), {
			store: raw,
			startPollMs: 15,
			sharedHosts: async (userId) => userId !== "usr_ann",
		});
		const org = await tom.createOrganisation({ name: "Shared" });
		await ann.listAccounts();
		await raw.members.put({
			id: `${org.id}:usr_ann`,
			accountId: org.id,
			userId: "usr_ann",
			role: "member",
			joinedAt: Date.now(),
		});

		const sandbox = await tom.createSandbox({ account: org.id, visibility: "organisation", wait: true });
		const running = await raw.sandboxes.get(sandbox.id);
		if (running === undefined) throw new Error("No record");
		// Starting with no host yet so both Tom and Ann enter the shared boot wait.
		const { hostId: _unplaced, ...withoutHost } = running;
		await raw.sandboxes.put({ ...withoutHost, state: "starting" });

		setTimeout(() => void raw.sandboxes.put(running), 45);
		const [toms, anns] = await Promise.all([tom.listFiles(sandbox.id), failure(ann.listFiles(sandbox.id))]);
		expect(toms.items).toBeDefined();
		expect(anns.code).toBe("forbidden");
		expect(anns.message).toBe(SHARED_HOSTS_REFUSED);
	});

	it("ends each waiter's wait on time, though one starting still is read as often as it is checked", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		const { tom } = setup(
			{
				...stub,
				hostConnected: async (hostId: string) => {
					// Longer than a look takes to come round, so there is always one it hasn't seen.
					await new Promise((resolve) => setTimeout(resolve, 30));
					return stub.hostConnected(hostId);
				},
			},
			{ store, startHoldMs: 150, startPollMs: 5 },
		);
		const sandbox = await tom.createSandbox({ wait: true });
		const running = await store.sandboxes.get(sandbox.id);
		if (running === undefined) throw new Error("No record");
		await store.sandboxes.put({ ...running, state: "starting" });
		const late = setTimeout(() => void store.sandboxes.put(running), 1_500);
		const refused = await failure(tom.listFiles(sandbox.id));
		clearTimeout(late);
		expect(refused.details?.code).toBe("sandbox_starting");
	});

	it("reads a starting sandbox again at once where its queued work ends during a read", async () => {
		vi.useFakeTimers();
		try {
			const starting = { id: "sbx_1", accountId: "acc_1", state: "starting" } as StoredSandbox;
			let endWork = () => {};
			const work = new Promise<void>((resolve) => {
				endWork = resolve;
			});
			const pending = new Map<string, Promise<unknown>>([[starting.id, work]]);
			const reads: ((sandbox: StoredSandbox) => void)[] = [];
			const access = createSandboxAccess({
				store: createMemoryStore(),
				now: Date.now,
				apiBasePath: "/v1",
				startHoldMs: 60_000,
				startPollMs: 1_000,
				work: { pending, settledOn: async (id: string) => void (await pending.get(id)) },
				records: { mustGetSandbox: () => new Promise((resolve) => reads.push(resolve)) },
				hosts: { mayShare: async () => true, requireHostReachable: async () => undefined },
				activity: { noteActivity: () => undefined },
			} as unknown as SandboxAccessOptions);
			const running = access.requireRunningByToken(starting.id, starting);
			reads[0]?.(starting);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(reads).toHaveLength(2);

			// The work ends while the poll's read is out, which answers what it saw before that.
			pending.delete(starting.id);
			endWork();
			await vi.advanceTimersByTimeAsync(0);
			reads[1]?.(starting);
			await vi.advanceTimersByTimeAsync(0);
			expect(reads).toHaveLength(3);
			reads[2]?.({ ...starting, state: "running" });
			expect((await running).state).toBe("running");
		} finally {
			vi.useRealTimers();
		}
	});

	it("consumes an unread terminal boot result published while a waiter's host check is in flight", async () => {
		const raw = createMemoryStore();
		const stub = createStubBackend();
		let holdChecks = false;
		let hostCheckCalls = 0;
		let releaseSecondCheck: (() => void) | undefined;
		let enterSecondCheck = () => {};
		const secondCheckEntered = new Promise<void>((resolve) => {
			enterSecondCheck = resolve;
		});
		const backend: SandboxBackend = {
			...stub,
			hostConnected: async (hostId: string) => {
				if (holdChecks) {
					hostCheckCalls++;
					// Suspend the waiter's host check on the intermediate `starting` poll while the poller finishes.
					if (hostCheckCalls === 2) {
						enterSecondCheck();
						await new Promise<void>((done) => {
							releaseSecondCheck = done;
						});
					}
				}
				return stub.hostConnected(hostId);
			},
		};
		const { tom } = setup(backend, {
			store: raw,
			startHoldMs: 120,
			startPollMs: 15,
		});
		const sandbox = await tom.createSandbox({ wait: true });
		const running = await raw.sandboxes.get(sandbox.id);
		if (running === undefined) throw new Error("No record");
		await raw.sandboxes.put({ ...running, state: "starting" });

		// Detect when the shared poller has read `running` while the waiter's host check is suspended.
		let sawRunning = false;
		const originalGet = raw.sandboxes.get.bind(raw.sandboxes);
		raw.sandboxes.get = async (id) => {
			const got = await originalGet(id);
			if (got !== undefined && got.id === sandbox.id && got.state === "running") sawRunning = true;
			return got;
		};

		holdChecks = true;
		const pending = tom.runCommand(sandbox.id, { command: "echo ok" });
		await secondCheckEntered;
		// Transition to running and wait for the shared poller to publish the terminal result while the check is held,
		// and let the caller's hold timer expire before releasing the suspended check.
		await raw.sandboxes.put(running);
		await vi.waitFor(() => expect(sawRunning).toBe(true));
		await new Promise((resolve) => setTimeout(resolve, 140));
		releaseSecondCheck?.();

		const result = await pending;
		expect(result.stdout).toContain("ok");
	});
});

describe("what a request to a port is told while its sandbox isn't running", () => {
	const resume = "(kantel resume sbx_1, Resume on its page in the Kantel console, or POST /v1/sandboxes/sbx_1/resume)";
	const port = { port: 3000, url: "https://3000-web.test/", public: true, createdAt: 1 };
	const told = (fields: Partial<StoredSandbox>) =>
		portNotRunningText({ id: "sbx_1", name: "web", ports: [port], ...fields } as StoredSandbox, "/v1").replace(
			"This port's sandbox, web (sbx_1), ",
			"",
		);
	const back = "This URL works again once it runs and its server is up.";
	const ended = "Once it runs, expose this port again: this URL has ended.";

	it.each([
		[
			"stopped",
			{},
			`is stopped: someone stopped it. Its disk is kept. Whoever runs it can resume it ${resume}. ${back}`,
		],
		["paused", {}, `is paused: someone paused it. Whoever runs it can resume it ${resume}. ${back}`],
		["starting", {}, `is starting. ${back}`],
		["starting", { moving: {} }, `is moving to another host. ${back}`],
		["stopping", {}, `is stopping. Whoever runs it can resume it once it has stopped ${resume}. ${back}`],
		["deleting", {}, "is being deleted."],
		["lost", {}, "was lost with its host, which stayed disconnected too long. It can only be deleted."],
		// A boot that failed leaves its ports listed; a machine that exited doesn't.
		[
			"error",
			{ hostId: "h", reason: "It exited." },
			`is in error (It exited). Whoever runs it can resume it ${resume}. ${back}`,
		],
		["error", { hostId: "h", ports: [] }, `is in error. Whoever runs it can resume it ${resume}. ${ended}`],
		["error", { deleteOwed: {} }, "is in error. It can only be deleted."],
		["starting", { ports: [] }, `is starting. ${ended}`],
	] as const)("(%s, %o)", (state, fields, text) => {
		expect(told({ state, ...fields } as unknown as Partial<StoredSandbox>)).toBe(text);
	});
});
