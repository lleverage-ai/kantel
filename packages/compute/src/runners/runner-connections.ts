/**
 * How an integration comes to be: made of a GitHub App the account has, or of one GitHub makes for it from a manifest
 * (`github-manifest.ts`), with the API key its runners act through. Nothing is kept here.
 */
import type { RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { AccountFence } from "../accounts/account-fence.ts";
import { actingAccount, newApiKeySecret, type Principal, requireGrantable, requireScope } from "../auth.ts";
import type { HostAdmin } from "../hosts/host-admin.ts";
import type { Makers } from "../makers.ts";
import type { Sealer } from "../secrets.ts";
import type { ComputeStore, StoredApiKey } from "../store.ts";
import { randomId, sha256Hex } from "../util.ts";
import { convertManifest } from "./github-app.ts";
import { openManifestState, startManifest } from "./github-manifest.ts";
import { type GithubRunners, IDLE_TICK_MS, newGithubRunnersId, type StoredGithubRunners } from "./github-runners.ts";
import type { RunnerAccess } from "./runner-access.ts";
import type { GithubRunnersSettings } from "./runner-integrations.ts";
import { githubRunnerScopes } from "./runner-kinds.ts";

/** The runner group every GitHub organization starts with. Which its runners join can be changed once it is connected. */
const DEFAULT_RUNNER_GROUP = 1;

type RunnerConnectionRoutes = "startGithubApp" | "finishGithubApp";

export type RunnerConnectionHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, RunnerConnectionRoutes>;

/** The GitHub App an integration is made of, and what it is made with. */
type ConnectedApp = Pick<StoredGithubRunners, "name" | "appId" | "owner" | "scope" | "pools"> & {
	readonly codeHash?: string;
	readonly runnerGroupId?: number;
	readonly repositories?: readonly string[];
	readonly privateKey: string;
	/** The one its App has already; absent, a new one. */
	readonly webhookSecret?: string;
};

export interface RunnerConnectionsOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly runnerSettings?: Pick<GithubRunnersSettings, "fetch">;
	/** The sealer, or a refusal that says the deployment has no secrets key. */
	readonly requireSealer: () => Sealer;
	readonly githubRunners: Pick<GithubRunners, "seal" | "view">;
	readonly fence: Pick<AccountFence, "boundTo" | "holdKey">;
	readonly makers: Pick<Makers, "actorOf">;
	readonly publicUrlView: HostAdmin["publicUrlView"];
	/** Asks the deployment to wake at a time, for the broker's next pass. */
	readonly wake: (at: number) => Promise<void>;
	readonly access: Pick<RunnerAccess, "githubWebhookUrl" | "requireGithubRunners">;
}

export interface RunnerConnections {
	readonly handlers: RunnerConnectionHandlers;
	connectGithub(
		principal: Principal,
		acting: Awaited<ReturnType<typeof actingAccount>>,
		id: string,
		app: ConnectedApp,
	): Promise<{ readonly record: StoredGithubRunners; readonly webhookSecret: string }>;
}

export function createRunnerConnections(options: RunnerConnectionsOptions): RunnerConnections {
	const { store, now, runnerSettings, requireSealer, githubRunners, publicUrlView, wake } = options;
	const { boundTo, holdKey } = options.fence;
	const { actorOf } = options.makers;
	const { githubWebhookUrl, requireGithubRunners } = options.access;

	/** Makes an integration of a GitHub App, and the API key its runners act through. */
	async function connectGithub(
		principal: Principal,
		acting: Awaited<ReturnType<typeof actingAccount>>,
		id: string,
		app: ConnectedApp,
	): Promise<{ readonly record: StoredGithubRunners; readonly webhookSecret: string }> {
		// Its key acts for runners with what a create, a command and a delete need, and a commit where a pool commits,
		// and no more.
		const scopes = githubRunnerScopes(app.pools);
		requireGrantable(principal, scopes);
		const sealed = await githubRunners.seal(id, app.privateKey, app.webhookSecret);
		const { prefix, hash } = await newApiKeySecret();
		const t = now();
		const key: StoredApiKey = {
			id: randomId("key"),
			accountId: acting.account.id,
			name: `GitHub runners: ${app.name}`.slice(0, 100),
			prefix,
			scopes,
			sandboxIds: undefined,
			createdBy: actorOf(principal),
			createdAt: t,
			expiresAt: undefined,
			// Its secret is never shown: only the broker acts as it, by its ID.
			secretHash: hash,
			ownerUserId: principal.userId,
			...boundTo(acting),
		};
		const record: StoredGithubRunners = {
			id,
			accountId: acting.account.id,
			name: app.name,
			appId: app.appId,
			owner: app.owner,
			scope: app.scope,
			...(app.runnerGroupId === undefined ? {} : { runnerGroupId: app.runnerGroupId }),
			...(app.repositories === undefined ? {} : { repositories: [...app.repositories] }),
			pools: app.pools,
			enabled: true,
			keyId: key.id,
			privateKey: sealed.privateKey,
			webhookSecret: sealed.webhookSecret,
			...(app.codeHash === undefined ? {} : { codeHash: app.codeHash }),
			createdAt: t,
			updatedAt: t,
		};
		await store.connectGithubRunners(record, key);
		await holdKey(key, (revoked) => store.disconnectGithubRunners(id, revoked));
		// Arm the idle tick so reconcile and cleanup run even if the first webhooks are missed or unmatched.
		await wake(t + IDLE_TICK_MS);
		return { record, webhookSecret: sealed.secret };
	}

	const handlers: RunnerConnectionHandlers = {
		startGithubApp: async (principal, { body }, request) => {
			requireGithubRunners();
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			const id = newGithubRunnersId();
			return startManifest(
				requireSealer(),
				{
					id,
					accountId: account.id,
					userId: principal.userId,
					...(body.owner === undefined ? {} : { owner: body.owner }),
					webhookUrl: await githubWebhookUrl(request, id),
					pageUrl: `${(await publicUrlView(request)).publicUrl}/runners`,
				},
				now(),
			);
		},

		finishGithubApp: async (principal, { body }, request) => {
			requireGithubRunners();
			const started = await openManifestState(requireSealer(), body.state, principal.userId, now());
			const acting = await actingAccount(store, principal, started.accountId);
			requireScope(principal, "account:admin", acting.role);
			// GitHub answers a code once, so all that could refuse the call has to come first.
			requireGrantable(principal, githubRunnerScopes([]));
			const codeHash = await sha256Hex(body.code);
			const made = await store.githubRunners.get(started.id);
			if (made !== undefined) {
				if (made.codeHash !== codeHash || made.retiringAt !== undefined) {
					throw new KantelError("conflict", "This GitHub App is already connected");
				}
				// The same exchange again, its answer lost: what it made, its first pass armed as it may not have been.
				await wake(now() + IDLE_TICK_MS);
				return githubRunners.view(made, await githubWebhookUrl(request, made.id), true);
			}
			const app = await convertManifest(body.code, runnerSettings?.fetch === undefined ? {} : runnerSettings);
			const { record } = await connectGithub(principal, acting, started.id, {
				...app,
				codeHash,
				name: app.owner,
				scope: started.scope,
				...(started.scope === "organization" ? { runnerGroupId: DEFAULT_RUNNER_GROUP } : {}),
				pools: [],
			});
			return githubRunners.view(record, await githubWebhookUrl(request, record.id), true);
		},
	};

	return { handlers, connectGithub };
}
