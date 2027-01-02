// The self-hosted gateway: one fetch handler that mounts the compute plane and Kantel's identity behind the
// deployment's authenticator, and serves the console's static build beside them.
//
//   an exposed port's name      a sandbox's exposed port (compute.ts), before any other route
//   /healthz                    liveness, no credentials
//   /readyz                     readiness, no credentials: 200 once the database answers within READY_TIMEOUT_MS, else 503
//   /auth/otp/start, /verify    email one-time PIN sign-in (@kantel/identity/otp/http), no credentials, limited per
//   /auth/session/cookie, /end  client address; it issues Kantel sessions (`kts_…`), which every API below accepts
//   /auth/oauth/<provider>/...  sign-in with GitHub and Google (@kantel/identity/oauth), for each provider whose OAuth
//   /auth/oauth/session         client is set (with KANTEL_PUBLIC_URL); the same limit and the same sessions. Invite-only
//                               as email codes are: a verified email matches an invited person. Off, they are 404
//   /v1/deployment              which implementation backs each contract, and where mail goes (credentials needed)
//   /v1/hosts/...               what `kantel-host` calls: registration, its tunnel, the host images and its sandboxes'
//                               bundles (compute.ts)
//   /v1/file-urls/{token}       a signed file URL, whose token is its grant: no credentials
//   /v1/...                     the compute plane's API (@kantel/compute, compute.ts): sandboxes, snapshots, keys,
//                               webhooks, OpenTelemetry, organisations, billing and hosts
//   /v1/audit/events, /event    audit query API (@kantel/audit/http)
//   /v1/me, /v1/projects        who is signed in and their projects, members and a host app's API keys
//   /v1/keys, /v1/members, ...  (@kantel/identity/http); a 401 there names `email_otp` when sign-in by email is set up,
//                               and `github` and `google` when they are, so the console offers them
//   any other /v1/...           404: the agent plane's session, model, connection, approval, vault, skills, memory,
//                               sharing, workspace and browser APIs were removed
//   anything else               the console (apps/console's build), with index.html for its client-side routes
//
// Every route but an exposed port's refuses a browser's write that doesn't come from the console (403,
// @kantel/identity/csrf): a request that changes something and has no Authorization header must name the console's
// origin in Origin (this host over http or https, or KANTEL_PUBLIC_URL), with Sec-Fetch-Site: same-origin when sent. An
// API key or a Kantel session sent as a bearer passes unchanged. The console's own session comes as a cookie and its
// key, which become that bearer there (@kantel/identity/console-session): no route reads a session from a cookie.
import { createAuditQueryHandler } from "@kantel/audit/http";
import {
	createRequestTimingLogger,
	gatewayHostRouteTemplate,
	gatewayRouteTemplate,
	type RequestTiming,
	timeOptionalRequest,
	timeRequest,
} from "@kantel/compute";
import { type Authenticator, SESSION_COOKIE_PATH, SESSION_END_PATH, type SignInMethod } from "@kantel/contracts";
import { type AddressLimitOptions, createAddressLimit } from "@kantel/identity/address-limit";
import { createAuthenticator, withAuthentication } from "@kantel/identity/authenticator";
import { admitConsole } from "@kantel/identity/console-session";
import { createIdentityHandler, isIdentityPath } from "@kantel/identity/http";
import { type InviteMailer, isInviteMailer } from "@kantel/identity/invites";
import { createOAuthSignIn, isOAuthPath, type OAuthClients, type OAuthSignInOptions } from "@kantel/identity/oauth";
import { createEmailOtp, kantelSessionProvider, type OtpMailer } from "@kantel/identity/otp";
import { createOtpHandler, SIGN_IN_PATHS } from "@kantel/identity/otp/http";
import type { GatewayComponents } from "./components.ts";
import type { MailDescription } from "./mail.ts";
import { createStaticHandler } from "./static.ts";
import { resolveClientAddress, type TrustedProxies } from "./trusted-proxies.ts";

export interface GatewayOptions {
	readonly components: GatewayComponents;
	/** The mail configuration, without credentials, shown at `/v1/deployment`. */
	readonly mail?: MailDescription;
	/**
	 * Sends sign-in codes. Without it the sign-in routes answer 503: nobody could read a code. Kantel sessions still
	 * authenticate. One that is an `InviteMailer` too (the SMTP mailer is) emails each invite; otherwise the admin copies
	 * the link from the console.
	 */
	readonly mailer?: OtpMailer | (OtpMailer & InviteMailer);
	/** Sign-in requests one client address may make. Default: `SIGN_IN_LIMIT`. */
	readonly signInLimit?: AddressLimitOptions;
	/**
	 * Reverse proxies whose `X-Forwarded-For` header is trusted when keying `signInLimit` (`KANTEL_TRUSTED_PROXIES`).
	 * Default empty: `X-Forwarded-For` is ignored and only the TCP peer address is used.
	 */
	readonly trustedProxies?: TrustedProxies;
	/**
	 * Default: API keys and Kantel sessions through `createAuthenticator` over the components' identity directory and
	 * sign-in sessions.
	 */
	readonly authenticator?: Authenticator;
	/** The console's build directory (`apps/console/dist`). Without it, non-API paths are 404. */
	readonly consoleDir?: string;
	/** Where the console is served (KANTEL_PUBLIC_URL): an invite links to it. Default: the console's own page. */
	readonly publicOrigin?: string;
	/**
	 * Sign-in with GitHub and Google: each provider's OAuth client (`oauthClientsFromEnv`). Needs `publicOrigin`, which
	 * the providers' callbacks are under; without it, or a client, a provider's routes are 404.
	 */
	readonly oauth?: OAuthClients;
	/**
	 * GitHub's and Google's endpoints, and the `fetch` their token and identity calls go through. Default the real ones
	 * and the global `fetch`; tests pass a mock's (`@kantel/identity/testing/oauth`).
	 */
	readonly oauthProviders?: Pick<OAuthSignInOptions, "fetch" | "endpoints">;
	/**
	 * The compute plane's API (`compute.ts`, always on under `serveGateway`): it answers its own routes under `/v1`,
	 * signing callers in itself, and `undefined` for every other path.
	 */
	readonly compute?: { fetch(request: Request): Promise<Response | undefined> };
	/**
	 * What `kantel-host` calls with no sign-in (`compute.ts`'s `hostRoutes`): registration, whose join token is its
	 * authority, and the public host images. `undefined` for every other path.
	 */
	readonly computeHosts?: (request: Request) => Promise<Response | undefined>;
	/**
	 * Exposed sandbox ports (`compute.ts`'s `portRoutes`): a request to a port's own name goes there before any other
	 * route, and nothing else answers that name. `undefined` for every other name.
	 */
	readonly computePorts?: (request: Request, client?: ClientInfo) => Promise<Response | undefined>;
	/** How long `/readyz` waits for the components to answer (`GatewayComponents.ready`). Default `READY_TIMEOUT_MS`. */
	readonly readyTimeoutMs?: number;
	/** Per-request handler timing sink for non-compute API routes. Default `createRequestTimingLogger()`. */
	readonly onRequest?: (timing: RequestTiming) => void;
}

/** Who sent a request, as the HTTP server saw it: never from a header the client could set. */
export interface ClientInfo {
	readonly address?: string;
}

export interface Gateway {
	fetch(request: Request, client?: ClientInfo): Promise<Response>;
	close(): Promise<void>;
}

const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});

const notFound = () => json({ error: { code: "not_found", message: "No such route" } }, 404);

const AUDIT_PREFIX = "/v1/audit/";

/** The mailer behind session ending alone, where email codes are off: never asked to send, as their start is 503. */
const NO_MAILER: OtpMailer = {
	send: async () => {
		throw new Error("Sign-in by email is not set up on this deployment");
	},
};

/** How long `/readyz` waits for the database before it says the gateway isn't ready. */
export const READY_TIMEOUT_MS = 2_000;

/** 30 sign-in requests per client address per 15 minutes: room for a few people mistyping codes. */
export const SIGN_IN_LIMIT: AddressLimitOptions = { requests: 30, windowMilliseconds: 15 * 60 * 1000 };

export function createGateway(options: GatewayOptions): Gateway {
	const { components } = options;
	const authenticator =
		options.authenticator ??
		createAuthenticator({
			identity: components.identity,
			providers: [kantelSessionProvider({ sessions: components.otp.sessions })],
		});

	const otpHandler = (mailer: OtpMailer) =>
		createOtpHandler({
			otp: createEmailOtp({
				identity: components.identity,
				codes: components.otp.codes,
				sessions: components.otp.sessions,
				mailer,
				audit: components.audit,
				// Never the code: the identity lane passes only the error and the address typed.
				onMailError: (error, to) => console.error(`[gateway] sign-in mail to ${JSON.stringify(to)} failed:`, error),
			}),
		});
	const signIn = options.mailer === undefined ? undefined : otpHandler(options.mailer);
	const signInLimit = createAddressLimit(options.signInLimit ?? SIGN_IN_LIMIT);
	const trustedProxies = options.trustedProxies ?? [];
	const signInClient = (request: Request, peer: string | undefined) =>
		resolveClientAddress(peer, request.headers.get("x-forwarded-for"), trustedProxies);

	const oauth =
		options.oauth === undefined || options.publicOrigin === undefined
			? undefined
			: createOAuthSignIn({
					clients: options.oauth,
					publicUrl: options.publicOrigin,
					identity: components.identity,
					sessions: components.otp.sessions,
					audit: components.audit,
					...options.oauthProviders,
					onFailure: (provider, reason) => console.warn(`[gateway] sign-in with ${provider} failed: ${reason}`),
				});

	// Keeping a session in a cookie and ending it are every sign-in's: with GitHub or Google on and no mailer, they are
	// still served.
	const sessionRoutes = signIn ?? (oauth === undefined ? undefined : otpHandler(NO_MAILER));

	const audit = createAuditQueryHandler({ store: components.audit, authenticator });

	// The console asks `/v1/me` first; its 401 says how a person signs in here, and without a mailer or a provider nobody
	// can.
	const methods: readonly SignInMethod[] = [
		...(signIn === undefined ? [] : ["email_otp" as const]),
		...(oauth?.providers ?? []),
	];
	const identity = createIdentityHandler({
		identity: components.identity,
		authenticator,
		signIn: methods,
		// An invite links to the console's public origin: the request URL here is always `http:`.
		invites: {
			...(isInviteMailer(options.mailer) ? { mailer: options.mailer } : {}),
			...(options.publicOrigin === undefined ? {} : { link: () => new URL("/", options.publicOrigin).toString() }),
			onMailError: (error, to) => console.error(`[gateway] invite mail to ${JSON.stringify(to)} failed:`, error),
		},
	});

	const deployment = withAuthentication(authenticator, async () =>
		json({ target: "selfhosted", bindings: components.bindings, mail: options.mail ?? null }),
	);

	// Readiness: whether this gateway can serve calls now, for a load balancer or orchestrator to route by. `/healthz`
	// stays liveness, so a gateway whose database is down is taken out of rotation, not restarted. Without credentials,
	// the answer gives no more than which part failed; the log has the error, once each time readiness changes.
	const readyTimeout = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
	let wasReady = true;
	const readiness = async (): Promise<Response> => {
		if (components.ready === undefined) return json({ ok: true });
		let timer: ReturnType<typeof setTimeout> | undefined;
		const failure = await Promise.race([
			components.ready().then(
				() => undefined,
				(error: unknown) => ({
					reason: "The database refused the check",
					detail: error instanceof Error ? error.message : String(error),
				}),
			),
			new Promise<{ reason: string; detail: string }>((resolve) => {
				const reason = `The database didn't answer within ${readyTimeout} ms`;
				timer = setTimeout(() => resolve({ reason, detail: reason }), readyTimeout);
			}),
		]).finally(() => clearTimeout(timer));
		if (failure === undefined) {
			if (!wasReady) console.error("[gateway] ready again: the database answers");
			wasReady = true;
			return json({ ok: true });
		}
		if (wasReady) console.error(`[gateway] not ready: ${failure.detail}`);
		wasReady = false;
		return json({ ok: false, error: { code: "unavailable", message: failure.reason } }, 503);
	};

	const consoleAssets = options.consoleDir === undefined ? undefined : createStaticHandler(options.consoleDir);
	const consoleOrigins = options.publicOrigin === undefined ? [] : [options.publicOrigin];
	const onRequest = options.onRequest ?? createRequestTimingLogger();
	const timed = (method: string, route: string, run: () => Promise<Response>): Promise<Response> =>
		timeRequest(method, route, run, onRequest);

	return {
		async fetch(received, client = {}) {
			const path = new URL(received.url).pathname;
			try {
				if (options.computePorts !== undefined) {
					const answer = await options.computePorts(received, client);
					if (answer !== undefined) return answer;
				}
				if (path === "/healthz") return json({ ok: true });
				if (path === "/readyz") return await readiness();
				// The request URL here is always http:, so the same host over https (TLS ended in front) is the console too.
				const request = admitConsole(received, { origins: consoleOrigins, httpsTwin: true });
				if (request instanceof Response) return request;
				if (SIGN_IN_PATHS.has(path)) {
					return await timed(request.method, gatewayRouteTemplate(path), async () => {
						const handler = path === SESSION_COOKIE_PATH || path === SESSION_END_PATH ? sessionRoutes : signIn;
						if (handler === undefined) {
							return json(
								{ error: { code: "unavailable", message: "Sign-in by email is not set up on this deployment" } },
								503,
							);
						}
						// Trading a session for its cookie takes a live session: an office doing it at once uses up nobody's sign-ins.
						if (path === SESSION_COOKIE_PATH) return await handler(request);
						const retryAfter = signInLimit.take(signInClient(request, client.address));
						if (retryAfter !== undefined) {
							const limited = json({ error: { code: "exhausted", message: "Too many sign-in requests" } }, 429);
							limited.headers.set("retry-after", String(retryAfter));
							return limited;
						}
						return await handler(request);
					});
				}
				if (isOAuthPath(path)) {
					return await timed(request.method, gatewayRouteTemplate(path), async () => {
						if (oauth === undefined || !oauth.handles(path)) return notFound();
						const retryAfter = signInLimit.take(signInClient(request, client.address));
						if (retryAfter !== undefined) {
							const limited = json({ error: { code: "exhausted", message: "Too many sign-in requests" } }, 429);
							limited.headers.set("retry-after", String(retryAfter));
							return limited;
						}
						return await oauth.fetch(request);
					});
				}
				if (path === "/v1/deployment") {
					return await timed(request.method, "/v1/deployment", () => deployment(request));
				}
				if (options.computeHosts !== undefined && path.startsWith("/v1/hosts/")) {
					const computeHosts = options.computeHosts;
					const answer = await timeOptionalRequest(
						request.method,
						gatewayHostRouteTemplate(path) ?? "/v1/hosts/*",
						() => computeHosts(request),
						onRequest,
					);
					if (answer !== undefined) return answer;
				}
				if (options.compute !== undefined && path.startsWith("/v1/")) {
					const answer = await options.compute.fetch(request);
					if (answer !== undefined) return answer;
				}
				if (path.startsWith(AUDIT_PREFIX)) {
					return await timed(request.method, gatewayRouteTemplate(path), () => audit(request));
				}
				if (isIdentityPath(path)) {
					return await timed(request.method, gatewayRouteTemplate(path), () => identity(request));
				}
				if (path === "/v1" || path.startsWith("/v1/")) {
					return await timed(request.method, gatewayRouteTemplate(path), async () => notFound());
				}
				if (consoleAssets !== undefined) return await consoleAssets(request);
				return notFound();
			} catch (error) {
				// Each API answers its own errors; this is only for one that escapes, such as a directory that is down.
				console.error("[gateway]", error);
				return json({ error: { code: "unavailable", message: "The gateway could not answer" } }, 500);
			}
		},
		async close() {},
	};
}
