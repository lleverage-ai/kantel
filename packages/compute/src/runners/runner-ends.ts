/**
 * The end of a runner: its sticky disks committed if its job earned that, its runner taken off GitHub, its sandbox
 * deleted, and only then its record forgotten. A step that fails is tried again by a later pass, longer each time. It
 * needs the runners' records, the pass's lease, the integration's App and the sandbox calls that end one, and keeps
 * nothing: how far an end has come is on the runner's record.
 */
import { isKantelError } from "@kantel/contracts";
import type { KeyPrincipal } from "../auth.ts";
import type { ComputeStore } from "../store.ts";
import { messageOf } from "../util.ts";
import type { RunnerApps } from "./runner-apps.ts";
import type { RunnerJobs } from "./runner-jobs.ts";
import { type Lease, LeaseLost, type RunnerLeases } from "./runner-lease.ts";
import type { StoredGithubRunnerMachine, StoredGithubRunners } from "./runner-records.ts";
import type { RunnerSandboxes } from "./runner-sandboxes.ts";

/**
 * How long taking an unused runner off GitHub is tried for before it is left to GitHub, which removes a just-in-time
 * runner that never ran a job, and an ephemeral one that hasn't connected for a day, by itself. A runner's sandbox is
 * deleted however long that takes.
 */
export const END_GIVE_UP_MS = 24 * 3_600_000;
/** How long a runner's end waits after its first failed step (its sandbox's delete, say) before it is tried again. */
export const END_RETRY_FIRST_MS = 30_000;
/** The longest an end waits between tries: each failure doubles the wait, up to this. */
export const END_RETRY_MAX_MS = 30 * 60_000;
/**
 * The run events whose jobs may commit. Only `schedule`: GitHub runs a scheduled workflow on the latest commit of the
 * repository's default branch and nowhere else, so its run's `head_branch` names that branch. A `push` or
 * `workflow_dispatch` run may be of a tag, whose name GitHub gives in the same unqualified `head_branch`, and neither
 * the run nor its job says which kind of ref it was (no full ref or ref type in either), so a tag named after a branch
 * would pass for it: those runs never commit until there is evidence of the ref tied to the run. A pull request's
 * never commit.
 */
const COMMITTING_EVENTS: ReadonlySet<string> = new Set(["schedule"]);
/** How long a pool's `beforeCommit` may run. */
const BEFORE_COMMIT_TIMEOUT_MS = 10 * 60_000;

/** How long an end waits before its next try, after `failures` failed tries in a row: doubling, up to a limit. */
export const endRetryDelay = (failures: number): number =>
	Math.min(END_RETRY_MAX_MS, END_RETRY_FIRST_MS * 2 ** Math.max(0, Math.min(failures - 1, 16)));

export interface RunnerEndsOptions {
	readonly store: Pick<ComputeStore, "githubRunnerMachines">;
	readonly now: () => number;
	readonly log: (message: string) => void;
	readonly sandboxes: Pick<RunnerSandboxes, "commit" | "delete" | "exec">;
	/** The key's principal while it is live (`liveKeyPrincipal`): what makes runners. */
	readonly principalOf: (keyId: string) => Promise<KeyPrincipal | undefined>;
	/** The key's principal revoked or not, while its record exists: what ends runners. */
	readonly cleanupPrincipalOf: (keyId: string) => Promise<KeyPrincipal | undefined>;
	readonly apps: Pick<RunnerApps, "appOf">;
	readonly leases: Pick<RunnerLeases, "hold" | "holding" | "noteError">;
	readonly jobs: Pick<RunnerJobs, "markEnding">;
}

export interface RunnerEnds {
	/** Ends a runner, as the lease holder, from the state it was `observed` in. Answers whether it has gone. */
	end(
		lease: Lease,
		record: StoredGithubRunners,
		observed: StoredGithubRunnerMachine,
		why: string,
		endOptions?: { readonly unused?: boolean; readonly principal?: KeyPrincipal },
	): Promise<boolean>;
	/** Takes a runner off GitHub where it was registered. True once it isn't there. */
	unregister(lease: Lease, record: StoredGithubRunners, machine: StoredGithubRunnerMachine): Promise<boolean>;
}

export function createRunnerEnds(options: RunnerEndsOptions): RunnerEnds {
	const { store, now, log } = options;
	const { appOf } = options.apps;
	const { hold, holding, noteError } = options.leases;
	const { markEnding } = options.jobs;

	/**
	 * Ends a runner, as the lease holder: marks it `ending`, only from the state it was `observed` in (the state the
	 * decision was made on), takes its runner off GitHub unless GitHub does that itself, deletes its sandbox, and only then
	 * forgets it. A step that fails leaves it `ending` for the next pass. Answers whether it has gone; a runner that moved
	 * on since it was observed (it took a job, say) is left, and answered as not gone, for a later pass to judge afresh.
	 */
	async function end(
		lease: Lease,
		record: StoredGithubRunners,
		observed: StoredGithubRunnerMachine,
		why: string,
		endOptions: { readonly unused?: boolean; readonly principal?: KeyPrincipal } = {},
	): Promise<boolean> {
		await hold(lease);
		const t = now();
		let machine: StoredGithubRunnerMachine | undefined;
		if (observed.state === "ending") {
			// Already ending: confirm it wasn't rescued to `busy` by a webhook since listing, without rewriting it.
			machine = await store.githubRunnerMachines.get(observed.id);
			if (machine === undefined) return true;
		} else {
			machine = await markEnding(observed.id, why, endOptions, observed.state, observed);
			if (machine === undefined) return (await store.githubRunnerMachines.get(observed.id)) === undefined;
		}
		// Not ending after all: it took a job before it could be ended for want of one.
		if (machine.state !== "ending") return false;
		if (machine.endingAt === t) log(`[github-runners] ending runner ${machine.id}: ${why}`);
		// A step failed lately: left until its next try is due.
		if (machine.endRetryAt !== undefined && machine.endRetryAt > t) return false;
		// Its sticky disks first, while its sandbox runs: once, whatever the outcome, and only while this pass holds the
		// lease (a pass that lost it stops before it publishes or records anything).
		if (machine.commit !== undefined && machine.commit.done !== true) {
			await commitCopies(lease, record, machine);
			await hold(lease);
			const committed = await store.githubRunnerMachines.update(
				machine.id,
				(current) =>
					current.commit === undefined ? undefined : { ...current, commit: { ...current.commit, done: true } },
				machine,
			);
			if (committed !== undefined) machine = committed;
		}
		// Its runner on GitHub: one that took a job, GitHub removes once the job ends.
		if (machine.unregistered !== true && machine.tookJob !== true) {
			let failure: unknown;
			const removed = await unregister(lease, record, machine).catch((error: unknown) => {
				if (error instanceof LeaseLost) throw error;
				failure = error;
				return false;
			});
			if (!removed && t - (machine.endingAt ?? t) <= END_GIVE_UP_MS) {
				await endFailed(machine, `not taken off GitHub yet: ${messageOf(failure)}`);
				return false;
			}
			if (!removed)
				await noteError(record, `left runner ${machine.id} for GitHub to remove: it never ran a job`, lease);
			const unregistered = await store.githubRunnerMachines.update(
				machine.id,
				(current) => ({ ...current, unregistered: true }),
				machine,
			);
			if (unregistered !== undefined) machine = unregistered;
			// Given a job while it was taken off GitHub (its `in_progress` came first): the job's, not ended. Its state says so,
			// not `unused`, which the job took off it.
			if (machine.state !== "ending") return false;
		}
		const principal = endOptions.principal ?? (await options.cleanupPrincipalOf(record.keyId));
		if (principal !== undefined) {
			await hold(lease);
			try {
				await options.sandboxes.delete(principal, machine.id);
			} catch (error) {
				if (!isKantelError(error, "not_found")) {
					await endFailed(machine, `sandbox not deleted yet: ${messageOf(error)}`);
					return false;
				}
			}
		}
		await hold(lease);
		await store.githubRunnerMachines.delete(machine.id);
		return true;
	}

	/**
	 * Notes that a step of a runner's end failed: it is tried again after `endRetryDelay`, which grows with each failure
	 * in a row, so a runner whose host can't be reached isn't tried (and logged) on every pass.
	 */
	async function endFailed(machine: StoredGithubRunnerMachine, why: string): Promise<void> {
		const t = now();
		const updated = await store.githubRunnerMachines
			.update(
				machine.id,
				(current) => {
					if (current.state !== "ending") return undefined;
					const failures = (current.endFailures ?? 0) + 1;
					return { ...current, endFailures: failures, endRetryAt: t + endRetryDelay(failures) };
				},
				machine,
			)
			.catch(() => undefined);
		const wait =
			updated?.endRetryAt === undefined ? "" : `; trying again in ${Math.round((updated.endRetryAt - t) / 1000)} s`;
		log(`[github-runners] runner ${machine.id} ${why}${wait}`);
	}

	/**
	 * Commits a runner's copies of its pool's sticky disks, for a job that succeeded on it, when GitHub says its run is a
	 * scheduled run (`COMMITTING_EVENTS`) of a branch the disk commits from, in the job's own repository. Each step holds
	 * the lease, and `beforeCommit`, which may run for minutes, renews it as it runs (`holding`). A failure is logged,
	 * never thrown: the runner ends either way, and the disk keeps the version it had. A lost lease is thrown: the pass
	 * stops before its next effect.
	 */
	async function commitCopies(
		lease: Lease,
		record: StoredGithubRunners,
		machine: StoredGithubRunnerMachine,
	): Promise<void> {
		const commit = machine.commit;
		const pool = machine.poolConfig ?? record.pools.find((candidate) => candidate.label === machine.pool);
		const rules = (pool?.stickyDisks ?? []).filter((sticky) => sticky.commit !== undefined);
		// The run is asked of the installation the runner was registered with: the one its job came through.
		const installationId = machine.registration?.installationId;
		if (commit === undefined || rules.length === 0 || installationId === undefined) return;
		const principal = await options.principalOf(record.keyId);
		if (principal === undefined) return;
		try {
			const run = await (await appOf(record)).getRun(installationId, commit.repository, commit.runId);
			if (
				run === undefined ||
				!COMMITTING_EVENTS.has(run.event) ||
				run.headRepository !== commit.repository ||
				run.headBranch === undefined
			) {
				return;
			}
			const branch = run.headBranch;
			for (const sticky of rules) {
				const beforeCommit = sticky.commit?.beforeCommit;
				if (sticky.commit?.branches.includes(branch) !== true) continue;
				await hold(lease);
				if (beforeCommit !== undefined) {
					const code = await holding(lease, () =>
						options.sandboxes.exec(principal, machine.id, beforeCommit, BEFORE_COMMIT_TIMEOUT_MS),
					);
					if (code !== 0) {
						log(`[github-runners] ${machine.id}: beforeCommit for ${sticky.disk} exited ${code}; not committed`);
						continue;
					}
				}
				await hold(lease);
				await options.sandboxes.commit(principal, machine.id, sticky.disk);
				log(`[github-runners] ${machine.id}: committed ${sticky.disk} from ${commit.repository}@${branch}`);
			}
		} catch (error) {
			if (error instanceof LeaseLost) throw error;
			await noteError(record, `committing runner ${machine.id}'s sticky disks: ${messageOf(error)}`, lease);
		}
	}

	/**
	 * Takes a runner off GitHub where it was registered: by its ID, or, for one whose registration never answered, by its
	 * name. True once it isn't there.
	 */
	async function unregister(
		lease: Lease,
		record: StoredGithubRunners,
		machine: StoredGithubRunnerMachine,
	): Promise<boolean> {
		const registration = machine.registration;
		if (registration === undefined) return true;
		await hold(lease);
		const app = await appOf(record);
		const runnerId =
			machine.runnerId ?? (await app.findRunner(registration.installationId, registration.scope, machine.id));
		if (runnerId === undefined) return true;
		await app.removeRunner(registration.installationId, registration.scope, runnerId);
		return true;
	}

	return { end, unregister };
}
