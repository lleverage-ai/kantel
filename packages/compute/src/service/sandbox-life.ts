/**
 * What a sandbox goes through: made or forked (from a template, perhaps), booted, moved, upgraded, started and stopped
 * as it is asked, and lost with its host and made again. Its stops themselves are `sandbox-use.ts`'s.
 *
 * Needs every group before it: the ground, the hosts and disks, access and events, a sandbox's use, and egress and
 * environments. Before the runners, which make sandboxes and end them, and the sweep, which settles what was left.
 */
import { createBootSources } from "../boot-sources.ts";
import { createBoots } from "../boots.ts";
import { createCreates } from "../creates.ts";
import { checkVariableName, normaliseGrants } from "../environments/environment-forms.ts";
import { createLostHosts } from "../hosts/lost-hosts.ts";
import { createLosses } from "../losses.ts";
import { createMoves } from "../moves.ts";
import { createRecreations } from "../recreations.ts";
import { createSandboxRoutes } from "../sandbox-routes.ts";
import type { ComputeServiceOptions } from "../service-types.ts";
import { checkShape } from "../shapes.ts";
import { createStartHandlers } from "../starts.ts";
import { createStopRoutes } from "../stop-routes.ts";
import { createStuckStarts } from "../stuck-starts.ts";
import { createTemplateService } from "../templates/templates.ts";
import { createUpgrades } from "../upgrades.ts";
import type { AccessAndEvents } from "./access-and-events.ts";
import type { EgressAndEnvironments } from "./egress-and-environments.ts";
import type { Ground } from "./ground.ts";
import type { HostsAndDisks } from "./hosts-and-disks.ts";
import type { SandboxUse } from "./sandbox-use.ts";

export type SandboxLife = ReturnType<typeof createSandboxLife>;

export function createSandboxLife(
	options: ComputeServiceOptions,
	groups: {
		readonly ground: Ground;
		readonly hostsAndDisks: HostsAndDisks;
		readonly accessAndEvents: AccessAndEvents;
		readonly sandboxUse: SandboxUse;
		readonly egressAndEnvironments: EgressAndEnvironments;
	},
) {
	const { base, records, claims, once, apiBasePath, imagePatching, makers } = groups.ground;
	const { store, backend, now, work } = base;
	const { insertWithinCapacity } = records;
	const { keepGoing } = work;
	const { actorOf } = makers;
	const { templateChanges, hostRegistry, snapshotBytes } = groups.hostsAndDisks;
	const { buildHosts, hostMeshAddress } = hostRegistry;
	const { access, fence, events, failures, usage, views } = groups.accessAndEvents;
	const { saying, emit } = events;
	const { sandboxView } = views;
	const { stickyDisks, mounts, guestCalls, commands, snapshots, stops } = groups.sandboxUse;
	const { egress, environmentSetup, environments } = groups.egressAndEnvironments;
	const { egressFor } = egress;

	// Templates: their routes, their snapshot cache's builds (tracked, so `idle()` waits for them) and a create's start.
	const templates = createTemplateService({
		store,
		backend,
		now,
		changes: templateChanges,
		enabled: options.templates === true,
		keepGoing,
		buildHosts,
		// In its pool's mesh, with the pool's sync on, as the latest read of the hosts says.
		takesCopies: (hostId) => hostMeshAddress.has(hostId),
		buildEgress: async (accountId, grants) => (await egressFor(accountId, { grants, env: {} })).egress,
		normaliseGrants,
		checkVariableName,
		checkResources: (resources) => checkShape("microvm", resources),
		actorOf,
		once,
	});

	// What a start or recovery boots from, and where (`boot-sources.ts`).
	const bootSources = createBootSources({
		store,
		backend,
		hosts: hostRegistry,
		snapshots,
		snapshotBytes,
		stickyDisks,
	});

	// Boots (`boots.ts`), and the settling of one whose gateway has gone quiet (`stuck-starts.ts`).
	const boots = createBoots({
		...base,
		records,
		commands,
		egress,
		environmentSetup,
		stickyDisks,
		failures,
		saying,
	});
	const stuckStarts = createStuckStarts({
		...base,
		records,
		claims,
		commands,
		environmentSetup,
		boots,
		failures,
		saying,
	});

	// Moves between hosts (`moves.ts`).
	const moves = createMoves({
		...base,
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

	// Isolates' upgrades to microVMs (`upgrades.ts`).
	const upgrades = createUpgrades({
		...base,
		records,
		claims,
		hosts: hostRegistry,
		access,
		fence,
		egress,
		snapshots,
		snapshotBytes,
		guestCalls,
		bootSources,
		boots,
		environmentSetup,
		makers,
		usage,
		emit,
		once,
		sandboxView,
	});

	// How a loss ends (`losses.ts`), lost creates, and lost sandboxes made again (`recreations.ts`).
	const losses = createLosses({ store, commands, snapshotBytes, emit });
	const recreations = createRecreations({
		...base,
		...(options.sharedHosts === undefined ? {} : { sharedHosts: options.sharedHosts }),
		records,
		claims,
		hosts: hostRegistry,
		losses,
		egress,
		snapshotBytes,
		stickyDisks,
		boots,
		failures,
		stops,
		environmentSetup,
		saying,
		emit,
	});

	// Lost hosts and their sandboxes (`lost-hosts.ts`).
	const lostHosts = createLostHosts({
		...base,
		...(options.hostLostAfterMs === undefined ? {} : { hostLostAfterMs: options.hostLostAfterMs }),
		records,
		hosts: hostRegistry,
		losses,
		recreations,
	});

	// Sandboxes' lists, and what changes of their records alone (`sandbox-routes.ts`).
	const sandboxRoutes = createSandboxRoutes({
		...base,
		apiBasePath,
		rates: options.rates,
		records,
		access,
		hosts: hostRegistry,
		makers,
		snapshots,
		usage,
		views,
		once,
	});

	// Creates and forks (`creates.ts`).
	const creates = createCreates({
		...base,
		records,
		claims,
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
		insertWithinCapacity,
		sandboxView,
	});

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
		bootSources,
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

	return {
		templates,
		stuckStarts,
		moves,
		upgrades,
		recreations,
		lostHosts,
		sandboxRoutes,
		creates,
		startHandlers,
		stopRoutes,
	};
}
