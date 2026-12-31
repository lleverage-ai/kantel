/**
 * Environments (variables, protected ones, secret files, repositories, grants and signing keys), an account's proxy
 * settings, and which environments a sandbox has: their routes, and what a change to one sets going in the sandboxes it
 * is in. What of it reaches their hosts is `egress.ts`'s.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { actingAccount, type Principal, requireScope, roleIn } from "./auth.ts";
import type { SandboxBackend } from "./backend.ts";
import { type Egress, SIGNING_LIVE_STATES } from "./egress.ts";
import { EGRESS_LOOKED_THROUGH, egressPage, egressWanted, encodeArrivals, parseArrivals } from "./egress-log.ts";
import {
	checkUrl,
	checkVariableName,
	clonePath,
	copyBinding,
	copyGrant,
	copyRepo,
	fileAad,
	gitSigningAad,
	grantsKey,
	newPlaceholder,
	nextSecretsVersion,
	normaliseBinding,
	normaliseGrants,
	normaliseRepo,
	proxyKey,
	reposKey,
	requireUnchanged,
	sandboxPath,
	unsetProxy,
	variableAad,
} from "./environment-forms.ts";
import {
	composeEnv,
	type EnvironmentResolution,
	environmentFields,
	environmentIdsOf,
	envLayersOf,
	MAX_SANDBOX_ENVIRONMENTS,
	protectedClashes,
	secretsVersionOf,
	shadowedOf,
	signingVersionOf,
} from "./environment-resolution.ts";
import type { Events } from "./events.ts";
import { normaliseAllowedEmails, parseGitSigningKey } from "./git-signing.ts";
import type { Idempotency } from "./idempotency.ts";
import { encodeNewestCursor, parseNewestCursor } from "./paging.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import { type SealedValue, type Sealer, sameSealedValue } from "./secrets.ts";
import {
	type ComputeStore,
	type ProvisionWork,
	type StoredAccount,
	type StoredEgressEntry,
	type StoredEnvironment,
	type StoredEnvironmentFile,
	type StoredEnvironmentGitSigning,
	type StoredEnvironmentVariable,
	type StoredProxy,
	type StoredSandbox,
	UniqueViolation,
} from "./store.ts";
import { requireSameOrigin, type StoredSecrets } from "./stored-secrets.ts";
import { base64ToBytes, messageOf, notFound, randomId, unique } from "./util.ts";
import type { GatewayWork } from "./work.ts";

/** Whether two lists of IDs are the same, in the same order. */
const sameIds = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length && a.every((id, index) => id === b[index]);

/** `pendingProvision` without an environment's own set-up (its files and repositories). */
export const pendingWithout = (
	sandbox: Pick<StoredSandbox, "pendingProvision">,
	environmentId: string,
): Pick<StoredSandbox, "pendingProvision"> => {
	const pending = (sandbox.pendingProvision ?? []).filter((work) => work.environmentId !== environmentId);
	return { pendingProvision: pending.length === 0 ? undefined : pending };
};

/** The set-up an environment a sandbox has just been given needs: its files, and its repositories. */
export const workFor = (environment: StoredEnvironment): ProvisionWork[] => [
	...(environment.files.length > 0
		? [{ id: randomId("pw", 8), kind: "files" as const, environmentId: environment.id }]
		: []),
	...(environment.repos.length > 0
		? [{ id: randomId("pw", 8), kind: "repos" as const, environmentId: environment.id }]
		: []),
];

/** The secret file paths whose winning environment differs between two resolutions, and that one of `after` wins. */
const changedWinners = (before: EnvironmentResolution, after: EnvironmentResolution): string[] =>
	[...after.files.entries()]
		.filter(([path, winner]) => before.files.get(path)?.environment.id !== winner.environment.id)
		.map(([path]) => path);
/** An environment's limits: its variables, its secret files, and their bytes in all (one record must hold them). */
export const MAX_ENVIRONMENT_VARIABLES = 200;
export const MAX_ENVIRONMENT_FILES = 20;
export const MAX_ENVIRONMENT_FILE_BYTES = 1024 * 1024;

type EnvironmentRoutes =
	| "getProxySettings"
	| "putProxySettings"
	| "listEnvironments"
	| "createEnvironment"
	| "getEnvironment"
	| "updateEnvironment"
	| "deleteEnvironment"
	| "setEnvironmentVariable"
	| "deleteEnvironmentVariable"
	| "setEnvironmentFile"
	| "deleteEnvironmentFile"
	| "putEnvironmentRepos"
	| "putEnvironmentGrants"
	| "setEnvironmentGitSigning"
	| "deleteEnvironmentGitSigning"
	| "listEgress"
	| "getSandboxEgress"
	| "putSandboxGrants"
	| "listSandboxEnvironments"
	| "attachSandboxEnvironment"
	| "detachSandboxEnvironment";

export type EnvironmentHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, EnvironmentRoutes>;

export interface EnvironmentsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly secrets: StoredSecrets;
	/** The sealer, or a refusal that says the deployment has no secrets key. */
	readonly requireSealer: () => Sealer;
	readonly work: Pick<GatewayWork, "keepGoing" | "track">;
	readonly records: Pick<SandboxRecords, "later" | "patchSandbox" | "undeleted">;
	readonly access: Pick<SandboxAccess, "readableIn" | "readableOf" | "sandboxFor">;
	readonly egress: Egress;
	readonly once: Idempotency["once"];
	readonly emit: Events["emit"];
	/** Puts the files and repositories a running sandbox has just been given in place. */
	readonly provision: (sandboxId: string, authorised: readonly StoredEnvironment[]) => Promise<void>;
}

export interface Environments {
	readonly handlers: EnvironmentHandlers;
	/** The environments a create names, one or several, in order: `not_found` for one the account hasn't. */
	environmentsNamed(
		accountId: string,
		one: string | undefined,
		many: readonly string[] | undefined,
	): Promise<StoredEnvironment[]>;
	refuseProtectedClashes(
		own: { readonly [name: string]: string },
		resolution: EnvironmentResolution,
		count: number,
	): void;
	/** A sandbox's env, for its host (`ComputeService.sandboxEnv`). */
	sandboxEnv(hostId: string, sandboxId: string): Promise<{ env: { [name: string]: string } } | undefined>;
}

export function createEnvironments(options: EnvironmentsOptions): Environments {
	const { store, backend, now, secrets, requireSealer, once, emit, provision } = options;
	const { keepGoing, track } = options.work;
	const { later, patchSandbox, undeleted } = options.records;
	const { readableIn, readableOf, sandboxFor } = options.access;
	const {
		bumpEgress,
		egressEntryView,
		environmentsOf,
		liveFrom,
		pushEgress,
		pushEnvironment,
		pushEnvironmentSigning,
		pushSigning,
		requireEnforcing,
		requireSigningCapable,
		resolved,
		sandboxEgressView,
		sandboxesWith,
		shadowsProtected,
	} = options.egress;

	const proxyView = (proxy: StoredProxy): computeSchema.ProxySettings => ({
		accountId: proxy.accountId,
		enabled: proxy.enabled,
		defaultAction: proxy.defaultAction,
		allow: [...proxy.allow],
		deny: [...proxy.deny],
		upstream:
			proxy.upstream === undefined
				? undefined
				: {
						url: proxy.upstream.url,
						headerNames:
							proxy.sealedUpstreamHeaders === undefined
								? Object.keys(proxy.upstreamHeaders ?? {})
								: [...proxy.upstream.headerNames],
					},
		attribution: proxy.attribution,
		updatedAt: proxy.updatedAt,
	});

	const variableView = (variable: StoredEnvironmentVariable): computeSchema.EnvironmentVariable => ({
		name: variable.name,
		protected: variable.protected,
		// Never a protected one's: it is kept sealed, and only its sandboxes' hosts are given it.
		...(variable.protected || variable.value === undefined ? {} : { value: variable.value }),
		bindings: variable.protected ? variable.bindings.map(copyBinding) : [],
		updatedAt: variable.updatedAt,
	});

	const fileView = (file: StoredEnvironmentFile): computeSchema.EnvironmentFile => ({
		path: file.path,
		mode: file.mode,
		sizeBytes: file.sizeBytes,
		updatedAt: file.updatedAt,
	});

	const gitSigningView = (signing: StoredEnvironmentGitSigning): computeSchema.EnvironmentGitSigning => ({
		format: signing.format,
		keyId: signing.keyId,
		fingerprint: signing.fingerprint,
		publicKey: signing.publicKey,
		allowedEmails: [...signing.allowedEmails],
		updatedAt: signing.updatedAt,
	});

	/** An environment as the API answers it; `account`, its account's sandboxes as `undeleted` read them, if read already. */
	async function environmentView(
		environment: StoredEnvironment,
		account?: readonly StoredSandbox[],
	): Promise<computeSchema.Environment> {
		const made = await sandboxesWith(environment, account);
		return {
			id: environment.id,
			accountId: environment.accountId,
			name: environment.name,
			...(environment.description === undefined ? {} : { description: environment.description }),
			variables: environment.variables.map(variableView),
			files: environment.files.map(fileView),
			repos: environment.repos.map(copyRepo),
			grants: environment.grants.map(copyGrant),
			...(environment.gitSigning === undefined ? {} : { gitSigning: gitSigningView(environment.gitSigning) }),
			sandboxCount: made.length,
			createdAt: environment.createdAt,
			updatedAt: environment.updatedAt,
		};
	}

	/** An environment the caller may act on with `scope`; `not_found` when it doesn't exist or isn't in their accounts. */
	async function environmentFor(
		principal: Principal,
		environmentId: string,
		scope: computeSchema.ApiKeyScope,
	): Promise<StoredEnvironment> {
		const environment = await store.environments.get(environmentId);
		if (environment === undefined) throw notFound("environment");
		const role = await roleIn(store, principal, environment.accountId);
		if (role === undefined) throw notFound("environment");
		requireScope(principal, scope, role);
		return environment;
	}

	/** The environment a create names in an account: an environment's ID, or its name. */
	async function environmentIn(accountId: string, ref: string): Promise<StoredEnvironment> {
		const byId = await store.environments.get(ref);
		if (byId !== undefined && byId.accountId === accountId) return byId;
		const [byName] = await store.environments.list({ accountId, name: ref });
		if (byName === undefined) throw notFound(`environment ${ref}`);
		return byName;
	}

	/** The environments a create names, `environment` or `environments`, in order; each once. */
	async function environmentsNamed(
		accountId: string,
		one: string | undefined,
		many: readonly string[] | undefined,
	): Promise<StoredEnvironment[]> {
		if (one !== undefined && many !== undefined) {
			throw new KantelError("invalid", "Give environment or environments, not both");
		}
		const refs = many ?? (one === undefined ? [] : [one]);
		if (refs.length > MAX_SANDBOX_ENVIRONMENTS) {
			throw new KantelError("invalid", `A sandbox has at most ${MAX_SANDBOX_ENVIRONMENTS} environments`);
		}
		const environments = await Promise.all(refs.map((ref) => environmentIn(accountId, ref)));
		const seen = new Set<string>();
		for (const environment of environments) {
			if (seen.has(environment.id))
				throw new KantelError("invalid", `The environment ${environment.name} is named twice`);
			seen.add(environment.id);
		}
		return environments;
	}

	/** Refuses a sandbox's own variable that would hide a protected variable of its environments. */
	function refuseProtectedClashes(
		own: { readonly [name: string]: string },
		resolution: EnvironmentResolution,
		count: number,
	): void {
		const [name] = protectedClashes(own, resolution);
		if (name === undefined) return;
		const of =
			count > 1 ? `of the environment ${resolution.variables.get(name)?.environment.name}` : "of the environment";
		throw new KantelError("invalid", `${name} is a protected variable ${of}; leave it out of env`);
	}

	/** A sandbox's environments, in order, with what each gives it and whether its files and repositories are to come. */
	async function sandboxEnvironmentsView(sandbox: StoredSandbox): Promise<computeSchema.SandboxEnvironments> {
		const environments = await environmentsOf(sandbox);
		const resolution = resolved(environments);
		const { own } = envLayersOf(sandbox);
		// Pending: its own files or repositories, or a path a move gave it whose file isn't written yet.
		const pending = new Set(
			(sandbox.pendingProvision ?? []).flatMap((work) =>
				work.kind === "paths"
					? (work.paths ?? []).map((path) => resolution.files.get(path)?.environment.id)
					: [work.environmentId],
			),
		);
		return {
			sandboxId: sandbox.id,
			environments: environments.map((environment) => ({
				id: environment.id,
				name: environment.name,
				shadowed: shadowedOf(environment, resolution, own, clonePath),
				pending: pending.has(environment.id),
			})),
			...(resolution.gitSigning === undefined
				? {}
				: {
						gitSigning: {
							environmentId: resolution.gitSigning.environment.id,
							format: resolution.gitSigning.item.format,
							keyId: resolution.gitSigning.item.keyId,
							fingerprint: resolution.gitSigning.item.fingerprint,
							allowedEmails: [...resolution.gitSigning.item.allowedEmails],
						},
					}),
		};
	}

	/**
	 * Gives a sandbox the environments `change` makes of its own, then works its env out again from them as they are now
	 * (its own variables over them), and moves its egress and its protected values' version on. A running sandbox takes
	 * the change at once: its egress and protected values, its env (for new shells, where its host can), and an attached
	 * environment's secret files and repositories, set up in the background. A stopped one gets those when it next runs.
	 */
	async function changeSandboxEnvironments(
		sandbox: StoredSandbox,
		change: (ids: string[]) => string[],
		how: { attached: StoredEnvironment } | { detached: string },
	): Promise<computeSchema.SandboxEnvironments> {
		const before = environmentIdsOf(sandbox);
		const ids = change([...before]);
		if (ids.length > MAX_SANDBOX_ENVIRONMENTS) {
			throw new KantelError("invalid", `A sandbox has at most ${MAX_SANDBOX_ENVIRONMENTS} environments`);
		}
		const settled = ["running", "stopped", "paused", "error"];
		if (!settled.includes(sandbox.state)) throw new KantelError("conflict", `The sandbox is ${sandbox.state}`);
		const read = await Promise.all(ids.map((id) => store.environments.get(id)));
		const environments = read.filter((environment): environment is StoredEnvironment => environment !== undefined);
		// The version its host was last given: the new floor goes past it, so no fetch answers below what it holds.
		const had = await environmentsOf(sandbox);
		const given = secretsVersionOf(had, sandbox.secretsFloor) ?? 0;
		const hadSigning = signingVersionOf(had, sandbox.signingFloor);
		const resolution = resolved(environments);
		const signingTouched =
			hadSigning !== undefined ||
			had.some((environment) => environment.gitSigning !== undefined) ||
			resolution.gitSigning !== undefined;
		const attached = "attached" in how ? how.attached : undefined;
		const moved = attached !== undefined && before.includes(attached.id);
		// The set-up it needs, recorded with the change: a newly attached environment's files and repositories, and the
		// paths whose winning file another environment now has (a move). A detach needs none: what it wrote stays.
		const newly = attached !== undefined && !moved ? workFor(attached) : [];
		const repaths = changedWinners(resolved(had), resolution).filter(
			(path) => moved || resolution.files.get(path)?.environment.id !== attached?.id,
		);
		const work: ProvisionWork[] = [
			...newly,
			...(attached !== undefined && repaths.length > 0
				? [{ id: randomId("pw", 8), kind: "paths" as const, paths: repaths }]
				: []),
		];
		if (attached !== undefined) {
			refuseProtectedClashes(envLayersOf(sandbox).own, resolution, environments.length);
			const enforced = attached.grants.length > 0 || attached.variables.some((variable) => variable.protected);
			if (enforced) await requireEnforcing([sandbox]);
			if (attached.gitSigning !== undefined) await requireSigningCapable([sandbox]);
		}
		let changed = await patchSandbox(sandbox.id, (current) => {
			if (!sameIds(environmentIdsOf(current), before)) {
				throw new KantelError("conflict", "The sandbox's environments changed meanwhile; try again");
			}
			if (!settled.includes(current.state)) throw new KantelError("conflict", `The sandbox is ${current.state}`);
			const envLayers = envLayersOf(current);
			const { env, placeholders } = composeEnv(envLayers, resolution, current.placeholders ?? {}, newPlaceholder);
			// Pending until a set-up has done it, running or not: if a stop gets there first, its next start does it.
			const kept =
				"detached" in how ? pendingWithout(current, how.detached).pendingProvision : current.pendingProvision;
			const pending = [...(kept ?? []), ...work];
			return {
				...current,
				...environmentFields(environments.map((environment) => environment.id)),
				pendingProvision: pending.length === 0 ? undefined : pending,
				env,
				envLayers,
				placeholders,
				// Past any version its host was given: it drops what it held, and fetches them again as they are now.
				secretsFloor: nextSecretsVersion(Math.max(given, current.secretsFloor ?? 0), now()),
				...(signingTouched
					? { signingFloor: nextSecretsVersion(Math.max(hadSigning ?? 0, current.signingFloor ?? 0), now()) }
					: {}),
				egressRevision: later(current.egressRevision),
			};
		});
		if (changed === undefined) throw notFound("sandbox");
		// Deleted while it was being attached, after the delete looked for its sandboxes: taken off again here, as the
		// delete would have, with the floor moved past what it may have given.
		let gone = false;
		if (attached !== undefined && (await store.environments.get(attached.id)) === undefined) {
			gone = true;
			const floor = nextSecretsVersion(Math.max(given, attached.secretsVersion, changed.secretsFloor ?? 0), now());
			changed = await patchSandbox(sandbox.id, (current) => ({
				...current,
				...environmentFields(environmentIdsOf(current).filter((id) => id !== attached.id)),
				...pendingWithout(current, attached.id),
				secretsFloor: Math.max(floor, current.secretsFloor ?? 0),
				...(signingTouched
					? {
							signingFloor: nextSecretsVersion(
								Math.max(hadSigning ?? 0, attached.signingVersion ?? 0, current.signingFloor ?? 0),
								now(),
							),
						}
					: {}),
				egressRevision: later(current.egressRevision),
			}));
			if (changed === undefined) throw notFound("sandbox");
		}
		const done = changed;
		await emit("sandbox.environments_changed", done.accountId, {
			sandbox: done,
			data: {
				...("attached" in how ? { attached: how.attached.id } : { detached: how.detached }),
				environmentIds: [...environmentIdsOf(done)],
			},
		}).catch(() => undefined);
		if (done.state === "running") {
			pushEgress([done]);
			const updateSecrets = backend.updateSecrets?.bind(backend);
			if (updateSecrets !== undefined && done.secretsFloor !== undefined) {
				keepGoing(updateSecrets(done.id, done.secretsFloor));
			}
			if (signingTouched) pushSigning([done]);
			keepGoing(deliverEnv(done));
			if (!gone && work.length > 0) {
				// Its repositories as this call read them, which the caller (who may run commands) authorised.
				keepGoing(track([done.id], () => provision(done.id, attached === undefined ? [] : [attached])));
			}
		} else if (signingTouched && SIGNING_LIVE_STATES.has(done.state)) {
			pushSigning([done]);
		}
		return sandboxEnvironmentsView(done);
	}

	/**
	 * Tells a running sandbox's host its env changed (`updateEnv`). The host applies the env Kantel has when it takes
	 * the notification (`sandboxEnv`, over its link), not the one sent, so however late one lands it never puts an older
	 * env back. A failure is an event; its next boot has the env anyway.
	 */
	async function deliverEnv(sandbox: StoredSandbox): Promise<void> {
		const updateEnv = backend.updateEnv?.bind(backend);
		if (updateEnv === undefined) return;
		try {
			await updateEnv(sandbox.id, sandbox.env);
		} catch (error) {
			await emit("sandbox.degraded", sandbox.accountId, {
				sandbox,
				data: {
					reason: `New commands have its environments' variables, but its env file (/etc/kantel/env) won't until it restarts: ${messageOf(error)}`,
				},
			}).catch(() => undefined);
		}
	}

	const nameTaken = (name: string) => new KantelError("conflict", `The account has an environment named ${name}`);

	/**
	 * Makes a write that may give an environment `name`. The store refuses one that would give a second environment of
	 * the account a name (`UniqueViolation`, a unique index in SQL), in the write itself: a create or rename, on any
	 * gateway, however long after it read, never commits a name another holds, and nothing is left to recover if it
	 * dies part-way. The refusal is `conflict`.
	 */
	async function naming<T>(name: string, write: () => Promise<T>): Promise<T> {
		try {
			return await write();
		} catch (error) {
			if (error instanceof UniqueViolation) throw nameTaken(name);
			throw error;
		}
	}

	/**
	 * Replaces an account's proxy settings with `replacing` of them, only while they are still `expected` (`proxyKey`):
	 * otherwise `conflict`. Settings never written read as `unsetProxy`'s, and the first write inserts them; another
	 * writer's insert meanwhile is read and compared like any change. The settings appearing and going again and again
	 * meanwhile is a `conflict` too.
	 */
	async function replaceProxyAsRead(
		account: StoredAccount,
		expected: string,
		replacing: (existing: StoredProxy | undefined) => StoredProxy,
	): Promise<StoredProxy> {
		const what = "The proxy settings";
		for (let attempt = 0; attempt < 3; attempt++) {
			const existing = await store.proxies.get(account.id);
			if (existing === undefined) {
				requireUnchanged(expected, proxyKey(proxyView(unsetProxy(account))), what);
				const settings = replacing(undefined);
				if (await store.proxies.insert(settings)) return settings;
				continue;
			}
			const changed = await store.proxies.update(account.id, (current) => {
				requireUnchanged(expected, proxyKey(proxyView(current)), what);
				return replacing(current);
			});
			if (changed !== undefined) return changed;
		}
		throw new KantelError("conflict", `${what} keep changing; read them again and redo the change`);
	}

	/** Changes an environment with `update`, answering it as written; `not_found` when it went meanwhile. */
	async function changeEnvironment(
		environmentId: string,
		change: (current: StoredEnvironment) => StoredEnvironment,
	): Promise<StoredEnvironment> {
		const changed = await store.environments.update(environmentId, change);
		if (changed === undefined) throw notFound("environment");
		return changed;
	}

	const handlers: EnvironmentHandlers = {
		// The proxy.

		getProxySettings: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			const stored = await store.proxies.get(account.id);
			return proxyView(stored ?? unsetProxy(account));
		},

		putProxySettings: async (principal, { body }) => {
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			if (body.upstream !== undefined && body.upstream !== null) checkUrl(body.upstream.url, "The upstream");
			const given = body.upstream?.headers;
			const withGiven = given === undefined ? undefined : await secrets.upstream.keep(account.id, given);
			/** The settings the body makes of `existing`, which keeps its upstream's header values when none are given. */
			const replacing = (existing: StoredProxy | undefined): StoredProxy => {
				const settings: StoredProxy = {
					id: account.id,
					accountId: account.id,
					enabled: body.enabled,
					defaultAction: body.defaultAction ?? "allow",
					allow: [...(body.allow ?? [])],
					deny: [...(body.deny ?? [])],
					attribution: body.attribution === true,
					updatedAt: now(),
				};
				if (body.upstream === undefined || body.upstream === null) return settings;
				const { url } = body.upstream;
				if (given !== undefined && withGiven !== undefined) {
					return withGiven({ ...settings, upstream: { url, headerNames: Object.keys(given) } });
				}
				return {
					...settings,
					upstream: {
						url,
						headerNames: existing === undefined ? [] : (proxyView(existing).upstream?.headerNames ?? []),
					},
					upstreamHeaders: existing?.upstreamHeaders ?? {},
					...(existing?.sealedUpstreamHeaders === undefined
						? {}
						: { sealedUpstreamHeaders: existing.sealedUpstreamHeaders }),
				};
			};
			let settings: StoredProxy;
			const checked = (existing: StoredProxy | undefined): StoredProxy => {
				if (body.upstream) requireSameOrigin(existing?.upstream, body.upstream, "The upstream");
				return replacing(existing);
			};
			if (body.expected === undefined) {
				settings = checked(await store.proxies.get(account.id));
				await store.proxies.put(settings);
			} else {
				settings = await replaceProxyAsRead(account, proxyKey(body.expected), checked);
			}
			// Header values kept from before may be in the clear.
			await secrets.upstream.convert(settings);
			// Running sandboxes take them now where the backend can; the rest when they next boot. Each with its own
			// protected hosts and grants.
			if (backend.updateEgress !== undefined) {
				// Each one's revision moves on first, so a boot under way reconciles, and an egress read before is ignored.
				const live = await store.sandboxes.list({ accountId: account.id }, { state: ["running", "starting"] });
				const bumped = await Promise.all(live.map((sandbox) => bumpEgress(sandbox.id)));
				pushEgress(
					bumped.filter((sandbox): sandbox is StoredSandbox => sandbox !== undefined && sandbox.state === "running"),
				);
			}
			return proxyView(settings);
		},

		// Environments, and sandboxes' egress.

		listEnvironments: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			const environments = await store.environments.list({ accountId: account.id });
			// The account's sandboxes once for every environment's count, not once each, all at once.
			const sandboxes = environments.length === 0 ? [] : await undeleted({ accountId: account.id });
			return { items: await Promise.all(environments.map((environment) => environmentView(environment, sandboxes))) };
		},

		createEnvironment: async (principal, { body, idempotencyKey }) => {
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			// Its name is the account's only once: a retry would be `conflict`, though the first call made it.
			return once(principal, "createEnvironment", { body, idempotencyKey }, async () => {
				const environmentId = randomId("env", 8);
				const at = now();
				const environment: StoredEnvironment = {
					id: environmentId,
					accountId: account.id,
					name: body.name,
					...(body.description === undefined || body.description === "" ? {} : { description: body.description }),
					variables: [],
					files: [],
					repos: [],
					grants: [],
					secretsVersion: 1,
					createdAt: at,
					updatedAt: at,
				};
				// An insert: its ID is new, so it never overwrites; the name is the store's to refuse.
				await naming(body.name, () => store.environments.insert(environment));
				return environmentView(environment);
			});
		},

		getEnvironment: async (principal, { params }) =>
			environmentView(await environmentFor(principal, params.environmentId, "account:read")),

		updateEnvironment: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			// Whatever name it writes (a new one, or the one it read, which it may no longer have), the store refuses it if
			// another environment holds it by then.
			const changed = await naming(body.name ?? environment.name, () =>
				changeEnvironment(environment.id, (current) => {
					const { description: _kept, ...rest } = current;
					const description = body.description === undefined ? current.description : body.description;
					return {
						...rest,
						name: body.name ?? current.name,
						...(description === undefined || description === "" ? {} : { description }),
						updatedAt: later(current.updatedAt),
					};
				}),
			);
			return environmentView(changed);
		},

		deleteEnvironment: async (principal, { params }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			// Its sandboxes keep their env and files, but lose it from their environments: their placeholders for its
			// variables stop resolving at once, at a floor past any version it gave them, and its grants go. Deleted first,
			// then its sandboxes looked for: one attached meanwhile is either found here or sees it gone after its own write.
			await store.environments.delete(environment.id);
			const holding = await sandboxesWith(environment);
			const hadSigning = environment.gitSigning !== undefined || environment.signingVersion !== undefined;
			const detached = await Promise.all(
				holding.map(async (sandbox) => {
					// Past the version its host was last given, from all its environments (this one included).
					const envList = await environmentsOf(sandbox);
					const given = secretsVersionOf(envList, sandbox.secretsFloor) ?? 0;
					const floor = nextSecretsVersion(Math.max(given, environment.secretsVersion), now());
					const signingGiven = signingVersionOf(envList, sandbox.signingFloor) ?? 0;
					const signingFloor = hadSigning
						? nextSecretsVersion(Math.max(signingGiven, environment.signingVersion ?? 0), now())
						: undefined;
					return patchSandbox(sandbox.id, (current) => ({
						...current,
						...environmentFields(environmentIdsOf(current).filter((id) => id !== environment.id)),
						secretsFloor: Math.max(floor, current.secretsFloor ?? 0),
						...(signingFloor === undefined ? {} : { signingFloor: Math.max(signingFloor, current.signingFloor ?? 0) }),
						...pendingWithout(current, environment.id),
						egressRevision: later(current.egressRevision),
					}));
				}),
			);
			const running = detached.filter((sandbox): sandbox is StoredSandbox => sandbox?.state === "running");
			const liveSigning = detached.filter(
				(sandbox): sandbox is StoredSandbox => sandbox !== undefined && SIGNING_LIVE_STATES.has(sandbox.state),
			);
			const updateSecrets = backend.updateSecrets?.bind(backend);
			if (updateSecrets !== undefined) {
				for (const sandbox of running) {
					if (sandbox.secretsFloor !== undefined) keepGoing(updateSecrets(sandbox.id, sandbox.secretsFloor));
				}
			}
			if (hadSigning) pushSigning(liveSigning);
			pushEgress(running);
			return undefined;
		},

		setEnvironmentVariable: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const name = params.name;
			checkVariableName(name);
			if (body.value === "" && body.protected === true) {
				throw new KantelError("invalid", "A protected variable's value can't be empty");
			}
			const bindingsGiven = body.bindings?.map(normaliseBinding);
			if ((body.protected ?? environment.variables.find((variable) => variable.name === name)?.protected) === true) {
				await requireEnforcing(await liveFrom(environment));
			}
			// A value given is sealed up front (sealing is async; the change below isn't) when it will be protected, as far as
			// the read above can tell; the change checks it again against the variable as it is.
			const sealsUpFront =
				body.value !== undefined &&
				body.value !== "" &&
				(body.protected ?? environment.variables.find((variable) => variable.name === name)?.protected) === true;
			const sealedGiven = sealsUpFront
				? await requireSealer().seal(body.value as string, variableAad(environment.id, name))
				: undefined;
			const at = now();
			// A running sandbox with a placeholder of this name may take its protected value from another of its
			// environments, which this one, later, now shadows or no longer does: its host must fetch them again.
			const shadowing = await shadowsProtected(environment, name);
			let touchesSecrets = false;
			// Built from the variable as the store has it, each time the change runs: a field left out is kept as it is now,
			// never as an earlier read had it (a bindings edit doesn't undo a rotation that landed meanwhile).
			const changed = await changeEnvironment(environment.id, (current) => {
				const existing = current.variables.find((variable) => variable.name === name);
				if (existing === undefined && current.variables.length >= MAX_ENVIRONMENT_VARIABLES) {
					throw new KantelError("invalid", `An environment has at most ${MAX_ENVIRONMENT_VARIABLES} variables`);
				}
				// Left out, a variable stays as protected as it is; a new one is plain.
				const wantProtected = body.protected ?? existing?.protected ?? false;
				const switching = existing !== undefined && existing.protected !== wantProtected;
				if (body.value === undefined && (existing === undefined || switching)) {
					throw new KantelError("invalid", "A new variable, or one turning protected or plain, needs a value");
				}
				let next: StoredEnvironmentVariable;
				if (wantProtected) {
					const bindings = bindingsGiven ?? (existing?.protected === true ? existing.bindings.map(copyBinding) : []);
					if (bindings.length === 0) {
						throw new KantelError("invalid", "A protected variable needs at least one binding: where its value may go");
					}
					if (body.value === "") throw new KantelError("invalid", "A protected variable's value can't be empty");
					if (body.value !== undefined && sealedGiven === undefined) {
						// It turned protected after the read above: the value wasn't sealed.
						throw new KantelError("conflict", `${name} changed meanwhile; try again`);
					}
					const sealed = sealedGiven ?? existing?.sealed;
					if (sealed === undefined) throw new KantelError("invalid", "The variable needs a value");
					next = { name, protected: true, sealed, bindings, updatedAt: at };
				} else {
					if (sealedGiven !== undefined) {
						// It turned plain after the read above: a value meant to be protected is never kept in the clear.
						throw new KantelError("conflict", `${name} changed meanwhile; try again`);
					}
					if (bindingsGiven !== undefined && bindingsGiven.length > 0) {
						throw new KantelError("invalid", "Only a protected variable has bindings");
					}
					next = { name, protected: false, value: body.value ?? existing?.value ?? "", bindings: [], updatedAt: at };
				}
				touchesSecrets = wantProtected || existing?.protected === true || shadowing;
				return {
					...current,
					// In its place, or last when it is new.
					variables:
						existing !== undefined
							? current.variables.map((variable) => (variable.name === name ? next : variable))
							: [...current.variables, next],
					secretsVersion: touchesSecrets ? nextSecretsVersion(current.secretsVersion, at) : current.secretsVersion,
					updatedAt: later(current.updatedAt),
				};
			});
			if (touchesSecrets) await pushEnvironment(changed, changed.secretsVersion);
			return environmentView(changed);
		},

		deleteEnvironmentVariable: async (principal, { params }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const existing = environment.variables.find((variable) => variable.name === params.name);
			if (existing === undefined) throw notFound("variable");
			const at = now();
			const touchesSecrets = existing.protected || (await shadowsProtected(environment, params.name));
			const changed = await changeEnvironment(environment.id, (current) => ({
				...current,
				variables: current.variables.filter((variable) => variable.name !== params.name),
				secretsVersion: touchesSecrets ? nextSecretsVersion(current.secretsVersion, at) : current.secretsVersion,
				updatedAt: at,
			}));
			if (touchesSecrets) await pushEnvironment(changed, changed.secretsVersion);
			return environmentView(changed);
		},

		setEnvironmentFile: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const path = sandboxPath(body.path);
			if (path === "/") throw new KantelError("invalid", "A secret file needs a file's path");
			// New contents are sealed up front (sealing is async; the change below isn't).
			let given: { readonly sealed: SealedValue; readonly sizeBytes: number } | undefined;
			if (body.content !== undefined) {
				const bytes = body.encoding === "base64" ? base64ToBytes(body.content) : new TextEncoder().encode(body.content);
				if (bytes.byteLength > MAX_ENVIRONMENT_FILE_BYTES) {
					throw new KantelError("invalid", "An environment's secret files are at most 1 MiB in all");
				}
				given = {
					sealed: await requireSealer().seal(bytes, fileAad(environment.id, path)),
					sizeBytes: bytes.byteLength,
				};
			}
			const at = now();
			// Built from the file as the store has it, each time the change runs: a mode-only edit keeps the contents as they
			// are now, and new contents keep the mode as it is now.
			const changed = await changeEnvironment(environment.id, (current) => {
				const existing = current.files.find((file) => file.path === path);
				if (existing === undefined && current.files.length >= MAX_ENVIRONMENT_FILES) {
					throw new KantelError("invalid", `An environment has at most ${MAX_ENVIRONMENT_FILES} secret files`);
				}
				const contents = given ?? existing;
				if (contents === undefined) throw new KantelError("invalid", "A new secret file needs its contents");
				const others = current.files
					.filter((file) => file.path !== path)
					.reduce((total, file) => total + file.sizeBytes, 0);
				if (given !== undefined && others + given.sizeBytes > MAX_ENVIRONMENT_FILE_BYTES) {
					throw new KantelError("invalid", "An environment's secret files are at most 1 MiB in all");
				}
				const file: StoredEnvironmentFile = {
					path,
					mode: body.mode ?? existing?.mode ?? 0o600,
					sizeBytes: contents.sizeBytes,
					sealed: contents.sealed,
					updatedAt: at,
				};
				return {
					...current,
					files:
						existing !== undefined
							? current.files.map((each) => (each.path === path ? file : each))
							: [...current.files, file],
					updatedAt: later(current.updatedAt),
				};
			});
			return environmentView(changed);
		},

		deleteEnvironmentFile: async (principal, { params, query }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const path = sandboxPath(query.path);
			if (!environment.files.some((file) => file.path === path)) throw notFound("secret file");
			const changed = await changeEnvironment(environment.id, (current) => ({
				...current,
				files: current.files.filter((file) => file.path !== path),
				updatedAt: now(),
			}));
			return environmentView(changed);
		},

		putEnvironmentRepos: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const repos = body.repos.map(normaliseRepo);
			const paths = repos.map(clonePath);
			if (new Set(paths).size !== paths.length) {
				throw new KantelError("invalid", "Two repositories would be cloned into one path; give one a path");
			}
			const expected = body.expected === undefined ? undefined : reposKey(body.expected);
			const changed = await changeEnvironment(environment.id, (current) => {
				requireUnchanged(expected, reposKey(current.repos), "The environment's repositories");
				return { ...current, repos, updatedAt: now() };
			});
			return environmentView(changed);
		},

		putEnvironmentGrants: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const grants = normaliseGrants(body.grants);
			if (grants.length > 0) await requireEnforcing(await liveFrom(environment));
			const expected = body.expected === undefined ? undefined : grantsKey(body.expected);
			const changed = await changeEnvironment(environment.id, (current) => {
				requireUnchanged(expected, grantsKey(current.grants), "The environment's grants");
				return { ...current, grants, updatedAt: later(current.updatedAt) };
			});
			await pushEnvironment(changed, undefined);
			return environmentView(changed);
		},

		setEnvironmentGitSigning: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			await requireSigningCapable(await liveFrom(environment));
			const sealer = requireSealer();
			const at = now();
			if (body.privateKey !== undefined) {
				const parsed = await parseGitSigningKey(body.privateKey, body.format);
				if (parsed.encrypted && (body.passphrase === undefined || body.passphrase === "")) {
					throw new KantelError("invalid", "This private key is passphrase-protected; supply its passphrase");
				}
				const emails =
					body.allowedEmails !== undefined
						? normaliseAllowedEmails(body.allowedEmails)
						: parsed.format === "gpg" && parsed.userIdEmails.length > 0
							? normaliseAllowedEmails(parsed.userIdEmails)
							: (() => {
									throw new KantelError("invalid", "allowedEmails is required for this signing key");
								})();
				const sealedKey = await sealer.seal(body.privateKey, gitSigningAad(environment.id, "privateKey"));
				const sealedPassphrase =
					body.passphrase !== undefined && body.passphrase !== ""
						? await sealer.seal(body.passphrase, gitSigningAad(environment.id, "passphrase"))
						: undefined;
				const changed = await changeEnvironment(environment.id, (current) => {
					const version = nextSecretsVersion(current.signingVersion ?? current.gitSigning?.version ?? 0, at);
					return {
						...current,
						gitSigning: {
							format: parsed.format,
							keyId: parsed.keyId,
							fingerprint: parsed.fingerprint,
							publicKey: parsed.publicKey,
							allowedEmails: emails,
							sealedKey,
							...(sealedPassphrase === undefined ? {} : { sealedPassphrase }),
							version,
							updatedAt: at,
						},
						signingVersion: version,
						updatedAt: later(current.updatedAt),
					};
				});
				await pushEnvironmentSigning(changed);
				return environmentView(changed);
			}
			if (environment.gitSigning === undefined) {
				throw new KantelError("invalid", "privateKey is required when setting a new Git signing key");
			}
			if (body.format !== undefined && body.format !== environment.gitSigning.format) {
				throw new KantelError(
					"invalid",
					`Cannot change format from ${environment.gitSigning.format} to ${body.format} without supplying a new privateKey`,
				);
			}
			if (body.allowedEmails === undefined && body.passphrase === undefined) {
				throw new KantelError("invalid", "Supply privateKey, allowedEmails or passphrase to update Git signing");
			}
			const nextEmails = body.allowedEmails === undefined ? undefined : normaliseAllowedEmails(body.allowedEmails);
			const nextSealedPassphrase =
				body.passphrase !== undefined && body.passphrase !== ""
					? await sealer.seal(body.passphrase, gitSigningAad(environment.id, "passphrase"))
					: undefined;
			const clearPassphrase = body.passphrase === "";
			if (clearPassphrase) {
				const openedKey = await sealer.openText(
					environment.gitSigning.sealedKey,
					gitSigningAad(environment.id, "privateKey"),
				);
				const parsed = await parseGitSigningKey(openedKey, environment.gitSigning.format);
				if (parsed.encrypted) {
					throw new KantelError("invalid", "Cannot clear the passphrase of a passphrase-protected private key");
				}
			}
			// A passphrase-only change (clear or replace) is validated against the private key read above; reject with
			// conflict if the key rotated before the atomic update runs so the stale passphrase can't overwrite the new key's.
			const expectedSealedKey = body.passphrase !== undefined ? environment.gitSigning.sealedKey : undefined;
			const changed = await changeEnvironment(environment.id, (current) => {
				const existing = current.gitSigning;
				if (existing === undefined) {
					throw new KantelError("invalid", "privateKey is required when setting a new Git signing key");
				}
				if (body.format !== undefined && body.format !== existing.format) {
					throw new KantelError(
						"invalid",
						`Cannot change format from ${existing.format} to ${body.format} without supplying a new privateKey`,
					);
				}
				if (expectedSealedKey !== undefined && !sameSealedValue(existing.sealedKey, expectedSealedKey)) {
					throw new KantelError(
						"conflict",
						"The environment's Git signing key changed concurrently; retry the passphrase update",
					);
				}
				const version = nextSecretsVersion(current.signingVersion ?? existing.version, at);
				const passphraseField = clearPassphrase
					? {}
					: nextSealedPassphrase !== undefined
						? { sealedPassphrase: nextSealedPassphrase }
						: existing.sealedPassphrase === undefined
							? {}
							: { sealedPassphrase: existing.sealedPassphrase };
				return {
					...current,
					gitSigning: {
						format: existing.format,
						keyId: existing.keyId,
						fingerprint: existing.fingerprint,
						publicKey: existing.publicKey,
						allowedEmails: nextEmails ?? existing.allowedEmails,
						sealedKey: existing.sealedKey,
						...passphraseField,
						version,
						updatedAt: at,
					},
					signingVersion: version,
					updatedAt: later(current.updatedAt),
				};
			});
			await pushEnvironmentSigning(changed);
			return environmentView(changed);
		},

		deleteEnvironmentGitSigning: async (principal, { params }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			if (environment.gitSigning === undefined) throw notFound("git signing key");
			const at = now();
			const changed = await changeEnvironment(environment.id, (current) => {
				const { gitSigning: _removed, ...rest } = current;
				const version = nextSecretsVersion(current.signingVersion ?? current.gitSigning?.version ?? 0, at);
				return {
					...rest,
					signingVersion: version,
					updatedAt: later(current.updatedAt),
				};
			});
			await pushEnvironmentSigning(changed);
			return environmentView(changed);
		},

		listEgress: async (principal, { query }) => {
			// One sandbox's is read as `getSandboxEgress` reads it.
			const one =
				query.sandboxId === undefined
					? undefined
					: (await sandboxFor(principal, query.sandboxId, "account:read", true)).sandbox;
			if (one !== undefined && query.account !== undefined && one.accountId !== query.account)
				throw notFound("sandbox");
			let accountId = one?.accountId;
			if (accountId === undefined) {
				const { account, role } = await actingAccount(store, principal, query.account);
				requireScope(principal, "account:read", role);
				accountId = account.id;
			}
			const wanted = egressWanted(query);
			const answer = (
				entries: readonly StoredEgressEntry[],
				sandboxes: ReadonlyMap<string, { readonly name: string }>,
			): computeSchema.EgressLogEntry[] =>
				entries.map((entry) => ({
					...egressEntryView(entry),
					sandboxId: entry.sandboxId,
					sandboxName: sandboxes.get(entry.sandboxId)?.name ?? entry.sandboxId,
				}));
			if (query.follow !== undefined) {
				const arrived = await store.egressReads.arrived(accountId, parseArrivals(query.follow), EGRESS_LOOKED_THROUGH);
				if (arrived === undefined) return { items: [] };
				const entries = arrived.entries.filter(
					(entry) => wanted(entry) && (one === undefined || entry.sandboxId === one.id),
				);
				const readable =
					one === undefined
						? await readableOf(principal, unique(entries.map((entry) => entry.sandboxId)), "account:read")
						: new Map([[one.id, one]]);
				const items = entries.filter((entry) => readable.has(entry.sandboxId)).sort((a, b) => b.at - a.at);
				return { items: answer(items, readable), followCursor: encodeArrivals(arrived.last) };
			}
			// A log's newest at one time is the last to arrive.
			const { size, after } = await parseNewestCursor(
				query.limit,
				query.cursor,
				(id) => store.seqOf("egress", id, { accountId }),
				Number.MAX_SAFE_INTEGER,
			);
			// Before the page is read, so what arrives meanwhile is in it or in what follows.
			const arrivals = query.cursor === undefined ? await store.egressReads.arrivals(accountId) : undefined;
			const readable =
				one === undefined ? await readableIn(principal, accountId, "account:read") : new Map([[one.id, one]]);
			const page = await egressPage(store.egressReads, [...readable.keys()], { size, after, wanted });
			return {
				items: answer(page.items, readable),
				...(page.next === undefined ? {} : { nextCursor: encodeNewestCursor(page.next) }),
				...(arrivals === undefined ? {} : { followCursor: encodeArrivals(arrivals) }),
			};
		},

		getSandboxEgress: async (principal, { params, query }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "account:read", true);
			return sandboxEgressView(sandbox, query.limit ?? 100);
		},

		putSandboxGrants: async (principal, { params, body }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "account:admin");
			const grants = normaliseGrants(body.grants);
			if (grants.length > 0) await requireEnforcing([sandbox]);
			// Its revision moves on with them, in the one write: an egress read before has the older revision, which its host
			// ignores once this one's has come; a boot under way sees it changed and reconciles.
			const expected = body.expected === undefined ? undefined : grantsKey(body.expected);
			const changed = await patchSandbox(sandbox.id, (current) => {
				requireUnchanged(expected, grantsKey(current.grants ?? []), "The sandbox's grants");
				return { ...current, grants, egressRevision: later(current.egressRevision) };
			});
			if (changed === undefined) throw notFound("sandbox");
			if (changed.state === "running") pushEgress([changed]);
			return sandboxEgressView(changed, 100);
		},

		listSandboxEnvironments: async (principal, { params }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "sandboxes:read");
			return sandboxEnvironmentsView(sandbox);
		},

		attachSandboxEnvironment: async (principal, { params, body }) => {
			// An environment's variables reach every command it runs, and its repositories are cloned with its env: as a
			// command it runs, so only for a caller that may run commands.
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "exec");
			const environment = await environmentIn(sandbox.accountId, body.environment);
			return changeSandboxEnvironments(
				sandbox,
				(ids) => {
					const others = ids.filter((id) => id !== environment.id);
					others.splice(Math.min(body.position ?? others.length, others.length), 0, environment.id);
					return others;
				},
				{ attached: environment },
			);
		},

		detachSandboxEnvironment: async (principal, { params }) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "exec");
			if (!environmentIdsOf(sandbox).includes(params.environmentId)) throw notFound("environment on the sandbox");
			// Its deny grants are egress rules only an admin may change (as its grants and the sandbox's own are): taking
			// them off the sandbox needs that too.
			const environment = await store.environments.get(params.environmentId);
			if (environment?.grants.some((grant) => grant.action === "deny")) requireScope(principal, "account:admin", role);
			return changeSandboxEnvironments(sandbox, (ids) => ids.filter((id) => id !== params.environmentId), {
				detached: params.environmentId,
			});
		},
	};

	return {
		handlers,
		environmentsNamed,
		refuseProtectedClashes,

		async sandboxEnv(hostId, sandboxId) {
			const sandbox = await store.sandboxes.get(sandboxId);
			if (sandbox === undefined || sandbox.state === "deleted" || sandbox.hostId !== hostId) return undefined;
			return { env: { ...sandbox.env } };
		},
	};
}
