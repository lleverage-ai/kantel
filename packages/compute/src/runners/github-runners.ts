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
 * This module puts the broker together, and is what the rest of the service uses of it. Its parts, each made from those
 * before it:
 *
 * - `runner-records.ts`: what it keeps. `runner-plan.ts`: which runner to make next. Neither does anything.
 * - `runner-apps.ts`: integrations' GitHub Apps and secrets. `runner-lease.ts`: a pass's hold on an integration.
 * - `runner-jobs.ts`: what a job's news does to its record and runner. `runner-ends.ts`: a runner's end.
 *   `runner-life.ts`: a runner until then. `runner-orphans.ts`: sandboxes left with no record.
 * - `runner-reconcile.ts`: the queue compared with GitHub's. `runner-passes.ts`: the passes, which drive all of these.
 * - `runner-webhooks.ts`: deliveries. `runner-signs.ts`: signs of room. `runner-views.ts`: what the API answers.
 */
import type { computeSchema } from "@kantel/api";
import type { KeyPrincipal } from "../auth.ts";
import type { Sealer } from "../secrets.ts";
import type { ComputeStore } from "../store.ts";
import { messageOf } from "../util.ts";
import type { GithubApp } from "./github-app.ts";
import { checkGithubApp } from "./github-runners-check.ts";
import { createRunnerApps, type RunnerApps } from "./runner-apps.ts";
import { createRunnerEnds } from "./runner-ends.ts";
import { createRunnerJobs } from "./runner-jobs.ts";
import { createRunnerLeases } from "./runner-lease.ts";
import { createRunnerLife } from "./runner-life.ts";
import { createRunnerOrphans } from "./runner-orphans.ts";
import { createRunnerPasses, type RunnerPasses } from "./runner-passes.ts";
import { createRunnerReconcile } from "./runner-reconcile.ts";
import type { StoredGithubRunners } from "./runner-records.ts";
import type { RunnerSandboxes } from "./runner-sandboxes.ts";
import { createRunnerSigns, type HostRoom, type RoomSign, type RunnerSigns } from "./runner-signs.ts";
import { createRunnerViews, type RunnerViews } from "./runner-views.ts";
import { createRunnerWebhooks, type RunnerWebhooks } from "./runner-webhooks.ts";

export { END_GIVE_UP_MS, END_RETRY_FIRST_MS, END_RETRY_MAX_MS, endRetryDelay } from "./runner-ends.ts";
export { FAILED_RETRY_FIRST_MS, FAILED_RETRY_MAX_MS, LEASE_MS, LEASE_RENEW_MS } from "./runner-lease.ts";
export {
	BOOT_TIMEOUT_MS,
	DEFAULT_RUNNER_COMMAND,
	DEFAULT_TIMEOUT_MINUTES,
	IDLE_GRACE_MS,
	REGISTER_TIMEOUT_MS,
	WAITING_REASONS,
} from "./runner-life.ts";
export { ORPHAN_MIN_AGE_MS, ORPHAN_SWEEP_EVERY_MS } from "./runner-orphans.ts";
export { ENDED_JOB_TTL_MS, QUEUE_LOG_EVERY_MS } from "./runner-passes.ts";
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
export type { HostRoom, RoomSign } from "./runner-signs.ts";
export { ENDED_JOBS_SHOWN, kindView, poolView } from "./runner-views.ts";
export { LAST_WEBHOOK_EVERY_MS, MAX_WEBHOOK_BYTES } from "./runner-webhooks.ts";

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

export interface GithubRunners
	extends RunnerWebhooks,
		RunnerSigns,
		RunnerViews,
		Pick<RunnerPasses, "moved" | "retire" | "tick">,
		Pick<RunnerApps, "seal" | "sealSecret"> {
	/** What GitHub says of the integration's App (`checkGithubApp`). */
	check(record: StoredGithubRunners, webhookUrl: string): Promise<computeSchema.GithubRunnersCheck>;
	/**
	 * Forgets an account's integrations, whose sandboxes and key go with the account: tries once to take its runners off
	 * GitHub, then deletes the records.
	 */
	forgetAccount(accountId: string): Promise<void>;
}

export function createGithubRunners(options: GithubRunnersOptions): GithubRunners {
	const { store, now, sandboxes, principalOf, cleanupPrincipalOf } = options;
	const log = options.log ?? (() => {});
	const background =
		options.background ??
		((work: Promise<unknown>) => {
			work.catch((error: unknown) => log(`[github-runners] background work failed: ${messageOf(error)}`));
		});
	const { gatewayId, logLine, place, roomAt, wakeAt } = options;
	const waking = wakeAt === undefined ? {} : { wakeAt };

	const apps = createRunnerApps(options);
	const leases = createRunnerLeases({ store, now, log, ...(gatewayId === undefined ? {} : { gatewayId }) });
	const jobs = createRunnerJobs({ store, now });
	const ends = createRunnerEnds({ store, now, log, sandboxes, principalOf, cleanupPrincipalOf, apps, leases, jobs });
	const life = createRunnerLife({ store, now, log, sandboxes, apps, leases, jobs, ends });
	const orphans = createRunnerOrphans({ store, now, log, sandboxes, cleanupPrincipalOf, leases });
	const reconcile = createRunnerReconcile({ store, now, log, ...waking, background, apps, jobs });
	const passes = createRunnerPasses({
		store,
		now,
		log,
		...(logLine === undefined ? {} : { logLine }),
		...(place === undefined ? {} : { place }),
		principalOf,
		...waking,
		background,
		apps,
		leases,
		life,
		ends,
		orphans,
		reconcile,
	});
	const webhooks = createRunnerWebhooks({ store, now, ...waking, background, apps, leases, jobs, passes });
	const signs = createRunnerSigns({ store, now, log, ...waking, roomAt, background, passes });
	const views = createRunnerViews({ store, principalOf });

	return {
		receive: webhooks.receive,
		moved: passes.moved,
		freed: signs.freed,
		tick: passes.tick,
		view: views.view,
		jobs: views.jobs,
		sealSecret: apps.sealSecret,
		seal: apps.seal,
		retire: passes.retire,

		async check(record, webhookUrl) {
			return checkGithubApp(await apps.appOf(record), record, webhookUrl);
		},

		async forgetAccount(accountId) {
			for (const record of await store.githubRunners.list({ accountId })) {
				// Its own lease, whoever held one: the account is going, and a pass of it stops at its next effect (a
				// registration it had in flight takes itself off GitHub when it finds its record gone).
				const taken = await leases.takeLease(record.id, true).catch(() => undefined);
				for (const machine of await store.githubRunnerMachines.list({ integrationId: record.id })) {
					if (taken !== undefined && machine.tookJob !== true && machine.unregistered !== true) {
						await ends
							.unregister(taken.lease, record, machine)
							.catch((error: unknown) =>
								log(`[github-runners] runner ${machine.id} left on GitHub as its account went: ${messageOf(error)}`),
							);
					}
					await store.githubRunnerMachines.delete(machine.id);
				}
				for (const job of await store.githubRunnerJobs.list({ integrationId: record.id })) {
					await store.githubRunnerJobs.delete(job.id);
				}
				await store.githubRunners.delete(record.id);
				passes.forgetCaches(record.id);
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
