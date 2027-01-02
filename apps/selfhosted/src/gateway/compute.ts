/**
 * The compute plane on the self-hosted gateway, always on: the console is its console.
 *
 * `@kantel/compute` serves the API (accounts, sandboxes, snapshots, scoped `ksk_` keys, webhooks, OpenTelemetry export
 * and hosts under `/v1`) over a `SandboxBackend`:
 *
 *   - `hosts` (the default wherever the gateway knows the address hosts reach it at, as the Compose stack does):
 *     machines running `kantel-host` (`@kantel/hosts`, apps/host). A host joins with a token the API mints
 *     (`POST /v1/admin/hosts/join-tokens`), registers at `POST /v1/hosts/register`, dials out to `GET /v1/hosts/connect`
 *     and runs the sandboxes the scheduler places on it: Firecracker microVMs and V8 isolates. The registry of
 *     hosts and placements is in Postgres with a database, in memory otherwise.
 *   - `stub` (the default with no such address, as under `pnpm dev`): a just-bash shell over files in memory, to try
 *     the API with no machine of your own. `KANTEL_COMPUTE_BACKEND=stub` picks it anywhere.
 *
 * The API's records (accounts, sandboxes, keys, webhooks and the rest) are in Postgres with a database (durable.ts),
 * so they outlast a restart and gateways over one database share them; in memory otherwise, gone after a restart. The
 * super-admin's key is kept either way: the gateway keeps its secret in the bootstrap file and makes it again on a start
 * that doesn't find it.
 *
 * Its settings are in `compute-config.ts`.
 *
 * An account's proxy settings (PUT /v1/proxy) reach its sandboxes as they boot (create, start, resume, fork): the host's
 * egress proxy applies the allow and deny rules, and with the host's --proxy-data-path switch on passes allowed
 * requests to the upstream with the account's headers, which the host holds and the sandbox never sees.
 *
 * A host's WebSocket is checked before it is used: no credential or a wrong or revoked one is accepted and closed at
 * once with 4003, which kantel-host reads as "stop, don't retry". (Bun's node:http drops a plain 401 written to an
 * upgrade's socket, so the host would see an empty reply and retry for ever.) No upgrade is refused with an HTTP
 * status for the same reason: the other refusals close with 4000 plus the status (`upgrade-refusal.ts`).
 *
 * A person signed in to the console (or with an OIDC or Access token) is a compute person under their user ID, and a
 * super-admin when they are an admin of the deployment's organisation.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { type Duplex, Readable } from "node:stream";
import {
	type ComputeApi,
	type ComputeStore,
	createGatewayApi,
	createMemoryStore,
	type GatewaySettings,
	type InviteMailing,
	joinTokenSpender,
	type LiveRelay,
	type OutboundAllow,
	type PersonDirectory,
	personSignedIn,
	recordHostWait,
	refusedDestinations,
	type SandboxBackend,
} from "@kantel/compute";
import { createDirBundleStore, createMemoryBundleStore } from "@kantel/compute/bundles";
import { createNodeOutbound } from "@kantel/compute/outbound-node";
import { bootstrapSuperAdmin } from "@kantel/compute/serve";
import { createStubBackend } from "@kantel/compute/stub";
import {
	type Authenticator,
	EMAIL_OTP_ISSUER,
	type IdentityDirectory,
	KantelError,
	normaliseEmail,
	systemContext,
} from "@kantel/contracts";
import { BROWSER_PORT, createHostBackend, SSH_PORT } from "@kantel/hosts/backend";
import type { HostCluster } from "@kantel/hosts/cluster";
import { createDesktopRoutes, type DesktopSocket, HOSTS_DESKTOP_PATH } from "@kantel/hosts/desktop";
import {
	createHostsApi,
	HOSTS_BUNDLES_PATH,
	HOSTS_CONNECT_PATH,
	HOSTS_IMAGES_PATH,
	HOSTS_REGISTER_PATH,
	HOSTS_RELEASE_CHECK_PATH,
} from "@kantel/hosts/http";
import { closeQuietly, type PortSink, type PortStream } from "@kantel/hosts/hub";
import { joinCompute } from "@kantel/hosts/join-compute";
import { openPortWebSocket, PortWebSocketCloseError } from "@kantel/hosts/port-websocket";
import {
	createPortRouter,
	PORT_NOT_RUNNING_STATUS,
	type PortRouter,
	type PortRouterOptions,
	portNotRunningReason,
} from "@kantel/hosts/ports";
import { preOpenBuffer } from "@kantel/hosts/pre-open-buffer";
import { FILE_STREAM_ACK_BYTES, HOST_CLOSE_REVOKED, HOST_MAX_MESSAGE_BYTES } from "@kantel/hosts/protocol";
import {
	createRelayAccess,
	type PortExposure,
	RELAY_CLOSE_REVOKED,
	RELAY_REVOKED_REASON,
	type RelayAccess,
} from "@kantel/hosts/relay-access";
import type { RelayStore } from "@kantel/hosts/relay-store";
import { createHostReleases, type HostReleasesStore } from "@kantel/hosts/releases";
import { createHostsService, type HostsService } from "@kantel/hosts/service";
import type { HostStore } from "@kantel/hosts/store";
import { createTunnelTickets, HOSTS_TUNNEL_PATH, type IssuedGrant, type TunnelTickets } from "@kantel/hosts/tunnel";
import type { InviteMailer } from "@kantel/identity/invites";
import { hashSessionToken, isSessionToken } from "@kantel/identity/otp";
import { type WebSocket, WebSocketServer } from "ws";
import { CLUSTER_PATH, type GatewayCluster } from "./cluster.ts";
import type { ComputeHostsConfig } from "./compute-config.ts";
import type { UpgradeHandler } from "./node-http.ts";
import { refusalCode, refuseUpgrade } from "./upgrade-refusal.ts";

/** How often telemetry is exported. */
const TELEMETRY_INTERVAL_MS = 60_000;
/** How often expired tunnel tickets' rows are removed. */
const TICKET_SWEEP_MS = 10 * 60_000;
/** How often a self-hosted gateway checks for duties left behind by another replica in the shared database. */
const DUTY_RECONCILE_MS = 60_000;

/** The registry of hosts (`@kantel/hosts`) the `hosts` backend places sandboxes on. */
export function gatewayHosts(
	config: ComputeHostsConfig,
	store: HostStore,
	log?: (message: string) => void,
	cluster?: HostCluster,
	/** Where release checks are recorded for every replica: the database's, with one. Default this gateway's memory. */
	releasesStore?: HostReleasesStore,
): HostsService {
	return createHostsService({
		store,
		...(cluster === undefined ? {} : { cluster }),
		publicUrl: config.publicUrl,
		...(config.joinCommand === undefined ? {} : { joinCommand: config.joinCommand }),
		...(config.desiredVersion === undefined ? {} : { desiredVersion: config.desiredVersion }),
		...(config.updateUrl === undefined ? {} : { updateUrl: config.updateUrl }),
		...(config.releasesUrl === undefined
			? {}
			: {
					releases: createHostReleases({
						url: config.releasesUrl,
						...(log === undefined ? {} : { log }),
						...(releasesStore === undefined ? {} : { store: releasesStore }),
					}),
				}),
		...(log === undefined ? {} : { log }),
		onHostCall: recordHostWait,
	});
}

/** `GET /v1/hosts/images/{file}`: the host images `kantel-host install` fetches. */
export const HOST_IMAGES_PATH = HOSTS_IMAGES_PATH;

/**
 * Serves the host images from a directory, or redirects to where they are; undefined for any other path. A file name
 * is one path segment of letters, digits, dots, dashes and underscores, so nothing outside the directory is reachable.
 */
export function hostImages(source: string): (request: Request) => Promise<Response | undefined> {
	const remote = /^https?:\/\//.test(source);
	return async (request) => {
		const path = new URL(request.url).pathname;
		if (!path.startsWith(`${HOST_IMAGES_PATH}/`)) return undefined;
		const name = path.slice(HOST_IMAGES_PATH.length + 1);
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return new Response("Not found", { status: 404 });
		if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
		if (remote) {
			return new Response(null, { status: 302, headers: { location: `${source.replace(/\/+$/, "")}/${name}` } });
		}
		const file = join(source, name);
		const info = await stat(file).catch(() => undefined);
		if (info === undefined || !info.isFile()) return new Response("Not found", { status: 404 });
		const headers = {
			"content-type": name.endsWith(".json") ? "application/json" : "application/octet-stream",
			"content-length": String(info.size),
			"cache-control": name === "manifest.json" ? "no-cache" : "public, max-age=300",
		};
		if (request.method === "HEAD") return new Response(null, { headers });
		return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>, { headers });
	};
}

/**
 * What the `hosts` backend needs from the gateway: the registry, the tunnel tickets and exposed ports (both in the relay
 * store, so they outlast a restart and every replica serves them), and the check that ends relayed access.
 */
export interface GatewayHostsBackend {
	readonly service: HostsService;
	readonly config: ComputeHostsConfig;
	readonly tickets: TunnelTickets;
	/** Exposed ports, when the config names a domain for them. */
	readonly ports?: PortRouter;
	/** What an exposed port's client is told when its sandbox isn't running (`ComputeService.portNotRunning`). */
	readonly notRunning?: (sandboxId: string) => Promise<string | undefined>;
	/** Whether relayed access may go on; asks the compute API once `bind` is called. */
	readonly access: RelayAccess;
	/** This gateway among its replicas, with a database: it serves their calls for hosts connected here. */
	readonly cluster?: GatewayCluster;
	/**
	 * Points the access check at the compute API, once there is one, with which ports a sandbox lists
	 * (`ComputeService.portListed`) and what a request to a stopped sandbox's port is told (`portNotRunning`).
	 */
	bind(
		stillAllowed: (grantee: string | undefined, sandboxId: string) => Promise<boolean>,
		listed: NonNullable<PortRouterOptions["listed"]>,
		notRunning?: (sandboxId: string) => Promise<string | undefined>,
	): void;
}

/** A relayed session as an upgrade opens it, for `RelayAccess.track`. */
interface HeldSession {
	readonly sandboxId: string;
	readonly kind: string;
	readonly grantee: string | undefined;
	readonly exposure?: PortExposure;
}

/** The `hosts` backend's relay over `store`: tickets, exposed ports (with a ports domain) and the access check. */
export function gatewayRelay(
	config: ComputeHostsConfig,
	service: HostsService,
	store: RelayStore,
	options: { readonly intervalMs?: number; readonly now?: () => number; readonly cluster?: GatewayCluster } = {},
): GatewayHostsBackend {
	let check: ((grantee: string | undefined, sandboxId: string) => Promise<boolean>) | undefined;
	let listing: PortRouterOptions["listed"];
	let stopped: ((sandboxId: string) => Promise<string | undefined>) | undefined;
	const access = createRelayAccess({
		// Nothing is let through before the compute API can answer.
		stillAllowed: (grantee, sandboxId) => check?.(grantee, sandboxId) ?? Promise.resolve(false),
		stillExposed: async (exposure) => (await ports?.stillExposed(exposure)) ?? false,
		...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
		...(options.now === undefined ? {} : { now: options.now }),
	});
	const notRunning = (sandboxId: string) => stopped?.(sandboxId) ?? Promise.resolve(undefined);
	const ports =
		config.portsDomain === undefined
			? undefined
			: createPortRouter({
					domain: config.portsDomain,
					scheme: new URL(config.publicUrl).protocol === "http:" ? "http" : "https",
					openPort: (sandboxId, port, sink) => service.sandboxes.openPort(sandboxId, port, sink),
					store,
					stillAllowed: (grantee, sandboxId) => access.allowed(grantee, sandboxId),
					listed: async (...asked) => (await listing?.(...asked)) ?? false,
					notRunning,
					...(options.now === undefined ? {} : { now: options.now }),
				});
	return {
		service,
		config,
		tickets: createTunnelTickets(store, options.now),
		...(ports === undefined ? {} : { ports }),
		notRunning,
		...(options.cluster === undefined ? {} : { cluster: options.cluster }),
		access,
		bind(stillAllowed, listed, notRunning) {
			check = stillAllowed;
			listing = listed;
			stopped = notRunning;
		},
	};
}

export interface GatewayCompute {
	readonly api: ComputeApi;
	/** The super-admin key's secret, for the bootstrap file. */
	readonly superAdminKey: string;
	/** `/v1/deployment`'s line about it. */
	readonly binding: string;
	/**
	 * The routes a host calls with no sign-in (`POST /v1/hosts/register`, its join token the authority) and the host
	 * images; undefined for any other path. Absent on the stub.
	 */
	readonly hostRoutes?: (request: Request) => Promise<Response | undefined>;
	/** Requests to an exposed port's name, before any other route; undefined for any other name. */
	readonly portRoutes?: (request: Request, client?: { readonly address?: string }) => Promise<Response | undefined>;
	close(): Promise<void>;
}

/**
 * A compute organisation's invites, emailed with the deployment's mailer (the one that sends sign-in codes). The link
 * opens the console at `publicOrigin` (KANTEL_PUBLIC_URL): the request URL here is always `http:`.
 *
 * Sign-in here is invite-only: someone the deployment doesn't know yet can't get a sign-in code, and an organisation's
 * invite doesn't change that (letting someone into the deployment is its admins' call, with the deployment's own
 * invites). So with `identity`, an invite is emailed only to an address that can sign in by email code; for anyone
 * else the console shows the code, and an admin invites them to the deployment first.
 */
export function computeInvites(
	mailer: InviteMailer,
	publicOrigin: string | undefined,
	identity?: Pick<IdentityDirectory, "canSignIn">,
): InviteMailing {
	return {
		send: (mail) => mailer.sendInvite(mail),
		...(identity === undefined
			? {}
			: {
					canSignIn: (email: string) => {
						const normalised = normaliseEmail(email);
						return identity.canSignIn(INVITE_MAIL, {
							issuer: EMAIL_OTP_ISSUER,
							subject: normalised,
							email: normalised,
							emailVerified: true,
						});
					},
				}),
		...(publicOrigin === undefined ? {} : { consoleUrl: publicOrigin }),
		onMailError: (error, to) =>
			console.error(`[gateway] organisation invite mail to ${JSON.stringify(to)} failed:`, error),
	};
}

/** The context `computeInvites` asks identity whether an invite's address can sign in under. */
const INVITE_MAIL = systemContext("gateway.compute-invites");

export interface GatewayComputeOptions extends GatewaySettings {
	readonly authenticator: Authenticator;
	/**
	 * Who holds which role (an organisation admin who signs in is the compute plane's super-admin) and, with `getUser`,
	 * each person's name and email.
	 */
	readonly identity?: PersonDirectory;
	/** The super-admin key's secret from an earlier start, if any. */
	readonly superAdminKey?: string;
	readonly publicUrl?: string;
	readonly hosts?: GatewayHostsBackend;
	/** Where the API's records are kept: Postgres with a database. Default in memory. */
	readonly store?: ComputeStore;
	/**
	 * Mounts and bundles (KANTEL_MOUNTS=experimental); absent, off. Bundles' tars are kept in
	 * `bundlesDir`, or in memory without one (gone with the process, though the API's records may outlast it).
	 */
	readonly mounts?: { readonly bundlesDir?: string };
	/** Where webhooks and exports may go besides public HTTPS endpoints (KANTEL_OUTBOUND_ALLOW). Default nowhere. */
	readonly outboundAllow?: OutboundAllow;
	/** Sandboxes' live changes from the other replicas over the database (live-relay.ts); absent, this gateway's only. */
	readonly liveRelay?: LiveRelay;
}

/** The compute API over the stub, or over joined hosts with `hosts`, signed in with the gateway's `authenticator`. */
export async function gatewayCompute(options: GatewayComputeOptions): Promise<GatewayCompute> {
	const store: ComputeStore = options.store ?? createMemoryStore();
	const records = options.store === undefined ? "memory" : "postgres";
	const hosts = options.hosts;
	const backend: SandboxBackend =
		hosts === undefined
			? createStubBackend()
			: createHostBackend({
					hosts: hosts.service,
					publicUrl: hosts.config.publicUrl,
					tickets: hosts.tickets,
					...(hosts.config.attributionKey === undefined ? {} : { attributionKey: hosts.config.attributionKey }),
					...(hosts.ports === undefined ? {} : { ports: hosts.ports }),
					...(options.now === undefined ? {} : { now: options.now }),
				});
	// The API mints and keeps join tokens; the registry spends them when a host registers.
	hosts?.service.useJoinTokens(joinTokenSpender(store));
	const publicUrl = hosts?.config.publicUrl ?? options.publicUrl;
	const bundlesDir = options.mounts?.bundlesDir;
	const bundleStore =
		options.mounts === undefined
			? undefined
			: bundlesDir === undefined
				? createMemoryBundleStore()
				: createDirBundleStore(bundlesDir);
	const outbound = createNodeOutbound(options.outboundAllow);
	const { api, baseImages } = createGatewayApi(options, {
		store,
		backend,
		outbound,
		// A person who is admin across the deployment's organisation is the compute plane's super-admin, who sees and adds
		// hosts.
		authenticatePerson: (request) =>
			personSignedIn(request, {
				authenticator: options.authenticator,
				...(options.identity === undefined ? {} : { identity: options.identity }),
				sessionOf: async (bearer) => (isSessionToken(bearer) ? hashSessionToken(bearer) : undefined),
				onUnavailable: (error) => console.error("[gateway] sign-in couldn't be checked:", error),
			}),
		// Duties run on a single timer as each falls due, plus a slow check for work another gateway replica left behind.
		duties: { mode: "timer", reconcileMs: DUTY_RECONCILE_MS },
		publicUrl,
		hostJoinCommand: hosts?.config.joinCommand,
		// With a ports domain, sandboxes' addresses are under it, and the console names them so.
		sandboxDomain: hosts?.config.portsDomain,
		accountHosts: hosts?.config.accountHosts,
		mounts: bundleStore === undefined ? undefined : { bundles: bundleStore },
		liveRelay: options.liveRelay,
		mode: "selfhosted",
		// Everyone here is in the deployment's one organisation: its hosts are theirs, and its admins the ones signed in as.
		sharedHosts: undefined,
		deploymentAdmin: undefined,
	});
	if (hosts !== undefined) {
		joinCompute(hosts.service, api.service, {
			baseImages,
			attributionKey: hosts.config.attributionKey,
			// What it missed while it was away: egress, Git signing, stops that came due.
			onConnection(hostId, connected) {
				if (connected) void api.service.sweepHost(hostId).catch(() => undefined);
			},
			// The exporter always runs here.
			onUsage: undefined,
		});
	}
	// With several gateways, the one holding a host's connection passes its usage ticks on, so a poll on any has them.
	if (hosts !== undefined) hosts.cluster?.useUsage((hostId, usage) => hosts.service.recordSharedUsage(hostId, usage));
	const superAdminKey = await bootstrapSuperAdmin(api.store, options.superAdminKey, (options.now ?? Date.now)());
	// Webhooks and exports saved before the guard (or the setting) that it doesn't send to: the operator is told which, and
	// what allows them. Not waited for, as it resolves their names.
	void refusedDestinations(api.store, outbound).then(
		(lines) => {
			for (const line of lines) console.warn(`[compute] ${line}`);
		},
		() => undefined,
	);
	api.dispatcher.start();
	api.exporter.start(TELEMETRY_INTERVAL_MS);
	if (hosts !== undefined) {
		hosts.bind(
			(grantee, sandboxId) => api.service.stillAllowed(grantee, sandboxId),
			(...asked) => api.service.portListed(...asked),
			(sandboxId) => api.service.portNotRunning(sandboxId),
		);
		hosts.access.start();
	}
	const sweepTickets = setInterval(
		() => void hosts?.tickets.sweep((options.now ?? Date.now)()).catch(() => undefined),
		TICKET_SWEEP_MS,
	);
	sweepTickets.unref();
	let hostRoutes: GatewayCompute["hostRoutes"];
	if (hosts !== undefined) {
		// Registration, and its sandboxes' bundles (on its credential), only: the API serves the
		// operator's routes, so the registry's own admin routes refuse everyone.
		const register = createHostsApi({
			hosts: hosts.service,
			authorizeAdmin: () => Promise.reject(new KantelError("not_found", "Not found")),
			...(hosts.config.releaseToken === undefined ? {} : { releaseToken: hosts.config.releaseToken }),
		});
		const images = hosts.config.images === undefined ? undefined : hostImages(hosts.config.images);
		const desktops = createDesktopRoutes({
			tickets: hosts.tickets,
			allowed: (grant) => hosts.access.allowed(grant.grantee, grant.sandboxId),
			openPort: (sandboxId, port, sink) => hosts.service.sandboxes.openPort(sandboxId, port, sink),
			...(options.now === undefined ? {} : { now: options.now }),
		});
		hostRoutes = async (request) => {
			const path = new URL(request.url).pathname;
			if (path === HOSTS_REGISTER_PATH) return register.fetch(request);
			// The release workflow's (or a cron's) "a release is out", on the release token.
			if (path === HOSTS_RELEASE_CHECK_PATH) return register.fetch(request);
			// A bundle's tar for a sandbox the host runs, on the host's credential.
			if (path.startsWith(`${HOSTS_BUNDLES_PATH}/`)) return register.fetch(request);
			if (path.startsWith(`${CLUSTER_PATH}/`)) {
				return (await hosts.cluster?.peerRoutes(request)) ?? new Response("Not found", { status: 404 });
			}
			if (path.startsWith(`${HOST_IMAGES_PATH}/`)) {
				return (await images?.(request)) ?? new Response("Not found", { status: 404 });
			}
			// A desktop's page and Selkies' files, for a live desktop ticket whose holder still has access.
			if (path.startsWith(`${HOSTS_DESKTOP_PATH}/`)) return desktops.fetch(request);
			return undefined;
		};
	}
	return {
		api,
		superAdminKey,
		binding:
			`${records}, ${hosts === undefined ? "stub backend" : "kantel-host hosts"} (experimental)` +
			(bundleStore === undefined ? "" : `, mounts on with bundles in ${bundlesDir ?? "memory"} (experimental)`),
		...(hostRoutes === undefined ? {} : { hostRoutes }),
		...(hosts?.ports === undefined ? {} : { portRoutes: hosts.ports.fetch }),
		async close() {
			clearInterval(sweepTickets);
			hosts?.access.stop();
			await api.close();
		},
	};
}

/** `GET /v1/hosts/tunnel/{ticket}[/{path}]`: a sandbox's port, as the ticket grants. */
const TUNNEL_PATH = new RegExp(`^${HOSTS_TUNNEL_PATH}/([A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+)(/.*)?$`);

/**
 * A port relayed to `client`: what the port sent is acked (`PortStream.ack`) only while little of it waits in the
 * client's socket, so a client slower than its sandbox holds the sandbox back rather than filling the gateway's memory.
 */
function pacedByClient(client: WebSocket, openPort: (sink: PortSink) => Promise<PortStream>) {
	let unsent = 0;
	let arrived = 0;
	let acked = 0;
	let stream: PortStream | undefined;
	const ack = () => {
		if (stream === undefined || arrived - acked < FILE_STREAM_ACK_BYTES || unsent >= FILE_STREAM_ACK_BYTES) return;
		acked = arrived;
		stream.ack?.(arrived);
	};
	return {
		send(bytes: Uint8Array, binary: boolean) {
			unsent += bytes.byteLength;
			client.send(bytes, { binary }, () => {
				unsent -= bytes.byteLength;
				ack();
			});
		},
		async open(sink: PortSink): Promise<PortStream> {
			stream = await openPort({
				acks: true,
				data(bytes) {
					arrived += bytes.byteLength;
					sink.data(bytes);
					ack();
				},
				end: (reason) => sink.end(reason),
			});
			ack();
			return stream;
		},
	};
}

/** What a relayed session is, for the log. */
function sessionKind(port: number, rest: string | undefined): string {
	if (port === SSH_PORT) return "ssh";
	if (port === BROWSER_PORT) return "cdp";
	return rest === undefined ? `tunnel ${port}` : `port ${port}`;
}

function bytesOf(data: unknown): Uint8Array {
	const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
	return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Hosts' connections and sandboxes' tunnels, then whatever served upgrades before.
 *
 * A tunnel is `/v1/hosts/tunnel/{ticket}`, a WebSocket of binary frames carrying the port's raw TCP (SSH through a
 * ProxyCommand), or `/v1/hosts/tunnel/{ticket}/{path}`, an HTTP upgrade passed through to the port with that path
 * (Chromium's DevTools WebSocket, for Playwright's `connectOverCDP`). A desktop's stream is
 * `/v1/hosts/desktop/{ticket}/api/websockets` (`@kantel/hosts/desktop`), which filters a view-only ticket's messages.
 *
 * Every tunnel, desktop and port WebSocket is held in `hosts.access` while open, and closed with 4003 once whoever was
 * given it loses access (`relay-access.ts`).
 */
export function withHostUpgrades(
	hosts: GatewayHostsBackend | undefined,
	next: UpgradeHandler | undefined,
	now: () => number = Date.now,
): UpgradeHandler | undefined {
	if (hosts === undefined) return next;
	const { service: compute, tickets, access, notRunning } = hosts;
	const sockets = new WebSocketServer({ noServer: true, maxPayload: HOST_MAX_MESSAGE_BYTES });
	const desktops = createDesktopRoutes({
		tickets,
		allowed: (grant) => access.allowed(grant.grantee, grant.sandboxId),
		openPort: (sandboxId, port, sink) => compute.sandboxes.openPort(sandboxId, port, sink),
		now,
	});
	return (incoming: IncomingMessage, socket: Duplex, head: Buffer) => {
		const path = new URL(incoming.url ?? "/", "http://gateway").pathname;
		const refuse = (code: number, reason: string) =>
			sockets.handleUpgrade(incoming, socket, head, (accepted) => accepted.close(code, reason));
		if (hosts.ports !== undefined) {
			// An exposed port's name (a dev server's hot reload, an app's own WebSocket): only with its token, as its pages,
			// and its cookie only from the port's own pages or the same sandbox's (by Origin).
			const ports = hosts.ports;
			void (async () => {
				const port = await ports.upgrade(incoming.headers.host ?? "", incoming.url ?? "/", incoming.headers.cookie, {
					origin: incoming.headers.origin,
				});
				if (port === undefined) return gatewayUpgrade();
				if (!port.ok) return refuseUpgrade(incoming, socket, head, port.status, port.reason, sockets);
				const held = {
					sandboxId: port.sandboxId,
					kind: `port ${port.port}`,
					grantee: port.grantee,
					exposure: port.exposure,
				};
				return passThrough(port.sandboxId, port.port, port.path, port.host, held);
			})().catch(() =>
				refuseUpgrade(incoming, socket, head, 502, "The gateway could not check the port's token", sockets),
			);
			return;
		}
		return gatewayUpgrade();

		/**
		 * An upgrade on the gateway's own name: a desktop's stream, a tunnel, a host's connection, or whatever served
		 * upgrades before.
		 */
		function gatewayUpgrade() {
			if (path.startsWith(`${HOSTS_DESKTOP_PATH}/`)) {
				void desktops.socket(incoming.url ?? "/").then(
					(target) => {
						// Refused too when the ticket's holder has lost access.
						if (target === undefined || target === "refused") {
							return refuse(HOST_CLOSE_REVOKED, "The desktop URL is wrong or has expired");
						}
						const held = sessionOf(target.grant, target.surface);
						return passThrough(target.sandboxId, target.port, target.path, undefined, held, target);
					},
					() => refuse(1011, "The gateway could not check the desktop URL"),
				);
				return;
			}
			const tunnel = TUNNEL_PATH.exec(path);
			if (tunnel?.[1] !== undefined) {
				const ticket = tunnel[1];
				const rest = tunnel[2];
				void (async () => {
					const grant = await tickets.verify(ticket, now());
					// A desktop's ticket opens only the desktop's route, where its mode is enforced.
					if (grant === undefined || grant.desktop !== undefined) {
						return refuse(HOST_CLOSE_REVOKED, "The tunnel URL is wrong or has expired");
					}
					if (!(await access.allowed(grant.grantee, grant.sandboxId))) {
						return refuse(RELAY_CLOSE_REVOKED, RELAY_REVOKED_REASON);
					}
					const held = sessionOf(grant, sessionKind(grant.port, rest));
					if (rest === undefined) return rawTunnel(grant.sandboxId, grant.port, held);
					return passThrough(grant.sandboxId, grant.port, rest, undefined, held);
				})().catch(() => refuse(1011, "The gateway could not check the tunnel URL"));
				return;
			}
			return hostConnection();
		}

		/** A relayed session, as `hosts.access` holds it. */
		function sessionOf(grant: IssuedGrant, kind: string) {
			return { sandboxId: grant.sandboxId, kind, grantee: grant.grantee };
		}

		/** Holds a session in `hosts.access` while it is open. */
		function hold(accepted: WebSocket, session: HeldSession, end: (reason: string) => void) {
			const release = access.track({
				sandboxId: session.sandboxId,
				kind: session.kind,
				...(session.grantee === undefined ? {} : { grantee: session.grantee }),
				...(session.exposure === undefined ? {} : { exposure: session.exposure }),
				end,
			});
			accepted.on("close", () => release());
		}

		function hostConnection() {
			// Another replica's port stream, for a host connected here.
			if (hosts?.cluster?.peerUpgrade(incoming, socket, head, sockets)) return;
			if (path !== HOSTS_CONNECT_PATH) {
				if (next !== undefined) return next(incoming, socket, head);
				return refuseUpgrade(incoming, socket, head, 404, "Nothing upgrades at this path", sockets);
			}
			const credential = /^Bearer\s+(\S+)$/i.exec(incoming.headers.authorization ?? "")?.[1];
			if (incoming.method !== "GET" || credential === undefined)
				return refuse(HOST_CLOSE_REVOKED, "No host credential");
			void compute.authenticate(credential).then(
				(host) => {
					if (host === undefined) return refuse(HOST_CLOSE_REVOKED, "The host credential is unknown or revoked");
					sockets.handleUpgrade(incoming, socket, head, (accepted) => {
						// The bytes of binary frames sent but not yet written out, counted from each send's callback. Not the
						// socket's own `bufferedAmount`: under Bun, ws's never comes down again, so a file stream waiting on it
						// would stall for good once it had sent FILE_STREAM_BUFFER_BYTES.
						let unsent = 0;
						const held = compute.hub.accept(host.id, {
							sendText: (text) => accepted.send(text),
							sendBinary: (bytes) => {
								unsent += bytes.byteLength;
								accepted.send(bytes, { binary: true }, () => {
									unsent -= bytes.byteLength;
								});
							},
							close: (code, reason) => accepted.close(code, reason),
							// How far behind the socket is, so a file stream to the host waits rather than queues without end.
							bufferedAmount: () => unsent,
						});
						// The hub's receive closes a connection whose frame it can't handle; this catch is the last line, so
						// nothing a host sends (anyone's, with account hosts) escapes into the gateway process.
						accepted.on("message", (data, binary) => {
							try {
								if (binary) held.receive(bytesOf(data));
								else held.receive(data.toString());
							} catch (error) {
								console.error(`[hosts] host ${host.id}: a message couldn't be handled`, error);
								accepted.terminate();
							}
						});
						accepted.on("close", (code, reason) => held.closed(code, reason.toString()));
						accepted.on("error", () => accepted.terminate());
					});
				},
				// The registry is down: a plain close, so the host retries.
				() => refuse(1011, "The gateway could not check the credential"),
			);
		}

		/** The port's bytes as binary WebSocket frames. */
		function rawTunnel(sandboxId: string, port: number, session: HeldSession) {
			sockets.handleUpgrade(incoming, socket, head, (accepted) => {
				hold(accepted, session, (reason) => accepted.close(RELAY_CLOSE_REVOKED, reason));
				const pending = preOpenBuffer();
				let stream: { write(bytes: Uint8Array): void; close(): void } | undefined;
				let done = false;
				const end = () => {
					done = true;
					pending.clear();
					stream?.close();
				};
				accepted.on("message", (data) => {
					if (done) return;
					const chunk = bytesOf(data);
					if (stream !== undefined) return stream.write(chunk);
					if (pending.hold(chunk)) return;
					end();
					closeQuietly(accepted, 1009, "Too much sent before the tunnel opened");
				});
				accepted.on("close", end);
				accepted.on("error", () => accepted.terminate());
				const paced = pacedByClient(accepted, (sink) => compute.sandboxes.openPort(sandboxId, port, sink));
				paced
					.open({
						data: (bytes) => paced.send(bytes, true),
						// What the host says it ended or refused with is the host's: cut to fit and never thrown (`closeQuietly`).
						end: (reason) => closeQuietly(accepted, 1000, reason),
					})
					.then(
						(opened) => {
							stream = opened;
							if (done) return opened.close();
							for (const chunk of pending.take()) opened.write(chunk);
						},
						(error: unknown) => {
							end();
							closeQuietly(accepted, 1011, error instanceof Error ? error.message : String(error));
						},
					)
					.catch(() => closeQuietly(accepted, 1011, "The tunnel failed"));
			});
		}

		/**
		 * The client's WebSocket, passed message by message to a WebSocket at `path` on the port, which the gateway opens
		 * as a client on 127.0.0.1 (Chromium refuses DevTools to any other Host). Not raw bytes: Bun drops what is written
		 * to an upgrade's socket, so the client's side has to be `ws`'s. A desktop's `path` comes with its query, and its
		 * `accept` drops what a view-only client sends.
		 */
		function passThrough(
			sandboxId: string,
			port: number,
			rest: string,
			host: string | undefined,
			session: HeldSession,
			desktop?: DesktopSocket,
		) {
			// An exposed port's path comes with its query (less the token); a tunnel's takes the request's.
			const query =
				host === undefined && desktop === undefined ? new URL(incoming.url ?? "/", "http://gateway").search : "";
			const accept = desktop?.accept;
			sockets.handleUpgrade(incoming, socket, head, (accepted) => {
				hold(accepted, session, (reason) => {
					// The client hears why first; closing the port's side then ends it there too.
					accepted.close(RELAY_CLOSE_REVOKED, reason);
					inner.close();
				});
				const paced = pacedByClient(accepted, async (sink) => {
					try {
						return await compute.sandboxes.openPort(sandboxId, port, sink);
					} catch (error) {
						if (session.exposure !== undefined) {
							const stopped = await notRunning?.(sandboxId).catch(() => undefined);
							if (stopped !== undefined) {
								throw new PortWebSocketCloseError(refusalCode(PORT_NOT_RUNNING_STATUS), portNotRunningReason(stopped));
							}
						}
						throw error;
					}
				});
				const inner = openPortWebSocket(
					paced.open,
					port,
					`${rest}${query}`,
					{
						message: paced.send,
						close: (code, reason) =>
							closeQuietly(
								accepted,
								code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1011,
								reason,
							),
					},
					...(host === undefined ? [] : [host]),
				);
				accepted.on("message", (data, binary) => {
					const message = binary ? bytesOf(data) : data.toString();
					if (accept === undefined || accept(message, binary)) inner.send(message, binary);
				});
				accepted.on("close", () => inner.close());
				accepted.on("error", () => accepted.terminate());
			});
		}
	};
}
