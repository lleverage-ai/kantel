/**
 * GitHub Actions runners (experimental, `KANTEL_GITHUB_RUNNERS`): the broker that answers a GitHub App's `workflow_job`
 * webhooks with ephemeral runners, as Blacksmith and Actions Runner Controller do.
 *
 * A queued job whose `runs-on` labels a pool matches is recorded as demand. Each pass makes runners until every queued
 * job of a pool (and, for a repository-scoped integration, of each repository) has one starting or waiting, up to the
 * pool's `maxRunners`: a microVM from the pool's template on the account's hosts, which, once running, is given a
 * just-in-time runner configuration and starts the runner. GitHub hands each runner one job with those labels, not
 * necessarily the one that called it up (any runner may take any matching job, as with ARC), so runners are counted
 * against the queue, never tied to a job until GitHub says which job one took (`in_progress`, by its name, which is its
 * sandbox's ID). The job's `completed` ends its runner.
 *
 * When no host has room (or the account is at its limit), the create is refused or the sandbox ends in `error` with that
 * placement reason: the runner is dropped, the job stays queued, and the kinds that use those hosts wait for a sign of
 * room there (`freed`) or, with none, look for it a runner at a time (`runner-room.ts`). A kind that fails for a reason
 * of its own (its registration, its template) waits on its own, longer each time (`failed`), whatever room there is.
 * GitHub keeps a job queued for a day and sends its webhook once, so this queue is what remembers that the job needs a
 * runner.
 *
 * A webhook can still go missing: the control plane was restarting or busy when GitHub sent it, or no kind had the job's
 * labels at that moment (a kind moved between pools by removing it from one and then adding it to another). So every
 * `RECONCILE_EVERY_MS`, in the background after a pass, the broker reconciles with GitHub (`startReconcile`): it lists
 * the queued jobs of each repository the integration serves, through the App installation's token, and records any a
 * kind takes that it doesn't know of yet, as the `queued` webhook would have. It reads conditionally, so a list that
 * hasn't changed costs no rate limit, and it leaves a quarter of the installation's hourly limit for registering and
 * removing runners. It also asks GitHub to send again, once each, the App's failed `workflow_job` deliveries.
 *
 * The rules that keep runners from leaking or doubling up:
 *
 * - One gateway at a time runs an integration's pass: it holds a lease on the integration record (`lease`), taken and
 *   renewed with a conditional update, and on one gateway passes run one after another, merged (`serialPass`). So two
 *   never count the same queue and both make its runners, nor register one sandbox twice. A webhook only records, and
 *   answers without waiting for the pass it starts.
 * - A runner's record goes only once its sandbox is confirmed gone and its runner on GitHub is confirmed gone or never
 *   made (`end`). A step that fails leaves the record `ending`, and a later pass tries again, after a wait that doubles
 *   with each failure (`endRetryDelay`). A runner that GitHub may have registered without the broker learning its ID
 *   (`registering`, then a failure or a crash) is looked up by its name, which is its sandbox's ID.
 * - Ending a runner uses the integration's key whether or not it is still live (`cleanupPrincipalOf`): revoking the key
 *   stops new runners, never the deletion of the ones it made.
 * - A sandbox read that fails for any reason but its absence changes nothing: the runner is looked at again next pass.
 * - A job's record moves only forward (queued, in progress, completed), whichever order its webhooks arrive in.
 * - A deleted integration is kept, `retiringAt`, until its runners have ended, and hidden meanwhile.
 *
 * Runners act through an API key the integration makes for itself: its sandboxes are that key's, and every limit and
 * check a create has applies to them.
 *
 * This module's parts: `runner-records.ts` (what it keeps), `runner-apps.ts` (integrations' GitHub Apps and secrets),
 * `runner-lease.ts` (a pass's hold on an integration), `runner-jobs.ts` (what a job's news does to its record and
 * runner), `runner-ends.ts` (a runner's end), `runner-reconcile.ts` (the queue compared with GitHub's) and
 * `runner-views.ts` (what the API answers).
 */
import type { computeSchema } from "@kantel/api";
import { isKantelError, placementReasonOf } from "@kantel/contracts";
import type { KeyPrincipal } from "./auth.ts";
import { leaseLapsed } from "./claims.ts";
import { type GithubApp, type RunnerScope, verifyGithubSignatureWithKey } from "./github-app.ts";
import { checkGithubApp } from "./github-runners-check.ts";
import { createRunnerApps, type RunnerApps } from "./runner-apps.ts";
import { createRunnerEnds } from "./runner-ends.ts";
import { createRunnerJobs } from "./runner-jobs.ts";
import { createRunnerLeases, type Lease, LeaseLost, withWait } from "./runner-lease.ts";
import { createRunnerReconcile } from "./runner-reconcile.ts";
import {
	ACTIVE_JOB_STATES,
	ACTIVE_TICK_MS,
	DEFAULT_MAX_RUNNERS,
	demandKey,
	IDLE_TICK_MS,
	JOB_CHECK_EVERY_MS,
	jobRecordId,
	ownedBy,
	poolFor,
	poolServes,
	QUEUED_JOB_TTL_MS,
	RUNNER_LABEL,
	RUNNER_POOL_LABEL,
	type RunnerPool,
	registeredBy,
	runnerLabels,
	type StoredGithubRunnerJob,
	type StoredGithubRunnerMachine,
	type StoredGithubRunners,
} from "./runner-records.ts";
import { asLarge, hadTurn, hostsKey, ran, type StoredWait, signed, spent, type Turn, turnOf } from "./runner-room.ts";
import type { RunnerSandboxes } from "./runner-sandboxes.ts";
import { createRunnerViews, type RunnerViews } from "./runner-views.ts";
import type { Sealer } from "./secrets.ts";
import type { ComputeStore } from "./store.ts";
import { messageOf } from "./util.ts";

export { END_GIVE_UP_MS, END_RETRY_FIRST_MS, END_RETRY_MAX_MS, endRetryDelay } from "./runner-ends.ts";
export { FAILED_RETRY_FIRST_MS, FAILED_RETRY_MAX_MS, LEASE_MS, LEASE_RENEW_MS } from "./runner-lease.ts";
export { RECONCILE_EVERY_MS, STALE_QUEUED_CHECK_MS } from "./runner-reconcile.ts";
export {
	ACTIVE_TICK_MS,
	DEFAULT_MAX_RUNNERS,
	type GithubRunnersStore,
	IDLE_TICK_MS,
	JOB_CHECK_EVERY_MS,
	newGithubRunnersId,
	poolFor,
	poolServes,
	QUEUED_JOB_TTL_MS,
	RUNNER_LABEL,
	RUNNER_POOL_LABEL,
	type RunnerPool,
	type RunnerStickyDisk,
	runnerLabels,
	type StoredGithubRunnerJob,
	type StoredGithubRunnerMachine,
	type StoredGithubRunners,
} from "./runner-records.ts";
export type { RunnerSandboxes } from "./runner-sandboxes.ts";
export { ENDED_JOBS_SHOWN, kindView, poolView } from "./runner-views.ts";

export const DEFAULT_TIMEOUT_MINUTES = 360;
/**
 * Commands run as the sandbox's default user (`user`, with passwordless sudo on Kantel's images), not root, and
 * `runuser` needs root, so `sudo` comes first. `sudo` resets the environment, and a sandbox reaches the internet only
 * through its egress proxy (`HTTPS_PROXY` and the rest; it has no DNS of its own), so those are kept: without them the
 * runner can't resolve GitHub's hosts and never connects.
 */
export const DEFAULT_RUNNER_COMMAND =
	"sudo -n --preserve-env=HTTP_PROXY,HTTPS_PROXY,NO_PROXY,http_proxy,https_proxy,no_proxy,NODE_USE_ENV_PROXY " +
	'runuser -u runner -- /home/runner/actions-runner/run.sh --jitconfig "$KANTEL_RUNNER_JITCONFIG"';
/** How long a runner may take from its create to running before it is given up on. */
export const BOOT_TIMEOUT_MS = 15 * 60_000;
/** How long a registration may stay unfinished before the runner is ended (its gateway died part-way). */
export const REGISTER_TIMEOUT_MS = 2 * 60_000;
/** How long a runner waits for a job it was made for before, with nothing queued that it could take, it is removed. */
export const IDLE_GRACE_MS = 2 * 60_000;
/** How long an ended job's record is kept, for the list. */
export const ENDED_JOB_TTL_MS = 3 * 24 * 3_600_000;
/** How often expired ended jobs are pruned per integration, and how many each pass deletes at most. */
const JOB_PRUNE_EVERY_MS = 5 * 60_000;
const JOB_PRUNE_BATCH = 500;
/** How often a webhook delivery writes `lastWebhookAt` to the integration's record when nothing else on it changed. */
export const LAST_WEBHOOK_EVERY_MS = 60_000;
/**
 * How often a pass scans the account's undeleted sandboxes for orphaned runner sandboxes (a create whose machine record
 * was never written). Retiring integrations always sweep unconditionally with `minAgeMs = 0`.
 */
export const ORPHAN_SWEEP_EVERY_MS = 5 * 60_000;
/** How old an unrecorded runner sandbox must be before a live integration's orphan sweep deletes it. */
export const ORPHAN_MIN_AGE_MS = 60_000;
/** How often a waiting queue is logged (`logQueue`). */
export const QUEUE_LOG_EVERY_MS = 60_000;
/** The largest webhook body read: a `workflow_job` delivery is a few kilobytes. */
export const MAX_WEBHOOK_BYTES = 1024 * 1024;
/** The most runners a pass makes for one pool. */
const CREATES_PER_PASS = 10;
/** Placement reasons that mean "no room now": the job waits, as does every kind that needs as much of those hosts. */
export const WAITING_REASONS: ReadonlySet<string> = new Set([
	"insufficient_capacity",
	"account_limit",
	"no_host",
	"no_host_with_labels",
	"host_unavailable",
]);
/** Why an idle runner whose command is over is ended. */
const COMMAND_ENDED = "its runner's command ended";
const JOB_ORDER: { readonly [state in computeSchema.GithubRunnerJobState]: number } = {
	ignored: 0,
	queued: 1,
	in_progress: 2,
	completed: 3,
};

export interface GithubRunnersOptions {
	readonly store: Pick<
		ComputeStore,
		| "githubRunners"
		| "githubRunnerJobs"
		| "githubRunnerMachines"
		| "listRecentGithubRunnerJobs"
		| "pruneGithubRunnerJobs"
	>;
	readonly now: () => number;
	readonly sealer: () => Sealer;
	readonly sandboxes: RunnerSandboxes;
	/** The key's principal while it is live (`liveKeyPrincipal`): what makes runners. */
	readonly principalOf: (keyId: string) => Promise<KeyPrincipal | undefined>;
	/** The key's principal revoked or not, while its record exists: what ends runners. */
	readonly cleanupPrincipalOf: (keyId: string) => Promise<KeyPrincipal | undefined>;
	readonly github: (credentials: { readonly appId: number; readonly privateKey: string }) => GithubApp;
	/** Asks the deployment to run a pass at `at` (`ComputeServiceOptions.wakeAt`). */
	readonly wakeAt?: (at: number) => Promise<void> | void;
	readonly log?: (message: string) => void;
	/** Takes the queue's JSON lines (`logQueue`). Default `console.log`, as request timings go. */
	readonly logLine?: (line: string) => void;
	/**
	 * Puts the integration's kinds that have no pool (kept before kinds were in pools, or whose pool has gone) in one,
	 * and answers the record as it is then. Absent, they stay without one, and their runners go where a create naming no
	 * pool goes.
	 */
	readonly place?: (record: StoredGithubRunners) => Promise<StoredGithubRunners>;
	/**
	 * Of a sign of room (`freed`), asked only when an integration may be waiting for it: the host's labels, and whether
	 * what a sandbox gave back counts there at once (vCPUs under a pool's cap) or once its host has reported (memory).
	 * Undefined for a host that takes no sandboxes now.
	 */
	readonly roomAt: (sign: RoomSign) => Promise<HostRoom | undefined>;
	/** This gateway's name in leases. Default a random one per process. */
	readonly gatewayId?: string;
	/**
	 * Keeps work going after the request that started it has been answered (a webhook's pass). Default: it runs
	 * untracked, its failure logged.
	 */
	readonly background?: (work: Promise<unknown>) => void;
}

/** A sign of room: a sandbox left a host, or (`many`) a host connected or was undrained. */
export interface RoomSign {
	readonly hostId: string;
	readonly poolId?: string;
	/** The sandbox's account, whose limit it no longer counts against. */
	readonly accountId?: string;
	readonly many?: boolean;
}

/** A sign of room for the kinds on one set of hosts (`hostsKey`). */
interface ToldSign {
	readonly key: string;
	readonly sign: RoomSign;
}

export interface HostRoom {
	readonly labels: { readonly [key: string]: string };
	readonly counted: boolean;
}

export interface GithubRunners extends RunnerViews, Pick<RunnerApps, "seal" | "sealSecret"> {
	/**
	 * Answers a webhook to `/github-runners/{id}/webhook`: checks its signature and records the job, then answers, with a
	 * pass started (or joined) in the background (`serialPass`) and the deployment woken soon for another.
	 */
	receive(integrationId: string, request: Request): Promise<Response>;
	/**
	 * A sandbox made by `keyId` for an integration runs, or failed to start (`refused`: for want of room). A pass starts
	 * at once, so the runner is registered, or no more are made that would be refused too.
	 */
	moved(integrationId: string, keyId: string, sandboxId: string, refused: boolean): void;
	/** There may be room: told to the integrations waiting for it there, at the cost of one read of each that isn't. */
	freed(sign: RoomSign): void;
	/** One pass over every integration; answers when the next is due. */
	tick(): Promise<number | undefined>;
	/** What GitHub says of the integration's App (`checkGithubApp`). */
	check(record: StoredGithubRunners, webhookUrl: string): Promise<computeSchema.GithubRunnersCheck>;
	/**
	 * Retires the integration: hidden and disabled at once, its runners ended, then its records gone. Answers whether it
	 * finished; when not, passes carry on until it has.
	 */
	retire(integrationId: string): Promise<boolean>;
	/**
	 * Forgets an account's integrations, whose sandboxes and key go with the account: tries once to take its runners off
	 * GitHub, then deletes the records.
	 */
	forgetAccount(accountId: string): Promise<void>;
}

interface WorkflowJobEvent {
	readonly action: string;
	readonly installationId?: number;
	readonly job: {
		readonly id: number;
		readonly runId: number;
		readonly name: string;
		readonly labels: readonly string[];
		readonly conclusion?: string;
		readonly runnerName?: string;
		/** GitHub's ID of the runner that took it: what binds it to one registered runner, which a name can't. */
		readonly runnerId?: number;
	};
	readonly repository: string;
}

/** A `workflow_job` delivery's fields, or undefined when it lacks one this needs. */
function parseWorkflowJob(body: unknown): WorkflowJobEvent | undefined {
	if (typeof body !== "object" || body === null) return undefined;
	const record = body as {
		action?: unknown;
		installation?: { id?: unknown };
		workflow_job?: {
			id?: unknown;
			run_id?: unknown;
			name?: unknown;
			labels?: unknown;
			conclusion?: unknown;
			runner_name?: unknown;
			runner_id?: unknown;
		};
		repository?: { full_name?: unknown };
	};
	const job = record.workflow_job;
	if (
		typeof record.action !== "string" ||
		job === undefined ||
		typeof job.id !== "number" ||
		typeof job.run_id !== "number" ||
		!Array.isArray(job.labels) ||
		typeof record.repository?.full_name !== "string"
	) {
		return undefined;
	}
	return {
		action: record.action,
		...(typeof record.installation?.id === "number" ? { installationId: record.installation.id } : {}),
		job: {
			id: job.id,
			runId: job.run_id,
			name: typeof job.name === "string" ? job.name : "",
			labels: job.labels.filter((label): label is string => typeof label === "string"),
			...(typeof job.conclusion === "string" ? { conclusion: job.conclusion } : {}),
			...(typeof job.runner_name === "string" && job.runner_name !== "" ? { runnerName: job.runner_name } : {}),
			...(typeof job.runner_id === "number" && job.runner_id > 0 ? { runnerId: job.runner_id } : {}),
		},
		repository: record.repository.full_name,
	};
}

/** A request's body, at most `limit` bytes; undefined when it is longer. */
async function boundedBody(request: Request, limit: number): Promise<Uint8Array | undefined> {
	const declared = Number(request.headers.get("content-length") ?? "0");
	if (Number.isFinite(declared) && declared > limit) return undefined;
	if (request.body === null) return new Uint8Array();
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel().catch(() => undefined);
			return undefined;
		}
		chunks.push(value);
	}
	const body = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

export function createGithubRunners(options: GithubRunnersOptions): GithubRunners {
	const { store, now, sandboxes, principalOf, cleanupPrincipalOf, gatewayId, wakeAt } = options;
	const log = options.log ?? (() => {});
	const background =
		options.background ??
		((work: Promise<unknown>) => {
			work.catch((error: unknown) => log(`[github-runners] background work failed: ${messageOf(error)}`));
		});

	const apps = createRunnerApps(options);
	const { appOf, webhookKeyOf } = apps;
	const leases = createRunnerLeases({ store, now, log, ...(gatewayId === undefined ? {} : { gatewayId }) });
	const { failed, hold, noRoom, noteError, release, takeLease } = leases;
	const jobs = createRunnerJobs({ store, now });
	const { completeJob, endMachineForJob, markMachineBusy } = jobs;
	const ends = createRunnerEnds({ store, now, log, sandboxes, principalOf, cleanupPrincipalOf, apps, leases, jobs });
	const { end, unregister } = ends;
	const reconcile = createRunnerReconcile({
		store,
		now,
		log,
		...(wakeAt === undefined ? {} : { wakeAt }),
		background,
		apps,
		jobs,
	});
	const views = createRunnerViews({ store, principalOf });

	/**
	 * Each integration's passes on this gateway: the one running, and at most one waiting for it to finish. Every caller
	 * while one waits joins it, as it starts after their work was recorded and so does it too (`serialPass`).
	 */
	const passing = new Map<string, { running: Promise<number>; queued?: Promise<number> }>();
	/** When each integration last finished pruning expired ended jobs (`pruneEndedJobs`). */
	const prunedJobsAt = new Map<string, number>();
	/** When each integration last ran an orphan sandbox sweep (`sweepOrphans`). */
	const sweptOrphansAt = new Map<string, number>();
	/** When each integration's queue was last logged (`logQueue`). */
	const loggedQueueAt = new Map<string, number>();
	/** Each integration as this gateway last read it, refreshed by every tick: whom a sign of room may concern. */
	const seen = new Map<string, StoredGithubRunners>();
	/** The sandboxes refused for want of room since each integration's pass on this gateway began. */
	const refusals = new Map<string, Set<string>>();
	/** Signs of room not recorded yet, and the integrations whose are being: each write takes all that came meanwhile. */
	const signs = new Map<string, ToldSign[]>();
	const signing = new Set<string>();

	/**
	 * One JSON line a minute while jobs wait, beside `api.request`'s (`timing.ts`): what an operator alerts on for a
	 * stuck queue.
	 */
	function logQueue(integrationId: string, queued: readonly StoredGithubRunnerJob[]): void {
		const [oldest] = queued;
		if (oldest === undefined || now() - (loggedQueueAt.get(integrationId) ?? 0) < QUEUE_LOG_EVERY_MS) return;
		loggedQueueAt.set(integrationId, now());
		const waitedMs = Math.max(0, now() - oldest.queuedAt);
		const line = { event: "github_runners.queue", integration: integrationId, queued: queued.length, waitedMs };
		(options.logLine ?? console.log)(JSON.stringify(line));
	}

	function forgetCaches(integrationId: string): void {
		loggedQueueAt.delete(integrationId);
		apps.forget(integrationId);
		prunedJobsAt.delete(integrationId);
		sweptOrphansAt.delete(integrationId);
		seen.delete(integrationId);
	}

	const scopeOf = (record: StoredGithubRunners, repository: string | undefined): RunnerScope | undefined =>
		record.scope === "organization"
			? record.runnerGroupId === undefined
				? undefined
				: { kind: "organization", org: record.owner, runnerGroupId: record.runnerGroupId }
			: repository === undefined
				? undefined
				: { kind: "repository", repository };

	/**
	 * Registers a running sandbox's runner on GitHub and starts it. It is `registering` (with where, so an end can find
	 * it) until the runner has started; only then `idle`, so a runner whose start never happened isn't counted as one
	 * waiting for a job, and a stalled registration is ended.
	 */
	async function register(
		lease: Lease,
		record: StoredGithubRunners,
		machine: StoredGithubRunnerMachine,
		principal: KeyPrincipal,
		pool: RunnerPool,
	): Promise<void> {
		const scope = scopeOf(record, machine.repository);
		const installationId = record.installationId;
		const key = demandKey(record, machine.pool, machine.repository);
		if (scope === undefined || installationId === undefined) {
			await failed(lease, key, machine.createdAt, "no installation, runner group or repository to register it in");
			await end(lease, record, machine, "no installation, runner group or repository to register it in", {
				principal,
			});
			return;
		}
		// It runs, so there was room for it.
		await hold(lease, (current) =>
			withWait(current, hostsKey(pool), (wait) =>
				wait === undefined || machine.turn === undefined ? wait : ran(wait, machine.turn),
			),
		);
		const t = now();
		const claimed = await store.githubRunnerMachines.update(
			machine.id,
			(current) =>
				current.state === "booting"
					? { ...current, state: "registering", claimedAt: t, registration: { installationId, scope }, updatedAt: t }
					: undefined,
			machine,
		);
		if (claimed === undefined) return;
		try {
			const jit = await (await appOf(record)).generateJitConfig(installationId, scope, {
				name: machine.id,
				labels: runnerLabels(pool),
			});
			// Kept whatever its state now, so an end (marked meanwhile) takes it off GitHub by its ID.
			const registered = await store.githubRunnerMachines.update(
				machine.id,
				(current) => ({
					...current,
					runnerId: jit.runnerId,
				}),
				claimed,
			);
			// Its record went while GitHub registered it (its account or integration was cleaned up): nothing would ever
			// take this registration off GitHub, so it goes now.
			if (registered === undefined) {
				await (await appOf(record)).removeRunner(installationId, scope, jit.runnerId).catch(() => undefined);
				return;
			}
			// Still this pass's integration now its ID is kept? Cleanup takes the lease before it looks at any runner, so
			// either it sees the ID (and takes it off GitHub), or this finds the lease gone and takes it off itself.
			try {
				await hold(lease);
			} catch (error) {
				if (error instanceof LeaseLost) {
					await (await appOf(record)).removeRunner(installationId, scope, jit.runnerId).catch(() => undefined);
				}
				throw error;
			}
			if (registered.state !== "registering") return;
			const commandId = await options.sandboxes.run(
				principal,
				machine.id,
				pool.runnerCommand ?? DEFAULT_RUNNER_COMMAND,
				{
					KANTEL_RUNNER_JITCONFIG: jit.encodedJitConfig,
				},
			);
			await store.githubRunnerMachines.update(
				machine.id,
				(current) =>
					current.state === "registering"
						? { ...current, state: "idle", commandId, readyAt: now(), updatedAt: now() }
						: { ...current, commandId },
				registered,
			);
		} catch (error) {
			if (error instanceof LeaseLost) throw error;
			await failed(lease, key, machine.createdAt, `its registration failed: ${messageOf(error)}`);
			await noteError(record, `registering runner ${machine.id}: ${messageOf(error)}`, lease);
			const current = await store.githubRunnerMachines.get(machine.id);
			if (current !== undefined) await end(lease, record, current, "its registration failed", { principal });
		}
	}

	/** Starts a reconcile when one is due, and a pass once it has recorded anything. */
	const startReconcile = (record: StoredGithubRunners) => reconcile.startReconcile(record, () => serialPass(record.id));

	/** One pass over one integration, holding its lease only when work is due; answers when it wants the next. */
	async function pass(integrationId: string, prefetched?: StoredGithubRunners): Promise<number> {
		const t = now();
		const current = prefetched ?? (await store.githubRunners.get(integrationId));
		if (current === undefined) return t + IDLE_TICK_MS;
		seen.set(integrationId, current);
		// Another pass is under way: it does this one's work, and this one looks again soon.
		if (!leaseLapsed(current.lease, t)) return t + ACTIVE_TICK_MS;
		// When nothing on the record demands the lease, check active machines and jobs first so an idle integration
		// neither writes a lease nor reads pools/keys every minute. A second gateway still competes on `takeLease` the
		// moment anything is queued, running, retiring, unplaced, or found orphaned.
		const needsLeaseForRecord =
			current.retiringAt !== undefined ||
			current.making === true ||
			(current.backoff !== undefined && Object.keys(current.backoff).length > 0) ||
			(options.place !== undefined && current.pools.some((pool) => pool.poolId === undefined));
		if (!needsLeaseForRecord) {
			const [machines, jobs] = await Promise.all([
				store.githubRunnerMachines.list({ integrationId: current.id }),
				store.githubRunnerJobs.list({ integrationId: current.id }, { state: ACTIVE_JOB_STATES }),
			]);
			if (machines.length === 0 && jobs.length === 0) {
				if (t - (prunedJobsAt.get(current.id) ?? Number.NEGATIVE_INFINITY) >= JOB_PRUNE_EVERY_MS) {
					const removed = await store
						.pruneGithubRunnerJobs(current.id, t - ENDED_JOB_TTL_MS, JOB_PRUNE_BATCH)
						.catch(() => 0);
					if (removed < JOB_PRUNE_BATCH) prunedJobsAt.set(current.id, t);
				}
				let hasOrphan = false;
				if (t - (sweptOrphansAt.get(current.id) ?? Number.NEGATIVE_INFINITY) >= ORPHAN_SWEEP_EVERY_MS) {
					const cleanup = await options.cleanupPrincipalOf(current.keyId);
					if (cleanup === undefined) {
						sweptOrphansAt.set(current.id, t);
					} else {
						try {
							const labelled = await options.sandboxes.listMadeBy(current.accountId, current.keyId, {
								[RUNNER_LABEL]: current.id,
							});
							hasOrphan = labelled.some((sandbox) => t - sandbox.createdAt >= ORPHAN_MIN_AGE_MS);
							if (!hasOrphan) sweptOrphansAt.set(current.id, t);
						} catch (error) {
							log(`[github-runners] listing runner sandboxes failed: ${messageOf(error)}`);
							sweptOrphansAt.set(current.id, t - ORPHAN_SWEEP_EVERY_MS + IDLE_TICK_MS);
						}
					}
				}
				if (reconcile.reconcileDue(current, t)) {
					const principal = await options.principalOf(current.keyId);
					if (principal !== undefined) await startReconcile(current);
				}
				if (!hasOrphan) return now() + IDLE_TICK_MS;
			}
		}
		const taken = await takeLease(integrationId);
		// Another pass is under way: it does this one's work, and this one looks again soon.
		if (taken === undefined) {
			return now() + ((await store.githubRunners.get(integrationId)) === undefined ? IDLE_TICK_MS : ACTIVE_TICK_MS);
		}
		seen.set(integrationId, taken.record);
		refusals.set(integrationId, new Set());
		try {
			return await passHolding(taken.lease, taken.record);
		} catch (error) {
			if (!(error instanceof LeaseLost)) throw error;
			log(`[github-runners] ${error.message}; its pass stopped`);
			return now() + ACTIVE_TICK_MS;
		} finally {
			await release(taken.lease);
			seen.set(integrationId, taken.lease.record);
			if (taken.lease.signed === true) kick(integrationId);
		}
	}

	async function passHolding(lease: Lease, taken: StoredGithubRunners): Promise<number> {
		// Its kinds with no pool (kept before kinds were in pools, or whose pool went) are put in one first, so their
		// runners are made there.
		const record = taken.retiringAt === undefined && options.place !== undefined ? await options.place(taken) : taken;
		lease.record = record;
		const machines = await store.githubRunnerMachines.list({ integrationId: record.id });
		const t = now();

		// Retiring: end every runner, and every sandbox labelled as one (its record never written), then forget it.
		if (record.retiringAt !== undefined) {
			const remaining = new Set<string>();
			for (const machine of machines) {
				if (!(await end(lease, record, machine, "its integration was deleted"))) remaining.add(machine.id);
			}
			// Always sweep orphans unconditionally with `minAgeMs = 0` before forgetting a retiring integration.
			const orphansLeft = await sweepOrphans(lease, record, 0, remaining);
			if (remaining.size > 0 || orphansLeft > 0) return now() + ACTIVE_TICK_MS;
			await hold(lease);
			for (const job of await store.githubRunnerJobs.list({ integrationId: record.id })) {
				await store.githubRunnerJobs.delete(job.id);
			}
			await store.githubRunners.delete(record.id);
			forgetCaches(record.id);
			return now() + IDLE_TICK_MS;
		}

		const principal = await options.principalOf(record.keyId);
		const jobs = await store.githubRunnerJobs.list({ integrationId: record.id }, { state: ACTIVE_JOB_STATES });
		let active = false;

		// Jobs: give up on queued ones GitHub has cancelled by now, and prune expired ended ones periodically in SQL.
		const activeJobs: StoredGithubRunnerJob[] = [];
		for (const job of jobs) {
			if (job.state === "queued" && t - job.queuedAt > QUEUED_JOB_TTL_MS) {
				const expired = await store.githubRunnerJobs.update(
					job.id,
					(current) =>
						current.state === "queued"
							? {
									...current,
									state: "completed",
									reason: "GitHub cancels a job queued a day",
									completedAt: t,
									updatedAt: t,
								}
							: undefined,
					job,
				);
				if (expired !== undefined) continue;
			}
			activeJobs.push(job);
		}
		if (t - (prunedJobsAt.get(record.id) ?? Number.NEGATIVE_INFINITY) >= JOB_PRUNE_EVERY_MS) {
			const cutoff = t - ENDED_JOB_TTL_MS;
			const removed = await store.pruneGithubRunnerJobs(record.id, cutoff, JOB_PRUNE_BATCH).catch(() => 0);
			if (removed < JOB_PRUNE_BATCH) prunedJobsAt.set(record.id, t);
		}
		activeJobs.sort((a, b) => a.queuedAt - b.queuedAt || a.jobId - b.jobId);
		logQueue(
			record.id,
			activeJobs.filter((job) => job.state === "queued" && job.pool !== undefined),
		);
		const queued = (key: string) =>
			activeJobs.filter(
				(job) =>
					job.state === "queued" && job.pool !== undefined && demandKey(record, job.pool, job.repository) === key,
			);

		// Track whether external async I/O ran in the machine loop after `lease.record` was last read/written from the store.
		let recordStale = false;
		const endWith = async (
			machine: StoredGithubRunnerMachine,
			why: string,
			endOptions: { readonly unused?: boolean } = {},
		) => {
			const gone = await end(lease, lease.record, machine, why, {
				...endOptions,
				...(principal === undefined ? {} : { principal }),
			});
			recordStale = false;
			return gone;
		};

		/** The hosts (`hostsKey`) runners are being started on, which may yet be refused there. */
		const starting = new Set<string>();

		// Runners: boot, register, time out, and notice ended jobs whose webhook never came.
		for (const machine of machines) {
			// Its own pool as it was made (one from before runners kept it: the pool of that label now).
			const pool = machine.poolConfig ?? record.pools.find((candidate) => candidate.label === machine.pool);
			if (machine.state === "ending") {
				// Waiting out a failed step: the idle pass tries it again once it is due, without keeping passes frequent.
				if (machine.endRetryAt !== undefined && machine.endRetryAt > t) continue;
				if (!(await endWith(machine, machine.endReason ?? "ending"))) active = true;
				continue;
			}
			if (t >= machine.expiresAt) {
				await endWith(machine, "timed out");
				continue;
			}
			if (principal === undefined) {
				await endWith(machine, "its key is revoked");
				continue;
			}
			if (pool === undefined) {
				// Made before runners kept their pool, and that pool is gone: it can't register, but a running one finishes.
				if (machine.state === "booting" || machine.state === "registering") {
					await endWith(machine, "its pool is gone");
				}
				continue;
			}
			if (machine.state === "registering") {
				// A registration whose gateway died part-way: the runner may be on GitHub, which the end looks for by name.
				if (t - (machine.claimedAt ?? t) > REGISTER_TIMEOUT_MS) {
					const key = demandKey(record, machine.pool, machine.repository);
					await failed(lease, key, machine.createdAt, "its registration stalled");
					await endWith(machine, "its registration stalled");
				} else active = true;
				continue;
			}
			if (machine.state === "booting") {
				active = true;
				let sandbox: Awaited<ReturnType<RunnerSandboxes["get"]>>;
				try {
					sandbox = await options.sandboxes.get(principal, machine.id);
					recordStale = true;
				} catch (error) {
					// Not known to be gone: looked at again next pass.
					log(`[github-runners] reading runner ${machine.id} failed: ${messageOf(error)}`);
					starting.add(hostsKey(pool));
					continue;
				}
				if (sandbox === undefined || sandbox.state === "deleted" || sandbox.state === "deleting") {
					await endWith(machine, "its sandbox is gone");
				} else if (sandbox.state === "running") {
					await register(lease, lease.record, machine, principal, pool);
					recordStale = false;
				} else if (sandbox.state === "error") {
					const why = sandbox.reason ?? "its sandbox is in error";
					const waiting = sandbox.placementReason !== undefined && WAITING_REASONS.has(sandbox.placementReason);
					if (waiting) await noRoom(lease, pool, machine, why, sandbox.placementReason);
					else {
						await noteError(record, `runner ${machine.id} failed: ${why}`, lease);
						await failed(lease, demandKey(record, machine.pool, machine.repository), machine.createdAt, why);
					}
					await endWith(machine, waiting ? "no room" : "its sandbox failed");
				} else if (sandbox.state !== "starting" || t - machine.createdAt > BOOT_TIMEOUT_MS) {
					await endWith(machine, sandbox.state === "starting" ? "boot timed out" : `its sandbox is ${sandbox.state}`);
				} else starting.add(hostsKey(pool));
				continue;
			}
			if (machine.state === "idle") {
				// A runner that can't take a job (its sandbox stopped or gone, its runner's command ended) isn't supply.
				const dead = await deadRunner(principal, machine);
				recordStale = true;
				if (dead !== undefined) {
					// One that starts only to end would be made again and again. (Or its job is done, and its webhooks are late.)
					if (dead === COMMAND_ENDED) {
						await failed(lease, demandKey(record, machine.pool, machine.repository), machine.createdAt, dead);
					}
					await endWith(machine, dead);
					continue;
				}
				const waiting = queued(demandKey(record, machine.pool, machine.repository)).length > 0;
				if (!waiting && t - (machine.readyAt ?? machine.createdAt) > IDLE_GRACE_MS) {
					await endWith(machine, "no job came for it", { unused: true });
				}
				continue;
			}
			if (machine.state === "busy" && t - (machine.checkedAt ?? machine.busyAt ?? t) > JOB_CHECK_EVERY_MS) {
				const job =
					activeJobs.find((candidate) => candidate.jobId === machine.jobId) ??
					(machine.jobId === undefined
						? undefined
						: await store.githubRunnerJobs.get(jobRecordId(record.id, machine.jobId)));
				const checked = await store.githubRunnerMachines.update(
					machine.id,
					(current) => ({ ...current, checkedAt: t }),
					machine,
				);
				const currentMachine = checked ?? machine;
				// Its sandbox failed under its job (its host lost it, say): its runner can't finish the job, and the sandbox is
				// deleted now rather than left in error until GitHub gives up on the job.
				const failed = await failedSandbox(principal, currentMachine);
				recordStale = true;
				if (failed !== undefined) {
					await noteError(record, `runner ${machine.id} failed while busy: ${failed}`, lease);
					await endWith(currentMachine, failed);
					continue;
				}
				// The installation it was registered with: the integration's may have moved to another owner since.
				const installationId = currentMachine.registration?.installationId ?? record.installationId;
				if (job !== undefined && installationId !== undefined) {
					try {
						const status = await (await appOf(record)).getJob(installationId, job.repository, job.jobId);
						recordStale = true;
						if (status === undefined || status.status === "completed") {
							// As its webhook would: the job's run, and GitHub's word on the runner that took it.
							const completed = await completeJob(
								record,
								job.jobId,
								status?.conclusion,
								machine.id,
								undefined,
								status === undefined
									? undefined
									: {
											runId: status.runId ?? job.runId,
											repository: job.repository,
											...(status.runnerId === undefined ? {} : { runnerId: status.runnerId }),
										},
								undefined,
								currentMachine,
							);
							if (completed.machine !== undefined) active = true;
						}
					} catch (error) {
						log(`[github-runners] checking job ${job.jobId} failed: ${messageOf(error)}`);
					}
				}
			}
		}

		// Demand: a runner starting or waiting for each queued job, within the pool's limit, unless it waits for room.
		const hasQueued = activeJobs.some((job) => job.state === "queued");
		let fresh: StoredGithubRunners | undefined = lease.record;
		/** The runners this pass knows of, for the orphan sweep: those it listed, and those it makes. */
		const known = new Set(machines.map((machine) => machine.id));
		let live: StoredGithubRunnerMachine[] = machines;
		/** What a kind that failed waits for (`failed`), until a runner of it made since has taken a job. */
		const failureOf = (key: string): StoredWait | undefined => {
			const wait = lease.record.backoff?.[key];
			const works = live.some(
				(machine) =>
					machine.tookJob === true &&
					(machine.busyAt ?? 0) > (wait?.at ?? 0) &&
					demandKey(record, machine.pool, machine.repository) === key,
			);
			return works ? undefined : wait;
		};
		/** The kinds left with a job to make a runner for, and when the first of them may try again. */
		let wanting: RunnerPool[] = [];
		let retryAt = Number.POSITIVE_INFINITY;
		if (hasQueued && principal !== undefined) {
			if (recordStale) {
				fresh = await store.githubRunners.get(record.id);
				if (fresh !== undefined) lease.record = fresh;
			}
			if (fresh?.enabled && fresh.retiringAt === undefined && fresh.installationId === undefined) active = true;
			else if (fresh?.enabled && fresh.retiringAt === undefined) {
				const { pools, scope } = fresh;
				// Read again, now this pass has ended, registered and waited on some: a webhook may have moved any of them since
				// they were listed (a job given to one being ended, say), and each one not ending takes room in its pool.
				live = await store.githubRunnerMachines.list({ integrationId: record.id });
				const demands = new Map<string, { readonly pool: RunnerPool; readonly repository: string | undefined }>();
				for (const job of activeJobs) {
					const pool = pools.find((candidate) => candidate.label === job.pool);
					if (job.state !== "queued" || pool === undefined) continue;
					const repository = scope === "repository" ? job.repository : undefined;
					demands.set(demandKey(lease.record, pool.label, repository), { pool, repository });
				}
				const made = new Map<string, number>();
				/** Those whose create was refused or failed: not tried again this pass, should their wait not be written. */
				const gaveUp = new Set<string>();
				const refusedNow = (pool: RunnerPool) =>
					live.some(
						({ id, poolConfig }) =>
							poolConfig !== undefined &&
							refusals.get(record.id)?.has(id) === true &&
							hostsKey(poolConfig) === hostsKey(pool) &&
							asLarge(pool, poolConfig),
					);
				/** Whose turn it is to have a runner: of those that may, the oldest job with none (`turnOf`). */
				const next = () => {
					wanting = [];
					retryAt = Number.POSITIVE_INFINITY;
					const turns: { key: string; turn: Turn; rank: number; since: number }[] = [];
					for (const [key, { pool }] of demands) {
						const mine = live.filter((machine) => machine.state !== "ending" && machine.pool === pool.label);
						const supply = mine.filter(
							(machine) =>
								machine.state !== "busy" && demandKey(lease.record, machine.pool, machine.repository) === key,
						).length;
						if (supply > 0) active = true;
						const job = queued(key)[supply];
						if (job === undefined || mine.length >= (pool.maxRunners ?? DEFAULT_MAX_RUNNERS)) continue;
						const own = failureOf(key);
						if (own !== undefined && (own.until > now() || supply > 0)) {
							if (supply === 0) retryAt = Math.min(retryAt, own.until);
							continue;
						}
						wanting.push(pool);
						// Refused a moment ago: the pass that hears of it comes next.
						if ((made.get(key) ?? 0) >= CREATES_PER_PASS || refusedNow(pool)) {
							active = true;
							continue;
						}
						const may = turnOf(lease.record.backoff?.[hostsKey(pool)], pool, pools, now());
						if ("until" in may) retryAt = Math.min(retryAt, may.until);
						else if (gaveUp.has(key)) active = true;
						else turns.push({ key, ...may, since: job.queuedAt });
					}
					return turns.sort((a, b) => a.rank - b.rank || a.since - b.since)[0];
				};
				for (let first = next(); first !== undefined; first = next()) {
					const demand = demands.get(first.key);
					if (demand === undefined) break;
					const runner = await makeRunner(lease, demand.pool, demand.repository, principal, first.turn);
					if (runner === undefined) {
						gaveUp.add(first.key);
						continue;
					}
					// Counted at once, so the next one's room is the pool's room less this one.
					live.push(runner);
					known.add(runner.id);
					starting.add(hostsKey(demand.pool));
					made.set(first.key, (made.get(first.key) ?? 0) + 1);
				}
			}
		}
		// Waits nobody is waiting on go, so the next job is tried at once; and a sign no kind left can use is spent. A sign
		// that came since the turns were judged is another pass's work, whichever gateway recorded it.
		const judged = lease.record.backoff;
		lease.leave = (current) => {
			const backoff: { [key: string]: StoredWait } = {};
			for (const [key, wait] of Object.entries(current.backoff ?? {})) {
				if (wait.room === undefined) {
					if (queued(key).length > 0 && failureOf(key) !== undefined) backoff[key] = wait;
					continue;
				}
				const here = wanting.filter((kind) => hostsKey(kind) === key);
				if (here.length === 0 && !starting.has(key)) continue;
				const { room } = wait;
				if (room.refused.length > 0 && room.round !== judged?.[key]?.room?.round) lease.signed = true;
				const usable = room.signs.filter(({ round }) =>
					here.some((kind) => !hadTurn(room, round, kind, current.pools)),
				);
				backoff[key] = starting.has(key) ? wait : { ...wait, room: { ...room, signs: usable } };
			}
			const { backoff: _backoff, making: _making, ...rest } = current;
			return {
				...rest,
				...(Object.keys(backoff).length === 0 ? {} : { backoff }),
				...(starting.size === 0 ? {} : { making: true }),
			};
		};

		if (t - (sweptOrphansAt.get(record.id) ?? Number.NEGATIVE_INFINITY) >= ORPHAN_SWEEP_EVERY_MS) {
			const left = await sweepOrphans(lease, lease.record, ORPHAN_MIN_AGE_MS, known, principal);
			// On a failed listing or delete, retry after an idle tick rather than hammering `listMadeBy` every 5 s.
			sweptOrphansAt.set(record.id, left > 0 ? t - ORPHAN_SWEEP_EVERY_MS + IDLE_TICK_MS : t);
		}
		if (fresh !== undefined && principal !== undefined) await startReconcile(lease.record);
		return Math.min(now() + (active ? ACTIVE_TICK_MS : IDLE_TICK_MS), Math.max(now(), retryAt));
	}

	/**
	 * Deletes sandboxes labelled as the integration's runners that have no record (a create whose record was never
	 * written), once older than `minAgeMs`; answers how many are left, a listing that failed counting as one.
	 *
	 * Guarantee: every unrecorded sandbox made by the integration's key with `RUNNER_LABEL: record.id` is deleted once
	 * older than `ORPHAN_MIN_AGE_MS` on the next periodic orphan sweep (at least every `ORPHAN_SWEEP_EVERY_MS` + idle
	 * tick), and unconditionally with `minAgeMs = 0` before a retiring integration is forgotten. Reuses `known` from the
	 * pass's single machine listing and confirms against the store before deleting any candidate orphan.
	 */
	async function sweepOrphans(
		lease: Lease,
		record: StoredGithubRunners,
		minAgeMs: number,
		known: ReadonlySet<string>,
		principal?: KeyPrincipal,
	): Promise<number> {
		const cleanup = principal ?? (await options.cleanupPrincipalOf(record.keyId));
		if (cleanup === undefined) return 0;
		const t = now();
		let labelled: readonly { readonly id: string; readonly createdAt: number }[];
		try {
			labelled = await options.sandboxes.listMadeBy(record.accountId, record.keyId, { [RUNNER_LABEL]: record.id });
		} catch (error) {
			log(`[github-runners] listing runner sandboxes failed: ${messageOf(error)}`);
			return 1;
		}
		let left = 0;
		for (const sandbox of labelled) {
			if (known.has(sandbox.id) || t - sandbox.createdAt < minAgeMs) continue;
			await hold(lease);
			// Confirm the sandbox still has no machine record before deleting it (guards a slow create from a lapsed lease).
			if (minAgeMs > 0 && (await store.githubRunnerMachines.get(sandbox.id)) !== undefined) continue;
			log(`[github-runners] deleting orphaned runner sandbox ${sandbox.id}`);
			try {
				await options.sandboxes.delete(cleanup, sandbox.id);
			} catch (error) {
				if (!isKantelError(error, "not_found")) left++;
			}
		}
		return left;
	}

	/**
	 * Why an idle runner can't take a job, when it is known that it can't: its sandbox isn't running, or its runner's
	 * command has ended. A read that fails says nothing, and it is looked at again next pass.
	 */
	async function deadRunner(principal: KeyPrincipal, machine: StoredGithubRunnerMachine): Promise<string | undefined> {
		try {
			const sandbox = await options.sandboxes.get(principal, machine.id);
			if (sandbox === undefined) return "its sandbox is gone";
			if (sandbox.state !== "running") return `its sandbox is ${sandbox.state}`;
			if (machine.commandId === undefined) return undefined;
			const running = await options.sandboxes.commandRunning(principal, machine.id, machine.commandId);
			return running === false ? COMMAND_ENDED : undefined;
		} catch (error) {
			log(`[github-runners] reading runner ${machine.id} failed: ${messageOf(error)}`);
			return undefined;
		}
	}

	/**
	 * Why a busy runner's sandbox can't run its job, when it is known that it can't: it is gone, or in error. A read that
	 * fails says nothing, and it is looked at again at the next check.
	 */
	async function failedSandbox(
		principal: KeyPrincipal,
		machine: StoredGithubRunnerMachine,
	): Promise<string | undefined> {
		try {
			const sandbox = await options.sandboxes.get(principal, machine.id);
			if (sandbox === undefined || sandbox.state === "deleted") return "its sandbox is gone";
			if (sandbox.state === "error")
				return `its sandbox is in error${sandbox.reason === undefined ? "" : `: ${sandbox.reason}`}`;
			// Its host was lost with it: it never finishes, and its machine is deleted when the host is back.
			if (sandbox.state === "lost")
				return `its sandbox was lost${sandbox.reason === undefined ? "" : `: ${sandbox.reason}`}`;
			return undefined;
		} catch (error) {
			log(`[github-runners] reading runner ${machine.id} failed: ${messageOf(error)}`);
			return undefined;
		}
	}

	/** Makes one runner, on its turn (`turnOf`); undefined when there was no room or the create failed (it now waits). */
	async function makeRunner(
		lease: Lease,
		pool: RunnerPool,
		repository: string | undefined,
		principal: KeyPrincipal,
		turn: Turn,
	): Promise<StoredGithubRunnerMachine | undefined> {
		const t = now();
		const record = await hold(lease, (current) => ({
			...withWait(current, hostsKey(pool), (wait) => spent(wait, turn, t)),
			making: true,
		}));
		if (!record.enabled || record.retiringAt !== undefined) return undefined;
		let sandbox: { readonly id: string; readonly state: string };
		try {
			sandbox = await options.sandboxes.create(principal, {
				name: `gh-${pool.label}`.slice(0, 63),
				type: "microvm",
				template: pool.template,
				// Its kind's pool, whose hosts alone it runs on; labels then choose among them.
				...(pool.poolId === undefined ? {} : { pool: pool.poolId }),
				resources: { ...pool.resources },
				...(pool.hostLabels === undefined ? {} : { hostLabels: { ...pool.hostLabels } }),
				...(pool.environments === undefined || pool.environments.length === 0
					? {}
					: { environments: [...pool.environments] }),
				labels: { [RUNNER_LABEL]: record.id, [RUNNER_POOL_LABEL]: pool.label },
				...(pool.stickyDisks === undefined || pool.stickyDisks.length === 0
					? {}
					: { stickyDisks: pool.stickyDisks.map((sticky) => ({ disk: sticky.disk, path: sticky.path })) }),
				autoStopMinutes: (pool.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) + 5,
			});
		} catch (error) {
			const reason = placementReasonOf(error);
			if (
				isKantelError(error) &&
				(error.code === "exhausted" || (reason !== undefined && WAITING_REASONS.has(reason)))
			) {
				await noRoom(lease, pool, { turn, createdAt: t }, messageOf(error), reason);
			} else {
				await noteError(record, `making a runner for ${pool.label}: ${messageOf(error)}`, lease);
				await failed(lease, demandKey(record, pool.label, repository), t, messageOf(error));
			}
			return undefined;
		}
		const machine: StoredGithubRunnerMachine = {
			id: sandbox.id,
			integrationId: record.id,
			accountId: record.accountId,
			pool: pool.label,
			poolConfig: pool,
			state: "booting",
			turn,
			...(repository === undefined ? {} : { repository }),
			createdAt: t,
			expiresAt: t + (pool.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000,
			updatedAt: t,
		};
		await store.githubRunnerMachines.put(machine);
		return machine;
	}

	interface WebhookOutcome {
		/** Whether any job or machine record was inserted or updated. */
		readonly wrote: boolean;
		/** Whether a new job record was inserted (requiring a post-write retirement check to prevent orphan job rows). */
		readonly inserted: boolean;
		/** Whether the delivery changed demand or a runner's binding/end so a pass and deployment wake are needed. */
		readonly act: boolean;
	}

	async function onWorkflowJob(
		record: StoredGithubRunners,
		event: WorkflowJobEvent,
		admission: "new" | "follow",
		installationId: number,
		lookup: {
			readonly loadJob: () => Promise<StoredGithubRunnerJob | undefined>;
			readonly hasLoadedJob: () => boolean;
			readonly loadMachine: () => Promise<StoredGithubRunnerMachine | undefined>;
		},
	): Promise<WebhookOutcome> {
		const t = now();
		const id = jobRecordId(record.id, event.job.id);
		const matchedPool = admission === "new" ? poolFor(record.pools, event.job.labels) : undefined;
		// For a delivery that matches no pool now, only `in_progress`/`completed` (or `follow`) can refer to a previously
		// recorded job whose pool was renamed/removed or to a runner this integration registered. A `queued`, `waiting` or
		// unknown action with no matching pool needs neither a job nor a machine lookup.
		if (
			matchedPool === undefined &&
			admission === "new" &&
			event.action !== "in_progress" &&
			event.action !== "completed"
		) {
			return { wrote: false, inserted: false, act: false };
		}
		let machine: StoredGithubRunnerMachine | undefined;
		let existing: StoredGithubRunnerJob | undefined;
		if (event.action === "in_progress" || event.action === "completed") {
			if (matchedPool === undefined) {
				[existing, machine] = await Promise.all([lookup.loadJob(), lookup.loadMachine()]);
			} else {
				machine = await lookup.loadMachine();
			}
		} else if (matchedPool === undefined) {
			existing = await lookup.loadJob();
		}
		// A job no pool takes now may still be one of its own (its pool renamed or removed since): its later events, and
		// those of a runner it made, are followed whatever the pools are now. Only a new job needs a pool to match.
		const label = matchedPool?.label ?? existing?.pool ?? machine?.pool;
		if (label === undefined) return { wrote: false, inserted: false, act: false };
		const poolRecord = matchedPool ?? record.pools.find((candidate) => candidate.label === label);
		const ofIntegration = record.repositories === undefined || record.repositories.includes(event.repository);
		// A pool that names its repositories makes runners for their jobs only. Its label alone picks it, so without this
		// any repository the App is installed on (a public one's fork included) could ask for its runners and its disks.
		const ofPool = poolServes(poolRecord, event.repository);
		const allowed = ofIntegration && ofPool;
		const state: computeSchema.GithubRunnerJobState = !allowed
			? "ignored"
			: event.action === "queued"
				? "queued"
				: event.action === "in_progress"
					? "in_progress"
					: event.action === "completed"
						? "completed"
						: "ignored";
		const ours = machine !== undefined;
		const fields = {
			...(event.job.conclusion === undefined || state !== "completed" ? {} : { conclusion: event.job.conclusion }),
			...(machine !== undefined && (state === "in_progress" || state === "completed") ? { sandboxId: machine.id } : {}),
			...(state === "in_progress" ? { startedAt: t } : {}),
			...(state === "completed" ? { completedAt: t } : {}),
		};
		const reason = !ofIntegration
			? `${event.repository} isn't one of the integration's repositories`
			: !ofPool
				? `${event.repository} isn't one of pool ${label}'s repositories`
				: event.action === "waiting"
					? "Waiting for an approval or a concurrency group"
					: undefined;
		// Once, and only forward: a delivery sent again, or one arriving after a later one, changes nothing. Only the
		// installation that recorded a job moves it on; only a delivery admitted as `new` records one.
		// A runner it registered through this installation may record the job it took (never a queued one), so a missed
		// `completed` can still be found by polling.
		const runnersJob = ours && (state === "in_progress" || state === "completed");
		const mayInsert = admission === "new" || runnersJob;
		const mayRecord = mayInsert || existing?.installationId === installationId;
		const newJob: StoredGithubRunnerJob = {
			id,
			integrationId: record.id,
			accountId: record.accountId,
			jobId: event.job.id,
			runId: event.job.runId,
			repository: event.repository,
			name: event.job.name,
			labels: event.job.labels,
			pool: label,
			installationId,
			state,
			...fields,
			...(reason === undefined ? {} : { reason }),
			queuedAt: t,
			updatedAt: t,
		};
		const advanceJob = async (expected?: StoredGithubRunnerJob) => {
			let existed = false;
			const updated = await store.githubRunnerJobs.update(
				id,
				(current) => {
					existed = true;
					if (current.installationId !== undefined && current.installationId !== installationId) return undefined;
					if (JOB_ORDER[state] <= JOB_ORDER[current.state]) return undefined;
					const { reason: _reason, ...rest } = current;
					return { ...rest, state, ...fields, updatedAt: t };
				},
				expected,
			);
			return { updated, existed };
		};

		let inserted = false;
		let updatedJob = false;
		if (!allowed || state === "ignored") {
			// Ignored jobs never advance an existing record and never trigger a pass.
			if (mayInsert && !(lookup.hasLoadedJob() && existing !== undefined)) {
				inserted = await store.githubRunnerJobs.insert(newJob);
			}
		} else if (state === "queued") {
			// A queued job is usually new: insert first (1 statement), falling back to update only if a record exists
			// (e.g. a prior `waiting` delivery recorded as `ignored`).
			inserted = mayInsert && (await store.githubRunnerJobs.insert(newJob));
			if (!inserted && mayRecord) {
				updatedJob = (await advanceJob(existing)).updated !== undefined;
			}
		} else {
			// `in_progress` and `completed` usually follow an existing `queued`/`in_progress` record: update first so the
			// common path avoids a conflicting insert.
			const alreadyAtOrPast =
				existing !== undefined &&
				((existing.installationId !== undefined && existing.installationId !== installationId) ||
					JOB_ORDER[state] <= JOB_ORDER[existing.state]);
			if (!alreadyAtOrPast) {
				if (lookup.hasLoadedJob() && existing === undefined) {
					inserted = mayInsert && (await store.githubRunnerJobs.insert(newJob));
					if (!inserted && mayRecord) updatedJob = (await advanceJob()).updated !== undefined;
				} else if (mayRecord) {
					const first = await advanceJob(existing);
					if (first.updated !== undefined) {
						updatedJob = true;
					} else if (!first.existed && mayInsert) {
						inserted = await store.githubRunnerJobs.insert(newJob);
						if (!inserted) updatedJob = (await advanceJob()).updated !== undefined;
					}
				}
			}
		}

		let runnerChanged = false;
		if (state === "in_progress" && machine !== undefined) {
			runnerChanged = await markMachineBusy(machine.id, event.job.id, t, machine);
		} else if (state === "completed" && machine !== undefined) {
			const ended = await endMachineForJob(record, machine, event.job.conclusion, {
				runId: event.job.runId,
				repository: event.repository,
				...(event.job.runnerId === undefined ? {} : { runnerId: event.job.runnerId }),
			});
			runnerChanged = ended !== undefined;
		}
		const demandAdded = state === "queued" && (inserted || updatedJob);
		return {
			wrote: inserted || updatedJob || runnerChanged,
			inserted,
			act: demandAdded || runnerChanged,
		};
	}

	/**
	 * What a delivery from `installationId` may do: `new`, record a job (and so make demand), when it is the configured
	 * owner's and comes from the installation the integration uses now; `follow`, move on a job this integration recorded
	 * from that same installation, or a runner it registered with it (for a repository within that registration), though
	 * the integration has moved to another owner since; else nothing.
	 */
	async function admit(
		record: StoredGithubRunners,
		event: WorkflowJobEvent,
		installationId: number,
		lookup: {
			readonly loadJob: () => Promise<StoredGithubRunnerJob | undefined>;
			readonly loadMachine: () => Promise<StoredGithubRunnerMachine | undefined>;
		},
	): Promise<"new" | "follow" | undefined> {
		if (ownedBy(record, event.repository) && record.installationId === installationId) return "new";
		if (event.action === "queued" || event.action === "waiting") return undefined;
		const job = await lookup.loadJob();
		if (job !== undefined && job.installationId === installationId) return "follow";
		const machine = await lookup.loadMachine();
		return machine !== undefined ? "follow" : undefined;
	}

	const answer = (status: number, message: string) =>
		new Response(JSON.stringify({ message }), { status, headers: { "content-type": "application/json" } });

	/**
	 * A pass over the integration, one at a time on this gateway, merged: with none running it starts at once; with one
	 * running, the caller gets the pass queued to start once that one ends, made by the first such caller and joined by
	 * the rest. A queued pass reads the jobs and runners when it starts, after every caller's work was recorded, so it
	 * does all of theirs: a burst of webhooks makes at most one pass running and one waiting, not one each.
	 */
	function serialPass(integrationId: string, prefetched?: StoredGithubRunners): Promise<number> {
		const slot = passing.get(integrationId);
		if (slot === undefined) {
			const fresh: { running: Promise<number>; queued?: Promise<number> } = { running: Promise.resolve(0) };
			passing.set(integrationId, fresh);
			return runIn(fresh, integrationId, prefetched);
		}
		slot.queued ??= slot.running
			.catch(() => 0)
			.then(() => {
				slot.queued = undefined;
				return runIn(slot, integrationId);
			});
		return slot.queued;
	}

	/** Starts a pass as `slot`'s running one, and forgets the slot once it ends with none queued after it. */
	function runIn(
		slot: { running: Promise<number>; queued?: Promise<number> },
		integrationId: string,
		prefetched?: StoredGithubRunners,
	) {
		const running = pass(integrationId, prefetched);
		slot.running = running;
		const settle = () => {
			if (slot.running === running && slot.queued === undefined && passing.get(integrationId) === slot) {
				passing.delete(integrationId);
			}
		};
		running.then(settle, settle);
		return running;
	}

	/** A pass in the background, for what no webhook tells of; the deployment is woken for the next, if that is soon. */
	function kick(integrationId: string): void {
		background(
			serialPass(integrationId)
				.then((due) => (due < now() + IDLE_TICK_MS ? options.wakeAt?.(due) : undefined))
				.catch((error: unknown) => log(`[github-runners] ${integrationId}: a pass failed: ${messageOf(error)}`)),
		);
	}

	/** Records the signs of room that came for an integration, a batch at a time, each all that came meanwhile. */
	async function takeSigns(integrationId: string): Promise<void> {
		if (signing.has(integrationId)) return;
		signing.add(integrationId);
		for (let batch = signs.get(integrationId); batch !== undefined; batch = signs.get(integrationId)) {
			signs.delete(integrationId);
			await recordSigns(integrationId, batch).catch((error: unknown) =>
				log(`[github-runners] ${integrationId}: a sign of room: ${messageOf(error)}`),
			);
		}
		// In the same turn as none were left, so a sign that comes from here on is taken by its own call.
		signing.delete(integrationId);
	}

	/**
	 * Records signs of room in one write: only while the integration waits for room there, or has runners starting that
	 * may yet be refused. Then a pass uses them.
	 */
	async function recordSigns(integrationId: string, told: readonly ToldSign[]): Promise<void> {
		let dueAt = Number.POSITIVE_INFINITY;
		// Read first: most of the time nothing waits, and nothing more is read or written.
		const latest = await store.githubRunners.get(integrationId);
		if (latest === undefined || (latest.making !== true && !told.some(({ key }) => latest.backoff?.[key]))) return;
		const rooms = await Promise.all(told.map(({ sign }) => options.roomAt(sign)));
		await store.githubRunners.update(
			integrationId,
			(current) => {
				dueAt = Number.POSITIVE_INFINITY;
				let next = current;
				told.forEach(({ key, sign }, at) => {
					const wait = current.backoff?.[key];
					if (wait === undefined && current.making !== true) return;
					const host = rooms[at];
					const required: [string, string][] = JSON.parse(key)[1];
					const here = host !== undefined && required.every(([name, value]) => host.labels[name] === value);
					// An account at its limit has room for one more, at once, only as a sandbox of its own goes, whichever host
					// that left: another account's, or a host that came, takes nothing off what it runs.
					const limited = wait?.room?.account === true;
					if (limited ? sign.many === true || sign.accountId !== current.accountId : !here) return;
					const counted = limited || host?.counted === true;
					next = withWait(next, key, (before) => signed(before, { many: sign.many === true, counted }, now()));
					if (wait === undefined) return;
					dueAt = Math.min(dueAt, ...(next.backoff?.[key]?.room?.signs.map(({ from }) => from) ?? []));
				});
				return next === current ? undefined : next;
			},
			latest,
		);
		if (dueAt <= now()) kick(integrationId);
		else if (dueAt < Number.POSITIVE_INFINITY) await options.wakeAt?.(dueAt);
	}

	/** Ends every runner of an integration once, and forgets it when they have all gone. */
	async function retireNow(integrationId: string): Promise<boolean> {
		await serialPass(integrationId).catch((error: unknown) => {
			log(`[github-runners] retiring ${integrationId}: ${messageOf(error)}`);
		});
		return (await store.githubRunners.get(integrationId)) === undefined;
	}

	return {
		async receive(integrationId, request) {
			if (request.method !== "POST") return answer(405, "POST only");
			const record = await store.githubRunners.get(integrationId);
			if (record === undefined || record.retiringAt !== undefined) {
				forgetCaches(integrationId);
				return answer(404, "No such integration");
			}
			const body = await boundedBody(request, MAX_WEBHOOK_BYTES);
			if (body === undefined) return answer(413, "Too large for a workflow_job delivery");
			const signature = request.headers.get("x-hub-signature-256");
			if (
				signature === null ||
				!signature.startsWith("sha256=") ||
				!(await verifyGithubSignatureWithKey(await webhookKeyOf(record), body, signature))
			) {
				return answer(401, "The signature doesn't match the integration's webhook secret");
			}
			const event = request.headers.get("x-github-event");
			if (event !== "workflow_job") {
				// The App's ping, or its being installed: nothing to do, but it says the webhook works before any job is queued.
				await store.githubRunners.update(record.id, (current) => ({ ...current, lastWebhookAt: now() }));
				return event === "ping" ? answer(200, "pong") : answer(202, `${event ?? "That event"} isn't one runners need`);
			}
			let parsed: WorkflowJobEvent | undefined;
			try {
				parsed = parseWorkflowJob(JSON.parse(new TextDecoder().decode(body)));
			} catch {
				parsed = undefined;
			}
			if (parsed === undefined) return answer(400, "Not a workflow_job delivery");
			// A delivery acts only within the App installation that sent it (`installation.id`, which GitHub signs): the App
			// may be installed on other owners too, and a repository or runner name in a delivery proves nothing.
			const installationId = parsed.installationId;
			if (installationId === undefined) return answer(202, "A delivery with no installation isn't one runners need");
			// Write `lastWebhookAt` at most once per `LAST_WEBHOOK_EVERY_MS`, unless this delivery binds a new or changed
			// `installationId` for the configured owner (always judged on the latest record in the store).
			const t = now();
			const needsBind = ownedBy(record, parsed.repository) && record.installationId !== installationId;
			const needsTouch = record.lastWebhookAt === undefined || t - record.lastWebhookAt >= LAST_WEBHOOK_EVERY_MS;
			let current = record;
			if (needsBind || needsTouch) {
				const updated = await store.githubRunners.update(
					record.id,
					(latest) => {
						if (latest.retiringAt !== undefined) return undefined;
						const bind = ownedBy(latest, parsed.repository) && latest.installationId !== installationId;
						const touch = latest.lastWebhookAt === undefined || t - latest.lastWebhookAt >= LAST_WEBHOOK_EVERY_MS;
						if (!bind && !touch) return undefined;
						return {
							...latest,
							lastWebhookAt: t,
							...(bind ? { installationId } : {}),
						};
					},
					record,
				);
				if (updated !== undefined) {
					current = updated;
				} else {
					// Either deleted/retiring, or another concurrent delivery already updated it: read once to tell which.
					const latest = await store.githubRunners.get(record.id);
					if (latest === undefined || latest.retiringAt !== undefined) {
						forgetCaches(record.id);
						return answer(404, "No such integration");
					}
					current = latest;
				}
			}
			const jobId = jobRecordId(current.id, parsed.job.id);
			const runnerName = parsed.job.runnerName;
			let jobLoaded = false;
			let loadedJob: StoredGithubRunnerJob | undefined;
			let machineLoaded = false;
			let loadedMachine: StoredGithubRunnerMachine | undefined;
			const lookup = {
				hasLoadedJob: () => jobLoaded,
				loadJob: async () => {
					if (!jobLoaded) {
						jobLoaded = true;
						loadedJob = await store.githubRunnerJobs.get(jobId);
					}
					return loadedJob;
				},
				loadMachine: async () => {
					if (!machineLoaded) {
						machineLoaded = true;
						if (runnerName !== undefined) {
							const found = await store.githubRunnerMachines.get(runnerName);
							if (found !== undefined && registeredBy(found, current.id, installationId, parsed.repository)) {
								loadedMachine = found;
							}
						}
					}
					return loadedMachine;
				},
			};
			const admission = await admit(current, parsed, installationId, lookup);
			if (admission === undefined) return answer(202, `${parsed.repository}'s job isn't this integration's`);
			const outcome = await onWorkflowJob(current, parsed, admission, installationId, lookup);
			if (outcome.wrote) {
				// Deleted while the job was recorded: its retirement may have deleted the jobs before this one landed.
				const after = await store.githubRunners.get(record.id);
				if (after === undefined || after.retiringAt !== undefined) {
					if (after === undefined && outcome.inserted) await store.githubRunnerJobs.delete(jobId);
					forgetCaches(record.id);
					return answer(404, "No such integration");
				}
			}
			if (!outcome.act) return answer(200, "ok");
			// Demand or a runner's binding/end changed: a pass now, in the background (GitHub waits only 10 s), and the
			// deployment woken soon should this gateway go first. Unchanged deliveries skip both; missed or out-of-order
			// deliveries are recovered by the periodic idle tick (`IDLE_TICK_MS`) and reconcile (`RECONCILE_EVERY_MS`).
			background(
				serialPass(record.id).catch((error: unknown) =>
					noteError(current, `a pass after a webhook failed: ${messageOf(error)}`),
				),
			);
			await options.wakeAt?.(now() + ACTIVE_TICK_MS);
			return answer(200, "ok");
		},

		moved(integrationId, keyId, sandboxId, refused) {
			// Its label alone proves nothing: anyone who may write a sandbox may set it.
			if (seen.get(integrationId)?.keyId !== keyId) return;
			if (refused) refusals.get(integrationId)?.add(sandboxId);
			kick(integrationId);
		},

		freed(sign) {
			for (const record of seen.values()) {
				const keys = new Set(
					record.pools
						.filter(
							(kind) =>
								kind.poolId === sign.poolId ||
								(record.accountId === sign.accountId && record.backoff?.[hostsKey(kind)]?.room?.account === true),
						)
						.map(hostsKey),
				);
				if (keys.size === 0) continue;
				signs.set(record.id, [...(signs.get(record.id) ?? []), ...[...keys].map((key) => ({ key, sign }))]);
				if (!signing.has(record.id)) background(takeSigns(record.id));
			}
		},

		async tick() {
			const records = await store.githubRunners.list();
			seen.clear();
			for (const record of records) seen.set(record.id, record);
			let due = now() + IDLE_TICK_MS;
			for (const record of records) {
				try {
					due = Math.min(due, await serialPass(record.id, record));
				} catch (error) {
					await noteError(record, `a pass failed: ${messageOf(error)}`);
					due = Math.min(due, now() + ACTIVE_TICK_MS);
				}
			}
			return records.length > 0 ? due : undefined;
		},

		view: views.view,
		jobs: views.jobs,
		sealSecret: apps.sealSecret,
		seal: apps.seal,

		async check(record, webhookUrl) {
			return checkGithubApp(await appOf(record), record, webhookUrl);
		},

		async retire(integrationId) {
			const t = now();
			const marked = await store.githubRunners.update(integrationId, (current) =>
				current.retiringAt === undefined ? { ...current, enabled: false, retiringAt: t, updatedAt: t } : current,
			);
			if (marked === undefined) return true;
			const done = await retireNow(integrationId);
			if (!done) await options.wakeAt?.(now() + ACTIVE_TICK_MS);
			return done;
		},

		async forgetAccount(accountId) {
			for (const record of await store.githubRunners.list({ accountId })) {
				// Its own lease, whoever held one: the account is going, and a pass of it stops at its next effect (a
				// registration it had in flight takes itself off GitHub when it finds its record gone).
				const taken = await takeLease(record.id, true).catch(() => undefined);
				for (const machine of await store.githubRunnerMachines.list({ integrationId: record.id })) {
					if (taken !== undefined && machine.tookJob !== true && machine.unregistered !== true) {
						await unregister(taken.lease, record, machine).catch((error: unknown) =>
							log(`[github-runners] runner ${machine.id} left on GitHub as its account went: ${messageOf(error)}`),
						);
					}
					await store.githubRunnerMachines.delete(machine.id);
				}
				for (const job of await store.githubRunnerJobs.list({ integrationId: record.id })) {
					await store.githubRunnerJobs.delete(job.id);
				}
				await store.githubRunners.delete(record.id);
				forgetCaches(record.id);
			}
			// Records of the account's whose integration is already gone (deleted meanwhile, or a write that raced it):
			// their sandboxes go with the account, and without the integration there is nothing left to take off GitHub.
			for (const machine of await store.githubRunnerMachines.list({ accountId })) {
				await store.githubRunnerMachines.delete(machine.id);
			}
			for (const job of await store.githubRunnerJobs.list({ accountId })) await store.githubRunnerJobs.delete(job.id);
		},
	};
}
