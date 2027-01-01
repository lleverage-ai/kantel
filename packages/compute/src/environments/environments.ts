/**
 * Environments (variables, protected ones, secret files, repositories, grants and signing keys), an account's proxy
 * settings, and which environments a sandbox has: their routes, and what a change to one sets going in the sandboxes it
 * is in. What of it reaches their hosts is `egress/egress.ts`'s.
 *
 * Put together here from its parts: an account's proxy settings (`proxy-settings.ts`), its environments
 * (`environment-routes.ts`), what is in one (`environment-contents.ts`, `environment-git-signing.ts`), the environments
 * a sandbox has (`sandbox-environments.ts`), and the routes on its egress (`egress-routes.ts`). Those on an environment
 * share `environment-records.ts`.
 */
import type { SandboxBackend } from "../backend.ts";
import type { Egress } from "../egress/egress.ts";
import { createEgressHandlers } from "../egress/egress-routes.ts";
import type { PolicyChanges } from "../egress/policy-changes.ts";
import { createProxyHandlers } from "../egress/proxy-settings.ts";
import type { ReadProxy } from "../egress/upstream-credentials.ts";
import type { Events } from "../events.ts";
import type { Idempotency } from "../idempotency.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { Sealer } from "../secrets.ts";
import type { ComputeStore } from "../store.ts";
import type { StoredSecrets } from "../stored-secrets.ts";
import type { GatewayWork } from "../work.ts";
import { createEnvironmentContentHandlers } from "./environment-contents.ts";
import { createEnvironmentGitSigningHandlers } from "./environment-git-signing.ts";
import { createEnvironmentRecords } from "./environment-records.ts";
import { createEnvironmentHandlers } from "./environment-routes.ts";
import type { EnvironmentSetup } from "./environment-setup.ts";
import { createSandboxEnvironments, type SandboxEnvironments } from "./sandbox-environments.ts";

type EnvironmentHandlers = ReturnType<typeof createProxyHandlers> &
	ReturnType<typeof createEnvironmentHandlers> &
	ReturnType<typeof createEnvironmentContentHandlers> &
	ReturnType<typeof createEnvironmentGitSigningHandlers> &
	ReturnType<typeof createEgressHandlers> &
	SandboxEnvironments["handlers"];

export interface EnvironmentsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly secrets: StoredSecrets;
	readonly readProxy: ReadProxy;
	/** The sealer, or a refusal that says the deployment has no secrets key. */
	readonly requireSealer: () => Sealer;
	readonly work: Pick<GatewayWork, "keepGoing" | "track">;
	readonly records: Pick<SandboxRecords, "later" | "patchSandbox" | "undeleted">;
	readonly access: Pick<SandboxAccess, "readableIn" | "readableOf" | "sandboxFor">;
	readonly egress: Egress;
	readonly policy: Pick<PolicyChanges, "changing">;
	readonly once: Idempotency["once"];
	readonly saying: Events["saying"];
	/** Puts the files and repositories a running sandbox has just been given in place. */
	readonly provision: EnvironmentSetup["provision"];
}

export interface Environments extends Omit<SandboxEnvironments, "handlers"> {
	readonly handlers: EnvironmentHandlers;
}

export function createEnvironments(options: EnvironmentsOptions): Environments {
	const environments = createEnvironmentRecords(options);
	const { handlers, ...sandboxEnvironments } = createSandboxEnvironments({ ...options, environments });
	return {
		...sandboxEnvironments,
		handlers: {
			...createProxyHandlers(options),
			...createEnvironmentHandlers({ ...options, environments }),
			...createEnvironmentContentHandlers({ ...options, environments }),
			...createEnvironmentGitSigningHandlers({ ...options, environments }),
			...createEgressHandlers(options),
			...handlers,
		},
	};
}
