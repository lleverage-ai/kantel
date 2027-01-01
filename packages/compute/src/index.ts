/**
 * `@kantel/compute`: the compute plane's control-plane API. `createComputeApi` serves `@kantel/api`'s `computeRoutes`
 * over a `SandboxBackend`, which `@kantel/hosts` implements over the hosts that joined. `createStubBackend` (`./stub`)
 * runs each sandbox in memory with a just-bash shell, for tests and local runs. `./serve` is a dev server over the stub.
 */
export type { InviteMailing } from "./accounts.ts";
export * from "./auth.ts";
export * from "./backend.ts";
export * from "./base-images.ts";
export * from "./base-status.ts";
export { bodyLimit, COMPUTE_BODY_LIMIT } from "./body-limits.ts";
export { UPGRADE_HEARTBEAT_MS } from "./claims.ts";
export {
	GRANT_KEY_OVERLAP_MS,
	GRANT_KEY_PUBLISH_MS,
	GRANT_KEY_REPLACE_AFTER_MS,
	GRANT_KEY_UNAVAILABLE,
	type GrantKeyring,
	type GrantKeyView,
} from "./disk-grant-keys.ts";
export * from "./disk-holders.ts";
export { HOLDINGS_RECONCILE_MS } from "./disk-holdings.ts";
export type { DiskLocateRequest, DiskLocation } from "./disk-locate.ts";
export { ROOTFS_VERSION, SNAPSHOT_VERSIONS, TEMPLATE_VERSION } from "./disk-objects.ts";
export {
	ACTIVITY_WRITE_MS,
	createDutyTimer,
	type DutySchedule,
	type DutyTimer,
	IDLE_STOP_GRACE_MS,
	TURN_MS,
	UPGRADE_STALE_MS,
} from "./due.ts";
export { EVACUATION_LEASE_MS } from "./evacuations.ts";
export { createGatewayApi, type DeploymentSettings, type GatewaySettings } from "./gateway-api.ts";
export * from "./git-signing.ts";
export * from "./github-app.ts";
export * from "./github-runners.ts";
export * from "./grants.ts";
export { SNAPSHOT_ORPHAN_GRACE_MS } from "./holdings-outcomes.ts";
export type { FetchesReport, HoldingsReport, ObjectHoldingsReport, StickyHoldingsReport } from "./holdings-report.ts";
export { DEFAULT_HOST_JOIN_COMMAND, HOST_NOT_REVOCABLE, publicOrigin } from "./host-admin.ts";
export * from "./http.ts";
export * from "./join-tokens.ts";
export * from "./live.ts";
export {
	HOST_LOST_AFTER_SETTING,
	HOST_LOST_REASON,
	hostLostAfterSetting,
	NOT_RECREATED,
	notRecreated,
} from "./lost-hosts.ts";
export * from "./mounts.ts";
export * from "./names.ts";
export * from "./needs-microvm.ts";
export {
	createOutbound,
	OUTBOUND_ALLOW_SETTING,
	type Outbound,
	type OutboundAllow,
	parseOutboundAllow,
	refusedDestinations,
} from "./outbound.ts";
export * from "./person.ts";
export { CREATE_SETTLE_GRACE_MS, RECREATED_STOP_REASON } from "./recreations.ts";
export * from "./routed-backend.ts";
export * from "./secrets.ts";
export * from "./service.ts";
export * from "./store.ts";
export { parseSealMode, SEAL_STORED_SETTING, type SealMode } from "./stored-secrets.ts";
export * from "./stub-backend.ts";
export { experimentalSwitch } from "./switches.ts";
export { type TarEntry, writeTar } from "./tar.ts";
export * from "./telemetry.ts";
/** How long a stored template build's lease lasts: the hosts service's build timeouts must stay within it. */
export { TEMPLATE_BUILD_LEASE_MS } from "./templates.ts";
export * from "./timing.ts";
export type { WaitingSummaries } from "./usage.ts";
export * from "./util.ts";
export * from "./webhooks.ts";
