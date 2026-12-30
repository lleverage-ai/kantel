/**
 * What happens in an account: each event stored, queued for the account's webhooks (`webhooks.ts`) and exported as
 * telemetry (`telemetry.ts`), all by `emit`; and the routes that list and watch events, and set where they are sent.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { actingAccount, type Principal, requireScope, roleIn } from "./auth.ts";
import type { Idempotency } from "./idempotency.ts";
import { type LiveFeed, type WatchVerdict, watchResponse } from "./live.ts";
import type { Outbound } from "./outbound.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { Sealer } from "./secrets.ts";
import type { ComputeStore, StoredEvent, StoredSandbox, StoredTelemetry, StoredWebhook } from "./store.ts";
import { requireSameOrigin, type StoredSecrets } from "./stored-secrets.ts";
import type { TelemetryExporter } from "./telemetry.ts";
import { DAY_MS, notFound, parsePage, randomId, unique } from "./util.ts";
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
	readonly access: Pick<SandboxAccess, "canSee" | "watcherNow">;
	readonly once: Idempotency["once"];
}

export interface Events {
	readonly handlers: EventHandlers;
	emit(
		type: EventType,
		accountId: string,
		fields: { sandbox?: StoredSandbox; snapshotId?: string; data?: EventData },
		eventId?: string,
	): Promise<void>;
}

export function createEvents(options: EventsOptions): Events {
	const { store, now, dispatcher, exporter, outbound, secrets, sealer, live, once } = options;
	const { canSee, watcherNow } = options.access;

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

	async function emit(
		type: EventType,
		accountId: string,
		fields: { sandbox?: StoredSandbox; snapshotId?: string; data?: EventData },
		/** Its ID, for an event that may be stored again (written over, not added twice); default a new one. */
		eventId: string = randomId("evt"),
	): Promise<void> {
		const { sandbox } = fields;
		const event: computeSchema.Event = {
			id: eventId,
			type,
			accountId,
			createdAt: now(),
			sandboxId: sandbox?.id,
			snapshotId: fields.snapshotId,
			data: {
				...(sandbox === undefined ? {} : { name: sandbox.name, state: sandbox.state }),
				...fields.data,
			},
		};
		// The webhooks are looked up while the event is written, but a delivery is queued only once the event is stored. The
		// event's outbox record is written with it, and deleted once its deliveries are queued: should queueing fail, or this
		// gateway die first, a dispatcher's `drain()` queues them from the record (`webhooks.ts`).
		const written = store.eventWrites.put(event);
		await Promise.all([written, dispatcher.enqueue(event, written).catch(() => undefined)]);
		exporter.record({ event, sandboxType: sandbox?.type });
	}

	async function webhookFor(principal: Principal, webhookId: string): Promise<StoredWebhook> {
		const webhook = await store.webhooks.get(webhookId);
		const role = webhook === undefined ? undefined : await roleIn(store, principal, webhook.accountId);
		if (webhook === undefined || role === undefined) throw notFound("webhook");
		requireScope(principal, "account:admin", role);
		return webhook;
	}

	const handlers: EventHandlers = {
		// Events, webhooks and telemetry.

		listEvents: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "sandboxes:read", role);
			const { offset, size } = parsePage(query.limit, query.cursor);
			// A sandbox's events are seen only by who may see the sandbox (a private one, a limited key's list); one whose
			// sandbox is gone stays with the account's admins and unlimited keys.
			const seen = new Map<string, boolean>();
			const canSeeEvent = async (event: StoredEvent): Promise<boolean> => {
				if (event.sandboxId === undefined) return true;
				let visible = seen.get(event.sandboxId);
				if (visible === undefined) {
					const sandbox = await store.sandboxes.get(event.sandboxId);
					const limited = principal.kind === "key" && principal.limits.sandboxIds !== undefined;
					visible =
						sandbox === undefined
							? !limited && (role === "owner" || role === "admin")
							: await canSee(principal, sandbox, role);
					seen.set(event.sandboxId, visible);
				}
				return visible;
			};
			const need = offset + size + 1;
			const where = query.sandboxId !== undefined ? { sandboxId: query.sandboxId } : { accountId: account.id };
			const visible: StoredEvent[] = [];
			let beforeSeq: number | undefined;
			while (visible.length < need) {
				const batch = await store.events.listNewest(where, { limit: Math.max(200, size + 1), beforeSeq });
				for (const event of batch.items) {
					if (event.accountId !== account.id) continue;
					if (query.sandboxId !== undefined && event.sandboxId !== query.sandboxId) continue;
					if (query.type !== undefined && event.type !== query.type) continue;
					if (query.since !== undefined && event.createdAt < query.since) continue;
					if (await canSeeEvent(event)) {
						visible.push(event);
						if (visible.length >= need) break;
					}
				}
				if (batch.nextBeforeSeq === undefined) break;
				beforeSeq = batch.nextBeforeSeq;
			}
			const items = visible.slice(offset, offset + size);
			const next = offset + size;
			return next < visible.length ? { items, nextCursor: btoa(String(next)) } : { items };
		},

		watchEvents: async (principal, { query }, request) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "sandboxes:read", role);
			return watchResponse({
				feed: live,
				accountId: account.id,
				now,
				signal: request.signal,
				// Each change is checked as `listSandboxes` and `listEvents` check what they answer, against the caller as they
				// are now: one whose key or sign-in has ended, or who has left the account, watches no more.
				mayWatch: async (published): Promise<WatchVerdict> => {
					const current = await watcherNow(principal);
					if (current === undefined) return "end";
					const roleNow = await roleIn(store, current, account.id);
					if (roleNow === undefined) return "end";
					try {
						requireScope(current, "sandboxes:read", roleNow);
					} catch {
						return "end";
					}
					const sandbox = await published.sandbox();
					const limited = current.kind === "key" && current.limits.sandboxIds !== undefined;
					// One whose record is gone (a create that failed) stays with the account's admins and unlimited keys.
					if (sandbox === undefined) return !limited && (roleNow === "owner" || roleNow === "admin") ? "send" : "skip";
					return (await canSee(current, sandbox, roleNow)) ? "send" : "skip";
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
			const { offset, size } = parsePage(query.limit, query.cursor);
			const page = await store.listDeliveriesPage(webhook.id, since, { offset, limit: size });
			return {
				items: page.items.map(deliveryView),
				...(page.hasMore ? { nextCursor: btoa(String(offset + size)) } : {}),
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
			const existing = await store.telemetry.get(account.id);
			const given = existing && { url: existing.endpoint, headerNames: existing.headerNames };
			requireSameOrigin(given, { url: body.endpoint, headers: body.headers }, "The endpoint");
			const signals: readonly ("metrics" | "logs")[] = body.signals ?? ["metrics", "logs"];
			const headers = body.headers ?? (existing === undefined ? {} : await secrets.telemetry.open(existing));
			const configured = { endpoint: body.endpoint, signals: unique(signals), updatedAt: now() };
			const test = await exporter.test({ ...configured, headers });
			// Header values kept from before stay in the form they are in until they are converted, below.
			const place =
				body.headers !== undefined || existing === undefined
					? await secrets.telemetry.keep(account.id, headers)
					: (record: StoredTelemetry): StoredTelemetry => ({
							...record,
							headers: existing.headers,
							...(existing.sealedHeaders === undefined ? {} : { sealedHeaders: existing.sealedHeaders }),
						});
			const saved = place({
				id: account.id,
				accountId: account.id,
				...configured,
				headerNames: Object.keys(headers),
				headers: {},
				lastExport: { at: now(), ok: test.ok, status: test.status, error: test.error },
			});
			await store.telemetry.put(saved);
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

	return { handlers, emit };
}
