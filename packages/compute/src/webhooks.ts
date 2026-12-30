/**
 * Webhooks signed as Standard Webhooks are: `webhook-id` (the event's ID), `webhook-timestamp` (Unix seconds) and
 * `webhook-signature` (`v1,` and the base64 HMAC-SHA256 of `id.timestamp.body`, keyed with the base64-decoded secret
 * after its `whsec_`). The dispatcher queues a delivery per subscribed webhook for each event, sends it with a 10 s
 * timeout, and retries a failure after 5 s, 30 s, 2 min, 10 min, 1 h, 6 h and 12 h (8 attempts), then marks it failed.
 * A webhook whose deliveries fail every attempt `DISABLE_AFTER_FAILURES` times in a row is disabled.
 *
 * Every stored event is delivered, even when the gateway that stored it dies before queueing its deliveries: an event is
 * written with its outbox record (`EventWrites.put`), which `enqueue` deletes only once the deliveries are queued, and
 * `drain()` queues the deliveries of any record still there `OUTBOX_GRACE_MS` after its event, on whichever gateway gets
 * there first. A delivery's ID comes from its event's and its webhook's (`deliveryId`) and is inserted only when absent,
 * so queueing an event again (that, a retry or an event stored again under its ID) adds no delivery. Receivers drop
 * duplicates by `webhook-id`, the event's ID, the same on every attempt and every redelivery.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import {
	type ComputeStore,
	type StoredDelivery,
	type StoredEventOutbox,
	type StoredWebhook,
	webhookWants,
} from "./store.ts";
import { base64ToBytes, bytesToBase64, randomId } from "./util.ts";

export const WEBHOOK_SECRET_PREFIX = "whsec_";
/** The waits before each retry; a delivery has one attempt more than this has entries. */
export const RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 120_000, 600_000, 3_600_000, 21_600_000, 43_200_000];
export const DELIVERY_TIMEOUT_MS = 10_000;
/** Extra margin added to `timeoutMs` when claiming a delivery so another dispatcher doesn't race a live attempt. */
export const DELIVERY_CLAIM_GRACE_MS = 5_000;
/** How long finished deliveries stay in the store: matches the 30-day window `listWebhookDeliveries` answers. */
export const DELIVERY_RETENTION_MS = 30 * 86_400_000;
/** Default concurrency caps during one drain: keeps overall open sockets within Cloudflare Workers' 6-connection cap. */
export const DEFAULT_MAX_CONCURRENCY = 6;
export const DEFAULT_MAX_PER_ENDPOINT = 2;
/** Maximum due deliveries pulled per drain pass, and maximum expired finished deliveries pruned per pass. */
export const DEFAULT_DRAIN_BATCH = 64;
export const DEFAULT_PRUNE_BATCH = 100;
/** Minimum gap between idle prune checks once caught up, so 1 s ticks don't query when nothing is expired. */
const PRUNE_INTERVAL_MS = 60_000;
/** Deliveries in a row that fail every attempt before the webhook is disabled. */
export const DISABLE_AFTER_FAILURES = 5;
/** The default tolerance `verifyWebhook` allows between the timestamp and now. */
export const DEFAULT_TOLERANCE_SECONDS = 300;
/**
 * How long an event's outbox record is left to the gateway that stored it before `drain()` queues its deliveries, and
 * how long a dispatcher that does holds it. Queueing normally takes milliseconds; a slower one queued twice adds nothing.
 */
export const OUTBOX_GRACE_MS = 30_000;

/** The ID of `eventId`'s delivery to `webhookId`: the same every time, so an event is queued to a webhook once. */
export async function deliveryId(eventId: string, webhookId: string): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${eventId}\n${webhookId}`)),
	);
	return `dlv_${[...digest.subarray(0, 12)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** A new signing secret: `whsec_` and 24 random bytes in base64. */
export const newWebhookSecret = (): string =>
	`${WEBHOOK_SECRET_PREFIX}${bytesToBase64(crypto.getRandomValues(new Uint8Array(24)))}`;

async function hmacBase64(secret: string, message: string): Promise<string> {
	const raw = secret.startsWith(WEBHOOK_SECRET_PREFIX) ? secret.slice(WEBHOOK_SECRET_PREFIX.length) : secret;
	const key = await crypto.subtle.importKey("raw", base64ToBytes(raw), { name: "HMAC", hash: "SHA-256" }, false, [
		"sign",
	]);
	const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
	return bytesToBase64(signature);
}

function sameText(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let index = 0; index < a.length; index++) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
	return diff === 0;
}

/** The `webhook-signature` header for a delivery: `v1,` and the base64 HMAC-SHA256 of `id.timestamp.body`. */
export async function signWebhook(secret: string, id: string, timestamp: number, body: string): Promise<string> {
	return `v1,${await hmacBase64(secret, `${id}.${timestamp}.${body}`)}`;
}

export interface VerifyWebhookOptions {
	/** How far the timestamp may be from now. Default 300. */
	readonly toleranceSeconds?: number;
	/** Now, in epoch milliseconds. Default `Date.now()`. */
	readonly now?: number;
}

type HeaderSource = Headers | { readonly [name: string]: string | undefined };

function headerOf(headers: HeaderSource, name: string): string | undefined {
	if (headers instanceof Headers) return headers.get(name) ?? undefined;
	for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === name) return value;
	return undefined;
}

/**
 * Whether a delivery is signed with `secret` and its timestamp is within the tolerance. Compares in constant time, and
 * takes any of several space-separated signatures (as a sender does while rotating its secret).
 */
export async function verifyWebhook(
	secret: string,
	headers: HeaderSource,
	body: string,
	options: VerifyWebhookOptions = {},
): Promise<boolean> {
	const id = headerOf(headers, "webhook-id");
	const timestamp = headerOf(headers, "webhook-timestamp");
	const signatures = headerOf(headers, "webhook-signature");
	if (id === undefined || timestamp === undefined || signatures === undefined || !/^\d+$/.test(timestamp)) return false;
	const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
	if (Math.abs(nowSeconds - Number(timestamp)) > (options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS)) return false;
	let expected: string;
	try {
		expected = await hmacBase64(secret, `${id}.${timestamp}.${body}`);
	} catch {
		return false;
	}
	let ok = false;
	for (const candidate of signatures.split(" ")) {
		const comma = candidate.indexOf(",");
		if (comma < 0 || candidate.slice(0, comma) !== "v1") continue;
		if (sameText(candidate.slice(comma + 1), expected)) ok = true;
	}
	return ok;
}

/** A delivery as the API answers it. */
export function deliveryView(delivery: StoredDelivery): computeSchema.WebhookDelivery {
	return {
		id: delivery.id,
		webhookId: delivery.webhookId,
		eventId: delivery.eventId,
		eventType: delivery.eventType,
		state: delivery.state,
		attempts: delivery.attempts,
		createdAt: delivery.createdAt,
		...(delivery.lastStatus === undefined ? {} : { lastStatus: delivery.lastStatus }),
		...(delivery.lastError === undefined ? {} : { lastError: delivery.lastError }),
		...(delivery.nextAttemptAt === undefined ? {} : { nextAttemptAt: delivery.nextAttemptAt }),
		...(delivery.deliveredAt === undefined ? {} : { deliveredAt: delivery.deliveredAt }),
	};
}

export interface WebhookDispatcherOptions {
	readonly store: ComputeStore;
	/** Default the global `fetch`. */
	readonly fetch?: typeof fetch;
	/** Default `Date.now`. */
	readonly now?: () => number;
	/** Default 10 000. */
	readonly timeoutMs?: number;
	/** Maximum deliveries in flight across all endpoints at once. Default `DEFAULT_MAX_CONCURRENCY` (6). */
	readonly maxConcurrency?: number;
	/** Maximum deliveries in flight to one endpoint URL at once. Default `DEFAULT_MAX_PER_ENDPOINT` (2). */
	readonly maxPerEndpoint?: number;
	/** Maximum due deliveries read per drain pass. Default `DEFAULT_DRAIN_BATCH` (64). */
	readonly batchSize?: number;
	/** Maximum expired finished deliveries deleted per prune batch. Default `DEFAULT_PRUNE_BATCH` (100). */
	readonly pruneBatchSize?: number;
	/** How long finished deliveries are kept before pruning. Default `DELIVERY_RETENTION_MS` (30 days). */
	readonly retentionMs?: number;
}

export interface WebhookDispatcher {
	/**
	 * Queues a delivery of `event` to each of its account's enabled webhooks that wants it, unless one is queued already,
	 * then deletes the event's outbox record, and answers the deliveries it queued. With `written` (the event's own
	 * write), it looks the webhooks up meanwhile but queues nothing until that write has resolved, and nothing if it
	 * fails: a delivery never outlives an event that wasn't stored. Should it fail after the write, the outbox record
	 * stays, and `drain()` queues them.
	 */
	enqueue(event: computeSchema.Event, written?: Promise<unknown>): Promise<StoredDelivery[]>;
	/** Sends a signed `sandbox.created` event for a made-up sandbox to the webhook now, and answers the delivery. */
	test(webhookId: string): Promise<StoredDelivery>;
	/**
	 * Queues the deliveries of every event whose outbox record is `OUTBOX_GRACE_MS` old (its gateway never did), then
	 * attempts every delivery that is due by `now()`.
	 */
	drain(): Promise<void>;
	/** Drains every `intervalMs` (default 1000) until `stop`. */
	start(intervalMs?: number): void;
	stop(): void;
}

/** The dispatcher of an account's events to its webhooks. */
export function createWebhookDispatcher(options: WebhookDispatcherOptions): WebhookDispatcher {
	const { store } = options;
	const now = options.now ?? (() => Date.now());
	const doFetch: typeof fetch = options.fetch ?? globalThis.fetch;
	const timeoutMs = options.timeoutMs ?? DELIVERY_TIMEOUT_MS;
	const maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
	const maxPerEndpoint = Math.max(1, Math.min(maxConcurrency, options.maxPerEndpoint ?? DEFAULT_MAX_PER_ENDPOINT));
	const batchSize = Math.max(1, options.batchSize ?? DEFAULT_DRAIN_BATCH);
	const pruneBatchSize = Math.max(1, options.pruneBatchSize ?? DEFAULT_PRUNE_BATCH);
	const retentionMs = Math.max(0, options.retentionMs ?? DELIVERY_RETENTION_MS);
	let timer: ReturnType<typeof setInterval> | undefined;
	let activeDrain: Promise<void> | undefined;
	let lastPrunedAt: number | undefined;

	const newDelivery = async (webhook: StoredWebhook, event: computeSchema.Event): Promise<StoredDelivery> => ({
		id: await deliveryId(event.id, webhook.id),
		webhookId: webhook.id,
		accountId: webhook.accountId,
		eventId: event.id,
		eventType: event.type,
		state: "pending",
		attempts: 0,
		nextAttemptAt: now(),
		createdAt: now(),
		body: JSON.stringify(event),
		history: [],
	});

	/**
	 * One attempt of an already-claimed delivery; `force` sends to a disabled webhook too (a test). Every write is
	 * fenced by `delivery.claimId` so an attempt whose claim lapsed while its HTTP request hung never overwrites a
	 * later dispatcher's claim or completion, nor corrupts the webhook's consecutive failure count.
	 */
	async function attempt(
		delivery: StoredDelivery,
		force: boolean,
		cachedWebhook?: StoredWebhook | null,
	): Promise<StoredDelivery> {
		const webhook =
			cachedWebhook === undefined ? await store.webhooks.get(delivery.webhookId) : (cachedWebhook ?? undefined);
		if (webhook === undefined) {
			if (force) await store.deliveries.delete(delivery.id);
			else await store.deliveries.deleteIf(delivery.id, (current) => current.claimId === delivery.claimId);
			return delivery;
		}
		if (!webhook.enabled && !force) {
			const fenced = await store.deliveries.update(delivery.id, (current) => {
				if (current.state !== "pending" || current.claimId !== delivery.claimId) return undefined;
				const { claimId: _cleared, ...rest } = current;
				return {
					...rest,
					state: "failed",
					lastError: "The webhook is disabled",
					nextAttemptAt: undefined,
				};
			});
			return fenced ?? delivery;
		}
		const sentAt = now();
		const timestamp = Math.floor(sentAt / 1000);
		let status: number | undefined;
		let error: string | undefined;
		try {
			const response = await doFetch(webhook.url, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"user-agent": "Kantel-Webhooks/1",
					"webhook-id": delivery.eventId,
					"webhook-timestamp": String(timestamp),
					"webhook-signature": await signWebhook(webhook.secret, delivery.eventId, timestamp, delivery.body),
				},
				body: delivery.body,
				signal: AbortSignal.timeout(timeoutMs),
			});
			status = response.status;
			await response.body?.cancel().catch(() => undefined);
			if (status < 200 || status > 299) error = `The endpoint answered ${status}`;
		} catch (thrown) {
			error = thrown instanceof Error ? thrown.message : String(thrown);
		}
		const finishedAt = now();
		const ok = error === undefined;
		const finish = (current: StoredDelivery): StoredDelivery => {
			const { claimId: _cleared, ...rest } = current;
			const attempts = current.attempts + 1;
			const retryIn = RETRY_DELAYS_MS[attempts - 1];
			const state: StoredDelivery["state"] = ok ? "delivered" : retryIn === undefined ? "failed" : "pending";
			return {
				...rest,
				state,
				attempts,
				lastStatus: status,
				lastError: error,
				nextAttemptAt: state === "pending" && retryIn !== undefined ? finishedAt + retryIn : undefined,
				deliveredAt: ok ? finishedAt : undefined,
				history: [
					...current.history,
					{
						at: finishedAt,
						...(status === undefined ? {} : { status }),
						...(error === undefined ? {} : { error }),
					},
				],
			};
		};
		const updated = await store.deliveries.update(delivery.id, (current) => {
			if (current.claimId !== delivery.claimId) return undefined;
			if (!force && current.state !== "pending") return undefined;
			return finish(current);
		});
		if (updated === undefined) return delivery;
		// Only the bookkeeping is written, onto the webhook as it is now: a change or a secret rotation made while the
		// request was out stays, and a stale attempt whose fenced write lost never alters these counters.
		await store.webhooks.update(webhook.id, (current) => {
			const failures = ok
				? 0
				: updated.state === "failed"
					? current.consecutiveFailures + 1
					: current.consecutiveFailures;
			return {
				...current,
				lastDelivery: { at: finishedAt, ok, ...(status === undefined ? {} : { status }) },
				consecutiveFailures: failures,
				enabled: current.enabled && failures < DISABLE_AFTER_FAILURES,
			};
		});
		return updated;
	}

	/** When an outbox record is due to have its deliveries queued here: past its grace period, or its claim. */
	const outboxDue = (record: StoredEventOutbox) => record.claimedUntil ?? record.createdAt + OUTBOX_GRACE_MS;

	/** Queues the deliveries of events whose gateway didn't (it died, or failed to), each claimed at its own time. */
	async function queueStranded(): Promise<void> {
		const initialAt = now();
		const stranded = (await store.eventOutbox.list()).filter((record) => outboxDue(record) <= initialAt);
		for (const record of stranded) {
			try {
				const claimAt = now();
				// Claimed as deliveries are: another dispatcher then leaves it, and one that dies holding it lets it fall due again.
				const claimed = await store.eventOutbox.update(record.id, (current) =>
					outboxDue(current) <= claimAt ? { ...current, claimedUntil: claimAt + OUTBOX_GRACE_MS } : undefined,
				);
				if (claimed === undefined) continue;
				const event = await store.events.get(record.id);
				if (event !== undefined) await queueDeliveries(event, undefined);
				// Cleared even when nothing was queued (no webhook wants it now, or its event has gone with its account), but only
				// as this claim left it: one stored again since is its own gateway's to clear.
				await store.eventOutbox.deleteIf(record.id, (current) => current.claimedUntil === claimed.claimedUntil);
			} catch {
				// Left for a later drain, once its claim has lapsed.
			}
		}
	}

	/** Prunes a small batch of finished deliveries older than `retentionMs` (past what the API shows). */
	async function pruneExpired(): Promise<void> {
		const at = now();
		if (lastPrunedAt !== undefined && at - lastPrunedAt < PRUNE_INTERVAL_MS) return;
		const before = at - retentionMs;
		let removed = 0;
		if (store.pruneFinishedDeliveries !== undefined) {
			removed = await store.pruneFinishedDeliveries(before, pruneBatchSize);
		} else {
			const expired = (await store.deliveries.list(undefined, { state: ["delivered", "failed"] }))
				.filter((delivery) => delivery.createdAt < before)
				.slice(0, pruneBatchSize);
			for (const delivery of expired) {
				if (await store.deliveries.delete(delivery.id).catch(() => false)) removed++;
			}
		}
		// Only pause between checks once caught up; a full batch means more expired rows may wait for the next drain.
		if (removed < pruneBatchSize) lastPrunedAt = at;
	}

	/** Claims one due delivery at the current clock with a fresh claim ID, then sends it. */
	async function dispatchOne(delivery: StoredDelivery, webhook: StoredWebhook | null): Promise<void> {
		try {
			const claimAt = now();
			const claimId = randomId("clm");
			// Claimed right before sending, at its own time (not a shared batch timestamp that can lapse mid-batch), with a
			// unique claim ID that fences completion if this attempt later stalls past the lease.
			const claimed = await store.deliveries.update(delivery.id, (current) =>
				current.state === "pending" && (current.nextAttemptAt ?? 0) <= claimAt
					? { ...current, nextAttemptAt: claimAt + timeoutMs + DELIVERY_CLAIM_GRACE_MS, claimId }
					: undefined,
			);
			if (claimed !== undefined) await attempt(claimed, false, webhook);
		} catch {
			// Left for a later drain once its claim lapses.
		}
	}

	async function runDue(): Promise<void> {
		await queueStranded();
		const at = now();
		const due =
			store.listDueDeliveries !== undefined
				? await store.listDueDeliveries(at, batchSize)
				: (await store.deliveries.list({ state: "pending" }))
						.filter((delivery) => (delivery.nextAttemptAt ?? 0) <= at)
						.sort((a, b) => (a.nextAttemptAt ?? 0) - (b.nextAttemptAt ?? 0))
						.slice(0, batchSize);
		if (due.length > 0) {
			// Resolve each referenced webhook once per drain so concurrency is bounded per endpoint URL (falling back to
			// webhookId if deleted) and one slow endpoint can never stall deliveries to other accounts.
			const webhooks = new Map<string, StoredWebhook | null>();
			for (const webhookId of new Set(due.map((delivery) => delivery.webhookId))) {
				webhooks.set(webhookId, (await store.webhooks.get(webhookId)) ?? null);
			}
			const endpointOf = (webhookId: string) => webhooks.get(webhookId)?.url ?? webhookId;
			const remaining = [...due];
			let inFlightTotal = 0;
			const inFlightByEndpoint = new Map<string, number>();
			const active = new Set<Promise<void>>();

			const schedule = () => {
				while (inFlightTotal < maxConcurrency) {
					const index = remaining.findIndex(
						(delivery) => (inFlightByEndpoint.get(endpointOf(delivery.webhookId)) ?? 0) < maxPerEndpoint,
					);
					if (index < 0) break;
					const [delivery] = remaining.splice(index, 1);
					if (delivery === undefined) break;
					const endpoint = endpointOf(delivery.webhookId);
					inFlightTotal++;
					inFlightByEndpoint.set(endpoint, (inFlightByEndpoint.get(endpoint) ?? 0) + 1);
					const task = dispatchOne(delivery, webhooks.get(delivery.webhookId) ?? null).finally(() => {
						inFlightTotal--;
						const count = (inFlightByEndpoint.get(endpoint) ?? 1) - 1;
						if (count <= 0) inFlightByEndpoint.delete(endpoint);
						else inFlightByEndpoint.set(endpoint, count);
						active.delete(task);
						schedule();
					});
					active.add(task);
				}
			};

			schedule();
			while (active.size > 0) await Promise.race(active);
		}
		await pruneExpired().catch(() => undefined);
	}

	/** Queues `event`'s deliveries, each unless it is queued already, and answers those it queued. */
	async function queueDeliveries(event: computeSchema.Event, written: Promise<unknown> | undefined) {
		const [webhooks] = await Promise.all([store.webhooks.list({ accountId: event.accountId, enabled: true }), written]);
		const deliveries = await Promise.all(
			webhooks.filter((webhook) => webhookWants(webhook, event)).map((webhook) => newDelivery(webhook, event)),
		);
		// Inserted, not put: a delivery queued before (this event queued again) is left as it is.
		const inserted = await Promise.all(deliveries.map((delivery) => store.deliveries.insert(delivery)));
		return { deliveries, made: deliveries.filter((_, index) => inserted[index]) };
	}

	const dispatcher: WebhookDispatcher = {
		async enqueue(event, written) {
			const { deliveries, made } = await queueDeliveries(event, written);
			// Only once every delivery is queued, so a gateway that dies before this leaves the record for `drain()`; and only
			// when a webhook wants the event, as only then was one written. One written for a webhook that changed meanwhile
			// is cleared by `drain()`.
			if (deliveries.length > 0) await store.eventOutbox.delete(event.id);
			return made;
		},

		async test(webhookId) {
			const webhook = await store.webhooks.get(webhookId);
			if (webhook === undefined) throw new KantelError("not_found", "No such webhook");
			const at = now();
			const event: computeSchema.Event = {
				id: randomId("evt"),
				type: "sandbox.created",
				accountId: webhook.accountId,
				createdAt: at,
				sandboxId: randomId("sbx_test", 6),
				data: { name: "test-sandbox", state: "starting" },
			};
			const base = await newDelivery(webhook, event);
			// Claimed from creation so a concurrent `drain()` never picks up the test delivery while `test()` sends it.
			const delivery: StoredDelivery = {
				...base,
				nextAttemptAt: at + timeoutMs + DELIVERY_CLAIM_GRACE_MS,
				claimId: randomId("clm"),
			};
			await store.deliveries.put(delivery);
			return attempt(delivery, true, webhook);
		},

		drain() {
			// Single-flight: never overlap drains or accumulate an unbounded promise chain when a drain outlasts the tick.
			if (activeDrain !== undefined) return activeDrain;
			const run = runDue().finally(() => {
				if (activeDrain === run) activeDrain = undefined;
			});
			activeDrain = run;
			return run;
		},

		start(intervalMs = 1000) {
			if (timer !== undefined) return;
			timer = setInterval(() => {
				if (activeDrain === undefined) dispatcher.drain().catch(() => undefined);
			}, intervalMs);
			(timer as { unref?: () => void }).unref?.();
		},

		stop() {
			if (timer !== undefined) clearInterval(timer);
			timer = undefined;
		},
	};
	return dispatcher;
}
