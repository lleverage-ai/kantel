/**
 * Account hosts on the Worker: the registry, the backend over it, and what hosts and their sandboxes' clients reach.
 */
import { recordHostWait, type SandboxBackend } from "@kantel/compute";
import { KantelError } from "@kantel/contracts";
import { createHostBackend } from "@kantel/hosts/backend";
import { createDesktopRoutes, HOSTS_DESKTOP_PATH } from "@kantel/hosts/desktop";
import { createHeldHosts, type HeldHosts } from "@kantel/hosts/held-hosts";
import {
	createHostsApi,
	DEFAULT_HOST_IMAGES,
	HOSTS_IMAGES_PATH,
	HOSTS_REGISTER_PATH,
	HOSTS_RELEASE_CHECK_PATH,
} from "@kantel/hosts/http";
import type { AcceptedHost, HostSocket } from "@kantel/hosts/hub";
import { createPortRouter, type PortPassage, type PortRouter, type PortRouterOptions } from "@kantel/hosts/ports";
import { createRelayAccess } from "@kantel/hosts/relay-access";
import { createMemoryRelayStore, createSqlRelayStore, migrateRelay } from "@kantel/hosts/relay-store";
import { createHostReleases, createSqlHostReleasesStore } from "@kantel/hosts/releases";
import { createHostsService, type HostsService } from "@kantel/hosts/service";
import { createMemoryHostStore, createSqlHostStore, migrateHosts } from "@kantel/hosts/store";
import { createTunnelTickets, type TunnelTickets } from "@kantel/hosts/tunnel";
import type { SqlDriver } from "@kantel/sql";
import { buffered, HOST_REGISTER_BODY_LIMIT, HOST_RELEASE_CHECK_BODY_LIMIT } from "./bodies.ts";
import { filePlaces } from "./file-streams.ts";
import { createGrants, unknownHost } from "./host-grants.ts";
import { createHostObjects, type HostObjects } from "./host-ways.ts";
import { createPortServing } from "./port-serving.ts";
import {
	createRelays,
	type RelayedSocket,
	type SocketClient,
	type SocketRefusal,
	type SocketTarget,
	type TunnelClient,
} from "./relays.ts";

/** What a host reaches with no sign-in, with account hosts on. */
export interface StackHosts {
	readonly service: HostsService;
	/** Registration (`POST /v1/hosts/register`) and the images `kantel-host install` fetches; undefined for others. */
	fetch(request: Request): Promise<Response | undefined>;
	/**
	 * A host's connection (`GET /v1/hosts/connect`), once the server has accepted its WebSocket: checks the credential
	 * and hands the socket to the hub, or closes it with 4003 (kantel-host's "stop, don't retry") for a wrong or revoked
	 * one. Undefined when it was refused.
	 */
	connect(credential: string | undefined, socket: HostSocket): Promise<AcceptedHost | undefined>;
	/** Exposed ports: their URLs, and the pages behind them. */
	readonly ports: PortRouter;
	/**
	 * A raw tunnel (`GET /v1/hosts/tunnel/{ticket}`: a sandbox's port as binary WebSocket frames, for SSH's
	 * ProxyCommand), once the server has accepted the client's WebSocket. Checks the ticket and that its grantee may still
	 * open the sandbox, then opens the port over the host's connection; the session is closed with 4003 once they lose
	 * access. Undefined, with the socket closed, when it was refused.
	 */
	tunnel(ticket: string, client: TunnelClient): Promise<{ write(bytes: Uint8Array): void; close(): void } | undefined>;
	/**
	 * Where a WebSocket upgrade goes, as the self-hosted gateway decides it (`withHostUpgrades`): a desktop's stream
	 * (`/v1/hosts/desktop/{ticket}/api/websockets`), a tunnel with a path (`/v1/hosts/tunnel/{ticket}/{path}`: Chromium's
	 * DevTools, for CDP clients), or an exposed port's name. A refusal says how to close the socket, or undefined for an
	 * upgrade that is none of these (SSH's raw tunnel and a host's connection have their own).
	 */
	socketTarget(request: Request): Promise<SocketTarget | SocketRefusal | undefined>;
	/**
	 * Opens `target`'s WebSocket on the sandbox's port, over its host's connection, offering the client's `protocols`,
	 * and passes messages both ways; held in the relay's access while open and closed with 4003 once its holder loses
	 * access to the sandbox. What the sandbox sends is held only within `RELAY_BUDGET` while it arrives.
	 */
	relay(target: SocketTarget, client: SocketClient, protocols?: readonly string[]): RelayedSocket;
	/** With hosts' links in objects of their own (`src/host-object.ts`): what those and the Worker ask. Absent, none are. */
	readonly objects?: HostObjects;
}

/**
 * Account hosts' host side: the registry (in `sql`, else memory), the backend over it, and what hosts and tunnel
 * clients reach: every tunnel the backend issues tickets for (SSH, desktops, a browser's CDP), with the self-hosted
 * gateway's ticket and access checks, and exposed ports on `portsDomain`'s names, pages (`servePort`) and WebSockets.
 */
export async function accountHostsSide(
	config: {
		readonly publicUrl: string;
		readonly portsDomain: string;
		readonly releasesUrl?: string;
		readonly releaseToken?: string;
		readonly hostObjects?: ReadonlySet<string> | "all";
		readonly fetch?: typeof fetch;
		readonly startedAt?: number;
	},
	sql: SqlDriver | undefined,
	now: () => number,
	accountOf: (sandboxId: string) => Promise<string>,
): Promise<{
	service: HostsService;
	backend: SandboxBackend;
	publicUrl: string;
	hosts: StackHosts;
	access: ReturnType<typeof createRelayAccess>;
	servePort: (request: Request) => Promise<Response>;
	bind(
		stillAllowed: (grantee: string | undefined, sandboxId: string) => Promise<boolean>,
		listed: NonNullable<PortRouterOptions["listed"]>,
		notRunning?: (sandboxId: string) => Promise<string | undefined>,
	): void;
	/** The sandboxes placed on a host of the registry as microVMs, now. */
	microvms(): Promise<string[]>;
}> {
	if (sql !== undefined) {
		await migrateHosts(sql);
		await migrateRelay(sql);
	}
	const hostStore = sql === undefined ? createMemoryHostStore() : createSqlHostStore(sql);
	// Hosts aren't moved on their own here: the latest release only flags those behind it, for their people to update.
	const releases =
		config.releasesUrl === undefined
			? undefined
			: createHostReleases({
					url: config.releasesUrl,
					...(config.fetch === undefined ? {} : { fetch: config.fetch }),
					log: (message) => console.warn(message),
					// Every request is this one object's, so what it keeps in memory is already every reader's. Checks are recorded
					// in its SQLite as well, so the gap between them holds across the object being evicted or redeployed.
					...(sql === undefined ? {} : { store: createSqlHostReleasesStore(sql) }),
				});
	const inObject = (hostId: string) => config.hostObjects === "all" || config.hostObjects?.has(hostId) === true;
	let heldHosts: HeldHosts | undefined;
	// One budget for every file on its way through here, an upgrade's between hosts among them.
	const filePlace = filePlaces(accountOf);
	const service = createHostsService({
		store: hostStore,
		publicUrl: config.publicUrl,
		clock: { now },
		...(releases === undefined ? {} : { releases }),
		onHostCall: recordHostWait,
		filePlace,
		...(config.startedAt === undefined ? {} : { startedAt: config.startedAt }),
		...(config.hostObjects === undefined
			? {}
			: {
					hub: (hooks) => {
						heldHosts = createHeldHosts(hooks);
						return heldHosts.hub;
					},
				}),
	});
	const relay = sql === undefined ? createMemoryRelayStore() : createSqlRelayStore(sql);
	const tickets = sweptAsUsed(createTunnelTickets(relay, now), now);
	let check: ((grantee: string | undefined, sandboxId: string) => Promise<boolean>) | undefined;
	let listing: PortRouterOptions["listed"];
	let stopped: ((sandboxId: string) => Promise<string | undefined>) | undefined;
	const stillAllowed = (grantee: string | undefined, sandboxId: string) =>
		check?.(grantee, sandboxId) ?? Promise.resolve(false);
	const notRunning = (sandboxId: string) => stopped?.(sandboxId) ?? Promise.resolve(undefined);
	// Its timer runs only while a session is held, so it never keeps the object awake on its own.
	const access = createRelayAccess({
		stillAllowed,
		stillExposed: (exposure) => ports.stillExposed(exposure),
		now,
	});
	// Exposures are kept in the relay store beside the tickets, so a port's URL outlasts the object being evicted.
	const ports = createPortRouter({
		domain: config.portsDomain,
		scheme: "https",
		openPort: (sandboxId, port, sink) => service.sandboxes.openPort(sandboxId, port, sink),
		store: relay,
		// Whoever exposed a port must still be able to open its sandbox, asked as a tunnel's holder is.
		stillAllowed: (grantee, sandboxId) => access.allowed(grantee, sandboxId),
		listed: async (...asked) => (await listing?.(...asked)) ?? false,
		// A stopped sandbox's port says so, and how it is resumed.
		notRunning,
		now,
	});
	const backend = createHostBackend({
		hosts: service,
		publicUrl: config.publicUrl,
		tickets,
		ports,
		now,
		files: { place: filePlace },
	});
	// A desktop's page and Selkies' files (`openDesktop`'s URL), for a live desktop ticket whose holder still has access.
	const desktops = createDesktopRoutes({
		tickets,
		allowed: (grant) => access.allowed(grant.grantee, grant.sandboxId),
		openPort: (sandboxId, port, sink) => service.sandboxes.openPort(sandboxId, port, sink),
		now,
	});
	const relays = createRelays({
		openPort: (sandboxId, port, sink) => service.sandboxes.openPort(sandboxId, port, sink),
		access,
		notRunning,
	});
	const grants = createGrants({ portsDomain: config.portsDomain, tickets, access, ports, desktops, accountOf, now });
	/** Every page over a link held here, bounded together; one `wayTo` let in comes with its passage. */
	const pages = createPortServing<PortPassage | undefined>(
		{
			fetch: (request, client, passage) =>
				passage === undefined ? ports.fetch(request, client) : ports.pass(passage, request, client),
		},
		accountOf,
	);
	const hostOf = async (credential: string | undefined) =>
		credential === undefined ? undefined : service.authenticate(credential);
	// Registration only: the compute API serves hosts' management, so the registry's own admin
	// routes refuse everyone.
	const register = createHostsApi({
		hosts: service,
		authorizeAdmin: () => Promise.reject(new KantelError("not_found", "Not found")),
		...(config.releaseToken === undefined ? {} : { releaseToken: config.releaseToken }),
	});
	return {
		service,
		backend,
		access,
		servePort: (request) => pages(request, undefined),
		publicUrl: config.publicUrl,
		bind(allowed, listed, why) {
			check = allowed;
			listing = listed;
			stopped = why;
		},
		async microvms() {
			const placed = await hostStore.placementsOnHosts((await hostStore.listHosts()).map((host) => host.id));
			return [...placed.values()]
				.flat()
				.flatMap((placement) => (placement.tier === "microvm" ? [placement.sandboxId] : []));
		},
		hosts: {
			service,
			ports,
			async fetch(request) {
				const path = new URL(request.url).pathname;
				if (path === HOSTS_REGISTER_PATH) {
					// Any other method has no body to bound: the handler answers it 405.
					if (request.method !== "POST") return register.fetch(request);
					// Anyone can reach it (past Access), so its body is counted as it comes, before any of it is parsed.
					const bounded = await buffered(request, HOST_REGISTER_BODY_LIMIT);
					return bounded instanceof Response ? bounded : register.fetch(bounded);
				}
				// The release workflow's "a release is out", on the release token. It names no version, so its body (bounded, as
				// anyone can send one) is never read.
				if (path === HOSTS_RELEASE_CHECK_PATH) {
					if (request.method !== "POST") return register.fetch(request);
					const bounded = await buffered(request, HOST_RELEASE_CHECK_BODY_LIMIT);
					return bounded instanceof Response ? bounded : register.fetch(bounded);
				}
				if (path.startsWith(`${HOSTS_IMAGES_PATH}/`)) return hostImage(request, path);
				// A desktop's page, on its ticket: no sign-in, as the frame and a new tab open it alike.
				if (path.startsWith(`${HOSTS_DESKTOP_PATH}/`)) return desktops.fetch(request);
				return undefined;
			},
			socketTarget: grants.socketTarget,
			async connect(credential, socket) {
				const host = await hostOf(credential);
				if (host === undefined) {
					socket.close(unknownHost.refused.code, unknownHost.refused.reason);
					return undefined;
				}
				return service.hub.accept(host.id, socket);
			},
			relay: relays.relay,
			async tunnel(ticket, client) {
				const target = await grants.tunnelTarget(ticket);
				if (!("refused" in target)) return relays.tunnel(target, client);
				client.close(target.refused.code, target.refused.reason);
				return undefined;
			},
			...(heldHosts === undefined
				? {}
				: {
						objects: createHostObjects({
							links: heldHosts,
							service,
							hostStore,
							portsDomain: config.portsDomain,
							inObject,
							hostOf,
							ports,
							pages,
							grants,
							accountOf,
							stillAllowed,
							notRunning,
						}),
					}),
		},
	};
}

/** How often issuing a ticket also forgets long-expired ones. */
const TICKET_SWEEP_MS = 10 * 60_000;

/**
 * Tickets that forget long-expired ones as new ones are issued, at most every `TICKET_SWEEP_MS`. A self-hosted gateway
 * sweeps on a timer; here a timer would keep the object awake, so the sweep rides on use instead.
 */
export function sweptAsUsed(tickets: TunnelTickets, now: () => number): TunnelTickets {
	let last = Number.NEGATIVE_INFINITY;
	return {
		issue(grant) {
			const at = now();
			if (at - last >= TICKET_SWEEP_MS) {
				last = at;
				void tickets.sweep(at).catch((error: unknown) => console.error("kantel: sweeping tunnel tickets", error));
			}
			return tickets.issue(grant);
		},
		verify: (ticket, at) => tickets.verify(ticket, at),
		sweep: (at) => tickets.sweep(at),
	};
}

/** `GET /v1/hosts/images/{file}`: Kantel's published images, as a self-hosted gateway serves them by default. */
function hostImage(request: Request, path: string): Response {
	const name = path.slice(HOSTS_IMAGES_PATH.length + 1);
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return new Response("Not found", { status: 404 });
	if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
	return new Response(null, { status: 302, headers: { location: `${DEFAULT_HOST_IMAGES}/${name}` } });
}
