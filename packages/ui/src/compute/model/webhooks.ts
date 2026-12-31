// Webhooks and their deliveries.

import type { HistoryPage } from "../compute-model.ts";

/** The public API's `EventType` (#541). */
export type WebhookEvent =
	| "sandbox.created"
	| "sandbox.running"
	| "sandbox.stopped"
	| "sandbox.paused"
	| "sandbox.error"
	| "sandbox.degraded"
	| "sandbox.recovered"
	| "sandbox.environments_changed"
	| "sandbox.git_signed"
	| "sandbox.git_sign_refused"
	| "sandbox.oom_kill"
	| "sandbox.upgraded"
	| "sandbox.lost"
	| "sandbox.recreated"
	| "sandbox.deleted"
	| "snapshot.saved"
	| "snapshot.deleted";

export const WEBHOOK_EVENTS: readonly { readonly event: WebhookEvent; readonly label: string }[] = [
	{ event: "sandbox.created", label: "A sandbox was created" },
	{ event: "sandbox.running", label: "A sandbox is running" },
	{ event: "sandbox.stopped", label: "A sandbox stopped" },
	{ event: "sandbox.paused", label: "A sandbox paused" },
	{ event: "sandbox.error", label: "A sandbox failed" },
	{ event: "sandbox.degraded", label: "A sandbox is degraded" },
	{ event: "sandbox.recovered", label: "A sandbox recovered" },
	{ event: "sandbox.environments_changed", label: "A sandbox's environments changed" },
	{ event: "sandbox.git_signed", label: "A sandbox signed a Git commit or tag" },
	{ event: "sandbox.git_sign_refused", label: "A sandbox's Git signing request was refused" },
	{ event: "sandbox.oom_kill", label: "A sandbox ran out of memory" },
	{ event: "sandbox.upgraded", label: "An isolate was upgraded to a microVM" },
	{ event: "sandbox.lost", label: "A sandbox was lost with its host" },
	{ event: "sandbox.recreated", label: "A sandbox was made again on another host" },
	{ event: "sandbox.deleted", label: "A sandbox was deleted" },
	{ event: "snapshot.saved", label: "A snapshot was saved" },
	{ event: "snapshot.deleted", label: "A snapshot was deleted" },
];

export interface WebhookDelivery {
	readonly id: string;
	readonly event: WebhookEvent;
	readonly at: number;
	/** The endpoint's HTTP status; absent when it couldn't be reached. */
	readonly status?: number;
	readonly durationMs: number;
	readonly attempt: number;
	readonly ok: boolean;
}

export interface Webhook {
	readonly id: string;
	readonly accountId: string;
	readonly url: string;
	readonly description?: string;
	readonly events: readonly WebhookEvent[];
	readonly enabled: boolean;
	readonly createdAt: number;
	/** The start of the signing secret: `whsec_9c1e`. */
	readonly secretPrefix: string;
	readonly lastDelivery?: WebhookDelivery;
}

export interface CreatedWebhook {
	readonly webhook: Webhook;
	/** The signing secret, shown once. */
	readonly secret: string;
}

export interface WebhooksSource {
	list(accountId: string): Promise<readonly Webhook[]>;
	create(input: {
		readonly accountId: string;
		readonly url: string;
		readonly description?: string;
		readonly events: readonly WebhookEvent[];
	}): Promise<CreatedWebhook>;
	update(id: string, change: Partial<Pick<Webhook, "url" | "description" | "events" | "enabled">>): Promise<Webhook>;
	remove(id: string): Promise<void>;
	deliveries(id: string): Promise<HistoryPage<WebhookDelivery>>;
	/** Sends a test event now. */
	test(id: string): Promise<WebhookDelivery>;
}
