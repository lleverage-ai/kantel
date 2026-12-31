/**
 * The compute API on the Worker: `@kantel/compute`'s routes under `/v1` (accounts and organisations, sandboxes,
 * commands and files, snapshots, scoped `ksk_` keys, the egress proxy, webhooks, OpenTelemetry and hosts), served by
 * the stack object beside identity and audit, so the console this Worker serves works against it as a self-hosted
 * install's does.
 *
 * - **Records:** the compute store contract (`ComputeStore`) over SQL, `@kantel/compute/sql`, the same store the
 *   self-hosted gateway keeps in Postgres. Here it is the stack object's own SQLite (`objectSqlDriver`): one object
 *   answers every request, so there is one writer, and the records outlast a restart or a deploy.
 * - **Sandboxes:** the stub backend (`@kantel/compute/stub`), a just-bash shell over files in the object's memory, as a
 *   self-hosted gateway runs with no hosts. The object's memory goes when Cloudflare evicts it or a deploy replaces
 *   it, while the records stay: `revivingStub` then gives a sandbox the records still have a fresh, empty machine on
 *   its next call, rather than failing every call on it.
 * - **Account hosts** (experimental, `accountHosts`, off by default): an account's own machines. A person adds one
 *   (`POST /v1/hosts/join-tokens`); it registers at `POST /v1/hosts/register` with no sign-in, dials out to
 *   `GET /v1/hosts/connect` and keeps that WebSocket open to the stack object (`src/stack-object.ts`), which holds the
 *   one hub (`@kantel/hosts`), as a self-hosted gateway does. The registry of hosts and placements is in the object's
 *   SQLite. Sandboxes of an account with a host of its own go there (`createRoutedBackend`); everyone else's stay on
 *   the stub. Their tunnels are served over the host's connection as the self-hosted gateway serves them: SSH
 *   (`GET /v1/hosts/tunnel/{ticket}`), a desktop's page and stream (`/v1/hosts/desktop/{ticket}/`, `@kantel/hosts/desktop`,
 *   a view-only ticket's messages filtered), a browser's CDP (`/v1/hosts/tunnel/{ticket}/{path}`), and their exposed
 *   ports at `https://{port}-{subdomain}.{portsDomain}`, pages (`src/port-serving.ts`) and WebSockets alike.
 * - **Image patching** (experimental, `imagePatching`, off by default): `KANTEL_IMAGE_PATCHING=experimental` reads
 *   the base image index CI publishes, from `KANTEL_BASE_IMAGE_INDEX` (default the `base-images` GitHub Release's
 *   index.json, `DEFAULT_BASE_IMAGE_INDEX`), at most every 5 minutes, a failure kept for a minute. Sandboxes and saved
 *   snapshots then say which base they are on and how far behind it is (`base`; the stub reports none), `POST
 *   /v1/sandboxes/{id}/restart-on-latest` moves one onto the newest, `GET /v1/admin/hosts/images` lists the images
 *   and their CVE scans, and account hosts are told the host images to fetch in their welcome. Off, there is no `base`
 *   and those routes answer 501 not_supported.
 * - **Protected values:** with `secretsKey` (the KANTEL_SECRETS_KEY Worker secret), environments' protected variables
 *   and secret files are sealed with it in the object's SQLite, by the same sealer as self-hosted
 *   (`@kantel/compute/secrets`), and an account host fetches its sandboxes' protected values over its connection for its
 *   egress proxy to swap in (`protectedTable`), as a self-hosted gateway's hosts do. Without it they are refused with
 *   `not_supported`, `GET /v1/whoami` says `protectedValues: false`, and the object logs why at start.
 * - **People:** whoever the stack's authenticator signs in (Cloudflare Access, or an email code on the public origin)
 *   is a compute person under their user ID, and an admin of the deployment's own organisation (the bootstrap's) is the
 *   compute plane's super-admin, as self-hosted. With open sign-up everyone administers a personal space of their own;
 *   that makes nobody a super-admin. An identity
 *   `ktk_` key is not a compute caller; the compute API's own `ksk_` keys are.
 *
 * Its OpenTelemetry export (every minute) runs only while requests keep coming (`IDLE_MS`), so it never keeps the object
 * awake on its own. A webhook is sent as its event is queued; whatever is owed later (a retry, a stop, a deletion's next
 * pass) arms the object's alarm, which does it with no request coming (`ComputeService.runDuties`).
 *
 * Portable: no Cloudflare APIs, so the tests run it in Node over `node:sqlite`.
 */
import {
	baseImageIndexReader,
	type Collection,
	type ComputeApi,
	type ComputeStore,
	createComputeApi,
	createMemoryStore,
	createRequestTimingLogger,
	createRoutedBackend,
	hostSnapshotLinks,
	type InviteMailing,
	instrumentSqlDriver,
	joinTokenSpender,
	personSignedIn,
	type RequestTiming,
	recordHostWait,
	type SandboxBackend,
	type SealMode,
	type StoredSandbox,
	secretsKeyMissing,
	type WaitingSummaries,
} from "@kantel/compute";
import { createSqlComputeStore, migrateComputeStore } from "@kantel/compute/sql";
import { createStubBackend, STUB_HOST_ID } from "@kantel/compute/stub";
import {
	type AuthenticatedCaller,
	type Authenticator,
	type IdentityDirectory,
	isKantelError,
	KantelError,
	systemContext,
} from "@kantel/contracts";
import { BROWSER_PORT, createHostBackend, SSH_PORT } from "@kantel/hosts/backend";
import { createDesktopRoutes, HOSTS_DESKTOP_PATH } from "@kantel/hosts/desktop";
import { createHeldHosts, type HeldHosts } from "@kantel/hosts/held-hosts";
import type { Attached, HeldLink } from "@kantel/hosts/held-link";
import {
	createHostsApi,
	DEFAULT_HOST_IMAGES,
	HOSTS_CONNECT_PATH,
	HOSTS_IMAGES_PATH,
	HOSTS_REGISTER_PATH,
	HOSTS_RELEASE_CHECK_PATH,
} from "@kantel/hosts/http";
import type { AcceptedHost, HostSocket } from "@kantel/hosts/hub";
import { createPortRouter, type PortPassage, type PortRouter } from "@kantel/hosts/ports";
import { HOST_CLOSE_REVOKED, type HostHello } from "@kantel/hosts/protocol";
import {
	createRelayAccess,
	type PortExposure,
	RELAY_CLOSE_REVOKED,
	RELAY_REVOKED_REASON,
} from "@kantel/hosts/relay-access";
import { createMemoryRelayStore, createSqlRelayStore, migrateRelay } from "@kantel/hosts/relay-store";
import { createHostReleases, createSqlHostReleasesStore } from "@kantel/hosts/releases";
import { createHostsService, type HostsService } from "@kantel/hosts/service";
import { isSavedSnapshotRef } from "@kantel/hosts/snapshot-refs";
import { createMemoryHostStore, createSqlHostStore, migrateHosts } from "@kantel/hosts/store";
import { createTunnelTickets, HOSTS_TUNNEL_PATH, type TunnelTickets } from "@kantel/hosts/tunnel";
import { hashSessionToken, isSessionToken } from "@kantel/identity/otp";
import type { SqlDriver } from "@kantel/sql";
import { HOSTED_PORTS_DOMAIN, isPortName } from "./config.ts";
import { createPortServing } from "./port-serving.ts";
import {
	createRelays,
	type RelayedSocket,
	type SocketClient,
	type SocketGrant,
	type SocketRefusal,
	type SocketTarget,
	socketTargetOf,
	TUNNEL_PATH,
	type TunnelClient,
	type TunnelTarget,
} from "./relays.ts";
import { buffered } from "./route.ts";
import { isWebSocket } from "./sockets.ts";

/** Where Cloudflare Access puts the signed-in person's token on each request it lets through. */
const ACCESS_ASSERTION = "cf-access-jwt-assertion";

/**
 * The request with Access's token as its bearer too, when it has an Access token and no `Authorization`. The console
 * sends no credential of its own behind Access (the edge signs the browser in with its cookie), and the compute API
 * asks every call for a bearer before it signs a person in. Nothing else changes: the stack's authenticator still reads
 * the person from `Cf-Access-Jwt-Assertion` (a bearer that is neither an API key nor a Kantel session never outranks
 * it), so the identity and audit routes answer as before.
 */
export function withAccessBearer(request: Request): Request {
	if (request.headers.has("authorization")) return request;
	const token = request.headers.get(ACCESS_ASSERTION)?.trim() ?? "";
	if (token === "" || /\s/.test(token)) return request;
	const headers = new Headers(request.headers);
	headers.set("authorization", `Bearer ${token}`);
	return new Request(request, { headers });
}

/** How often telemetry is exported, while requests come. */
const TELEMETRY_INTERVAL_MS = 60_000;
/** How long after the last compute request the timers stop. */
export const IDLE_MS = 5 * 60_000;

export interface StackCompute {
	/** Answers a compute route, or resolves `undefined` for any other request. */
	fetch(request: Request): Promise<Response | undefined>;
	readonly api: ComputeApi;
	/** What `GET /v1/deployment`-style logs say about it. */
	readonly binding: string;
	/** Account hosts' host side, when it is on. */
	readonly hosts?: StackHosts;
	/** Whether a host name is an exposed port's (`{label}.{portsDomain}`): only `servePort` answers it, never the API. */
	isPortName(hostname: string): boolean;
	/**
	 * The answer on an exposed port's name: the sandbox's own page, relayed over its host's connection, with the port's
	 * token unless it was exposed public (`@kantel/hosts/ports`). A 404 for a name nobody exposed, and for every name
	 * while account hosts are off. A WebSocket there is the stack object's (`StackHosts.socketTarget`) with account
	 * hosts on; this answers one only with them off.
	 */
	servePort(request: Request): Promise<Response>;
	/**
	 * Does what is due on the stack object's alarm (`stack-object.ts`, `ComputeService.runDuties`), and answers when to wake
	 * next, or undefined with nothing owed.
	 */
	alarm(): Promise<number | undefined>;
	/** What of sandboxes' usage is still to be written to the storage (`ComputeService.waitingSummaries`). */
	waitingSummaries(): WaitingSummaries;
	close(): Promise<void>;
}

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

/** Whether something a client was let in to may stay open: a grantee's access to a sandbox, or a port's exposure. */
export type StillOpen = { readonly sandboxId: string; readonly grantee?: string } | { readonly exposure: PortExposure };

/**
 * Where the Worker takes a request itself: to the object holding the host's link, for this. Only what the stack decided:
 * what the request says is the object's to read off it.
 */
export type HostWay = { readonly hostId: string } & (
	| { readonly to: "connect" }
	| { readonly to: "tunnel"; readonly target: TunnelTarget }
	| { readonly to: "socket"; readonly target: SocketGrant }
	| { readonly to: "page"; readonly passage: PortPassage; readonly accountId: string }
);

export interface HostObjects {
	/**
	 * What becomes of a host's dial or a client's request to a sandbox's port, asked once: the way to the object holding
	 * the host's link, a page's answer from here (a refusal, a redirect, or the port's own where this holds the link), or
	 * how a WebSocket is refused. Undefined for one to be fetched from here: a WebSocket over a link this holds, which
	 * can't be handed back over RPC.
	 */
	wayTo(request: Request): Promise<HostWay | Response | SocketRefusal | undefined>;
	/** An object takes the link of the host it is for (`HeldHosts.attach`). */
	attach(hostId: string, hello: HostHello, link: HeldLink): Promise<Attached>;
	stillOpen(questions: readonly StillOpen[]): Promise<boolean[]>;
	/** `PortRouterOptions.notRunning`. */
	notRunning(sandboxId: string): Promise<string | undefined>;
}

/** The close code standing for an HTTP refusal of an upgrade, as self-hosted's (4000 plus the status). */
const refusalCode = (status: number) => 4000 + status;

/** Safety alarm armed before a Durable Object alarm runs, so a crash or eviction never leaves no wake behind. */
export const ALARM_SAFETY_MS = 60_000;

/** The alarm methods `runSafeAlarm` needs from Durable Object storage. */
export interface AlarmStorage {
	getAlarm(): Promise<number | null>;
	setAlarm(at: number): Promise<void>;
	deleteAlarm(): Promise<void>;
}

/**
 * Coordinates Durable Object alarm wakes: `wakeAt` arms an alarm unless one is already armed sooner (logging any
 * failure before rethrowing), and `run` arms a safety wake before running `work`, then replaces or removes it from
 * `work`'s answer and any `wakeAt` calls made while `work` ran. Each reads the alarm and sets it in a turn of its own, or
 * of two asked for at once the later could be the one left armed.
 */
export function createAlarmCoordinator(
	storage: AlarmStorage,
	options: {
		readonly now?: () => number;
		readonly safetyMs?: number;
		readonly log?: (message: string, error: unknown) => void;
	} = {},
) {
	const now = options.now ?? Date.now;
	const safetyMs = options.safetyMs ?? ALARM_SAFETY_MS;
	const log = options.log ?? ((message, error) => console.error(message, error));
	let active = false;
	let pendingWake = Number.POSITIVE_INFINITY;
	let last: Promise<unknown> = Promise.resolve();
	const inTurn = <T>(change: () => Promise<T>): Promise<T> => {
		const turn = last.then(change);
		last = turn.catch(() => undefined);
		return turn;
	};
	/** Arms the alarm for `at` unless one is armed sooner; answers whether it did. */
	const armBy = (at: number) =>
		inTurn(async () => {
			const armed = await storage.getAlarm();
			if (armed !== null && armed <= at) return false;
			await storage.setAlarm(at);
			return true;
		});

	return {
		async wakeAt(at: number): Promise<void> {
			if (active && at < pendingWake) pendingWake = at;
			try {
				await armBy(at);
			} catch (error) {
				log("kantel: could not set alarm", error);
				throw error;
			}
		},
		async run(work: () => Promise<number | undefined>): Promise<void> {
			const safetyAt = now() + safetyMs;
			let safetyArmed = false;
			try {
				safetyArmed = await armBy(safetyAt);
			} catch (error) {
				log("kantel: could not set safety alarm", error);
			}
			active = true;
			pendingWake = Number.POSITIVE_INFINITY;
			let next: number | undefined;
			try {
				next = await work();
			} finally {
				active = false;
			}
			const during = pendingWake;
			pendingWake = Number.POSITIVE_INFINITY;
			try {
				await inTurn(async () => {
					const armed = await storage.getAlarm();
					const realArmed = armed !== null && (!safetyArmed || armed !== safetyAt) ? armed : Number.POSITIVE_INFINITY;
					const desired = Math.min(next ?? Number.POSITIVE_INFINITY, realArmed, during);
					if (Number.isFinite(desired)) {
						if (armed !== desired) await storage.setAlarm(desired);
					} else if (safetyArmed && armed === safetyAt) {
						await storage.deleteAlarm();
					}
				});
			} catch (error) {
				log("kantel: could not update alarm after duties", error);
			}
		},
	};
}

/** `/v1/hosts/tunnel/{ticket}`'s ticket, or undefined for any other path (a path after it is not served here). */
export function tunnelTicket(path: string): string | undefined {
	return new RegExp(`^${HOSTS_TUNNEL_PATH}/([A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+)$`).exec(path)?.[1];
}

/** The host credential on a host's connection request, if it carries one. */
export function hostCredential(request: Request): string | undefined {
	return /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
}

export { HOSTS_CONNECT_PATH };

export interface StackComputeOptions {
	readonly authenticator: Authenticator;
	/**
	 * Who holds which role: an organisation admin who signs in is the compute plane's super-admin, and a member of the
	 * deployment's organisation may use the stub.
	 */
	/** With `roleOf`, deleting an account knows the deployment's admins whichever organisation a call names. */
	readonly identity: Pick<IdentityDirectory, "authorize" | "getUser"> & Partial<Pick<IdentityDirectory, "roleOf">>;
	/**
	 * The deployment's own organisation: only its admins are super-admins, and only its members may use the stub here.
	 * Others are refused, or with account hosts on, may use only hosts of their own. Absent, any organisation's admin
	 * is a super-admin and anyone signed in may use it (tests with one organisation).
	 */
	readonly adminOrganisationId?: string;
	/**
	 * Whether a Kantel session (its token's hash) is live: a tunnel given under one ends when it does. Absent (no email
	 * sign-in), sign-ins are taken to last; Access tokens carry no session to end.
	 */
	readonly sessionLive?: (session: string) => Promise<boolean>;
	/** Removes a person from sign-in once they delete their account (`ComputeServiceOptions.deletePerson`). */
	readonly deletePerson?: (userId: string) => Promise<void>;
	/** Wakes the stack object for what falls due (`ComputeServiceOptions.wakeAt`): its alarm. */
	readonly wakeAt?: (at: number) => Promise<void> | void;
	/** Where the records are: the stack object's SQLite. Absent, in memory (tests). */
	readonly sql?: SqlDriver;
	readonly now?: () => number;
	/** For webhook deliveries and telemetry exports. Default the global `fetch`. */
	readonly fetch?: typeof fetch;
	/**
	 * The domain port URLs are under, `{port}-{subdomain}.{domain}`. Default `HOSTED_PORTS_DOMAIN` (`kantel.run`). The
	 * stub backend only names the URLs; account hosts' microVMs' ports are served on them (`servePort`).
	 */
	readonly portsDomain?: string;
	/**
	 * Account hosts (KANTEL_ACCOUNT_HOSTS=experimental): where hosts reach this Worker, and where the latest kantel-host
	 * release is read (`releasesUrl`; absent, it isn't, and no host is said to be out of date). Absent, off.
	 */
	readonly accountHosts?: {
		readonly publicUrl: string;
		readonly releasesUrl?: string;
		/** KANTEL_RELEASE_CHECK_TOKEN: the bearer `POST /v1/hosts/releases/check` takes. Absent, it refuses every call. */
		readonly releaseToken?: string;
		/** KANTEL_HOST_OBJECTS: the hosts whose links objects of their own hold (`HOST-OBJECTS.md`). Absent, none. */
		readonly hostObjects?: ReadonlySet<string> | "all";
	};
	/** Templates (KANTEL_TEMPLATES=experimental): versioned microVM profiles and their snapshot cache. Default off. */
	readonly templates?: boolean;
	/** GitHub Actions runners (KANTEL_GITHUB_RUNNERS=experimental). Default off. */
	readonly githubRunners?: boolean;
	/** Sticky disks (KANTEL_STICKY_DISKS=experimental). Default off. */
	readonly stickyDisks?: boolean;
	/** Expiry of automatic snapshots (KANTEL_SNAPSHOT_EXPIRY=on). Default off. */
	readonly snapshotExpiry?: boolean;
	/** New microVMs only on shared hosts that confine their VMs (KANTEL_REQUIRE_CONFINED_VMS=on). Default off. */
	readonly requireConfinedVms?: boolean;
	/** How long a host may stay disconnected before it is lost (KANTEL_HOST_LOST_AFTER_MINUTES). Default 5 minutes. */
	readonly hostLostAfterMs?: number;
	/**
	 * KANTEL_SECRETS_KEY: 32 bytes, base64, sealing environments' protected values and secret files. Absent, the stack
	 * object's SQLite store refuses them (`not_supported`); the memory store (tests) seals with a key of its own.
	 */
	readonly secretsKey?: string;
	/** Keys that only open what they sealed, while the key is changed (KANTEL_SECRETS_OTHER_KEYS). Default none. */
	readonly otherSecretsKeys?: readonly string[];
	/** Whether webhook secrets and header values are kept sealed (KANTEL_SEAL_STORED_SECRETS). Default `off`. */
	readonly sealStoredSecrets?: SealMode;
	/** Without `wakeAt`, how often everything is checked whether or not it is due. Default never. */
	readonly hostSweepMs?: number;
	/** Image patching (KANTEL_IMAGE_PATCHING=experimental): where the base image index is read. Absent, off. */
	readonly imagePatching?: { readonly indexUrl: string };
	/** Emails an organisation's invites, with a link to join, where the deployment has mail. Absent, none. */
	readonly invites?: InviteMailing;
	/** Per-request handler timing sink. Default `createRequestTimingLogger()`. */
	readonly onRequest?: (timing: RequestTiming) => void;
	/** When the hosting object started, for host link-close uptime logging. */
	readonly startedAt?: number;
	/** How long `alarm()` waits for sweep background work before returning. Default `ALARM_SETTLE_MS`. */
	readonly alarmSettleMs?: number;
}

/**
 * How long `alarm()` waits for background work started by `runDuties()` (sticky disk sweeps, snapshot expiry, egress
 * and idempotency pruning, template reconciliation) before letting the Durable Object go idle again. Keeps short
 * housekeeping from being dropped by eviction without letting a stalled task block the next alarm.
 */
export const ALARM_SETTLE_MS = 10_000;

/**
 * The longest the stack object goes between alarms while a host is connected, or was a moment ago. The alarm is armed for the soonest thing
 * due; this is for what has no time of its own: housekeeping, and trying again what a host refused or failed at. The
 * object is awake then anyway, holding the host's connection. What was due on a host while it was away is done once it
 * is back (`SWEEP_AFTER_CONNECT_MS`).
 */
export const STEADY_CHECK_MS = 60_000;
/**
 * How long after a host connects what was due on it is done (`ComputeService.sweepHost`), with that of every other host
 * that connects meanwhile: the object moving drops them all, and they are all back within seconds.
 */
const SWEEP_AFTER_CONNECT_MS = 2000;

/** What someone outside the deployment's organisation is told: compute here is the stub's memory, not a host of theirs. */
export const COMPUTE_MEMBERS_ONLY =
	"Sandboxes here are for the deployment's own organisation until hosts you add can run them";

/**
 * Who may sign in here (`personSignedIn`, which both gateways share). Someone acting in another organisation (anyone
 * who signed up on the public origin) is refused: the stub backend keeps files and snapshots in this object's memory,
 * which a stranger mustn't be able to fill. Refusing the person refuses every way in, a compute key or a device sign-in
 * included, since only a person can make either. With account hosts on (`accountHosts`) they are let in, never as a
 * super-admin, to add and use hosts of their own: `sharedHosts` (`membersOf`) keeps them, and their keys, off the stub,
 * with account hosts on or off.
 */
function outsideOf(adminOrganisationId: string | undefined, accountHosts: boolean) {
	return (caller: AuthenticatedCaller): boolean => {
		const outside = adminOrganisationId !== undefined && caller.organisationId !== adminOrganisationId;
		if (outside && !accountHosts) throw new KantelError("forbidden", COMPUTE_MEMBERS_ONLY);
		return outside;
	};
}

/** How long `membersOf` reuses an answer: a person who leaves the organisation loses the stub within this. */
export const MEMBERSHIP_CACHE_MS = 5000;

/**
 * Whether a user is a member of the deployment's organisation, who may use the stub: as sign-in has it (the
 * organisation they were created in, or any role there, a project's included), which `getUser` asked as Kantel
 * answers. Anything else, an error included, is no. Answers are reused for `MEMBERSHIP_CACHE_MS`, since every
 * sandbox call on the stub asks.
 */
function membersOf(
	identity: Pick<IdentityDirectory, "getUser">,
	organisationId: string,
	now: () => number,
): (userId: string) => Promise<boolean> {
	const answers = new Map<string, { at: number; member: boolean }>();
	return async (userId) => {
		const cached = answers.get(userId);
		if (cached !== undefined && now() - cached.at < MEMBERSHIP_CACHE_MS) return cached.member;
		const member = await identity.getUser({ ...systemContext("compute"), organisationId }, userId).then(
			() => true,
			() => false,
		);
		if (answers.size >= 1000) answers.clear();
		answers.set(userId, { at: now(), member });
		return member;
	};
}

/** Which account a sandbox is, which never changes: kept, as every request to an exposed port asks. */
function accountsOf(sandboxes: ComputeStore["sandboxes"]): (sandboxId: string) => Promise<string> {
	const known = new Map<string, string>();
	return async (sandboxId) => {
		const kept = known.get(sandboxId);
		if (kept !== undefined) return kept;
		// One with no record any more counts on its own.
		const accountId = (await sandboxes.get(sandboxId))?.accountId;
		if (accountId === undefined) return sandboxId;
		if (known.size >= 1000) known.clear();
		known.set(sandboxId, accountId);
		return accountId;
	};
}

/** The compute API over the stub backend, its records in `sql` (or memory), signed in with `authenticator`. */
export async function createStackCompute(options: StackComputeOptions): Promise<StackCompute> {
	const sql = options.sql === undefined ? undefined : instrumentSqlDriver(options.sql);
	let store: ComputeStore;
	if (sql === undefined) store = createMemoryStore();
	else {
		await migrateComputeStore(sql);
		store = createSqlComputeStore(sql);
	}
	const now = options.now ?? Date.now;
	const portsDomain = options.portsDomain ?? HOSTED_PORTS_DOMAIN;
	const stub = revivingStub(createStubBackend({ sandboxDomain: portsDomain }), store.sandboxes);
	const accountOf = accountsOf(store.sandboxes);
	const own =
		options.accountHosts === undefined
			? undefined
			: await accountHostsSide(
					{
						...options.accountHosts,
						portsDomain,
						...(options.fetch === undefined ? {} : { fetch: options.fetch }),
						...(options.startedAt === undefined ? {} : { startedAt: options.startedAt }),
					},
					sql,
					now,
					accountOf,
				);
	const deploymentOrganisation = options.adminOrganisationId;
	// The deployment's admins, whichever organisation a call names: a person in their own space too isn't a super-admin
	// there, but still may not delete the account the deployment's administration rests on.
	const roleOf = options.identity.roleOf?.bind(options.identity);
	const deploymentAdmin =
		deploymentOrganisation === undefined || roleOf === undefined
			? undefined
			: async (userId: string) =>
					(await roleOf(systemContext("compute"), { kind: "human", userId }, deploymentOrganisation)) === "admin";
	// One cached read of the index for the API and the hosts' welcome alike; the object keeps it between requests.
	const baseImages =
		options.imagePatching === undefined
			? undefined
			: baseImageIndexReader({
					url: options.imagePatching.indexUrl,
					...(options.fetch === undefined ? {} : { fetch: options.fetch }),
					now,
				});
	const api = createComputeApi({
		store,
		backend:
			own === undefined
				? stub
				: createRoutedBackend({
						primary: own.backend,
						fallback: stub,
						holds: async (sandboxId) => (await own.service.sandboxes.placement(sandboxId)) !== undefined,
						// The stub's are those it placed. One no host holds and the stub never placed (its create on an account's
						// host failed) isn't revived on the stub: it is made again where its create would put it, and its delete
						// goes to the account's hosts, which settle it by the host its record names.
						fallbackHolds: async (sandboxId) => (await store.sandboxes.get(sandboxId))?.hostId === STUB_HOST_ID,
						holdsSnapshot: isHostSnapshotRef,
					}),
		authenticatePerson: (request) =>
			personSignedIn(request, {
				authenticator: options.authenticator,
				identity: options.identity,
				outside: outsideOf(options.adminOrganisationId, own !== undefined),
				sessionOf: async (bearer) => (isSessionToken(bearer) ? hashSessionToken(bearer) : undefined),
				onUnavailable: (error) => console.error("kantel: sign-in couldn't be checked", error),
			}),
		...(options.sessionLive === undefined ? {} : { sessionLive: options.sessionLive }),
		...(options.deletePerson === undefined ? {} : { deletePerson: options.deletePerson }),
		// Explicit duty mode: when a Durable Object alarm (`wakeAt`) is wired, every duty wakes on the alarm alone and no
		// periodic polling timer is started; without `wakeAt` (e.g. local in-process tests), an in-process timer runs duties
		// when due (with optional `hostSweepMs` as its reconcile interval).
		duties:
			options.wakeAt !== undefined
				? { mode: "alarm", wakeAt: options.wakeAt }
				: { mode: "timer", ...(options.hostSweepMs === undefined ? {} : { reconcileMs: options.hostSweepMs }) },
		...(deploymentAdmin === undefined ? {} : { deploymentAdmin }),
		// The stub is its members', account hosts on or off: with them on, people outside get in for hosts of their own,
		// and a key one of them made then must stay off the stub once they are off.
		...(deploymentOrganisation === undefined
			? {}
			: { sharedHosts: membersOf(options.identity, deploymentOrganisation, now) }),
		mode: "hosted",
		// Sandboxes' addresses and ports are under the ports domain (kantel.run), never the console's own name: the console
		// names them from this, not from the page it is served on.
		sandboxDomain: portsDomain,
		now,
		...(options.fetch === undefined ? {} : { fetch: options.fetch }),
		// Join commands name the address hosts dial, as tunnel URLs do, not the caller's origin.
		...(own === undefined ? {} : { accountHosts: true, publicUrl: own.publicUrl }),
		...(baseImages === undefined ? {} : { baseImages }),
		...(options.invites === undefined ? {} : { invites: options.invites }),
		...(options.templates === true ? { templates: true } : {}),
		// The broker's passes run on the stack object's alarm (`runDuties`), and in each sweep.
		...(options.githubRunners === true
			? { githubRunners: { log: (message: string) => console.log(`kantel: ${message}`) } }
			: {}),
		...(options.stickyDisks === true ? { stickyDisks: true } : {}),
		...(options.snapshotExpiry === true ? { snapshotExpiry: true } : {}),
		...(options.requireConfinedVms === true ? { requireConfinedVms: true } : {}),
		...(options.hostLostAfterMs === undefined ? {} : { hostLostAfterMs: options.hostLostAfterMs }),
		...(options.secretsKey === undefined ? {} : { secretsKey: options.secretsKey }),
		...(options.otherSecretsKeys === undefined ? {} : { otherSecretsKeys: options.otherSecretsKeys }),
		onRequest: options.onRequest ?? createRequestTimingLogger(),
		...(options.sealStoredSecrets === undefined ? {} : { sealStoredSecrets: options.sealStoredSecrets }),
	});
	// The operator's advice goes to the log, never to a user: they are told only that the deployment doesn't support it.
	if (options.secretsKey === undefined && store.persistent === true) {
		console.warn(secretsKeyMissing("Set it as a Worker secret: wrangler secret put KANTEL_SECRETS_KEY"));
	}
	if (own !== undefined) {
		const missing = await store.listMicrovmsMissingPorts();
		if (missing.length > 0) {
			const missingSet = new Set(missing);
			const toGrant = (await own.microvms()).filter((id) => missingSet.has(id));
			if (toGrant.length > 0) await grantPorts(store, toGrant);
		}
	}
	own?.service.useJoinTokens(joinTokenSpender(store));
	// Hosts fetch their sandboxes' protected values over their link, for their egress proxies to swap in, and report what
	// those proxies did: as the self-hosted gateway's hosts do. Without a secrets key no environment holds a protected
	// value, so a host asking is answered that there are none.
	own?.service.useCompute({
		secrets: (hostId, sandboxId) => api.service.protectedTable(hostId, sandboxId),
		env: (hostId, sandboxId) => api.service.sandboxEnv(hostId, sandboxId),
		signing: (hostId, sandboxId) => api.service.signingKey(hostId, sandboxId),
		recordEgress: (hostId, records) => api.service.recordEgress(hostId, records),
		recordSigning: (hostId, records) => api.service.recordSigning(hostId, records),
		// Relayed streams (SSH, the desktop and browser, hosted ports) are uses of their sandbox, for its idle stop.
		activity: (sandboxId) => api.service.noteActivity(sandboxId),
		// Whether a running microVM's guest agent answers, so one that doesn't refuses its calls rather than hanging them.
		reportHealth: (hostId, sandboxId, health, reason, healthAt) =>
			api.service.reportHealth(hostId, sandboxId, health, reason, healthAt),
		// A microVM its host ended (its memory guard, an OOM kill, a crash) is in error, not left running.
		reportExit: (...report) => api.service.reportExit(...report),
		hostConnection: (hostId, connected) => {
			if (connected) {
				connectedHosts.add(hostId);
				sweepReturned(hostId);
				// It logs its own failure, and the next connection or write arms it again.
				void Promise.resolve(options.wakeAt?.(now() + STEADY_CHECK_MS)).catch(() => undefined);
			} else {
				connectedHosts.delete(hostId);
				lastWentAt = now();
			}
			return api.service.reportHostConnection(hostId, connected);
		},
		sandboxLost: (...report) => api.service.reportSandboxLost(...report),
		// Which pools' hosts peer in their pool's mesh.
		poolSync: (poolId) => api.service.poolSync(poolId),
		poolPlacements: (poolIds) => api.service.poolPlacements(poolIds),
		// Which hosts hold which disk versions, from their reports, and where a host fetches one from, with a grant.
		recordHoldings: (hostId, at, holdings) => api.service.recordHoldings(hostId, at, holdings),
		locateDisk: (hostId, params) => api.service.locateDisk(hostId, params),
		// A move's export, whose holder the registry knows: a grant for its target.
		grantFetch: (grant) => api.service.grantFetch(grant),
		grantKeys: () => api.service.grantKeys(),
		recordUsage: (hostId, usage) => {
			if (usage.sandboxes.length > 0) timers.touchUsage();
			return api.service.recordUsage(hostId, usage);
		},
		// Snapshot sizes always; the images and bases only with image patching on.
		...hostSnapshotLinks(api.service, baseImages),
	});
	own?.bind(
		(grantee, sandboxId) => api.service.stillAllowed(grantee, sandboxId),
		(sandboxId) => api.service.portNotRunning(sandboxId),
	);
	// Events are sent as they are queued, and retries on the alarm (or duty timer): nothing polls for them.
	api.dispatcher.start();
	const timers = whileBusy(api, now);
	/** Hosts connected now, and when the last of them to go did. */
	const connectedHosts = new Set<string>();
	let lastWentAt = Number.NEGATIVE_INFINITY;
	/** Hosts that connected since the last pass over those that did, and that pass once it is due or under way. */
	const returned = new Set<string>();
	let afterConnect: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	const sweepReturned = (hostId: string) => {
		returned.add(hostId);
		if (afterConnect !== undefined || closed) return;
		afterConnect = setTimeout(async () => {
			// One host at a time: each reads its own sandboxes alone. One connecting meanwhile is done in this pass too.
			for (const id of returned) {
				if (closed) return;
				returned.delete(id);
				await api.service.sweepHost(id).catch(() => undefined);
			}
			afterConnect = undefined;
		}, SWEEP_AFTER_CONNECT_MS);
	};
	const records = options.sql === undefined ? "memory" : "the stack object's SQLite";
	return {
		api,
		binding: `${records}, stub backend${own === undefined ? "" : " and account hosts"} (experimental)`,
		...(own === undefined ? {} : { hosts: own.hosts }),
		isPortName: (hostname) => isPortName(hostname, portsDomain),
		servePort: own?.servePort ?? createPortServing(undefined, accountOf),
		async fetch(request) {
			const answer = await api.fetch(request);
			if (answer !== undefined) timers.touch();
			return answer;
		},
		async alarm() {
			const next = await api.service.runDuties({ settleMs: options.alarmSettleMs ?? ALARM_SETTLE_MS });
			// For a moment after one goes it is still counted as here (`reconnectWaitMs`), so when it would be lost isn't in
			// `next` yet.
			if (connectedHosts.size === 0 && now() - lastWentAt >= 2 * STEADY_CHECK_MS) return next;
			return Math.min(next ?? Number.POSITIVE_INFINITY, now() + STEADY_CHECK_MS);
		},
		waitingSummaries: () => api.service.waitingSummaries(),
		async close() {
			timers.stop();
			closed = true;
			if (afterConnect !== undefined) clearTimeout(afterConnect);
			own?.access.stop();
			own?.service.close();
			await api.close();
		},
	};
}

/**
 * Account hosts' host side: the registry (in `sql`, else memory), the backend over it, and what hosts and tunnel
 * clients reach: every tunnel the backend issues tickets for (SSH, desktops, a browser's CDP), with the self-hosted
 * gateway's ticket and access checks, and exposed ports on `portsDomain`'s names, pages (`servePort`) and WebSockets.
 */
async function accountHostsSide(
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
	servePort: StackCompute["servePort"];
	bind(
		stillAllowed: (grantee: string | undefined, sandboxId: string) => Promise<boolean>,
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
	const service = createHostsService({
		store: hostStore,
		publicUrl: config.publicUrl,
		clock: { now },
		...(releases === undefined ? {} : { releases }),
		onHostCall: recordHostWait,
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
	let stopped: ((sandboxId: string) => Promise<string | undefined>) | undefined;
	// Its timer runs only while a session is held, so it never keeps the object awake on its own.
	const access = createRelayAccess({
		stillAllowed: (grantee, sandboxId) => check?.(grantee, sandboxId) ?? Promise.resolve(false),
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
		// A stopped sandbox's port says so, and how it is resumed.
		notRunning: (sandboxId) => stopped?.(sandboxId) ?? Promise.resolve(undefined),
		now,
	});
	const backend = createHostBackend({ hosts: service, publicUrl: config.publicUrl, tickets, ports, now });
	// A desktop's page and Selkies' files (`openDesktop`'s URL), for a live desktop ticket whose holder still has access.
	const desktops = createDesktopRoutes({
		tickets,
		allowed: (grant) => access.allowed(grant.grantee, grant.sandboxId),
		openPort: (sandboxId, port, sink) => service.sandboxes.openPort(sandboxId, port, sink),
		now,
	});
	const refused = (code: number, reason: string): SocketRefusal => ({ refused: { code, reason } });
	const relays = createRelays({
		openPort: (sandboxId, port, sink) => service.sandboxes.openPort(sandboxId, port, sink),
		access,
	});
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
	const unknownHost = refused(HOST_CLOSE_REVOKED, "The host credential is unknown or revoked");
	/** Where a raw tunnel's ticket goes, while its holder may still open the sandbox. */
	const tunnelTarget = async (ticket: string): Promise<TunnelTarget | SocketRefusal> => {
		const grant = await tickets.verify(ticket, now());
		// A desktop's ticket opens only the desktop's route, which isn't served here.
		if (grant === undefined || grant.desktop !== undefined) {
			return refused(HOST_CLOSE_REVOKED, "The tunnel URL is wrong or has expired");
		}
		if (!(await access.allowed(grant.grantee, grant.sandboxId))) {
			return refused(RELAY_CLOSE_REVOKED, RELAY_REVOKED_REASON);
		}
		const { sandboxId, port, grantee } = grant;
		return { sandboxId, port, ...(grantee === undefined ? {} : { grantee }) };
	};
	/** Whether a WebSocket upgrade may go to a sandbox's port: `StackHosts.socketTarget`, less what the request says. */
	const socketGrant = async (request: Request): Promise<SocketGrant | SocketRefusal | undefined> => {
		const url = new URL(request.url);
		if (isPortName(url.hostname, config.portsDomain)) {
			// An exposed port's name (a dev server's hot reload, an app's own WebSocket): only with its token, as its
			// pages, and its cookie only from the port's own pages or the same sandbox's (by Origin).
			const origin = request.headers.get("origin");
			const cookie = request.headers.get("cookie");
			const port = await ports.upgrade(
				request.headers.get("host") ?? url.host,
				`${url.pathname}${url.search}`,
				cookie ?? undefined,
				{ origin: origin ?? undefined },
			);
			if (port === undefined) return refused(refusalCode(404), "No sandbox port is exposed here");
			if (!port.ok) return refused(refusalCode(port.status), port.reason);
			return {
				sandboxId: port.sandboxId,
				accountId: await accountOf(port.sandboxId),
				port: port.port,
				kind: `port ${port.port}`,
				...(port.grantee === undefined ? {} : { grantee: port.grantee }),
				exposure: port.exposure,
			};
		}
		if (url.pathname.startsWith(`${HOSTS_DESKTOP_PATH}/`)) {
			const target = await desktops.socket(`${url.pathname}${url.search}`);
			// Refused too when the ticket's holder has lost access.
			if (target === undefined || target === "refused") {
				return refused(HOST_CLOSE_REVOKED, "The desktop URL is wrong or has expired");
			}
			return {
				sandboxId: target.sandboxId,
				accountId: await accountOf(target.sandboxId),
				port: target.port,
				...(target.grant.desktop === "view" ? { viewOnly: true } : {}),
				kind: target.surface,
				...(target.grant.grantee === undefined ? {} : { grantee: target.grant.grantee }),
			};
		}
		const tunnel = TUNNEL_PATH.exec(url.pathname);
		// A raw tunnel (no path) is `tunnel`'s.
		if (tunnel?.[1] === undefined || tunnel[2] === undefined) return undefined;
		const grant = await tunnelTarget(tunnel[1]);
		if ("refused" in grant) return grant;
		return {
			sandboxId: grant.sandboxId,
			accountId: await accountOf(grant.sandboxId),
			port: grant.port,
			kind: sessionKind(grant.port, tunnel[2]),
			...(grant.grantee === undefined ? {} : { grantee: grant.grantee }),
		};
	};
	const socketTarget: StackHosts["socketTarget"] = async (request) => {
		const grant = await socketGrant(request);
		return grant === undefined || "refused" in grant ? grant : socketTargetOf(grant, request);
	};
	const hostObjects = (links: HeldHosts): HostObjects => {
		/** The host of a sandbox, if an object has its link, or is to once the host is back from a moment ago. */
		const objectOf = async (sandboxId: string): Promise<string | undefined> => {
			const hostId = (await service.sandboxes.placement(sandboxId))?.hostId;
			if (hostId === undefined || links.held(hostId)) return hostId;
			if (!inObject(hostId) || service.hub.connected(hostId)) return undefined;
			const host = await hostStore.getHost(hostId);
			return host !== undefined && service.hub.expected(hostId, host) ? hostId : undefined;
		};
		return {
			async wayTo(request) {
				const url = new URL(request.url);
				const portName = isPortName(url.hostname, config.portsDomain);
				if (!isWebSocket(request)) {
					const passage = portName ? await ports.admit(request) : undefined;
					if (passage === undefined || passage instanceof Response) return passage;
					const hostId = await objectOf(passage.sandboxId);
					if (hostId === undefined) return pages(request, passage);
					return { hostId, to: "page", passage, accountId: await accountOf(passage.sandboxId) };
				}
				if (url.pathname === HOSTS_CONNECT_PATH && !portName) {
					const host = await hostOf(hostCredential(request));
					if (host === undefined) return unknownHost;
					return inObject(host.id) ? { hostId: host.id, to: "connect" } : undefined;
				}
				const ticket = portName ? undefined : tunnelTicket(url.pathname);
				if (ticket !== undefined) {
					const target = await tunnelTarget(ticket);
					if ("refused" in target) return target;
					const hostId = await objectOf(target.sandboxId);
					return hostId === undefined ? undefined : { hostId, to: "tunnel", target };
				}
				const target = await socketGrant(request);
				if (target === undefined || "refused" in target) return target;
				const hostId = await objectOf(target.sandboxId);
				return hostId === undefined ? undefined : { hostId, to: "socket", target };
			},
			attach(hostId, hello, link) {
				// Turned off for it since it dialled: the object closes its link, and it dials the stack.
				if (!inObject(hostId)) return Promise.resolve({ refused: "The host's link is the stack's to hold" });
				return links.attach(hostId, hello, link);
			},
			stillOpen: (questions) => {
				// Ask once per distinct grantee/sandbox or port exposure in one round.
				const asked = new Map<string, Promise<boolean>>();
				const once = (key: string, ask: () => Promise<boolean>): Promise<boolean> => {
					let answer = asked.get(key);
					if (answer === undefined) {
						answer = ask();
						asked.set(key, answer);
					}
					return answer;
				};
				return Promise.all(
					questions.map((each) =>
						"exposure" in each
							? once(`port\n${each.exposure.label}\n${each.exposure.tokenHash ?? ""}`, () =>
									ports.stillExposed(each.exposure),
								)
							: once(
									`access\n${each.sandboxId}\n${each.grantee === undefined ? "u" : `g:${each.grantee}`}`,
									() => check?.(each.grantee, each.sandboxId) ?? Promise.resolve(false),
								),
					),
				);
			},
			notRunning: (sandboxId) => stopped?.(sandboxId) ?? Promise.resolve(undefined),
		};
	};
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
		bind(stillAllowed, notRunning) {
			check = stillAllowed;
			stopped = notRunning;
		},
		async microvms() {
			const placed = await Promise.all((await hostStore.listHosts()).map((host) => hostStore.placementsOn(host.id)));
			return placed.flat().flatMap((placement) => (placement.tier === "microvm" ? [placement.sandboxId] : []));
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
			socketTarget,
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
				const target = await tunnelTarget(ticket);
				if (!("refused" in target)) return relays.tunnel(target, client);
				client.close(target.refused.code, target.refused.reason);
				return undefined;
			},
			...(heldHosts === undefined ? {} : { objects: hostObjects(heldHosts) }),
		},
	};
}

/** What a relayed WebSocket's session is, for the access log, as self-hosted names it. */
function sessionKind(port: number, path: string | undefined): string {
	if (port === SSH_PORT) return "ssh";
	if (port === BROWSER_PORT) return "cdp";
	return path === undefined ? `tunnel ${port}` : `port ${port}`;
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

/**
 * Gives the account-host microVMs `sandboxIds` the `ports` capability. A placement's capabilities are written once,
 * when it boots, and before exposed ports were served here a microVM's were written without ports: its API record then
 * refuses `exposePort` until the machine is booted again. Called on every start with the registry's microVM placements,
 * before the API answers anything; a record that has it already, or isn't a live microVM, is left as it is, and nothing
 * else about any record changes.
 */
export async function grantPorts(store: ComputeStore, sandboxIds: readonly string[]): Promise<void> {
	if (sandboxIds.length === 0) return;
	const missing = new Set(await store.listMicrovmsMissingPorts());
	for (const sandboxId of sandboxIds) {
		if (!missing.has(sandboxId)) continue;
		await store.sandboxes.update(sandboxId, (current) =>
			current.type !== "microvm" || current.state === "deleted" || current.capabilities.ports
				? undefined
				: { ...current, capabilities: { ...current.capabilities, ports: true } },
		);
	}
}

/** A registration is a token, a name, labels and facts: a few kilobytes. */
export const HOST_REGISTER_BODY_LIMIT = 64 * 1024;

/** The most of a release check's body read: it carries nothing the control plane uses. */
export const HOST_RELEASE_CHECK_BODY_LIMIT = 4 * 1024;

/** `GET /v1/hosts/images/{file}`: Kantel's published images, as a self-hosted gateway serves them by default. */
function hostImage(request: Request, path: string): Response {
	const name = path.slice(HOSTS_IMAGES_PATH.length + 1);
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return new Response("Not found", { status: 404 });
	if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
	return new Response(null, { status: 302, headers: { location: `${DEFAULT_HOST_IMAGES}/${name}` } });
}

/**
 * Runs the telemetry exporter's timer from a request or host usage tick until `IDLE_MS` after the last one, then
 * flushes what telemetry is queued so it never keeps the Durable Object awake on its own.
 */
export function whileBusy(
	api: Pick<ComputeApi, "exporter">,
	now: () => number,
): { touch(): void; touchUsage(): void; stop(): void } {
	let lastRequest = Number.NEGATIVE_INFINITY;
	let lastUsage = Number.NEGATIVE_INFINITY;
	let check: ReturnType<typeof setTimeout> | undefined;
	const idle = (since: number) => now() - since >= IDLE_MS;
	const stop = () => {
		if (check === undefined) return;
		clearTimeout(check);
		check = undefined;
		api.exporter.stop();
	};
	const watch = () => {
		check = setTimeout(() => {
			if (!idle(lastRequest) || !idle(lastUsage)) return watch();
			stop();
			api.exporter.flush().catch(() => undefined);
		}, IDLE_MS / 5);
	};
	const running = () => {
		api.exporter.start(TELEMETRY_INTERVAL_MS);
		if (check === undefined) watch();
	};
	return {
		touch() {
			lastRequest = now();
			running();
		},
		touchUsage() {
			lastUsage = now();
			running();
		},
		stop,
	};
}

/**
 * An account's host's snapshot reference is `{hostId}/{snapshotId}`, or a saved snapshot's ID alone
 * (`isSavedSnapshotRef`); the stub's are `ref_…`.
 */
export const isHostSnapshotRef = (ref: string): boolean =>
	(ref.startsWith("host_") && ref.includes("/")) || isSavedSnapshotRef(ref);

const lost = (error: unknown, prefix: string): error is KantelError =>
	isKantelError(error) && error.code === "not_found" && error.message.startsWith(prefix);
/** The stub's refusal for a sandbox it has no machine for (`stub-backend.ts`). */
const NO_MACHINE = "The stub has no machine for ";
/** The stub's refusal for a snapshot it doesn't hold. */
const NO_SNAPSHOT = "The stub has no snapshot ";

/**
 * The stub, for a stub whose memory can go while the records stay. A call for a sandbox it has no machine for gives that
 * sandbox a fresh machine (an empty disk, or its template's setup run on one, its type, size and environment from the
 * record) and is made again; a boot
 * from a snapshot it no longer holds boots from an empty disk. Anything else, and a sandbox the records don't have,
 * fails as the stub does.
 */
export function revivingStub(stub: SandboxBackend, sandboxes: Collection<StoredSandbox>): SandboxBackend {
	/**
	 * A sandbox or snapshot an account's host holds is never the stub's to revive: with account hosts off (or its host's
	 * placement gone) it's refused, so its disk and its host stay as they are for when the host is back.
	 */
	const onHost = () =>
		new KantelError("unavailable", "It is on one of an account's own hosts, which this deployment can't reach now");
	const hostBacked = async (sandboxId: string) => {
		const hostId = (await sandboxes.get(sandboxId))?.hostId;
		return hostId !== undefined && hostId !== STUB_HOST_ID;
	};
	const refuseHostSnapshot = (ref: string | undefined) => {
		if (ref !== undefined && isHostSnapshotRef(ref)) throw onHost();
	};
	/**
	 * Revivals under way, by sandbox: every call that finds the sandbox's machine gone while one runs waits for it, so a
	 * sandbox has one creation attempt at a time and no later one replaces a machine already answered. It goes once that
	 * attempt ends, made or failed, so a failed one (its template's setup, say) can be tried again.
	 */
	const reviving = new Map<string, Promise<void>>();
	const revive = (sandboxId: string, cause: KantelError): Promise<void> => {
		const under = reviving.get(sandboxId);
		if (under !== undefined) return under;
		const attempt = reviveOnce(sandboxId, cause).finally(() => {
			if (reviving.get(sandboxId) === attempt) reviving.delete(sandboxId);
		});
		reviving.set(sandboxId, attempt);
		return attempt;
	};
	const reviveOnce = async (sandboxId: string, cause: KantelError): Promise<void> => {
		const record = await sandboxes.get(sandboxId);
		if (record === undefined || record.state === "deleted") throw cause;
		if (record.hostId !== undefined && record.hostId !== STUB_HOST_ID) throw onHost();
		// Its custom image's holders are the service's to place by; here there's only the stub.
		const template =
			record.templateBoot === undefined ? undefined : (({ holders: _holders, ...boot }) => boot)(record.templateBoot);
		const made = stub.create({
			sandboxId,
			accountId: record.accountId,
			type: record.type,
			subdomain: record.subdomain,
			...(record.size === undefined ? {} : { size: record.size }),
			// What it asked for, so it revives as the shape it was made.
			...(record.shape === undefined ? {} : { shape: record.shape }),
			...(record.image === undefined ? {} : { image: record.image }),
			// One made from a template is made again from the base and setup its create resolved, booted fresh, as `bootAgain`
			// makes it: what its template is now, or whether it still is, doesn't matter.
			...(template === undefined ? {} : { template }),
			env: record.env,
			eligibleHosts: [STUB_HOST_ID],
		});
		// Another call revived it first.
		await made.catch((error: unknown) => {
			if (!isKantelError(error) || error.code !== "conflict") throw error;
		});
	};
	const onMachine = async <T>(sandboxId: string, call: () => Promise<T>): Promise<T> => {
		try {
			return await call();
		} catch (error) {
			if (!lost(error, NO_MACHINE)) throw error;
			await revive(sandboxId, error);
			return call();
		}
	};
	/** `call` with `options`, or without its snapshot when the stub no longer holds it. */
	const fromAny = async <O extends { readonly fromSnapshot?: string }, T>(
		options: O,
		call: (options: O) => Promise<T>,
	): Promise<T> => {
		refuseHostSnapshot(options.fromSnapshot);
		try {
			return await call(options);
		} catch (error) {
			if (!lost(error, NO_SNAPSHOT) || options.fromSnapshot === undefined) throw error;
			const { fromSnapshot: _gone, ...rest } = options;
			return call(rest as O);
		}
	};
	return {
		...stub,
		create: (spec) => fromAny(spec, (given) => stub.create(given)),
		start: (id, options) => onMachine(id, () => fromAny(options, (given) => stub.start(id, given))),
		stop: (id, options) => onMachine(id, () => stub.stop(id, options)),
		resume: (id, options) => onMachine(id, () => fromAny(options, (given) => stub.resume(id, given))),
		recover: (id, options) => onMachine(id, () => fromAny(options, (given) => stub.recover(id, given))),
		fork: async (source, targets) => {
			refuseHostSnapshot(source.snapshot);
			return source.snapshot === undefined
				? onMachine(source.sandboxId, () => stub.fork(source, targets))
				: stub.fork(source, targets);
		},
		async destroy(id) {
			// The stub would answer that it has nothing to delete, and the host's machine would be left running. With account
			// hosts on, the routed backend sends a host's sandbox's destroy to the hosts, placed or not; this is with them off.
			if (await hostBacked(id)) throw onHost();
			return stub.destroy(id);
		},
		listSnapshotFiles: async (ref, path) => {
			refuseHostSnapshot(ref);
			return stub.listSnapshotFiles(ref, path);
		},
		readSnapshotFile: async (ref, path) => {
			refuseHostSnapshot(ref);
			return stub.readSnapshotFile(ref, path);
		},
		deleteSnapshot: async (ref) => {
			refuseHostSnapshot(ref);
			return stub.deleteSnapshot(ref);
		},
		keepSnapshot: async (ref) => {
			refuseHostSnapshot(ref);
			return stub.keepSnapshot?.(ref);
		},
		exec: (id, request) => onMachine(id, () => stub.exec(id, request)),
		readFile: (id, path, range) => onMachine(id, () => stub.readFile(id, path, range)),
		writeFile: (id, path, content, mode) => onMachine(id, () => stub.writeFile(id, path, content, mode)),
		deleteFile: (id, path) => onMachine(id, () => stub.deleteFile(id, path)),
		listFiles: (id, path) => onMachine(id, () => stub.listFiles(id, path)),
		takeSnapshot: (id, options) => onMachine(id, () => stub.takeSnapshot(id, options)),
		exposePort: (id, port, options) => onMachine(id, () => stub.exposePort(id, port, options)),
		openSsh: (id, options) => onMachine(id, () => stub.openSsh(id, options)),
		openDesktop: (id, options) => onMachine(id, () => stub.openDesktop(id, options)),
		openBrowser: (id, options) => onMachine(id, () => stub.openBrowser(id, options)),
		usage: (id) => onMachine(id, () => stub.usage(id)),
	};
}
