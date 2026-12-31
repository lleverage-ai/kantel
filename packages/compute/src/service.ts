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

import type { computeSchema, PublicComputeRoutes, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { createAccountDeletion } from "./account-deletion.ts";
import { createAccountFence } from "./account-fence.ts";
import { createAccounts } from "./accounts.ts";
import { createActivity } from "./activity.ts";
import { cleanupPrincipal, liveKeyPrincipal, type Principal } from "./auth.ts";
import { createBoots } from "./boots.ts";
import { createCaller } from "./caller.ts";
import { createSandboxClaims } from "./claims.ts";
import { createCommands } from "./commands.ts";
import { createCreates } from "./creates.ts";
import { createCredentials } from "./credentials.ts";
import { createDiskHolders } from "./disk-holders.ts";
import { NEVER } from "./due.ts";
import { createDuties } from "./duties.ts";
import { createEgress } from "./egress.ts";
import { checkVariableName, normaliseGrants } from "./environment-forms.ts";
import { createEnvironmentSetup } from "./environment-setup.ts";
import { createEnvironments } from "./environments.ts";
import { createEvacuations } from "./evacuations.ts";
import { createEvents } from "./events.ts";
import { createExpiry } from "./expiry.ts";
import { createGithubApp } from "./github-app.ts";
import { createGithubRunners, RUNNER_LABEL, WAITING_REASONS } from "./github-runners.ts";
import { createGuestCalls } from "./guest-calls.ts";
import { createHostAdmin } from "./host-admin.ts";
import { createHostAnswers } from "./host-answers.ts";
import { createHostRegistry } from "./host-registry.ts";
import { createHostReports } from "./host-reports.ts";
import { createIdempotency } from "./idempotency.ts";
import { createImagePatching } from "./image-patching.ts";
import { createLiveFeed, watchSandboxes } from "./live.ts";
import { createLostHosts } from "./lost-hosts.ts";
import { createMakers } from "./makers.ts";
import { createMounts, NO_MOUNTS } from "./mounts-service.ts";
import { createMoves } from "./moves.ts";
import { START_HOLD_MS, START_POLL_MS } from "./not-running.ts";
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
import type { ComputeStore, StoredSandbox } from "./store.ts";
import { createSweep } from "./sweep.ts";
import { createTemplateService } from "./templates.ts";
import { createUpgrades } from "./upgrades.ts";
import { createUsage, type RateTable } from "./usage.ts";
import { createWakes } from "./wakes.ts";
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
		activity,
	});
	const { wake, wakeForSandbox } = wakes;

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
	const { ensureHosts, requireHosts, requireAccountHosts, hostMeshAddress } = hostRegistry;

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
	const { recordUsage, sampleUsage } = usage;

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
	const { commitStickyDisk } = stickyDisks;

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
	const { keepCopiesOf, recordSnapshotSizes } = snapshotBytes;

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
	const { reconciledCommands, runCommandOnce, stopWaiting } = commands;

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
	const { egressFor, protectedTable, signingKey, recordEgress, recordSigning } = egress;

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
	const { moveToHost } = moves;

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
	const { beginStop } = stops;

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
	const { reportSandboxLost } = lostHosts;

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
		apiBasePath,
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

	// What hosts report (`host-reports.ts`), and ask for (`host-answers.ts`).
	const hostReports = createHostReports({
		store,
		backend,
		now,
		live,
		work,
		records,
		wakes,
		commands,
		stops,
		lostHosts,
		diskHolders,
		templates,
		saying,
		tellRunnersOfHost,
	});
	const hostAnswers = createHostAnswers({ store, diskHolders });

	// The sweep, and every other duty (`sweep.ts`, `duties.ts`).
	const sweep = createSweep({
		store,
		backend,
		now,
		work,
		records,
		activity,
		wakes,
		hosts: hostRegistry,
		egress,
		commands,
		boots,
		stops,
		moves,
		upgrades,
		recreations,
		lostHosts,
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
		deletion: accountDeletion,
		runnerPass,
		sweep,
	});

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

		serveFileUrl: servedMounts.serveFileUrl,

		idle,
	};
}
