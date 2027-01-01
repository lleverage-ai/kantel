// Lleverage's webhooks and what was sent to them, some of it refused.

import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { Webhook, WebhookDelivery } from "../compute-model.ts";
import { LLEVERAGE } from "./accounts.ts";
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
