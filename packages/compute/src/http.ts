/**
 * The compute plane's HTTP API: `@kantel/api`'s `computeRoutes` under `/v1` (by default), over the service in
 * `service.ts`. It signs the caller in (an API key, or the host's person authenticator) only for a request that is for
 * one of its routes, and resolves `undefined` for any other, so a gateway can chain it before its own routes. Errors
 * answer `{ error: { code, message, details? } }` with `STATUS_BY_CODE`'s status, and 401 `unauthenticated` for a missing or
 * bad credential.
 *
 * A signed file URL (`/v1/file-urls/{token}`, with mounts) is answered before any of that, with no credential: its
 * token is the grant. Nothing here reads a request's body: the router reads a route's JSON body (up to
 * `COMPUTE_BODY_LIMIT`), and a route with a raw body (`rawBody`: a bundle's tar, an archive) or a file URL gets the
 * request with its body unread, to stream however large it is.
 */
import {
	computeRoutes,
	createRouter,
	pathPattern,
	publicComputeRoutes,
	type SignedInComputeRoutes,
	STATUS_BY_CODE,
} from "@kantel/api";
import { isKantelError } from "@kantel/contracts";
import { type AuthenticatePerson, authenticate, UnauthenticatedError } from "./auth.ts";
import { createDutyTimer, type DutySchedule, type DutyTimer, NEVER } from "./due.ts";
import { failureKind, failurePlace } from "./failure-log.ts";
import { FILE_URL_PATH } from "./mounts.ts";
import { createOutbound, type Outbound } from "./outbound.ts";
import { sealerFor } from "./secrets.ts";
import { type ComputeService, type ComputeServiceOptions, createComputeService } from "./service.ts";
import { type ComputeStore, createMemoryStore, fenceClosedAccounts } from "./store.ts";
import { createStoredSecrets, SEAL_STORED_SETTING, type SealMode } from "./stored-secrets.ts";
import { createTelemetryExporter, type TelemetryExporter } from "./telemetry.ts";
import { type RequestTiming, timeRequest } from "./timing.ts";
import { createWebhookDispatcher, type WebhookDispatcher } from "./webhooks.ts";

/** The longest body a compute route reads: a 1 MiB file in base64, with room for the rest. */
export const COMPUTE_BODY_LIMIT = 2 * 1024 * 1024;
/**
 * The host agent's own paths beside the account hosts' `/hosts/{hostId}` (`@kantel/hosts/http`): never the compute API's,
 * so a gateway with no host routes answers them 404 rather than asking for a sign-in. A host's ID starts `host_`.
 */
const HOST_AGENT_PATH = /^\/hosts\/(?:register|connect)$/;
/** A signed file URL's path under the base path: its token is one path segment. */
const FILE_URL = new RegExp(`^${FILE_URL_PATH}/([A-Za-z0-9_-]+)$`);
/** A GitHub App's webhook for a runner integration: no sign-in, its signature is the check (`githubWebhook`). */
const GITHUB_WEBHOOK = /^\/github-runners\/(ghr_[a-z0-9]+)\/webhook$/;
/** The methods a signed file URL answers: a download's GET (and HEAD), an upload's PUT. */
const FILE_URL_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "PUT"]);

/** What `createComputeApi` makes for the service itself, so no caller gives it. */
type MadeForService = "dispatcher" | "exporter" | "secrets" | "sealer" | "apiBasePath" | "wakeAt";

/** The service's own options, all but those made here, and what the HTTP API needs besides. */
export interface ComputeApiOptions extends Omit<ComputeServiceOptions, MadeForService | "store" | "outbound" | "now"> {
	/** Default an in-memory store. */
	readonly store?: ComputeStore;
	/** Checks a bearer that isn't an API key; absent, only API keys sign in. */
	readonly authenticatePerson?: AuthenticatePerson;
	/**
	 * The guard on webhook deliveries and telemetry exports, and on their URLs as they are saved (`outbound.ts`). A
	 * gateway on Node or Bun gives `createNodeOutbound`'s, which judges the address it dials. Default one over `fetch`.
	 */
	readonly outbound?: Outbound;
	/** What the default guard sends with. Default the global `fetch`. */
	readonly fetch?: typeof fetch;
	/** Default `Date.now`. */
	readonly now?: () => number;
	/** The prefix before every route. Default `/v1`. */
	readonly basePath?: string;
	/**
	 * How duties (sweeps, webhooks, deletions, GitHub runners, lost hosts) are scheduled (`DutySchedule`):
	 * - `{ mode: "manual" }` (default, for tests): nothing runs on a timer.
	 * - `{ mode: "alarm", wakeAt }`: an external alarm (such as a Durable Object's) wakes to run `service.runDuties()`.
	 * - `{ mode: "timer", reconcileMs? }`: one in-process timer wakes when the soonest duty is due, plus an optional slow
	 *   check for work left by another gateway replica.
	 */
	readonly duties?: DutySchedule;
	/**
	 * `KANTEL_SECRETS_KEY`: 32 bytes, base64, sealing environments' protected values and secret files. Absent, a memory
	 * store makes one for the process and a persistent store refuses them. Not a key: `createComputeApi` throws.
	 */
	readonly secretsKey?: string;
	/** `KANTEL_SECRETS_OTHER_KEYS`: keys that only open what they sealed, while the key is changed (`resealing.ts`). */
	readonly otherSecretsKeys?: readonly string[];
	/**
	 * `KANTEL_SEAL_STORED_SECRETS`: whether webhooks' signing secrets and the header values of telemetry exports and
	 * proxies' upstreams are written sealed with that key too (`stored-secrets.ts`). Default `off`, as gateways from before
	 * can't read them sealed. `on` and `undo` without a key: `createComputeApi` throws.
	 */
	readonly sealStoredSecrets?: SealMode;
	/** Called once per matched compute API request with its route template, status, handler time, host wait and store reads. */
	readonly onRequest?: (timing: RequestTiming) => void;
}

export interface ComputeApi {
	/** Answers a compute route, or resolves `undefined` when the request is for none of them. */
	fetch(request: Request): Promise<Response | undefined>;
	readonly dispatcher: WebhookDispatcher;
	readonly exporter: TelemetryExporter;
	readonly store: ComputeStore;
	readonly service: ComputeService;
	/** Stops the timers, kills detached commands and waits for the work under way. */
	close(): Promise<void>;
}

const json = (body: unknown, status: number, headers: { readonly [name: string]: string } = {}): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
	});

/**
 * The error response for a failure of a call of `route`: a KantelError's code, status and details (a placement's
 * `reason`, a `SandboxNotRunning`), 401 for no valid credential, else 500, which nobody expected: it is logged, and
 * the answer has the reference it is logged under.
 */
function errorResponse(route: string, error: unknown): Response {
	if (error instanceof UnauthenticatedError) {
		return json({ error: { code: "unauthenticated", message: error.message } }, 401, {
			"www-authenticate": 'Bearer realm="kantel"',
		});
	}
	if (isKantelError(error)) {
		const { details } = error;
		return json(
			{ error: { code: error.code, message: error.message, ...(details === undefined ? {} : { details }) } },
			STATUS_BY_CODE[error.code],
		);
	}
	const reference = `err_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
	console.error(`kantel: ${route} failed, ${reference}: ${failureKind(error)}${failurePlace(error)}`);
	return json({ error: { code: "unavailable", message: `The compute API failed (${reference})` } }, 500);
}

/** The compute plane's API over a backend, with its webhook dispatcher and telemetry exporter. */
export function createComputeApi(options: ComputeApiOptions): ComputeApi {
	const store = fenceClosedAccounts(options.store ?? createMemoryStore());
	const now = options.now ?? (() => Date.now());
	const basePath = (options.basePath ?? "/v1").replace(/\/+$/, "");
	const sealer = sealerFor(store, options.secretsKey, options.otherSecretsKeys);
	const secrets = createStoredSecrets({
		store,
		now,
		log: (message) => console.log(`kantel: ${message}`),
		warn: (message) => console.warn(`kantel: ${message}`),
		...(sealer === undefined ? {} : { sealer }),
		...(options.sealStoredSecrets === undefined ? {} : { mode: options.sealStoredSecrets }),
	});
	if (options.secretsKey !== undefined && (options.sealStoredSecrets ?? "off") === "off") {
		console.log(
			`kantel: webhook secrets and header values are stored unsealed; once no gateway runs an older version, set ${SEAL_STORED_SETTING}=on to seal them with the secrets key`,
		);
	}
	const outbound = options.outbound ?? createOutbound(options.fetch === undefined ? {} : { fetch: options.fetch });
	let service: ComputeService | undefined;
	const duties = options.duties ?? { mode: "manual" };
	let dutyTimer: DutyTimer | undefined;
	let wakeAt: ((at: number) => Promise<void> | void) | undefined;
	if (duties.mode === "alarm") {
		wakeAt = duties.wakeAt;
	} else if (duties.mode === "timer") {
		dutyTimer = createDutyTimer({
			run: () => (service === undefined ? Promise.resolve(undefined) : service.runDuties()),
			now,
			...(duties.reconcileMs === undefined ? {} : { reconcileMs: duties.reconcileMs }),
		});
		wakeAt = (at) => dutyTimer?.wakeAt(at);
	}
	const dispatcher = createWebhookDispatcher({
		store,
		secrets,
		now,
		outbound,
		...(wakeAt === undefined ? {} : { wakeAt }),
	});
	const exporter = createTelemetryExporter({
		store,
		secrets,
		now,
		outbound,
		collect: async (accountIds) => (service === undefined ? [] : service.sampleUsage(accountIds)),
	});
	// Every option goes on, so one the service gains can't be left out here; the API's own mean nothing to it.
	const created = createComputeService({
		...options,
		store,
		dispatcher,
		exporter,
		outbound,
		secrets,
		now,
		apiBasePath: basePath,
		...(wakeAt === undefined ? {} : { wakeAt }),
		...(sealer === undefined ? {} : { sealer }),
	});
	service = created;
	dutyTimer?.start();
	// No write wakes the deployment for what was stored before it started.
	secrets
		.start()
		// Tried again by the wake.
		.catch(() => undefined)
		.then(() => (secrets.dueAt() === NEVER ? undefined : wakeAt?.(now())))
		.catch((error: unknown) => console.error("kantel: could not schedule sealing stored secrets", error));
	const publicIds = new Set<string>(Object.keys(publicComputeRoutes));
	const signedInRoutes = Object.fromEntries(
		Object.entries(computeRoutes).filter(([id]) => !publicIds.has(id)),
	) as unknown as SignedInComputeRoutes;
	const routerOptions = { basePath, maxBodyBytes: COMPUTE_BODY_LIMIT };
	const router = createRouter(signedInRoutes, created.handlers, routerOptions);
	// The routes that take no credential are answered before anyone is signed in.
	const publicRouter = createRouter(publicComputeRoutes, created.publicHandlers, routerOptions);
	const routes = Object.values(computeRoutes).map((route) => ({
		method: route.method,
		pattern: pathPattern(route.path),
		template: `${basePath}${route.path}`,
	}));
	const fileUrlTemplate = `${basePath}${FILE_URL_PATH}/{token}`;
	const githubWebhookTemplate = `${basePath}/github-runners/{integrationId}/webhook`;
	const onRequest = options.onRequest;
	/** Answers a call of `route` with `answer`, or with its failure, and reports how long it took. */
	const runTimed = (method: string, route: string, answer: () => Promise<Response>): Promise<Response> => {
		const run = async () => {
			try {
				return await answer();
			} catch (error) {
				return errorResponse(`${method} ${route}`, error);
			}
		};
		return onRequest === undefined ? run() : timeRequest(method, route, run, onRequest);
	};

	return {
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) return undefined;
			const path = url.pathname.slice(basePath.length) || "/";
			const fileUrl = FILE_URL.exec(path);
			if (fileUrl !== null) {
				return runTimed(request.method, fileUrlTemplate, async () => {
					// No sign-in: whoever holds the URL may use it, as the token is the grant (`serveFileUrl` checks it).
					if (!FILE_URL_METHODS.has(request.method)) {
						return json({ error: { code: "invalid", message: `${request.method} is not allowed here` } }, 405, {
							allow: [...FILE_URL_METHODS].join(", "),
						});
					}
					return created.serveFileUrl(fileUrl[1] as string, request);
				});
			}
			const githubWebhook = GITHUB_WEBHOOK.exec(path);
			if (githubWebhook !== null) {
				return runTimed(request.method, githubWebhookTemplate, async () =>
					created.githubWebhook(githubWebhook[1] as string, request),
				);
			}
			if (HOST_AGENT_PATH.test(path)) return undefined;
			let matched: string | undefined;
			for (const route of routes) {
				if (!route.pattern.test(path)) continue;
				matched = route.template;
				if (route.method === request.method) break;
			}
			if (matched === undefined) return undefined;
			return runTimed(request.method, matched, async () => {
				const open = await publicRouter(undefined, request);
				if (open !== undefined) return open;
				const principal = await authenticate(request, {
					store,
					now: now(),
					...(options.authenticatePerson === undefined ? {} : { authenticatePerson: options.authenticatePerson }),
				});
				const answered = await router(principal, request);
				if (answered !== undefined) return answered;
				return json({ error: { code: "invalid", message: `${request.method} is not allowed here` } }, 405);
			});
		},
		dispatcher,
		exporter,
		store,
		service: created,
		async close() {
			dutyTimer?.stop();
			dispatcher.stop();
			exporter.stop();
			await created.close();
		},
	};
}
