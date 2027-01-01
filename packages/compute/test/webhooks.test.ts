import type { computeSchema } from "@kantel/api";
import type { SqlDriver } from "@kantel/sql";
import { type TestDatabaseKind, testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import {
	type ComputeStore,
	createMemoryStore,
	OUTBOX_GRACE_MS,
	type StoredEvent,
	type StoredWebhook,
} from "../src/store.ts";
import {
	createWebhookDispatcher,
	DELIVERY_CLAIM_GRACE_MS,
	DELIVERY_RETENTION_MS,
	DELIVERY_TIMEOUT_MS,
	DISABLE_AFTER_FAILURES,
	DRAIN_MS,
	deliveryId,
	newWebhookSecret,
	RETRY_DELAYS_MS,
	signWebhook,
	verifyWebhook,
	type WebhookDispatcher,
	type WebhookDispatcherOptions,
} from "../src/webhooks.ts";
import { openAccounts } from "./accounts-fixture.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const NOW = Date.UTC(2026, 10, 3, 12);
const TIMESTAMP = Math.floor(NOW / 1000);
const BODY = JSON.stringify({ id: "evt_1", type: "sandbox.running" });

async function signed(secret: string, body = BODY) {
	return {
		"webhook-id": "evt_1",
		"webhook-timestamp": String(TIMESTAMP),
		"webhook-signature": await signWebhook(secret, "evt_1", TIMESTAMP, body),
	};
}

describe("signing", () => {
	it("matches the Standard Webhooks reference signature", async () => {
		const signature = await signWebhook(
			"whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
			"msg_p5jXN8AQM9LWM0D4loKWxJek",
			1614265330,
			'{"test": 2432232314}',
		);
		expect(signature).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
	});

	it("verifies what it signs, from a record or Headers", async () => {
		const secret = newWebhookSecret();
		expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]+=*$/);
		const headers = await signed(secret);
		expect(headers["webhook-signature"]).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
		expect(await verifyWebhook(secret, headers, BODY, { now: NOW })).toBe(true);
		expect(await verifyWebhook(secret, new Headers(headers), BODY, { now: NOW })).toBe(true);
	});

	it("refuses a tampered body, ID or signature, and another secret", async () => {
		const secret = newWebhookSecret();
		const headers = await signed(secret);
		expect(await verifyWebhook(secret, headers, `${BODY} `, { now: NOW })).toBe(false);
		expect(await verifyWebhook(secret, { ...headers, "webhook-id": "evt_2" }, BODY, { now: NOW })).toBe(false);
		expect(await verifyWebhook(secret, { ...headers, "webhook-signature": "v1,AAAA" }, BODY, { now: NOW })).toBe(false);
		expect(await verifyWebhook(newWebhookSecret(), headers, BODY, { now: NOW })).toBe(false);
		const { "webhook-signature": _dropped, ...unsigned } = headers;
		expect(await verifyWebhook(secret, unsigned, BODY, { now: NOW })).toBe(false);
	});

	it("refuses a timestamp outside the tolerance", async () => {
		const secret = newWebhookSecret();
		const headers = await signed(secret);
		expect(await verifyWebhook(secret, headers, BODY, { now: NOW + 299_000 })).toBe(true);
		expect(await verifyWebhook(secret, headers, BODY, { now: NOW + 301_000 })).toBe(false);
		expect(await verifyWebhook(secret, headers, BODY, { now: NOW - 301_000 })).toBe(false);
		expect(await verifyWebhook(secret, headers, BODY, { now: NOW + 301_000, toleranceSeconds: 600 })).toBe(true);
	});

	it("takes any of several signatures, as during a rotation", async () => {
		const secret = newWebhookSecret();
		const headers = await signed(secret);
		const both = { ...headers, "webhook-signature": `v1,bm90IGl0 ${headers["webhook-signature"]}` };
		expect(await verifyWebhook(secret, both, BODY, { now: NOW })).toBe(true);
	});
});

interface Sent {
	readonly url: string;
	readonly headers: Headers;
	readonly body: string;
}

async function dispatcherWith(
	statuses: readonly number[],
	options: Pick<WebhookDispatcherOptions, "wakeAt"> & { readonly takesMs?: number } = {},
) {
	const store = await openAccounts(createMemoryStore(), "acc_1", "acc_slow", "acc_fast");
	const clock = { now: NOW };
	const secret = newWebhookSecret();
	const webhook: StoredWebhook = {
		id: "whk_1",
		accountId: "acc_1",
		name: "hook",
		url: "https://hooks.example/in",
		events: ["sandbox.running"],
		enabled: true,
		createdAt: NOW,
		secret,
		consecutiveFailures: 0,
	};
	await store.webhooks.put(webhook);
	const sent: Sent[] = [];
	const fakeFetch: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		sent.push({ url: request.url, headers: request.headers, body: await request.text() });
		const status = statuses[sent.length - 1] ?? statuses[statuses.length - 1] ?? 200;
		clock.now += options.takesMs ?? 0;
		return new Response("", { status });
	};
	const dispatcher = createWebhookDispatcher({
		store,
		fetch: fakeFetch,
		now: () => clock.now,
		...(options.wakeAt === undefined ? {} : { wakeAt: options.wakeAt }),
	});
	return { store, clock, secret, sent, dispatcher, fetch: fakeFetch };
}

const event: computeSchema.Event = {
	id: "evt_1",
	type: "sandbox.running",
	accountId: "acc_1",
	createdAt: NOW,
	sandboxId: "sbx_1",
	data: { name: "brave-otter", state: "running" },
};

describe("the dispatcher", () => {
	it("retries after a 500 and then delivers, signed", async () => {
		const { store, clock, secret, sent, dispatcher } = await dispatcherWith([500, 200]);
		const [queued] = await dispatcher.enqueue(event);
		expect(queued?.state).toBe("pending");
		const id = queued?.id ?? "";

		await dispatcher.drain();
		expect(sent).toHaveLength(1);
		expect(await store.deliveries.get(id)).toMatchObject({
			state: "pending",
			attempts: 1,
			lastStatus: 500,
			nextAttemptAt: NOW + 5_000,
		});

		clock.now += 4_000;
		await dispatcher.drain();
		expect(sent).toHaveLength(1);

		clock.now += 1_000;
		await dispatcher.drain();
		expect(sent).toHaveLength(2);
		expect(await store.deliveries.get(id)).toMatchObject({
			state: "delivered",
			attempts: 2,
			lastStatus: 200,
			deliveredAt: clock.now,
		});

		const delivered = sent[1];
		expect(delivered?.url).toBe("https://hooks.example/in");
		expect(delivered?.headers.get("webhook-id")).toBe("evt_1");
		expect(JSON.parse(delivered?.body ?? "{}")).toEqual(event);
		const verified = await verifyWebhook(secret, delivered?.headers ?? new Headers(), delivered?.body ?? "", {
			now: clock.now,
		});
		expect(verified).toBe(true);
		const webhook = await store.webhooks.get("whk_1");
		expect(webhook?.lastDelivery).toEqual({ at: clock.now, ok: true, status: 200 });
		expect(webhook?.consecutiveFailures).toBe(0);
	});

	it("sends a delivery once when two dispatchers (two gateways) share the store", async () => {
		const { store, clock, sent, dispatcher, fetch } = await dispatcherWith([200]);
		const other = createWebhookDispatcher({ store, fetch, now: () => clock.now });
		const [queued] = await dispatcher.enqueue(event);
		await Promise.all([dispatcher.drain(), other.drain()]);
		expect(sent).toHaveLength(1);
		expect(await store.deliveries.get(queued?.id ?? "")).toMatchObject({ state: "delivered", attempts: 1 });
		await Promise.all([dispatcher.drain(), other.drain()]);
		expect(sent).toHaveLength(1);
	});

	it("queues a delivery only once its event is stored, and none if storing it fails", async () => {
		const { store, dispatcher } = await dispatcherWith([200]);
		let store_!: () => void;
		const written = new Promise<void>((resolve) => {
			store_ = resolve;
		});
		const queuing = dispatcher.enqueue(event, written);
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(await store.deliveries.list()).toEqual([]);
		store_();
		expect(await queuing).toHaveLength(1);

		const failed = Promise.reject(new Error("the event wasn't stored"));
		await expect(dispatcher.enqueue({ ...event, id: "evt_2" }, failed)).rejects.toThrow("wasn't stored");
		expect(await store.deliveries.list({ eventId: "evt_2" })).toEqual([]);
	});

	it("queues nothing for an event type the webhook doesn't take", async () => {
		const { dispatcher } = await dispatcherWith([200]);
		expect(await dispatcher.enqueue({ ...event, type: "sandbox.stopped" })).toEqual([]);
		expect(await dispatcher.enqueue({ ...event, accountId: "acc_2" })).toEqual([]);
	});

	it("fails a delivery after every attempt, and disables the webhook after repeated failures", async () => {
		const { store, clock, sent, dispatcher } = await dispatcherWith([500]);
		for (let round = 0; round < DISABLE_AFTER_FAILURES; round++) {
			const [queued] = await dispatcher.enqueue({ ...event, id: `evt_${round}` });
			await dispatcher.drain();
			for (const delay of RETRY_DELAYS_MS) {
				clock.now += delay;
				await dispatcher.drain();
			}
			expect((await store.deliveries.get(queued?.id ?? ""))?.state).toBe("failed");
		}
		expect(sent).toHaveLength(DISABLE_AFTER_FAILURES * (RETRY_DELAYS_MS.length + 1));
		const webhook = await store.webhooks.get("whk_1");
		expect(webhook?.enabled).toBe(false);
		expect(webhook?.consecutiveFailures).toBe(DISABLE_AFTER_FAILURES);
		expect(await dispatcher.enqueue({ ...event, id: "evt_after" })).toEqual([]);
	});

	it("claims each delivery at its own time and fences completion with a claim ID when a slow attempt lapses", async () => {
		const store = await openAccounts(createMemoryStore(), "acc_1", "acc_slow", "acc_fast");
		const clock = { now: NOW };
		const webhook: StoredWebhook = {
			id: "whk_1",
			accountId: "acc_1",
			name: "hook",
			url: "https://hooks.example/in",
			events: ["sandbox.running"],
			enabled: true,
			createdAt: NOW,
			secret: newWebhookSecret(),
			consecutiveFailures: 0,
		};
		await store.webhooks.put(webhook);

		// 1. Per-delivery claim time: advancing the clock mid-drain stamps the next delivery's claim from the current clock.
		let observedSecondClaim: number | undefined;
		let callCount = 0;
		const sequential = createWebhookDispatcher({
			store,
			maxConcurrency: 1,
			now: () => clock.now,
			fetch: async () => {
				callCount++;
				if (callCount === 1) {
					// As long as a drain goes on starting deliveries for, or nearly.
					clock.now += DRAIN_MS - 1;
				} else {
					const second = await store.deliveries.get(await deliveryId("evt_2", "whk_1"));
					observedSecondClaim = second?.nextAttemptAt;
				}
				return new Response("", { status: 200 });
			},
		});
		await sequential.enqueue({ ...event, id: "evt_1" });
		await sequential.enqueue({ ...event, id: "evt_2" });
		await sequential.drain();
		expect(observedSecondClaim).toBe(clock.now + DELIVERY_TIMEOUT_MS + DELIVERY_CLAIM_GRACE_MS);

		// 2. Claim-ID fencing: a stalled attempt whose lease lapsed cannot overwrite a newer attempt's completion.
		let releaseStale!: (response: Response) => void;
		const staleAttempt = createWebhookDispatcher({
			store,
			now: () => clock.now,
			fetch: () =>
				new Promise<Response>((resolve) => {
					releaseStale = resolve;
				}),
		});
		const [fenced] = await staleAttempt.enqueue({ ...event, id: "evt_fenced" });
		const staleDrain = staleAttempt.drain();
		await new Promise((resolve) => setTimeout(resolve, 10));
		const claimedByA = await store.deliveries.get(fenced!.id);
		expect(claimedByA?.claimId).toBeDefined();

		// Lease expires; a second dispatcher claims with a fresh claimId and delivers 200.
		clock.now += DELIVERY_TIMEOUT_MS + DELIVERY_CLAIM_GRACE_MS + 1;
		const freshAttempt = createWebhookDispatcher({
			store,
			now: () => clock.now,
			fetch: async () => new Response("", { status: 200 }),
		});
		await freshAttempt.drain();
		const afterB = await store.deliveries.get(fenced!.id);
		expect(afterB).toMatchObject({ state: "delivered", attempts: 1, lastStatus: 200 });
		expect(afterB?.claimId).toBeUndefined();

		// Now the stalled first attempt comes back with 500: fencing must reject its write and leave webhook healthy.
		releaseStale(new Response("", { status: 500 }));
		await staleDrain;
		const afterStale = await store.deliveries.get(fenced!.id);
		expect(afterStale).toMatchObject({ state: "delivered", attempts: 1, lastStatus: 200 });
		expect((await store.webhooks.get("whk_1"))?.lastDelivery?.ok).toBe(true);
	});

	it("bounds concurrency per endpoint and overall, and lets fast accounts finish while a slow endpoint hangs", async () => {
		const store = await openAccounts(createMemoryStore(), "acc_1", "acc_slow", "acc_fast");
		const clock = { now: NOW };
		const secret = newWebhookSecret();
		await store.webhooks.put({
			id: "whk_slow",
			accountId: "acc_slow",
			name: "slow",
			url: "https://slow.example/hook",
			events: ["sandbox.running"],
			enabled: true,
			createdAt: NOW,
			secret,
			consecutiveFailures: 0,
		});
		await store.webhooks.put({
			id: "whk_fast",
			accountId: "acc_fast",
			name: "fast",
			url: "https://fast.example/hook",
			events: ["sandbox.running"],
			enabled: true,
			createdAt: NOW,
			secret,
			consecutiveFailures: 0,
		});
		for (let i = 0; i < 6; i++) {
			await store.deliveries.put({
				id: `dlv_slow_${i}`,
				webhookId: "whk_slow",
				accountId: "acc_slow",
				eventId: `evt_slow_${i}`,
				eventType: "sandbox.running",
				state: "pending",
				attempts: 0,
				nextAttemptAt: NOW - 100 + i,
				createdAt: NOW - 100 + i,
				body: "{}",
				history: [],
			});
			await store.deliveries.put({
				id: `dlv_fast_${i}`,
				webhookId: "whk_fast",
				accountId: "acc_fast",
				eventId: `evt_fast_${i}`,
				eventType: "sandbox.running",
				state: "pending",
				attempts: 0,
				nextAttemptAt: NOW - 50 + i,
				createdAt: NOW - 50 + i,
				body: "{}",
				history: [],
			});
		}

		let totalInFlight = 0;
		let peakTotal = 0;
		const endpointInFlight = new Map<string, number>();
		const peakByEndpoint = new Map<string, number>();
		let fastCompleted = 0;
		const releaseSlow: (() => void)[] = [];
		let allFastDone!: () => void;
		const fastDonePromise = new Promise<void>((resolve) => {
			allFastDone = resolve;
		});

		const dispatcher = createWebhookDispatcher({
			store,
			maxConcurrency: 4,
			maxPerEndpoint: 2,
			now: () => clock.now,
			fetch: async (input) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				totalInFlight++;
				peakTotal = Math.max(peakTotal, totalInFlight);
				const ep = (endpointInFlight.get(url) ?? 0) + 1;
				endpointInFlight.set(url, ep);
				peakByEndpoint.set(url, Math.max(peakByEndpoint.get(url) ?? 0, ep));
				try {
					if (url.includes("slow.example")) {
						await new Promise<void>((resolve) => {
							releaseSlow.push(resolve);
						});
					} else {
						await new Promise((resolve) => setTimeout(resolve, 2));
						fastCompleted++;
						if (fastCompleted === 6) allFastDone();
					}
					return new Response("", { status: 200 });
				} finally {
					totalInFlight--;
					endpointInFlight.set(url, (endpointInFlight.get(url) ?? 1) - 1);
				}
			},
		});

		const draining = dispatcher.drain();
		// All 6 fast deliveries finish while slow is still parked on its first 2 slots!
		await fastDonePromise;
		expect(fastCompleted).toBe(6);
		expect(releaseSlow).toHaveLength(2);
		// Release slow deliveries as they arrive until all 6 finish.
		while (releaseSlow.length > 0 || (await store.deliveries.list({ state: "pending" })).length > 0) {
			while (releaseSlow.length > 0) releaseSlow.shift()?.();
			await new Promise((resolve) => setTimeout(resolve, 2));
		}
		await draining;
		expect(peakTotal).toBeLessThanOrEqual(4);
		expect(peakByEndpoint.get("https://slow.example/hook")).toBeLessThanOrEqual(2);
		expect(peakByEndpoint.get("https://fast.example/hook")).toBeLessThanOrEqual(2);
	});

	it("sends as events are queued and as retries fall due once started, and reads nothing meanwhile", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		cleanups.push(async () => void vi.useRealTimers());
		const settled = async () => {
			for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
		};
		const { store, clock, sent, dispatcher } = await dispatcherWith([500, 200]);
		/** Waits for the delivery's record: signing it is done off the main thread, in however many turns that takes. */
		const recorded = async (attempts: number) => {
			for (const end = Date.now() + 5000; Date.now() < end; await settled()) {
				if ((await store.deliveries.list())[0]?.attempts === attempts) break;
			}
			await settled();
		};
		let reads = 0;
		const { listDueDeliveries } = store;
		Object.assign(store, {
			listDueDeliveries: (at: number, limit: number) => {
				reads++;
				return listDueDeliveries(at, limit);
			},
		});
		dispatcher.start();
		await settled();
		reads = 0;
		clock.now += 3_600_000;
		await vi.advanceTimersByTimeAsync(3_600_000);
		await settled();
		expect(reads).toBe(0);

		await dispatcher.enqueue(event);
		await recorded(1);
		expect(sent).toHaveLength(1);
		const retryIn = RETRY_DELAYS_MS[0] ?? 0;
		clock.now += retryIn;
		await vi.advanceTimersByTimeAsync(retryIn);
		await recorded(2);
		expect(sent).toHaveLength(2);
		expect((await store.deliveries.list())[0]).toMatchObject({ state: "delivered" });

		dispatcher.stop();
		await dispatcher.enqueue({ ...event, id: "evt_2" });
		await settled();
		expect(sent).toHaveLength(2);
	});

	it("has a deployment that sleeps wake for an event before it is stored, and for each retry", async () => {
		const wakes: number[] = [];
		const { clock, sent, dispatcher } = await dispatcherWith([500], { wakeAt: (at) => void wakes.push(at) });
		dispatcher.start();
		await dispatcher.drain();
		expect(wakes).toEqual([]);
		// The gateway may go as the event is written: its outbox record, should it land, is due then.
		const queued = dispatcher.enqueue(event, new Promise(() => {}));
		await vi.waitFor(() => expect(wakes).toEqual([NOW + OUTBOX_GRACE_MS]));
		void queued;
		await dispatcher.enqueue({ ...event, id: "evt_2" });
		await dispatcher.drain();
		expect(sent).toHaveLength(1);
		expect(wakes).toContain(clock.now + (RETRY_DELAYS_MS[0] ?? 0));
		expect(await dispatcher.dueAt()).toBe(clock.now + (RETRY_DELAYS_MS[0] ?? 0));
	});

	it("says one queued while a drain was sending is due as the drain ends, to whoever joined it", async () => {
		const clock = { now: NOW };
		const store = await openAccounts(createMemoryStore(), "acc_1", "acc_slow", "acc_fast");
		const hook = (id: string, url: string, type: computeSchema.EventType): StoredWebhook => ({
			id,
			accountId: "acc_1",
			name: id,
			url,
			events: [type],
			enabled: true,
			createdAt: NOW,
			secret: newWebhookSecret(),
			consecutiveFailures: 0,
		});
		await store.webhooks.put(hook("whk_slow", "https://slow.example/in", "sandbox.running"));
		await store.webhooks.put(hook("whk_quick", "https://quick.example/in", "sandbox.stopped"));
		const sent: string[] = [];
		let release: (() => void) | undefined;
		const wakes: number[] = [];
		const dispatcher = createWebhookDispatcher({
			store,
			now: () => clock.now,
			wakeAt: (at) => void wakes.push(at),
			fetch: async (input) => {
				const { hostname } = new URL(new Request(input).url);
				sent.push(hostname);
				if (hostname === "slow.example")
					await new Promise<void>((resolve) => {
						release = resolve;
					});
				return new Response("", { status: 200 });
			},
		});
		dispatcher.start();
		await dispatcher.drain();
		await dispatcher.enqueue(event);
		await vi.waitFor(() => expect(sent).toEqual(["slow.example"]));
		await dispatcher.enqueue({ ...event, id: "evt_2", type: "sandbox.stopped" });
		// The wake it asked for joins the drain still sending, whose answer is all that wake has to go by.
		const joined = dispatcher.drain();
		await new Promise((resolve) => setTimeout(resolve, 5));
		wakes.length = 0;
		clock.now += 5_000;
		release?.();
		expect(await joined).toBeLessThanOrEqual(clock.now);
		await vi.waitFor(() => expect(wakes).toEqual([clock.now + 1_000]));
		await dispatcher.drain();
		expect(sent).toEqual(["slow.example", "quick.example"]);
		// And with nothing more queued, nothing more is due.
		expect(await dispatcher.drain()).toBe(Number.POSITIVE_INFINITY);
		dispatcher.stop();
	});

	it("ends a drain of an endpoint that doesn't answer after a while, leaving the rest due", async () => {
		const { store, sent, dispatcher } = await dispatcherWith([500], { takesMs: DELIVERY_TIMEOUT_MS });
		for (let at = 0; at < 20; at++) await dispatcher.enqueue({ ...event, id: `evt_${at}` });
		await dispatcher.drain();
		expect(DELIVERY_TIMEOUT_MS).toBeGreaterThanOrEqual(DRAIN_MS);
		expect(sent.length).toBeLessThanOrEqual(2);
		expect((await store.deliveries.list({ attempts: 0 })).length).toBe(20 - sent.length);
		expect(await dispatcher.dueAt()).toBe(NOW);
	});

	it("does not overlap or stack drains when drain() is called while one is running", async () => {
		const store = await openAccounts(createMemoryStore(), "acc_1", "acc_slow", "acc_fast");
		const clock = { now: NOW };
		await store.webhooks.put({
			id: "whk_1",
			accountId: "acc_1",
			name: "hook",
			url: "https://hooks.example/in",
			events: ["sandbox.running"],
			enabled: true,
			createdAt: NOW,
			secret: newWebhookSecret(),
			consecutiveFailures: 0,
		});
		let listCalls = 0;
		const countedStore: ComputeStore = {
			...store,
			listDueDeliveries: (at, limit) => {
				listCalls++;
				return store.listDueDeliveries(at, limit);
			},
		};
		let releaseFetch!: () => void;
		const dispatcher = createWebhookDispatcher({
			store: countedStore,
			now: () => clock.now,
			fetch: async () => {
				await new Promise<void>((resolve) => {
					releaseFetch = resolve;
				});
				return new Response("", { status: 200 });
			},
		});
		await dispatcher.enqueue(event);
		const first = dispatcher.drain();
		const second = dispatcher.drain();
		expect(second).toBe(first);
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(listCalls).toBe(1);
		releaseFetch();
		await first;
		// After the drain completes, no queued backlog drains run on their own.
		await new Promise((resolve) => setTimeout(resolve, 15));
		expect(listCalls).toBe(1);
	});

	it("reads only due deliveries and prunes expired finished deliveries in small batches across stores", {
		timeout: 60_000,
	}, async () => {
		for (const kind of testDatabaseKinds()) {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const sql = await openAccounts(createSqlComputeStore(database.driver), "acc_1");
			const fullPendingReads: unknown[] = [];
			const watched: ComputeStore = {
				...sql,
				deliveries: {
					...sql.deliveries,
					list: (where, anyOf) => {
						fullPendingReads.push({ where, anyOf });
						return sql.deliveries.list(where, anyOf);
					},
				},
			};
			const clock = { now: NOW };
			await watched.webhooks.put({
				id: "whk_1",
				accountId: "acc_1",
				name: "hook",
				url: "https://hooks.example/in",
				events: ["sandbox.running"],
				enabled: true,
				createdAt: NOW - 40 * 86_400_000,
				secret: newWebhookSecret(),
				consecutiveFailures: 0,
			});
			// Pending due hours later, pending due now, 3 expired finished, 1 recent finished, 1 old pending.
			const make = (
				id: string,
				state: "pending" | "delivered" | "failed",
				createdAt: number,
				nextAttemptAt?: number,
			) => ({
				id,
				webhookId: "whk_1",
				accountId: "acc_1",
				eventId: `evt_${id}`,
				eventType: "sandbox.running" as const,
				state,
				attempts: 0,
				createdAt,
				...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
				body: "{}",
				history: [],
			});
			await watched.deliveries.put(make("dlv_future", "pending", NOW, NOW + 6 * 3_600_000));
			await watched.deliveries.put(make("dlv_due", "pending", NOW, NOW));
			await watched.deliveries.put(
				make("dlv_old_pending", "pending", NOW - DELIVERY_RETENTION_MS - 10_000, NOW + 3_600_000),
			);
			await watched.deliveries.put(make("dlv_recent", "delivered", NOW - 1_000));

			const sentIds: string[] = [];
			const dispatcher = createWebhookDispatcher({
				store: watched,
				now: () => clock.now,
				fetch: async (_input, init) => {
					sentIds.push(new Headers(init?.headers).get("webhook-id") ?? "");
					return new Response("", { status: 200 });
				},
			});

			fullPendingReads.splice(0);
			await dispatcher.drain();
			expect(fullPendingReads).toEqual([]);
			expect(sentIds).toEqual(["evt_dlv_due"]);
		}
	});

	it("delivers to a healthy endpoint behind 100 due deliveries for a slow endpoint in the same drain", {
		timeout: 60_000,
	}, async () => {
		const stores: { readonly name: string; readonly open: () => Promise<ComputeStore> }[] = [
			{ name: "memory", open: async () => createMemoryStore() },
			...testDatabaseKinds().map((kind) => ({
				name: kind.name,
				open: async () => {
					const database = await kind.open();
					cleanups.push(() => database.close());
					await migrateComputeStore(database.driver);
					return createSqlComputeStore(database.driver);
				},
			})),
		];
		for (const each of stores) {
			const store = await openAccounts(await each.open(), "acc_slow", "acc_fast");
			const secret = newWebhookSecret();
			await store.webhooks.put({
				id: "whk_slow",
				accountId: "acc_slow",
				name: "slow",
				url: "https://slow.example/hook",
				events: ["sandbox.running"],
				enabled: true,
				createdAt: NOW - 10_000,
				secret,
				consecutiveFailures: 0,
			});
			await store.webhooks.put({
				id: "whk_fast",
				accountId: "acc_fast",
				name: "fast",
				url: "https://fast.example/hook",
				events: ["sandbox.running"],
				enabled: true,
				createdAt: NOW - 10_000,
				secret,
				consecutiveFailures: 0,
			});
			// 100 due deliveries for the slow endpoint queued earlier than 1 due delivery for the healthy endpoint.
			for (let i = 0; i < 100; i += 1) {
				await store.deliveries.put({
					id: `dlv_slow_${String(i).padStart(3, "0")}`,
					webhookId: "whk_slow",
					accountId: "acc_slow",
					eventId: `evt_slow_${i}`,
					eventType: "sandbox.running",
					state: "pending",
					attempts: 0,
					createdAt: NOW - 2_000 + i,
					nextAttemptAt: NOW - 2_000 + i,
					body: "{}",
					history: [],
				});
			}
			await store.deliveries.put({
				id: "dlv_fast_000",
				webhookId: "whk_fast",
				accountId: "acc_fast",
				eventId: "evt_fast_0",
				eventType: "sandbox.running",
				state: "pending",
				attempts: 0,
				createdAt: NOW - 100,
				nextAttemptAt: NOW - 100,
				body: "{}",
				history: [],
			});

			let releaseSlow!: () => void;
			const slowReleased = new Promise<void>((resolve) => {
				releaseSlow = resolve;
			});
			let fastDelivered!: () => void;
			const fastDone = new Promise<void>((resolve) => {
				fastDelivered = resolve;
			});
			let slowStarted = 0;
			let slowMaxInFlight = 0;
			let slowInFlight = 0;
			const dispatcher = createWebhookDispatcher({
				store,
				now: () => NOW,
				fetch: async (input) => {
					const url = new Request(input).url;
					if (url.includes("slow.example")) {
						slowStarted += 1;
						slowInFlight += 1;
						slowMaxInFlight = Math.max(slowMaxInFlight, slowInFlight);
						await slowReleased;
						slowInFlight -= 1;
						return new Response("", { status: 200 });
					}
					fastDelivered();
					return new Response("", { status: 200 });
				},
			});

			const draining = dispatcher.drain();
			await Promise.race([
				fastDone,
				new Promise<never>((_, reject) =>
					setTimeout(() => reject(new Error(`${each.name}: healthy endpoint starved behind slow backlog`)), 5_000),
				),
			]);
			// The healthy one may be done before the first slow one is sent.
			await vi.waitFor(() => expect(slowStarted, each.name).toBeGreaterThan(0));
			expect(slowMaxInFlight, each.name).toBeLessThanOrEqual(4);
			releaseSlow();
			await draining;
			expect((await store.deliveries.get("dlv_fast_000"))?.state, each.name).toBe("delivered");
		}
	});

	it("re-reads mutable webhook settings at dispatch time and enforces per-endpoint cap on changed URLs", {
		timeout: 60_000,
	}, async () => {
		for (const kind of testDatabaseKinds()) {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const store = await openAccounts(createSqlComputeStore(database.driver), "acc_1", "acc_2");
			const clock = { now: NOW };
			const oldSecret = newWebhookSecret();
			const rotatedSecret = newWebhookSecret();
			const urlA = "https://a.example/hook";
			const urlB = "https://b.example/hook";

			// Part 1: disabling a webhook mid-drain suppresses queued attempts, while test() still sends.
			await store.webhooks.put({
				id: "whk_dis",
				accountId: "acc_1",
				name: "disable-mid-drain",
				url: urlA,
				events: ["sandbox.running"],
				enabled: true,
				createdAt: NOW,
				secret: oldSecret,
				consecutiveFailures: 0,
			});
			const makeDelivery = (id: string, webhookId: string, eventId: string, attempts = 0) => ({
				id,
				webhookId,
				accountId: "acc_1",
				eventId,
				eventType: "sandbox.running" as const,
				state: "pending" as const,
				attempts,
				nextAttemptAt: NOW,
				createdAt: NOW,
				body: JSON.stringify({ ...event, id: eventId }),
				history: [],
			});
			await store.deliveries.put(makeDelivery("dlv_dis_1", "whk_dis", "evt_dis_1"));
			await store.deliveries.put(makeDelivery("dlv_dis_2", "whk_dis", "evt_dis_2"));

			let releaseFirst!: () => void;
			let firstStarted!: () => void;
			const firstInFlight = new Promise<void>((resolve) => {
				firstStarted = resolve;
			});
			const sentDisabled: Sent[] = [];
			const dispatcherA = createWebhookDispatcher({
				store,
				now: () => clock.now,
				maxConcurrency: 3,
				maxPerEndpoint: 1,
				fetch: async (input, init) => {
					const req = new Request(input, init);
					sentDisabled.push({ url: req.url, headers: req.headers, body: await req.text() });
					if (req.headers.get("webhook-id") === "evt_dis_1") {
						firstStarted();
						await new Promise<void>((resolve) => {
							releaseFirst = resolve;
						});
					}
					return new Response("", { status: 200 });
				},
			});

			const drainA = dispatcherA.drain();
			await firstInFlight;
			await store.webhooks.update("whk_dis", (current) => ({ ...current, enabled: false }));
			releaseFirst();
			await drainA;

			expect(sentDisabled.map((s) => s.headers.get("webhook-id"))).toEqual(["evt_dis_1"]);
			const secondStored = await store.deliveries.get("dlv_dis_2");
			expect(secondStored?.state).toBe("failed");
			expect(secondStored?.lastError).toBe("The webhook is disabled");
			// Explicit test() still sends to a disabled webhook.
			const testResult = await dispatcherA.test("whk_dis");
			expect(testResult.state).toBe("delivered");
			expect(sentDisabled).toHaveLength(2);

			// Part 2: changing URL and rotating secret mid-drain uses the new URL/secret and respects maxPerEndpoint on urlB.
			await store.webhooks.put({
				id: "whk_rot",
				accountId: "acc_1",
				name: "rotate-mid-drain",
				url: urlA,
				events: ["sandbox.running"],
				enabled: true,
				createdAt: NOW,
				secret: oldSecret,
				consecutiveFailures: 0,
			});
			await store.webhooks.put({
				id: "whk_b",
				accountId: "acc_2",
				name: "endpoint-b",
				url: urlB,
				events: ["sandbox.running"],
				enabled: true,
				createdAt: NOW,
				secret: oldSecret,
				consecutiveFailures: 0,
			});
			await store.deliveries.put(makeDelivery("dlv_rot_1", "whk_rot", "evt_rot_1"));
			await store.deliveries.put(makeDelivery("dlv_b_1", "whk_b", "evt_b_1"));
			await store.deliveries.put(makeDelivery("dlv_rot_2", "whk_rot", "evt_rot_2"));

			let releaseRot1!: () => void;
			let releaseB1!: () => void;
			let rot1Started!: () => void;
			let b1Started!: () => void;
			const bothStarted = Promise.all([
				new Promise<void>((resolve) => {
					rot1Started = resolve;
				}),
				new Promise<void>((resolve) => {
					b1Started = resolve;
				}),
			]);
			let inFlightB = 0;
			let peakB = 0;
			const sentRotated: Sent[] = [];
			const dispatcherB = createWebhookDispatcher({
				store,
				now: () => clock.now,
				maxConcurrency: 3,
				maxPerEndpoint: 1,
				fetch: async (input, init) => {
					const req = new Request(input, init);
					const id = req.headers.get("webhook-id") ?? "";
					const body = await req.text();
					sentRotated.push({ url: req.url, headers: req.headers, body });
					if (req.url === urlB) {
						inFlightB++;
						peakB = Math.max(peakB, inFlightB);
					}
					try {
						if (id === "evt_rot_1") {
							rot1Started();
							await new Promise<void>((resolve) => {
								releaseRot1 = resolve;
							});
						} else if (id === "evt_b_1") {
							b1Started();
							await new Promise<void>((resolve) => {
								releaseB1 = resolve;
							});
						}
						return new Response("", { status: 200 });
					} finally {
						if (req.url === urlB) inFlightB--;
					}
				},
			});

			const drainB = dispatcherB.drain();
			await bothStarted;
			await store.webhooks.update("whk_rot", (current) => ({ ...current, url: urlB, secret: rotatedSecret }));
			// Releasing urlA frees whk_rot's old endpoint, but urlB is still saturated by dlv_b_1.
			releaseRot1();
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(sentRotated.find((s) => s.headers.get("webhook-id") === "evt_rot_2")).toBeUndefined();
			releaseB1();
			await drainB;

			expect(peakB).toBe(1);
			const third = sentRotated.find((s) => s.headers.get("webhook-id") === "evt_rot_2");
			expect(third?.url).toBe(urlB);
			expect(
				third !== undefined && (await verifyWebhook(rotatedSecret, third.headers, third.body, { now: clock.now })),
			).toBe(true);
			expect(
				third !== undefined && (await verifyWebhook(oldSecret, third.headers, third.body, { now: clock.now })),
			).toBe(false);
		}
	});

	it("orders webhook bookkeeping atomically across concurrent completions and separate SQL dispatchers", {
		timeout: 60_000,
	}, async () => {
		for (const kind of testDatabaseKinds()) {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const sql = await openAccounts(createSqlComputeStore(database.driver), "acc_1");

			const runCase = async (order: "success-then-failure" | "failure-then-success") => {
				const webhookId = `whk_${order}`;
				const initialSecret = newWebhookSecret();
				const rotatedSecret = newWebhookSecret();
				await sql.webhooks.put({
					id: webhookId,
					accountId: "acc_1",
					name: order,
					url: `https://hooks.example/${order}`,
					events: ["sandbox.running"],
					enabled: true,
					createdAt: NOW,
					secret: initialSecret,
					consecutiveFailures: DISABLE_AFTER_FAILURES - 1,
				});
				const make = (id: string, eventId: string, attempts: number, claimId: string) => ({
					id,
					webhookId,
					accountId: "acc_1",
					eventId,
					eventType: "sandbox.running" as const,
					state: "pending" as const,
					attempts,
					nextAttemptAt: NOW + 30_000,
					createdAt: NOW,
					body: JSON.stringify({ ...event, id: eventId }),
					history: [],
					claimId,
				});
				const idSuccess = `dlv_ok_${order}`;
				const idFail = `dlv_fail_${order}`;
				await sql.deliveries.put(make(idSuccess, `evt_ok_${order}`, 0, `clm_ok_${order}`));
				await sql.deliveries.put(make(idFail, `evt_fail_${order}`, RETRY_DELAYS_MS.length, `clm_fail_${order}`));

				// Gate the two dispatchers' `completeDelivery` calls so we can deliberately force either commit order
				// even when the earlier-finished HTTP attempt (t=1000) commits after the later one (t=1001).
				let gateFirst!: () => void;
				let gateSecond!: () => void;
				let firstEntered!: () => void;
				let secondEntered!: () => void;
				const firstAtCommit = new Promise<void>((resolve) => {
					firstEntered = resolve;
				});
				const secondAtCommit = new Promise<void>((resolve) => {
					secondEntered = resolve;
				});
				const firstGate = new Promise<void>((resolve) => {
					gateFirst = resolve;
				});
				const secondGate = new Promise<void>((resolve) => {
					gateSecond = resolve;
				});
				const completeDelivery = sql.completeDelivery;
				const delayedStore = (which: "first" | "second"): ComputeStore => ({
					...sql,
					completeDelivery: async (deliveryId, whId, apply) => {
						if (which === "first") {
							firstEntered();
							await firstGate;
						} else {
							secondEntered();
							await secondGate;
						}
						return completeDelivery(deliveryId, whId, apply);
					},
				});

				// Two separate dispatchers sharing the same SQL database (as two gateway replicas would).
				const successClock = NOW + 1_000;
				const failureClock = NOW + 1_001;
				const dispatcherOk = createWebhookDispatcher({
					store: delayedStore("first"),
					now: () => successClock,
					fetch: async () => new Response("", { status: 200 }),
				});
				const dispatcherFail = createWebhookDispatcher({
					store: delayedStore("second"),
					now: () => failureClock,
					fetch: async () => new Response("", { status: 500 }),
				});

				// Let dispatcherOk claim idSuccess and reach its commit gate before making idFail due for dispatcherFail.
				await sql.deliveries.update(idSuccess, (d) => ({ ...d, nextAttemptAt: successClock, claimId: undefined }));
				const okRun = dispatcherOk.drain();
				await firstAtCommit;
				await sql.deliveries.update(idFail, (d) => ({ ...d, nextAttemptAt: failureClock, claimId: undefined }));
				const failRun = dispatcherFail.drain();
				await secondAtCommit;

				// Rotate the secret while both completions are waiting to commit; it must be preserved either way.
				await sql.webhooks.update(webhookId, (current) => ({ ...current, secret: rotatedSecret }));

				if (order === "success-then-failure") {
					gateFirst();
					await okRun;
					gateSecond();
					await failRun;
					const hook = await sql.webhooks.get(webhookId);
					const dlvOk = await sql.deliveries.get(idSuccess);
					const dlvFail = await sql.deliveries.get(idFail);
					expect(dlvOk?.state).toBe("delivered");
					expect(dlvFail?.state).toBe("failed");
					expect(hook?.enabled).toBe(true);
					expect(hook?.consecutiveFailures).toBe(1);
					expect(hook?.lastDelivery).toEqual({ at: failureClock, ok: false, status: 500 });
					expect(hook?.secret).toBe(rotatedSecret);
				} else {
					// Failure (t=1001) commits first -> 5th failure disables webhook; success (t=1000) commits second ->
					// resets streak to 0, keeps enabled: false, and keeps lastDelivery.at monotonic (1001, not 1000).
					gateSecond();
					await failRun;
					gateFirst();
					await okRun;
					const hook = await sql.webhooks.get(webhookId);
					const dlvOk = await sql.deliveries.get(idSuccess);
					const dlvFail = await sql.deliveries.get(idFail);
					expect(dlvFail?.state).toBe("failed");
					expect(dlvOk?.state).toBe("delivered");
					expect(hook?.enabled).toBe(false);
					expect(hook?.consecutiveFailures).toBe(0);
					expect(hook?.lastDelivery).toEqual({ at: failureClock, ok: true, status: 200 });
					expect(dlvOk?.deliveredAt).toBe(failureClock);
					expect(hook?.secret).toBe(rotatedSecret);
				}
			};

			await runCase("success-then-failure");
			await runCase("failure-then-success");
		}
	});
});

/** What the driver under a SQL store was asked: one `query` or `batch` is one request to the database. */
interface Requests {
	queries: number;
	batches: number;
}

const FAILS = { sql: "SELECT no_such_column FROM no_such_table" };

/**
 * A fresh SQL store over `kind`, counting its requests in `requests`; with `interrupt.next` set, its next write fails
 * after its own statements have run (a batch, or a write `query` run in a transaction), so the transaction rolls them
 * back (as `sticky-disks.test.ts`'s).
 */
async function sqlStore(
	kind: TestDatabaseKind,
	interrupt: { next: boolean },
	requests: Requests,
): Promise<ComputeStore> {
	const database = await kind.open();
	cleanups.push(() => database.close());
	await migrateComputeStore(database.driver);
	const driver: SqlDriver = {
		dialect: database.driver.dialect,
		async query(text, params) {
			requests.queries += 1;
			if (!interrupt.next || !/^\s*(WITH|INSERT)\b/i.test(text)) return database.driver.query(text, params);
			interrupt.next = false;
			await database.driver.batch([{ sql: text, params }, FAILS]);
			return [];
		},
		async batch(statements) {
			requests.batches += 1;
			if (!interrupt.next) return database.driver.batch(statements);
			interrupt.next = false;
			await database.driver.batch([...statements, FAILS]);
		},
		...(database.driver.batchQuery === undefined
			? {}
			: {
					async batchQuery(statements) {
						requests.batches += 1;
						const failing = interrupt.next ? [FAILS] : [];
						interrupt.next = false;
						return database.driver.batchQuery!([...statements, ...failing]);
					},
				}),
	};
	return createSqlComputeStore(driver);
}

/**
 * A gateway over `store` that dies at `dies`: after the event's write has landed, or after its deliveries are queued
 * and before its outbox record is cleared. From then on, everything it writes fails.
 */
function dyingGateway(store: ComputeStore, dies: "after the event" | "after its deliveries"): ComputeStore {
	let dead = false;
	const died = async (): Promise<never> => {
		throw new Error("the gateway died");
	};
	return {
		...store,
		eventWrites: {
			async put(events) {
				const written = await store.eventWrites.put(events);
				if (dies === "after the event") dead = true;
				return written;
			},
		},
		deliveries: {
			...store.deliveries,
			insert: async (delivery) => (dead ? died() : store.deliveries.insert(delivery)),
		},
		eventOutbox: {
			...store.eventOutbox,
			delete: async (id) => (dead || dies === "after its deliveries" ? died() : store.eventOutbox.delete(id)),
		},
	};
}

/** What `emit` in `events.ts` does with an event: its write, and its deliveries queued if that is what stored it. */
async function emit(store: ComputeStore, dispatcher: WebhookDispatcher, stored = event) {
	const [written] = await store.eventWrites.put([stored]);
	if (written !== undefined) await dispatcher.enqueue(stored, written.wanted).catch(() => undefined);
}

const STORES: readonly { readonly name: string; readonly kind?: TestDatabaseKind }[] = [
	{ name: "the memory store" },
	// Postgres too, where KANTEL_TEST_POSTGRES_URL names one.
	...testDatabaseKinds().map((kind) => ({ name: `a SQL store on ${kind.name}`, kind })),
];

for (const each of STORES) {
	const timeout = each.kind?.testTimeoutMs === undefined ? {} : { timeout: each.kind.testTimeoutMs };
	const interrupt = { next: false };
	const requests: Requests = { queries: 0, batches: 0 };
	const open = async (): Promise<ComputeStore> =>
		openAccounts(
			each.kind === undefined ? createMemoryStore() : await sqlStore(each.kind, interrupt, requests),
			"acc_1",
			"acc_2",
			"acc_10",
		);

	/** A store with two webhooks that take `sandbox.running`, and dispatchers sending to a fake endpoint. */
	async function setUp() {
		const store = await open();
		const clock = { now: NOW };
		const secret = newWebhookSecret();
		const hook = (id: string): StoredWebhook => ({
			id,
			accountId: "acc_1",
			name: id,
			url: `https://hooks.example/${id}`,
			events: ["sandbox.running"],
			enabled: true,
			createdAt: NOW,
			secret,
			consecutiveFailures: 0,
		});
		await store.webhooks.put(hook("whk_1"));
		await store.webhooks.put(hook("whk_2"));
		const sent: Sent[] = [];
		const fakeFetch: typeof fetch = async (input, init) => {
			const request = new Request(input, init);
			sent.push({ url: request.url, headers: request.headers, body: await request.text() });
			return new Response("", { status: 200 });
		};
		const dispatcherOver = (over: ComputeStore) =>
			createWebhookDispatcher({ store: over, fetch: fakeFetch, now: () => clock.now });
		return { store, clock, secret, sent, hook, dispatcherOver };
	}

	describe(`an event's webhooks in ${each.name}`, timeout, () => {
		it("are delivered by a fresh dispatcher when the gateway died between storing the event and queueing them", async () => {
			const { store, clock, secret, sent, dispatcherOver } = await setUp();
			const gateway = dyingGateway(store, "after the event");
			await emit(gateway, dispatcherOver(gateway));
			expect(await store.events.get(event.id)).toEqual(event);
			expect(await store.deliveries.list()).toEqual([]);
			expect(await store.eventOutbox.get(event.id)).toMatchObject({ id: event.id, accountId: "acc_1" });

			// Two fresh gateways leave it to the one that stored it for the grace period, then queue it once between them.
			const [b, c] = [dispatcherOver(store), dispatcherOver(store)];
			await Promise.all([b.drain(), c.drain()]);
			expect(sent).toEqual([]);
			clock.now += OUTBOX_GRACE_MS;
			await Promise.all([b.drain(), c.drain()]);
			expect(sent.map((one) => one.url).sort()).toEqual(["https://hooks.example/whk_1", "https://hooks.example/whk_2"]);
			expect(await store.eventOutbox.get(event.id)).toBeUndefined();
			// Signed with the event's ID as `webhook-id`, as before the crash, so a receiver drops a duplicate by it.
			for (const one of sent) {
				expect(one.headers.get("webhook-id")).toBe(event.id);
				expect(JSON.parse(one.body)).toEqual(event);
				expect(await verifyWebhook(secret, one.headers, one.body, { now: clock.now })).toBe(true);
			}
			const delivered = await store.deliveries.list({ eventId: event.id });
			expect(delivered.map((delivery) => delivery.state)).toEqual(["delivered", "delivered"]);

			// Nothing more later, or when it is queued again.
			clock.now += OUTBOX_GRACE_MS;
			expect(await b.enqueue(event)).toEqual([]);
			await Promise.all([b.drain(), c.drain()]);
			expect(sent).toHaveLength(2);
		});

		it("are queued once when the gateway died after queueing them, before clearing the outbox", async () => {
			const { store, clock, sent, dispatcherOver } = await setUp();
			const gateway = dyingGateway(store, "after its deliveries");
			await emit(gateway, dispatcherOver(gateway));
			expect(await store.deliveries.list({ eventId: event.id })).toHaveLength(2);
			expect(await store.eventOutbox.get(event.id)).toBeDefined();
			clock.now += OUTBOX_GRACE_MS;
			await dispatcherOver(store).drain();
			expect(await store.eventOutbox.get(event.id)).toBeUndefined();
			expect(await store.deliveries.list({ eventId: event.id })).toHaveLength(2);
			expect(sent).toHaveLength(2);
		});

		it("are queued once for an event stored again under its ID", async () => {
			const { store, sent, dispatcherOver } = await setUp();
			const dispatcher = dispatcherOver(store);
			await emit(store, dispatcher);
			await emit(store, dispatcher, { ...event, createdAt: NOW + 1 });
			const queued = await store.deliveries.list({ eventId: event.id });
			expect(queued.map((delivery) => delivery.id).sort()).toEqual(
				[await deliveryId(event.id, "whk_1"), await deliveryId(event.id, "whk_2")].sort(),
			);
			expect(await store.eventOutbox.get(event.id)).toBeUndefined();
			await dispatcher.drain();
			await dispatcher.drain();
			expect(sent).toHaveLength(2);
		});

		it("are written for a batch in one request, which tells each new event from one stored already", async () => {
			const { store, hook, clock, sent, dispatcherOver } = await setUp();
			const one = (id: string, type: StoredEvent["type"] = "sandbox.running", createdAt = NOW) => ({
				...event,
				id,
				type,
				createdAt,
			});
			// The first told by a gateway that died before it queued it; the second queued; the third wanted by nobody then.
			await store.eventWrites.put([one("evt_died")]);
			await emit(store, dispatcherOver(store), one("evt_queued"));
			await store.eventWrites.put([one("evt_unwanted", "sandbox.stopped")]);
			await store.webhooks.put({ ...hook("whk_3"), events: ["sandbox.stopped"] });
			const died = await store.eventOutbox.get("evt_died");
			requests.queries = 0;
			requests.batches = 0;
			const written = await store.eventWrites.put([
				one("evt_died", "sandbox.running", NOW + 5),
				one("evt_new", "sandbox.running", NOW + 5),
				one("evt_queued", "sandbox.running", NOW + 5),
				one("evt_unwanted", "sandbox.stopped", NOW + 5),
				one("evt_paused", "sandbox.paused", NOW + 5),
			]);
			if (each.kind !== undefined) expect(requests.queries + requests.batches).toBe(1);
			expect(written.map((answer) => answer !== undefined)).toEqual([false, true, false, false, true]);
			expect(written[4]?.wanted).toEqual([]);
			expect((await store.events.list()).map(({ id, createdAt }) => [id, createdAt - NOW]).sort()).toEqual([
				["evt_died", 0],
				["evt_new", 5],
				["evt_paused", 5],
				["evt_queued", 0],
				["evt_unwanted", 0],
			]);
			// The first is a dispatcher's still, when it always was; nothing already queued, or wanted since, is queued again.
			expect(await store.eventOutbox.get("evt_died")).toEqual(died);
			expect((await store.eventOutbox.list()).map(({ id }) => id).sort()).toEqual(["evt_died", "evt_new"]);
			sent.length = 0;
			clock.now += OUTBOX_GRACE_MS + 5;
			await dispatcherOver(store).drain();
			const ids = sent.map((request) => request.headers.get("webhook-id")).sort();
			expect(ids.filter((id) => id !== "evt_queued")).toEqual(["evt_died", "evt_died", "evt_new", "evt_new"]);
		});

		it("are recorded in the outbox only for an event a webhook wants", async () => {
			const { store, hook, dispatcherOver } = await setUp();
			// An account whose ID starts with this one's, and a disabled webhook: neither wants the events below.
			await store.webhooks.put({ ...hook("whk_3"), accountId: "acc_10", events: ["sandbox.stopped"] });
			await store.webhooks.put({ ...hook("whk_4"), events: ["sandbox.paused"], enabled: false });
			for (const unwanted of [
				{ ...event, id: "evt_stopped", type: "sandbox.stopped" as const },
				{ ...event, id: "evt_paused", type: "sandbox.paused" as const },
				{ ...event, id: "evt_other", accountId: "acc_2" },
			]) {
				await store.eventWrites.put([unwanted]);
				expect(await store.events.get(unwanted.id)).toEqual(unwanted);
				expect(await store.eventOutbox.get(unwanted.id), unwanted.id).toBeUndefined();
			}
			await emit(store, dispatcherOver(store));
			expect(await store.deliveries.list({ eventId: event.id })).toHaveLength(2);
			expect(await store.eventOutbox.list()).toEqual([]);
		});

		if (each.kind !== undefined) {
			it("are recorded with the event, or neither is stored", async () => {
				const { store, dispatcherOver } = await setUp();
				interrupt.next = true;
				const written = store.eventWrites.put([event]);
				const queued = dispatcherOver(store).enqueue(event, written);
				await expect(written).rejects.toThrow();
				await expect(queued).rejects.toThrow();
				expect(await store.events.get(event.id)).toBeUndefined();
				expect(await store.eventOutbox.get(event.id)).toBeUndefined();
				expect(await store.deliveries.list()).toEqual([]);
			});

			it("are recorded with the event in one request to the database", async () => {
				const { store } = await setUp();
				const postgres = each.kind?.name.startsWith("Postgres") === true;
				requests.queries = 0;
				requests.batches = 0;
				await store.eventWrites.put([event]);
				expect(await store.eventOutbox.get(event.id)).toBeDefined();
				// Read back above: one query more. In Postgres the write is one statement, as a batch there is a request a statement.
				expect(requests).toEqual(postgres ? { queries: 2, batches: 0 } : { queries: 1, batches: 1 });
			});

			it("batches resolveHints in one query and claims deliveries with expected (no extra read)", async () => {
				const database = await each.kind!.open();
				cleanups.push(() => database.close());
				await migrateComputeStore(database.driver);
				const queries: { readonly sql: string; readonly params: readonly unknown[] }[] = [];
				const driver: SqlDriver = {
					dialect: database.driver.dialect,
					async query(sql, params = []) {
						queries.push({ sql, params });
						return database.driver.query(sql, params);
					},
					async batch(statements) {
						for (const s of statements) queries.push({ sql: s.sql, params: s.params ?? [] });
						return database.driver.batch(statements);
					},
					...(database.driver.batchQuery === undefined
						? {}
						: {
								async batchQuery(statements) {
									for (const s of statements) queries.push({ sql: s.sql, params: s.params ?? [] });
									return database.driver.batchQuery!(statements);
								},
							}),
				};
				const store = await openAccounts(createSqlComputeStore(driver), "acc_1");
				const clock = 1_800_000_000_000;
				const hookCount = 12;
				for (let i = 0; i < hookCount; i++) {
					const webhookId = `whk_batch_${i}`;
					await store.webhooks.put({
						id: webhookId,
						accountId: "acc_1",
						name: `hook-${i}`,
						url: `https://hook-${i}.example.test/events`,
						events: ["sandbox.running"],
						secret: "whsec_test",
						enabled: true,
						consecutiveFailures: 0,
						createdAt: clock,
					});
					await store.deliveries.put({
						id: `dlv_batch_${i}`,
						webhookId,
						accountId: "acc_1",
						eventId: `evt_batch_${i}`,
						eventType: "sandbox.running",
						body: JSON.stringify({ id: `evt_batch_${i}` }),
						state: "pending",
						attempts: 0,
						nextAttemptAt: clock - 1,
						history: [],
						createdAt: clock,
					});
				}
				const dispatcher = createWebhookDispatcher({
					store,
					now: () => clock,
					fetch: async () => new Response(null, { status: 204 }),
				});
				queries.length = 0;
				await dispatcher.drain();

				// resolveHints fetched all 12 webhooks in one batched `IN (...)` query, not 12 sequential `get` calls.
				const batchedHintQueries = queries.filter(
					(q) => q.sql.includes("kind = 'webhooks'") && q.sql.includes("id IN ("),
				);
				expect(batchedHintQueries).toHaveLength(1);
				// Each delivery was claimed via UPDATE_IF_SAME (`expected`), with zero extra SELECT version, data reads on deliveries.
				const deliveryVersionReads = queries.filter(
					(q) => q.sql.includes("SELECT version, data") && q.params[0] === "deliveries",
				);
				expect(deliveryVersionReads).toHaveLength(0);
				if (database.driver.dialect === "sqlite") {
					// completeDelivery checks the RETURNING rows from batchQuery instead of issuing a trailing SELECT.
					const deliverySelects = queries.filter(
						(q) => q.sql.includes("SELECT data, version") && q.params[0] === "deliveries",
					);
					expect(deliverySelects).toHaveLength(hookCount);
				}
				for (let i = 0; i < hookCount; i++) {
					expect((await store.deliveries.get(`dlv_batch_${i}`))?.state).toBe("delivered");
				}
			});
		}
	});
}
