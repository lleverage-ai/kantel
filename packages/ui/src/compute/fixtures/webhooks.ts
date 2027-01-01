// Lleverage's webhooks and what was sent to them, some of it refused.

import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { Webhook, WebhookDelivery, WebhooksSource } from "../compute-model.ts";
import { LLEVERAGE } from "./accounts.ts";
import { fakeSecret, nextId } from "./ids.ts";
import { type FixtureState, find } from "./state.ts";
import { FIXTURE_NOW } from "./time.ts";

const delivery = (
	id: string,
	event: WebhookDelivery["event"],
	ago: number,
	status: number | undefined,
	attempt = 1,
): WebhookDelivery => ({
	id,
	event,
	at: FIXTURE_NOW - ago,
	...(status === undefined ? {} : { status }),
	durationMs: status === undefined ? 10_000 : 120 + ((id.length * 37) % 200),
	attempt,
	ok: status !== undefined && status < 300,
});

export const DELIVERIES: Readonly<Record<string, readonly WebhookDelivery[]>> = {
	whk_slack: [
		delivery("dlv_1", "sandbox.error", 12 * MINUTE, 200),
		delivery("dlv_2", "sandbox.running", 50 * MINUTE, 200),
		delivery("dlv_3", "sandbox.stopped", 20 * HOUR, 200),
	],
	whk_ops: [
		delivery("dlv_4", "sandbox.stopped", 20 * HOUR, undefined, 3),
		delivery("dlv_5", "sandbox.stopped", 20 * HOUR + 5 * MINUTE, 503, 2),
		delivery("dlv_6", "sandbox.stopped", 20 * HOUR + 6 * MINUTE, 503, 1),
	],
};

export const WEBHOOKS: readonly Webhook[] = [
	{
		id: "whk_slack",
		accountId: LLEVERAGE.id,
		url: "https://hooks.example.com/kantel/sandbox-alerts",
		description: "Alerts channel",
		events: ["sandbox.error", "sandbox.running", "sandbox.stopped"],
		enabled: true,
		createdAt: FIXTURE_NOW - 14 * DAY,
		secretPrefix: "whsec_9c1e",
		lastDelivery: DELIVERIES.whk_slack?.[0] as WebhookDelivery,
	},
	{
		id: "whk_ops",
		accountId: LLEVERAGE.id,
		url: "https://ops.example.com/webhooks/kantel",
		events: ["sandbox.stopped", "sandbox.deleted", "snapshot.saved"],
		enabled: true,
		createdAt: FIXTURE_NOW - 40 * DAY,
		secretPrefix: "whsec_44ab",
		lastDelivery: DELIVERIES.whk_ops?.[0] as WebhookDelivery,
	},
];

export function createWebhookFixtures({ options, gate, now, moved }: FixtureState): WebhooksSource {
	const webhooks = new Map<string, Webhook>(
		(options.empty === true ? [] : WEBHOOKS).map((hook) => [
			hook.id,
			{
				...moved(hook, ["createdAt"]),
				...(hook.lastDelivery === undefined ? {} : { lastDelivery: moved(hook.lastDelivery, ["at"]) }),
			},
		]),
	);
	const deliveries = new Map<string, WebhookDelivery[]>(
		Object.entries(DELIVERIES).map(([id, list]) => [id, list.map((entry) => moved(entry, ["at"]))]),
	);
	return {
		list: (accountId) => gate(() => [...webhooks.values()].filter((hook) => hook.accountId === accountId)),
		create: (input) =>
			gate(() => {
				const secret = fakeSecret("whsec_");
				const webhook: Webhook = {
					id: nextId("whk"),
					accountId: input.accountId,
					url: input.url,
					...(input.description === undefined || input.description === "" ? {} : { description: input.description }),
					events: [...input.events],
					enabled: true,
					createdAt: now(),
					secretPrefix: secret.slice(0, 10),
				};
				webhooks.set(webhook.id, webhook);
				return { webhook, secret };
			}),
		update: (id, change) =>
			gate(() => {
				const webhook = { ...find(webhooks, id, "webhook"), ...change };
				webhooks.set(id, webhook);
				return webhook;
			}),
		remove: (id) =>
			gate(() => {
				webhooks.delete(id);
			}),
		deliveries: (id) => gate(() => ({ items: deliveries.get(id) ?? [] })),
		test: (id) =>
			gate(() => {
				const hook = find(webhooks, id, "webhook");
				const sent: WebhookDelivery = {
					id: nextId("dlv"),
					event: hook.events[0] ?? "sandbox.running",
					at: now(),
					status: 200,
					durationMs: 143,
					attempt: 1,
					ok: true,
				};
				deliveries.set(id, [sent, ...(deliveries.get(id) ?? [])]);
				webhooks.set(id, { ...hook, lastDelivery: sent });
				return sent;
			}),
	};
}
