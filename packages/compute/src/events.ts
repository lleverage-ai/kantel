/**
 * What happens in an account: each event stored, queued for the account's webhooks (`webhooks.ts`) and exported as
 * telemetry (`telemetry.ts`), all by `emit`; and the routes that list and watch events, and set where they are sent.
 */

import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { loggedAs } from "@kantel/contracts/failure-log";
import { actingAccount, type Principal, requireScope, roleIn } from "./auth.ts";
import type { Idempotency } from "./idempotency.ts";
import { type LiveFeed, watchResponse } from "./live.ts";
import type { Outbound } from "./outbound.ts";
import { collectPage, encodeNewestCursor, encodeSeqCursor, parseNewestCursor, parseSeqCursor } from "./paging.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { Sealer } from "./secrets.ts";
import {
	type ComputeStore,
	replaceRecord,
	type Says,
	type SeenSandbox,
	type StoredDelivery,
	type StoredEvent,
	type StoredSandbox,
	type StoredSnapshot,
	type StoredTelemetry,
	type StoredWebhook,
} from "./store.ts";
import { requireSameOrigin, type StoredSecrets } from "./stored-secrets.ts";
import type { TelemetryExporter } from "./telemetry.ts";
import { DAY_MS, notFound, randomId, unique } from "./util.ts";
import { deliveryView, newWebhookSecret, type WebhookDispatcher } from "./webhooks.ts";

type EventType = computeSchema.EventType;

type EventData = computeSchema.Event["data"];

type EventRoutes =
	| "listEvents"
	| "watchEvents"
	| "listWebhooks"
	| "createWebhook"
	| "getWebhook"
	| "updateWebhook"
	| "deleteWebhook"
	| "rotateWebhookSecret"
	| "testWebhook"
	| "listWebhookDeliveries"
	| "getTelemetry"
	| "putTelemetry"
	| "deleteTelemetry";

export type EventHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, EventRoutes>;

export interface EventsOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly dispatcher: WebhookDispatcher;
	readonly exporter: TelemetryExporter;
	/** What webhooks' and exports' URLs are checked with as they are saved. */
	readonly outbound: Outbound;
	readonly secrets: StoredSecrets;
	readonly sealer?: Sealer;
	readonly live: LiveFeed;
	readonly access: Pick<SandboxAccess, "canSeeEach" | "watcherInAccount">;
	readonly once: Idempotency["once"];
}

/** An event a change of a sandbox says (`Events.saying`). */
export interface Said {
	readonly type: EventType;
	readonly snapshotId?: string;
	readonly data?: EventData;
}

/** What of a sandbox an emitted event and its telemetry export need (`Events.emit`). */
type EventSandbox = Pick<StoredSandbox, "id" | "name" | "state" | "type">;

/** An event of those one write stores (`Events.emitEach`), under the ID it is always stored as. */
export interface EmittedEvent extends Said {
	readonly id: string;
	readonly sandbox?: EventSandbox;
}

export interface Events {
	readonly handlers: EventHandlers;
	/**
	 * What a change of a sandbox's record says, for the store to write with the change (`Says`), and queued for webhooks
	 * and exported once it has: how every change of a sandbox's state says its event. `what` is given the record as
	 * written and as it was. A change that clears `StoredSandbox.createdOwed` says `sandbox.created` first.
	 */
	saying(what: (written: StoredSandbox, was: StoredSandbox) => readonly Said[]): Says;
	/** What a change of a snapshot's record says, in the same way. */
	sayingOfSnapshot(
		what: (written: StoredSnapshot, was: StoredSnapshot) => readonly Pick<Said, "type" | "data">[],
	): Says<StoredSnapshot>;
	/**
	 * Stores an event that no change of a sandbox's or snapshot's record says. Given an `eventId`, for one that may be told
	 * again, it is stored, queued for webhooks and exported the first time alone.
	 */
	emit(
		type: EventType,
		accountId: string,
		fields: { sandbox?: EventSandbox; snapshotId?: string; data?: EventData },
		eventId?: string,
	): Promise<void>;
	/** `emit`, of several events of one account in one write: each under an ID of its own, those stored already passed over. */
	emitEach(accountId: string, events: readonly EmittedEvent[]): Promise<void>;
}

/**
 * How far apart two events' times may be from their order in the store: an event is timed before it is written, by its
 * own gateway's clock. A list reads that much past its `since` before it takes the rest for older.
 */
const OUT_OF_ORDER_MS = 60_000;

export function createEvents(options: EventsOptions): Events {
	const { store, now, dispatcher, exporter, outbound, secrets, sealer, live, once } = options;
	const { canSeeEach, watcherInAccount } = options.access;

	/**
	 * How `once` keeps an answer holding a webhook's signing secret: sealed, as any secret answer. Without a key it is kept
	 * as the webhook's own secret is, so such a deployment's retries are answered as they were.
	 */
	const webhookSecretAnswer = sealer === undefined ? {} : { secret: true as const };

	const webhookView = (webhook: StoredWebhook): computeSchema.Webhook => ({
		id: webhook.id,
		accountId: webhook.accountId,
		name: webhook.name,
		url: webhook.url,
		events: [...webhook.events],
		enabled: webhook.enabled,
		createdAt: webhook.createdAt,
		lastDelivery: webhook.lastDelivery,
	});

	const telemetryView = (telemetry: StoredTelemetry): computeSchema.TelemetryExport => ({
		accountId: telemetry.accountId,
		endpoint: telemetry.endpoint,
		headerNames: telemetry.sealedHeaders === undefined ? Object.keys(telemetry.headers) : [...telemetry.headerNames],
		signals: [...telemetry.signals],
		lastExport: telemetry.lastExport,
		updatedAt: telemetry.updatedAt,
	});

	const eventOf = (
		id: string,
		accountId: string,
		{ type, data, snapshotId }: Said,
		sandbox: EventSandbox | undefined,
	): StoredEvent => ({
		id,
		type,
		accountId,
		createdAt: now(),
		sandboxId: sandbox?.id,
		snapshotId,
		data: {
			...(sandbox === undefined ? {} : { name: sandbox.name, state: sandbox.state }),
			...data,
		},
	});

	/**
	 * Queues a stored event for its webhooks, `wanted` being those its write read, and exports it. Should this gateway go
	 * first, the event's outbox record has another queue it.
	 */
	async function send(
		event: StoredEvent,
		sandbox: EventSandbox | undefined,
		wanted: readonly StoredWebhook[] | undefined,
	): Promise<void> {
		if (wanted === undefined || wanted.length > 0) {
			await dispatcher.enqueue(event, wanted).catch(loggedAs("queueing webhooks", event.id));
		}
		exporter.record({ event, sandboxType: sandbox?.type });
	}

	/** `sandbox.created`, as it was made, where a change clears that it is owed. */
	const createdOf = (written: StoredSandbox, was: StoredSandbox): readonly Said[] =>
		was.createdOwed === undefined || written.createdOwed !== undefined
			? []
			: [{ type: "sandbox.created", data: { state: "starting", actor: was.createdBy } }];

	const saying: Events["saying"] = (what) => ({
		events: (written, was) =>
			[...createdOf(written, was), ...what(written, was)].map((said) =>
				eventOf(randomId("evt"), written.accountId, said, written),
			),
		stored: send,
	});

	const sayingOfSnapshot: Events["sayingOfSnapshot"] = (what) => ({
		events: (written, was) =>
			what(written, was).map((said) =>
				eventOf(randomId("evt"), written.accountId, { ...said, snapshotId: written.id }, undefined),
			),
		stored: (event, _snapshot, wanted) => send(event, undefined, wanted),
	});

	async function emit(
		type: EventType,
		accountId: string,
		fields: { sandbox?: EventSandbox; snapshotId?: string; data?: EventData },
		/** Its ID, for an event that may be stored again (it stays as it first was, once); default a new one. */
		eventId: string = randomId("evt"),
	): Promise<void> {
		await emitEach(accountId, [{ id: eventId, type, ...fields }]);
	}

	async function emitEach(accountId: string, said: readonly EmittedEvent[]): Promise<void> {
		const events = said.map((one) => eventOf(one.id, accountId, one, one.sandbox));
		const written = await store.eventWrites.put(events);
		for (const [at, event] of events.entries()) {
			const isNew = written[at];
			if (isNew !== undefined) await send(event, said[at]?.sandbox, isNew.wanted);
		}
	}

	async function webhookFor(principal: Principal, webhookId: string): Promise<StoredWebhook> {
		const webhook = await store.webhooks.get(webhookId);
		const role = webhook === undefined ? undefined : await roleIn(store, principal, webhook.accountId);
		if (webhook === undefined || role === undefined) throw notFound("webhook");
		requireScope(principal, "account:admin", role);
		return webhook;
	}

	const handlers: EventHandlers = {
		listEvents: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "sandboxes:read", role);
			const { size, beforeSeq, offset } = await parseSeqCursor(query.limit, query.cursor, (id) =>
				store.seqOf("events", id, { accountId: account.id }),
			);
			// A sandbox's events are seen only by who may see the sandbox (a private one, a limited key's list); one whose
			// sandbox is gone stays with the account's admins and unlimited keys. Read each batch's sandboxes in one query.
			const seen = new Map<string, boolean>();
			const limited = principal.kind === "key" && principal.limits.sandboxIds !== undefined;
			const resolveVisibility = async (sandboxIds: readonly string[]): Promise<void> => {
				const unseen = unique(sandboxIds.filter((id) => !seen.has(id)));
				if (unseen.length === 0) return;
				const read = await store.sandboxesRead(unseen);
				const visible = await canSeeEach(principal, read, role);
				for (const id of unseen) seen.set(id, !limited && (role === "owner" || role === "admin"));
				for (const [at, { id }] of read.entries()) seen.set(id, visible[at] === true);
			};
			if (query.sandboxId !== undefined) {
				await resolveVisibility([query.sandboxId]);
				if (seen.get(query.sandboxId) !== true) return { items: [] };
			}
			const where = query.sandboxId !== undefined ? { sandboxId: query.sandboxId } : { accountId: account.id };
			const filter = query.type !== undefined ? { type: query.type } : undefined;
			const since =
				query.since === undefined ? undefined : { field: "createdAt" as const, at: query.since - OUT_OF_ORDER_MS };
			const matchesQuery = (event: StoredEvent) =>
				event.accountId === account.id &&
				(query.sandboxId === undefined || event.sandboxId === query.sandboxId) &&
				(query.type === undefined || event.type === query.type) &&
				(query.since === undefined || event.createdAt >= query.since);
			return collectPage({
				size,
				start: beforeSeq,
				offset,
				encode: encodeSeqCursor,
				fetch: async (limit, cursor) => {
					const batch = await store.events.listNewest(where, { limit, beforeSeq: cursor, filter, since });
					return { items: batch.items, next: batch.nextBeforeSeq };
				},
				filterBatch: async (items) => {
					const ids = items.flatMap((event) =>
						matchesQuery(event) && event.sandboxId !== undefined ? [event.sandboxId] : [],
					);
					await resolveVisibility(ids);
					return items.map(
						(event) => matchesQuery(event) && (event.sandboxId === undefined || seen.get(event.sandboxId) === true),
					);
				},
			});
		},

		watchEvents: async (principal, { query }, request) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "sandboxes:read", role);
			return watchResponse({
				feed: live,
				accountId: account.id,
				now,
				...(query.position === undefined ? {} : { position: query.position }),
				signal: request.signal,
				// What changed is checked as `listSandboxes` and `listEvents` check what they answer, against the caller as they
				// are now: one whose key or sign-in has ended, or who has left the account, watches no more.
				mayWatch: async (changes) => {
					const verified = await watcherInAccount(principal, account.id);
					if (verified === undefined) return undefined;
					const { principal: current, role: roleNow } = verified;
					try {
						requireScope(current, "sandboxes:read", roleNow);
					} catch {
						return undefined;
					}
					const limited = current.kind === "key" && current.limits.sandboxIds !== undefined;
					// Asked of their records as they are now: one made private since it changed is its owner's alone at once.
					const ids = changes.map(({ change }) => change.sandboxId);
					const records = new Map((await store.sandboxesRead(ids)).map((record) => [record.id, record]));
					const known = new Map<string, SeenSandbox>();
					for (const { change, last } of changes) {
						const sandbox = records.get(change.sandboxId) ?? last;
						if (sandbox !== undefined) known.set(change.sandboxId, sandbox);
					}
					const visible = await canSeeEach(current, [...known.values()], roleNow);
					const seen = new Map([...known.keys()].map((id, at) => [id, visible[at] === true]));
					// Gone (a create that failed) at another gateway, it stays with the account's admins and unlimited keys.
					const gone = !limited && (roleNow === "owner" || roleNow === "admin");
					return changes.filter(({ change }) => seen.get(change.sandboxId) ?? gone);
				},
			});
		},

		listWebhooks: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:admin", role);
			return { items: (await store.webhooks.list({ accountId: account.id })).map(webhookView) };
		},

		createWebhook: async (principal, { body, idempotencyKey }) => {
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			return once(
				principal,
				"createWebhook",
				{ body, idempotencyKey },
				async () => {
					await outbound.check(body.url, "The webhook's URL");
					const secret = newWebhookSecret();
					const id = randomId("whk");
					const webhook = (await secrets.webhook.keep(id, secret))({
						id,
						accountId: account.id,
						name: body.name,
						url: body.url,
						events: unique(body.events),
						enabled: true,
						createdAt: now(),
						consecutiveFailures: 0,
					});
					await store.webhooks.put(webhook);
					return { webhook: webhookView(webhook), secret };
				},
				webhookSecretAnswer,
			);
		},

		getWebhook: async (principal, { params }) => webhookView(await webhookFor(principal, params.webhookId)),

		updateWebhook: async (principal, { params, body }) => {
			const webhook = await webhookFor(principal, params.webhookId);
			if (body.url !== undefined) await outbound.check(body.url, "The webhook's URL");
			// Onto the webhook as it is now: checking the URL waits on DNS, and its secret may be rotated meanwhile.
			const updated = await store.webhooks.update(webhook.id, (current) => ({
				...current,
				name: body.name ?? current.name,
				url: body.url ?? current.url,
				events: body.events === undefined ? current.events : unique(body.events),
				enabled: body.enabled ?? current.enabled,
				consecutiveFailures: body.enabled === true ? 0 : current.consecutiveFailures,
			}));
			if (updated === undefined) throw notFound("webhook");
			await secrets.webhook.convert(updated);
			return webhookView(updated);
		},

		deleteWebhook: async (principal, { params }) => {
			const webhook = await webhookFor(principal, params.webhookId);
			while ((await store.deleteDeliveriesForWebhook(webhook.id, 200)) === 200) {
				// Bounded batches so deleting a busy webhook never loads its delivery history into memory.
			}
			await store.webhooks.delete(webhook.id);
			return undefined;
		},

		rotateWebhookSecret: async (principal, { params, idempotencyKey }) => {
			const webhook = await webhookFor(principal, params.webhookId);
			return once(
				principal,
				"rotateWebhookSecret",
				{ params, idempotencyKey },
				async () => {
					const secret = newWebhookSecret();
					const rotated = await store.webhooks.update(webhook.id, await secrets.webhook.keep(webhook.id, secret));
					if (rotated === undefined) throw notFound("webhook");
					return { webhook: webhookView(rotated), secret };
				},
				webhookSecretAnswer,
			);
		},

		testWebhook: async (principal, { params }) => {
			const webhook = await webhookFor(principal, params.webhookId);
			return deliveryView(await dispatcher.test(webhook.id));
		},

		listWebhookDeliveries: async (principal, { params, query }) => {
			const webhook = await webhookFor(principal, params.webhookId);
			const since = now() - 30 * DAY_MS;
			const { size, after, offset } = await parseNewestCursor(query.limit, query.cursor, (id) =>
				store.seqOf("deliveries", id, { webhookId: webhook.id }),
			);
			const page = await collectPage({
				size,
				start: after,
				offset,
				encode: ({ createdAt, id }: StoredDelivery) => encodeNewestCursor({ at: createdAt, id }),
				fetch: (limit, cursor) => store.listDeliveriesPage(webhook.id, since, { limit, after: cursor }),
			});
			return {
				items: page.items.map(deliveryView),
				...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
			};
		},

		getTelemetry: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:admin", role);
			const telemetry = await store.telemetry.get(account.id);
			if (telemetry === undefined) throw notFound("telemetry export");
			return telemetryView(telemetry);
		},

		putTelemetry: async (principal, { body }) => {
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			await outbound.check(body.endpoint, "The endpoint");
			/** Refuses to send the header values an export has to another origin than they were given for. */
			const checked = (existing: StoredTelemetry | undefined) => {
				const given = existing && { url: existing.endpoint, headerNames: telemetryView(existing).headerNames };
				requireSameOrigin(given, { url: body.endpoint, headers: body.headers }, "The endpoint");
				return existing;
			};
			const before = checked(await store.telemetry.get(account.id));
			const signals: readonly ("metrics" | "logs")[] = body.signals ?? ["metrics", "logs"];
			const headers = body.headers ?? (before === undefined ? {} : await secrets.telemetry.open(before));
			const configured = { endpoint: body.endpoint, signals: unique(signals), updatedAt: now() };
			const test = await exporter.test({ ...configured, headers });
			const withGiven = body.headers && (await secrets.telemetry.keep(account.id, body.headers));
			const lastExport = { at: now(), ok: test.ok, status: test.status, error: test.error };
			const saved = await replaceRecord(store.telemetry, account.id, "The export's settings", (current) => {
				const existing = checked(current);
				const settings = { id: account.id, accountId: account.id, ...configured, headers: {}, lastExport };
				if (withGiven !== undefined) return withGiven({ ...settings, headerNames: Object.keys(headers) });
				// Header values kept from before are the record's as it is now, and in the form they are in until they are
				// converted, below: they may have been sealed again, or set, since they were read for the test.
				return {
					...settings,
					headerNames: existing === undefined ? [] : telemetryView(existing).headerNames,
					headers: existing?.headers ?? {},
					...(existing?.sealedHeaders === undefined ? {} : { sealedHeaders: existing.sealedHeaders }),
				};
			});
			await secrets.telemetry.convert(saved);
			return { telemetry: telemetryView(saved), test: { ok: test.ok, status: test.status, error: test.error } };
		},

		deleteTelemetry: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:admin", role);
			await store.telemetry.delete(account.id);
			return undefined;
		},
	};

	return { handlers, saying, sayingOfSnapshot, emit, emitEach };
}
