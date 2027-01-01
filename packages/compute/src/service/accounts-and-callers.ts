/**
 * People, organisations and how they sign in: accounts with their members and invites, their deletion, keys and device
 * logins, and what a caller is told of themselves and the deployment.
 *
 * Needs every group before it but egress and environments: deleting an account ends its sandboxes, and clears its
 * snapshots, disks, templates, hosts and runners. Before the timed work, which carries a deletion on.
 */
import { createAccountDeletion } from "../accounts/account-deletion.ts";
import { createAccounts } from "../accounts/accounts.ts";
import { createCaller } from "../caller.ts";
import { createCredentials } from "../credentials.ts";
import type { ComputeServiceOptions } from "../service-types.ts";
import type { AccessAndEvents } from "./access-and-events.ts";
import type { Fleet } from "./fleet.ts";
import type { Ground } from "./ground.ts";
import type { HostsAndDisks } from "./hosts-and-disks.ts";
import type { SandboxLife } from "./sandbox-life.ts";
import type { SandboxUse } from "./sandbox-use.ts";

export type AccountsAndCallers = ReturnType<typeof createAccountsAndCallers>;

export function createAccountsAndCallers(
	options: ComputeServiceOptions,
	groups: {
		readonly ground: Ground;
		readonly hostsAndDisks: HostsAndDisks;
		readonly accessAndEvents: AccessAndEvents;
		readonly sandboxUse: SandboxUse;
		readonly sandboxLife: SandboxLife;
		readonly fleet: Fleet;
	},
) {
	const { sealer } = options;
	const { base, records, once, wakes, makers } = groups.ground;
	const { store, now, work } = base;
	const { wake } = wakes;
	const { hostRegistry, snapshotBytes } = groups.hostsAndDisks;
	const { fence } = groups.accessAndEvents;
	const { stickyDisks, mounts, commands, stops } = groups.sandboxUse;
	const { beginStop } = stops;
	const { templates } = groups.sandboxLife;
	const { runners, hostAdmin } = groups.fleet;
	const { githubRunners } = runners;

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

	// Accounts, their members and invites (`accounts/accounts.ts`).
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
		mode: options.mode ?? "selfhosted",
		...(options.sandboxDomain === undefined ? {} : { sandboxDomain: options.sandboxDomain }),
		protectedValues: sealer !== undefined,
		features: {
			accountHosts: options.accountHosts === true,
			mounts: mounts !== undefined,
			stickyDisks: options.stickyDisks === true,
			templates: templates.enabled,
			images: options.baseImages !== undefined,
			githubRunners: options.githubRunners !== undefined,
		},
		accounts,
		hosts: hostRegistry,
	});

	return { credentials, accountDeletion, accounts, caller };
}
