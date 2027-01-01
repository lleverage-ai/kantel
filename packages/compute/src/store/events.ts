/**
 * Events, each stored with the record that has its webhook deliveries queued, its outbox record (`EventsStore`), in
 * memory here and in SQL in `events-sql.ts`.
 */
import type { computeSchema } from "@kantel/api";
import type { Collection } from "./collection.ts";
import { type MemoryTable, recordsOf, soonestDue } from "./memory.ts";
import { type StoredWebhook, webhookWants } from "./webhooks.ts";

export type StoredEvent = computeSchema.Event;

/**
 * How long an event's outbox record is left to the gateway that stored it before a dispatcher queues its deliveries, and
 * how long a dispatcher that does holds it. Queueing normally takes milliseconds; a slower one queued twice adds nothing.
 */
export const OUTBOX_GRACE_MS = 30_000;

/**
 * An event whose webhook deliveries may not be queued yet: its outbox record, whose ID is the event's. It is written with
 * the event (`EventWrites.put`) and deleted once the event's deliveries are queued, so one still there after a while is
 * an event a gateway stored and then died (or failed to queue) before queueing them. A dispatcher's `drain()` queues
 * those (`../webhooks.ts`).
 */
export interface StoredEventOutbox {
	readonly id: string;
	readonly accountId: string;
	/** The event's `createdAt`. */
	readonly createdAt: number;
	/**
	 * Until when it is left to whoever holds it: the gateway that stored the event, for `OUTBOX_GRACE_MS`, then a dispatcher
	 * queueing its deliveries. Absent on one an older gateway wrote: nobody does.
	 */
	readonly claimedUntil?: number;
}

/** When an outbox record is due to have its deliveries queued by any dispatcher. */
export const outboxDue = (record: StoredEventOutbox): number => record.claimedUntil ?? record.createdAt;

/** The outbox record written with `event`. */
export const eventOutboxOf = (event: StoredEvent): StoredEventOutbox => ({
	id: event.id,
	accountId: event.accountId,
	createdAt: event.createdAt,
	claimedUntil: event.createdAt + OUTBOX_GRACE_MS,
});

/**
 * An event's write: the event and its outbox record (`StoredEventOutbox`) together or not at all, so no event is stored
 * that nothing will queue the deliveries of.
 */
export interface EventWrites {
	/**
	 * Stores the event, replacing one with its ID, and in the same write its outbox record (unclaimed), when a webhook
	 * wants it then (`webhookWants`): an event no webhook wants has no delivery to queue, and costs no record. Answers
	 * the enabled webhooks subscribed to the event when the write already read them (or `[]` when none wants it), or
	 * `undefined` when the caller should look them up. Storing an event again under its ID adds no delivery: deliveries'
	 * IDs come from the event's and the webhook's. In an account that has closed or gone it writes nothing, and says
	 * nothing of it: an event is said of a change that stands.
	 */
	put(event: StoredEvent): Promise<readonly StoredWebhook[] | undefined>;
}

/** The events and their outbox. */
export interface EventsStore {
	readonly events: Collection<StoredEvent>;
	/** Events whose webhook deliveries may not be queued yet. An event is written with its record through `eventWrites`. */
	readonly eventOutbox: Collection<StoredEventOutbox>;
	/** An event and its outbox record, written together. */
	readonly eventWrites: EventWrites;
	/** Up to `limit` outbox records due by `at` (`outboxDue`), oldest due first, without loading the rest. */
	listDueOutbox(at: number, limit: number): Promise<StoredEventOutbox[]>;
}

/** `EventWrites.put` over memory tables: the event and its outbox record in one turn, so nothing reads one without the other. */
export const memoryPutEvent =
	(
		events: MemoryTable<StoredEvent>,
		outbox: MemoryTable<StoredEventOutbox>,
		webhooks: MemoryTable<StoredWebhook>,
		open: (accountId: string) => boolean,
	) =>
	(event: StoredEvent): readonly StoredWebhook[] => {
		if (!open(event.accountId)) return [];
		// As it first was, when stored again.
		if (!events.records.has(event.id)) events.set(event);
		const wanted = [...webhooks.records.values()]
			.filter((webhook) => webhookWants(webhook, event))
			.map((webhook) => structuredClone(webhook));
		if (wanted.length > 0) outbox.set(eventOutboxOf(event));
		return wanted;
	};

/** `EventsStore` over memory tables; an event is written with `putEvent` (`memoryPutEvent`). */
export function memoryEvents(
	events: MemoryTable<StoredEvent>,
	eventOutbox: MemoryTable<StoredEventOutbox>,
	putEvent: (event: StoredEvent) => readonly StoredWebhook[],
): EventsStore {
	return {
		events: events.collection,
		eventOutbox: eventOutbox.collection,
		eventWrites: { put: async (event) => putEvent(event) },
		listDueOutbox: async (at, limit) => soonestDue(recordsOf(eventOutbox), outboxDue, at, limit),
	};
}
