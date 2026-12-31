/**
 * The compute plane's wire shapes: accounts and organisations, sandboxes and their commands, files, ports and access,
 * snapshots, scoped API keys, the egress proxy's settings, environments and sandboxes' egress, templates, webhooks,
 * OpenTelemetry export, events, and the super-admin's hosts. The schemas are the contract: the types below are read from them (`Static`), and the SDK's types
 * are generated from them, so there is one definition of each shape.
 *
 * No shape carries a host's address, a machine's provider ID or a credential, except a secret the caller is shown once
 * when it is made (an API key's, a webhook's signing secret, a host's join token). A protected variable's value and a
 * secret file's contents are write-only: no shape answers them.
 */
export * from "./compute-schema/access.ts";
export * from "./compute-schema/accounts.ts";
export * from "./compute-schema/api-keys.ts";
export * from "./compute-schema/base-images.ts";
export * from "./compute-schema/commands.ts";
export { AccountScopedQuery, PageQueryCompute } from "./compute-schema/common.ts";
export * from "./compute-schema/device-login.ts";
export * from "./compute-schema/egress.ts";
export * from "./compute-schema/environments.ts";
export * from "./compute-schema/events.ts";
export * from "./compute-schema/files.ts";
export * from "./compute-schema/github-runners.ts";
export * from "./compute-schema/hosts.ts";
export * from "./compute-schema/mounts.ts";
export * from "./compute-schema/pools.ts";
export * from "./compute-schema/sandbox-shapes.ts";
export * from "./compute-schema/sandboxes.ts";
export * from "./compute-schema/snapshots.ts";
export * from "./compute-schema/sticky-disks.ts";
export * from "./compute-schema/telemetry.ts";
export * from "./compute-schema/templates.ts";
export * from "./compute-schema/usage.ts";
