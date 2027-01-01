/**
 * An account's GitHub runner integrations, as their routes have them: listed, made, changed, checked and removed. How one
 * is connected to its GitHub App is `runner-connections.ts`'s, and its kinds are `runner-kinds.ts`'s. The broker that
 * makes runners for jobs is `github-runners.ts`'s.
 */
import type { computeSchema, DeepReadonly, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { AccountFence } from "../accounts/account-fence.ts";
import { actingAccount, type Principal, requireGrantable, requireScope } from "../auth.ts";
import type { SandboxBackend } from "../backend.ts";
import type { StickyDisks } from "../disks/sticky-disks.ts";
import type { HostAdmin } from "../hosts/host-admin.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import type { PoolRecords, PoolRunners } from "../hosts/pools.ts";
import type { Idempotency } from "../idempotency.ts";
import type { Makers } from "../makers.ts";
import { type Sealer, sealedAt } from "../secrets.ts";
import type { ComputeStore } from "../store.ts";
import type { TemplateService } from "../templates/templates.ts";
import { type GithubApp, importAppKey } from "./github-app.ts";
import { type GithubRunners, newGithubRunnersId, type RunnerPool, type StoredGithubRunners } from "./github-runners.ts";
import { createRunnerAccess } from "./runner-access.ts";
import { createRunnerConnections } from "./runner-connections.ts";
import { createRunnerKindHandlers } from "./runner-kind-routes.ts";
import { createRunnerKinds, githubRunnerScopes } from "./runner-kinds.ts";
import type { RunnerPlacing } from "./runner-placing.ts";
import { createPoolRunners } from "./runner-pool-kinds.ts";

/** How the GitHub runner broker reaches GitHub (`ComputeServiceOptions.githubRunners`). */
export interface GithubRunnersSettings {
	/** Default the global `fetch`. */
	readonly fetch?: typeof fetch;
	readonly log?: (message: string) => void;
	/** Makes the App's client; tests give a stand-in. Default `createGithubApp`. */
	readonly app?: (credentials: { readonly appId: number; readonly privateKey: string }) => GithubApp;
}
/** Runner pools as the integration's `pools` take them: never with a pool, which those don't say. */
const unpooled = (pools: readonly RunnerPool[]): RunnerPool[] => pools.map(({ poolId: _pool, ...pool }) => pool);

/** An integration as `body` changes its settings, its kinds aside, with its new key sealed where it is given one. */
function changedSettings(
	current: StoredGithubRunners,
	body: DeepReadonly<computeSchema.UpdateGithubRunnersBody>,
	resealed: StoredGithubRunners["privateKey"] | undefined,
): StoredGithubRunners {
	const scope = body.scope ?? current.scope;
	const runnerGroupId = body.runnerGroupId === null ? undefined : (body.runnerGroupId ?? current.runnerGroupId);
	if (scope === "organization" && runnerGroupId === undefined) {
		throw new KantelError("invalid", "An organization's runners need runnerGroupId: the runner group they join");
	}
	const repositories = body.repositories === null ? undefined : (body.repositories ?? current.repositories);
	// Another owner or App: the installation is found again from that owner's next delivery.
	const moved =
		(body.owner !== undefined && body.owner.toLowerCase() !== current.owner.toLowerCase()) ||
		(body.appId !== undefined && body.appId !== current.appId);
	const { runnerGroupId: _group, repositories: _repositories, installationId, ...rest } = current;
	return {
		...rest,
		...(moved || installationId === undefined ? {} : { installationId }),
		...(body.name === undefined ? {} : { name: body.name }),
		...(body.appId === undefined ? {} : { appId: body.appId }),
		...(body.owner === undefined ? {} : { owner: body.owner }),
		...(body.enabled === undefined ? {} : { enabled: body.enabled }),
		...(resealed === undefined ? {} : { privateKey: resealed }),
		scope,
		...(runnerGroupId === undefined ? {} : { runnerGroupId }),
		...(repositories === undefined ? {} : { repositories: [...repositories] }),
	};
}

type RunnerRoutes =
	| "listGithubRunners"
	| "createGithubRunners"
	| "getGithubRunners"
	| "updateGithubRunners"
	| "rotateGithubRunnersSecret"
	| "deleteGithubRunners"
	| "startGithubApp"
	| "finishGithubApp"
	| "checkGithubRunners"
	| "putGithubRunnerKind"
	| "updateGithubRunnerKind"
	| "deleteGithubRunnerKind"
	| "listGithubRunnerJobs";

export type RunnerHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, RunnerRoutes>;

export interface RunnerIntegrationsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** Where the API's routes are served, for the webhook's address. */
	readonly apiBasePath: string;
	/** Absent, GitHub runners are off: every route answers `not_supported`. */
	readonly runnerSettings?: GithubRunnersSettings;
	/** The sealer, or a refusal that says the deployment has no secrets key. */
	readonly requireSealer: () => Sealer;
	readonly githubRunners: GithubRunners;
	readonly hosts: Pick<HostRegistry, "ensureHosts" | "mayShare" | "poolName">;
	readonly pools: Pick<PoolRecords, "poolIn">;
	readonly placing: RunnerPlacing;
	readonly templates: Pick<TemplateService, "templateIn">;
	readonly stickyDisks: Pick<StickyDisks, "poolOfStickyDisks" | "requireSticky" | "stickyDisksFor">;
	readonly fence: Pick<AccountFence, "boundTo" | "holdKey">;
	readonly makers: Pick<Makers, "actorOf">;
	readonly publicUrlView: HostAdmin["publicUrlView"];
	readonly once: Idempotency["once"];
	/** Asks the deployment to wake at a time, for the broker's next pass. */
	readonly wake: (at: number) => Promise<void>;
}

export interface RunnerIntegrations {
	readonly handlers: RunnerHandlers;
	readonly poolRunners: PoolRunners;
	/** Answers a GitHub App's webhook (`ComputeService.githubWebhook`). */
	githubWebhook(integrationId: string, request: Request): Promise<Response>;
}

export function createRunnerIntegrations(options: RunnerIntegrationsOptions): RunnerIntegrations {
	const { store, now, requireSealer, githubRunners, once } = options;
	const { mayShare } = options.hosts;
	const { placedKinds } = options.placing;

	const access = createRunnerAccess(options);
	const { githubRunnersFor, githubWebhookUrl, requireGithubRunners } = access;
	const runnerKinds = createRunnerKinds(options);
	const { changeKinds, checkPools } = runnerKinds;
	const connections = createRunnerConnections({ ...options, access });
	const { connectGithub } = connections;

	const handlers: RunnerHandlers = {
		listGithubRunners: async (principal, { query }, request) => {
			requireGithubRunners();
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:admin", role);
			const records = (await store.githubRunners.list({ accountId: account.id })).filter(
				(record) => record.retiringAt === undefined,
			);
			const includeStatus = query.status === true;
			const includeJobs = query.jobs === true;
			return {
				items: await Promise.all(
					records.map(async (record) =>
						githubRunners.view(record, await githubWebhookUrl(request, record.id), includeStatus, includeJobs),
					),
				),
			};
		},

		createGithubRunners: async (principal, { body, idempotencyKey }, request) => {
			requireGithubRunners();
			const acting = await actingAccount(store, principal, body.account);
			const { account, role } = acting;
			requireScope(principal, "account:admin", role);
			const scope = body.scope ?? "organization";
			if (scope === "organization" && body.runnerGroupId === undefined) {
				throw new KantelError("invalid", "An organization's runners need runnerGroupId: the runner group they join");
			}
			await importAppKey(body.privateKey);
			// Its kinds, each in a pool: where its sticky disks are, else where its host labels select (`kindPool`).
			const kinds = await placedKinds(account.id, await mayShare(principal), unpooled(body.pools ?? []), [], body.name);
			await checkPools(account.id, kinds);
			requireGrantable(principal, githubRunnerScopes(kinds));
			return once(
				principal,
				"createGithubRunners",
				{ body, idempotencyKey },
				async () => {
					const connected = await connectGithub(principal, acting, newGithubRunnersId(), {
						...body,
						scope,
						pools: kinds,
					});
					return {
						githubRunners: await githubRunners.view(
							connected.record,
							await githubWebhookUrl(request, connected.record.id),
							true,
						),
						webhookSecret: connected.webhookSecret,
					};
				},
				{ secret: true },
			);
		},

		getGithubRunners: async (principal, { params }, request) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			return githubRunners.view(record, await githubWebhookUrl(request, record.id), true);
		},

		updateGithubRunners: async (principal, { params, body }, request) => {
			const found = await githubRunnersFor(principal, params.githubRunnersId);
			if (body.privateKey !== undefined) await importAppKey(body.privateKey);
			const resealed =
				body.privateKey === undefined
					? undefined
					: await requireSealer().seal(body.privateKey, sealedAt("githubRunners", found.id, "privateKey"));
			const settings = (current: StoredGithubRunners): StoredGithubRunners => ({
				...changedSettings(current, body, resealed),
				updatedAt: now(),
			});
			// Its kinds as runner pools: each it has keeps its pool, and a new one goes where `kindPool` says.
			const { pools: asked } = body;
			const updated =
				asked === undefined
					? await store.githubRunners.update(found.id, settings)
					: await changeKinds(principal, found, () => unpooled(asked), settings);
			if (updated === undefined) throw new KantelError("not_found", "No such GitHub runner integration");
			return githubRunners.view(updated, await githubWebhookUrl(request, updated.id), true);
		},

		rotateGithubRunnersSecret: async (principal, { params, idempotencyKey }, request) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			return once(
				principal,
				"rotateGithubRunnersSecret",
				{ params, idempotencyKey },
				async () => {
					const { webhookSecret, secret } = await githubRunners.sealSecret(record.id);
					const t = now();
					const updated = await store.githubRunners.update(record.id, (current) =>
						current.retiringAt === undefined
							? { ...current, webhookSecret, webhookSecretAt: t, updatedAt: t }
							: undefined,
					);
					if (updated === undefined) throw new KantelError("not_found", "No such GitHub runner integration");
					return {
						githubRunners: await githubRunners.view(updated, await githubWebhookUrl(request, updated.id), true),
						webhookSecret: secret,
					};
				},
				{ secret: true },
			);
		},

		deleteGithubRunners: async (principal, { params }) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			// Its key first, so nothing makes another runner; the runners it made are still ended with it. The
			// integration is hidden from now, and kept until its runners have gone, which passes finish if this can't.
			const key = await store.apiKeys.get(record.keyId);
			if (key !== undefined && key.revokedAt === undefined) await store.apiKeys.put({ ...key, revokedAt: now() });
			await githubRunners.retire(record.id);
			return undefined;
		},

		checkGithubRunners: async (principal, { params }, request) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			return githubRunners.check(record, await githubWebhookUrl(request, record.id));
		},

		listGithubRunnerJobs: async (principal, { params }) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			return { items: await githubRunners.jobs(record.id) };
		},

		...connections.handlers,
		...createRunnerKindHandlers({ ...options, access, kinds: runnerKinds }),
	};

	return {
		handlers,
		poolRunners: createPoolRunners({ ...options, access, kinds: runnerKinds }),

		async githubWebhook(integrationId, request) {
			requireGithubRunners();
			return githubRunners.receive(integrationId, request);
		},
	};
}
