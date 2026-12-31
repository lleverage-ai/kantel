/**
 * An account's GitHub runner integrations: connected to a GitHub App, changed and removed, and their runner kinds, each
 * checked and put in a pool. The broker that makes runners for jobs is `github-runners.ts`'s.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { AccountFence } from "./account-fence.ts";
import {
	actingAccount,
	keyPrincipal,
	newApiKeySecret,
	type Principal,
	requireGrantable,
	requireScope,
} from "./auth.ts";
import type { SandboxBackend } from "./backend.ts";
import { convertManifest, type GithubApp, importAppKey } from "./github-app.ts";
import { openManifestState, startManifest } from "./github-manifest.ts";
import {
	type GithubRunners,
	IDLE_TICK_MS,
	kindView,
	newGithubRunnersId,
	type RunnerPool,
	type StoredGithubRunners,
} from "./github-runners.ts";
import type { HostAdmin } from "./host-admin.ts";
import type { HostRegistry } from "./host-registry.ts";
import type { Idempotency } from "./idempotency.ts";
import type { Makers } from "./makers.ts";
import type { PoolRunners, PoolService } from "./pools.ts";
import { type Sealer, sealedAt } from "./secrets.ts";
import { checkDisk, checkShape } from "./shapes.ts";
import type { StickyDisks } from "./sticky-disks.ts";
import { type ComputeStore, OPERATOR_POOLS, type StoredApiKey } from "./store.ts";
import type { TemplateService } from "./templates.ts";
import { randomId, sha256Hex, unique } from "./util.ts";

/** How the GitHub runner broker reaches GitHub (`ComputeServiceOptions.githubRunners`). */
export interface GithubRunnersSettings {
	/** Default the global `fetch`. */
	readonly fetch?: typeof fetch;
	readonly log?: (message: string) => void;
	/** Makes the App's client; tests give a stand-in. Default `createGithubApp`. */
	readonly app?: (credentials: { readonly appId: number; readonly privateKey: string }) => GithubApp;
}
/** What GitHub runners' routes answer while they are off. */
const GITHUB_RUNNERS_OFF =
	"GitHub runners are off here; the deployment turns them on with KANTEL_GITHUB_RUNNERS=experimental";
/** What an integration's own key may do: make, run commands in and delete its runners' sandboxes. */
const GITHUB_RUNNER_SCOPES: readonly computeSchema.ApiKeyScope[] = [
	"sandboxes:read",
	"sandboxes:write",
	"sandboxes:delete",
	"exec",
];
/** What a broker key needs as well while one of its integration's pools commits sticky disks. */
const GITHUB_RUNNER_COMMIT_SCOPE: computeSchema.ApiKeyScope = "snapshots:write";
/** The most runner kinds an integration has, across its pools: as many as its `pools` take. */
const MAX_RUNNER_KINDS = 20;
/** How often a change of an integration's kinds is made again because they changed meanwhile, before it is refused. */
const KIND_CHANGE_ATTEMPTS = 50;
/** The runner group every GitHub organization starts with. Which its runners join can be changed once it is connected. */
const DEFAULT_RUNNER_GROUP = 1;
/** Runner pools as the integration's `pools` take them: never with a pool, which those don't say. */
const unpooled = (pools: readonly RunnerPool[]): RunnerPool[] => pools.map(({ poolId: _pool, ...pool }) => pool);
/** Whether one of `pools` commits its runners' copies of its sticky disks. */
const poolsCommit = (pools: readonly RunnerPool[]): boolean =>
	pools.some((pool) => pool.stickyDisks?.some((sticky) => sticky.commit !== undefined) === true);
/** The scopes a broker key needs for `pools`. */
const githubRunnerScopes = (pools: readonly RunnerPool[]): computeSchema.ApiKeyScope[] => [
	...GITHUB_RUNNER_SCOPES,
	...(poolsCommit(pools) ? [GITHUB_RUNNER_COMMIT_SCOPE] : []),
];

/** `kind` with each setting `change` names: `null` removes one. */
const changedKind = (kind: RunnerPool, change: object): RunnerPool =>
	Object.fromEntries(
		Object.entries({ ...kind, ...change }).filter(([, value]) => value !== null),
	) as unknown as RunnerPool;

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
	readonly hosts: Pick<HostRegistry, "ensureHosts" | "mayShare" | "placementPool" | "poolName">;
	readonly pools: PoolService;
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
	placeRunnerKinds(record: StoredGithubRunners): Promise<StoredGithubRunners>;
	readonly poolRunners: PoolRunners;
	/** Answers a GitHub App's webhook (`ComputeService.githubWebhook`). */
	githubWebhook(integrationId: string, request: Request): Promise<Response>;
}

export function createRunnerIntegrations(options: RunnerIntegrationsOptions): RunnerIntegrations {
	const { store, backend, now, apiBasePath, runnerSettings, requireSealer, githubRunners } = options;
	const { pools, templates, publicUrlView, once, wake } = options;
	const { ensureHosts, mayShare, placementPool, poolName } = options.hosts;
	const { poolOfStickyDisks, requireSticky, stickyDisksFor } = options.stickyDisks;
	const { boundTo, holdKey } = options.fence;
	const { actorOf } = options.makers;

	const requireGithubRunners = (): void => {
		if (runnerSettings === undefined) throw new KantelError("not_supported", GITHUB_RUNNERS_OFF);
	};
	/** The account's integration `id`, for a caller who may administer it; `not_found` for any other. */
	async function githubRunnersFor(principal: Principal, id: string): Promise<StoredGithubRunners> {
		requireGithubRunners();
		const record = await store.githubRunners.get(id);
		if (record === undefined || record.retiringAt !== undefined) {
			throw new KantelError("not_found", "No such GitHub runner integration");
		}
		const { role } = await actingAccount(store, principal, record.accountId).catch(() => {
			throw new KantelError("not_found", "No such GitHub runner integration");
		});
		requireScope(principal, "account:admin", role);
		return record;
	}
	const githubWebhookUrl = async (request: Request, id: string) =>
		`${(await publicUrlView(request)).publicUrl}${apiBasePath}/github-runners/${id}/webhook`;
	/** Checks a pool list: labels unique, and each template one the account has. */
	async function checkPools(accountId: string, pools: readonly RunnerPool[]): Promise<void> {
		const labels = new Set<string>();
		const capabilities = await backend.capabilities();
		const presets = [...capabilities.sizes, ...capabilities.hosts.flatMap((host) => host.sizes ?? [])];
		for (const pool of pools) {
			if (labels.has(pool.label)) throw new KantelError("invalid", `Two pools have the label ${pool.label}`);
			labels.add(pool.label);
			// The constraints a create holds the shape to, its hosts' preset sizes included, so a pool that can never make a
			// runner is refused now.
			checkShape("microvm", pool.resources, presets);
			checkDisk("microvm", pool.resources.diskGb);
			await templates.templateIn(accountId, pool.template);
			if ((pool.stickyDisks?.length ?? 0) > 0) {
				requireSticky();
				const attached = await stickyDisksFor(accountId, pool.stickyDisks ?? []);
				// A kind's runners are made in its pool, and a sticky disk is attached only in its own.
				const held = pool.poolId === undefined ? undefined : await poolOfStickyDisks(attached, await ensureHosts());
				if (held !== undefined && held.poolId !== pool.poolId) {
					throw new KantelError(
						"invalid",
						`The sticky disk ${held.disk} is in pool ${await poolName(held.poolId)}, not ${pool.label}'s pool ${await poolName(pool.poolId ?? "")}: a runner kind's sticky disks are in its pool`,
					);
				}
			}
		}
	}
	/** Makes an integration of a GitHub App, and the API key its runners act through. */
	async function connectGithub(
		principal: Principal,
		acting: Awaited<ReturnType<typeof actingAccount>>,
		id: string,
		app: Pick<StoredGithubRunners, "name" | "appId" | "owner" | "scope" | "pools"> & {
			readonly codeHash?: string;
			readonly runnerGroupId?: number;
			readonly repositories?: readonly string[];
			readonly privateKey: string;
			/** The one its App has already; absent, a new one. */
			readonly webhookSecret?: string;
		},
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
		await holdKey(key).catch(async (error: unknown) => {
			await store.githubRunners.delete(id);
			throw error;
		});
		// Arm the idle tick so reconcile and cleanup run even if the first webhooks are missed or unmatched.
		await wake(t + IDLE_TICK_MS);
		return { record, webhookSecret: sealed.secret };
	}
	/**
	 * Gives an integration's broker key the scope its runners' sticky disk commits need, when it lacks it: only from a
	 * caller who may grant that scope, and never to a revoked key, which stays as it is.
	 */
	async function grantRunnerCommits(principal: Principal, keyId: string): Promise<void> {
		const key = await store.apiKeys.get(keyId);
		if (key === undefined || key.revokedAt !== undefined || key.scopes.includes(GITHUB_RUNNER_COMMIT_SCOPE)) return;
		requireGrantable(principal, [GITHUB_RUNNER_COMMIT_SCOPE]);
		await store.apiKeys.update(keyId, (current) =>
			current.revokedAt !== undefined || current.scopes.includes(GITHUB_RUNNER_COMMIT_SCOPE)
				? undefined
				: { ...current, scopes: [...current.scopes, GITHUB_RUNNER_COMMIT_SCOPE] },
		);
	}

	/** What the broker logs: the deployment's runner log, else the process's. */
	const runnerLog = (message: string): void => (runnerSettings?.log ?? console.log)(`[github-runners] ${message}`);
	/**
	 * The pool a runner kind with none goes in, and why. The pool its sticky disks are in, where its runners went before
	 * kinds were in pools; else the one pool whose hosts its `hostLabels` select, of the hosts that could run its runners
	 * (microVM hosts its integration's runners may use, the account's own first, as placement prefers them); else, with
	 * no labels or labels that select hosts in several pools or none, the default pool its runners went to before: the
	 * account's own default where one of its hosts there could run them, else the deployment's where it may use that.
	 * Judged on the hosts as they are, not whether each is online now, so a host away for a moment doesn't move it. A
	 * failed read rejects, so the kind is placed on a later try rather than from what couldn't be read.
	 */
	async function kindPool(
		accountId: string,
		/** Whether its runners may run on the deployment's shared hosts (`mayShare` of its integration's key). */
		shared: boolean,
		kind: RunnerPool,
	): Promise<{ readonly poolId: string; readonly why: string }> {
		const hosts = await ensureHosts();
		if ((kind.stickyDisks?.length ?? 0) > 0) {
			// A disk gone, or two in different pools, says nothing of a pool; any other failure is thrown.
			const settled = (error: unknown) => {
				if (error instanceof KantelError && (error.code === "not_found" || error.code === "invalid")) return undefined;
				throw error;
			};
			const attached = await stickyDisksFor(accountId, kind.stickyDisks ?? []).catch(settled);
			const held = attached === undefined ? undefined : await poolOfStickyDisks(attached, hosts).catch(settled);
			if (held !== undefined) return { poolId: held.poolId, why: `its sticky disk ${held.disk} is there` };
		}
		const labels = Object.entries(kind.hostLabels ?? {});
		const could = hosts.filter(
			(host) =>
				host.state !== "revoked" &&
				host.tiers.includes("microvm") &&
				(host.accountId === accountId || (shared && host.accountId === undefined)) &&
				labels.every(([name, value]) => host.labels[name] === value),
		);
		const fallback = async (why: string) => {
			const choice = await placementPool(accountId, undefined, hosts, shared);
			const ran = (poolId: string | undefined) => poolId !== undefined && could.some((host) => host.poolId === poolId);
			const poolId = ran(choice.own) ? choice.own : ran(choice.shared) ? choice.shared : (choice.own ?? choice.shared);
			return { poolId: poolId ?? (await pools.defaultPool(accountId)).id, why };
		};
		if (labels.length === 0) return fallback("it has no host labels, so it went in the default pool");
		const own = could.filter((host) => host.accountId === accountId);
		const selected = unique((own.length > 0 ? own : could).flatMap((host) => host.poolId ?? []));
		const [only] = selected;
		if (selected.length === 1 && only !== undefined) return { poolId: only, why: "its host labels select hosts there" };
		return fallback(
			selected.length === 0
				? "its host labels select no host, so it went in the default pool"
				: "its host labels select hosts in several pools, so it went in the default pool",
		);
	}
	/**
	 * `kinds` each in a pool: one already in one stays there, one `current` has (by label) stays in that one's, and a new
	 * one goes where `kindPool` says.
	 */
	async function placedKinds(
		accountId: string,
		shared: boolean,
		kinds: readonly RunnerPool[],
		current: readonly RunnerPool[],
		/** The integration, by ID or name, for the log. */
		integration: string,
	): Promise<RunnerPool[]> {
		const placed: RunnerPool[] = [];
		for (const kind of kinds) {
			const kept = kind.poolId ?? current.find((other) => other.label === kind.label)?.poolId;
			if (kept !== undefined && (await store.pools.get(kept)) !== undefined) {
				placed.push({ ...kind, poolId: kept });
				continue;
			}
			const { poolId, why } = await kindPool(accountId, shared, kind);
			runnerLog(`${integration}: runner kind ${kind.label} is in pool ${await poolName(poolId)}: ${why}`);
			placed.push({ ...kind, poolId });
		}
		return placed;
	}
	/**
	 * Puts an integration's kinds that have no pool (kept before kinds were in pools, or whose pool went) in one, once:
	 * a kind given a pool meanwhile keeps it. Answers the record as it is then; one that couldn't be placed now is
	 * answered as it was, and placed on a later read.
	 */
	async function placeRunnerKinds(record: StoredGithubRunners): Promise<StoredGithubRunners> {
		const live = await Promise.all(
			record.pools.map(async (kind) => kind.poolId !== undefined && (await store.pools.get(kind.poolId)) !== undefined),
		);
		if (live.every(Boolean)) return record;
		try {
			const lacking = record.pools.filter((_kind, at) => live[at] !== true).map(({ poolId: _pool, ...kind }) => kind);
			const key = await store.apiKeys.get(record.keyId);
			const shared = key === undefined || (await mayShare(keyPrincipal(key)));
			const placed = await placedKinds(record.accountId, shared, lacking, [], record.id);
			// Only a kind still as it was read: one placed or moved meanwhile keeps that.
			const seen = new Map(record.pools.map((kind) => [kind.label, kind.poolId]));
			const updated = await store.githubRunners.update(record.id, (current) => {
				let changed = false;
				const kinds = current.pools.map((kind) => {
					const into = placed.find((other) => other.label === kind.label)?.poolId;
					if (into === undefined || !seen.has(kind.label) || seen.get(kind.label) !== kind.poolId) return kind;
					changed = true;
					return { ...kind, poolId: into };
				});
				return changed ? { ...current, pools: kinds } : undefined;
			});
			return updated ?? (await store.githubRunners.get(record.id)) ?? record;
		} catch (error) {
			runnerLog(
				`${record.id}: its runner kinds couldn't be put in pools yet: ${error instanceof Error ? error.message : String(error)}`,
			);
			return record;
		}
	}

	/**
	 * Changes an integration's kinds. `change` makes them from those it has now, answering each it leaves alone as it was
	 * given; the others are put in pools (`placedKinds`) and checked. Should any have changed by the time it is written
	 * (another call's setting, or a move between pools), it is all done again from them, so a call never undoes what it
	 * doesn't say. `also` changes the rest of the record in the same write.
	 */
	async function changeKinds(
		principal: Principal,
		found: StoredGithubRunners,
		change: (kinds: readonly RunnerPool[]) => readonly RunnerPool[],
		also: (current: StoredGithubRunners) => StoredGithubRunners = (current) => current,
	): Promise<StoredGithubRunners> {
		let latest: StoredGithubRunners | undefined = found;
		for (let attempt = 0; attempt < KIND_CHANGE_ATTEMPTS; attempt++) {
			if (latest === undefined || latest.retiringAt !== undefined) {
				throw new KantelError("not_found", "No such GitHub runner integration");
			}
			const record = await placeRunnerKinds(latest);
			const key = await store.apiKeys.get(record.keyId);
			const shared = key === undefined || (await mayShare(keyPrincipal(key)));
			const kinds = change(record.pools);
			const changed = kinds.filter((kind) => !record.pools.includes(kind));
			const placed = await placedKinds(record.accountId, shared, changed, record.pools, record.id);
			await checkPools(record.accountId, placed);
			// Kinds that commit need the key to commit: an integration made without that (or before it was granted) has its key
			// given it, by a caller who may grant it. Before the kinds change, so none commits with a key that can't.
			if (poolsCommit(placed)) await grantRunnerCommits(principal, record.keyId);
			const next = kinds.map((kind) => placed.find((other) => other.label === kind.label) ?? kind);
			const was = JSON.stringify(record.pools);
			const updated = await store.githubRunners.update(record.id, (current) =>
				current.retiringAt !== undefined || JSON.stringify(current.pools) !== was
					? undefined
					: also({ ...current, pools: next, updatedAt: now() }),
			);
			if (updated !== undefined) return updated;
			latest = await store.githubRunners.get(record.id);
		}
		throw new KantelError("conflict", "The integration's runner kinds kept changing: try again");
	}

	/** GitHub runner kinds as the account pools' `runners` read and write them: kept with their integrations. */
	const poolRunners: PoolRunners = {
		async of(owner, list) {
			const byPool = new Map<string, computeSchema.GithubRunnerKind[]>();
			for (const found of await store.githubRunners.list({ accountId: owner })) {
				if (found.retiringAt !== undefined) continue;
				const record = await placeRunnerKinds(found);
				for (const kind of record.pools) {
					if (kind.poolId === undefined || !list.some((pool) => pool.id === kind.poolId)) continue;
					byPool.set(kind.poolId, [...(byPool.get(kind.poolId) ?? []), kindView(record.id, kind)]);
				}
			}
			return byPool;
		},
		async in(pool) {
			const labels: string[] = [];
			const integrations =
				pool.owner === OPERATOR_POOLS
					? await store.githubRunners.list()
					: await store.githubRunners.list({ accountId: pool.owner });
			for (const found of integrations) {
				if (found.retiringAt !== undefined) continue;
				const record = await placeRunnerKinds(found);
				for (const kind of record.pools) if (kind.poolId === pool.id) labels.push(kind.label);
			}
			return labels;
		},
		async set(principal, pool, kinds) {
			requireGithubRunners();
			const accountId = pool.owner;
			// The integrations the call names, each the account's, and those with kinds in the pool now, which it replaces.
			const records = new Map<string, StoredGithubRunners>();
			for (const id of unique(kinds.map((kind) => kind.integration))) {
				const found = await store.githubRunners.get(id);
				if (found === undefined || found.retiringAt !== undefined || found.accountId !== accountId) {
					throw new KantelError("not_found", `No GitHub runner integration ${id} in the pool's account`);
				}
				records.set(id, await placeRunnerKinds(found));
			}
			for (const found of await store.githubRunners.list({ accountId })) {
				if (found.retiringAt !== undefined || records.has(found.id)) continue;
				const record = await placeRunnerKinds(found);
				if (record.pools.some((kind) => kind.poolId === pool.id)) records.set(found.id, record);
			}
			/** Each integration's kinds in the pool from now: the call's, a label it has in another pool moving here. */
			const mine = (id: string): RunnerPool[] =>
				kinds
					.filter((kind) => kind.integration === id)
					.map(({ integration: _integration, ...kind }) => ({ ...kind, poolId: pool.id }));
			const merged = (id: string, current: readonly RunnerPool[]): RunnerPool[] => {
				const here = mine(id);
				const labels = new Set(here.map((kind) => kind.label));
				return [...current.filter((kind) => kind.poolId !== pool.id && !labels.has(kind.label)), ...here];
			};
			// Every integration's kinds checked as they would be, before any is written.
			for (const [id, record] of records) {
				const next = merged(id, record.pools);
				if (next.length > MAX_RUNNER_KINDS) {
					throw new KantelError("invalid", `${record.name} would have more than ${MAX_RUNNER_KINDS} runner kinds`);
				}
				await checkPools(accountId, next);
				// Kinds that commit need the key to commit, given it first, as the integration's own update does.
				if (poolsCommit(next)) await grantRunnerCommits(principal, record.keyId);
			}
			// Each integration's write merges into its kinds as they are then, held to the limit again. Each is atomic; a call
			// changing several integrations writes them one after another.
			for (const id of records.keys()) {
				await store.githubRunners.update(id, (current) => {
					if (current.retiringAt !== undefined) return undefined;
					const next = merged(id, current.pools);
					if (next.length > MAX_RUNNER_KINDS) {
						throw new KantelError("invalid", `${current.name} would have more than ${MAX_RUNNER_KINDS} runner kinds`);
					}
					return { ...current, pools: next, updatedAt: now() };
				});
			}
		},
	};

	/** The pool a kind's call names, as the kind keeps it. */
	const inPool = async (accountId: string, pool: string | undefined): Promise<Pick<RunnerPool, "poolId">> =>
		pool === undefined ? {} : { poolId: (await pools.poolIn(accountId, pool)).id };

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
			const settings = (current: StoredGithubRunners): StoredGithubRunners => {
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
					updatedAt: now(),
				};
			};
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

		checkGithubRunners: async (principal, { params }, request) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			return githubRunners.check(record, await githubWebhookUrl(request, record.id));
		},

		putGithubRunnerKind: async (principal, { params, body }, request) => {
			const found = await githubRunnersFor(principal, params.githubRunnersId);
			const { label } = params;
			const { pool, ...settings } = body;
			const asked: RunnerPool = { label, ...settings, ...(await inPool(found.accountId, pool)) };
			const updated = await changeKinds(principal, found, (kinds) => {
				// In its place, so the list keeps its order.
				if (kinds.some((kind) => kind.label === label)) {
					return kinds.map((kind) => (kind.label === label ? asked : kind));
				}
				if (kinds.length >= MAX_RUNNER_KINDS) {
					throw new KantelError("invalid", `${found.name} has ${MAX_RUNNER_KINDS} runner kinds, the most it may`);
				}
				return [...kinds, asked];
			});
			return githubRunners.view(updated, await githubWebhookUrl(request, updated.id), true);
		},

		updateGithubRunnerKind: async (principal, { params, body }, request) => {
			const found = await githubRunnersFor(principal, params.githubRunnersId);
			const { label } = params;
			const { pool, ...settings } = body;
			const change = { ...settings, ...(await inPool(found.accountId, pool)) };
			const updated = await changeKinds(principal, found, (kinds) => {
				if (!kinds.some((kind) => kind.label === label)) {
					throw new KantelError("not_found", `No runner kind ${label}`);
				}
				return kinds.map((kind) => (kind.label === label ? changedKind(kind, change) : kind));
			});
			return githubRunners.view(updated, await githubWebhookUrl(request, updated.id), true);
		},

		deleteGithubRunnerKind: async (principal, { params }) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			if (!record.pools.some((kind) => kind.label === params.label)) {
				throw new KantelError("not_found", `No runner kind ${params.label}`);
			}
			await store.githubRunners.update(record.id, (current) => ({
				...current,
				pools: current.pools.filter((kind) => kind.label !== params.label),
				updatedAt: now(),
			}));
			return undefined;
		},

		listGithubRunnerJobs: async (principal, { params }) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			return { items: await githubRunners.jobs(record.id) };
		},
	};

	return {
		handlers,
		placeRunnerKinds,
		poolRunners,

		async githubWebhook(integrationId, request) {
			requireGithubRunners();
			return githubRunners.receive(integrationId, request);
		},
	};
}
