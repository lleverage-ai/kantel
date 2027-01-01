import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { openAccounts } from "./accounts-fixture.ts";
import { setup, unanswered } from "./service-fixture.ts";
import { whole } from "./whole.ts";

describe("duties and wakes", () => {
	it("puts off an overdue stop its host fails, rather than waking the deployment for it at once", async () => {
		let clock = Date.UTC(2026, 0, 1);
		const stub = createStubBackend();
		let stops = 0;
		const backend: SandboxBackend = {
			...stub,
			stop: async () => {
				stops++;
				throw new KantelError("unavailable", "the host disconnected");
			},
		};
		const wakes: number[] = [];
		const { api, tom } = setup(backend, {
			now: () => clock,
			duties: { mode: "alarm", wakeAt: (at) => void wakes.push(at) },
		});
		const box = await tom.createSandbox({ autoStopMinutes: 1, wait: true });
		// Its stop time ahead is armed as it is.
		expect(wakes).toContain(clock + 60_000);
		clock += 2 * 60_000;
		wakes.splice(0);
		await api.service.sweep();
		await api.service.idle();
		expect(stops).toBe(1);
		expect((await tom.getSandbox(box.id)).state).toBe("running");
		// Handed back overdue: the alarm keeps the earliest time asked of it, so none may be now.
		expect(wakes.length).toBeGreaterThan(0);
		expect(Math.min(...wakes)).toBe(clock + 60_000);
		await expect.poll(() => api.service.runDuties()).toBe(clock + 60_000);
	});

	it("wakes for a stop due soon while another's, overdue, waits to be tried again", async () => {
		let clock = Date.UTC(2026, 0, 1);
		const refused = new Set<string>();
		const stub = createStubBackend();
		const backend: SandboxBackend = {
			...stub,
			stop: async (id, options) => {
				if (refused.has(id)) throw new KantelError("unavailable", "the host disconnected");
				return stub.stop(id, options);
			},
		};
		const { api, tom } = setup(backend, { now: () => clock });
		refused.add((await tom.createSandbox({ autoStopMinutes: 1, wait: true })).id);
		clock += 30_000;
		await tom.createSandbox({ autoStopMinutes: 1, wait: true });
		clock += 40_000;
		await api.service.sweep();
		await api.service.idle();
		// The first is 10 s overdue and its host doesn't answer; the second stops in 20 s.
		expect(await api.service.runDuties()).toBe(clock + 20_000);
	});

	it("wakes for a webhook's retry, and sends it with nothing else going on", async () => {
		let clock = Date.UTC(2026, 0, 1);
		const store = createMemoryStore();
		const answers = [500, 204];
		const fetched = async () => new Response(null, { status: answers.shift() ?? 204 });
		const { api, tom } = setup(undefined, { now: () => clock, store, fetch: fetched });
		await tom.createWebhook({ name: "hook", url: "https://hooks.example.test/x", events: ["sandbox.running"] });
		await tom.createSandbox({ autoStopMinutes: null, wait: true });
		// Nothing is owed but its retry, 5 s on.
		expect(await api.service.runDuties()).toBe(clock + 5_000);
		await api.close();
		clock += 5_000;
		const woken = setup(undefined, { now: () => clock, store, fetch: fetched });
		expect(await woken.api.service.runDuties()).toBeUndefined();
		expect(await store.deliveries.list()).toEqual([expect.objectContaining({ state: "delivered", attempts: 2 })]);
	});

	it("wakes for a create whose gateway went as it was made", async () => {
		const clock = Date.UTC(2026, 0, 1);
		const wakes: number[] = [];
		const gone = unanswered();
		const backend: SandboxBackend = {
			...createStubBackend(),
			create: () => gone.promise,
			settling: whole({ create: async () => ({ state: "pending" }) }),
		};
		const { api, tom } = setup(backend, {
			now: () => clock,
			duties: { mode: "alarm", wakeAt: (at) => void wakes.push(at) },
		});
		void tom.createSandbox({ autoStopMinutes: null, wait: true }).catch(() => undefined);
		await expect.poll(() => wakes).toContain(clock + 60_000);
		expect(await api.service.runDuties()).toBe(clock + 60_000);
		gone.reject(new Error("the gateway went"));
	});

	it("makes one pass of the runner broker however many sweeps and wakes find it due", async () => {
		const store = await openAccounts(createMemoryStore(), "acc_1");
		let passes = 0;
		const { list } = store.githubRunnerMachines;
		Object.assign(store.githubRunnerMachines, {
			list: (...args: Parameters<typeof list>) => {
				passes++;
				return list(...args);
			},
		});
		await store.githubRunners.put({
			id: "ghr_one",
			accountId: "acc_1",
			name: "runners",
			keyId: "key_gone",
			enabled: true,
			pools: [],
			createdAt: 0,
			updatedAt: 0,
		} as unknown as Parameters<typeof store.githubRunners.put>[0]);
		const { api } = setup(undefined, { store, githubRunners: { log: () => undefined } });
		const [next] = await Promise.all([api.service.runDuties(), api.service.sweep()]);
		await api.service.idle();
		expect(passes).toBe(1);
		// Its next pass is a wake of its own.
		expect(next).toBeGreaterThan(Date.now());
	});

	it("keeps sweep separate from other duties: sweep does not drain webhooks or carry on deletions", async () => {
		const clock = Date.UTC(2026, 0, 1);
		const store = createMemoryStore();
		const delivered: string[] = [];
		const { api, tom, ann } = setup(undefined, {
			now: () => clock,
			store,
			fetch: async (_url, init) => {
				delivered.push(String(init?.body ?? ""));
				return new Response(null, { status: 204 });
			},
		});
		await tom.createWebhook({ name: "hook", url: "https://hooks.example.test/x", events: ["sandbox.running"] });
		// A pending webhook delivery and an overdue deletion sitting in the store.
		const [webhook] = await store.webhooks.list();
		if (webhook === undefined) throw new Error("expected webhook");
		await store.deliveries.put({
			id: "del_pending",
			accountId: webhook.accountId,
			webhookId: webhook.id,
			eventId: "evt_1",
			eventType: "sandbox.running",
			body: JSON.stringify({ id: "evt_1", type: "sandbox.running" }),
			history: [],
			state: "pending",
			attempts: 1,
			nextAttemptAt: clock - 1_000,
			createdAt: clock - 10_000,
		});
		await ann.deleteCaller();
		await store.deletions.update("usr_ann", ({ lease: _lease, ...current }) => ({ ...current, dueAt: clock - 1_000 }));

		await api.service.sweep();
		await api.service.idle();
		expect(delivered).toEqual([]);
		expect((await store.deletions.get("usr_ann"))?.stage).toBe("running");

		await api.service.runDuties();
		await api.service.idle();
		expect(delivered).toHaveLength(1);
		expect((await store.deletions.get("usr_ann"))?.stage).toBe("done");
	});
});
