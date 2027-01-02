/** Hosts revoked while sandboxes run or are being made there. */
import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { HOST_REVOKED_REASON } from "../src/error-causes.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { failure, going, setup } from "./service-fixture.ts";
import { policyUpdates, whole } from "./whole.ts";

describe("hosts", () => {
	it("says a revoked host's sandboxes can't be reached, and lets them be deleted", async () => {
		const { tom, root } = setup();
		const running = await tom.createSandbox({ wait: true });
		const stopped = await tom.createSandbox({ wait: true });
		await tom.stopSandbox(stopped.id, { wait: true });
		await root.revokeHost(STUB_HOST_ID);
		for (const id of [running.id, stopped.id]) {
			const after = await tom.getSandbox(id);
			expect(after).toMatchObject({ state: "error", reason: HOST_REVOKED_REASON });
		}
		const deleted = await tom.deleteSandbox(running.id);
		expect(deleted.state).toBe("deleted");
	});

	it("says a revoked host's sandboxes can only be deleted, whatever is tried with one, and one in error already", async () => {
		const store = createMemoryStore();
		const { tom, root } = setup(
			{
				...createStubBackend(),
				stop: () => Promise.reject(new KantelError("unavailable", "The host isn't connected")),
			},
			{ store },
		);
		const [ran, failed, old] = [
			await tom.createSandbox({ wait: true }),
			await tom.createSandbox({ wait: true }),
			await tom.createSandbox({ wait: true }),
		];
		await failure(tom.stopSandbox(failed.id, { wait: true }));
		expect(await tom.getSandbox(failed.id)).toMatchObject({ state: "error", nextStep: "resume" });
		await root.revokeHost(STUB_HOST_ID);
		// As a gateway from before causes were stored leaves it.
		await store.sandboxes.update(old.id, ({ errorCause: _, ...current }) => current);
		for (const { id } of [ran, failed, old]) {
			expect(await tom.getSandbox(id)).toMatchObject({ reason: HOST_REVOKED_REASON, nextStep: "delete" });
			await failure(tom.resumeSandbox(id, { wait: true }));
			await failure(tom.stopSandbox(id, { wait: true }));
			expect(await tom.getSandbox(id)).toMatchObject({
				state: "error",
				reason: HOST_REVOKED_REASON,
				nextStep: "delete",
			});
			expect((await tom.deleteSandbox(id)).state).toBe("deleted");
		}
	});

	it("doesn't run a first create on a host revoked while the host made it", async () => {
		const stub = createStubBackend();
		let revokeMeanwhile: (() => Promise<unknown>) | undefined;
		const { tom, root } = setup({
			...stub,
			// Where it is placed while it boots, as a host backend records it before asking the host.
			scheduler: whole({ placedOn: async () => STUB_HOST_ID }),
			// The host makes it, and before its record names the host, the host is revoked and its sandboxes scanned.
			async create(spec) {
				const placement = await stub.create(spec);
				await revokeMeanwhile?.();
				return placement;
			},
		});
		revokeMeanwhile = () => root.revokeHost(STUB_HOST_ID);
		const sandbox = await tom.createSandbox({ wait: true });
		expect(sandbox).toMatchObject({ state: "error", reason: HOST_REVOKED_REASON });
		expect((await tom.getSandbox(sandbox.id)).state).toBe("error");
	});

	it("fails a revocation whose sandbox write failed, and finishes it when it is made again", async () => {
		const store = createMemoryStore();
		const sandboxes = store.sandboxes;
		let failNext = false;
		const { tom, root } = setup(createStubBackend(), {
			store: {
				...store,
				sandboxes: {
					...sandboxes,
					async update(id, change, ...rest) {
						if (failNext) {
							failNext = false;
							throw new Error("The database is away");
						}
						return sandboxes.update(id, change, ...rest);
					},
				},
			},
		});
		const sandbox = await tom.createSandbox({ wait: true });
		failNext = true;
		await failure(root.revokeHost(STUB_HOST_ID));
		// Not claimed done: it still says what it was, and the host is revoked.
		expect((await tom.getSandbox(sandbox.id)).state).toBe("running");
		expect((await root.listHosts()).items.find((host) => host.id === STUB_HOST_ID)?.state).toBe("revoked");
		await root.revokeHost(STUB_HOST_ID);
		expect(await tom.getSandbox(sandbox.id)).toMatchObject({ state: "error", reason: HOST_REVOKED_REASON });
	});

	it("runs a first create stranded for a revoked host its boot didn't end up on", async () => {
		const stub = createStubBackend();
		let revokeMeanwhile: (() => Promise<unknown>) | undefined;
		const { tom, root } = setup({
			...stub,
			// Its placement read as the revoked host (as a template restore's, before it booted fresh elsewhere).
			scheduler: whole({ placedOn: async () => STUB_HOST_ID }),
			async create(spec) {
				const placement = await stub.create(spec);
				await revokeMeanwhile?.();
				return { ...placement, hostId: "host_elsewhere" };
			},
		});
		revokeMeanwhile = () => root.revokeHost(STUB_HOST_ID);
		const sandbox = await tom.createSandbox({ wait: true });
		expect(sandbox.state).toBe("running");
		expect(sandbox.reason).toBeUndefined();
	});

	/**
	 * A stub whose first create is read as placed on `placedOn()` by a revocation, and ends on `endsOn`; with `reconcile`,
	 * its egress changes while it boots, and the revocation lands while that egress is being sent.
	 */
	function revokedMidBoot(options: { endsOn: string; reconcile?: boolean; alsoRevoke?: string; refuse?: boolean }) {
		const stub = createStubBackend();
		const store = createMemoryStore();
		const delivered: (number | undefined)[] = [];
		let placedNow = STUB_HOST_ID;
		let revoke: (hostId: string) => Promise<unknown> = async () => undefined;
		const revokeAll = async () => {
			await revoke(STUB_HOST_ID);
			if (options.alsoRevoke !== undefined) {
				placedNow = options.alsoRevoke;
				await revoke(options.alsoRevoke);
			}
		};
		const api = setup(
			{
				...stub,
				async capabilities() {
					const known = await stub.capabilities();
					const [only] = known.hosts;
					return only === undefined || options.alsoRevoke === undefined
						? known
						: { ...known, hosts: [...known.hosts, { ...only, id: options.alsoRevoke, name: options.alsoRevoke }] };
				},
				scheduler: whole({ placedOn: async () => placedNow }),
				async create(spec) {
					const placement = await stub.create(spec);
					if (options.reconcile === true) {
						// Its egress changes while it starts: its boot has it sent before it may run.
						await store.sandboxes.update(spec.sandboxId, (current) => ({
							...current,
							egressRevision: (current.egressRevision ?? 0) + 1,
						}));
					} else {
						await revokeAll();
					}
					return { ...placement, hostId: options.endsOn };
				},
				policyUpdates: policyUpdates({
					async egress(_sandboxId, _egress, revision) {
						delivered.push(revision);
						// The revocation's scan lands while this egress is on its way.
						if (options.reconcile === true && delivered.length === 1) await revokeAll();
						// Its host then refuses the egress, which would have it stopped.
						if (options.refuse === true) throw new KantelError("not_supported", "This host can't enforce it");
					},
				}),
			},
			{ store },
		);
		revoke = (hostId) => api.root.revokeHost(hostId);
		return { ...api, store, delivered };
	}

	it("doesn't run a first create whose host is revoked while its egress is being reconciled", async () => {
		const { tom, delivered } = revokedMidBoot({ endsOn: STUB_HOST_ID, reconcile: true });
		const sandbox = await tom.createSandbox({ wait: true });
		expect(delivered.length).toBeGreaterThan(0);
		expect(sandbox).toMatchObject({ state: "error", reason: HOST_REVOKED_REASON });
	});

	it("runs, with its egress as it is now, a first create whose egress was reconciled on a host that wasn't revoked", async () => {
		const { tom, store, delivered } = revokedMidBoot({ endsOn: "host_elsewhere", reconcile: true });
		const sandbox = await tom.createSandbox({ wait: true });
		expect(sandbox.state).toBe("running");
		const stored = await store.sandboxes.get(sandbox.id);
		expect(delivered).toContain(stored?.egressRevision);
		expect(stored?.egressApplied).toBe(stored?.egressRevision);
	});

	it("ends a first create whose host is revoked before its egress is refused in error, not handed back from a stop", async () => {
		const { tom } = revokedMidBoot({ endsOn: STUB_HOST_ID, reconcile: true, refuse: true });
		const sandbox = await tom.createSandbox({ wait: true });
		expect(sandbox).toMatchObject({ state: "error", reason: HOST_REVOKED_REASON });
	});

	it("sends egress its host failed to take again within seconds, on the deployment's alarm", async () => {
		const clock = Date.now();
		const wakes: number[] = [];
		const store = createMemoryStore();
		let failing = false;
		const taken: (number | undefined)[] = [];
		const { api, tom } = setup(
			{
				...createStubBackend(),
				policyUpdates: policyUpdates({
					async egress(_sandboxId, _egress, revision) {
						if (failing) throw new KantelError("unavailable", "It didn't answer");
						taken.push(revision);
					},
				}),
			},
			{ store, now: () => clock, duties: { mode: "alarm", wakeAt: (at) => void wakes.push(at) } },
		);
		const sandbox = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		failing = true;
		await store.sandboxes.update(sandbox.id, (current) => ({
			...current,
			egressRevision: (current.egressRevision ?? 0) + 1,
		}));
		const revision = (await store.sandboxes.get(sandbox.id))?.egressRevision;
		wakes.length = 0;
		await api.service.runDuties();
		await api.service.idle();
		expect(wakes).toContain(clock + 10_000);

		failing = false;
		await api.service.runDuties();
		await api.service.idle();
		expect(taken.at(-1)).toBe(revision);
		expect((await store.sandboxes.get(sandbox.id))?.egressApplied).toBe(revision);
	});

	it("doesn't run a first create that moved to another host revoked too", async () => {
		const { tom } = revokedMidBoot({ endsOn: "host_elsewhere", alsoRevoke: "host_elsewhere" });
		const sandbox = await tom.createSandbox({ wait: true });
		expect(sandbox).toMatchObject({ state: "error", reason: HOST_REVOKED_REASON });
	});

	it("doesn't strand a boot whose record moved on after its placement was read", async () => {
		const stub = createStubBackend();
		const store = createMemoryStore();
		let revokeMeanwhile: (() => Promise<unknown>) | undefined;
		let moveOn: ((sandboxId: string) => Promise<unknown>) | undefined;
		const { tom, root } = setup(
			{
				...stub,
				// Read as the revoked host; then, before the scan writes, the sandbox moves on (a recovery, say).
				scheduler: whole({
					async placedOn(sandboxId) {
						await moveOn?.(sandboxId);
						return STUB_HOST_ID;
					},
				}),
				async create(spec) {
					const placement = await stub.create(spec);
					await revokeMeanwhile?.();
					return { ...placement, hostId: "host_elsewhere" };
				},
			},
			{ store },
		);
		moveOn = (sandboxId) =>
			store.sandboxes.update(sandboxId, (current) => ({ ...current, lifecycle: (current.lifecycle ?? 0) + 2 }));
		revokeMeanwhile = () => root.revokeHost(STUB_HOST_ID);
		const sandbox = await tom.createSandbox({ wait: true });
		// Neither the scan's nor the first boot's to end: it is the later boot's.
		expect(sandbox.state).toBe("starting");
		const events = (await tom.listEvents({ sandboxId: sandbox.id })).items.map((event) => event.type);
		expect(events).not.toContain("sandbox.error");
		expect(events).not.toContain("sandbox.running");
	});

	it("keeps a revocation that lands while a drain is in flight", async () => {
		const stub = createStubBackend();
		let revokeMeanwhile: (() => Promise<unknown>) | undefined;
		const { client, root } = setup({
			...stub,
			// Between the drain reading the host and writing it, another call revokes it. (The registry is also told the
			// host's pool, which is no drain.)
			joinedHosts: whole({
				revoke: async () => undefined,
				async update(_hostId, change) {
					const revoke = change.draining === undefined ? undefined : revokeMeanwhile;
					if (revoke !== undefined) revokeMeanwhile = undefined;
					await revoke?.();
				},
			}),
		});
		const ops = client((await root.createApiKey({ name: "ops", scopes: ["hosts:admin"] })).secret);
		revokeMeanwhile = () => ops.revokeHost(STUB_HOST_ID);
		expect((await failure(ops.updateHost(STUB_HOST_ID, { draining: true }))).code).toBe("conflict");
		const listed = await ops.listHosts();
		expect(listed.items.find((host) => host.id === STUB_HOST_ID)?.state).toBe("revoked");
		// And the next capabilities refresh doesn't bring it back.
		expect((await ops.listHosts()).items.find((host) => host.id === STUB_HOST_ID)?.state).toBe("revoked");
	});
});

describe("a revocation whose gateway goes", () => {
	/** Gateways over one store and one registry of hosts, which leaves the revoked out of its hosts, as a real one does. */
	async function revocable() {
		const store = createMemoryStore();
		const clock = { now: Date.UTC(2027, 0, 1) };
		const stub = createStubBackend();
		const ended = new Set<string>();
		const order: string[] = [];
		const backend: SandboxBackend = {
			...stub,
			async capabilities() {
				const known = await stub.capabilities();
				return { ...known, hosts: known.hosts.filter((host) => !ended.has(host.id)), revokedHosts: [...ended] };
			},
			joinedHosts: whole({
				update: async () => undefined,
				revoke: async (hostId) => {
					ended.add(hostId);
					order.push("credential ended");
				},
			}),
		};
		const gateway = (on: ComputeStore = store, wakeAt: (at: number) => Promise<void> | void = () => undefined) =>
			setup(backend, { store: on, now: () => clock.now, duties: { mode: "alarm", wakeAt } });
		const stays = gateway();
		const running = await stays.tom.createSandbox({ autoStopMinutes: null, wait: true });
		const stopped = await stays.tom.createSandbox({ autoStopMinutes: null, wait: true });
		await stays.tom.stopSandbox(stopped.id, { wait: true });
		await stays.root.listHosts();
		const duties = async () => {
			clock.now += 60_000;
			await stays.api.service.runDuties();
			await stays.api.service.idle();
		};
		return { store, clock, ended, order, gateway, ids: [running.id, stopped.id], duties, ...stays };
	}

	it("is finished by another, whatever step it went at, once the host's credential has ended", async () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		let cut = 0;
		for (let calls = 0, went = true; went; calls++) {
			const { store, ended, gateway, ids, duties, tom } = await revocable();
			const dying = going(store);
			const { root } = gateway(dying.store);
			dying.gateway.left = calls;
			await root.revokeHost(STUB_HOST_ID).catch(() => undefined);
			went = dying.gateway.gone;
			if (went && ended.size > 0) cut++;

			await duties();
			const host = await store.hosts.get(STUB_HOST_ID);
			const at = `gone at call ${calls}`;
			expect(host?.state === "revoked", at).toBe(ended.size > 0);
			expect(host, at).not.toHaveProperty("strandOwed", true);
			for (const id of ids) {
				const sandbox = await store.sandboxes.get(id);
				expect(sandbox?.reason === HOST_REVOKED_REASON, at).toBe(ended.size > 0);
				const said = (await tom.listEvents({ sandboxId: id })).items.filter(({ type }) => type === "sandbox.error");
				expect(said, at).toHaveLength(ended.size);
			}
		}
		// Its record, each of its sandboxes and that it is done: one cut short before each.
		expect(cut).toBeGreaterThan(4);
	});

	it("is finished by the sweep too, and then leaves nothing due", async () => {
		const { store, ended, api, ids } = await revocable();
		ended.add(STUB_HOST_ID);
		await api.service.sweep();
		await api.service.idle();
		expect((await store.hosts.get(STUB_HOST_ID))?.state).toBe("revoked");
		for (const id of ids) expect((await store.sandboxes.get(id))?.state).toBe("error");
		expect(await api.service.runDuties()).toBeUndefined();
	});

	it("has asked for a wake to finish it, which its credential's end doesn't wait for", async () => {
		const { clock, order, gateway, store } = await revocable();
		let armed = () => {};
		const wakes: number[] = [];
		const { root } = gateway(store, (at) => {
			wakes.push(at);
			return new Promise((resolve) => {
				armed = resolve;
			});
		});
		const revoking = root.revokeHost(STUB_HOST_ID);
		await expect.poll(() => order).toEqual(["credential ended"]);
		expect(wakes).toContain(clock.now + 60_000);
		expect((await store.hosts.get(STUB_HOST_ID))?.state).not.toBe("revoked");
		armed();
		expect(await revoking).not.toHaveProperty("strandOwed");
	});
});
