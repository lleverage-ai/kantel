/** Webhooks and what is sent to them (`WebhooksStore`), in memory here and in SQL in `webhooks-sql.ts`. */
import type { computeSchema } from "@kantel/api";
import type { SealedValue } from "../secrets.ts";
import type { Collection, NewestCursor, NewestPage } from "./collection.ts";
import type { StoredEvent } from "./events.ts";
import { type MemoryTable, newestPage, recordsOf, removeSome, soonestDue } from "./memory.ts";

export type StoredWebhook = computeSchema.Webhook & {
	/**
	 * `whsec_…`, in the clear: as versions before sealing wrote it, and as a deployment that doesn't seal it does. Read and
	 * written through `StoredSecrets.webhook`; never answered after it is made.
	 */
	readonly secret?: string;
	/** The same, sealed at `sealedAt("webhooks", id, "secret")`. `secret` wins where a record has both. */
	readonly sealedSecret?: SealedValue;
	/** Deliveries in a row that failed every attempt; the webhook is disabled at `DISABLE_AFTER_FAILURES`. */
	readonly consecutiveFailures: number;
};

/** One attempt at a delivery. */
export interface DeliveryAttempt {
	readonly at: number;
	readonly status?: number;
	readonly error?: string;
}

export type StoredDelivery = computeSchema.WebhookDelivery & {
	readonly accountId: string;
	/** The JSON body, sent the same on every attempt. */
	readonly body: string;
	readonly history: readonly DeliveryAttempt[];
	/**
	 * The claim currently sending this delivery, cleared when its attempt finishes: a slow attempt whose claim lapsed
	 * checks this before writing so it never overwrites a newer claim or completion.
	 */
	readonly claimId?: string;
};

/**
 * Whether `webhook` takes `event`: its account's, enabled, and subscribed to its type. What a dispatcher queues a
 * delivery for, and what `EventWrites.put` writes an outbox record for.
 */
export const webhookWants = (webhook: StoredWebhook, event: StoredEvent): boolean =>
	webhook.accountId === event.accountId && webhook.enabled && webhook.events.includes(event.type);

/** The webhooks and their deliveries. */
export interface WebhooksStore {
	readonly webhooks: Collection<StoredWebhook>;
	readonly deliveries: Collection<StoredDelivery>;
	/**
	 * Up to `limit` deliveries of `webhookId` with `createdAt >= since`, newest first (`createdAt` descending, then `seq`
	 * descending, as `newestFirst`), strictly past `after` when given.
	 */
	listDeliveriesPage(
		webhookId: string,
		since: number,
		options: { readonly limit: number; readonly after?: NewestCursor },
	): Promise<NewestPage<StoredDelivery>>;
	/**
	 * Up to `limit` pending webhook deliveries due by `at` (`nextAttemptAt <= at`, or absent), oldest due first,
	 * without loading pending deliveries due later into memory. `excludeWebhookIds` skips webhooks whose in-flight
	 * slots are already full so one slow backlog cannot starve other endpoints.
	 */
	listDueDeliveries(
		at: number,
		limit: number,
		options?: { readonly excludeWebhookIds?: readonly string[] },
	): Promise<StoredDelivery[]>;
	/**
	 * Atomically commits a delivery's completion together with its webhook's bookkeeping (`lastDelivery`,
	 * `consecutiveFailures`, `enabled`), retrying if either record changed meanwhile. Returns the updated delivery, or
	 * `undefined` without writing either record when `apply` declines (for example, a stale `claimId`).
	 */
	completeDelivery(
		deliveryId: string,
		webhookId: string,
		apply: (
			delivery: StoredDelivery,
			webhook: StoredWebhook | undefined,
		) => { readonly delivery: StoredDelivery; readonly webhook?: StoredWebhook } | undefined,
	): Promise<StoredDelivery | undefined>;
	/**
	 * Deletes up to `limit` webhook deliveries of `webhookId` directly in the database without loading delivery
	 * records into memory; answers how many rows were removed.
	 */
	deleteDeliveriesForWebhook(webhookId: string, limit: number): Promise<number>;
}

/** `WebhooksStore` over memory tables. */
export function memoryWebhooks(
	webhooks: MemoryTable<StoredWebhook>,
	deliveries: MemoryTable<StoredDelivery>,
): WebhooksStore {
	return {
		webhooks: webhooks.collection,
		deliveries: deliveries.collection,
		listDeliveriesPage: async (webhookId, since, page) =>
			newestPage(deliveries, (record) => record.webhookId === webhookId && record.createdAt >= since, page),
		listDueDeliveries: async (at, limit, options) => {
			const excluded =
				options?.excludeWebhookIds !== undefined && options.excludeWebhookIds.length > 0
					? new Set(options.excludeWebhookIds)
					: undefined;
			return soonestDue(
				recordsOf(deliveries).filter(
					(delivery) => delivery.state === "pending" && (excluded === undefined || !excluded.has(delivery.webhookId)),
				),
				(delivery) => delivery.nextAttemptAt ?? 0,
				at,
				limit,
			);
		},
		async completeDelivery(deliveryId, webhookId, apply) {
			const currentDelivery = deliveries.records.get(deliveryId);
			if (currentDelivery === undefined) return undefined;
			const currentWebhook = webhooks.records.get(webhookId);
			const next = apply(
				structuredClone(currentDelivery),
				currentWebhook === undefined ? undefined : structuredClone(currentWebhook),
			);
			if (next === undefined) return undefined;
			deliveries.set(next.delivery);
			if (currentWebhook !== undefined && next.webhook !== undefined) {
				webhooks.set(next.webhook);
			}
			return structuredClone(next.delivery);
		},
		deleteDeliveriesForWebhook: async (webhookId, limit) =>
			removeSome(deliveries, limit, (delivery) => delivery.webhookId === webhookId),
	};
}
