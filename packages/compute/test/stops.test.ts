import { KantelError } from "@kantel/contracts";
import type { SqlDriver, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { describe, expect, it, vi } from "vitest";
import type { SandboxBackend, TakenSnapshot } from "../src/backend.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { forged } from "./forged.ts";
import { failure, setup } from "./service-fixture.ts";
import { keptCommands } from "./whole.ts";

describe("stops", () => {
	it("deletes a sandbox's automatic snapshots a few at a time, and the bytes some share once the last has gone", async () => {
		const stub = createStubBackend();
		const store = createMemoryStore();
		const dropped: string[] = [];
		let [inFlight, most] = [0, 0];
		const backend: SandboxBackend = {
			...stub,
			deleteSnapshot: async (ref) => {
				dropped.push(ref);
				most = Math.max(most, ++inFlight);
				await new Promise((resolve) => setTimeout(resolve, 5));
				inFlight--;
			},
		};
		const { tom } = setup(backend, { store });
		const { id } = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.takeSnapshot(id);
		const [taken] = await store.snapshots.list({ sandboxId: id });
		if (taken === undefined) throw new Error("no snapshot");
		// Two of each ref: a pause's memory, and a snapshot from before saves kept the flag.
		for (let at = 0; at < 20; at++) {
			const ref = `${STUB_HOST_ID}/snap_${Math.floor(at / 2)}`;
			await store.snapshots.put({ ...taken, id: `snp_${at}`, kind: "automatic", ref, memory: at % 2 === 0 });
		}
		await store.snapshots.put({
			...taken,
			id: "snp_saved",
			kind: "saved",
			ref: `${STUB_HOST_ID}/snap_0`,
			memory: false,
		});

		// One whose record can't be deleted now fails the delete, which is owed still, the others seen to.
		const update = store.snapshots.update.bind(store.snapshots);
		const failing = vi.spyOn(store.snapshots, "update").mockImplementation(async (snapshotId, change) => {
			if (snapshotId === "snp_2") throw new Error("the store is away");
			return update(snapshotId, change);
		});
		await failure(tom.deleteSandbox(id));
		expect((await store.sandboxes.get(id))?.deleteOwed).toBeDefined();
		const left = (await store.snapshots.list()).map((snapshot) => snapshot.id);
		expect(left.filter((each) => /^snp_\d+$/.test(each))).toEqual(["snp_2"]);
		expect(dropped).not.toContain(`${STUB_HOST_ID}/snap_1`);

		failing.mockRestore();
		await tom.deleteSandbox(id);
		expect((await store.sandboxes.get(id))?.state).toBe("deleted");
		expect((await store.snapshots.list({ kind: "automatic" })).map((snapshot) => snapshot.id)).toEqual([]);
		expect(new Set(dropped.filter((ref) => ref.includes("snap_")))).toEqual(
			new Set(Array.from({ length: 9 }, (_, at) => `${STUB_HOST_ID}/snap_${at + 1}`)),
		);
		expect(most).toBe(4);
		// The saved one stands alone, and says of its bytes what the pause did.
		const saved = await store.snapshots.get("snp_saved");
		expect(saved).toMatchObject({ memory: true });
		expect(saved?.sandboxId).toBeUndefined();
	});

	it("deletes a sandbox whose snapshot is on a host that is away, and its bytes once the host is back", async () => {
		let clock = Date.UTC(2026, 0, 1);
		const store = createMemoryStore();
		const gone: string[] = [];
		let away = true;
		const backend: SandboxBackend = {
			...createStubBackend(),
			deleteSnapshot: async (ref) => {
				if (away && ref.startsWith("hst_before/")) throw new KantelError("unavailable", "Its host is away");
				gone.push(ref);
			},
		};
		const { api, tom } = setup(backend, { store, now: () => clock });
		const { id } = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.takeSnapshot(id);
		const [taken] = await store.snapshots.list({ sandboxId: id });
		if (taken === undefined) throw new Error("no snapshot");
		// Taken on the host it was on before it moved.
		await store.snapshots.put({ ...taken, id: "snp_before", ref: "hst_before/snap_1", hostId: "hst_before" });

		await tom.deleteSandbox(id);
		expect((await store.sandboxes.get(id))?.state).toBe("deleted");
		expect((await store.snapshots.list()).map((snapshot) => [snapshot.id, snapshot.state])).toEqual([
			["snp_before", "deleting"],
		]);
		expect(gone).not.toContain("hst_before/snap_1");

		away = false;
		clock += 60 * 60_000;
		await api.service.sweep();
		await api.service.idle();
		expect(gone).toContain("hst_before/snap_1");
		expect(await store.snapshots.list()).toEqual([]);
	});

	it("stops with a history snapshot and resumes with its files", async () => {
		const { tom } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		await tom.runCommand(sandbox.id, { command: "echo kept > keep.txt" });

		const stopped = await tom.stopSandbox(sandbox.id, { wait: true });
		expect(stopped.state).toBe("stopped");
		expect(stopped.stopsAt).toBeUndefined();
		const history = await tom.listSnapshots({ sandboxId: sandbox.id });
		expect(history.items).toHaveLength(1);
		expect(history.items[0]).toMatchObject({ kind: "automatic", trigger: "stop", sandboxId: sandbox.id });
		expect(stopped.latestSnapshotId).toBe(history.items[0]?.id);
		expect(stopped.latestSnapshotAt).toBe(history.items[0]?.createdAt);
		expect((await failure(tom.runCommand(sandbox.id, { command: "true" }))).code).toBe("conflict");
		expect((await tom.listSandboxes()).items.map((item) => item.id)).not.toContain(sandbox.id);
		expect((await tom.listSandboxes({ all: true })).items.map((item) => item.id)).toContain(sandbox.id);

		const resumed = await tom.resumeSandbox(sandbox.id, { wait: true });
		expect(resumed.state).toBe("running");
		expect((await tom.readFile(sandbox.id, { path: "keep.txt" })).content).toBe("kept\n");

		const events = await tom.listEvents({ sandboxId: sandbox.id });
		expect(events.items.map((event) => event.type)).toEqual([
			"sandbox.running",
			"sandbox.stopped",
			"sandbox.running",
			"sandbox.created",
		]);
	});

	it("keeps a stop's claim while its gateway is at it, however long its host takes", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			let clock = Date.UTC(2026, 0, 1);
			const store = createMemoryStore();
			const stub = createStubBackend();
			let release = () => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const slow: SandboxBackend = { ...stub, stop: (...args) => held.then(() => stub.stop(...args)) };
			const { api, tom } = setup(slow, { now: () => clock, store });
			const box = await tom.createSandbox({ autoStopMinutes: null, wait: true });
			await tom.stopSandbox(box.id, {});
			clock += 30 * 60_000;
			await vi.advanceTimersByTimeAsync(20_000);
			const other = setup(stub, { now: () => clock, store });
			await other.api.service.sweep();
			await other.api.service.idle();
			expect((await store.sandboxes.get(box.id))?.state).toBe("stopping");
			release();
			await api.service.idle();
			expect((await store.sandboxes.get(box.id))?.state).toBe("stopped");
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("gives a stop an older gateway left with no claim one, then makes it again", async () => {
		let clock = Date.UTC(2026, 0, 1);
		const store = createMemoryStore();
		const { api, tom } = setup(undefined, { now: () => clock, store });
		const box = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		await forged(store, box.id, (current) => ({ ...current, state: "stopping" }));
		expect(await api.service.runDuties()).toBe(clock + 5 * 60_000);
		clock += 5 * 60_000;
		await api.service.runDuties();
		await api.service.idle();
		expect((await store.sandboxes.get(box.id))?.state).toBe("stopped");
	});

	it("does not re-read the sandbox before stopping when no running commands needed reconciliation", async () => {
		const database = await nodeSqliteDatabase.open();
		try {
			await migrateComputeStore(database.driver);
			const queries: { readonly sql: string; readonly params: readonly SqlValue[] }[] = [];
			const driver: SqlDriver = {
				dialect: database.driver.dialect,
				async query(sql, params = []) {
					queries.push({ sql, params });
					return database.driver.query(sql, params);
				},
				batch: (statements) => {
					for (const each of statements) queries.push({ sql: each.sql, params: each.params ?? [] });
					return database.driver.batch(statements);
				},
				...(database.driver.batchQuery === undefined
					? {}
					: {
							batchQuery: (statements) => {
								for (const each of statements) queries.push({ sql: each.sql, params: each.params ?? [] });
								return database.driver.batchQuery!(statements);
							},
						}),
			};
			const store = createSqlComputeStore(driver);
			const { tom } = setup(undefined, { store });
			const box = await tom.createSandbox({ wait: true });
			// Warm auth.
			await tom.getSandbox(box.id);

			// Stop with 0 running commands: 1 `stillOurs()` read before backend.stop, not 2.
			queries.length = 0;
			const stopped = await tom.stopSandbox(box.id, { wait: true });
			expect(stopped.state).toBe("stopped");
			const sandboxGets = queries.filter(
				(q) =>
					q.sql.startsWith("SELECT data FROM compute_api_records WHERE kind = ? AND id = ?") &&
					q.params[0] === "sandboxes" &&
					q.params[1] === box.id,
			);
			// auth/sandboxFor (1) + transition (1) + single stillOurs (1) + final response (1) = 4 (was 5 with duplicate stillOurs).
			expect(sandboxGets.length, `sandbox gets during stop with 0 commands: ${sandboxGets.length}`).toBe(4);
		} finally {
			await database.close();
		}
	});
});

describe("a stop its host carried out", () => {
	/** A microVM with a snapshot from before, and a store that fails as `fails` says once its stop has been answered. */
	async function stopping(fails: "snapshot" | "answer" | "account" | "state", keepMemory = false) {
		let clock = Date.UTC(2026, 0, 1);
		const store = createMemoryStore();
		const stub = createStubBackend();
		const failing = { now: false };
		const down = (when: typeof fails) => {
			if (!failing.now || fails !== when) return;
			failing.now = false;
			throw new Error("the store is down");
		};
		const { putSnapshotOf } = store;
		vi.spyOn(store, "putSnapshotOf").mockImplementation(async (...args) => {
			down("snapshot");
			const written = await putSnapshotOf(...args);
			down("answer");
			return written;
		});
		const { get } = store.accounts;
		vi.spyOn(store.accounts, "get").mockImplementation(async (id) => {
			down("account");
			return get(id);
		});
		const { update } = store.sandboxes;
		vi.spyOn(store.sandboxes, "update").mockImplementation(async (...args) => {
			down("state");
			return update(...args);
		});
		const released: string[] = [];
		const taken: TakenSnapshot[] = [];
		const { api, tom } = setup(
			{
				...stub,
				stop: async (...args) => {
					// As a host does, asked to stop one it has stopped already.
					const answer = taken[0] ?? (await stub.stop(...args));
					failing.now = taken.length === 0;
					taken.push(answer);
					return answer;
				},
				deleteSnapshot: async (ref) => {
					released.push(ref);
					await stub.deleteSnapshot(ref);
				},
			},
			{ now: () => clock, store },
		);
		const { id } = await tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
		const earlier = await tom.takeSnapshot(id, {});
		const error = await tom.stopSandbox(id, { wait: true, keepMemory }).then(
			() => undefined,
			(thrown: unknown) => thrown,
		);
		return {
			api,
			tom,
			store,
			id,
			earlier,
			error,
			released,
			taken,
			record: () => store.sandboxes.get(id),
			later: () => {
				clock += 6 * 60_000;
			},
		};
	}

	it.each([
		["stop", false],
		["pause", true],
	] as const)("is recorded as it left it where a %s's snapshot can't be written", async (_what, pause) => {
		const { store, id, earlier, error, record, released, taken } = await stopping("snapshot", pause);
		const state = pause ? "paused" : "stopped";
		const why = "but the stop couldn't be finished: Kantel couldn't record the snapshot of its disk";
		expect(error).toMatchObject({
			code: "unavailable",
			message: `It is ${state}, its disk kept on its host, ${why}`,
		});
		const stopped = await record();
		expect(stopped).toMatchObject({ state, reason: `Its disk is kept on its host, ${why}` });
		// The one from before isn't its disk as it is; the one taken goes, as nothing names it.
		expect(stopped?.latestSnapshotId).toBeUndefined();
		expect(stopped?.pausedSnapshotId).toBeUndefined();
		expect((await store.snapshots.list({ sandboxId: id })).map((snapshot) => snapshot.id)).toEqual([earlier.id]);
		expect(released).toEqual(taken.map(({ ref }) => ref));
	});

	it("keeps its snapshot where whether its account is open can't be read", async () => {
		const { store, id, error, record, released } = await stopping("account");
		expect(error).toBeUndefined();
		const stopped = await record();
		expect(stopped).toMatchObject({ state: "stopped", reason: undefined });
		expect(await store.snapshots.get(stopped?.latestSnapshotId ?? "")).toMatchObject({ sandboxId: id, state: "ready" });
		expect(released).toEqual([]);
	});

	it("takes back no snapshot whose record was written, as another call may be using it", async () => {
		const { tom, store, id, earlier, record, released } = await stopping("answer");
		expect(await record()).toMatchObject({ state: "stopped", latestSnapshotId: undefined });
		const [written] = (await store.snapshots.list({ sandboxId: id })).filter((snapshot) => snapshot.id !== earlier.id);
		expect(released).toEqual([]);
		const made = await tom.createSandbox({ type: "microvm", from: written?.id ?? "", wait: true });
		expect(made.state).toBe("running");
	});

	it("is stopping still where its state can't be written, for the sweep to finish", async () => {
		const { api, earlier, record, later } = await stopping("state");
		expect((await record())?.state).toBe("stopping");
		later();
		await api.service.sweep();
		await api.service.idle();
		expect((await record())?.state).toBe("stopped");
		expect((await record())?.latestSnapshotId).not.toBe(earlier.id);
	});
});

describe("owed deletes", () => {
	it("records an owed delete when a host is unreachable, counts it in allocated, and finishes it on host reconnect (#967)", async () => {
		const store = createMemoryStore();
		const base = createStubBackend();
		let hostUp = true;
		let destroyCalls = 0;
		const backend: SandboxBackend = {
			...base,
			hostConnected: async () => hostUp,
			hostReached: async () => hostUp,
			destroy: async (sandboxId, opts) => {
				destroyCalls++;
				if (!hostUp) throw new KantelError("unavailable", "Host is not connected");
				await base.destroy(sandboxId, opts);
			},
		};
		const { tom, root, api } = setup(backend, { store });
		const sbx = await tom.createSandbox({ wait: true, name: "owed-delete" });
		const hostId = (await store.sandboxes.get(sbx.id))?.hostId ?? STUB_HOST_ID;

		// Host drops before DELETE arrives: delete fails with unavailable, marks deleteOwed, and keeps it counted in allocated.
		hostUp = false;
		await expect(tom.deleteSandbox(sbx.id)).rejects.toThrow(/not connected/);
		expect(destroyCalls).toBe(1);
		const errored = await store.sandboxes.get(sbx.id);
		expect(errored?.state).toBe("error");
		expect(errored?.deleteOwed).toBeDefined();

		const hostsBefore = await root.listHosts();
		const stubBefore = hostsBefore.items.find((h) => h.id === hostId);
		expect(stubBefore?.allocated.sandboxes).toBe(1);

		// Host reconnects: reportHostConnection triggers finishOwedDelete automatically without a second DELETE call.
		hostUp = true;
		await api.service.reportHostConnection(hostId, true);
		await api.service.idle();
		expect(destroyCalls).toBe(2);
		const gone = await store.sandboxes.get(sbx.id);
		expect(gone?.state).toBe("deleted");
		expect(gone?.deleteOwed).toBeUndefined();

		const hostsAfter = await root.listHosts();
		const stubAfter = hostsAfter.items.find((h) => h.id === hostId);
		expect(stubAfter?.allocated.sandboxes).toBe(0);
	});

	it("reclaims an owed delete abandoned in deleting after its lease expires, respects a live claim, and clears intent on recovery", async () => {
		const store = createMemoryStore();
		const base = createStubBackend();
		let destroyCalls = 0;
		const backend: SandboxBackend = {
			...base,
			destroy: async (sandboxId, opts) => {
				destroyCalls++;
				await base.destroy(sandboxId, opts);
			},
		};
		let clock = 1_700_000_000_000;
		const first = setup(backend, { store, now: () => clock });
		const sbx = await first.tom.createSandbox({ wait: true, name: "abandoned-delete" });
		const saved = await first.tom.saveSnapshot({ name: "kept-save", sandboxId: sbx.id });
		const autoSnap = await first.tom.takeSnapshot(sbx.id, {});
		const stored = await store.sandboxes.get(sbx.id);
		if (stored === undefined) throw new Error("missing sandbox");

		// Simulate a gateway/DO crash right after finishOwedDelete claimed `error` -> `deleting`.
		await store.sandboxes.put({
			...stored,
			state: "deleting",
			deleteOwed: { at: clock, previousState: "running", actor: stored.createdBy, claimedAt: clock },
		});

		// Fresh service over the same store: while the claim lease is still live, sweep must NOT steal it.
		const restarted = setup(backend, { store, now: () => clock });
		await restarted.api.service.sweep();
		await restarted.api.service.idle();
		expect(destroyCalls).toBe(0);
		expect((await store.sandboxes.get(sbx.id))?.state).toBe("deleting");

		// Once the lease expires (past STOP_LEASE_MS), sweep reclaims it, deletes VM + auto snapshot, keeps saved snapshot.
		clock += 10 * 60_000;
		await restarted.api.service.sweep();
		await restarted.api.service.idle();
		expect(destroyCalls).toBe(1);
		const gone = await store.sandboxes.get(sbx.id);
		expect(gone?.state).toBe("deleted");
		expect(gone?.deleteOwed).toBeUndefined();
		expect(await store.snapshots.get(autoSnap.id)).toBeUndefined();
		expect((await store.snapshots.get(saved.id))?.sandboxId).toBeUndefined();

		// Explicit recovery from `error` clears an old deleteOwed marker so a later sweep does not delete it.
		const sbx2 = await restarted.tom.createSandbox({ wait: true, name: "recovered-not-deleted" });
		const stored2 = await store.sandboxes.get(sbx2.id);
		if (stored2 === undefined) throw new Error("missing sandbox 2");
		await store.sandboxes.put({
			...stored2,
			state: "error",
			deleteOwed: { at: clock, previousState: "running", actor: stored2.createdBy },
		});
		await restarted.tom.recoverSandbox(sbx2.id);
		await restarted.api.service.idle();
		expect((await store.sandboxes.get(sbx2.id))?.state).toBe("running");
		expect((await store.sandboxes.get(sbx2.id))?.deleteOwed).toBeUndefined();
		await restarted.api.service.sweep();
		await restarted.api.service.idle();
		expect((await store.sandboxes.get(sbx2.id))?.state).toBe("running");
	});
});

describe("a delete whose gateway was held up past its claim", () => {
	/** Two gateways over one store and one backend: the first held where `at` says as it deletes, the second at it since. */
	async function takenOver(at: "commands" | "destroyed") {
		let clock = Date.UTC(2026, 0, 1);
		const store = createMemoryStore();
		const stub = createStubBackend();
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached = () => {};
		const reaching = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const hold = () => {
			reached();
			return held;
		};
		const destroys: string[] = [];
		const first = setup(
			{
				...stub,
				keptCommands: keptCommands({
					result: async () => {
						if (at === "commands") await hold();
						return { running: true, stdout: "", stderr: "" };
					},
				}),
				destroy: async () => {
					destroys.push("first");
					if (at === "destroyed") await hold();
				},
			},
			{ now: () => clock, store },
		);
		const { id } = await first.tom.createSandbox({ autoStopMinutes: null, wait: true });
		await store.commands.put({
			id: "cmd_running",
			sandboxId: id,
			accountId: (await store.sandboxes.get(id))?.accountId ?? "",
			command: "./serve",
			state: "running",
			stdout: "",
			stderr: "",
			truncated: false,
			startedAt: clock,
			detached: true,
		});
		const deleting = first.tom.deleteSandbox(id).then(
			(sandbox) => sandbox.state,
			(error: { readonly code?: string }) => error.code,
		);
		await reaching;
		clock += 10 * 60_000;
		let answer = async () => {
			destroys.push("second");
			throw new KantelError("unavailable", "its host isn't connected");
		};
		const second = setup(
			{
				...stub,
				keptCommands: keptCommands({
					result: async () => ({ running: true, stdout: "", stderr: "" }),
				}),
				destroy: () => answer(),
			},
			{ now: () => clock, store },
		);
		return {
			second,
			id,
			destroys,
			deleting,
			release: () => release(),
			answers: (next: typeof answer) => {
				answer = next;
			},
			state: async () => (await store.sandboxes.get(id))?.state,
		};
	}

	it("leaves the sandbox running where the delete failed since and it was recovered", async () => {
		const { second, id, destroys, deleting, release, state } = await takenOver("commands");
		await second.api.service.sweep();
		await second.api.service.idle();
		expect(await state()).toBe("error");
		await second.tom.recoverSandbox(id);
		await second.api.service.idle();
		expect(await state()).toBe("running");
		release();
		expect(await deleting).toBe("conflict");
		expect(destroys).toEqual(["second"]);
		expect(await state()).toBe("running");
	});

	it("leaves what is recorded of it to the gateway deleting it now", async () => {
		const { second, deleting, release, answers, state } = await takenOver("destroyed");
		let fail = () => {};
		answers(
			() =>
				new Promise((_resolve, reject) => {
					fail = () => reject(new KantelError("unavailable", "its host isn't connected"));
				}),
		);
		await second.api.service.sweep();
		release();
		expect(await deleting).toBe("deleting");
		expect(await state()).toBe("deleting");
		fail();
		await second.api.service.idle();
		expect(await state()).toBe("error");
	});
});
