// The compute console's model (experimental): what its pages show about accounts, sandboxes, snapshots, API keys, the
// egress proxy, webhooks, OpenTelemetry export, hosts and the plan, and the calls they make. These are the pages'
// own records, shaped for what they show; the console maps the public compute API's records onto them, and stories
// and the console's sample data serve them from `./fixtures.ts`. A page takes only the part of `ComputeSource` it
// calls, so a host can bind one page at a time as the API grows.

import type { AccountsSource } from "./model/accounts.ts";
import type { BillingSource } from "./model/billing.ts";
import type { DeviceLoginsSource } from "./model/devices.ts";
import type { EgressSource, ProxySource } from "./model/egress.ts";
import type { EnvironmentsSource } from "./model/environments.ts";
import type { HostsSource } from "./model/hosts.ts";
import type { BaseImagesSource } from "./model/images.ts";
import type { ApiKeysSource, PersonalTokensSource } from "./model/keys.ts";
import type { MountsSource } from "./model/mounts.ts";
import type { SandboxesSource } from "./model/sandboxes.ts";
import type { SnapshotsSource } from "./model/snapshots.ts";
import type { StickyDisksSource } from "./model/sticky-disks.ts";
import type { TelemetrySource } from "./model/telemetry.ts";
import type { TemplatesSource } from "./model/templates.ts";
import type { WebhooksSource } from "./model/webhooks.ts";
import type { RunnersSource } from "./runners/runners.ts";

export * from "./model/accounts.ts";
export * from "./model/billing.ts";
export * from "./model/cli.ts";
export * from "./model/devices.ts";
export * from "./model/egress.ts";
export * from "./model/environments.ts";
export * from "./model/hosts.ts";
export * from "./model/images.ts";
export * from "./model/keys.ts";
export * from "./model/mounts.ts";
export * from "./model/sandbox.ts";
export * from "./model/sandbox-shapes.ts";
export * from "./model/sandbox-views.ts";
export * from "./model/sandboxes.ts";
export * from "./model/snapshots.ts";
export * from "./model/sticky-disks.ts";
export * from "./model/telemetry.ts";
export * from "./model/templates.ts";
export * from "./model/webhooks.ts";

/**
 * How this Kantel is run. `self-hosted`: an operator runs the control plane and adds their own hosts; there's no
 * plan or bill, and the super-admin manages hosts. `hosted`: Kantel runs it as a paid service, with plans, limits and
 * a cost per sandbox (a demo: no payment is taken).
 */
export type HostingMode = "self-hosted" | "hosted";

export interface ComputeSource {
	readonly hosting: HostingMode;
	/** The domain sandbox addresses are under: `kantel.example.com`. */
	readonly domain: string;
	readonly accounts: AccountsSource;
	readonly sandboxes: SandboxesSource;
	readonly snapshots: SnapshotsSource;
	readonly keys: ApiKeysSource;
	/** The person's own personal access tokens; absent when signed in with a key, or on a gateway without them. */
	readonly personalTokens?: PersonalTokensSource;
	readonly proxy: ProxySource;
	readonly environments: EnvironmentsSource;
	/** Templates: only where the deployment has turned them on (experimental, `KANTEL_TEMPLATES`). */
	readonly templates?: TemplatesSource;
	readonly egress: EgressSource;
	readonly webhooks: WebhooksSource;
	readonly telemetry: TelemetrySource;
	/** The deployment's hosts: only for a super-admin. */
	readonly hosts?: HostsSource;
	/** The deployment's base images, their scans, and its templates: only for a super-admin. */
	readonly images?: BaseImagesSource;
	/**
	 * An account's own hosts, which run only its sandboxes: for everyone else, where the deployment lets accounts add
	 * machines of their own (experimental). Absent, it doesn't.
	 */
	readonly ownHosts?: (accountId: string) => HostsSource;
	/** Read-only mounts' bundles and bucket sources (experimental). Absent, the deployment hasn't turned mounts on. */
	readonly mounts?: MountsSource;
	/** Sticky disks (experimental). Absent, the deployment hasn't turned them on. */
	readonly stickyDisks?: StickyDisksSource;
	/** GitHub Actions runners (experimental). Absent, the deployment doesn't offer them. */
	readonly runners?: RunnersSource;
	/** Only when hosted. */
	readonly billing?: BillingSource;
	/** Approving a command line's sign-in, at `/device`. Absent where nothing can sign in that way. */
	readonly devices?: DeviceLoginsSource;
}

export { bytesText } from "../primitives/format.ts";

/** Plain error text for an unknown thrown value, falling back to `fallback`. */
export const messageOf = (caught: unknown, fallback: string): string =>
	caught instanceof Error ? caught.message : fallback;
