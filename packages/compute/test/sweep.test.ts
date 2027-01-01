import { createKantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { ACTIVITY_WRITE_MS, IDLE_STOP_GRACE_MS, SWEEP_AGAIN_MS, UPGRADE_STALE_MS } from "../src/due.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { forged } from "./forged.ts";
import { BASE_URL, failure, opened, PEOPLE, setup } from "./service-fixture.ts";
import { policyUpdates, whole } from "./whole.ts";

describe("the sweep", () => {
	it("extends a running sandbox's stop time and stops it once that passes", async () => {
		let clock = Date.UTC(2026, 0, 1);
		const api = createComputeApi({
			backend: createStubBackend(),
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
			now: () => clock,
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const sandbox = await tom.createSandbox({ autoStopMinutes: 5, wait: true });
		expect(sandbox.stopsAt).toBe(clock + 5 * 60_000);
		const extended = await tom.updateSandbox(sandbox.id, { extendMinutes: 30 });
		expect(extended.stopsAt).toBe(clock + 30 * 60_000);

		clock += 31 * 60_000;
		await api.service.sweep();
		await api.service.idle();
		const stopped = await tom.getSandbox(sandbox.id);
		expect(stopped.state).toBe("stopped");
		expect(stopped.usage.runningSeconds).toBe(31 * 60);
		expect(stopped.cost.total).toBeGreaterThan(0);
		expect(stopped.reason).toBe("auto-stop");

		// A command then is refused with why it stopped and how to resume it; nothing resumes it.
		const refused = await failure(tom.runCommand(sandbox.id, { command: "true" }));
		expect(refused.status).toBe(409);
		expect(refused.code).toBe("conflict");
		expect(refused.message).toBe("The sandbox is stopped (auto-stop); resume it first");
		expect(refused.details).toEqual({
			code: "sandbox_stopped",
			sandboxId: sandbox.id,
			state: "stopped",
			stopReason: "auto-stop",
			hint: `Resume it with kantel resume ${sandbox.id} or POST /v1/sandboxes/${sandbox.id}/resume, then try again`,
		});
		expect((await tom.getSandbox(sandbox.id)).state).toBe("stopped");
		// Its reason goes once it runs again.
		expect((await tom.resumeSandbox(sandbox.id, { wait: true })).reason).toBeUndefined();
	});

	it("does not run a sweep on incoming API requests, and coalesces overlapping sweeps", async () => {
		let clock = Date.UTC(2026, 0, 1);
		const store = createMemoryStore();
		let sweepReads = 0;
		let releaseRead: (() => void) | undefined;
		const gatedStore: ComputeStore = {
			...store,
			async listSandboxesForSweep() {
				sweepReads += 1;
				if (releaseRead === undefined) {
					await new Promise<void>((resolve) => {
						releaseRead = resolve;
					});
				}
				return store.listSandboxesForSweep();
			},
		};
		const api = createComputeApi({
			store: gatedStore,
			backend: createStubBackend({ now: () => clock }),
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
			now: () => clock,
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const sandbox = await tom.createSandbox({ autoStopMinutes: 1, wait: true });

		// Even past auto-stop and across many requests spaced > 1 s apart, requests never run a sweep.
		clock += 2 * 60_000;
		await tom.getCaller();
		clock += 5_000;
		expect((await tom.getSandbox(sandbox.id)).state).toBe("running");
		expect(sweepReads).toBe(0);

		// Two overlapping sweep calls coalesce into one pass rather than piling up.
		const first = api.service.sweep();
		const second = api.service.sweep();
		await expect.poll(() => releaseRead !== undefined).toBe(true);
		expect(sweepReads).toBe(1);
		releaseRead?.();
		await Promise.all([first, second]);
		await api.service.idle();
		expect(sweepReads).toBe(1);
		expect((await tom.getSandbox(sandbox.id)).state).toBe("stopped");
	});

	it("does not let a long-running upgrade settlement stall later sweep ticks from stopping other sandboxes", async () => {
		let clock = Date.UTC(2026, 0, 1);
		const stub = createStubBackend({ now: () => clock });
		let settleCalls = 0;
		let releaseSettle: (() => void) | undefined;
		const backend: SandboxBackend = {
			...stub,
			async settleUpgrade() {
				settleCalls += 1;
				await new Promise<void>((resolve) => {
					releaseSettle = resolve;
				});
				return { state: "failed" as const };
			},
		};
		const store = createMemoryStore();
		const api = createComputeApi({
			store,
			backend,
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
			now: () => clock,
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const upgrading = await tom.createSandbox({ wait: true, autoStopMinutes: null });
		const due = await tom.createSandbox({ wait: true, autoStopMinutes: 1 });
		const storedUpgrading = await store.sandboxes.get(upgrading.id);
		if (storedUpgrading === undefined) throw new Error("missing upgrading sandbox");
		await store.sandboxes.put({
			...storedUpgrading,
			state: "starting",
			upgrading: {
				operationId: "upg_gated",
				at: clock,
				heartbeatAt: clock,
				from: "running",
				before: { runs: storedUpgrading.runs },
			},
		});

		// Advance past UPGRADE_STALE_MS (still before `due`'s 1-minute auto-stop if stale < 60 s, or adjust `due` stopsAt).
		clock += 3 * 60_000;
		const storedDue = await store.sandboxes.get(due.id);
		if (storedDue === undefined) throw new Error("missing due sandbox");
		await store.sandboxes.put({ ...storedDue, stopsAt: clock + 10_000 });

		// A wake is over while the settlement it started goes on.
		await api.service.runDuties();
		await expect.poll(() => settleCalls).toBe(1);

		// While `settleUpgrade` is still held open, advance past `due`'s auto-stop and run a second sweep.
		clock += 15_000;
		await api.service.sweep();
		expect(settleCalls).toBe(1);
		await expect.poll(async () => (await store.sandboxes.get(due.id))?.state).toBe("stopped");

		// Now release the gated upgrade settlement, which completes cleanly in the background.
		releaseSettle?.();
		await expect.poll(async () => (await store.sandboxes.get(upgrading.id))?.upgrading).toBeUndefined();
	});

	it("keeps an overdue sandbox whose host is away running, and auto-stops it once its host is back", async () => {
		let clock = 1_000_000;
		const stub = createStubBackend();
		let connected = true;
		let dropOnStop = false;
		let refuseStop = false;
		const stops: string[] = [];
		const away = () => new KantelError("unavailable", "Host host_stub is not connected");
		const backend: SandboxBackend = {
			...stub,
			async capabilities() {
				const known = await stub.capabilities();
				return { ...known, hosts: known.hosts.map((host) => ({ ...host, connected })) };
			},
			async stop(sandboxId, how) {
				// The connection drops with the stop pending, and the host is connected again (a new connection) by the
				// time the failure is handled: the stop never reached the machine.
				if (dropOnStop) {
					dropOnStop = false;
					throw new KantelError("unavailable", "The host disconnected: replaced by a newer connection");
				}
				if (refuseStop) throw new KantelError("conflict", "The host refused the stop");
				if (!connected) throw away();
				stops.push(sandboxId);
				return stub.stop(sandboxId, how);
			},
		};
		const api = createComputeApi({
			backend,
			now: () => clock,
			authenticatePerson: async (request) => PEOPLE[request.headers.get("authorization")?.slice(7) ?? ""],
			fetch: async () => new Response(null, { status: 204 }),
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const sandbox = await tom.createSandbox({ type: "microvm", autoStopMinutes: 1, wait: true });
		const sweep = async () => {
			await api.service.sweep();
			await api.service.idle();
		};
		clock += 2 * 60_000;

		// Away across its stop time: it isn't stopped, nor written off as `error`, but kept running, its time kept.
		connected = false;
		await sweep();
		expect(await tom.getSandbox(sandbox.id)).toMatchObject({ state: "running", stopsAt: sandbox.stopsAt });
		// Back, but its connection is lost (and replaced) as the stop goes out: the stop never got through, so it is
		// running as it was, though the host is connected again by then.
		[connected, dropOnStop] = [true, true];
		await sweep();
		const handedBack = await tom.getSandbox(sandbox.id);
		expect(handedBack).toMatchObject({ state: "running", stopsAt: sandbox.stopsAt });
		expect(handedBack.reason).toBeUndefined();
		expect(stops).toEqual([]);
		// The next sweep stops it.
		await sweep();
		expect(stops).toEqual([sandbox.id]);
		expect((await tom.getSandbox(sandbox.id)).state).toBe("stopped");

		// A stop the host refuses outright is an error, as before, not retried on every sweep.
		const refused = await tom.createSandbox({ type: "microvm", autoStopMinutes: 1, wait: true });
		clock += 2 * 60_000;
		refuseStop = true;
		await sweep();
		expect((await tom.getSandbox(refused.id)).state).toBe("error");
	});
});

describe("idle stop", () => {
	function clocked(store?: ReturnType<typeof createMemoryStore>, backend: SandboxBackend = createStubBackend()) {
		const clock = { at: Date.UTC(2026, 0, 1) };
		const api = createComputeApi({
			backend,
			...(store === undefined ? {} : { store }),
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
			now: () => clock.at,
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		/** Moves the clock on, then sweeps and waits for what it began. */
		const after = async (ms: number) => {
			clock.at += ms;
			await api.service.sweep();
			await api.service.idle();
		};
		return { clock, api, tom, after };
	}

	it("stops a sandbox once it goes unused for its idle stop, apart from its auto-stop, and keeps its disk", async () => {
		const { clock, api, tom, after } = clocked();
		const started = clock.at;
		const sandbox = await tom.createSandbox({ autoStopMinutes: null, idleStopMinutes: 10, wait: true });
		expect(sandbox.idleStopMinutes).toBe(10);
		expect(sandbox.stopsAt).toBeUndefined();
		expect(sandbox.lastActiveAt).toBe(started);
		expect(sandbox.idleStopsAt).toBe(started + 10 * 60_000);

		// A command is a use: the idle time counts from it.
		await after(6 * 60_000);
		await tom.runCommand(sandbox.id, { command: "true" });
		await api.service.idle();
		const used = clock.at;
		const after6 = await tom.getSandbox(sandbox.id);
		expect(after6.lastActiveAt).toBe(used);
		expect(after6.idleStopsAt).toBe(used + 10 * 60_000);

		// Reading it isn't a use; nine minutes on it still runs, and past ten it stops.
		await after(9 * 60_000);
		expect((await tom.getSandbox(sandbox.id)).state).toBe("running");
		await after(2 * 60_000);
		const stopped = await tom.getSandbox(sandbox.id);
		expect(stopped.state).toBe("stopped");
		expect(stopped.reason).toBe("idle-stop");
		expect(stopped.idleStopMinutes).toBe(10);
		expect(stopped.idleStopsAt).toBeUndefined();
		expect(stopped.latestSnapshotId).toBeDefined();

		// Nothing resumes it: a command is refused with why it stopped, and a hosted port's request is told so.
		const refused = await failure(tom.runCommand(sandbox.id, { command: "true" }));
		expect(refused.status).toBe(409);
		expect(refused.details).toMatchObject({ code: "sandbox_stopped", stopReason: "idle-stop" });
		const page = await api.service.portNotRunning(sandbox.id);
		expect(page).toContain("went 10 minutes without use (its idle stop)");
		expect(page).toContain("Its disk is kept");
		expect(page).toContain(`kantel resume ${sandbox.id}`);
		expect((await tom.getSandbox(sandbox.id)).state).toBe("stopped");

		// Resumed, its idle time counts from the start.
		const resumed = await tom.resumeSandbox(sandbox.id, { wait: true });
		expect(resumed.reason).toBeUndefined();
		expect(resumed.lastActiveAt).toBe(clock.at);
		expect(await api.service.portNotRunning(sandbox.id)).toBeUndefined();
	});

	it("doesn't count reading its processes as a use, so an open metrics dialog doesn't hold off its idle stop", async () => {
		const stub = createStubBackend();
		const { clock, tom, after } = clocked(undefined, {
			...stub,
			processes: async () => ({
				processes: [{ pid: 1, command: "/sbin/init", cpuPercent: 0, memoryBytes: 4096 }],
				total: 1,
			}),
		});
		const started = clock.at;
		const sandbox = await tom.createSandbox({
			type: "microvm",
			autoStopMinutes: null,
			idleStopMinutes: 5,
			wait: true,
		});
		// A dialog left open reads them every 10 seconds; past five minutes it stops all the same.
		for (let read = 0; read < 30; read++) {
			await after(10_000);
			expect((await tom.listSandboxProcesses(sandbox.id)).total).toBe(1);
		}
		expect((await tom.getSandbox(sandbox.id)).lastActiveAt).toBe(started);
		await after(60_000);
		const stopped = await tom.getSandbox(sandbox.id);
		expect([stopped.state, stopped.reason]).toEqual(["stopped", "idle-stop"]);
		// And then there are none to read.
		expect((await failure(tom.listSandboxProcesses(sandbox.id))).details).toMatchObject({ code: "sandbox_stopped" });
	});

	it("counts relayed traffic, writing it at most once a window and the rest at the sweep", async () => {
		const { clock, api, tom, after } = clocked();
		const sandbox = await tom.createSandbox({ autoStopMinutes: null, idleStopMinutes: 5, wait: true });
		await after(60_000);
		const first = clock.at;
		api.service.noteActivity(sandbox.id);
		await api.service.idle();
		expect((await tom.getSandbox(sandbox.id)).lastActiveAt).toBe(first);

		// More traffic within the window is held, not written.
		clock.at += 5_000;
		const held = clock.at;
		api.service.noteActivity(sandbox.id);
		await api.service.idle();
		expect((await tom.getSandbox(sandbox.id)).lastActiveAt).toBe(first);
		// The sweep after the window writes it.
		await after(15_000);
		expect((await tom.getSandbox(sandbox.id)).lastActiveAt).toBe(held);

		// Traffic keeps it running past its idle time from the start; once it stops, it stops.
		for (let minute = 0; minute < 8; minute++) {
			await after(60_000);
			api.service.noteActivity(sandbox.id);
		}
		await api.service.idle();
		expect((await tom.getSandbox(sandbox.id)).state).toBe("running");
		await after(6 * 60_000);
		const stopped = await tom.getSandbox(sandbox.id);
		expect(stopped.state).toBe("stopped");
		expect(stopped.reason).toBe("idle-stop");
	});

	it("is set, changed and turned off by an update, counting from it, and validated", async () => {
		const { clock, tom, after } = clocked();
		const sandbox = await tom.createSandbox({ wait: true });
		expect(sandbox.idleStopMinutes).toBeNull();
		expect(sandbox.idleStopsAt).toBeUndefined();
		await after(3 * 60_000);
		const set = await tom.updateSandbox(sandbox.id, { idleStopMinutes: 20 });
		expect(set.idleStopMinutes).toBe(20);
		expect(set.idleStopsAt).toBe(clock.at + 20 * 60_000);
		// Its auto-stop is untouched.
		expect(set.stopsAt).toBe(sandbox.stopsAt);
		const off = await tom.updateSandbox(sandbox.id, { idleStopMinutes: null });
		expect(off.idleStopMinutes).toBeNull();
		expect(off.idleStopsAt).toBeUndefined();

		for (const minutes of [0, 43_201, 1.5]) {
			const refused = await failure(tom.updateSandbox(sandbox.id, { idleStopMinutes: minutes }));
			expect(refused.status).toBe(400);
			const made = await failure(tom.createSandbox({ idleStopMinutes: minutes }));
			expect(made.status).toBe(400);
		}
		// A fork keeps it.
		const idle = await tom.updateSandbox(sandbox.id, { idleStopMinutes: 15 });
		const [fork] = (await tom.forkSandbox(idle.id, { wait: true })).items;
		expect(fork?.idleStopMinutes).toBe(15);
	});

	it("counts a use whose write is held up or failed, till the store has it, against its idle stop only", async () => {
		const memory = createMemoryStore();
		const sandboxes = memory.sandboxes;
		// Writes of a use alone (only `lastActiveAt` moves) fail, or wait for `release`; every other write goes through.
		let mode: "ok" | "fail" | "hold" = "ok";
		let release = () => {};
		const attempts: number[] = [];
		const store = {
			...memory,
			sandboxes: {
				...sandboxes,
				async update(
					id: string,
					change: Parameters<typeof sandboxes.update>[1],
					...rest: [Parameters<typeof sandboxes.update>[2]?, Parameters<typeof sandboxes.update>[3]?]
				) {
					const current = await sandboxes.get(id);
					const next = current === undefined ? undefined : change(current);
					const useOnly =
						current !== undefined &&
						next !== undefined &&
						next.lastActiveAt !== current.lastActiveAt &&
						JSON.stringify({ ...next, lastActiveAt: 0 }) === JSON.stringify({ ...current, lastActiveAt: 0 });
					if (useOnly && next?.lastActiveAt !== undefined) attempts.push(next.lastActiveAt);
					if (useOnly && mode === "fail") throw new Error("The database is away");
					if (useOnly && mode === "hold") {
						await new Promise<void>((resolve) => {
							release = resolve;
						});
					}
					return sandboxes.update(id, change, ...rest);
				},
			},
		};
		const { clock, api, tom, after } = clocked(store);
		const started = clock.at;
		const sandbox = await tom.createSandbox({ autoStopMinutes: null, idleStopMinutes: 1, wait: true });

		// A use whose write fails still counts: past a minute and its grace from its start, it runs on.
		mode = "fail";
		await after(50_000);
		const used = clock.at;
		api.service.noteActivity(sandbox.id);
		await api.service.idle();
		await after(50_000);
		expect((await tom.getSandbox(sandbox.id)).state).toBe("running");
		expect((await tom.getSandbox(sandbox.id)).lastActiveAt).toBe(started);
		// It's tried again at the next sweep after its window, and once the store is back it's written.
		mode = "ok";
		await after(20_000);
		expect(attempts.filter((at) => at === used).length).toBeGreaterThanOrEqual(3);
		expect((await tom.getSandbox(sandbox.id)).lastActiveAt).toBe(used);

		// A use whose write is held up: the sweep doesn't wait for it, and doesn't idle-stop the sandbox meanwhile.
		mode = "hold";
		await after(15_000);
		const held = clock.at;
		api.service.noteActivity(sandbox.id);
		clock.at += 50_000;
		// Stored, its last use is over 90 s ago (`used`); seen here, it's 50 s.
		await api.service.sweep();
		const during = await tom.getSandbox(sandbox.id);
		expect(during.state).toBe("running");
		expect(during.lastActiveAt).toBe(used);
		mode = "ok";
		release();
		await api.service.idle();
		expect((await tom.getSandbox(sandbox.id)).lastActiveAt).toBe(held);

		// Once its last use is a minute and its grace behind, it stops.
		await after(100_000);
		const stopped = await tom.getSandbox(sandbox.id);
		expect(stopped.state).toBe("stopped");
		expect(stopped.reason).toBe("idle-stop");
	});

	it("has a use held back stored once its window ends, with no sweep, well within an idle stop's grace", async () => {
		vi.useFakeTimers();
		try {
			const { api, tom } = setup();
			const sandbox = await tom.createSandbox({ autoStopMinutes: null, idleStopMinutes: 1, wait: true });
			const recorded = async () => (await api.store.sandboxes.get(sandbox.id))?.lastActiveAt;
			await vi.advanceTimersByTimeAsync(20_000);
			api.service.noteActivity(sandbox.id);
			await vi.advanceTimersByTimeAsync(1_000);
			const first = await recorded();
			api.service.noteActivity(sandbox.id);
			const held = Date.now();
			await vi.advanceTimersByTimeAsync(ACTIVITY_WRITE_MS - 2_000);
			expect(await recorded()).toBe(first);
			await vi.advanceTimersByTimeAsync(2_000);
			expect(await recorded()).toBe(held);
			expect(Date.now() - held).toBeLessThan(IDLE_STOP_GRACE_MS);
		} finally {
			vi.useRealTimers();
		}
	});

	it("waits out its grace, so a use another gateway holds back lands before this one's sweep can stop it", async () => {
		const clock = { at: Date.UTC(2026, 0, 1) };
		const store = createMemoryStore();
		const backend = createStubBackend();
		const gateway = () => {
			const api = createComputeApi({
				backend,
				store,
				authenticatePerson: async (request) =>
					request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
				now: () => clock.at,
			});
			opened.push(api);
			const tom = createKantelClient({
				baseUrl: BASE_URL,
				token: "tom-token",
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
			/** Its sweep, now, and wait for what it began. */
			const sweep = async () => {
				await api.service.sweep();
				await api.service.idle();
			};
			return { api, tom, sweep };
		};
		const a = gateway();
		const b = gateway();
		const sandbox = await a.tom.createSandbox({ autoStopMinutes: null, idleStopMinutes: 1, wait: true });
		const started = clock.at;

		// Gateway A writes a use at once, then holds the next one back for its window.
		clock.at = started + 50_000;
		a.api.service.noteActivity(sandbox.id);
		await a.api.service.idle();
		clock.at = started + 64_000;
		a.api.service.noteActivity(sandbox.id);
		// Past a minute from the use A stored, B sweeps before A has written the one it held: within its grace, it runs on.
		clock.at = started + 111_000;
		await b.sweep();
		expect((await b.tom.getSandbox(sandbox.id)).state).toBe("running");
		// A's sweep writes it; past a minute from the stored use but not its grace, B leaves it running.
		clock.at = started + 112_000;
		await a.sweep();
		expect((await b.tom.getSandbox(sandbox.id)).lastActiveAt).toBe(started + 64_000);
		clock.at = started + 141_000;
		await b.sweep();
		expect((await b.tom.getSandbox(sandbox.id)).state).toBe("running");
		// Unused a minute and its grace, B stops it.
		clock.at = started + 64_000 + 60_000 + 30_000;
		await b.sweep();
		const stopped = await b.tom.getSandbox(sandbox.id);
		expect([stopped.state, stopped.reason]).toEqual(["stopped", "idle-stop"]);
	});

	it("stops for its auto-stop or a stop it is owed however recently it was used", async () => {
		const store = createMemoryStore();
		const { api, tom, after } = clocked(store);
		const timed = await tom.createSandbox({ autoStopMinutes: 2, idleStopMinutes: 10, wait: true });
		const owed = await tom.createSandbox({ autoStopMinutes: null, idleStopMinutes: 10, wait: true });
		for (let i = 0; i < 9; i++) {
			await after(15_000);
			api.service.noteActivity(timed.id);
			api.service.noteActivity(owed.id);
		}
		await store.sandboxes.update(owed.id, (current) => ({ ...current, stopFor: "egress-rule" }));
		api.service.noteActivity(owed.id);
		await after(1_000);
		const a = await tom.getSandbox(timed.id);
		expect([a.state, a.reason]).toEqual(["stopped", "auto-stop"]);
		const b = await tom.getSandbox(owed.id);
		expect([b.state, b.reason]).toEqual(["stopped", "egress-rule"]);
	});

	it("stops for its auto-stop, not idleness, where both are due", async () => {
		const { tom, after } = clocked();
		const sandbox = await tom.createSandbox({ autoStopMinutes: 5, idleStopMinutes: 5, wait: true });
		await after(6 * 60_000);
		const stopped = await tom.getSandbox(sandbox.id);
		expect(stopped.state).toBe("stopped");
		expect(stopped.reason).toBe("auto-stop");
	});

	it("reads the signing versions alone of every environment at once and sandbox reads for quick stops", async () => {
		const baseStore = createMemoryStore();
		let wholeReads = 0;
		let signingReads = 0;
		let sandboxListsById = 0;
		const store: ComputeStore = {
			...baseStore,
			environments: {
				...baseStore.environments,
				get: (id) => {
					wholeReads += 1;
					return baseStore.environments.get(id);
				},
				list: (where, anyOf) => {
					wholeReads += 1;
					return baseStore.environments.list(where, anyOf);
				},
			},
			environmentSigning: (ids) => {
				signingReads += 1;
				return baseStore.environmentSigning(ids);
			},
			sandboxes: {
				...baseStore.sandboxes,
				list: (where, anyOf) => {
					if (where === undefined && anyOf?.id !== undefined) sandboxListsById += 1;
					return baseStore.sandboxes.list(where, anyOf);
				},
			},
		};
		let clock = Date.UTC(2026, 0, 1);
		const stub = createStubBackend();
		const backend: SandboxBackend = {
			...stub,
			policyUpdates: policyUpdates({}),
		};
		const api = createComputeApi({
			store,
			backend,
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
			now: () => clock,
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		for (let i = 0; i < 6; i++) {
			const env = await tom.createEnvironment({ name: `sweep-env-${i}` });
			await tom.createSandbox({ type: "microvm", environment: env.id, autoStopMinutes: 1, wait: true });
		}
		await api.service.idle();

		wholeReads = 0;
		signingReads = 0;
		await api.service.sweep({ scanOnly: true });
		expect(wholeReads).toBe(0);
		expect(signingReads).toBe(1);

		wholeReads = 0;
		signingReads = 0;
		await api.service.sweepHost(STUB_HOST_ID);
		expect(wholeReads).toBe(0);
		expect(signingReads).toBe(1);

		clock += 2 * 60_000;
		wholeReads = 0;
		signingReads = 0;
		sandboxListsById = 0;
		await api.service.sweep({ scanOnly: true });
		expect(wholeReads).toBe(0);
		expect(signingReads).toBe(1);
		expect(sandboxListsById).toBe(1);
	});

	describe.each([
		{ name: "a sweep", scan: (api: ComputeApi) => api.service.sweep() },
		{ name: "a host's reconnect", scan: (api: ComputeApi) => api.service.sweepHost(STUB_HOST_ID) },
	])("where the environments' signing versions can't be read, on $name", ({ scan }) => {
		it("stops what is due, settles a stuck start, and leaves the signing to a sweep it asks for", async () => {
			const clock = { at: Date.UTC(2026, 0, 1) };
			const base = createMemoryStore();
			let failing = false;
			const store: ComputeStore = {
				...base,
				environmentSigning: async (ids) => {
					if (failing) throw new Error("the store didn't answer");
					return base.environmentSigning(ids);
				},
			};
			const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
			const signed: string[] = [];
			const wakes: number[] = [];
			const { api, tom } = setup(
				{
					...createStubBackend({ now: () => clock.at }),
					policyUpdates: policyUpdates({ signing: async (id) => void signed.push(id) }),
					settling: whole({
						start: async () => ({ state: "running", placement: { hostId: STUB_HOST_ID, capabilities: {} } }) as never,
					}),
				},
				{ store, now: () => clock.at, duties: { mode: "alarm", wakeAt: (at) => void wakes.push(at) } },
			);
			const environment = await tom.createEnvironment({ name: "work" });
			const create = (autoStopMinutes: number | null) =>
				tom.createSandbox({ type: "microvm", environment: environment.id, autoStopMinutes, wait: true });
			const [due, stuck, behind] = [await create(1), await create(null), await create(null)];
			await forged(store, stuck.id, (current) => ({
				...current,
				state: "starting",
				booting: { heartbeatAt: clock.at },
			}));
			await store.sandboxes.update(behind.id, (current) => ({ ...current, signingFloor: clock.at }));
			await api.service.idle();
			signed.length = 0;
			const states = async () => Promise.all([due, stuck].map(async ({ id }) => (await tom.getSandbox(id)).state));

			clock.at += UPGRADE_STALE_MS;
			failing = true;
			wakes.length = 0;
			await scan(api);
			await api.service.idle();
			expect(await states()).toEqual(["stopped", "running"]);
			expect(signed).not.toContain(behind.id);
			expect(logged.mock.calls.flat().join("\n")).toContain('background work "signing-versions" failed');
			expect(wakes).toContain(clock.at + SWEEP_AGAIN_MS);

			failing = false;
			await scan(api);
			await api.service.idle();
			expect(signed).toContain(behind.id);
			logged.mockRestore();
		});
	});
});
