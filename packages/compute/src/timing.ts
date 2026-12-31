/**
 * Portable per-request handler timing and store/host wait attribution.
 *
 * Cloudflare's own request wall time includes timers and streams held open by the Durable Object, so each API handler
 * measures its own duration directly and attributes SQL statements, rows read and host RPC wait time to the active
 * request through `AsyncLocalStorage` (supported in Node, Bun and Cloudflare Workers with `nodejs_compat`).
 *
 * Unsampled fast successful requests allocate no log string and perform only numeric checks.
 */
// biome-ignore lint/correctness/noNodejsModules: node:async_hooks (AsyncLocalStorage) is provided by Node, Bun and Cloudflare Workers with nodejs_compat.
import { AsyncLocalStorage } from "node:async_hooks";
import type { SqlDriver, SqlRow, SqlStatement, SqlValue } from "@kantel/sql";

/** One completed API request's handler timing and resource counters. */
export interface RequestTiming {
	readonly method: string;
	/** Matched route template (such as `/v1/sandboxes/{sandboxId}/commands/{commandId}`); never IDs, query strings, tokens or bodies. */
	readonly route: string;
	readonly status: number;
	/** Handler duration until the response was returned, in milliseconds (0.1 ms precision). */
	readonly handlerMs: number;
	/** Cumulative time spent waiting on host RPCs during this request, in milliseconds (0.1 ms precision). */
	readonly hostMs: number;
	/** How long the request was held on purpose, for something to happen (a followed command's output or end). */
	readonly heldMs: number;
	/** Store SQL statements executed during this request. */
	readonly statements: number;
	/** Rows read from the store during this request. */
	readonly rowsRead: number;
}

export interface RequestTimingLoggerOptions {
	/** Fraction of fast, successful requests logged, in `[0, 1]`. Default `0.05` (5%). */
	readonly sampleRate?: number;
	/** Handler duration (ms), less what it was held on purpose, at or above which a request is always logged. Default `250`. */
	readonly slowMs?: number;
	/** HTTP status code at or above which a request is always logged. Default `400`. */
	readonly errorStatus?: number;
	/** Uniform random source in `[0, 1)` for sampling. Default `Math.random`. */
	readonly random?: () => number;
	/** Sink for each formatted JSON log line. Default `console.log`. */
	readonly log?: (line: string) => void;
}

/** Default fraction of fast, successful API requests logged. */
export const DEFAULT_TIMING_SAMPLE_RATE = 0.05;
/** Default handler duration (ms) at or above which an API request is always logged. */
export const DEFAULT_TIMING_SLOW_MS = 250;
/** Default HTTP status code at or above which an API request is always logged. */
export const DEFAULT_TIMING_ERROR_STATUS = 400;

interface MutableMetrics {
	hostMs: number;
	heldMs: number;
	statements: number;
	rowsRead: number;
}

const activeRequest = new AsyncLocalStorage<MutableMetrics>();
const instrumentedDrivers = new WeakSet<SqlDriver>();

const roundTenths = (ms: number): number => Math.round(Math.max(0, ms) * 10) / 10;

/** Attributes `durationMs` spent waiting on a host RPC to the active API request, if any. */
export function recordHostWait(durationMs: number): void {
	const metrics = activeRequest.getStore();
	if (metrics !== undefined && durationMs > 0) metrics.hostMs += durationMs;
}

/** Attributes `durationMs` the active API request, if any, was held on purpose, so it isn't taken for slow. */
export function recordHeld(durationMs: number): void {
	const metrics = activeRequest.getStore();
	if (metrics !== undefined && durationMs > 0) metrics.heldMs += durationMs;
}

/** Attributes store SQL statements and rows read to the active API request, if any. */
export function recordStoreQuery(statements: number, rowsRead: number): void {
	const metrics = activeRequest.getStore();
	if (metrics === undefined) return;
	metrics.statements += statements;
	metrics.rowsRead += rowsRead;
}

/** Marks a `SqlDriver` whose adapter already calls `recordStoreQuery` (such as Durable Object SQLite reading `cursor.rowsRead`). */
export function markSqlDriverInstrumented(driver: SqlDriver): SqlDriver {
	instrumentedDrivers.add(driver);
	return driver;
}

/**
 * Wraps `driver` so every `query` and `batch` reports its statement count and rows read to `onQuery` (default
 * `recordStoreQuery`). Idempotent: a driver already wrapped or marked via `markSqlDriverInstrumented` is returned as is
 * so statements are never double-counted.
 */
export function instrumentSqlDriver(
	driver: SqlDriver,
	onQuery: (statements: number, rowsRead: number) => void = recordStoreQuery,
): SqlDriver {
	if (instrumentedDrivers.has(driver)) return driver;
	const wrapped: SqlDriver = {
		...driver,
		async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
			const rows = await driver.query<Row>(sql, params);
			onQuery(1, rows.length);
			return rows;
		},
		async batch(statements: readonly SqlStatement[]): Promise<void> {
			if (statements.length === 0) return;
			await driver.batch(statements);
			onQuery(statements.length, 0);
		},
		...(driver.batchQuery === undefined
			? {}
			: {
					async batchQuery(statements: readonly SqlStatement[]): Promise<SqlRow[][]> {
						if (statements.length === 0) return [];
						const results = await driver.batchQuery!(statements);
						let rowsRead = 0;
						for (const rows of results) rowsRead += rows.length;
						onQuery(statements.length, rowsRead);
						return results;
					},
				}),
	};
	instrumentedDrivers.add(wrapped);
	return wrapped;
}

/**
 * Runs one API request handler inside a fresh timing context, then invokes `onRequest` with its route template,
 * status, handler duration, host wait time and store read counters. Hook errors are swallowed so observability never
 * fails a request.
 */
export async function timeRequest(
	method: string,
	route: string,
	run: () => Promise<Response>,
	onRequest: (timing: RequestTiming) => void,
): Promise<Response> {
	const metrics: MutableMetrics = { hostMs: 0, heldMs: 0, statements: 0, rowsRead: 0 };
	const started = performance.now();
	let status = 500;
	try {
		const response = await activeRequest.run(metrics, run);
		status = response.status;
		return response;
	} finally {
		const timing: RequestTiming = {
			method,
			route,
			status,
			handlerMs: roundTenths(performance.now() - started),
			hostMs: roundTenths(metrics.hostMs),
			heldMs: roundTenths(metrics.heldMs),
			statements: metrics.statements,
			rowsRead: metrics.rowsRead,
		};
		try {
			onRequest(timing);
		} catch {
			// Observability must never fail a request.
		}
	}
}

/**
 * Like `timeRequest`, for a handler that may decline a request by returning `undefined`. Only emits a timing event when
 * the handler actually returns a `Response` or throws.
 */
export async function timeOptionalRequest(
	method: string,
	route: string,
	run: () => Promise<Response | undefined>,
	onRequest: (timing: RequestTiming) => void,
): Promise<Response | undefined> {
	const metrics: MutableMetrics = { hostMs: 0, heldMs: 0, statements: 0, rowsRead: 0 };
	const started = performance.now();
	let status: number | undefined;
	let threw = false;
	try {
		const response = await activeRequest.run(metrics, run);
		status = response?.status;
		return response;
	} catch (error) {
		threw = true;
		throw error;
	} finally {
		if (status !== undefined || threw) {
			const timing: RequestTiming = {
				method,
				route,
				status: status ?? 500,
				handlerMs: roundTenths(performance.now() - started),
				hostMs: roundTenths(metrics.hostMs),
				heldMs: roundTenths(metrics.heldMs),
				statements: metrics.statements,
				rowsRead: metrics.rowsRead,
			};
			try {
				onRequest(timing);
			} catch {
				// Observability must never fail a request.
			}
		}
	}
}

const CLUSTER_HOST_ROUTES: ReadonlyMap<string, string> = new Map([
	["/v1/hosts/cluster/call", "/v1/hosts/cluster/call"],
	["/v1/hosts/cluster/rewelcome", "/v1/hosts/cluster/rewelcome"],
	["/v1/hosts/cluster/remesh", "/v1/hosts/cluster/remesh"],
	["/v1/hosts/cluster/disconnect", "/v1/hosts/cluster/disconnect"],
	["/v1/hosts/cluster/usage", "/v1/hosts/cluster/usage"],
]);

/**
 * Static route-template mapping for host-agent and replica-cluster HTTP paths (`/v1/hosts/register`,
 * `/v1/hosts/releases/check`, `/v1/hosts/cluster/*`, images, bundles and desktop frames), or `undefined` for any other
 * path. Never echoes raw path segments or tokens.
 */
export function gatewayHostRouteTemplate(pathname: string): string | undefined {
	if (pathname === "/v1/hosts/register") return "/v1/hosts/register";
	if (pathname === "/v1/hosts/releases/check") return "/v1/hosts/releases/check";
	const cluster = CLUSTER_HOST_ROUTES.get(pathname);
	if (cluster !== undefined) return cluster;
	if (pathname.startsWith("/v1/hosts/cluster/")) return "/v1/hosts/cluster/*";
	if (pathname.startsWith("/v1/hosts/images/")) return "/v1/hosts/images/{file}";
	if (pathname.startsWith("/v1/hosts/bundles/")) return "/v1/hosts/bundles/{digest}";
	if (pathname.startsWith("/v1/hosts/desktop/")) return "/v1/hosts/desktop/{ticket}";
	return undefined;
}

const STATIC_GATEWAY_ROUTES: ReadonlyMap<string, string> = new Map([
	["/v1/deployment", "/v1/deployment"],
	["/v1/me", "/v1/me"],
	["/v1/me/preferences", "/v1/me/preferences"],
	["/v1/projects", "/v1/projects"],
	["/v1/organisations", "/v1/organisations"],
	["/v1/members", "/v1/members"],
	["/v1/invites", "/v1/invites"],
	["/v1/keys", "/v1/keys"],
	["/v1/audit/events", "/v1/audit/events"],
	["/v1/audit/event", "/v1/audit/event"],
	["/auth/otp/start", "/auth/otp/start"],
	["/auth/otp/verify", "/auth/otp/verify"],
	["/auth/session/cookie", "/auth/session/cookie"],
	["/auth/session/end", "/auth/session/end"],
	["/auth/oauth/session", "/auth/oauth/session"],
]);

const PROJECT_SETTINGS_PATH = /^\/v1\/projects\/[^/]+\/settings$/;
const INVITE_REVOKE_PATH = /^\/v1\/invites\/[^/]+\/revoke$/;
const KEY_REVOKE_PATH = /^\/v1\/keys\/[^/]+\/revoke$/;
const OAUTH_START_PATH = /^\/auth\/oauth\/[^/]+\/start$/;
const OAUTH_CALLBACK_PATH = /^\/auth\/oauth\/[^/]+\/callback$/;

/**
 * Static route-template mapping for non-compute gateway API paths (identity, audit, auth, deployment and unmatched
 * `/v1/*` routes). Every return value is a constant template; raw IDs, query strings and tokens are never returned.
 */
export function gatewayRouteTemplate(pathname: string): string {
	const exact = STATIC_GATEWAY_ROUTES.get(pathname);
	if (exact !== undefined) return exact;
	const host = gatewayHostRouteTemplate(pathname);
	if (host !== undefined) return host;
	if (PROJECT_SETTINGS_PATH.test(pathname)) return "/v1/projects/{projectId}/settings";
	if (INVITE_REVOKE_PATH.test(pathname)) return "/v1/invites/{inviteId}/revoke";
	if (KEY_REVOKE_PATH.test(pathname)) return "/v1/keys/{keyId}/revoke";
	if (OAUTH_START_PATH.test(pathname)) return "/auth/oauth/{provider}/start";
	if (OAUTH_CALLBACK_PATH.test(pathname)) return "/auth/oauth/{provider}/callback";
	if (pathname === "/auth" || pathname.startsWith("/auth/")) return "/auth/*";
	return "/v1/*";
}

/**
 * Builds an `onRequest` hook that emits one structured JSON log line for every slow request, every error response, and
 * a sampled share of fast successful requests.
 */
export function createRequestTimingLogger(options: RequestTimingLoggerOptions = {}): (timing: RequestTiming) => void {
	const sampleRate = options.sampleRate ?? DEFAULT_TIMING_SAMPLE_RATE;
	const slowMs = options.slowMs ?? DEFAULT_TIMING_SLOW_MS;
	const errorStatus = options.errorStatus ?? DEFAULT_TIMING_ERROR_STATUS;
	const random = options.random ?? Math.random;
	const log = options.log ?? ((line: string) => console.log(line));
	return (timing) => {
		const isError = timing.status >= errorStatus;
		const isSlow = timing.handlerMs - timing.heldMs >= slowMs;
		if (!isError && !isSlow && (sampleRate <= 0 || (sampleRate < 1 && random() >= sampleRate))) {
			return;
		}
		log(
			JSON.stringify({
				event: "api.request",
				method: timing.method,
				route: timing.route,
				status: timing.status,
				handlerMs: timing.handlerMs,
				hostMs: timing.hostMs,
				heldMs: timing.heldMs,
				statements: timing.statements,
				rowsRead: timing.rowsRead,
			}),
		);
	};
}
