/**
 * The gateway's API routes, one fetch handler over a `Stack`:
 *
 * | Prefix | Served by |
 * | --- | --- |
 * | `/v1/hosts/register`, `/v1/hosts/images/…`, with account hosts on | hosts, with no sign-in (`src/account-hosts.ts`, `@kantel/hosts`) |
 * | `/v1/whoami`, `/v1/sandboxes`, `/v1/snapshots` and the rest of the compute API | the compute plane (`src/compute.ts`, `@kantel/compute`) |
 * | `/v1/me`, `/v1/projects`, `/v1/keys`, members and invites | who is signed in, their projects and keys (`@kantel/identity/http`) |
 * | `/v1/audit/…` | the audit query API (`@kantel/audit/http`) |
 * | `/auth/otp/…`, `/auth/session/…` | email-code sign-in (`@kantel/identity/otp/http`) |
 * | `/auth/oauth/…` | sign-in with GitHub and Google (`@kantel/identity/oauth`) |
 * | every other `/v1/…` | 404 |
 *
 * In that order, as the self-hosted gateway has them (`apps/selfhosted/src/gateway/gateway.ts`): the compute API
 * answers only its own routes and passes on the rest.
 *
 * The `/auth/…` routes are on the public origin only, and both sign-ins have open sign-up (`src/sign-up.ts`). Email codes
 * have `/auth/otp/start`, `/auth/otp/verify`, `/auth/session/cookie` and `/auth/session/end`. A provider whose client is
 * set has `/auth/oauth/<provider>/start`, its `/callback` and `/auth/oauth/session`. For any other provider, and on any
 * other origin, those are 404.
 *
 * The agent plane's routes (sessions, workspaces, skills, memory, schedules, sharing, connections, tool servers,
 * approvals, the vault, passkeys, attachments and browsers) were removed with it; they are kept in git history on the
 * `agent-plane-archive` branch and the `agent-plane-archive-2026-11-03` tag (`e496aeb2`).
 *
 * Every route authenticates with the stack's authenticator: the Access token Cloudflare Access puts in
 * `Cf-Access-Jwt-Assertion` (people), or an API key as a bearer: identity's `ktk_` keys for the identity and audit
 * routes, the compute API's own `ksk_` keys for its routes. The compute API asks for a bearer, so a request with only
 * Access's token gets it as its bearer too (`withAccessBearer`). The console's static assets never reach here.
 *
 * On the public origin (KANTEL_PUBLIC_URL, such as app.kantel.dev, with no Access in front) people sign in with an
 * email code instead, and send the Kantel session (`kts_…`) as their bearer, or, from the console, as a cookie and its
 * key, which `admitConsole` turns into that bearer (`@kantel/identity/console-session`). A 401 there names `email_otp`, so the
 * console shows its own sign-in form (with `github` and `google` too, for each provider whose OAuth client is set);
 * anywhere else it names Access, as before. Each code sent counts against the daily mail cap: once it is reached, a
 * start is refused (503) until the next UTC day. Every sign-in route, the providers' included, shares one per-address
 * limit.
 *
 * Before any of that, a browser's write that doesn't come from the console is refused (403, `@kantel/identity/csrf`):
 * a request that changes something (or carries the console's session key) and has no `Authorization` header must say it
 * is from the origin it was sent to (`Origin`, and `Sec-Fetch-Site: same-origin` when sent), so Access's cookie can't
 * sign in a page elsewhere, a sandbox's port under the same site included. An API key or a Kantel session sent as a
 * bearer passes unchanged.
 */
import { createAuditQueryHandler } from "@kantel/audit/http";
import {
	gatewayHostRouteTemplate,
	gatewayRouteTemplate,
	type RequestTiming,
	timeOptionalRequest,
	timeRequest,
} from "@kantel/compute";
import { OTP_START_PATH, SESSION_COOKIE_PATH, type SignInMethod } from "@kantel/contracts";
import { type AddressLimitOptions, createAddressLimit } from "@kantel/identity/address-limit";
import { admitConsole } from "@kantel/identity/console-session";
import { createIdentityHandler, isIdentityPath } from "@kantel/identity/http";
import { isOAuthPath } from "@kantel/identity/oauth";
import { SIGN_IN_PATHS } from "@kantel/identity/otp/http";
import { withAccessBearer } from "./access-bearer.ts";
import type { Stack } from "./stack.ts";

export const API_BASE = "/v1";
const AUDIT_PREFIX = "/v1/audit/";

export interface Gateway {
	fetch(request: Request): Promise<Response>;
}

const NO_STORE = { "cache-control": "no-store" };

const notFound = () =>
	Response.json({ error: { code: "not_found", message: "No such route" } }, { status: 404, headers: NO_STORE });

/** 30 sign-in requests per client address per 15 minutes, as self-hosted: room for a few people mistyping codes. */
export const SIGN_IN_LIMIT: AddressLimitOptions = { requests: 30, windowMilliseconds: 15 * 60 * 1000 };

export interface GatewayOptions {
	/** The per-address sign-in limit. Default `SIGN_IN_LIMIT`. */
	readonly signInLimit?: AddressLimitOptions;
	/** Per-request handler timing sink for non-compute API routes. Default `stack.onRequest`. */
	readonly onRequest?: (timing: RequestTiming) => void;
}

export function createGateway(stack: Stack, options: GatewayOptions = {}): Gateway {
	const audit = createAuditQueryHandler({ store: stack.audit, authenticator: stack.authenticator });
	// A 401 here names Access, so the console reloads for Access to sign the person in rather than showing its own form.
	const identity = createIdentityHandler({
		identity: stack.identity,
		authenticator: stack.authenticator,
		signIn: stack.signIn,
	});
	const email = stack.emailSignIn;
	const publicHost = email === undefined ? undefined : new URL(email.publicUrl).host;
	const publicSignIn: readonly SignInMethod[] = ["email_otp", ...(email?.oauth?.providers ?? [])];
	// On the public origin a 401 names email codes (and the providers that are on), so the console shows its own form;
	// invites are emailed from there.
	const publicIdentity =
		email === undefined
			? undefined
			: createIdentityHandler({
					identity: stack.identity,
					authenticator: stack.authenticator,
					signIn: publicSignIn,
					invites: {
						mailer: email.invites,
						link: () => new URL("/", email.publicUrl).toString(),
						onMailError: (error, to) =>
							console.error(
								`kantel: invite mail to ${JSON.stringify(to)} failed:`,
								error instanceof Error ? error.message : error,
							),
					},
				});
	const signInLimit = createAddressLimit(options.signInLimit ?? SIGN_IN_LIMIT);
	const onRequest = options.onRequest ?? stack.onRequest;
	const timed = (method: string, route: string, run: () => Promise<Response>): Promise<Response> =>
		timeRequest(method, route, run, onRequest);

	return {
		async fetch(received) {
			// The console and its API share an origin, on the Access hostname and the public one alike. A host's own
			// requests (no `Origin`, no cookie) pass: they authenticate with what they carry.
			const incoming = admitConsole(received);
			if (incoming instanceof Response) return incoming;
			const url = new URL(incoming.url);
			const path = url.pathname;
			// A host has no sign-in: its join token or credential is its own (the stack object takes its WebSocket).
			if (stack.compute.hosts !== undefined && path.startsWith("/v1/hosts/")) {
				const hosts = stack.compute.hosts;
				const forHosts = await timeOptionalRequest(
					incoming.method,
					gatewayHostRouteTemplate(path) ?? "/v1/hosts/*",
					() => hosts.fetch(incoming),
					onRequest,
				);
				if (forHosts !== undefined) return forHosts;
			}
			const onPublic = publicHost !== undefined && url.host === publicHost;
			if (SIGN_IN_PATHS.has(path)) {
				return timed(incoming.method, gatewayRouteTemplate(path), async () => {
					if (email === undefined || !onPublic) return notFound();
					return signIn(incoming, email);
				});
			}
			// GitHub and Google: only on the public origin, and only a provider that is on; never behind Access.
			if (isOAuthPath(path)) {
				return timed(incoming.method, gatewayRouteTemplate(path), async () => {
					const oauth = email?.oauth;
					if (oauth === undefined || !onPublic || !oauth.handles(path)) return notFound();
					return limited(incoming) ?? oauth.fetch(incoming);
				});
			}
			const request = withAccessBearer(incoming);
			const computed = await stack.compute.fetch(request);
			if (computed !== undefined) return computed;
			if (path.startsWith(AUDIT_PREFIX)) {
				return timed(incoming.method, gatewayRouteTemplate(path), () => audit(request));
			}
			if (isIdentityPath(path)) {
				const handler = onPublic && publicIdentity !== undefined ? publicIdentity : identity;
				return timed(incoming.method, gatewayRouteTemplate(path), () => handler(request));
			}
			return timed(incoming.method, gatewayRouteTemplate(path), async () => notFound());
		},
	};

	/** A 429 once this client address has made too many sign-in requests, else undefined (and one more is counted). */
	function limited(request: Request): Response | undefined {
		const address = request.headers.get("cf-connecting-ip") ?? "unknown";
		const retryAfter = signInLimit.take(address);
		if (retryAfter === undefined) return undefined;
		return Response.json(
			{ error: { code: "exhausted", message: "Too many sign-in requests" } },
			{ status: 429, headers: { ...NO_STORE, "retry-after": String(retryAfter) } },
		);
	}

	/** A sign-in route: limited per client address, and a start only while today's mail cap lasts. */
	async function signIn(request: Request, email: NonNullable<Stack["emailSignIn"]>): Promise<Response> {
		const path = new URL(request.url).pathname;
		// Trading a session for its cookie takes a live session: an office doing it at once uses up nobody's sign-ins.
		const tooMany = path === SESSION_COOKIE_PATH ? undefined : limited(request);
		if (tooMany !== undefined) return tooMany;
		if (path === OTP_START_PATH && request.method === "POST" && !(await email.budget.take())) {
			console.warn("kantel: today's sign-in mail cap is reached; refusing a sign-in start");
			return Response.json(
				{
					error: {
						code: "unavailable",
						message: "Kantel has sent all the sign-in codes it can today. Try again tomorrow.",
					},
				},
				{ status: 503, headers: NO_STORE },
			);
		}
		return email.handler(request);
	}
}
