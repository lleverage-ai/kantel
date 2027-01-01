/**
 * What falls due with nobody asking: the sweep, which finishes what is due and what a gateway left part way, and the
 * duties, which are the sweep and the rest (deletions, webhooks, the runners' pass), each in its turn. Neither keeps a
 * timer: a gateway calls them, on one or as `wakeAt` asks.
 *
 * Needs every other group, so it is made last.
 */
import { createDuties } from "../duties.ts";
import type { ComputeServiceOptions } from "../service-types.ts";
import { createSweep } from "../sweep.ts";
import type { AccessAndEvents } from "./access-and-events.ts";
import type { AccountsAndCallers } from "./accounts-and-callers.ts";
import type { EgressAndEnvironments } from "./egress-and-environments.ts";
import type { Fleet } from "./fleet.ts";
import type { Ground } from "./ground.ts";
import type { HostsAndDisks } from "./hosts-and-disks.ts";
import type { SandboxLife } from "./sandbox-life.ts";
import type { SandboxUse } from "./sandbox-use.ts";

export function createTimedWork(
	options: ComputeServiceOptions,
	groups: {
		readonly ground: Ground;
		readonly hostsAndDisks: HostsAndDisks;
		readonly accessAndEvents: AccessAndEvents;
		readonly sandboxUse: SandboxUse;
		readonly egressAndEnvironments: EgressAndEnvironments;
		readonly sandboxLife: SandboxLife;
		readonly fleet: Fleet;
		readonly accountsAndCallers: AccountsAndCallers;
	},
) {
	const { dispatcher, secrets } = options;
	const { base, records, expiry, activity, wakes } = groups.ground;
	const { now, work } = base;
	const { hostRegistry, snapshotBytes } = groups.hostsAndDisks;
	const { usage } = groups.accessAndEvents;
	const { stickyDisks, commands, stops } = groups.sandboxUse;
	const { egress, policy, environmentSetup } = groups.egressAndEnvironments;
	const { templates, stuckStarts, moves, upgrades, recreations, lostHosts } = groups.sandboxLife;
	const { runners, hostAdmin, evacuations } = groups.fleet;
	const { runnerPass } = runners;
	const { accountDeletion } = groups.accountsAndCallers;

	// The sweep, and every other duty (`sweep.ts`, `duties.ts`).
	const sweep = createSweep({
		...base,
		records,
		activity,
		wakes,
		hosts: hostRegistry,
		egress,
		environmentSetup,
		policy,
		commands,
		stuckStarts,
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

	return { sweep, duties };
}
