/**
 * The compute plane's handlers: one per route of `@kantel/api`'s `computeRoutes`, over a `ComputeStore` and a
 * `SandboxBackend`. The service keeps every record (accounts, sandboxes and their lifecycle, commands, snapshots, keys,
 * webhooks, telemetry, hosts) and asks the backend only for machines and bytes.
 *
 * Each subject is a module of its own, which takes what it needs and gives what others ask of it (`createCommands`,
 * `createUsage`, `createEgress` and the rest). So is each thing a sandbox goes through: how it is made or forked, starts,
 * stops, moves, is upgraded and is made again (`creates.ts`, `starts.ts` over `boots.ts`, `stop-routes.ts` over
 * `stops.ts`, `moves.ts`, `upgrades.ts`, `recreations.ts`), and the sweep that finishes what a gateway left (`sweep.ts`).
 *
 * They are made in groups, one to a file of `service/`, each given the groups it needs; this module makes the groups in
 * order and joins their routes. A new part goes in the group of its subject, or a later one if it needs more than that
 * group is given: a group can't be given one made after it. Each file's header says what it makes, needs and precedes.
 *
 * A sandbox moves `starting` → `running` → `stopping` → `stopped` or `paused`, into `error` when the backend fails, and
 * through `deleting` to `deleted`. A lifecycle call puts the sandbox in its passing state and answers at once, leaving
 * the backend's work running in the background, or answers when it is done with `wait`; calls on one sandbox run one
 * after another. Every change is an event (`EVENT_TYPES`), stored, queued for the account's webhooks and exported as an
 * OpenTelemetry log record.
 *
 * Cost (`usage/usage.ts`) uses a rate table per vCPU and per GB of memory an hour; the default, `PLACEHOLDER_RATES`, is
 * a placeholder until real pricing exists. CPU seconds are estimated from the usage readings taken while a sandbox
 * runs.
 *
 * An environment (`environments/environments.ts`) is what a sandbox starts with: plain variables, protected ones,
 * secret files, repositories and egress grants. A protected variable's value is sealed (`secrets.ts`) and never
 * answered: the sandbox gets a placeholder of its own, and only the sandbox's host is given the value
 * (`egress/egress.ts`, over its link), for its egress proxy to swap in on requests to the variable's bindings.
 *
 * A template (experimental, `templates/templates.ts`) is a versioned microVM profile whose snapshots are built in the
 * background and kept as a cache apart from the account's snapshots; a create naming one starts from its newest ready
 * snapshot, or boots fresh.
 */

import type { PublicComputeRoutes, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import type { Principal } from "./auth.ts";
import { NO_MOUNTS } from "./mounts/mounts-service.ts";
import { createAccessAndEvents } from "./service/access-and-events.ts";
import { createAccountsAndCallers } from "./service/accounts-and-callers.ts";
import { createEgressAndEnvironments } from "./service/egress-and-environments.ts";
import { createFleet } from "./service/fleet.ts";
import { createGround } from "./service/ground.ts";
import { createHostsAndDisks } from "./service/hosts-and-disks.ts";
import { createSandboxLife } from "./service/sandbox-life.ts";
import { createSandboxUse } from "./service/sandbox-use.ts";
import { createTimedWork } from "./service/timed-work.ts";
import type { ComputeService, ComputeServiceOptions } from "./service-types.ts";

export { BACK_ON_HOST_REASON, GONE_FROM_HOST_REASON, HOST_REVOKED_REASON } from "./error-causes.ts";
export { hostExitReason } from "./hosts/host-reports.ts";
export { PLACEHOLDER_RATES, PROTECTED_VALUES_UNSUPPORTED } from "./service/ground.ts";
export { BUCKET_CREDENTIALS_UNSUPPORTED } from "./service/sandbox-use.ts";
export type { ComputeService, ComputeServiceOptions } from "./service-types.ts";
export { AUTO_STOP_REASON, IDLE_STOP_REASON } from "./sweep/due-stops.ts";
export { SNAPSHOT_COPIES_EVERY_MS } from "./sweep.ts";
export { BASE_IMAGE_VERSIONS_LISTED } from "./templates/image-patching.ts";

/**
 * What a gateway logs at start for its operator when it has a persistent store and no secrets key: what is refused,
 * and the setting that turns it on. Never shown to a user.
 */
export const secretsKeyMissing = (how: string): string =>
	`kantel: KANTEL_SECRETS_KEY is not set, so protected variables, secret files and bucket sources' credentials are refused. ${how}`;

/** The compute plane's handlers over a store and a backend: its parts, a group after those it needs, and their routes. */
export function createComputeService(options: ComputeServiceOptions): ComputeService {
	const ground = createGround(options);
	const hostsAndDisks = createHostsAndDisks(options, { ground });
	const accessAndEvents = createAccessAndEvents(options, { ground, hostsAndDisks });
	const sandboxUse = createSandboxUse(options, { ground, hostsAndDisks, accessAndEvents });
	const egressAndEnvironments = createEgressAndEnvironments(options, { ground, accessAndEvents, sandboxUse });
	const sandboxLife = createSandboxLife(options, {
		ground,
		hostsAndDisks,
		accessAndEvents,
		sandboxUse,
		egressAndEnvironments,
	});
	const fleet = createFleet(options, { ground, hostsAndDisks, accessAndEvents, sandboxUse, sandboxLife });
	const accountsAndCallers = createAccountsAndCallers(options, {
		ground,
		hostsAndDisks,
		accessAndEvents,
		sandboxUse,
		sandboxLife,
		fleet,
	});
	const { sweep, duties } = createTimedWork(options, {
		ground,
		hostsAndDisks,
		accessAndEvents,
		sandboxUse,
		egressAndEnvironments,
		sandboxLife,
		fleet,
		accountsAndCallers,
	});

	const { live, imagePatching, activity } = ground;
	const { work } = ground.base;
	const { access, events, usage } = accessAndEvents;
	const { stickyDisks, fileUrls, guestCalls, commands, snapshots } = sandboxUse;
	const mounts = sandboxUse.mounts ?? NO_MOUNTS;
	const { egress, environments } = egressAndEnvironments;
	const { templates, moves, upgrades, lostHosts, sandboxRoutes, creates, startHandlers, stopRoutes } = sandboxLife;
	const { runnerIntegrations, hostAdmin, poolHandlers, evacuations, hostReports, hostAnswers } = fleet;
	const { credentials, accounts, caller } = accountsAndCallers;

	const publicHandlers: RouteHandlers<PublicComputeRoutes, undefined> = {
		...credentials.publicHandlers,
	};

	const handlers: RouteHandlers<SignedInComputeRoutes, Principal> = {
		...credentials.handlers,
		...caller,
		...accounts.handlers,
		...usage.handlers,
		...sandboxRoutes.handlers,
		...creates.handlers,
		...startHandlers,
		...stopRoutes.handlers,
		...upgrades.handlers,
		...moves.handlers,
		...commands.handlers(upgrades.upgradeIsolate),
		...guestCalls.handlers,
		...fileUrls.handlers,
		...snapshots.handlers,
		...environments.handlers,
		...events.handlers,
		...stickyDisks.handlers,
		...runnerIntegrations.handlers,
		...hostAdmin.handlers,
		...evacuations.handlers,
		...imagePatching.handlers,
		...templates.handlers,
		...poolHandlers,
		...mounts.handlers,
	};

	imagePatching.readFirst(handlers);

	return {
		handlers,
		publicHandlers,
		stillAllowed: access.stillAllowed,

		noteActivity: activity.noteActivity,

		portListed: sandboxRoutes.portListed,
		portNotRunning: sandboxRoutes.portNotRunning,
		githubWebhook: runnerIntegrations.githubWebhook,

		sweep: sweep.sweep,
		sweepHost: sweep.sweepHost,
		...duties,
		...hostReports,
		...hostAnswers,

		publishTemplateBase: (input) => templates.publishTemplateBase(input),
		sampleUsage: usage.sampleUsage,
		recordUsage: usage.recordUsage,
		waitingSummaries: usage.waitingSummaries,
		sandboxEnv: environments.sandboxEnv,
		protectedTable: egress.protectedTable,
		signingKey: egress.signingKey,

		recordBases: imagePatching.recordBases,
		recordSnapshotSizes: hostsAndDisks.snapshotBytes.recordSnapshotSizes,
		recordEgress: egress.recordEgress,
		recordSigning: egress.recordSigning,

		async close() {
			activity.stopFlushing();
			work.close();
			commands.stopWaiting();
			await sweep.settled();
			await live.close();
			await work.idle();
		},

		bundleForHost: mounts.bundleForHost,
		bucketSourceForHost: mounts.bucketSourceForHost,

		reportSandboxLost: lostHosts.reportSandboxLost,

		serveFileUrl: fileUrls.serveFileUrl,

		idle: work.idle,
	};
}
