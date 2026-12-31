// The compute console's source over Kantel's public compute API (`@kantel/api`'s generated SDK, `/v1/whoami`,
// `/v1/sandboxes` and the rest), for when the console talks to a real compute plane rather than `@kantel/ui`'s
// fixtures. Same-origin under /v1, like the Environments page: behind Cloudflare Access the browser's cookie signs each
// call in; signed in another way, `headers` adds the bearer.
//
// A gateway that doesn't serve the routes (an older one, or one built without compute) answers 404 to the first call,
// and `apiCompute` throws. The UI's records are shaped for its pages, not the API, so each source maps the API's records
// field by field. Where the UI has a field the API lacks, a neutral value stands in, with a comment saying so; where
// the UI asks for something no route does, the call rejects with a sentence saying Kantel's API can't do it yet.
// Timestamps need no conversion: both sides use epoch milliseconds, except the base image fields (a sandbox's and a
// saved snapshot's `base`, and the admin images overview), whose times are ISO strings and are parsed here. The
// account goes in the query of a read and in the body of a write, as the contract's `account` field says.

import {
	type Caller,
	createKantelClient,
	KantelApiError,
	type KantelClient,
	type KantelClientOptions,
} from "@kantel/api/sdk";
import type { ComputeSource, HostingMode } from "@kantel/ui";
import { withCreateKeys } from "./create-keys.ts";
import { liveSandboxes } from "./live-sandboxes.ts";
import { liveUsage, withUsage } from "./live-usage.ts";
import { accountsSource } from "./source/accounts.ts";
import { devicesSource } from "./source/devices.ts";
import { egressSource } from "./source/egress.ts";
import { environmentsSource } from "./source/environments.ts";
import { readFeatures } from "./source/features.ts";
import { hostsSource, ownHostsSource } from "./source/hosts.ts";
import { imagesSource } from "./source/images.ts";
import { keysSource, personalTokensSource } from "./source/keys.ts";
import { mountsSource } from "./source/mounts.ts";
import { proxySource } from "./source/proxy.ts";
import { runnersSource } from "./source/runners.ts";
import { sandboxesSource } from "./source/sandboxes.ts";
import type { Context } from "./source/shared.ts";
import { snapshotsSource } from "./source/snapshots.ts";
import { stickyDisksSource } from "./source/sticky-disks.ts";
import { telemetrySource } from "./source/telemetry.ts";
import { templatesSource } from "./source/templates.ts";
import { webhooksSource } from "./source/webhooks.ts";

export { KantelApiError };

export interface ComputeApiOptions {
	/** Default `/v1`, on this origin. */
	readonly baseUrl?: string;
	/** Credentials for every call, such as `Authorization`; none behind Access. */
	readonly headers?: KantelClientOptions["headers"];
	readonly fetch?: typeof fetch;
	/** Cancels the initial `/v1/whoami` (and any fallback probes) when a speculative boot is discarded. */
	readonly signal?: AbortSignal;
	/** A 401 from any call: the sign-in has ended. */
	readonly onUnauthenticated?: () => void;
	/** Default `self-hosted`. */
	readonly hosting?: HostingMode;
}

/** The page's own host, outside a browser none. */
const pageHost = (): string | undefined => {
	const host = (globalThis as { location?: { host?: string } }).location?.host;
	return host === undefined || host === "" ? undefined : host;
};

/** What the sources share, for the person signed in. */
function contextFor(api: KantelClient, caller: Caller, hosting: HostingMode): Context {
	// The domain sandbox addresses are under. A deployment that has one names it on the caller (`sandboxDomain`): the
	// hosted service's is kantel.run, a domain apart from the console's, so the page's own host is never it. One that
	// names none answers only its subdomain. The one hostname it does answer is its SSH gateway's, `ssh.<domain>` as
	// the UI's `sshCommand` writes it, so once an access call has given one the domain comes from that. Until then the
	// page's own host is the nearest guess (a self-hosted install serves the console and its sandboxes under one name),
	// and outside a browser, as in tests, "localhost".
	const named = caller.sandboxDomain?.trim().toLowerCase() || undefined;
	let learned: string | undefined;
	const fallback = pageHost() ?? "localhost";
	return {
		api,
		hosting,
		domain: () => named ?? learned ?? fallback,
		learnHost: (host) => {
			learned = host.replace(/^ssh\./, "");
		},
		caller,
		environmentNames: new Map(),
		hostNames: new Map(),
		sandboxNames: new Map(),
		bucketSources: new Map(),
		unnamed: new Set(),
		live: liveSandboxes(api),
	};
}

/** The API's calls: a 401 is told, and until `booted` each is cancelled when a speculative boot is discarded. */
function watchedFetch(options: ComputeApiOptions): { readonly watched: typeof fetch; readonly booted: () => void } {
	const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
	let booting = true;
	const watched: typeof fetch = async (input, init) => {
		const bootSignal = booting ? options.signal : undefined;
		const signal =
			bootSignal === undefined
				? init?.signal
				: init?.signal == null
					? bootSignal
					: AbortSignal.any([bootSignal, init.signal]);
		const response = await doFetch(input, signal === undefined ? init : { ...init, signal });
		if (response.status === 401) options.onUnauthenticated?.();
		return response;
	};
	return {
		watched,
		booted: () => {
			booting = false;
		},
	};
}

/**
 * The compute console on the gateway this console is served by. Asks who is calling first: a gateway that doesn't
 * serve the compute routes answers 404, this throws, and the console says so. The
 * hosts and images sources are there only for a deployment super-admin; billing isn't, as the API has no plans.
 */
export async function apiCompute(options: ComputeApiOptions = {}): Promise<ComputeSource> {
	const { watched, booted } = watchedFetch(options);
	const api = withCreateKeys(
		createKantelClient({
			baseUrl: options.baseUrl ?? "/v1",
			...(options.headers === undefined ? {} : { headers: options.headers }),
			fetch: watched,
		}),
	);
	let context: Context;
	let offered: Awaited<ReturnType<typeof readFeatures>>;
	try {
		// The probe: the routes are served, and who is calling.
		context = contextFor(api, await api.getCaller(), options.hosting ?? "self-hosted");
		offered = await readFeatures(context);
	} finally {
		booted();
	}
	const { caller } = context;
	// The live graphs' reads, all in live-usage.ts.
	const usage = liveUsage(api);

	return {
		hosting: context.hosting,
		get domain() {
			return context.domain();
		},
		accounts: accountsSource(context),
		sandboxes: {
			...withUsage(sandboxesSource(context), "usageSeries", usage.sandbox),
			usageHistory: usage.history,
		},
		snapshots: snapshotsSource(context),
		keys: keysSource(context),
		proxy: proxySource(context),
		environments: environmentsSource(context),
		...(offered.templates ? { templates: templatesSource(context) } : {}),
		egress: egressSource(context),
		webhooks: webhooksSource(context),
		telemetry: telemetrySource(context),
		...(caller.superAdmin ? { hosts: withUsage(hostsSource(context), "usage", usage.host) } : {}),
		...(caller.superAdmin && offered.images ? { images: imagesSource(context) } : {}),
		// Anyone else manages their accounts' own hosts, where the deployment allows it.
		...(offered.ownHosts
			? {
					ownHosts: (accountId: string) =>
						withUsage(ownHostsSource(context, accountId), "usage", usage.ownHost(accountId)),
				}
			: {}),
		// Bundles and bucket sources, where the deployment has turned mounts on; absent, nothing about mounts is shown.
		...(offered.mounts ? { mounts: mountsSource(context) } : {}),
		// Sticky disks, where the deployment has turned them on; absent, there is no Disks page.
		...(offered.stickyDisks ? { stickyDisks: stickyDisksSource(context) } : {}),
		// GitHub runners, where a gateway that has the page's routes says it offers them.
		...(caller.features?.githubRunners === true ? { runners: runnersSource(context) } : {}),
		// Only a person approves a device; a console signed in with a key or a personal token has nothing to approve with.
		...(caller.apiKey === undefined && caller.personalToken === undefined ? { devices: devicesSource(context) } : {}),
		// A person's own tokens, which a key has none of.
		...(caller.apiKey === undefined ? { personalTokens: personalTokensSource(context) } : {}),
	};
}
