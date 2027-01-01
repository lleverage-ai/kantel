/**
 * Making a GitHub App for runners from a manifest: the person posts Kantel's form to GitHub, presses Create, and comes
 * back with a code Kantel trades for the App's key and webhook secret (`convertManifest`).
 * https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 *
 * The integration's ID is chosen before the App exists, as the manifest holds its webhook URL. It travels in the form's
 * `state`, sealed with who began it and in which account, so nothing is kept for one never finished, and nobody can
 * finish another's or have someone connect an App they didn't make.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { type Sealer, sealedAt } from "../secrets.ts";
import { base64ToBytes, bytesToBase64 } from "../util.ts";
import { RUNNER_EVENT, RUNNER_PERMISSIONS } from "./github-runners-check.ts";

/** GitHub keeps a new App's details for an hour. */
export const MANIFEST_TTL_MS = 60 * 60_000;
/** The longest name GitHub gives an App. */
const APP_NAME_MAX = 34;
const STATE_AT = sealedAt("githubRunners", "manifest", "state");

interface Started {
	readonly id: string;
	readonly accountId: string;
	readonly userId: string;
	readonly scope: computeSchema.GithubRunnersScope;
	readonly expiresAt: number;
}

export async function startManifest(
	sealer: Sealer,
	start: Omit<Started, "scope" | "expiresAt"> & {
		/** The organization to make it on; absent, the person's own GitHub account. */
		readonly owner?: string;
		readonly webhookUrl: string;
		/** The console's Runners page, which GitHub sends the browser back to. */
		readonly pageUrl: string;
	},
	now: number,
): Promise<{ readonly url: string; readonly manifest: string }> {
	const { owner, webhookUrl, pageUrl, ...who } = start;
	const scope = owner === undefined ? "repository" : "organization";
	const started: Started = { ...who, scope, expiresAt: now + MANIFEST_TTL_MS };
	// In a URL, so as base64 that needs no escapes.
	const sealed = JSON.stringify(await sealer.seal(JSON.stringify(started), STATE_AT));
	const state = bytesToBase64(new TextEncoder().encode(sealed))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
	const page =
		owner === undefined ? "settings/apps/new" : `organizations/${encodeURIComponent(owner)}/settings/apps/new`;
	return {
		url: `https://github.com/${page}?state=${state}`,
		manifest: JSON.stringify({
			name: `Kantel runners ${owner ?? ""}`.trim().slice(0, APP_NAME_MAX).trim(),
			url: pageUrl,
			description: "Gives GitHub Actions jobs runners on Kantel.",
			public: false,
			hook_attributes: { url: webhookUrl, active: true },
			redirect_url: pageUrl,
			// After it is installed, back to the page, which then says it works.
			setup_url: pageUrl,
			default_events: [RUNNER_EVENT],
			default_permissions: RUNNER_PERMISSIONS[scope],
		}),
	};
}

/** What `startManifest` sealed in `state`, for the person who began it and while GitHub still has the App's details. */
export async function openManifestState(
	sealer: Sealer,
	state: string,
	userId: string,
	now: number,
): Promise<Omit<Started, "expiresAt">> {
	let started: Started;
	try {
		const sealed = new TextDecoder().decode(base64ToBytes(state.replaceAll("-", "+").replaceAll("_", "/")));
		started = JSON.parse(await sealer.openText(JSON.parse(sealed), STATE_AT));
	} catch {
		throw new KantelError("invalid", "This isn't a GitHub App this Kantel started making: start again");
	}
	if (started.userId !== userId) {
		throw new KantelError(
			"forbidden",
			"Someone else started making this GitHub App: they finish it, or you start again",
		);
	}
	if (started.expiresAt <= now)
		throw new KantelError("invalid", "Making the GitHub App took over an hour: start again");
	return started;
}
