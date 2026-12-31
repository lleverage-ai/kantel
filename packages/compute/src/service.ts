/**
 * The compute plane's handlers: one per route of `@kantel/api`'s `computeRoutes`, over a `ComputeStore` and a
 * `SandboxBackend`. The service keeps every record (accounts, sandboxes and their lifecycle, commands, snapshots, keys,
 * webhooks, telemetry, hosts) and asks the backend only for machines and bytes.
 *
 * Each subject is a module of its own, which takes what it needs and gives what others ask of it (`createCommands`,
 * `createUsage`, `createEgress` and the rest); this one makes them and gives them each other. Of what a sandbox goes
 * through, it keeps the sweep that finishes what a gateway left; how it is made or forked, starts, stops, moves, is
 * upgraded and is made again are modules too (`creates.ts`, `starts.ts` over `boots.ts`, `stop-routes.ts` over `stops.ts`,
 * `moves.ts`, `upgrades.ts`, `recreations.ts`).
 *
 * A sandbox moves `starting` → `running` → `stopping` → `stopped` or `paused`, into `error` when the backend fails, and
 * through `deleting` to `deleted`. A lifecycle call puts the sandbox in its passing state and answers at once, leaving
 * the backend's work running in the background, or answers when it is done with `wait`; calls on one sandbox run one
 * after another. Every change is an event (`EVENT_TYPES`), stored, queued for the account's webhooks and exported as an
 * OpenTelemetry log record.
 *
 * Cost (`usage.ts`) uses a rate table per vCPU and per GB of memory an hour; the default, `PLACEHOLDER_RATES`, is a placeholder until
 * real pricing exists. CPU seconds are estimated from the usage readings taken while a sandbox runs.
 *
 * An environment (`environments.ts`) is what a sandbox starts with: plain variables, protected ones, secret files, repositories and egress
 * grants. A protected variable's value is sealed (`secrets.ts`) and never answered: the sandbox gets a placeholder of
 * its own, and only the sandbox's host is given the value (`egress.ts`, over its link), for its egress proxy to
 * swap in on requests to the variable's bindings.
 *
 * A template (experimental, `templates.ts`) is a versioned microVM profile whose snapshots are built in the background
 * and kept as a cache apart from the account's snapshots; a create naming one starts from its newest ready snapshot, or
 * boots fresh.
 */

import type { computeSchema, PublicComputeRoutes, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { createAccountDeletion } from "./account-deletion.ts";
import { createAccountFence } from "./account-fence.ts";
import { createAccounts } from "./accounts.ts";
import { createActivity } from "./activity.ts";
import { cleanupPrincipal, liveKeyPrincipal, type Principal } from "./auth.ts";
import { createBoots, unresponsiveReason } from "./boots.ts";
import { createCaller } from "./caller.ts";
import { createSandboxClaims } from "./claims.ts";
import { createCommands } from "./commands.ts";
import { createCreates } from "./creates.ts";
import { createCredentials } from "./credentials.ts";
import { createDiskHolders } from "./disk-holders.ts";
import { type Duty, evacuationDue, NEVER, runDuties, SWEEP_AGAIN_MS, sandboxDue, soonestWake } from "./due.ts";
import { createEgress } from "./egress.ts";
import { checkVariableName, normaliseGrants } from "./environment-forms.ts";
import { environmentIdsOf, signingVersionOf } from "./environment-resolution.ts";
import { createEnvironmentSetup } from "./environment-setup.ts";
import { createEnvironments } from "./environments.ts";
import { createEvacuations } from "./evacuations.ts";
import { createEvents } from "./events.ts";
import { createExpiry } from "./expiry.ts";
import { createGithubApp } from "./github-app.ts";
import { createGithubRunners, RUNNER_LABEL, WAITING_REASONS } from "./github-runners.ts";
import { createGuestCalls } from "./guest-calls.ts";
import { createHostAdmin } from "./host-admin.ts";
import { createHostRegistry } from "./host-registry.ts";
import { createIdempotency } from "./idempotency.ts";
import { createImagePatching } from "./image-patching.ts";
import { createLiveFeed, watchSandboxes } from "./live.ts";
import { createLostHosts } from "./lost-hosts.ts";
import { createMakers } from "./makers.ts";
import { createMounts, NO_MOUNTS, reportMountStatuses } from "./mounts-service.ts";
import { createMoves } from "./moves.ts";
import { portNotRunningText, START_HOLD_MS, START_POLL_MS } from "./not-running.ts";
import { createPoolService, pooled } from "./pools.ts";
import { createRecreations } from "./recreations.ts";
import { createRunnerIntegrations } from "./runner-integrations.ts";
import { createSandboxAccess } from "./sandbox-access.ts";
import { createSandboxRecords, LISTED_STATES, neverPlaced } from "./sandbox-records.ts";
import { createSandboxRoutes } from "./sandbox-routes.ts";
import { createSandboxViews } from "./sandbox-view.ts";
import type { Sealer } from "./secrets.ts";
import type { ComputeService, ComputeServiceOptions } from "./service-types.ts";
import { checkShape } from "./shapes.ts";
import { createSnapshotBytes } from "./snapshot-bytes.ts";
import { createSnapshots } from "./snapshots.ts";
import { createStartHandlers } from "./starts.ts";
import { createStickyDisks, STICKY_REPORT_GRACE_MS } from "./sticky-disks.ts";
import { createStopRoutes } from "./stop-routes.ts";
import { createStops } from "./stops.ts";
import {
	type ComputeStore,
	type StoredEnvironment,
	type StoredSandbox,
	type SWEEP_SANDBOX_STATES,
	type SweepSandboxSummary,
	sweepSummaryOf,
} from "./store.ts";
import { createTemplateService } from "./templates.ts";
import { createUpgrades } from "./upgrades.ts";
import { createUsage, type RateTable } from "./usage.ts";
import { createGatewayWork } from "./work.ts";

export { BASE_IMAGE_VERSIONS_LISTED } from "./image-patching.ts";
export type { ComputeService, ComputeServiceOptions } from "./service-types.ts";

/** A placeholder until real pricing exists: rough figures so the console has something to show. */
export const PLACEHOLDER_RATES: RateTable = {
	currency: "USD",
	microvmPerVcpuHour: 0.0075,
	microvmPerGbHour: 0.00125,
	isolatePerGbHour: 0.02,
};

/**
 * Why a running sandbox whose host ended its VM (`ComputeService.reportExit`) is in `error`: the host's words (its memory
 * guard stopped it, the kernel killed it at the host's memory limit, it crashed, the host restarted), and what to do. Its
 * disk is kept on its host, so a start boots it from there.
 */
export function hostExitReason(reported: string | undefined): string {
	const said = reported?.trim().replace(/\.$/, "").slice(0, 1000) ?? "";
	const why = said === "" ? "Its host stopped its VM" : `${said.charAt(0).toUpperCase()}${said.slice(1)}`;
	return `${why}. Start it again to boot it from its disk, which is kept`;
}

/** How long after a boot let go of a sandbox's memory the sweep looks for its commands from before (`killDroppedOf`). */
const DROPPED_SWEEP_MS = 60 * 60_000;
/** How often the sweep counts every saved snapshot's copies, and asks for those missing (`keepEverySnapshotsCopies`). */
export const SNAPSHOT_COPIES_EVERY_MS = 5 * 60_000;
/** How long the sweep leaves between the broker's passes when it has no word of when the next is due. */
const IDLE_RUNNER_PASS_MS = 60_000;

/**
 * What a user is told when the deployment has no secrets key (`ComputeApiOptions.secretsKey`) and a persistent store:
 * nothing they can do about it, so no operator advice. The gateways log that (`secretsKeyMissing`), and the caller says
 * it up front (`Caller.protectedValues`).
 */
export const PROTECTED_VALUES_UNSUPPORTED =
	"This deployment doesn't support protected variables or secret files; plain variables still work";
export const BUCKET_CREDENTIALS_UNSUPPORTED = "This deployment doesn't support bucket sources with credentials";
/**
 * What a gateway logs at start for its operator when it has a persistent store and no secrets key: what is refused,
 * and the setting that turns it on. Never shown to a user.
 */
export const secretsKeyMissing = (how: string): string =>
	`kantel: KANTEL_SECRETS_KEY is not set, so protected variables, secret files and bucket sources' credentials are refused. ${how}`;
/** The `reason` of a stop for a sandbox's idle stop (`idleStopMinutes`), kept apart from its auto-stop's `auto-stop`. */
export const IDLE_STOP_REASON = "idle-stop";
/** The `reason` of a stop for a sandbox's auto-stop time. */
export const AUTO_STOP_REASON = "auto-stop";
/** Why a sandbox someone stopped was stopped, where the gateway they asked went first and another made the stop again. */
const ASKED_STOP_REASON = "A stop was asked for";

/** The states in which a sandbox has given back what it had of its host's memory and vCPUs. */
const OFF_HOST: ReadonlySet<computeSchema.SandboxState> = new Set(["stopped", "paused", "error", "lost", "deleted"]);

/** The compute plane's handlers over a store and a backend. */
export function createComputeService(options: ComputeServiceOptions): ComputeService {
	const { backend, dispatcher, exporter, outbound, secrets, now } = options;
	// Every change of a sandbox's state is a write of its record, so the feed publishes from the store itself: whoever moved
	// it (a call, the sweep's auto-stop, a host's report), the watchers hear of it (`live.ts`).
	const live = createLiveFeed({
		now,
		...(options.liveRelay === undefined ? {} : { relay: options.liveRelay }),
	});
	const notifySandboxInserted = (record: StoredSandbox) => {
		wakeForSandbox(record);
		live.publish({ sandboxId: record.id, accountId: record.accountId, state: record.state, at: now() }, record);
		tellRunners(record, undefined);
	};
	const watched = (sandboxes: ComputeStore["sandboxes"]) =>
		watchSandboxes(
			sandboxes,
			(change, record) => live.publish(change, record),
			now,
			(record, before) => tellRunners(record, before),
			(record) => wakeForSandbox(record),
		);
	const store: ComputeStore = {
		...options.store,
		sandboxes: watched(options.store.sandboxes),
		async updateSandboxWithinLimit(sandboxId, change, limit) {
			let full = false;
			const update = async (id: string, by: typeof change) => {
				const answer = await options.store.updateSandboxWithinLimit(id, by, limit);
				full = answer === "full";
				return answer === "full" ? undefined : answer;
			};
			const written = await watched({ ...options.store.sandboxes, update }).update(sandboxId, change);
			return full ? "full" : written;
		},
		async insertSandboxesWithinLimit(records, accountId, limit) {
			const inserted = await options.store.insertSandboxesWithinLimit(records, accountId, limit);
			if (inserted) for (const record of records) notifySandboxInserted(record);
			return inserted;
		},
		// As `watchSandboxes` publishes a delete.
		async withdrawSandboxes(ids) {
			const withdrawn = await options.store.withdrawSandboxes(ids);
			for (const record of withdrawn) {
				const { id, accountId, state } = record;
				live.publish({ sandboxId: id, accountId, state: "deleted", previousState: state, at: now() }, record);
			}
			return withdrawn;
		},
	};

	const limits = options.limits ?? {};
	const records = createSandboxRecords({
		store,
		now,
		...(limits.concurrentSandboxes === undefined ? {} : { activeLimit: limits.concurrentSandboxes }),
	});
	const { transition, patchSandbox, withState } = records;
	const { requireCapacity, insertWithinCapacity } = records;
	const claims = createSandboxClaims({ now, records });
	const rates = options.rates ?? PLACEHOLDER_RATES;
	const mode = options.mode ?? "selfhosted";
	const apiBasePath = (options.apiBasePath ?? "/v1").replace(/\/+$/, "");
	const startHoldMs = options.startHoldMs ?? START_HOLD_MS;
	const startPollMs = options.startPollMs ?? START_POLL_MS;
	// Kantel's base images, and how far behind them a recorded base is (`image-patching.ts`).
	const imagePatching = createImagePatching({
		store,
		now,
		...(options.baseImages === undefined ? {} : { baseImages: options.baseImages }),
	});
	const { baseView } = imagePatching;
	const { sealer } = options;
	const requireSealer = (): Sealer => {
		if (sealer === undefined) throw new KantelError("not_supported", PROTECTED_VALUES_UNSUPPORTED);
		return sealer;
	};

	const work = createGatewayWork({ now });
	const { pending, closed, keepGoing, track, idle } = work;

	const { once } = createIdempotency({
		store,
		now,
		...(sealer === undefined ? {} : { sealer }),
		requireSealer,
	});
	const { sweepExpired } = createExpiry({ store, now, work });
	/** When `keepEverySnapshotsCopies` last began a pass. */
	let copiesKeptAt = Number.NEGATIVE_INFINITY;
	/** The sweep scan currently running on this service, so overlapping ticks coalesce rather than piling up. */
	let sweeping: Promise<number> | undefined;
	/** Sandboxes whose stuck move or upgrade settlement is currently in flight on this service. */
	const settling = new Set<string>();

	const activity = createActivity({ store, now, work });
	const { noteActivity, seenActivity, flushActivity, stopFlushing } = activity;

	// What the GitHub runner broker is told; it is made below, once what it acts with is.
	const runnerSettings = options.githubRunners;
	/**
	 * Tells the broker what a sandbox's change means to it: a runner's own that runs or failed to start, and any that left
	 * its host, whose room another may take. One that was never on a host gave nothing back.
	 */
	function tellRunners(record: StoredSandbox, before: StoredSandbox | undefined): void {
		if (runnerSettings === undefined || before === undefined || before.state === record.state) return;
		const integration = record.labels?.[RUNNER_LABEL];
		if (integration !== undefined && record.createdBy.kind === "api_key") {
			if (record.state === "running" || (record.state === "error" && before.state === "starting")) {
				const refused = record.placementReason !== undefined && WAITING_REASONS.has(record.placementReason);
				githubRunners.moved(integration, record.createdBy.id, record.id, refused);
			}
		}
		if (record.hostId !== undefined && OFF_HOST.has(record.state) && before.state !== "stopped") {
			githubRunners.freed({ hostId: record.hostId, ...pooled(record.poolId), accountId: record.accountId });
		}
	}
	/** A host connected or takes sandboxes again: there may be room on it for many runners. */
	async function tellRunnersOfHost(hostId: string): Promise<void> {
		if (runnerSettings === undefined) return;
		// One that has only just joined isn't recorded, nor in a pool, until the hosts are read; and a read already under
		// way may have begun before it joined.
		const read = async () => (await ensureHosts().catch(() => [])).find((host) => host.id === hostId);
		const host = (await store.hosts.get(hostId)) ?? (await read()) ?? (await read());
		githubRunners.freed({ hostId, ...pooled(host?.poolId), many: true });
	}
	/** When the broker's next pass is due (`runnerPass`), whether any integrations existed on its last pass, and whether one is under way here. */
	let runnersDueAt = 0;
	let runnersExist = true;
	let runnersAtWork = false;
	/** Forgets an account's GitHub runner records: its sandboxes and keys go with it. */
	const forgetGithubRunners = (accountId: string): Promise<void> => githubRunners.forgetAccount(accountId);

	// Templates: their routes, their snapshot cache's builds (tracked, so `idle()` waits for them) and a create's start.
	const templates = createTemplateService({
		store,
		backend,
		now,
		enabled: options.templates === true,
		keepGoing,
		buildHosts: async (accountId, userId) => {
			const shared = options.sharedHosts === undefined || (await options.sharedHosts(userId));
			const known = await ensureHosts();
			try {
				return requireHosts(known, accountId, "microvm", {}, false, shared).map((id) => ({
					id,
					...pooled(known.find((host) => host.id === id)?.poolId),
				}));
			} catch {
				return [];
			}
		},
		// In its pool's mesh, with the pool's sync on, as the latest read of the hosts says.
		takesCopies: (hostId) => hostMeshAddress.has(hostId),
		buildEgress: async (accountId, grants) => (await egressFor(accountId, { grants, env: {} })).egress,
		normaliseGrants,
		checkVariableName,
		checkResources: (resources) => checkShape("microvm", resources),
		actorOf: (principal) => actorOf(principal),
		once: (principal, operation, input, work) => once(principal, operation, input, work),
	});

	// Pools: an account's hosts, or the shared ones, in sets (`pools.ts`).
	const pools = createPoolService({
		store,
		now,
		hosts: () => ensureHosts(),
		syncChanged: async (poolId, sync) => {
			await backend.updatePool?.(poolId, { sync });
		},
		requireAccountHosts: () => requireAccountHosts(),
		once: (principal, operation, input, work) => once(principal, operation, input, work),
		...(runnerSettings === undefined
			? {}
			: {
					runners: {
						of: (owner, list) => poolRunners.of(owner, list),
						in: (pool) => poolRunners.in(pool),
						set: (principal, pool, kinds) => poolRunners.set(principal, pool, kinds),
					},
				}),
	});

	// Which hosts hold which disk versions, and grants to fetch them from each other (`disk-holders.ts`).
	const diskHolders = createDiskHolders({
		store,
		now,
		stickyDisks: options.stickyDisks === true,
		templates: options.templates === true,
		sealer,
		hosts: () => ensureHosts(),
		meshAddress: (hostId) => hostMeshAddress.get(hostId),
		reportGraceMs: STICKY_REPORT_GRACE_MS,
		// Connected hosts are told at once; the hosts service's check on their heartbeats makes good a telling missed.
		keysChanged: () => {
			if (backend.grantKeysChanged !== undefined) keepGoing(backend.grantKeysChanged());
		},
		// A copy of a saved snapshot the catalogue no longer has, whatever became of its record: deleted from its host.
		deleteSnapshotCopy: (hostId, objectId) => backend.deleteSnapshot(`${hostId}/${objectId}`),
		// A save its host has mapped, or a copy one has fetched: its copies are counted now, so a second is asked for at once.
		snapshotHeld: (ref) => keepGoing(keepCopiesOf(ref)),
	});

	// The hosts, their records and which a sandbox may go on (`host-registry.ts`).
	const hostRegistry = createHostRegistry({
		store,
		backend,
		now,
		work,
		pools,
		templates,
		...(options.sharedHosts === undefined ? {} : { sharedHosts: options.sharedHosts }),
		...(options.accountHosts === undefined ? {} : { accountHosts: options.accountHosts }),
		...(options.requireConfinedVms === undefined ? {} : { requireConfinedVms: options.requireConfinedVms }),
	});
	const { ensureHosts, requireHosts, requireAccountHosts, connectedHosts, hostMeshAddress } = hostRegistry;

	const makers = createMakers({ store });
	const { actorOf } = makers;

	// Who may reach a sandbox, and whether it runs (`sandbox-access.ts`).
	const access = createSandboxAccess({
		store,
		now,
		apiBasePath,
		startHoldMs,
		startPollMs,
		...(options.sessionLive === undefined ? {} : { sessionLive: options.sessionLive }),
		work,
		records,
		hosts: hostRegistry,
		activity,
	});
	const { granteePrincipal, sandboxFor, requireRunning, requireRunningByToken, stillAllowed } = access;

	// Events, and where they are sent (`events.ts`).
	const events = createEvents({
		store,
		now,
		dispatcher,
		exporter,
		outbound,
		secrets,
		...(sealer === undefined ? {} : { sealer }),
		live,
		access,
		once,
	});
	const { saying, emit } = events;

	// What hosts and sandboxes use, and what it costs (`usage.ts`).
	const usage = createUsage({
		store,
		backend,
		now,
		rates,
		limits,
		work,
		records,
		access,
		emit,
		hosts: hostRegistry,
	});
	const { recordUsage, sampleUsage, sweepUsageClaims } = usage;

	// Sandboxes as the API answers them (`sandbox-view.ts`).
	const views = createSandboxViews({ now, rates, hosts: hostRegistry, usage, baseView });
	const { sandboxView } = views;

	// Sticky disks (`sticky-disks.ts`).
	const stickyDisks = createStickyDisks({
		store,
		backend,
		now,
		...(options.stickyDisks === undefined ? {} : { stickyDisks: options.stickyDisks }),
		...(options.templates === undefined ? {} : { templates: options.templates }),
		work,
		hosts: hostRegistry,
		access,
		diskHolders,
		once,
	});
	const { commitStickyDisk, sweepStickyDisks } = stickyDisks;

	// Snapshots' bytes on their hosts (`snapshot-bytes.ts`).
	const snapshotBytes = createSnapshotBytes({
		store,
		backend,
		now,
		...(options.snapshotExpiry === undefined ? {} : { snapshotExpiry: options.snapshotExpiry }),
		...(options.snapshotExpiryDelayMs === undefined ? {} : { snapshotExpiryDelayMs: options.snapshotExpiryDelayMs }),
		work,
		hosts: hostRegistry,
		diskHolders,
		neverPlaced: (sandbox) => neverPlaced(sandbox),
	});
	const { keepCopiesOf, keepEverySnapshotsCopies, expireSnapshots, recordSnapshotSizes } = snapshotBytes;

	// What may still be made in an account being deleted (`account-fence.ts`).
	const fence = createAccountFence({ store, now, records, snapshotBytes });
	const { takesNew } = fence;

	// Hosts, for whoever administers them (`host-admin.ts`).
	const hostAdmin = createHostAdmin({
		store,
		backend,
		now,
		...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }),
		...(options.hostJoinCommand === undefined ? {} : { hostJoinCommand: options.hostJoinCommand }),
		work,
		records,
		hosts: hostRegistry,
		pools,
		templates,
		diskHolders,
		snapshotBytes,
		usage,
		once,
		fence,
		saying,
		tellRunnersOfHost,
	});
	const { changeHost, publicUrlView } = hostAdmin;

	/** Mounts, bundles, bucket sources, file URLs and archives, when the deployment turned them on. */
	const mounts =
		options.mounts === undefined
			? undefined
			: createMounts({
					store,
					backend,
					options: options.mounts,
					now,
					sealer: () => {
						if (sealer === undefined) throw new KantelError("not_supported", BUCKET_CREDENTIALS_UNSUPPORTED);
						return sealer;
					},
					publicUrl: (request) => (options.publicUrl ?? new URL(request.url).origin).replace(/\/+$/, ""),
					apiBasePath,
					sandboxFor,
					requireRunning,
					requireRunningByToken,
					granteePrincipal,
					accountOpen: takesNew,
					once: (principal, operation, input, work) => once(principal, operation, input, work),
				});
	const servedMounts = mounts ?? NO_MOUNTS;

	// Calls into a running sandbox (`guest-calls.ts`).
	const guestCalls = createGuestCalls({
		store,
		backend,
		now,
		apiBasePath,
		records,
		access,
		hosts: hostRegistry,
		once,
	});
	const { fileEntry } = guestCalls;

	// Commands (`commands.ts`).
	const commands = createCommands({
		store,
		backend,
		now,
		startPollMs,
		work,
		access,
		makers,
		activity,
		fence,
		once,
		moveNote: (sandboxId) => moves.moveNote(sandboxId),
		upgradeIsolate: (...args) => upgrades.upgradeIsolate(...args),
	});
	const { reconciledCommands, runCommandOnce, killCommandsOf, killDroppedOf, stopWaiting } = commands;

	// Snapshots (`snapshots.ts`).
	const snapshots = createSnapshots({
		store,
		backend,
		now,
		limits,
		work,
		records,
		access,
		hosts: hostRegistry,
		diskHolders,
		snapshotBytes,
		fence,
		makers,
		once,
		emit,
		fileEntry,
		baseView,
	});

	// Sandboxes' egress and Git signing (`egress.ts`).
	const egress = createEgress({
		store,
		backend,
		now,
		secrets,
		requireSealer,
		work,
		records,
		fence,
		emit,
		beginStop: (...args) => stops.beginStop(...args),
		wake,
	});
	const {
		egressFor,
		pushEgress,
		pushSigning,
		delivering,
		deliveringSigning,
		hasPendingSigning,
		signingStateToken,
		markSigningApplied,
		sweepDeletedEgress,
		protectedTable,
		signingKey,
		recordEgress,
		recordSigning,
	} = egress;

	// Environments' set-up in a sandbox that runs (`environment-setup.ts`).
	const environmentSetup = createEnvironmentSetup({ backend, requireSealer, records, egress, emit });
	const { provision } = environmentSetup;

	// Environments (`environments.ts`).
	const environments = createEnvironments({
		store,
		backend,
		now,
		secrets,
		requireSealer,
		work,
		records,
		access,
		egress,
		once,
		emit,
		provision,
	});
	const { sandboxEnv } = environments;

	// Boots (`boots.ts`).
	const boots = createBoots({
		store,
		backend,
		now,
		work,
		records,
		claims,
		hosts: hostRegistry,
		commands,
		egress,
		environmentSetup,
		snapshots,
		snapshotBytes,
		stickyDisks,
		saying,
	});
	const { leaseStart, settleStuckStart } = boots;

	// Moves between hosts (`moves.ts`).
	const moves = createMoves({
		store,
		backend,
		now,
		work,
		records,
		claims,
		hosts: hostRegistry,
		access,
		fence,
		egress,
		commands,
		boots,
		environmentSetup,
		once,
		sandboxView,
	});
	const { moveToHost, settleStuckMove } = moves;

	// Stops, pauses and deletes (`stops.ts`).
	const stops = createStops({
		store,
		backend,
		now,
		work,
		records,
		claims,
		boots,
		commands,
		snapshots,
		snapshotBytes,
		fence,
		makers,
		saying,
	});
	const { beginStop, finishOwedDelete } = stops;

	// Isolates' upgrades to microVMs (`upgrades.ts`).
	const upgrades = createUpgrades({
		store,
		backend,
		now,
		work,
		records,
		claims,
		hosts: hostRegistry,
		access,
		fence,
		egress,
		snapshots,
		snapshotBytes,
		guestCalls,
		boots,
		environmentSetup,
		makers,
		usage,
		emit,
		once,
		sandboxView,
	});
	const { settleStuckUpgrade } = upgrades;

	// API keys, personal tokens and device logins (`credentials.ts`).
	const credentials = createCredentials({
		store,
		now,
		...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }),
		...(options.deviceLoginUrl === undefined ? {} : { deviceLoginUrl: options.deviceLoginUrl }),
		fence,
		makers,
		hosts: hostRegistry,
		once,
	});

	// Evacuations of hosts (`evacuations.ts`).
	const evacuations = createEvacuations({
		store,
		backend,
		now,
		work,
		hosts: hostRegistry,
		access,
		changeHost,
		moveToHost,
		wake,
	});
	const { evacuating, carryOnEvacuation, settleEndedEvacuation } = evacuations;

	// Lost hosts and their sandboxes (`lost-hosts.ts`).
	const lostHosts = createLostHosts({
		store,
		backend,
		now,
		...(options.hostLostAfterMs === undefined ? {} : { hostLostAfterMs: options.hostLostAfterMs }),
		work,
		records,
		hosts: hostRegistry,
		commands,
		snapshotBytes,
		emit,
		recreateLost: (sandbox, due) => recreations.recreateLost(sandbox, due),
		finishRecreate: (sandbox) => recreations.finishRecreate(sandbox),
	});
	const { hostLostAfter, markLostHosts, reportSandboxLost } = lostHosts;

	// Lost creates, and lost sandboxes made again (`recreations.ts`).
	const recreations = createRecreations({
		store,
		backend,
		now,
		...(options.sharedHosts === undefined ? {} : { sharedHosts: options.sharedHosts }),
		work,
		records,
		claims,
		hosts: hostRegistry,
		lostHosts,
		egress,
		snapshotBytes,
		stickyDisks,
		boots,
		stops,
		environmentSetup,
		saying,
		emit,
	});
	const { retryStaleRecreate, settleLostCreate } = recreations;

	// Deletions of people and organisations, and members' departures (`account-deletion.ts`).
	const accountDeletion = createAccountDeletion({
		store,
		backend,
		now,
		work,
		records,
		fence,
		wake,
		...(options.deletePerson === undefined ? {} : { deletePerson: options.deletePerson }),
		beginStop,
		commands,
		snapshotBytes,
		...(mounts === undefined ? {} : { mounts }),
		templates,
		hosts: hostRegistry,
		hostAdmin,
		stickyDisks,
		forgetGithubRunners,
	});
	const { carryOnDeletions } = accountDeletion;

	// Accounts, their members and invites (`accounts.ts`).
	const accounts = createAccounts({
		store,
		now,
		...(options.invites === undefined ? {} : { invites: options.invites }),
		...(options.deploymentAdmin === undefined ? {} : { deploymentAdmin: options.deploymentAdmin }),
		work,
		records,
		fence,
		makers,
		snapshotBytes,
		deletion: accountDeletion,
		once,
		wake,
	});

	// Who is calling (`caller.ts`).
	const caller = createCaller({
		store,
		mode,
		...(options.sandboxDomain === undefined ? {} : { sandboxDomain: options.sandboxDomain }),
		protectedValues: sealer !== undefined,
		features: {
			accountHosts: options.accountHosts === true,
			mounts: mounts !== undefined,
			stickyDisks: options.stickyDisks === true && backend.commitStickyDisk !== undefined,
			templates: templates.enabled,
			images: options.baseImages !== undefined,
			githubRunners: runnerSettings !== undefined,
		},
		accounts,
	});

	// Sandboxes' lists, and what changes of their records alone (`sandbox-routes.ts`).
	const sandboxRoutes = createSandboxRoutes({
		store,
		backend,
		now,
		mode,
		rates,
		work,
		records,
		access,
		hosts: hostRegistry,
		makers,
		snapshots,
		usage,
		views,
		once,
	});
	const { getSandbox } = sandboxRoutes;

	// Creates and forks (`creates.ts`).
	const creates = createCreates({
		store,
		backend,
		now,
		work,
		records,
		access,
		hosts: hostRegistry,
		snapshots,
		snapshotBytes,
		stickyDisks,
		templates,
		...(mounts === undefined ? {} : { mounts }),
		environments,
		egress,
		environmentSetup,
		guestCalls,
		boots,
		fence,
		makers,
		once,
		saying,
		requireCapacity,
		insertWithinCapacity,
		sandboxView,
	});
	const { createSandbox } = creates;

	// Starts, resumes, recoveries and restarts on the latest base (`starts.ts`).
	const startHandlers = createStartHandlers({
		backend,
		apiBasePath,
		work,
		records,
		claims,
		hosts: hostRegistry,
		access,
		fence,
		commands,
		egress,
		environmentSetup,
		imagePatching,
		boots,
		moves,
		stops,
		once,
		sandboxView,
	});

	// Stops, pauses and deletes, as they are asked for (`stop-routes.ts`).
	const stopRoutes = createStopRoutes({
		now,
		work,
		records,
		claims,
		access,
		makers,
		moves,
		lostHosts,
		stops,
		once,
		sandboxView,
	});
	const { deleteSandbox } = stopRoutes;

	// GitHub Actions runners: the broker, acting through each integration's own key with what the handlers call.
	const githubRunners = createGithubRunners({
		store,
		now,
		sealer: requireSealer,
		principalOf: (keyId) => liveKeyPrincipal(store, keyId, now()),
		// Ending runners outlives the key: revoking it stops new runners, not the deletion of those it made.
		cleanupPrincipalOf: async (keyId) => {
			const key = await store.apiKeys.get(keyId);
			return key === undefined ? undefined : cleanupPrincipal(key);
		},
		github:
			runnerSettings?.app ??
			((credentials) =>
				createGithubApp({
					...credentials,
					now,
					...(runnerSettings?.fetch === undefined ? {} : { fetch: runnerSettings.fetch }),
				})),
		wakeAt: async (at) => {
			runnersExist = true;
			runnersDueAt = Math.min(runnersDueAt, at);
			await options.wakeAt?.(at);
		},
		roomAt: async ({ hostId, poolId }) => {
			const [host, pool] = await Promise.all([
				store.hosts.get(hostId),
				poolId === undefined ? undefined : store.pools.get(poolId),
			]);
			// What a host that takes no more gives back is room for nobody.
			if (host === undefined || host.state === "draining" || host.state === "revoked") return undefined;
			return { labels: host.labels, counted: pool?.vcpusPerCpu !== undefined };
		},
		...(runnerSettings?.log === undefined ? {} : { log: runnerSettings.log }),
		// A webhook's pass runs after its answer, tracked, so `idle()` waits for it.
		background: keepGoing,
		place: (record) => placeRunnerKinds(record),
		sandboxes: {
			create: (principal, body) => createSandbox(principal, body),
			async get(principal, sandboxId) {
				try {
					return await getSandbox(principal, sandboxId);
				} catch (error) {
					if (error instanceof KantelError && error.code === "not_found") return undefined;
					throw error;
				}
			},
			async delete(principal, sandboxId) {
				await deleteSandbox(principal, sandboxId);
			},
			async exec(principal, sandboxId, command, timeoutMs) {
				// As root, as a pool's `beforeCommit` is documented to run (stopping Docker, say), whatever the image's default
				// user: only this internal call can ask for that, never a caller's command.
				const { sandbox } = await sandboxFor(principal, sandboxId, "exec");
				const ran = await runCommandOnce(principal, sandbox, { command, timeoutMs }, { asRoot: true });
				return ran.exitCode ?? 1;
			},
			async commit(principal, sandboxId, disk) {
				await commitStickyDisk(principal, sandboxId, disk);
			},
			async run(principal, sandboxId, command, env) {
				const { sandbox } = await sandboxFor(principal, sandboxId, "exec");
				return (await runCommandOnce(principal, sandbox, { command, env, detached: true })).id;
			},
			async commandRunning(principal, sandboxId, commandId) {
				try {
					const { sandbox } = await sandboxFor(principal, sandboxId, "exec");
					const command = await store.commands.get(commandId);
					if (command?.sandboxId !== sandbox.id) return false;
					const [current] = await reconciledCommands(sandbox.id, [command]);
					if (current?.state !== "running") return false;
					// Following a command that still runs is a use of its sandbox, as `getCommand`'s is.
					noteActivity(sandbox.id);
					return true;
				} catch (error) {
					if (error instanceof KantelError && error.code === "not_found") return false;
					return undefined;
				}
			},
			async listMadeBy(accountId, keyId, labels) {
				const made: { readonly id: string; readonly createdAt: number }[] = [];
				let beforeSeq: number | undefined;
				do {
					// By their label in the store, so the rest of the account's are never read out of it.
					const page = await store.sandboxes.listNewest(
						{ accountId },
						{ limit: 100, anyOf: { state: LISTED_STATES }, labels, ...(beforeSeq === undefined ? {} : { beforeSeq }) },
					);
					for (const { id, createdAt, createdBy } of page.items) {
						if (createdBy.kind === "api_key" && createdBy.id === keyId) made.push({ id, createdAt });
					}
					beforeSeq = page.nextBeforeSeq;
				} while (beforeSeq !== undefined);
				return made;
			},
		},
	});

	// Accounts' GitHub runner integrations and their kinds (`runner-integrations.ts`).
	const runnerIntegrations = createRunnerIntegrations({
		store,
		backend,
		now,
		apiBasePath,
		...(runnerSettings === undefined ? {} : { runnerSettings }),
		requireSealer,
		githubRunners,
		hosts: hostRegistry,
		pools,
		templates,
		stickyDisks,
		fence,
		makers,
		publicUrlView,
		once,
		wake: async (at) => {
			runnersExist = true;
			runnersDueAt = Math.min(runnersDueAt, at);
			await wake(at);
		},
	});
	const { placeRunnerKinds, poolRunners, githubWebhook } = runnerIntegrations;

	/**
	 * `ComputeService.reportHealth`: a running sandbox whose guest agent its host says doesn't answer stays `running`
	 * (its machine is up: its egress, auto-stop, idle stop and allocation go on as for any running sandbox) with `health`
	 * `unresponsive` and the host's reason, and its commands and files are refused at once (`sandbox_unresponsive`)
	 * rather than left to hang. Recover it (a reset that keeps its disk), or stop and start it; its agent answering
	 * again makes it `ok`. Reports are ordered by `healthAt`, the host's clock when it set them: one no later than the
	 * last taken is dropped, so a delayed report never undoes a newer one.
	 */
	async function reportHealth(
		hostId: string,
		sandboxId: string,
		health: string | undefined,
		reason: string | undefined,
		healthAt?: number,
	): Promise<void> {
		const unresponsive = health === "unresponsive";
		const at = typeof healthAt === "number" && Number.isSafeInteger(healthAt) && healthAt > 0 ? healthAt : undefined;
		const heard = (current: StoredSandbox): StoredSandbox | undefined => {
			if (current.hostId !== hostId || current.state !== "running") return undefined;
			// Ordered: one no later than the last taken is older. An unstamped one (a host that doesn't stamp them) never
			// replaces a stamped one.
			if (current.healthAt !== undefined && (at === undefined || at <= current.healthAt)) return undefined;
			const stamped = at === undefined ? {} : { healthAt: at };
			if (unresponsive) {
				const why = unresponsiveReason(reason);
				if (current.health === "unresponsive" && current.reason === why)
					return at === undefined ? undefined : { ...current, ...stamped };
				return { ...current, ...stamped, health: "unresponsive", reason: why };
			}
			if (current.health !== "unresponsive") return at === undefined ? undefined : { ...current, ...stamped };
			return { ...current, ...stamped, health: "ok", reason: undefined };
		};
		const says = saying((written, was) =>
			(written.health === "unresponsive") === (was.health === "unresponsive")
				? []
				: written.health === "unresponsive"
					? [{ type: "sandbox.degraded", data: { reason: written.reason } }]
					: [{ type: "sandbox.recovered", data: { reason: "Its guest agent answers again" } }],
		);
		await store.sandboxes.update(sandboxId, heard, undefined, says);
	}

	/** `ComputeService.sweepHost`. The rules are `sweep`'s own, which still does all of this for any host left out. */
	async function sweepHost(hostId: string): Promise<void> {
		if ((await backend.hostConnected?.(hostId).catch(() => undefined)) === false) return;
		await flushActivity();
		const at = now();
		const environments = new Map<string, Promise<StoredEnvironment | undefined>>();
		const environmentOf = (id: string) => {
			const read = environments.get(id) ?? store.environments.get(id);
			environments.set(id, read);
			return read;
		};
		for (const sandbox of await store.sandboxes.list(
			{ hostId },
			{ state: ["starting", "running", "stopping", "error"] },
		)) {
			if (pending.has(sandbox.id)) continue;
			if (sandbox.state === "starting") {
				if (dueOf(sweepSummaryOf(sandbox)).settleStart <= at) {
					keepGoing(settleStuckStart(sandbox).catch(() => undefined));
				}
				continue;
			}
			if (backend.updateSigning !== undefined && sandbox.type === "microvm" && !deliveringSigning.has(sandbox.id)) {
				const read = await Promise.all(environmentIdsOf(sandbox).map(environmentOf));
				const found = read.filter((environment): environment is StoredEnvironment => environment !== undefined);
				if (hasPendingSigning(sandbox, found)) pushSigning([sandbox]);
			}
			if (sandbox.state !== "running") continue;
			if (
				backend.updateEgress !== undefined &&
				sandbox.egressRevision !== undefined &&
				(sandbox.egressApplied ?? Number.NEGATIVE_INFINITY) < sandbox.egressRevision &&
				!delivering.has(sandbox.id)
			) {
				pushEgress([sandbox]);
			}
			await stopIfDue(sandbox, at);
		}
	}

	/** `ComputeService.reportHostConnection`: its sandboxes, published as they are, for a console to read again. */
	async function reportHostConnection(hostId: string, connected: boolean): Promise<void> {
		templates.markDirty();
		diskHolders.forgetHost(hostId);
		// Should it not come back.
		if (!connected && !closed.aborted && backend.fenceHost !== undefined) {
			wake(now() + hostLostAfter).catch((error: unknown) =>
				console.error("kantel: could not schedule lost-host wake", error),
			);
		}
		// Never its deleted sandboxes, which it isn't told of anyway: every host connects again at once after the stack
		// object restarts, and a runner pool's host has thousands.
		for (const sandbox of await store.sandboxes.list({ hostId }, { state: LISTED_STATES })) {
			if (sandbox.state === "deleted") continue;
			live.publish(
				{
					sandboxId: sandbox.id,
					accountId: sandbox.accountId,
					state: sandbox.state,
					previousState: sandbox.state,
					at: now(),
				},
				sandbox,
			);
			// A delete that couldn't reach this host while it was away (or was interrupted mid-retry) is finished once the host
			// reconnects (#967).
			if (
				connected &&
				(sandbox.state === "error" || sandbox.state === "deleting") &&
				sandbox.deleteOwed !== undefined &&
				!pending.has(sandbox.id)
			) {
				keepGoing(finishOwedDelete(sandbox).catch(() => undefined));
			}
		}
		if (connected) await tellRunnersOfHost(hostId);
	}

	/**
	 * `ComputeService.reportExit`: a running sandbox whose host ended its VM is in `error`, saying why, rather than left
	 * `running` until something else touches it. Its run ends (`withState`), its ports go (an exposure ends with its next
	 * boot), and the commands Kantel had running on that machine are ended. Its disk is kept on its host, so a start
	 * boots it from there; a stop or delete works from `error` too.
	 */
	async function reportExit(
		hostId: string,
		sandboxId: string,
		error: string | undefined,
		healthAt?: number,
	): Promise<void> {
		const at = typeof healthAt === "number" && Number.isSafeInteger(healthAt) && healthAt > 0 ? healthAt : undefined;
		const reason = hostExitReason(error);
		// The machine's commands, read while it is still `running`: once it is `error` a start may boot another, whose
		// commands are its own.
		const commands = await store.commands.list({ sandboxId, state: "running" });
		const result = await transition(
			sandboxId,
			"running",
			(current) => withState(current, "error", { reason, ports: [] }),
			// Its host's, and this run's machine: both stamps are that host's clock, and a machine's stamps only move on, so
			// one before the run's machine started is an earlier machine's (a delayed event, or one from before a reconnect).
			// A run whose machine was stamped is on a host that stamps every exit, so a report without one is stale too;
			// only a run booted by a host that names no machine (one from before it did) takes an unstamped report.
			(current) =>
				current.hostId === hostId && (current.machineAt === undefined || (at !== undefined && at >= current.machineAt)),
			saying(() => [{ type: "sandbox.error", data: { previousState: "running", reason } }]),
		).catch((cause: unknown) => {
			if (cause instanceof KantelError && cause.code === "not_found") return undefined;
			throw cause;
		});
		if (result === undefined || !("moved" in result)) return;
		// In the background: each is asked of its host first, which may take a while, and the report (a host's hello) needn't
		// wait for that.
		keepGoing(track([sandboxId], () => killCommandsOf(sandboxId, { listed: commands })));
	}

	/** Stops a sandbox whose stop is due (`sandboxDue`), only while it still is: every gateway sweeps, and one stops it. */
	async function stopIfDue(
		sandbox: StoredSandbox,
		at: number,
	): Promise<{ readonly stopping: StoredSandbox; readonly work: Promise<void> } | undefined> {
		const due = (current: StoredSandbox) => dueOf(sweepSummaryOf(current)).stop <= at;
		if (!due(sandbox)) return undefined;
		// Its auto-stop's reason where both are due: a later resume for idleness alone may not undo it.
		const timeUp = sandbox.stopsAt !== undefined && sandbox.stopsAt <= at;
		const reason = sandbox.stopFor ?? (timeUp ? AUTO_STOP_REASON : IDLE_STOP_REASON);
		const keepMemory = sandbox.stopAsked?.keepMemory === true;
		const began = await beginStop(sandbox, keepMemory, reason, undefined, due, true).catch(() => undefined);
		if (began !== undefined) keepGoing(began.work, "auto-stop");
		return began;
	}

	/** The GitHub runner broker's pass over every integration, when one is due and none is under way here. */
	async function runnerPass(): Promise<number> {
		if (runnerSettings === undefined) return NEVER;
		if (runnersAtWork) return Math.min(runnersDueAt, now() + 5_000);
		if (now() < runnersDueAt) return runnersExist ? runnersDueAt : NEVER;
		runnersAtWork = true;
		// A wake asked for while it runs stands.
		runnersDueAt = now() + IDLE_RUNNER_PASS_MS;
		try {
			const next = await githubRunners.tick();
			runnersExist = next !== undefined;
			if (next !== undefined) runnersDueAt = Math.min(runnersDueAt, next);
			return runnersExist ? runnersDueAt : NEVER;
		} finally {
			runnersAtWork = false;
		}
	}

	/** The evacuations a sweep looks at: running, or ended with sandboxes perhaps still moving. */
	const EVACUATIONS_SWEPT = { state: ["running", "stopped", "failed"] } as const;
	/** What the sweep leaves to turns of their own, so that none holds up another (`runDuties`). */
	const otherDuties: readonly Duty[] = [
		{
			name: "checking lost hosts",
			run: () => markLostHosts(now(), { forced: true }),
			againMs: SWEEP_AGAIN_MS,
		},
		{ name: "carrying on deletions", run: carryOnDeletions, againMs: 60_000 },
		{
			name: "the GitHub runner pass",
			run: runnerPass,
			againMs: 5_000,
		},
		// Still due after its turn is only more than one drain sends.
		{ name: "sending webhooks", run: () => dispatcher.drain(), againMs: 1_000 },
		// Secrets stored in the other form or sealed with another key: still due after its turn is another page.
		{
			name: "sealing stored secrets",
			run: async () => {
				await secrets.pass();
				return secrets.dueAt();
			},
			againMs: 1_000,
		},
	];

	/** What a sandbox is owed (`sandboxDue`), as this gateway knows it. */
	const dueOf = (summary: SweepSandboxSummary) =>
		sandboxDue(summary, {
			seenAt: seenActivity(summary.id),
			settles: { create: backend.settleCreate !== undefined, start: backend.settleStart !== undefined },
		});

	/** Reads every sandbox the sweep checks in one indexed query, projecting only the sweep's fields. */
	const listSweepSandboxes = (): Promise<SweepSandboxSummary[]> => store.listSandboxesForSweep();

	/**
	 * Arms the deployment's alarm (`wakeAt`) for the soonest of what a sandbox is owed, on every write of it, without
	 * holding up the caller. What is overdue already waits its retry's time, never woken for at once: a sweep's own failed
	 * stop is written back overdue, and would otherwise have the alarm sweep again straight away, for as long as its host
	 * fails.
	 */
	function wakeForSandbox(sandbox: StoredSandbox): void {
		if (options.wakeAt === undefined) return;
		wakeLater(soonestWake(Object.values(dueOf(sweepSummaryOf(sandbox))), SWEEP_AGAIN_MS, now()));
	}

	/** Asks for a wake at `at`, if there is one to ask for, without waiting for it. */
	function wakeLater(at: number): void {
		if (at === NEVER) return;
		wake(at).catch((error: unknown) => console.error("kantel: could not schedule a wake", error));
	}

	/** Asks the deployment to wake at `at` (`ComputeServiceOptions.wakeAt`), and waits: a failure is the caller's. */
	async function wake(at: number): Promise<void> {
		await options.wakeAt?.(at);
	}

	const publicHandlers: RouteHandlers<PublicComputeRoutes, undefined> = {
		...credentials.publicHandlers,
	};

	const handlers: RouteHandlers<SignedInComputeRoutes, Principal> = {
		// API keys, personal tokens and device logins (`credentials.ts`).
		...credentials.handlers,

		// Who is calling (`caller.ts`).
		...caller,
		// Accounts, members and invites (`accounts.ts`).
		...accounts.handlers,

		// Usage (`usage.ts`).
		...usage.handlers,

		// Sandboxes (`sandbox-routes.ts`).
		...sandboxRoutes.handlers,
		...creates.handlers,
		...startHandlers,
		...stopRoutes.handlers,
		...upgrades.handlers,
		...moves.handlers,

		// Commands (`commands.ts`).
		...commands.handlers,

		// Files, processes, ports, SSH and screens (`guest-calls.ts`).
		...guestCalls.handlers,

		// Snapshots (`snapshots.ts`).
		...snapshots.handlers,

		// Environments, proxy settings and sandboxes' egress (`environments.ts`).
		...environments.handlers,

		// Events, webhooks and telemetry (`events.ts`).
		...events.handlers,

		// Sticky disks (`sticky-disks.ts`).
		...stickyDisks.handlers,

		// GitHub runners (`runner-integrations.ts`).
		...runnerIntegrations.handlers,

		// Hosts, for the deployment's administrators and an account's (`host-admin.ts`).
		...hostAdmin.handlers,

		// Evacuations (`evacuations.ts`).
		...evacuations.handlers,

		// Base images (`image-patching.ts`).
		...imagePatching.handlers,
		// Templates (experimental): `templates.ts`.

		...templates.handlers,

		// Pools: `pools.ts`.

		...pools.handlers,

		...servedMounts.handlers,
	};

	imagePatching.readFirst(handlers);

	const service: ComputeService = {
		handlers,
		publicHandlers,
		stillAllowed,

		noteActivity,

		async portNotRunning(sandboxId) {
			const sandbox = await store.sandboxes.get(sandboxId);
			if (sandbox === undefined || sandbox.state === "running" || sandbox.state === "deleted") return undefined;
			return portNotRunningText(sandbox, apiBasePath);
		},
		githubWebhook,

		async sweep({ scanOnly = false } = {}) {
			if (closed.aborted) return NEVER;
			const settlements: Promise<unknown>[] = [];
			const startSettlement = (id: string, work: () => Promise<void>) => {
				if (settling.has(id)) return;
				settling.add(id);
				const running = work().finally(() => {
					settling.delete(id);
				});
				keepGoing(running, "settle");
				settlements.push(running.catch(() => undefined));
			};
			const run = async (): Promise<number> => {
				const at = now();
				keepGoing(sweepStickyDisks(), "sticky-disks");
				// Hosts away past the deadline: their sandboxes fenced and lost, in the background (one pass at a time).
				if (!scanOnly) keepGoing(markLostHosts(at), "lost-hosts");
				if (at - copiesKeptAt >= SNAPSHOT_COPIES_EVERY_MS) {
					copiesKeptAt = at;
					keepGoing(keepEverySnapshotsCopies(), "snapshot-copies");
				}
				// Evacuations no gateway holds (or ended with sandboxes still moving): read in one pass.
				const evacuations = await store.evacuations.list(undefined, EVACUATIONS_SWEPT);
				for (const evacuation of evacuations) {
					if (evacuationDue(evacuation) > at || evacuating.has(evacuation.id)) continue;
					keepGoing(
						evacuation.state === "running" ? carryOnEvacuation(evacuation.id) : settleEndedEvacuation(evacuation),
						"evacuation",
					);
				}
				// The use this gateway held back goes in first, so the single sandbox read below sees it and never stops a
				// sandbox that was just used.
				await flushActivity();
				// One indexed read of every live sandbox state, projecting only the small fields the sweep checks; a full
				// record (with its day of metric samples) is loaded only for a sandbox that actually needs action.
				const byState: Record<(typeof SWEEP_SANDBOX_STATES)[number], SweepSandboxSummary[]> = {
					starting: [],
					stopping: [],
					error: [],
					deleting: [],
					running: [],
				};
				const latestSummaries = new Map<string, SweepSandboxSummary>();
				for (const summary of await listSweepSandboxes()) {
					latestSummaries.set(summary.id, summary);
					if (summary.state in byState) byState[summary.state as (typeof SWEEP_SANDBOX_STATES)[number]].push(summary);
				}
				const loaded = new Map<string, Promise<StoredSandbox | undefined>>();
				const loadSandbox = (id: string): Promise<StoredSandbox | undefined> => {
					let read = loaded.get(id);
					if (read === undefined) {
						read = store.sandboxes.get(id);
						loaded.set(id, read);
					}
					return read;
				};
				// The sweep alone stops a sandbox past its time, and only where its host is connected: one on a host that is
				// away (or whose stop didn't get through, `beginStop`) stays running, and a later sweep, as on its host's
				// reconnection, stops it.
				let connected: Set<string> | undefined;
				const envCache = new Map<string, Promise<StoredEnvironment | undefined>>();
				const cachedEnvironmentsOf = async (
					sandbox: Pick<StoredSandbox, "environmentId" | "environmentIds">,
				): Promise<StoredEnvironment[]> => {
					const ids = environmentIdsOf(sandbox);
					if (ids.length === 0) return [];
					const found = await Promise.all(
						ids.map((id) => {
							let read = envCache.get(id);
							if (read === undefined) {
								read = store.environments.get(id);
								envCache.set(id, read);
							}
							return read;
						}),
					);
					return found.filter((environment): environment is StoredEnvironment => environment !== undefined);
				};
				// Reconciles pending Git signing updates or revocations across every state where a microVM may still be live
				// on its host (`running`, `stopping`, `error`), including changes committed to an environment before the
				// gateway could write `sandbox.signingFloor`.
				const reconcileSigningIfDue = async (summary: SweepSandboxSummary) => {
					if (backend.updateSigning === undefined || summary.type !== "microvm" || deliveringSigning.has(summary.id)) {
						return;
					}
					if (
						summary.signingFloor === undefined &&
						summary.signingAppliedState === undefined &&
						environmentIdsOf(summary).length === 0
					) {
						return;
					}
					const environments = await cachedEnvironmentsOf(summary);
					if (!hasPendingSigning(summary, environments)) return;
					const hostId = summary.hostId ?? (await backend.placedOn?.(summary.id).catch(() => undefined));
					if (hostId === undefined) {
						if (summary.state === "error") {
							const state = signingStateToken(environments, summary.signingFloor);
							const version = signingVersionOf(environments, summary.signingFloor) ?? summary.signingApplied ?? now();
							await markSigningApplied(summary.id, version, state);
						}
						return;
					}
					connected ??= await connectedHosts();
					if (connected.has(hostId)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) pushSigning([full]);
					}
				};
				// A stop that a gateway went before carrying out: decided by a boot that went before taking it on (`starting`,
				// since `stopsAt`), or taken on and never finished (`stopping`, since `stopClaimedAt`). Running again, where its
				// machine may be, and owed the stop it was (`stopFor`), for the pass below to make. One this gateway is still
				// working on is left to it, as is one within its lease (its gateway may be at it).
				const handedBackStarting = new Set<string>();
				for (const state of ["starting", "stopping"] as const) {
					for (const summary of byState[state]) {
						const due = dueOf(summary);
						const since = state === "stopping" ? summary.stopClaimedAt : summary.stopsAt;
						if (due.remakeStop > at || pending.has(summary.id)) {
							if (state === "starting") continue;
							if (due.lease <= at && !pending.has(summary.id)) {
								const leased = await patchSandbox(summary.id, (current) =>
									current.state === "stopping" && current.stopClaimedAt === undefined
										? { ...current, stopClaimedAt: at }
										: undefined,
								).catch(() => undefined);
								if (leased !== undefined) latestSummaries.set(summary.id, sweepSummaryOf(leased));
							}
							await reconcileSigningIfDue(summary);
							continue;
						}
						const marker = (current: StoredSandbox) =>
							// One whose host was revoked under its boot (`strandOn`) isn't handed back as running.
							(current.strandedOn ?? []).length === 0 &&
							current.stopFor === summary.stopFor &&
							(state === "stopping" ? current.stopClaimedAt : current.stopsAt) === since;
						const handedBack = await transition(
							summary.id,
							state,
							(current) => ({
								...current,
								state: "running",
								stopsAt: at,
								stopFor: current.stopFor ?? current.stopAsked?.reason ?? ASKED_STOP_REASON,
								stopClaimedAt: undefined,
								// Its boot is over: running, its lease gone with it.
								booting: undefined,
								// The same machine: its guest agent's health (and why) as the stop found it.
								reason: current.health === "unresponsive" ? current.reason : undefined,
							}),
							marker,
						).catch(() => undefined);
						if (handedBack !== undefined && "moved" in handedBack) {
							if (state === "starting") handedBackStarting.add(summary.id);
							const movedSummary = sweepSummaryOf(handedBack.moved);
							latestSummaries.set(summary.id, movedSummary);
							byState.running.push(movedSummary);
							loaded.set(summary.id, Promise.resolve(handedBack.moved));
						} else if (state === "stopping") {
							await reconcileSigningIfDue(summary);
						}
					}
				}
				// Upgrades whose gateway has gone quiet (gone mid-upgrade), or whose outcome wasn't known: settled with their
				// backend, one under way on this gateway left to it. Creates whose answer was lost likewise, in the background, as
				// each may ask its host.
				for (const summary of byState.starting) {
					if (handedBackStarting.has(summary.id)) continue;
					if (pending.has(summary.id)) continue;
					const due = dueOf(summary);
					// One being made again on another host whose gateway went quiet (`recreating.heartbeatAt`) is settled as a create
					// is, then, where that settles nothing, tried again (`retryStaleRecreate`).
					if (due.recreate <= at) keepGoing(retryStaleRecreate(summary.id), "recreate");
					else if (due.settleCreate <= at) keepGoing(settleLostCreate(summary.id), "settle-create");
					// Ordinary boots (starts, resumes, recoveries) whose gateway has gone quiet: settled from what their host has,
					// in the background, as each may wait on its host. One with no lease (begun before leases were kept) gets one.
					if (due.lease <= at) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) {
							const leased = await leaseStart(full, at).catch(() => undefined);
							if (leased !== undefined) latestSummaries.set(summary.id, sweepSummaryOf(leased));
						}
					}
					if (due.settleStart <= at) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) keepGoing(settleStuckStart(full), "settle-start");
					}
					// Moves likewise: started outside the single-flight scan so a slow host RPC never stalls later ticks.
					if (due.settleMove <= at && !settling.has(summary.id)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) startSettlement(summary.id, () => settleStuckMove(full));
					}
					if (due.settleUpgrade <= at && !settling.has(summary.id)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) startSettlement(summary.id, () => settleStuckUpgrade(full));
					}
				}
				// A running sandbox's move whose sandbox exited meanwhile (`error`, its move left on it) and whose gateway has gone
				// quiet: settled as one starting is, its record left as the exit left it.
				for (const summary of byState.error) {
					const due = dueOf(summary);
					if (due.settleMove <= at && !pending.has(summary.id) && !settling.has(summary.id)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) startSettlement(summary.id, () => settleStuckMove(full));
					}
					// A delete whose host was away is retried once the host is connected again (#967).
					if (due.delete <= at && !pending.has(summary.id)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) keepGoing(finishOwedDelete(full), "owed-delete");
					}
					// A boot that failed after its backend let go of its memory, lately: as for a running one below, in case the
					// failure's own kill didn't finish.
					if (summary.memoryDroppedAt !== undefined && at - summary.memoryDroppedAt < DROPPED_SWEEP_MS) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) keepGoing(killDroppedOf(full), "dropped-commands");
					}
					await reconcileSigningIfDue(summary);
				}
				// Deletes whose gateway went while at them (`deleting` past their claim) are taken over too (#967). One begun by a
				// gateway from before a first try was claimed, which may be at it still, is given a claim to run out first.
				for (const summary of byState.deleting) {
					const due = dueOf(summary);
					if (pending.has(summary.id)) continue;
					if (due.lease <= at) {
						await patchSandbox(summary.id, (current) =>
							current.state === "deleting" && current.deleteOwed === undefined
								? { ...current, deleteOwed: { at, previousState: "deleting", claimedAt: at } }
								: undefined,
						).catch(() => undefined);
					}
					if (due.delete > at) continue;
					const full = await loadSandbox(summary.id);
					if (full !== undefined) keepGoing(finishOwedDelete(full), "owed-delete");
				}
				const startedStops: { readonly id: string; readonly work: Promise<void> }[] = [];
				for (const summary of byState.running) {
					const due = dueOf(summary);
					// A running sandbox's move whose gateway has gone quiet, as for one starting above.
					if (due.settleMove <= at && !pending.has(summary.id) && !settling.has(summary.id)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) startSettlement(summary.id, () => settleStuckMove(full));
						continue;
					}
					// A boot let go of its memory lately: any of its commands still running from before are killed, saying why, in
					// case the boot's own kill failed (a read of one does the same). Only lately, as each pass lists its commands.
					if (summary.memoryDroppedAt !== undefined && at - summary.memoryDroppedAt < DROPPED_SWEEP_MS) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) keepGoing(killDroppedOf(full), "dropped-commands");
					}
					// An egress update that didn't get through (its host away, a call that failed) is sent again, as it is now,
					// once its host is there: a later revision the host has taken already makes this one moot.
					if (
						backend.updateEgress !== undefined &&
						summary.egressRevision !== undefined &&
						(summary.egressApplied ?? Number.NEGATIVE_INFINITY) < summary.egressRevision &&
						!delivering.has(summary.id)
					) {
						connected ??= await connectedHosts();
						if (summary.hostId !== undefined && connected.has(summary.hostId)) {
							const full = await loadSandbox(summary.id);
							if (full !== undefined) pushEgress([full]);
						}
					}
					await reconcileSigningIfDue(summary);
					// Due: past its time, owed a stop (`stopFor`) whatever its time says, or gone its idle stop's time unused. A use
					// recorded before the stop moves it (`lastActiveAt`), or seen here and not yet stored, keeps it running:
					// `stopIfDue` asks again as it moves it.
					if (due.stop > at || pending.has(summary.id)) continue;
					connected ??= await connectedHosts();
					if (summary.hostId === undefined || !connected.has(summary.hostId)) continue;
					const full = await loadSandbox(summary.id);
					if (full?.state === "running") {
						const began = await stopIfDue(full, at);
						if (began !== undefined) {
							latestSummaries.set(summary.id, sweepSummaryOf(began.stopping));
							startedStops.push({ id: summary.id, work: began.work });
						}
					}
				}
				// Each template's cache, against the hosts' runtimes as they are now, in the background (one pass at a time).
				keepGoing(templates.reconcileAll(), "templates");
				expireSnapshots();
				sweepDeletedEgress();
				sweepExpired();
				sweepUsageClaims();
				// If this sweep started any stops, let quick completions or immediate refusals settle (one macrotask turn,
				// never blocking on a slow host) so the returned deadline reflects whether the stop completed or was handed
				// back overdue.
				if (startedStops.length > 0) {
					await Promise.race([
						Promise.all(startedStops.map((entry) => entry.work.catch(() => undefined))),
						new Promise<void>((resolve) => setTimeout(resolve, 0)),
					]);
					for (const entry of startedStops) {
						const current = await store.sandboxes.get(entry.id);
						if (current !== undefined && current.state in byState) {
							latestSummaries.set(entry.id, sweepSummaryOf(current));
						} else {
							latestSummaries.delete(entry.id);
						}
					}
				}
				const owed = [...latestSummaries.values()].flatMap((summary) => Object.values(dueOf(summary)));
				return soonestWake([...owed, ...evacuations.map(evacuationDue)], SWEEP_AGAIN_MS, now());
			};
			if (sweeping !== undefined) return sweeping;
			const pass = run().finally(() => {
				if (sweeping === pass) sweeping = undefined;
			});
			sweeping = pass;
			const next = await pass;
			if (!scanOnly) await Promise.all(settlements);
			return next;
		},

		async runDuties(options) {
			if (closed.aborted) return undefined;
			const settleMs = options?.settleMs;
			const captured = settleMs === undefined ? undefined : work.capture();
			const sweep: Duty = {
				name: "the sweep",
				run: () => service.sweep({ scanOnly: true }),
				againMs: SWEEP_AGAIN_MS,
			};
			try {
				return await runDuties([sweep, ...otherDuties], now, { wakeAt: wakeLater });
			} finally {
				if (captured !== undefined && settleMs !== undefined) {
					await captured.settle(settleMs);
				}
			}
		},

		publishTemplateBase: (input) => templates.publishTemplateBase(input),
		sampleUsage,
		recordUsage,
		sandboxEnv,
		protectedTable,
		signingKey,

		recordBases: imagePatching.recordBases,
		recordSnapshotSizes,
		recordEgress,
		recordSigning,

		async close() {
			stopFlushing();
			work.close();
			stopWaiting();
			await sweeping?.catch(() => undefined);
			await live.close();
			await idle();
		},

		bundleForHost: servedMounts.bundleForHost,
		bucketSourceForHost: servedMounts.bucketSourceForHost,

		async reportMounts(hostId, sandboxId, statuses, mountsAt) {
			// Kept even with mounts off now: a sandbox made while they were on still has them.
			await reportMountStatuses(store, hostId, sandboxId, statuses, mountsAt);
		},

		reportHealth,

		reportExit,
		reportHostConnection,
		sweepHost,
		reportSandboxLost,

		async poolSync(poolId) {
			return (await store.pools.get(poolId))?.sync === true;
		},

		async poolPlacement(poolId) {
			const pool = await store.pools.get(poolId);
			if (pool === undefined) return undefined;
			return {
				...(pool.vcpusPerCpu === undefined ? {} : { vcpusPerCpu: pool.vcpusPerCpu }),
				...(pool.placement === "balanced" ? { balanced: true } : {}),
			};
		},

		async poolPlacements(poolIds) {
			const unique = [...new Set(poolIds)];
			const result = new Map<string, { readonly vcpusPerCpu?: number; readonly balanced?: boolean }>();
			if (unique.length === 0) return result;
			for (const pool of await store.pools.list(undefined, { id: unique })) {
				result.set(pool.id, {
					...(pool.vcpusPerCpu === undefined ? {} : { vcpusPerCpu: pool.vcpusPerCpu }),
					...(pool.placement === "balanced" ? { balanced: true } : {}),
				});
			}
			return result;
		},

		recordHoldings: async (hostId, at, report) => {
			const changed = await diskHolders.recordHoldings(hostId, at, report);
			if (changed && (report.objects?.template !== undefined || report.objects?.rootfs !== undefined)) {
				templates.markDirty();
			}
		},
		locateDisk: (hostId, request) => diskHolders.locate(hostId, request),
		grantFetch: (grant) => diskHolders.grant({ ...grant, from: [...grant.from] }),
		grantPublicKey: async () => (await diskHolders.keys())?.current.publicKey,
		grantKeys: async () => {
			const keys = await diskHolders.keys();
			return keys === undefined
				? undefined
				: [keys.current, ...(keys.next === undefined ? [] : [keys.next]), ...keys.retired];
		},

		serveFileUrl: servedMounts.serveFileUrl,

		idle,
	};
	return service;
}
