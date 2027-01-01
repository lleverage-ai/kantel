/**
 * The hosts as they are run, and the GitHub Actions runners on them: hosts' and pools' routes, evacuations, what hosts
 * report and ask for, and the runner broker with its integrations. Together, as the broker is told of each host that
 * changes and a pool's route of its runners. Where a sandbox may go is `hosts-and-disks.ts`'s.
 *
 * Needs the ground, the hosts and disks, access and events, a sandbox's use and its life. Before the accounts, whose
 * deletion takes their hosts and runners along.
 */
import { createEvacuations } from "../hosts/evacuations.ts";
import { createHostAdmin } from "../hosts/host-admin.ts";
import { createHostAnswers } from "../hosts/host-answers.ts";
import { createHostReports } from "../hosts/host-reports.ts";
import { createPoolHandlers } from "../hosts/pools.ts";
import { createRunnerAdapter } from "../runners/runner-adapter.ts";
import { createRunnerIntegrations } from "../runners/runner-integrations.ts";
import { createRunnerPlacing } from "../runners/runner-placing.ts";
import type { ComputeServiceOptions } from "../service-types.ts";
import type { AccessAndEvents } from "./access-and-events.ts";
import type { Ground } from "./ground.ts";
import type { HostsAndDisks } from "./hosts-and-disks.ts";
import type { SandboxLife } from "./sandbox-life.ts";
import type { SandboxUse } from "./sandbox-use.ts";

export type Fleet = ReturnType<typeof createFleet>;

export function createFleet(
	options: ComputeServiceOptions,
	groups: {
		readonly ground: Ground;
		readonly hostsAndDisks: HostsAndDisks;
		readonly accessAndEvents: AccessAndEvents;
		readonly sandboxUse: SandboxUse;
		readonly sandboxLife: SandboxLife;
	},
) {
	const { base, live, watched, records, once, requireSealer, apiBasePath, activity, wakes, makers } = groups.ground;
	const { store, backend, now, work } = base;
	const { wake } = wakes;
	const { pools, templateChanges, hostRegistry, diskHolders, snapshotBytes } = groups.hostsAndDisks;
	const { ensureHosts, requireAccountHosts } = hostRegistry;
	const { access, fence, events, usage } = groups.accessAndEvents;
	const { saying } = events;
	const { stickyDisks, commands, stops } = groups.sandboxUse;
	const { templates, moves, lostHosts, sandboxRoutes, creates, stopRoutes } = groups.sandboxLife;
	const { moveToHost } = moves;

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
	const { githubRunners, wakeRunners, tellRunnersOfHost } = runners;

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
	const { poolRunners } = runnerIntegrations;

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

	// Evacuations of hosts (`evacuations.ts`).
	const evacuations = createEvacuations({
		...base,
		hosts: hostRegistry,
		access,
		changeHost,
		moveToHost,
		wake,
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

	return { runners, runnerIntegrations, hostAdmin, poolHandlers, evacuations, hostReports, hostAnswers };
}
