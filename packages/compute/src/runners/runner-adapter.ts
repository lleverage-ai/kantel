/**
 * GitHub Actions runners as the service runs them: the broker (`github-runners.ts`), acting through each integration's own
 * key with what the handlers call, told what sandboxes' changes and hosts mean to it, and given its pass when one is due.
 * It needs the calls that make, read, run commands in and delete a sandbox, and keeps when that pass is due.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { Activity } from "../activity.ts";
import { cleanupPrincipal, liveKeyPrincipal } from "../auth.ts";
import type { Commands } from "../commands/commands.ts";
import type { Creates } from "../creates.ts";
import type { StickyDisks } from "../disks/sticky-disks.ts";
import { NEVER } from "../due.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import { pooled } from "../hosts/pools.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import { LISTED_STATES } from "../sandbox-records.ts";
import type { SandboxRoutes } from "../sandbox-routes.ts";
import type { Sealer } from "../secrets.ts";
import type { StopRoutes } from "../stop-routes.ts";
import type { ComputeStore, StoredSandbox } from "../store.ts";
import type { Wakes } from "../wakes.ts";
import type { WatchedStore } from "../watched-store.ts";
import type { GatewayWork } from "../work.ts";
import { createGithubApp } from "./github-app.ts";
import { createGithubRunners, type GithubRunners, RUNNER_LABEL, WAITING_REASONS } from "./github-runners.ts";
import type { GithubRunnersSettings } from "./runner-integrations.ts";
import type { RunnerPlacing } from "./runner-placing.ts";

/** How long the sweep leaves between the broker's passes when it has no word of when the next is due. */
const IDLE_RUNNER_PASS_MS = 60_000;

/** The states in which a sandbox has given back what it had of its host's memory and vCPUs. */
const OFF_HOST: ReadonlySet<computeSchema.SandboxState> = new Set(["stopped", "paused", "error", "lost", "deleted"]);

export interface RunnerAdapterOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	/** Absent, GitHub runners are off: the broker is told nothing, and has no pass. */
	readonly runnerSettings?: GithubRunnersSettings;
	/** The sealer, or a refusal that says the deployment has no secrets key. */
	readonly requireSealer: () => Sealer;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly sandboxes: Pick<WatchedStore, "onChange">;
	readonly wakes: Pick<Wakes, "wake">;
	readonly hosts: Pick<HostRegistry, "ensureHosts">;
	readonly access: Pick<SandboxAccess, "sandboxFor">;
	readonly activity: Pick<Activity, "noteActivity">;
	readonly commands: Pick<Commands, "reconciledCommands" | "runCommandOnce">;
	readonly stickyDisks: Pick<StickyDisks, "commitStickyDisk">;
	readonly creates: Pick<Creates, "createSandbox">;
	readonly sandboxRoutes: Pick<SandboxRoutes, "getSandbox">;
	readonly stopRoutes: Pick<StopRoutes, "deleteSandbox">;
	readonly placing: Pick<RunnerPlacing, "placeRunnerKinds">;
}

export interface RunnerAdapter {
	readonly githubRunners: GithubRunners;
	/** Asks for the broker's pass at `at`, and the deployment to wake for it. */
	wakeRunners(at: number): Promise<void>;
	/** The broker's pass, when one is due: answers when the next is. */
	runnerPass(): Promise<number>;
	tellRunnersOfHost(hostId: string): Promise<void>;
}

export function createRunnerAdapter(options: RunnerAdapterOptions): RunnerAdapter {
	const { store, now, runnerSettings, requireSealer } = options;
	const { keepGoing } = options.work;
	const { wake } = options.wakes;
	const { ensureHosts } = options.hosts;
	const { sandboxFor } = options.access;
	const { noteActivity } = options.activity;
	const { reconciledCommands, runCommandOnce } = options.commands;
	const { commitStickyDisk } = options.stickyDisks;
	const { createSandbox } = options.creates;
	const { getSandbox } = options.sandboxRoutes;
	const { deleteSandbox } = options.stopRoutes;
	const { placeRunnerKinds } = options.placing;

	/** When the broker's next pass is due (`runnerPass`), whether any integrations existed on its last pass, and whether one is under way here. */
	let runnersDueAt = 0;
	let runnersExist = true;
	let runnersAtWork = false;

	async function wakeRunners(at: number): Promise<void> {
		runnersExist = true;
		runnersDueAt = Math.min(runnersDueAt, at);
		await wake(at);
	}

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
		wakeAt: wakeRunners,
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
		background: (work) => keepGoing(work, "runners"),
		place: placeRunnerKinds,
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
					const [current] = await reconciledCommands([command]);
					if (current?.state !== "running") return false;
					// Following a command that still runs is a use of its sandbox, as `getCommand`'s is.
					noteActivity(sandbox.id, sandbox);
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

	options.sandboxes.onChange(tellRunners);

	return { githubRunners, wakeRunners, runnerPass, tellRunnersOfHost };
}
