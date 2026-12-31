/** Events and webhooks. */
import {
	AccountScopedQuery,
	CreateWebhookBody,
	EventPage,
	ListEventsQuery,
	LiveFrame,
	PageQueryCompute,
	UpdateWebhookBody,
	WatchEventsQuery,
	Webhook,
	WebhookDelivery,
	WebhookDeliveryPage,
	WebhookList,
	WebhookPath,
	WebhookWithSecret,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { changeErrors, describe, readErrors, scope } from "./common.ts";

export const listEvents = defineRoute({
	operationId: "listEvents",
	method: "GET",
	path: "/events",
	tag: "events",
	summary: "List events",
	description: describe(
		"The account's events, newest first: what webhooks deliver, and a sandbox's history with `sandboxId`.",
		scope("sandboxes:read"),
	),
	query: ListEventsQuery,
	answer: { status: 200, description: "A page of events.", schema: EventPage },
	errors: ["invalid", "forbidden"],
});

export const listWebhooks = defineRoute({
	operationId: "listWebhooks",
	method: "GET",
	path: "/webhooks",
	tag: "webhooks",
	summary: "List webhooks",
	description: describe(scope("account:admin")),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The webhooks.", schema: WebhookList },
	errors: ["invalid", "forbidden"],
});

export const createWebhook = defineRoute({
	operationId: "createWebhook",
	method: "POST",
	path: "/webhooks",
	tag: "webhooks",
	summary: "Create a webhook",
	description: describe("Its signing secret is answered once.", scope("account:admin")),
	body: CreateWebhookBody,
	idempotent: true,
	answer: { status: 201, description: "The webhook and its signing secret.", schema: WebhookWithSecret },
	errors: ["invalid", "forbidden", "exhausted"],
});

export const getWebhook = defineRoute({
	operationId: "getWebhook",
	method: "GET",
	path: "/webhooks/{webhookId}",
	tag: "webhooks",
	summary: "Get a webhook",
	description: describe(scope("account:admin")),
	params: WebhookPath,
	answer: { status: 200, description: "The webhook.", schema: Webhook },
	errors: readErrors,
});

export const updateWebhook = defineRoute({
	operationId: "updateWebhook",
	method: "PATCH",
	path: "/webhooks/{webhookId}",
	tag: "webhooks",
	summary: "Change a webhook",
	description: describe(scope("account:admin")),
	params: WebhookPath,
	body: UpdateWebhookBody,
	answer: { status: 200, description: "The webhook.", schema: Webhook },
	errors: changeErrors,
});

export const deleteWebhook = defineRoute({
	operationId: "deleteWebhook",
	method: "DELETE",
	path: "/webhooks/{webhookId}",
	tag: "webhooks",
	summary: "Delete a webhook",
	description: describe("Its queued deliveries are dropped.", scope("account:admin")),
	params: WebhookPath,
	answer: { status: 204, description: "Deleted." },
	errors: readErrors,
});

export const rotateWebhookSecret = defineRoute({
	operationId: "rotateWebhookSecret",
	method: "POST",
	path: "/webhooks/{webhookId}/rotate",
	tag: "webhooks",
	summary: "Rotate a webhook's signing secret",
	description: describe(
		"Deliveries are signed with the new secret from now; one already under way may carry the old signature.",
		scope("account:admin"),
	),
	params: WebhookPath,
	idempotent: true,
	answer: { status: 200, description: "The webhook and its new secret.", schema: WebhookWithSecret },
	errors: readErrors,
});

export const testWebhook = defineRoute({
	operationId: "testWebhook",
	method: "POST",
	path: "/webhooks/{webhookId}/test",
	tag: "webhooks",
	summary: "Send a test delivery",
	description: describe("Sends a signed `sandbox.created` event for a made-up sandbox now.", scope("account:admin")),
	params: WebhookPath,
	answer: { status: 200, description: "The delivery, made.", schema: WebhookDelivery },
	errors: readErrors,
});

export const listWebhookDeliveries = defineRoute({
	operationId: "listWebhookDeliveries",
	method: "GET",
	path: "/webhooks/{webhookId}/deliveries",
	tag: "webhooks",
	summary: "List a webhook's deliveries",
	description: describe("The last 30 days, newest first.", scope("account:admin")),
	params: WebhookPath,
	query: PageQueryCompute,
	answer: { status: 200, description: "A page of deliveries.", schema: WebhookDeliveryPage },
	errors: readErrors,
});

export const watchEvents = defineRoute({
	operationId: "watchEvents",
	method: "GET",
	path: "/events/live",
	tag: "events",
	summary: "Watch sandboxes live",
	description: describe(
		"Server-sent events, one frame each, as the account's sandboxes change state: who changed one makes no difference " +
			"(the console, the CLI, the API or an SDK, an auto-stop, a host). First a `hello`, then a `sandbox` frame as each " +
			"sandbox the caller may see changes, and a `hello` again where some may have been missed. A comment line every " +
			"25 s keeps it open: when nothing has come for a minute, it is dead. The server ends it after 10 minutes, with an " +
			"`end` frame, once the caller may no longer watch, or when the caller has stopped reading it: reconnect, with the " +
			"`end`'s `position` if it had one, and read what you show again on each `hello` that isn't `resumed`.",
		scope("sandboxes:read"),
	),
	query: WatchEventsQuery,
	answer: { status: 200, description: "The account's live changes." },
	stream: { frame: LiveFrame, eventsOnly: true },
	errors: ["invalid", "forbidden"],
});

export const eventRoutes = { listEvents, watchEvents } as const;

export const webhookRoutes = {
	listWebhooks,
	createWebhook,
	getWebhook,
	updateWebhook,
	deleteWebhook,
	rotateWebhookSecret,
	testWebhook,
	listWebhookDeliveries,
} as const;
