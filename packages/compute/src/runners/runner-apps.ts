/**
 * The runner integrations' secrets, and what is made with them: each one's GitHub App and its webhook's verification key,
 * kept here once made until what they were made from changes. It needs the sealer and how to reach GitHub.
 */

import { type SealedValue, type Sealer, sameSealedValue, sealedAt } from "../secrets.ts";
import { bytesToBase64 } from "../util.ts";
import { type GithubApp, importWebhookKey, type WebhookKey } from "./github-app.ts";
import type { StoredGithubRunners } from "./runner-records.ts";

export interface RunnerAppsOptions {
	readonly sealer: () => Sealer;
	readonly github: (credentials: { readonly appId: number; readonly privateKey: string }) => GithubApp;
}

export interface RunnerApps {
	/** The integration's GitHub App, made again when its App or key changes. */
	appOf(record: StoredGithubRunners): Promise<GithubApp>;
	/** The integration's imported HMAC verification key, refreshed whenever its sealed ciphertext or sealer changes. */
	webhookKeyOf(record: StoredGithubRunners): Promise<WebhookKey>;
	/** A webhook secret, by default a new one, and the record's sealed value for it. */
	sealSecret(id: string, secret?: string): Promise<{ readonly webhookSecret: SealedValue; readonly secret: string }>;
	/** `sealSecret`, and the record's sealed value for `privateKey`. */
	seal(
		id: string,
		privateKey: string,
		webhookSecret?: string,
	): Promise<{ readonly privateKey: SealedValue; readonly webhookSecret: SealedValue; readonly secret: string }>;
	/** Drops what is kept of an integration that has gone. */
	forget(integrationId: string): void;
}

export function createRunnerApps(options: RunnerAppsOptions): RunnerApps {
	const apps = new Map<string, { readonly appId: number; readonly sealed: string; readonly app: GithubApp }>();
	/**
	 * Imported HMAC verification keys, keyed by integration ID and validated against the freshly-read sealed ciphertext
	 * (`record.webhookSecret`) and sealer instance on every delivery. Because `receive` always reads the integration
	 * record from the shared store first, a rotated secret (fresh IV/ciphertext) or a deleted/retiring integration
	 * invalidates the old key at once on every replica.
	 */
	const webhookKeys = new Map<
		string,
		{ readonly sealer: Sealer; readonly sealed: SealedValue; readonly key: WebhookKey }
	>();

	async function appOf(record: StoredGithubRunners): Promise<GithubApp> {
		const sealed = JSON.stringify(record.privateKey);
		const cached = apps.get(record.id);
		if (cached !== undefined && cached.appId === record.appId && cached.sealed === sealed) return cached.app;
		const privateKey = await options
			.sealer()
			.openText(record.privateKey, sealedAt("githubRunners", record.id, "privateKey"));
		const app = options.github({ appId: record.appId, privateKey });
		apps.set(record.id, { appId: record.appId, sealed, app });
		return app;
	}

	async function sealSecret(
		id: string,
		secret = bytesToBase64(crypto.getRandomValues(new Uint8Array(32))).replace(/[+/=]/g, ""),
	) {
		const webhookSecret = await options.sealer().seal(secret, sealedAt("githubRunners", id, "webhookSecret"));
		return { webhookSecret, secret };
	}

	/** The integration's imported HMAC verification key, refreshed whenever its sealed ciphertext or sealer changes. */
	async function webhookKeyOf(record: StoredGithubRunners): Promise<WebhookKey> {
		const sealer = options.sealer();
		const cached = webhookKeys.get(record.id);
		if (cached !== undefined && cached.sealer === sealer && sameSealedValue(cached.sealed, record.webhookSecret)) {
			return cached.key;
		}
		const secret = await sealer.openText(record.webhookSecret, sealedAt("githubRunners", record.id, "webhookSecret"));
		const key = await importWebhookKey(secret);
		webhookKeys.set(record.id, { sealer, sealed: record.webhookSecret, key });
		return key;
	}

	return {
		appOf,
		webhookKeyOf,
		sealSecret,

		async seal(id, privateKey, webhookSecret) {
			return {
				privateKey: await options.sealer().seal(privateKey, sealedAt("githubRunners", id, "privateKey")),
				...(await sealSecret(id, webhookSecret)),
			};
		},
		forget(integrationId) {
			apps.delete(integrationId);
			webhookKeys.delete(integrationId);
		},
	};
}
