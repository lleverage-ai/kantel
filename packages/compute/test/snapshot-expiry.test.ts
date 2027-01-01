/** Expiry of automatic snapshots, on one gateway and across several. */
import { createKantelClient, type KantelApiError } from "@kantel/api/sdk";
import { AUTOMATIC_SNAPSHOT_TTL_MS, KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { RETIRE_LEASE_MS, SNAPSHOT_EXPIRY_EVERY_MS } from "../src/snapshots/snapshot-bytes.ts";
import { EXPIRED_SNAPSHOTS_PAGE } from "../src/snapshots/snapshot-expiry.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { BASE_URL, failure, opened, PEOPLE } from "./service-fixture.ts";
import { withoutKeep } from "./snapshot-fixture.ts";

describe("snapshot expiry", () => {
	/**
	 * A gateway on a clock, whose backend records the bytes it deletes. `oldHost`: no `snapshot.keep`, so a save shares
	 * its source's bytes. `failDeletes`: a delete fails, as with its host away.
	 */
	function expiring(options: { oldHost?: boolean; store?: ReturnType<typeof createMemoryStore> } = {}) {
		const store = options.store ?? createMemoryStore();
		const stub = createStubBackend();
		const released: string[] = [];
		const failing = { deletes: false };
		const backend: { -readonly [part in keyof SandboxBackend]: SandboxBackend[part] } = {
			...(options.oldHost === true ? withoutKeep(stub) : stub),
			deleteSnapshot: async (ref) => {
				if (failing.deletes) throw new KantelError("unavailable", "The host is away");
				released.push(ref);
				await stub.deleteSnapshot(ref);
			},
		};
		const clock = { at: Date.UTC(2026, 0, 1) };
		const api = createComputeApi({
			backend,
			store,
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
			now: () => clock.at,
			snapshotExpiry: true,
			snapshotExpiryDelayMs: 0,
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const sweep = async () => {
			await api.service.sweep();
			await api.service.idle();
		};
		/** Past the automatic snapshots' time, and the next expiry pass's. */
		const expire = async () => {
			clock.at += AUTOMATIC_SNAPSHOT_TTL_MS + SNAPSHOT_EXPIRY_EVERY_MS;
			await sweep();
		};
		const refOf = async (id: string) => (await store.snapshots.get(id))?.ref;
		return { backend, store, api, tom, clock, sweep, expire, released, failing, refOf };
	}

	it("deletes automatic snapshots past their time, keeping a sandbox's newest, a save's copy and shared bytes", async () => {
		const { store, tom, clock, sweep, released, refOf } = expiring();
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const savedFrom = await tom.takeSnapshot(running.id, {});
		const own = await tom.takeSnapshot(running.id, {});
		const legacy = await tom.takeSnapshot(running.id, {});
		const newest = await tom.takeSnapshot(running.id, {});
		// A save keeps a copy of its own (snapshot.keep): its source's expiry doesn't touch it.
		const saved = await tom.saveSnapshot({ name: "kept", sandboxId: running.id, snapshotId: savedFrom.id });
		expect(await refOf(saved.id)).not.toBe(await refOf(savedFrom.id));
		// A save from before its host kept copies shares its source's ref: expiry leaves that source be.
		const legacyRef = await refOf(legacy.id);
		const sharing = await tom.saveSnapshot({ name: "legacy", sandboxId: running.id, snapshotId: legacy.id });
		await store.snapshots.update(sharing.id, (current) => ({ ...current, ref: legacyRef }));
		const stopped = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		await tom.stopSandbox(stopped.id, { wait: true });
		const resumesFrom = (await tom.getSandbox(stopped.id)).latestSnapshotId;
		if (resumesFrom === undefined) throw new Error("the stop took no snapshot");
		const [fromRef, ownRef] = [await refOf(savedFrom.id), await refOf(own.id)];

		// Within its time, nothing goes.
		clock.at += AUTOMATIC_SNAPSHOT_TTL_MS - 60_000;
		await sweep();
		expect(await store.snapshots.get(own.id)).toBeDefined();

		clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
		await sweep();
		expect(await store.snapshots.get(own.id)).toBeUndefined();
		expect(released).toContain(ownRef);
		expect(await store.snapshots.get(savedFrom.id)).toBeUndefined();
		expect(released).toContain(fromRef);
		expect((await tom.getSnapshot(saved.id)).id).toBe(saved.id);
		// The shared one stays, record and bytes.
		expect((await store.snapshots.get(legacy.id))?.state).toBe("ready");
		expect(released).not.toContain(legacyRef);
		// The running sandbox's newest, and the one the stopped sandbox resumes from, stay.
		expect(await store.snapshots.get(newest.id)).toBeDefined();
		expect(await store.snapshots.get(resumesFrom)).toBeDefined();
		expect((await tom.resumeSandbox(stopped.id, { wait: true })).state).toBe("running");
		// A save is never expired.
		clock.at += 30 * 24 * 3_600_000;
		await sweep();
		expect(await store.snapshots.get(saved.id)).toBeDefined();
	});

	it("rolls an adoption back when its check of the snapshot can't be read", async () => {
		const base = createMemoryStore();
		let armed = false;
		let failReads = false;
		const store = {
			...base,
			snapshots: {
				...base.snapshots,
				get: async (id: string) => {
					if (failReads) throw new KantelError("unavailable", "An injected failure");
					return base.snapshots.get(id);
				},
			},
			// Once the fork is stored, the check of its snapshot fails.
			insertSandboxesWithinLimit: async (...args: Parameters<typeof base.insertSandboxesWithinLimit>) => {
				const inserted = await base.insertSandboxesWithinLimit(...args);
				if (armed) failReads = true;
				return inserted;
			},
		} as ReturnType<typeof createMemoryStore>;
		const { tom } = expiring({ store });
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const snapshot = await tom.takeSnapshot(running.id, {});
		const before = (await base.sandboxes.list()).length;
		armed = true;
		const refused = await failure(tom.forkSandbox(running.id, { snapshotId: snapshot.id }));
		armed = false;
		failReads = false;
		expect(refused.code).toBe("conflict");
		expect((await base.sandboxes.list()).length).toBe(before);
	});

	it("settles only the mark whose dependents it read, not one made again by the same process meanwhile", async () => {
		const base = createMemoryStore();
		let target: string | undefined;
		let remarks = 0;
		const store = {
			...base,
			// As what depends on it is read, the mark is put back and made again (another token).
			snapshotDependents: async (...asked: Parameters<typeof base.snapshotDependents>) => {
				const read = await base.snapshotDependents(...asked);
				if (target !== undefined && (await base.snapshots.get(target))?.state === "deleting") {
					remarks += 1;
					const token = `ret_again_${remarks}`;
					await base.snapshots.update(target, (current) =>
						current.retiring === undefined ? undefined : { ...current, retiring: { ...current.retiring, token } },
					);
				}
				return read;
			},
		} as ReturnType<typeof createMemoryStore>;
		const { tom, expire, released, refOf } = expiring({ store });
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const old = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		const ref = await refOf(old.id);
		target = old.id;
		await expire();
		target = undefined;
		expect(remarks).toBe(1);
		expect(released).not.toContain(ref);
		expect((await base.snapshots.get(old.id))?.retiring?.settling).not.toBe(true);
	});

	it("expires nothing with expiry off, and nothing before its start delay once it is on", async () => {
		for (const [on, delay] of [
			[false, 0],
			[true, 60 * 60_000],
		] as const) {
			const store = createMemoryStore();
			const clock = { at: Date.UTC(2026, 0, 1) };
			const api = createComputeApi({
				backend: createStubBackend(),
				store,
				authenticatePerson: async (request) =>
					request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
				now: () => clock.at,
				snapshotExpiry: on,
				snapshotExpiryDelayMs: delay,
			});
			opened.push(api);
			const tom = createKantelClient({
				baseUrl: BASE_URL,
				token: "tom-token",
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
			const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
			const old = await tom.takeSnapshot(running.id, {});
			await tom.takeSnapshot(running.id, {});
			await store.snapshots.update(old.id, (current) => ({ ...current, expiresAt: clock.at - 1 }));
			const sweep = async (by: number) => {
				clock.at += by;
				await api.service.sweep();
				await api.service.idle();
			};
			if (on) {
				// Within the delay: kept, though what was deleted before goes; past it: expired.
				const deleted = await tom.takeSnapshot(running.id, {});
				await store.snapshots.update(deleted.id, (current) => ({
					...current,
					state: "deleting",
					retiring: { by: "gateway-gone", at: 0, settling: true },
				}));
				await sweep(delay - 1);
				expect(await store.snapshots.get(deleted.id)).toBeUndefined();
				expect((await store.snapshots.get(old.id))?.state).toBe("ready");
				await sweep(2);
				expect(await store.snapshots.get(old.id)).toBeUndefined();
			} else {
				await sweep(SNAPSHOT_EXPIRY_EVERY_MS);
				await sweep(365 * 24 * 3_600_000);
				expect((await store.snapshots.get(old.id))?.state).toBe("ready");
			}
		}
	});

	it("leaves the source of an older gateway's create alone while expiry waits out its start delay", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		const clock = { at: Date.UTC(2026, 0, 1) };
		const delay = SNAPSHOT_EXPIRY_EVERY_MS * 3;
		const api = createComputeApi({
			backend: stub,
			store,
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
			now: () => clock.at,
			snapshotExpiry: true,
			snapshotExpiryDelayMs: delay,
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		// Taken long ago (already past its expiry), as by the gateway this one replaced.
		const old = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		await store.snapshots.update(old.id, (current) => ({ ...current, expiresAt: clock.at - 1 }));
		// An older gateway's fork, which doesn't adopt: it has read the snapshot ready, and is held before it stores
		// its sandbox. This gateway sweeps meanwhile, within its start delay.
		const read = await store.snapshots.get(old.id);
		expect(read?.state).toBe("ready");
		for (let pass = 0; pass < 2; pass += 1) {
			clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
			await api.service.sweep();
			await api.service.idle();
		}
		expect((await store.snapshots.get(old.id))?.state).toBe("ready");
		// The older gateway stores its fork, never placed yet, made from it.
		const [made] = (await tom.forkSandbox(running.id, { snapshotId: old.id, wait: true })).items;
		if (made === undefined) throw new Error("no fork");
		await store.sandboxes.update(made.id, (current) => ({
			...current,
			hostId: undefined,
			latestSnapshotId: undefined,
		}));
		// Past the delay, expiry sees what depends on it, and keeps it.
		clock.at += delay;
		await api.service.sweep();
		await api.service.idle();
		expect((await store.snapshots.get(old.id))?.state).toBe("ready");
	});

	it("expires nothing on a host that can't keep copies, which prunes its own", async () => {
		const { store, tom, expire, released } = expiring({ oldHost: true });
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const old = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		await expire();
		expect((await store.snapshots.get(old.id))?.state).toBe("ready");
		expect(released).toEqual([]);
	});

	it.each([
		{ taken: "one that keeps copies", oldHost: false, gone: true },
		{ taken: "one that can't", oldHost: true, gone: false },
	])("goes by the host a snapshot was taken on, not its sandbox's since: $taken", async ({ oldHost, gone }) => {
		const { backend, store, tom, expire, released } = expiring({ oldHost });
		// The other host is the other kind.
		const { capabilities } = backend;
		const features = (await createStubBackend().capabilities()).hosts[0]?.features;
		backend.capabilities = async () => {
			const known = await capabilities();
			const other = known.hosts.map((host) => ({ ...host, id: "host_other", features: oldHost ? features : [] }));
			return { ...known, hosts: [...known.hosts, ...other] };
		};
		const { id: sandboxId } = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const { id } = await tom.takeSnapshot(sandboxId, {});
		await tom.takeSnapshot(sandboxId, {});
		// Named by its ID alone, as a host that syncs snapshots names one taken by hand.
		await store.snapshots.update(id, (current) => ({ ...current, ref: "ks_one", hostId: STUB_HOST_ID }));
		await store.sandboxes.update(sandboxId, (current) => ({ ...current, hostId: "host_other" }));
		await expire();
		expect((await store.snapshots.get(id))?.state).toBe(gone ? undefined : "ready");
		expect(released.includes(`${STUB_HOST_ID}/ks_one`)).toBe(gone);
	});

	it("keeps the snapshot a sandbox is made from only until it is placed", async () => {
		const { store, tom, expire } = expiring();
		const source = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const history = await tom.takeSnapshot(source.id, {});
		await tom.takeSnapshot(source.id, {});
		// A fork of history: placed, with snapshots of its own once it stops.
		const [fork] = (await tom.forkSandbox(source.id, { snapshotId: history.id, wait: true })).items;
		if (fork === undefined) throw new Error("no fork");
		expect((await store.sandboxes.get(fork.id))?.source?.snapshotId).toBe(history.id);
		await expire();
		expect(await store.snapshots.get(history.id)).toBeUndefined();
	});

	it("keeps a snapshot whose bytes its host couldn't delete, hidden, and deletes them on a later sweep", async () => {
		const { store, tom, expire, sweep, clock, released, failing, refOf } = expiring();
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const old = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		const ref = await refOf(old.id);
		failing.deletes = true;
		await expire();
		// Gone to every read, its record kept with its ref for the retry.
		expect((await store.snapshots.get(old.id))?.state).toBe("deleting");
		expect((await failure(tom.getSnapshot(old.id))).code).toBe("not_found");
		expect((await tom.listSnapshots({ sandboxId: running.id })).items.map((item) => item.id)).not.toContain(old.id);
		failing.deletes = false;
		clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
		await sweep();
		expect(await store.snapshots.get(old.id)).toBeUndefined();
		expect(released).toContain(ref);
	});

	for (const when of ["before", "after"] as const) {
		it(`refuses a fork from a snapshot expiry marked, stored ${when} expiry reads the sandboxes`, async () => {
			const base = createMemoryStore();
			let hook: (() => Promise<unknown>) | undefined;
			const sandboxes = base.sandboxes;
			const store = {
				...base,
				// Expiry's read of what depends on its marked snapshots: the fork lands just before or just after it.
				snapshotDependents: async (...asked: Parameters<typeof base.snapshotDependents>) => {
					const marked = asked[0].some((each) => (each as { readonly state?: string }).state === "deleting");
					const run = marked ? hook : undefined;
					if (run !== undefined) hook = undefined;
					if (run !== undefined && when === "before") await run();
					const read = await base.snapshotDependents(...asked);
					if (run !== undefined && when === "after") await run();
					return read;
				},
			} as ReturnType<typeof createMemoryStore>;
			const { tom, expire, released, refOf } = expiring({ store });
			const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
			const old = await tom.takeSnapshot(running.id, {});
			await tom.takeSnapshot(running.id, {});
			const ref = await refOf(old.id);
			const before = (await sandboxes.list()).length;
			let refused: KantelApiError | undefined;
			hook = async () => {
				refused = await failure(tom.forkSandbox(running.id, { snapshotId: old.id }));
			};
			await expire();
			// The fork saw the mark and let its record go; the snapshot, which nothing then depends on, is deleted.
			expect(refused?.code).toBe("conflict");
			expect((await sandboxes.list()).length).toBe(before);
			expect(await base.snapshots.get(old.id)).toBeUndefined();
			expect(released).toContain(ref);
		});
	}

	it("keeps the snapshot a never-placed fork is to be made from, marked and put back", async () => {
		const { tom, expire, store } = expiring();
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const old = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		// A fork whose create failed: never placed, it is to be made from the snapshot (`latestRef`).
		const [stored] = (await tom.forkSandbox(running.id, { snapshotId: old.id, wait: true })).items;
		if (stored === undefined) throw new Error("no fork");
		await store.sandboxes.update(stored.id, (current) => ({
			...current,
			hostId: undefined,
			latestSnapshotId: undefined,
		}));
		await expire();
		expect((await store.snapshots.get(old.id))?.state).toBe("ready");
	});

	it("never hides one a stopped sandbox starts from", async () => {
		const base = createMemoryStore();
		const marked: string[] = [];
		const store = {
			...base,
			snapshots: {
				...base.snapshots,
				update: async (...[id, ...change]: Parameters<typeof base.snapshots.update>) => {
					const written = await base.snapshots.update(id, ...change);
					if (written?.state === "deleting") marked.push(id);
					return written;
				},
			},
		} as ReturnType<typeof createMemoryStore>;
		const { tom, expire } = expiring({ store });
		const stopped = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const old = await tom.takeSnapshot(stopped.id, {});
		await tom.stopSandbox(stopped.id, { wait: true });
		await expire();
		expect(new Set(marked)).toEqual(new Set([old.id]));
		expect((await tom.resumeSandbox(stopped.id, { wait: true })).state).toBe("running");
	});

	it("puts back what is needed before it waits for any bytes, and one slow to go holds up no other", async () => {
		const { backend, api, store, tom, clock, refOf } = expiring();
		const stopped = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		await tom.stopSandbox(stopped.id, { wait: true });
		const needed = (await tom.getSandbox(stopped.id)).latestSnapshotId ?? "";
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const [slow, next] = [await tom.takeSnapshot(running.id, {}), await tom.takeSnapshot(running.id, {})];
		const slowRef = await refOf(slow.id);
		// A gateway went: two deletes under way, and the mark of one that a sandbox has come to need.
		const left = { by: "gateway-gone", token: "ret_gone", at: 0 };
		for (const [id, settling] of [[slow.id, true] as const, [next.id, true] as const, [needed, false] as const]) {
			await store.snapshots.update(id, (current) => ({
				...current,
				state: "deleting",
				retiring: { ...left, ...(settling ? { settling } : {}) },
			}));
		}
		let answer = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const { deleteSnapshot } = backend;
		const asked: string[] = [];
		backend.deleteSnapshot = async (ref) => {
			asked.push((await store.snapshots.get(needed))?.state ?? "gone");
			if (ref === slowRef) await answered;
			return deleteSnapshot(ref);
		};
		clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
		await api.service.sweep();
		await expect.poll(() => store.snapshots.get(next.id)).toBeUndefined();
		expect((await store.snapshots.get(slow.id))?.state).toBe("deleting");
		expect(asked).toEqual(["ready", "ready"]);
		answer();
		await api.service.idle();
		expect(await store.snapshots.get(slow.id)).toBeUndefined();
	});

	it.each([
		{ fails: "once", times: 1, state: undefined, said: 0 },
		{ fails: "however often", times: Number.POSITIVE_INFINITY, state: "ready", said: 1 },
	])(
		"when the read of what depends on those marked fails $fails, leaves none hidden",
		async ({ times, state, said }) => {
			const base = createMemoryStore();
			let failures = 0;
			const store = {
				...base,
				snapshotDependents: async (...asked: Parameters<typeof base.snapshotDependents>) => {
					const marked = asked[0].some((each) => (each as { readonly state?: string }).state === "deleting");
					if (marked && failures < times) {
						failures++;
						throw new KantelError("unavailable", "An injected failure");
					}
					return base.snapshotDependents(...asked);
				},
			} as ReturnType<typeof createMemoryStore>;
			const { tom, expire } = expiring({ store });
			const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
			const old = await tom.takeSnapshot(running.id, {});
			await tom.takeSnapshot(running.id, {});
			const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
			await expire();
			const lines = logged.mock.calls.map(([line]) => String(line));
			logged.mockRestore();
			expect(failures).toBeGreaterThan(0);
			expect((await store.snapshots.get(old.id))?.state).toBe(state);
			expect(lines.filter((line) => line.includes("what depends on expired snapshots"))).toHaveLength(said);
		},
	);
});

describe("snapshot expiry across gateways", () => {
	/** Two gateways on one store, one backend and one clock, as replicas are; the backend records what it deletes. */
	function replicas(options: { store?: ReturnType<typeof createMemoryStore> } = {}) {
		const store = options.store ?? createMemoryStore();
		const stub = createStubBackend();
		const released: string[] = [];
		const backend: SandboxBackend = {
			...stub,
			deleteSnapshot: async (ref) => {
				released.push(ref);
				await stub.deleteSnapshot(ref);
			},
		};
		const clock = { at: Date.UTC(2026, 0, 1) };
		const gateway = () => {
			const api = createComputeApi({
				backend,
				store,
				authenticatePerson: async (request) =>
					request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
				now: () => clock.at,
				snapshotExpiry: true,
				snapshotExpiryDelayMs: 0,
			});
			opened.push(api);
			return api;
		};
		const [a, b] = [gateway(), gateway()];
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				a.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const sweep = async (api: ComputeApi) => {
			await api.service.sweep();
			await api.service.idle();
		};
		return { store, released, clock, a, b, tom, sweep };
	}

	it("keeps the source of a never-placed sandbox whose delete is under way, which may fail back to error", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		let hook: (() => Promise<void>) | undefined;
		let failing: string | undefined;
		const backend: SandboxBackend = {
			...stub,
			destroy: async (sandboxId) => {
				if (sandboxId === failing) {
					const run = hook;
					hook = undefined;
					if (run !== undefined) await run();
					throw new KantelError("unavailable", "The host is away");
				}
				await stub.destroy(sandboxId);
			},
		};
		const clock = { at: Date.UTC(2026, 0, 1) };
		const gateway = () => {
			const api = createComputeApi({
				backend,
				store,
				authenticatePerson: async (request) =>
					request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
				now: () => clock.at,
				snapshotExpiry: true,
				snapshotExpiryDelayMs: 0,
			});
			opened.push(api);
			return api;
		};
		const [a, b] = [gateway(), gateway()];
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				a.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const source = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		// A fork whose create failed: never placed, it is to be made from the snapshot.
		const [fork] = (await tom.forkSandbox(running.id, { snapshotId: source.id, wait: true })).items;
		if (fork === undefined) throw new Error("no fork");
		await store.sandboxes.update(fork.id, (current) => ({
			...current,
			state: "error",
			hostId: undefined,
			latestSnapshotId: undefined,
		}));
		await store.snapshots.update(source.id, (current) => ({ ...current, expiresAt: clock.at - 1 }));
		// Its delete is under way (deleting) when the other gateway expires snapshots; then its destroy fails.
		failing = fork.id;
		clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
		hook = async () => {
			expect((await store.sandboxes.get(fork.id))?.state).toBe("deleting");
			await b.service.sweep();
			await b.service.idle();
		};
		await tom.deleteSandbox(fork.id).catch(() => undefined);
		await a.service.idle();
		expect(hook).toBeUndefined();
		expect((await store.sandboxes.get(fork.id))?.state).toBe("error");
		expect((await store.snapshots.get(source.id))?.state).toBe("ready");
	});

	it("leaves another gateway's mark alone, and expires what it puts back on a later pass", async () => {
		const { store, released, clock, b, tom, sweep } = replicas();
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const old = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		const ref = (await store.snapshots.get(old.id))?.ref;
		// Gateway A has marked it, and is checking what depends on it: B's sweep finds it deleting, not B's to settle.
		await store.snapshots.update(old.id, (current) => ({
			...current,
			state: "deleting",
			retiring: { by: "gateway-a", at: clock.at },
		}));
		await sweep(b);
		expect((await store.snapshots.get(old.id))?.state).toBe("deleting");
		expect(released).not.toContain(ref);
		// A puts it back (something depended on it then); B expires it on a later pass.
		await store.snapshots.update(old.id, ({ retiring: _, ...current }) => ({ ...current, state: "ready" }));
		clock.at += AUTOMATIC_SNAPSHOT_TTL_MS + SNAPSHOT_EXPIRY_EVERY_MS;
		await sweep(b);
		expect(await store.snapshots.get(old.id)).toBeUndefined();
		expect(released).toContain(ref);
	});

	it("takes over a mark whose gateway went past its lease, checking what depends on it again", async () => {
		const { store, released, clock, b, tom, sweep } = replicas();
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const kept = await tom.takeSnapshot(running.id, {});
		const gone = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		const [keptRef, goneRef] = [(await store.snapshots.get(kept.id))?.ref, (await store.snapshots.get(gone.id))?.ref];
		// A never-placed fork is to be made from one of them.
		const [fork] = (await tom.forkSandbox(running.id, { snapshotId: kept.id, wait: true })).items;
		if (fork === undefined) throw new Error("no fork");
		await store.sandboxes.update(fork.id, (current) => ({
			...current,
			hostId: undefined,
			latestSnapshotId: undefined,
		}));
		// Both marked by a gateway that then died.
		for (const id of [kept.id, gone.id]) {
			await store.snapshots.update(id, (current) => ({
				...current,
				state: "deleting",
				retiring: { by: "gateway-gone", at: clock.at },
			}));
		}
		// Within the lease, B leaves them be.
		clock.at += RETIRE_LEASE_MS / 2;
		await sweep(b);
		expect((await store.snapshots.get(gone.id))?.state).toBe("deleting");
		clock.at += RETIRE_LEASE_MS;
		await sweep(b);
		expect((await store.snapshots.get(kept.id))?.state).toBe("ready");
		expect(released).not.toContain(keptRef);
		expect(await store.snapshots.get(gone.id)).toBeUndefined();
		expect(released).toContain(goneRef);
	});

	it("deletes an expired snapshot once when both gateways sweep at once, and keeps one something depends on", async () => {
		const { store, released, clock, a, b, tom, sweep } = replicas();
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const gone = await tom.takeSnapshot(running.id, {});
		const kept = await tom.takeSnapshot(running.id, {});
		await tom.takeSnapshot(running.id, {});
		const [fork] = (await tom.forkSandbox(running.id, { snapshotId: kept.id, wait: true })).items;
		if (fork === undefined) throw new Error("no fork");
		await store.sandboxes.update(fork.id, (current) => ({
			...current,
			hostId: undefined,
			latestSnapshotId: undefined,
		}));
		const goneRef = (await store.snapshots.get(gone.id))?.ref;
		clock.at += AUTOMATIC_SNAPSHOT_TTL_MS + SNAPSHOT_EXPIRY_EVERY_MS;
		await Promise.all([sweep(a), sweep(b)]);
		expect(await store.snapshots.get(gone.id)).toBeUndefined();
		expect(released.filter((ref) => ref === goneRef)).toHaveLength(1);
		expect((await store.snapshots.get(kept.id))?.state).toBe("ready");
	});

	it("has one gateway go over all that is due, a page at a time, past those depended on, and over those again", async () => {
		const base = createMemoryStore();
		let listCalls = 0;
		const wrapped = {
			...base,
			listExpiredAutomaticSnapshots: async (...args: Parameters<typeof base.listExpiredAutomaticSnapshots>) => {
				listCalls += 1;
				return base.listExpiredAutomaticSnapshots(...args);
			},
		};
		const { store, clock, a, b, tom, sweep } = replicas({ store: wrapped });
		const running = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const proto = await store.sandboxes.get(running.id);
		if (proto === undefined) throw new Error("no sandbox");
		// First EXPIRED_SNAPSHOTS_PAGE + 10 expired snapshots are depended on; the next 15 are expirable.
		const depended = EXPIRED_SNAPSHOTS_PAGE + 10;
		const total = depended + 15;
		for (let i = 0; i < total; i += 1) {
			const snapId = `snap_page_${String(i).padStart(3, "0")}`;
			await store.snapshots.put({
				id: snapId,
				accountId: proto.accountId,
				sandboxId: i < depended ? `sbx_hold_${i}` : `sbx_old_${i}`,
				sandboxType: "microvm",
				kind: "automatic",
				state: "ready",
				memory: false,
				sizeBytes: 1024,
				createdAt: clock.at - AUTOMATIC_SNAPSHOT_TTL_MS - 1_000,
				expiresAt: clock.at - 1_000,
				ref: `${STUB_HOST_ID}/${snapId}`,
				hostId: STUB_HOST_ID,
			});
			if (i < depended) {
				await store.sandboxes.put({
					...proto,
					id: `sbx_hold_${i}`,
					state: "stopped",
					latestSnapshotId: snapId,
				});
			}
		}

		const held = async () =>
			(await store.snapshots.list({ state: "ready" })).filter(({ id }) => id.startsWith("snap_page_")).length;
		// Both sweep at once, and one goes over both pages.
		clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
		listCalls = 0;
		await Promise.all([sweep(a), sweep(b)]);
		expect(listCalls).toBe(2);
		expect(await held()).toBe(depended);

		// One nothing depends on any more goes with the next pass, though it was passed over.
		await store.sandboxes.update("sbx_hold_0", (latest) => ({ ...latest, state: "deleted" }));
		clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
		await Promise.all([sweep(a), sweep(b)]);
		expect(await store.snapshots.get("snap_page_000")).toBeUndefined();
		expect(await held()).toBe(depended - 1);
	});
});
