// Where a sandbox may go: the hosts and pools New sandbox offers, and the hosts one may move to.

import { KantelApiError } from "@kantel/api/sdk";
import type { HostChoice, SandboxesSource } from "@kantel/ui";
import { UI_HOST_STATES, visibleHosts } from "./hosts.ts";
import type { Context, UiSandbox } from "./shared.ts";

type UiMoveTarget = Awaited<ReturnType<NonNullable<SandboxesSource["moveTargets"]>>>[number];

/**
 * The hosts New sandbox may put an account's sandbox on: a super-admin's every host that is the account's own or shared,
 * anyone else's the account's own (none where the deployment has no account hosts, or they may not see them).
 */
export async function hostChoices(context: Context, accountId: string): Promise<readonly HostChoice[]> {
	const hosts = (await visibleHosts(context, accountId)).filter(
		(host) => !context.caller.superAdmin || host.accountId === undefined || host.accountId === accountId,
	);
	return hosts
		.filter((host) => host.state !== "revoked")
		.map((host) => ({
			id: host.id,
			name: host.name,
			state: UI_HOST_STATES[host.state],
			kinds: host.tiers,
			shared: host.accountId === undefined,
			...(host.poolId === undefined ? {} : { poolId: host.poolId }),
		}));
}

/**
 * The hosts a microVM may move to, as a move's dry run answers them (`planSandboxMove`): each with whether a move there keeps
 * its memory (and why not) and the pause Kantel expects, by name where the console has read the host. A Kantel that
 * can't say answers no `targets` (or, from before plans, no such route): then the hosts are as far as the console can tell, the other online hosts that
 * run microVMs in the pool its own host is in (a move never leaves its pool), with the same architecture where both
 * say, each with no estimate, and Kantel checks the rest as it moves it. None where its host isn't one the viewer may
 * see.
 */
export async function moveTargets(context: Context, sandbox: UiSandbox): Promise<readonly UiMoveTarget[]> {
	// Read first: the host names, and nothing to ask for where the viewer may see none of them.
	const listed = await listedMoveTargets(context, sandbox);
	if (listed.length === 0) return listed;
	let plan: Awaited<ReturnType<typeof context.api.planSandboxMove>>;
	try {
		plan = await context.api.planSandboxMove(sandbox.id);
	} catch (caught) {
		// A Kantel from before moves were planned has no such route: the hosts as the console tells them.
		if (caught instanceof KantelApiError && (caught.status === 404 || caught.status === 405)) return listed;
		throw caught;
	}
	if (plan.targets === undefined) return listed;
	const name = (hostId: string) => context.hostNames.get(hostId) ?? hostId;
	return plan.targets
		.map((target) => ({
			hostId: target.hostId,
			hostName: name(target.hostId),
			memory: target.keepsMemory ? ("kept" as const) : ("restarts" as const),
			...(target.pauseMs === undefined ? {} : { pauseMs: target.pauseMs }),
			...(target.restartReason === undefined ? {} : { restartReason: target.restartReason }),
		}))
		.sort((a, b) => a.hostName.localeCompare(b.hostName));
}

/** The hosts a microVM may move to as far as the console can tell from the hosts it reads (`moveTargets`). */
async function listedMoveTargets(context: Context, sandbox: UiSandbox): Promise<readonly UiMoveTarget[]> {
	const hosts = await visibleHosts(context, sandbox.accountId);
	for (const host of hosts) context.hostNames.set(host.id, host.name);
	const own = hosts.find((host) => host.id === sandbox.hostId);
	if (own === undefined) return [];
	return hosts
		.filter(
			(host) =>
				host.id !== own.id &&
				host.state === "online" &&
				host.tiers.includes("microvm") &&
				host.poolId === own.poolId &&
				(host.accountId === undefined || host.accountId === sandbox.accountId) &&
				(host.arch === undefined || own.arch === undefined || host.arch === own.arch),
		)
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((host) => ({ hostId: host.id, hostName: host.name }));
}
