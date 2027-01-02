/**
 * What a call on a sandbox starts and ends with: who may reach it and whether it runs, what an account being deleted may
 * still make, and then what is said of it: its events, its failures, its usage and how the API answers it.
 *
 * Needs the ground and the hosts. Before whatever changes a sandbox, as each change is said (`events.saying`).
 */
import { createAccountFence } from "../accounts/account-fence.ts";
import { createEvents } from "../events.ts";
import { createFailures } from "../failures.ts";
import { START_HOLD_MS } from "../not-running.ts";
import { createSandboxAccess } from "../sandbox-access.ts";
import { createSandboxViews } from "../sandbox-view.ts";
import type { ComputeServiceOptions } from "../service-types.ts";
import { createUsage } from "../usage/usage.ts";
import type { Ground } from "./ground.ts";
import type { HostsAndDisks } from "./hosts-and-disks.ts";

export type AccessAndEvents = ReturnType<typeof createAccessAndEvents>;

export function createAccessAndEvents(
	options: ComputeServiceOptions,
	groups: {
		readonly ground: Ground;
		readonly hostsAndDisks: HostsAndDisks;
	},
) {
	const { dispatcher, exporter, outbound, secrets, sealer } = options;
	const { base, live, records, once, limits, rates, apiBasePath, startPollMs, imagePatching, activity } = groups.ground;
	const { store, now, work } = base;
	const { baseView } = imagePatching;
	const { hostRegistry, snapshotBytes } = groups.hostsAndDisks;

	// Who may reach a sandbox, and whether it runs (`sandbox-access.ts`).
	const access = createSandboxAccess({
		store,
		now,
		apiBasePath,
		startHoldMs: options.startHoldMs ?? START_HOLD_MS,
		startPollMs,
		...(options.sessionLive === undefined ? {} : { sessionLive: options.sessionLive }),
		work,
		records,
		hosts: hostRegistry,
		activity,
		live,
	});

	// What may still be made in an account being deleted (`account-fence.ts`).
	const fence = createAccountFence({ store, now, records, snapshotBytes });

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

	// Work that failed, as its sandbox's record says it (`failures.ts`).
	const failures = createFailures({ records, saying });

	// What hosts and sandboxes use, and what it costs (`usage/usage.ts`).
	const usage = createUsage({
		...base,
		rates,
		limits,
		records,
		access,
		emit,
		hosts: hostRegistry,
	});

	// Sandboxes as the API answers them (`sandbox-view.ts`).
	const views = createSandboxViews({ store, now, rates, hosts: hostRegistry, usage, baseView });

	return { access, fence, events, failures, usage, views };
}
