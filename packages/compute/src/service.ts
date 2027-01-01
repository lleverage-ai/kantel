/**
 * The compute plane's handlers: one per route of `@kantel/api`'s `computeRoutes`, over a `ComputeStore` and a
 * `SandboxBackend`. The service keeps every record (accounts, sandboxes and their lifecycle, commands, snapshots, keys,
 * webhooks, telemetry, hosts) and asks the backend only for machines and bytes.
 *
 * Each subject is a module of its own, which takes what it needs and gives what others ask of it (`createCommands`,
 * `createUsage`, `createEgress` and the rest); this one makes them, gives them each other and joins their routes. So is
 * each thing a sandbox goes through: how it is made or forked, starts, stops, moves, is upgraded and is made again
 * (`creates.ts`, `starts.ts` over `boots.ts`, `stop-routes.ts` over `stops.ts`, `moves.ts`, `upgrades.ts`,
 * `recreations.ts`), and the sweep that finishes what a gateway left (`sweep.ts`).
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

import type { PublicComputeRoutes, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { createAccountDeletion } from "./account-deletion.ts";
import { createAccountFence } from "./account-fence.ts";
import { createAccounts } from "./accounts.ts";
import { createActivity } from "./activity.ts";
import type { Principal } from "./auth.ts";
import { createBoots } from "./boots.ts";
import { createCaller } from "./caller.ts";
import { createSandboxClaims } from "./claims.ts";
import { createCommands } from "./commands.ts";
import { createCreates } from "./creates.ts";
import { createCredentials } from "./credentials.ts";
import { createDiskHolders } from "./disk-holders.ts";
import { createDuties } from "./duties.ts";
import { createEgress } from "./egress.ts";
import { checkVariableName, normaliseGrants } from "./environment-forms.ts";
import { createEnvironmentSetup } from "./environment-setup.ts";
import { createEnvironments } from "./environments.ts";
import { createEvacuations } from "./evacuations.ts";
import { createEvents } from "./events.ts";
import { createExpiry } from "./expiry.ts";
import { createFailures } from "./failures.ts";
import { createFileUrls } from "./file-urls.ts";
import { createGuestCalls } from "./guest-calls.ts";
import { createHostAdmin } from "./host-admin.ts";
import { createHostAnswers } from "./host-answers.ts";
import { createHostRegistry } from "./host-registry.ts";
import { createHostReports } from "./host-reports.ts";
import { createIdempotency } from "./idempotency.ts";
import { createImagePatching } from "./image-patching.ts";
import { createLiveFeed } from "./live.ts";
import { createLosses } from "./losses.ts";
import { createLostHosts } from "./lost-hosts.ts";
import { createMakers } from "./makers.ts";
import { createMounts, NO_MOUNTS } from "./mounts-service.ts";
import { createMoves } from "./moves.ts";
import { START_HOLD_MS, START_POLL_MS } from "./not-running.ts";
import { createPolicyChanges } from "./policy-changes.ts";
import { createPoolHandlers, createPoolRecords } from "./pools.ts";
import { createRecreations } from "./recreations.ts";
import { createRunnerAdapter } from "./runner-adapter.ts";
import { createRunnerIntegrations } from "./runner-integrations.ts";
import { createRunnerPlacing } from "./runner-placing.ts";
import { createSandboxAccess } from "./sandbox-access.ts";
import { createSandboxRecords, neverPlaced } from "./sandbox-records.ts";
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
import { createSweep } from "./sweep.ts";
import { createTemplateChanges } from "./template-changes.ts";
import { createTemplateService } from "./templates.ts";
import { createUpgrades } from "./upgrades.ts";
import { createProxyReader } from "./upstream-credentials.ts";
import { createUsage, type RateTable } from "./usage.ts";
import { createWakes } from "./wakes.ts";
import { createWatchedStore } from "./watched-store.ts";
import { createGatewayWork } from "./work.ts";

export { hostExitReason } from "./host-reports.ts";
export { BASE_IMAGE_VERSIONS_LISTED } from "./image-patching.ts";
export type { ComputeService, ComputeServiceOptions } from "./service-types.ts";
export { AUTO_STOP_REASON, IDLE_STOP_REASON, SNAPSHOT_COPIES_EVERY_MS } from "./sweep.ts";

/** A placeholder until real pricing exists: rough figures so the console has something to show. */
export const PLACEHOLDER_RATES: RateTable = {
	currency: "USD",
	microvmPerVcpuHour: 0.0075,
	microvmPerGbHour: 0.00125,
	isolatePerGbHour: 0.02,
};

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

/**
 * The compute plane's handlers over a store and a backend: its parts, each made after those it needs, and their routes.
 */
export function createComputeService(options: ComputeServiceOptions): ComputeService {
	const { backend, dispatcher, exporter, outbound, secrets, now } = options;
	const live = createLiveFeed({
		now,
		...(options.liveRelay === undefined ? {} : { relay: options.liveRelay }),
	});
	// Whoever changes a sandbox, its watchers, the deployment's wakes and the runner broker hear of it (`watched-store.ts`).
	const watched = createWatchedStore({ store: options.store, now, live });
	const { store } = watched;

	const limits = options.limits ?? {};
	const records = createSandboxRecords({
		store,
		now,
		...(limits.concurrentSandboxes === undefined ? {} : { activeLimit: limits.concurrentSandboxes }),
	});
	const { insertWithinCapacity } = records;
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
	/** What most parts are made with: each one's options say which of it it uses. */
	const base = { store, backend, now, work };
	const { keepGoing, idle } = work;

	const { once } = createIdempotency({
		store,
		now,
		...(sealer === undefined ? {} : { sealer }),
		requireSealer,
	});
	const expiry = createExpiry({ store, now, work });

	const activity = createActivity({ store, now, work });
	const { noteActivity, stopFlushing } = activity;

	// When the deployment is next to wake (`wakes.ts`).
	const wakes = createWakes({
		...(options.wakeAt === undefined ? {} : { wakeAt: options.wakeAt }),
		backend,
		now,
		sandboxes: watched,
		activity,
	});
	const { wake } = wakes;

	// The hosts, in their pools, and which a sandbox may go on (`pools.ts`, `host-registry.ts`).
	const pools = createPoolRecords({ store, now });
	const templateChanges = createTemplateChanges();
	const hostRegistry = createHostRegistry({
		...base,
		pools,
		templates: templateChanges,
		...(options.sharedHosts === undefined ? {} : { sharedHosts: options.sharedHosts }),
		...(options.accountHosts === undefined ? {} : { accountHosts: options.accountHosts }),
		...(options.requireConfinedVms === undefined ? {} : { requireConfinedVms: options.requireConfinedVms }),
	});
	const { ensureHosts, buildHosts, requireAccountHosts, hostMeshAddress } = hostRegistry;

	// Which hosts hold which disk versions, and grants to fetch them from each other (`disk-holders.ts`).
	const diskHolders = createDiskHolders({
		store,
		now,
		stickyDisks: options.stickyDisks === true,
		templates: options.templates === true,
		sealer,
		hosts: ensureHosts,
		meshAddress: (hostId) => hostMeshAddress.get(hostId),
		reportGraceMs: STICKY_REPORT_GRACE_MS,
		// Connected hosts are told at once; the hosts service's check on their heartbeats makes good a telling missed.
		keysChanged: () => {
			if (backend.diskSync !== undefined) keepGoing(backend.diskSync.grantKeysChanged(), "grant-keys");
		},
		// A copy of a saved snapshot the catalogue no longer has, whatever became of its record: deleted from its host.
		deleteSnapshotCopy: (hostId, objectId) => backend.deleteSnapshot(`${hostId}/${objectId}`),
	});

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
	const { sandboxFor, requireRunning, stillAllowed } = access;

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
	const { saying, sayingOfSnapshot, emit } = events;

	// Work that failed, as its sandbox's record says it (`failures.ts`).
	const failures = createFailures({ records, saying });

	// What hosts and sandboxes use, and what it costs (`usage.ts`).
	const usage = createUsage({
		...base,
		rates,
		limits,
		records,
		access,
		emit,
		hosts: hostRegistry,
	});
	const { recordUsage, sampleUsage, waitingSummaries } = usage;

	// Sandboxes as the API answers them (`sandbox-view.ts`).
	const views = createSandboxViews({ store, now, rates, hosts: hostRegistry, usage, baseView });
	const { sandboxView } = views;

	// Sticky disks (`sticky-disks.ts`).
	const stickyDisks = createStickyDisks({
		...base,
		...(options.stickyDisks === undefined ? {} : { stickyDisks: options.stickyDisks }),
		...(options.templates === undefined ? {} : { templates: options.templates }),
		hosts: hostRegistry,
		access,
		diskHolders,
		once,
	});

	// Snapshots' bytes on their hosts (`snapshot-bytes.ts`).
	const snapshotBytes = createSnapshotBytes({
		...base,
		...(options.snapshotExpiry === undefined ? {} : { snapshotExpiry: options.snapshotExpiry }),
		...(options.snapshotExpiryDelayMs === undefined ? {} : { snapshotExpiryDelayMs: options.snapshotExpiryDelayMs }),
		hosts: hostRegistry,
		diskHolders,
		neverPlaced,
	});
	const { recordSnapshotSizes } = snapshotBytes;

	// What may still be made in an account being deleted (`account-fence.ts`).
	const fence = createAccountFence({ store, now, records, snapshotBytes });
	const { takesNew } = fence;

	// Signed file URLs (`file-urls.ts`).
	const fileUrls = createFileUrls({
		store,
		backend,
		now,
		publicUrl: (request) => (options.publicUrl ?? new URL(request.url).origin).replace(/\/+$/, ""),
		apiBasePath,
		access,
	});

	/** Mounts, bundles, bucket sources and archives, when the deployment turned them on. */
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
					sandboxFor,
					requireRunning,
					accountOpen: takesNew,
					once,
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
		...base,
		startPollMs,
		live,
		access,
		makers,
		activity,
		fence,
		once,
	});
	const { stopWaiting } = commands;

	// Snapshots (`snapshots.ts`).
	const snapshots = createSnapshots({
		...base,
		limits,
		records,
		access,
		hosts: hostRegistry,
		diskHolders,
		snapshotBytes,
		fence,
		makers,
		once,
		sayingOfSnapshot,
		fileEntry,
		baseView,
	});

	// Stops, pauses and deletes (`stops.ts`).
	const stops = createStops({
		...base,
		records,
		claims,
		commands,
		snapshots,
		snapshotBytes,
		fence,
		makers,
		failures,
		saying,
	});
	const { beginStop } = stops;

	// Accounts' proxy settings, to use. A change it makes of them reaches sandboxes as any other (`policy`, below).
	const readProxy = createProxyReader({
		store,
		secrets,
		policy: { changing: (what, write) => policy.changing(what, write) },
	});

	// Sandboxes' egress and Git signing (`egress.ts`).
	const egress = createEgress({
		...base,
		secrets,
		readProxy,
		requireSealer,
		records,
		fence,
		emit,
		beginStop,
		wake,
	});
	const { egressFor, protectedTable, signingKey, recordEgress, recordSigning } = egress;

	// Changes to what sandboxes' egress is made of, and that each reaches them (`policy-changes.ts`).
	const policy = createPolicyChanges({ ...base, records, egress, wake });

	// Environments' set-up in a sandbox that runs (`environment-setup.ts`).
	const environmentSetup = createEnvironmentSetup({ store, backend, requireSealer, records, egress, emit, now });
	const { provision } = environmentSetup;

	// Environments (`environments.ts`).
	const environments = createEnvironments({
		...base,
		secrets,
		readProxy,
		requireSealer,
		records,
		access,
		egress,
		policy,
		once,
		emit,
		provision,
	});
	const { sandboxEnv } = environments;

	// Templates: their routes, their snapshot cache's builds (tracked, so `idle()` waits for them) and a create's start.
	const templates = createTemplateService({
		store,
		backend,
		now,
		changes: templateChanges,
		enabled: options.templates === true,
		keepGoing,
		buildHosts,
		// In its pool's mesh, with the pool's sync on, as the latest read of the hosts says.
		takesCopies: (hostId) => hostMeshAddress.has(hostId),
		buildEgress: async (accountId, grants) => (await egressFor(accountId, { grants, env: {} })).egress,
		normaliseGrants,
		checkVariableName,
		checkResources: (resources) => checkShape("microvm", resources),
		actorOf,
		once,
	});

	// Boots (`boots.ts`).
	const boots = createBoots({
		...base,
		records,
		claims,
		hosts: hostRegistry,
		commands,
		egress,
		environmentSetup,
		snapshots,
		snapshotBytes,
		stickyDisks,
		failures,
		saying,
	});

	// Moves between hosts (`moves.ts`).
	const moves = createMoves({
		...base,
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
	const { moveToHost } = moves;

	// Isolates' upgrades to microVMs (`upgrades.ts`).
	const upgrades = createUpgrades({
		...base,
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

	// How a loss ends (`losses.ts`), lost creates, and lost sandboxes made again (`recreations.ts`).
	const losses = createLosses({ store, commands, snapshotBytes, emit });
	const recreations = createRecreations({
		...base,
		...(options.sharedHosts === undefined ? {} : { sharedHosts: options.sharedHosts }),
		records,
		claims,
		hosts: hostRegistry,
		losses,
		egress,
		snapshotBytes,
		stickyDisks,
		boots,
		failures,
		stops,
		environmentSetup,
		saying,
		emit,
	});

	// Lost hosts and their sandboxes (`lost-hosts.ts`).
	const lostHosts = createLostHosts({
		...base,
		...(options.hostLostAfterMs === undefined ? {} : { hostLostAfterMs: options.hostLostAfterMs }),
		records,
		hosts: hostRegistry,
		losses,
		recreations,
	});
	const { reportSandboxLost } = lostHosts;

	// Sandboxes' lists, and what changes of their records alone (`sandbox-routes.ts`).
	const sandboxRoutes = createSandboxRoutes({
		...base,
		apiBasePath,
		rates: options.rates,
		records,
		access,
		hosts: hostRegistry,
		makers,
		snapshots,
		usage,
		views,
		once,
	});

	// Creates and forks (`creates.ts`).
	const creates = createCreates({
		...base,
		records,
		claims,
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
		insertWithinCapacity,
		sandboxView,
	});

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

	// GitHub Actions runners: their kinds' pools, and the broker (`runner-placing.ts`, `runner-adapter.ts`).
	const runnerSettings = options.githubRunners;
	const placing = createRunnerPlacing({
		store,
		...(runnerSettings === undefined ? {} : { runnerSettings }),
		hosts: hostRegistry,
		pools,
		stickyDisks,
	});
	const runners = createRunnerAdapter({
		store,
		now,
		...(runnerSettings === undefined ? {} : { runnerSettings }),
		requireSealer,
		work,
		sandboxes: watched,
		wakes,
		hosts: hostRegistry,
		access,
		activity,
		commands,
		stickyDisks,
		creates,
		sandboxRoutes,
		stopRoutes,
		placing,
	});
	const { githubRunners, wakeRunners, runnerPass, tellRunnersOfHost } = runners;

	// Hosts, for whoever administers them (`host-admin.ts`).
	const hostAdmin = createHostAdmin({
		...base,
		...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }),
		...(options.hostJoinCommand === undefined ? {} : { hostJoinCommand: options.hostJoinCommand }),
		records,
		hosts: hostRegistry,
		pools,
		templates,
		diskHolders,
		snapshotBytes,
		usage,
		wake,
		once,
		fence,
		saying,
		tellRunnersOfHost,
	});
	const { changeHost, publicUrlView } = hostAdmin;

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
		placing,
		templates,
		stickyDisks,
		fence,
		makers,
		publicUrlView,
		once,
		wake: wakeRunners,
	});
	const { poolRunners, githubWebhook } = runnerIntegrations;

	// Pools' routes (`pools.ts`).
	const poolHandlers = createPoolHandlers({
		store,
		now,
		pools,
		hosts: ensureHosts,
		syncChanged: async (poolId, sync) => {
			await backend.diskSync?.poolChanged(poolId, { sync });
		},
		requireAccountHosts,
		once,
		...(runnerSettings === undefined ? {} : { runners: poolRunners }),
	});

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
		...base,
		hosts: hostRegistry,
		access,
		changeHost,
		moveToHost,
		wake,
	});

	// Deletions of people and organisations, and members' departures (`account-deletion.ts`).
	const accountDeletion = createAccountDeletion({
		...base,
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
		forgetGithubRunners: githubRunners.forgetAccount,
	});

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
			stickyDisks: options.stickyDisks === true,
			templates: templates.enabled,
			images: options.baseImages !== undefined,
			githubRunners: runnerSettings !== undefined,
		},
		accounts,
		hosts: hostRegistry,
	});

	// What hosts report (`host-reports.ts`), and ask for (`host-answers.ts`).
	const hostReports = createHostReports({
		...base,
		live,
		records,
		wakes,
		commands,
		stops,
		lostHosts,
		diskHolders,
		snapshotBytes,
		templates: templateChanges,
		saying,
		tellRunnersOfHost,
	});
	const hostAnswers = createHostAnswers({ store, diskHolders });

	// The sweep, and every other duty (`sweep.ts`, `duties.ts`).
	const sweep = createSweep({
		...base,
		records,
		activity,
		wakes,
		hosts: hostRegistry,
		egress,
		policy,
		commands,
		boots,
		stops,
		moves,
		upgrades,
		recreations,
		lostHosts,
		hostAdmin,
		evacuations,
		snapshotBytes,
		stickyDisks,
		templates,
		usage,
		expiry,
	});
	const duties = createDuties({
		now,
		work,
		dispatcher,
		secrets,
		wakes,
		lostHosts,
		hostAdmin,
		deletion: accountDeletion,
		runnerPass,
		sweep,
	});

	const publicHandlers: RouteHandlers<PublicComputeRoutes, undefined> = {
		...credentials.publicHandlers,
	};

	const handlers: RouteHandlers<SignedInComputeRoutes, Principal> = {
		...credentials.handlers,
		...caller,
		...accounts.handlers,
		...usage.handlers,
		...sandboxRoutes.handlers,
		...creates.handlers,
		...startHandlers,
		...stopRoutes.handlers,
		...upgrades.handlers,
		...moves.handlers,
		...commands.handlers(upgrades.upgradeIsolate),
		...guestCalls.handlers,
		...fileUrls.handlers,
		...snapshots.handlers,
		...environments.handlers,
		...events.handlers,
		...stickyDisks.handlers,
		...runnerIntegrations.handlers,
		...hostAdmin.handlers,
		...evacuations.handlers,
		...imagePatching.handlers,
		...templates.handlers,
		...poolHandlers,
		...servedMounts.handlers,
	};

	imagePatching.readFirst(handlers);

	return {
		handlers,
		publicHandlers,
		stillAllowed,

		noteActivity,

		portNotRunning: sandboxRoutes.portNotRunning,
		githubWebhook,

		sweep: sweep.sweep,
		sweepHost: sweep.sweepHost,
		...duties,
		...hostReports,
		...hostAnswers,

		publishTemplateBase: (input) => templates.publishTemplateBase(input),
		sampleUsage,
		recordUsage,
		waitingSummaries,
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
			await sweep.settled();
			await live.close();
			await idle();
		},

		bundleForHost: servedMounts.bundleForHost,
		bucketSourceForHost: servedMounts.bucketSourceForHost,

		reportSandboxLost,

		serveFileUrl: fileUrls.serveFileUrl,

		idle,
	};
}
