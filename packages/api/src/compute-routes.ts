/**
 * The compute plane's routes: sandboxes (isolates and microVMs) behind one API, with their commands, files, ports,
 * desktop, browser and SSH, their snapshots, and the accounts, scoped API keys, proxy, environments, templates,
 * webhooks, OpenTelemetry export and hosts around them. A self-hosted gateway always serves them.
 *
 * Every route but a device sign-in's start and poll (`public`) takes a bearer: a scoped API key (`ksk_…`), or a person's
 * sign-in. A key acts in its own account; a person
 * acts in their personal account unless a route's `account` names an organisation they belong to. Each route names the
 * scope a key needs in its description, and a key without it is `forbidden`.
 */
import { accessRoutes } from "./compute-routes/access.ts";
import { accountHostRoutes } from "./compute-routes/account-hosts.ts";
import { accountRoutes } from "./compute-routes/accounts.ts";
import { apiKeyRoutes, personalTokenRoutes } from "./compute-routes/api-keys.ts";
import { baseImageRoutes } from "./compute-routes/base-images.ts";
import { commandRoutes } from "./compute-routes/commands.ts";
import { deviceLoginRoutes, pollDeviceLogin, startDeviceLogin } from "./compute-routes/device-login.ts";
import { proxyRoutes } from "./compute-routes/egress.ts";
import { environmentComputeRoutes } from "./compute-routes/environments.ts";
import { eventRoutes, webhookRoutes } from "./compute-routes/events.ts";
import { fileRoutes } from "./compute-routes/files.ts";
import { githubRunnerRoutes } from "./compute-routes/github-runners.ts";
import { hostRoutes } from "./compute-routes/hosts.ts";
import { mountRoutes } from "./compute-routes/mounts.ts";
import { sandboxRoutes } from "./compute-routes/sandboxes.ts";
import { snapshotRoutes } from "./compute-routes/snapshots.ts";
import { stickyDiskRoutes } from "./compute-routes/sticky-disks.ts";
import { telemetryRoutes } from "./compute-routes/telemetry.ts";
import { templateRoutes } from "./compute-routes/templates.ts";

export * from "./compute-routes/access.ts";
export * from "./compute-routes/account-hosts.ts";
export * from "./compute-routes/accounts.ts";
export * from "./compute-routes/api-keys.ts";
export * from "./compute-routes/base-images.ts";
export * from "./compute-routes/commands.ts";
export * from "./compute-routes/device-login.ts";
export * from "./compute-routes/egress.ts";
export * from "./compute-routes/environments.ts";
export * from "./compute-routes/events.ts";
export * from "./compute-routes/files.ts";
export * from "./compute-routes/github-runners.ts";
export * from "./compute-routes/hosts.ts";
export * from "./compute-routes/mounts.ts";
export * from "./compute-routes/pools.ts";
export * from "./compute-routes/sandboxes.ts";
export * from "./compute-routes/snapshots.ts";
export * from "./compute-routes/sticky-disks.ts";
export * from "./compute-routes/telemetry.ts";
export * from "./compute-routes/templates.ts";

/** Every compute-plane route, in the order the document and the SDK list them. */
export const computeRoutes = {
	...accountRoutes,
	...sandboxRoutes,
	...commandRoutes,
	...fileRoutes,
	...accessRoutes,
	...snapshotRoutes,
	...apiKeyRoutes,
	...personalTokenRoutes,
	...deviceLoginRoutes,
	...proxyRoutes,
	...environmentComputeRoutes,
	...templateRoutes,
	...eventRoutes,
	...webhookRoutes,
	...githubRunnerRoutes,
	...stickyDiskRoutes,
	...telemetryRoutes,
	// Before the hosts' `/admin/hosts/{hostId}`, which would otherwise take `images` for a host's ID.
	...baseImageRoutes,
	...hostRoutes,
	...accountHostRoutes,
	...mountRoutes,
} as const;

export type ComputeRoutes = typeof computeRoutes;

/** The compute routes that take no credential: a server answers them without signing the caller in. */
export const publicComputeRoutes = { startDeviceLogin, pollDeviceLogin } as const;
export type PublicComputeRoutes = typeof publicComputeRoutes;

/** The compute routes that sign the caller in first. */
export type SignedInComputeRoutes = Omit<ComputeRoutes, keyof PublicComputeRoutes>;
