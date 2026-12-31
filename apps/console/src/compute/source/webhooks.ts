// Webhooks and their deliveries.

import type { Webhook, WebhookDelivery, WebhookLastDelivery } from "@kantel/api/sdk";
import type { WebhooksSource } from "@kantel/ui";
import { after, type Context, historyPage } from "./shared.ts";

type UiWebhook = Awaited<ReturnType<WebhooksSource["list"]>>[number];
type UiWebhookDelivery = Awaited<ReturnType<WebhooksSource["test"]>>;

/** The API's name is the UI's description; a webhook made with none is named by its URL. */
const descriptionOf = (webhook: Webhook): string | undefined =>
	webhook.name === webhook.url ? undefined : webhook.name;

function lastDeliveryOf(delivery: WebhookLastDelivery): UiWebhookDelivery {
	return {
		// The API's last delivery has no ID, event, duration or attempt; the page shows none of them for it.
		id: "",
		event: "sandbox.created",
		at: delivery.at,
		...(delivery.status === undefined ? {} : { status: delivery.status }),
		durationMs: 0,
		attempt: 1,
		ok: delivery.ok,
	};
}

function webhookOf(webhook: Webhook, secretPrefix = ""): UiWebhook {
	const description = descriptionOf(webhook);
	return {
		id: webhook.id,
		accountId: webhook.accountId,
		url: webhook.url,
		...(description === undefined ? {} : { description }),
		events: webhook.events,
		enabled: webhook.enabled,
		createdAt: webhook.createdAt,
		// The API shows the signing secret once, when it is made; after that its start isn't known.
		secretPrefix,
		...(webhook.lastDelivery === undefined ? {} : { lastDelivery: lastDeliveryOf(webhook.lastDelivery) }),
	};
}

function deliveryOf(delivery: WebhookDelivery): UiWebhookDelivery {
	return {
		id: delivery.id,
		event: delivery.eventType,
		at: delivery.deliveredAt ?? delivery.createdAt,
		...(delivery.lastStatus === undefined ? {} : { status: delivery.lastStatus }),
		// The API doesn't time a delivery.
		durationMs: 0,
		attempt: delivery.attempts,
		ok: delivery.state === "delivered",
	};
}

/** The start of a signing secret, to tell webhooks apart: `whsec_9c1e`. */
const secretPrefixOf = (secret: string): string => secret.slice(0, "whsec_".length + 4);

export function webhooksSource({ api }: Context): WebhooksSource {
	return {
		list: async (accountId) => (await api.listWebhooks({ account: accountId })).items.map((hook) => webhookOf(hook)),
		create: async (input) => {
			const description = input.description?.trim() ?? "";
			const made = await api.createWebhook({
				account: input.accountId,
				name: description === "" ? input.url : description,
				url: input.url,
				events: input.events,
			});
			return { webhook: webhookOf(made.webhook, secretPrefixOf(made.secret)), secret: made.secret };
		},
		update: async (id, change) => {
			let name: string | undefined;
			if (change.description !== undefined) {
				const description = change.description.trim();
				name = description !== "" ? description : (change.url ?? (await api.getWebhook(id)).url);
			}
			return webhookOf(
				await api.updateWebhook(id, {
					...(name === undefined ? {} : { name }),
					...(change.url === undefined ? {} : { url: change.url }),
					...(change.events === undefined ? {} : { events: change.events }),
					...(change.enabled === undefined ? {} : { enabled: change.enabled }),
				}),
			);
		},
		remove: (id) => api.deleteWebhook(id),
		deliveries: (id) => historyPage((cursor) => api.listWebhookDeliveries(id, after(cursor)), deliveryOf),
		test: async (id) => deliveryOf(await api.testWebhook(id)),
	};
}
