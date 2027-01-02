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
	type ComputeApi,
	type ComputeStore,
	createGatewayApi,
	createMemoryStore,
	createRoutedBackend,
	type GatewaySettings,
	instrumentSqlDriver,
	joinTokenSpender,
	personSignedIn,
	secretsKeyMissing,
	type WaitingSummaries,
} from "@kantel/compute";
import { createSqlComputeStore, migrateComputeStore } from "@kantel/compute/sql";
import { createStubBackend, STUB_HOST_ID } from "@kantel/compute/stub";
import { type Authenticator, type IdentityDirectory, systemContext } from "@kantel/contracts";
import { hostOfPlacement } from "@kantel/hosts/backend";
import { joinCompute } from "@kantel/hosts/join-compute";
import { hashSessionToken, isSessionToken } from "@kantel/identity/otp";
import type { SqlDriver } from "@kantel/sql";
import { accountHostsSide, type StackHosts } from "./account-hosts.ts";
import { HOSTED_PORTS_DOMAIN, isPortName } from "./config.ts";
import { whileBusy } from "./exporting.ts";
import { membersOf, outsideOf } from "./members.ts";
import { createPortServing } from "./port-serving.ts";
import { isHostSnapshotRef, revivingStub } from "./reviving-stub.ts";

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

export interface StackComputeOptions extends GatewaySettings {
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
	/** Wakes the stack object for what falls due (`ComputeServiceOptions.wakeAt`): its alarm. */
	readonly wakeAt?: (at: number) => Promise<void> | void;
	/** Where the records are: the stack object's SQLite. Absent, in memory (tests). */
	readonly sql?: SqlDriver;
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
	/** Without `wakeAt`, how often everything is checked whether or not it is due. Default never. */
	readonly hostSweepMs?: number;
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
export const SWEEP_AFTER_CONNECT_MS = 2000;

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
	const settings = { ...options, now };
	/**
	 * When `runDuties()` is next due in this object, undefined until a pass of it has ended (as after a reset). While one
	 * runs, it is the soonest of what was asked for meanwhile, which that pass may have gone by already.
	 */
	let dutiesDueAt: number | undefined;
	const dutiesBy = (at: number) => {
		if (dutiesDueAt !== undefined && at < dutiesDueAt) dutiesDueAt = at;
	};
	const dutyWakeAt =
		options.wakeAt === undefined
			? undefined
			: (at: number) => {
					dutiesBy(at);
					return options.wakeAt!(at);
				};
	const { api, baseImages } = createGatewayApi(settings, {
		store,
		backend:
			own === undefined
				? stub
				: createRoutedBackend({
						primary: own.backend,
						fallback: stub,
						hostOf: async (sandboxId) => hostOfPlacement(await own.service.sandboxes.placement(sandboxId)),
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
		// Explicit duty mode: when a Durable Object alarm (`wakeAt`) is wired, every duty wakes on the alarm alone and no
		// periodic polling timer is started; without `wakeAt` (e.g. local in-process tests), an in-process timer runs duties
		// when due (with optional `hostSweepMs` as its reconcile interval).
		duties:
			dutyWakeAt !== undefined
				? { mode: "alarm", wakeAt: dutyWakeAt }
				: { mode: "timer", ...(options.hostSweepMs === undefined ? {} : { reconcileMs: options.hostSweepMs }) },
		deploymentAdmin,
		// The stub is its members', account hosts on or off: with them on, people outside get in for hosts of their own,
		// and a key one of them made then must stay off the stub once they are off.
		sharedHosts:
			deploymentOrganisation === undefined ? undefined : membersOf(options.identity, deploymentOrganisation, now),
		mode: "hosted",
		// Sandboxes' addresses and ports are under the ports domain (kantel.run), never the console's own name: the console
		// names them from this, not from the page it is served on.
		sandboxDomain: portsDomain,
		// Join commands name the address hosts dial, as tunnel URLs do, not the caller's origin.
		accountHosts: own !== undefined,
		publicUrl: own?.publicUrl,
		hostJoinCommand: undefined,
		// The guard over `fetch`: a Worker can't choose the address it dials.
		outbound: undefined,
		// No bundles are kept here, and one object answers every request, so there is no other to hear changes from.
		mounts: undefined,
		liveRelay: undefined,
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
			if (toGrant.length > 0) await grantPorts(store, toGrant, missingSet);
		}
	}
	own?.service.useJoinTokens(joinTokenSpender(store));
	if (own !== undefined) {
		joinCompute(own.service, api.service, {
			baseImages,
			attributionKey: undefined,
			onConnection(hostId, connected) {
				if (!connected) {
					connectedHosts.delete(hostId);
					returned.delete(hostId);
					if (returned.size === 0) returnedAt = undefined;
					lastWentAt = now();
					return;
				}
				connectedHosts.add(hostId);
				// With no host here, the last pass may have asked for none, or for one far off.
				dutiesBy(now() + STEADY_CHECK_MS);
				sweepReturned(hostId);
			},
			// The readings are exported while they come, with no request coming either.
			onUsage: () => timers.touchUsage(),
		});
	}
	own?.bind(
		(grantee, sandboxId) => api.service.stillAllowed(grantee, sandboxId),
		(...asked) => api.service.portListed(...asked),
		(sandboxId) => api.service.portNotRunning(sandboxId),
	);
	// Events are sent as they are queued, and retries on the alarm (or duty timer): nothing polls for them.
	api.dispatcher.start();
	const timers = whileBusy(api, now);
	/** Hosts connected now, and when the last of them to go did. */
	const connectedHosts = new Set<string>();
	let lastWentAt = Number.NEGATIVE_INFINITY;
	/** Hosts that connected since the last pass over those that did, and when that pass is due. */
	const returned = new Set<string>();
	let returnedAt: number | undefined;
	let afterConnect: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	const drainReturned = async () => {
		// One host at a time: each reads its own sandboxes alone. One connecting meanwhile is done in this pass too.
		for (const id of returned) {
			if (closed) return;
			returned.delete(id);
			await api.service.sweepHost(id).catch(() => undefined);
		}
	};
	const sweepReturned = (hostId: string) => {
		returned.add(hostId);
		if (closed) return;
		if (options.wakeAt !== undefined) {
			// Persist the 2 s wake on the Durable Object alarm so an eviction or deploy within the window does not
			// drop it to the 60 s steady check.
			if (returnedAt === undefined) {
				returnedAt = now() + SWEEP_AFTER_CONNECT_MS;
				void Promise.resolve(options.wakeAt(returnedAt)).catch(() => undefined);
			}
			return;
		}
		if (afterConnect !== undefined) return;
		afterConnect = setTimeout(async () => {
			await drainReturned();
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
			let sweptReturned = false;
			if (returnedAt !== undefined && now() >= returnedAt) {
				returnedAt = undefined;
				sweptReturned = true;
				await drainReturned();
			}
			// If this alarm woke solely for returning hosts while `runDuties()` is already known not to be due yet,
			// avoid a full-deployment sweep and re-arm for the next duty or steady check.
			if (sweptReturned && dutiesDueAt !== undefined && now() < dutiesDueAt) {
				const next = Math.min(dutiesDueAt, returnedAt ?? Number.POSITIVE_INFINITY);
				return Number.isFinite(next) ? next : undefined;
			}
			dutiesDueAt = Number.POSITIVE_INFINITY;
			let next: number | undefined;
			try {
				next = await api.service.runDuties({ settleMs: options.alarmSettleMs ?? ALARM_SETTLE_MS });
			} catch (error) {
				dutiesDueAt = undefined;
				throw error;
			}
			// For a moment after one goes it is still counted as here (`reconnectWaitMs`), so when it would be lost isn't in
			// `next` yet.
			const steady =
				connectedHosts.size === 0 && now() - lastWentAt >= 2 * STEADY_CHECK_MS
					? Number.POSITIVE_INFINITY
					: now() + STEADY_CHECK_MS;
			dutiesBy(Math.min(next ?? Number.POSITIVE_INFINITY, steady));
			const soonest = Math.min(dutiesDueAt, returnedAt ?? Number.POSITIVE_INFINITY);
			return Number.isFinite(soonest) ? soonest : undefined;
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
 * Gives the account-host microVMs `sandboxIds` the `ports` capability. A placement's capabilities are written once,
 * when it boots, and before exposed ports were served here a microVM's were written without ports: its API record then
 * refuses `exposePort` until the machine is booted again. Called on every start with the registry's microVM placements,
 * before the API answers anything; a record that has it already, or isn't a live microVM, is left as it is, and nothing
 * else about any record changes.
 */
export async function grantPorts(
	store: ComputeStore,
	sandboxIds: readonly string[],
	knownMissing?: ReadonlySet<string>,
): Promise<void> {
	if (sandboxIds.length === 0) return;
	const missing = knownMissing ?? new Set(await store.listMicrovmsMissingPorts());
	for (const sandboxId of sandboxIds) {
		if (!missing.has(sandboxId)) continue;
		await store.sandboxes.update(sandboxId, (current) =>
			current.type !== "microvm" || current.state === "deleted" || current.capabilities.ports
				? undefined
				: { ...current, capabilities: { ...current.capabilities, ports: true } },
		);
	}
}
