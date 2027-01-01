// Sample data for the compute console's pages: a personal account and two organisations, sandboxes in every state on
// both tiers (some on an outdated base image), snapshots with a small file tree, keys, a proxy, webhooks, telemetry,
// three hosts, the base images with their scans and templates, the hosted plans, and the bundles and bucket sources
// two sandboxes mount read-only. Each subject's is in a file of `fixtures/`; import it from here.
// `createComputeFixtures` serves it all from memory as a `ComputeSource`, so stories and the console's sample data can
// create, stop, resume, fork and delete. Nothing leaves the page.

import { sandboxNameProblem } from "@kantel/contracts";
import { DAY, HOUR, MINUTE } from "../primitives/format.ts";
import type {
	ApiKey,
	ApiScope,
	BillingSummary,
	BucketSource,
	Bundle,
	CommandEnd,
	ComputeAccount,
	ComputeSource,
	CreateSandboxInput,
	DeviceLogin,
	EgressEntry,
	EgressGrant,
	EgressLogPage,
	Environment,
	EnvironmentRef,
	Host,
	HostEvacuation,
	HostEvacuationSandbox,
	MountSource,
	OrganisationInvite,
	OrganisationMember,
	PersonalToken,
	Plan,
	Pool,
	ProxySettings,
	PublicUrl,
	ReadNewerEgress,
	Sandbox,
	SandboxBase,
	SandboxEgress,
	SandboxEnvironmentList,
	SandboxKind,
	SandboxPort,
	SandboxSnapshot,
	SavedSnapshot,
	StickyDisk,
	StickyDiskPool,
	TelemetrySettings,
	UsageRange,
	UsageSeries,
	Webhook,
	WebhookDelivery,
} from "./compute-model.ts";
import {
	cliLoginCommand,
	DEFAULT_SANDBOX_SHAPES,
	heldElsewhere,
	MAX_SANDBOX_ENVIRONMENTS,
	POOL_NAME_PATTERN,
	presetOf,
	type SandboxSize,
	SNAPSHOT_FILE_MAX_BYTES,
	sameProxySettings,
	sshWithoutCliCommand,
	startingSnapshot,
} from "./compute-model.ts";
import { type EgressLogFilters, egressShown } from "./egress-filters.ts";
import { PORTS } from "./fixtures/access.ts";
import { EVALS, INVITES, LLEVERAGE, MEMBERS, PERSONAL, VIEWER } from "./fixtures/accounts.ts";
import { COMMANDS, EVENTS, lostEvent, sampleCommandOutput } from "./fixtures/activity.ts";
import { PLANS } from "./fixtures/billing.ts";
import { FIXTURE_DEVICE_CODE, FIXTURE_PERSONAL_DEVICE_CODE } from "./fixtures/devices.ts";
import { EGRESS_LOG, EGRESS_LOGS, placeholderOf } from "./fixtures/egress.ts";
import { ENVIRONMENTS } from "./fixtures/environments.ts";
import { sampleFolder, samplePart } from "./fixtures/files.ts";
import { HOSTS } from "./fixtures/hosts.ts";
import { fakeSecret, nextId } from "./fixtures/ids.ts";
import { sampleImages } from "./fixtures/images.ts";
import { KEYS, PERSONAL_TOKENS } from "./fixtures/keys.ts";
import { sampleDisk, sampleResources, sampleSpec } from "./fixtures/machines.ts";
import { BUCKET_SOURCES, BUNDLES } from "./fixtures/mounts.ts";
import type { ComputeFixtureOptions } from "./fixtures/options.ts";
import { PROXY } from "./fixtures/proxy.ts";
import { API_SERVER, DEV_STACK, hostnameOf, RENDER, SANDBOXES, SCRATCH } from "./fixtures/sandbox-samples.ts";
import { historyFor, SAVED, SAVED_HOSTS, snapshotOf } from "./fixtures/snapshots.ts";
import { STICKY_DISKS } from "./fixtures/sticky-disks.ts";
import { TELEMETRY } from "./fixtures/telemetry.ts";
import { FIXTURE_NOW } from "./fixtures/time.ts";
import { flat, HISTORY, sampleProcesses, usageSeries } from "./fixtures/usage.ts";
import { DELIVERIES, WEBHOOKS } from "./fixtures/webhooks.ts";
import { inUseText } from "./mounts.ts";
import { createRunnerFixtures } from "./runner-fixtures.ts";
import { createTemplateFixtures } from "./template-fixtures.ts";
import { stubUsage } from "./usage-stub.ts";

export { PORTS } from "./fixtures/access.ts";
export { EVALS, INVITES, LLEVERAGE, MEMBERS, PERSONAL, VIEWER } from "./fixtures/accounts.ts";
export { COMMANDS, LISTED_OUTPUT, sampleCommandOutput } from "./fixtures/activity.ts";
export { PLANS } from "./fixtures/billing.ts";
export { FIXTURE_DEVICE_CODE, FIXTURE_PERSONAL_DEVICE_CODE } from "./fixtures/devices.ts";
export { EGRESS_LOG, EVAL_EGRESS_LOG, SCRATCH_EGRESS_LOG } from "./fixtures/egress.ts";
export { ENVIRONMENTS } from "./fixtures/environments.ts";
export { sampleFolder, samplePart } from "./fixtures/files.ts";
export { HOSTS } from "./fixtures/hosts.ts";
export { BROWSER_FINDINGS, BROWSER_IMAGE_LATEST, SANDBOX_IMAGE_LATEST, sampleDigest } from "./fixtures/images.ts";
export { KEYS, PERSONAL_TOKENS } from "./fixtures/keys.ts";
export { ALPINE_IMAGE, DEBIAN_DOCKER_IMAGE, KANTEL_IMAGE } from "./fixtures/machines.ts";
export {
	ATTACHMENTS_DIGEST,
	BUCKET_SOURCES,
	BUNDLES,
	DATASETS_ID,
	MODELS_DIGEST,
	ORG_FILES_ID,
	SKILLS_DIGEST,
} from "./fixtures/mounts.ts";
export type { ComputeFixtureOptions } from "./fixtures/options.ts";
export { PROXY } from "./fixtures/proxy.ts";
export {
	ALPINE_WORKER,
	API_SERVER,
	BROWSER_AGENT,
	DEBIAN_CI,
	DEV_STACK,
	EVAL_RUNNER,
	NEW_ONE,
	PERSONAL_BOX,
	PERSONAL_OLD,
	RENDER,
	SANDBOXES,
	SCRATCH,
} from "./fixtures/sandbox-samples.ts";
export { SAVED, SAVED_HOSTS } from "./fixtures/snapshots.ts";
export { STICKY_DISKS } from "./fixtures/sticky-disks.ts";
export { TELEMETRY } from "./fixtures/telemetry.ts";
export { FIXTURE_NOW } from "./fixtures/time.ts";
export { usageSeries } from "./fixtures/usage.ts";
export { DELIVERIES, WEBHOOKS } from "./fixtures/webhooks.ts";

/** How many of each host's sandboxes are isolates, for a move of them all, which leaves those. */
const FIXTURE_ISOLATES: Readonly<Record<string, number>> = { hst_hetzner_1: 112, hst_hetzner_2: 4, hst_home: 37 };

/** The sample pools, by the `pools` option: the default first. */
function samplePools(kind: "many" | "one" | "long-names", at: (time: number) => number): Pool[] {
	const pool = (id: string, name: string, made: number): Pool => ({
		id,
		name,
		default: id === "pool_default",
		hosts: 0,
		createdAt: at(FIXTURE_NOW - made),
	});
	if (kind === "one") return [pool("pool_default", "default", 30 * DAY)];
	const long = kind === "long-names";
	return [
		pool("pool_default", long ? "default-pool-for-the-analytical-engines-research-and-dev-team" : "default", 30 * DAY),
		pool("pool_ci", long ? "continuous-integration-runners-for-every-repository-we-maintain" : "ci", 20 * DAY),
		pool(
			"pool_workflows",
			long ? "workflow-runtimes-and-scheduled-jobs-for-the-production-stack" : "workflows",
			2 * DAY,
		),
	];
}

/** What the fixtures refuse a protected value or a secret file with under `noProtectedValues`, as the API does. */
const NO_PROTECTED_VALUES =
	"This deployment doesn't support protected variables or secret files; plain variables still work";

/** In-memory sample data behind every page of the compute console. */
export function createComputeFixtures(options: ComputeFixtureOptions = {}): ComputeSource {
	const hosting = options.hosting ?? "self-hosted";
	const base = FIXTURE_NOW;
	// Shift every time onto `now`, so a live console shows ages and countdowns from the moment it opened.
	const shift = (options.now ?? base) - base;
	const at = (time: number): number => time + shift;
	const now = (): number => (options.now === undefined ? base : Date.now());
	const settleMs = options.settleMs ?? 1200;
	const noProtectedValues = options.noProtectedValues === true;
	const allMetrics = (options.metrics ?? "all") === "all";
	/** A sandbox's made-up readings between two times: none while it isn't running, its disk and IO where measured. */
	const sandboxUsage = (id: string, since: number, to: number, intervalMs?: number, history = false): UsageSeries => {
		const box = find(sandboxes, id, "sandbox");
		const spec = sampleSpec(box);
		const memLimitBytes = spec.memoryGb * 1024 ** 3;
		const disk = allMetrics && box.kind === "microvm" ? { diskTotalBytes: spec.diskGb * 1024 ** 3 } : {};
		// A stopped one has its history up to when it stopped; the live read has nothing for it.
		if (box.state !== "running" && !history) return { intervalMs: 5_000, memLimitBytes, ...disk, points: [] };
		const stopped = box.state === "running" ? to : Math.min(to, box.snapshot?.takenAt ?? box.createdAt);
		return stubUsage(id, {
			since: Math.max(since, box.createdAt),
			now: stopped,
			memLimitBytes,
			...disk,
			...(allMetrics && box.kind === "microvm" ? { io: true } : {}),
			...(intervalMs === undefined ? {} : { intervalMs }),
			...(box.kind === "isolate" ? { busy: 0.04 + (id.length % 5) / 50 } : {}),
		});
	};
	const empty = options.empty === true;
	const mountsOn = options.noMounts !== true;
	const stickyOn = options.noStickyDisks !== true;

	const moved = <T extends object>(record: T, keys: readonly (keyof T)[]): T => {
		const copy = { ...record } as Record<string, unknown>;
		for (const key of keys) {
			const value = copy[key as string];
			if (typeof value === "number") copy[key as string] = at(value);
		}
		return copy as T;
	};
	const withCost = (box: Sandbox): Sandbox => {
		if (hosting === "hosted") return box;
		const { costCents: _, ...rest } = box;
		return rest;
	};
	/** A record's base image with its latest's build time on `now` too. */
	const movedBase = <T extends { readonly base?: SandboxBase }>(record: T): T => {
		const latest = record.base?.latest;
		if (record.base === undefined || latest === undefined) return record;
		return { ...record, base: { ...record.base, latest: { ...latest, builtAt: at(latest.builtAt) } } };
	};

	const withMounts = (box: Sandbox): Sandbox => {
		if (mountsOn) return box;
		const { mounts: _, ...rest } = box;
		return rest;
	};

	const sandboxes = new Map<string, Sandbox>(
		(empty || options.noHosts === true ? [] : SANDBOXES).map((box) => {
			const copy = moved(box, ["createdAt", "stopsAt", "idleStopsAt"]);
			const snapshot =
				box.snapshot?.takenAt === undefined ? {} : { snapshot: { ...box.snapshot, takenAt: at(box.snapshot.takenAt) } };
			const away =
				box.hostId !== undefined && options.hostsAway?.includes(box.hostId) === true ? { hostUnreachable: true } : {};
			const phase = options.moving?.[box.id];
			const move: Partial<Sandbox> =
				phase === undefined
					? {}
					: {
							state: "moving",
							move: {
								phase,
								hostId: "hst_hetzner_1",
								hostName: "hetzner-fsn1-01",
								keepMemory: false,
								startedAt: at(FIXTURE_NOW - 3 * MINUTE),
							},
						};
			const made = { ...copy, ...snapshot, ...away, ...move };
			if (options.lost?.includes(box.id) === true) {
				// As the console reads one: nothing of the machine that went with its host.
				const { snapshot: _, stopsAt: __, base: ___, mounts: ____, image: _____, ...rest } = made;
				const error = "Its host stayed disconnected past the deadline, and was counted as lost.";
				return [box.id, withCost({ ...rest, state: "lost", error, usage: [] })];
			}
			return [box.id, withMounts(withCost(movedBase(made)))];
		}),
	);
	// Bundles by account and digest: a digest names a bundle only within its account.
	const bundleKey = (accountId: string, digest: string) => `${accountId} ${digest}`;
	const bundles = new Map<string, Bundle>(
		(empty || !mountsOn ? [] : BUNDLES).map((bundle) => [
			bundleKey(bundle.accountId, bundle.digest),
			moved(bundle, ["createdAt"]),
		]),
	);
	const stickyDisks = new Map<string, StickyDisk>(
		(empty || !stickyOn ? [] : STICKY_DISKS).map((disk) => [
			disk.id,
			{ ...moved(disk, ["createdAt"]), versions: disk.versions.map((version) => moved(version, ["createdAt"])) },
		]),
	);
	const bucketSources = new Map<string, BucketSource>(
		(empty || !mountsOn ? [] : BUCKET_SOURCES).map((bucket) => [bucket.id, moved(bucket, ["createdAt"])]),
	);
	const saved = new Map<string, SavedSnapshot>(
		(empty ? [] : SAVED).map((entry) => [entry.id, movedBase(moved(entry, ["createdAt"]))]),
	);
	const history = new Map<string, SandboxSnapshot[]>(
		[...sandboxes.values()].map((box) => [box.id, [...historyFor(box)]]),
	);
	/** The kind of sandbox a snapshot is of: a saved one's own, or its sandbox's. */
	const snapshotKind = (snapshotId: string): SandboxKind | undefined => {
		const named = saved.get(snapshotId);
		if (named !== undefined) return named.kind;
		for (const box of sandboxes.values()) {
			if (box.snapshot?.id === snapshotId || history.get(box.id)?.some((snap) => snap.id === snapshotId)) {
				return box.kind;
			}
		}
		return undefined;
	};
	const keys = new Map<string, ApiKey>(
		(empty ? [] : KEYS).map((key) => [key.id, moved(key, ["createdAt", "lastUsedAt", "expiresAt", "revokedAt"])]),
	);
	const personalTokens = new Map<string, PersonalToken>(
		(empty ? [] : PERSONAL_TOKENS).map((token) => [
			token.id,
			moved(token, ["createdAt", "lastUsedAt", "expiresAt", "revokedAt"]),
		]),
	);
	const webhooks = new Map<string, Webhook>(
		(empty ? [] : WEBHOOKS).map((hook) => [
			hook.id,
			{
				...moved(hook, ["createdAt"]),
				...(hook.lastDelivery === undefined ? {} : { lastDelivery: moved(hook.lastDelivery, ["at"]) }),
			},
		]),
	);
	const deliveries = new Map<string, WebhookDelivery[]>(
		Object.entries(DELIVERIES).map(([id, list]) => [id, list.map((entry) => moved(entry, ["at"]))]),
	);
	/** The sample commands stopped here, and how each ended. */
	const stopped = new Map<string, CommandEnd>();
	const hosts = new Map<string, Host>(
		(empty || options.noHosts === true ? [] : HOSTS).map((host) => [
			host.id,
			{
				...moved(host, ["lastSeenAt", "joinedAt"]),
				...(host.disk === undefined ? {} : { disk: moved(host.disk, ["measuredAt"]) }),
				...(options.hostsAway?.includes(host.id) === true ? { state: "offline" as const } : {}),
				...(options.pools === "one" ? { poolId: "pool_default" } : {}),
				...options.hostOverrides?.[host.id],
			},
		]),
	);
	const poolKind = options.pools ?? "many";
	const pools = new Map<string, Pool>(
		poolKind === "none" || poolKind === "fail" ? [] : samplePools(poolKind, at).map((pool) => [pool.id, pool]),
	);
	/** A pool as the API answers it: how many hosts are in it now. */
	const poolView = (pool: Pool): Pool => ({
		...pool,
		hosts: [...hosts.values()].filter((host) => host.poolId === pool.id).length,
	});
	const poolNamed = (name: string, except?: string) => {
		if (!POOL_NAME_PATTERN.test(name)) {
			throw new Error("A pool's name is lower-case letters, digits and dashes, such as ci");
		}
		if ([...pools.values()].some((pool) => pool.name === name && pool.id !== except)) {
			throw Object.assign(new Error(`The account has a pool named ${name}`), { code: "conflict" });
		}
	};
	/** A pool's hosts that are up and run `kind`. */
	const poolHosts = (poolId: string, kind: SandboxKind): Host[] =>
		[...hosts.values()].filter(
			(host) => host.poolId === poolId && host.state === "online" && (kind === "isolate" || host.kvm),
		);
	/** "a microvm", "an isolate". */
	const article = (kind: SandboxKind): string => `${kind === "isolate" ? "an" : "a"} ${kind}`;
	/** When each host updating comes back on its new version (wall-clock, so a story sees it finish). */
	const updateDone = new Map<string, number>();
	/**
	 * Each host's sandboxes moving off, as begun (wall-clock, so a story sees it go): two at a time, each taking a few
	 * seconds, to the other online hosts of its pool; isolates skipped, and every microVM where there is no other host.
	 */
	const evacuations = new Map<
		string,
		{ readonly startedAt: number; readonly items: readonly HostEvacuationSandbox[]; readonly to: readonly string[] }
	>();
	const EVACUATION_STEP_MS = 4_000;
	const evacuationView = (id: string): HostEvacuation | undefined => {
		const begun = evacuations.get(id);
		if (begun === undefined) return undefined;
		const elapsed = Date.now() - begun.startedAt;
		let turn = 0;
		const sandboxes = begun.items.map((item, index): HostEvacuationSandbox => {
			if (item.state !== "waiting") return item;
			const slot = Math.floor(turn++ / 2);
			const to = begun.to[index % Math.max(1, begun.to.length)] as string;
			if (elapsed >= (slot + 1) * EVACUATION_STEP_MS) {
				return { ...item, state: "moved", hostId: to, keptMemory: index % 3 !== 2 };
			}
			if (elapsed >= slot * EVACUATION_STEP_MS) return { ...item, state: "moving", phase: "copying", hostId: to };
			return item;
		});
		const counted = (state: HostEvacuationSandbox["state"]) => sandboxes.filter((item) => item.state === state).length;
		const remaining = counted("waiting") + counted("moving");
		return {
			state: remaining > 0 ? "running" : "done",
			startedAt: begun.startedAt,
			...(remaining > 0 ? {} : { endedAt: begun.startedAt + Math.ceil(turn / 2) * EVACUATION_STEP_MS }),
			moved: counted("moved"),
			remaining,
			skipped: counted("skipped"),
			failed: counted("failed"),
			sandboxes,
		};
	};
	const withEvacuation = (host: Host): Host => {
		const view = evacuationView(host.id);
		if (view === undefined) return host;
		const { sandboxes: _sandboxes, ...progress } = view;
		return { ...host, evacuation: progress };
	};
	const deploymentUrl =
		options.publicUrl ?? (hosting === "hosted" ? "https://kantel.example.com" : "http://127.0.0.1:58090");
	let publicUrlSet: string | undefined;
	const publicUrl = (): PublicUrl => {
		const url = publicUrlSet ?? deploymentUrl;
		return {
			publicUrl: url,
			setHere: publicUrlSet !== undefined,
			deploymentUrl,
			loopback: /^https?:\/\/(127\.|localhost|\[::1\]|0\.0\.0\.0)/.test(url),
		};
	};
	const proxies = new Map<string, ProxySettings>();
	const environments = new Map<string, Environment>(
		(empty ? [] : ENVIRONMENTS).map((env) => [
			env.id,
			{
				...moved(env, ["createdAt", "updatedAt"]),
				variables: env.variables
					.filter((variable) => !(noProtectedValues && variable.protected))
					.map((variable) => moved(variable, ["updatedAt"])),
				files: noProtectedValues ? [] : env.files.map((file) => moved(file, ["updatedAt"])),
			},
		]),
	);
	const ports = new Map<string, readonly SandboxPort[]>(
		empty ? [] : Object.entries(PORTS).map(([id, list]) => [id, list.map((entry) => moved(entry, ["createdAt"]))]),
	);
	const sandboxGrants = new Map<string, readonly EgressGrant[]>(
		empty ? [] : [[DEV_STACK.id, [{ id: "grt_dev_pypi", action: "allow", host: "pypi.org", methods: [], paths: [] }]]],
	);
	const telemetry = new Map<string, TelemetrySettings>();
	const accounts: ComputeAccount[] = [PERSONAL, LLEVERAGE, EVALS];
	const members = new Map<string, OrganisationMember[]>([
		[LLEVERAGE.id, MEMBERS.map((member) => moved(member, ["joinedAt"]))],
		[EVALS.id, MEMBERS.slice(0, 3).map((member) => moved(member, ["joinedAt"]))],
	]);
	const invites = new Map<string, OrganisationInvite[]>([
		[LLEVERAGE.id, INVITES.map((invite) => moved(invite, ["sentAt"]))],
	]);
	let planOf = new Map<string, string>(accounts.map((account) => [account.id, account.planId ?? "plan_starter"]));
	// One command line waiting to sign in, as `kantel login` on a build machine shows its code.
	const deviceLogins = new Map<string, DeviceLogin>([
		[
			FIXTURE_DEVICE_CODE,
			{
				userCode: FIXTURE_DEVICE_CODE,
				clientName: "kantel on build-01",
				state: "pending",
				createdAt: at(base - MINUTE),
				expiresAt: at(base + 14 * MINUTE),
			},
		],
		[
			FIXTURE_PERSONAL_DEVICE_CODE,
			{
				userCode: FIXTURE_PERSONAL_DEVICE_CODE,
				clientName: "kantel on toms-laptop",
				personal: true,
				state: "pending",
				createdAt: at(base - MINUTE),
				expiresAt: at(base + 14 * MINUTE),
			},
		],
	]);
	const deviceLogin = (userCode: string): DeviceLogin => {
		const typed = userCode.toUpperCase().replace(/[^A-Z]/g, "");
		return find(deviceLogins, `${typed.slice(0, 4)}-${typed.slice(4)}`, "sign-in with the code");
	};
	const decide = (userCode: string, state: "approved" | "denied"): DeviceLogin => {
		const login = deviceLogin(userCode);
		if (login.state !== "pending") throw new Error(`That sign-in is already ${login.state}.`);
		const decided = { ...login, state };
		deviceLogins.set(login.userCode, decided);
		return decided;
	};

	const gate = async <T>(make: () => T | Promise<T>): Promise<T> => {
		if (options.hang === true) return new Promise<T>(() => {});
		if (options.fail === true) throw new Error("Kantel can't be reached right now.");
		await new Promise((resolve) => setTimeout(resolve, 60));
		return make();
	};
	const asked = new Set<string>();
	/** A create's, stop's, resume's or fork's answer: with `slow`, none to the first; with `refusesFirst`, a refusal. */
	const answer = <T>(call: string, make: () => T | Promise<T>): Promise<T> => {
		if (options.refusesFirst !== undefined && options.refusesFirst !== false && !asked.has(call)) {
			asked.add(call);
			return gate<T>(async () => {
				if (options.refusesFirst === "late") await new Promise((resolve) => setTimeout(resolve, 2_000));
				throw new Error("The host isn't answering. Try again.");
			});
		}
		if (options.slow !== true) return gate(make);
		if (asked.has(call)) return Promise.reject(new Error("Asked twice."));
		asked.add(call);
		return new Promise<T>(() => {});
	};
	const templates =
		options.templates === true
			? createTemplateFixtures({ now: at(base), clock: now, empty, gate, accountId: LLEVERAGE.id })
			: undefined;
	/** Refuses a grant write made from an older read, as Kantel's API does with `conflict`. */
	const requireGrants = (expected: readonly EgressGrant[] | undefined, now: readonly EgressGrant[], what: string) => {
		const key = (grants: readonly EgressGrant[]) =>
			JSON.stringify(grants.map((grant) => [grant.id, grant.action, grant.host, grant.methods, grant.paths]));
		if (expected !== undefined && key(expected) !== key(now)) {
			throw Object.assign(new Error(`${what} changed since you read them; read them again and redo the change`), {
				code: "conflict",
			});
		}
	};
	const find = <T>(map: Map<string, T>, id: string, what: string): T => {
		const found = map.get(id);
		if (found === undefined) throw new Error(`No ${what} ${id}.`);
		return found;
	};
	const put = (box: Sandbox): Sandbox => {
		sandboxes.set(box.id, box);
		return box;
	};
	const putEnvironment = (env: Environment): Environment => {
		const next = { ...env, updatedAt: now() };
		environments.set(env.id, next);
		return next;
	};
	/** A sandbox's environments as they are now, in order: one deleted since is gone. */
	const environmentsOf = (box: Sandbox): Environment[] =>
		(box.environments ?? []).flatMap((ref) => {
			const env = environments.get(ref.id);
			return env === undefined ? [] : [env];
		});
	/** Refs to environments by ID, in order, with their names now. */
	const refsOf = (ids: readonly string[]): EnvironmentRef[] =>
		ids.map((id) => ({ id, name: find(environments, id, "environment").name }));
	/** Each name's (or path's) environment: the last that has it, as the API's resolver decides. */
	const winners = (envs: readonly Environment[], keys: (env: Environment) => readonly string[]) => {
		const won = new Map<string, Environment>();
		for (const env of envs) for (const key of keys(env)) won.set(key, env);
		return won;
	};
	const repoPath = (repo: Environment["repos"][number]): string =>
		repo.path ??
		`~/${
			repo.url
				.replace(/\.git$/, "")
				.split("/")
				.at(-1) ?? ""
		}`;
	const variableNames = (env: Environment) => env.variables.map((variable) => variable.name);
	const filePaths = (env: Environment) => env.files.map((file) => file.path);
	const repoPaths = (env: Environment) => env.repos.map(repoPath);
	// The environments whose files and repositories a stopped sandbox gets when it next starts.
	const pendingEnvironments = new Map<string, Set<string>>(empty ? [] : [[RENDER.id, new Set(["env_github"])]]);
	const sandboxEnvironmentsOf = (sandboxId: string): SandboxEnvironmentList => {
		const envs = environmentsOf(find(sandboxes, sandboxId, "sandbox"));
		const lost = (env: Environment, keys: (env: Environment) => readonly string[]) => {
			const won = winners(envs, keys);
			return keys(env).filter((key) => won.get(key)?.id !== env.id);
		};
		return {
			environments: envs.map((env) => ({
				id: env.id,
				name: env.name,
				shadowed: {
					variables: lost(env, variableNames),
					files: lost(env, filePaths),
					repos: lost(env, repoPaths),
				},
				pending: pendingEnvironments.get(sandboxId)?.has(env.id) === true,
			})),
		};
	};
	const egressOf = (sandboxId: string): SandboxEgress => {
		const box = find(sandboxes, sandboxId, "sandbox");
		const envs = environmentsOf(box);
		const won = winners(envs, variableNames);
		return {
			sandboxId: box.id,
			sandboxName: box.name,
			accountId: box.accountId,
			environments: envs.map((env) => ({ id: env.id, name: env.name })),
			// The protected one of each name, from the environment that wins it.
			protectedVariables: [...won].flatMap(([name, env]) => {
				const variable = env.variables.find((each) => each.name === name);
				return variable?.protected === true
					? [
							{
								name,
								placeholderPrefix: placeholderOf(box.id, name),
								bindings: variable.bindings,
								environmentId: env.id,
							},
						]
					: [];
			}),
			environmentGrants: envs.flatMap((env) => env.grants),
			grants: sandboxGrants.get(box.id) ?? [],
			entries: egressEntriesOf(box),
			...(options.egress === "older-kantel" ? {} : { newer: newerEgress(box.id) }),
		};
	};
	const egressEntriesOf = (box: Sandbox): readonly EgressEntry[] =>
		(EGRESS_LOGS[box.id] ?? []).map((entry) => moved(entry, ["at"]));
	let arrived = 0;
	/** What has come since: nothing, but in a `busy` log another request from dev-stack each time. */
	const newerEgress = (sandboxId?: string): ReadNewerEgress => {
		const read: ReadNewerEgress = () =>
			gate(() => {
				if (options.egress !== "busy") return { items: [], newer: read };
				arrived += 1;
				const [sample] = [...EGRESS_LOG].slice(arrived % EGRESS_LOG.length);
				const box = sandboxes.get(sandboxId ?? DEV_STACK.id);
				return {
					items:
						sample === undefined || box === undefined
							? []
							: [{ ...sample, id: `egr_new_${arrived}`, at: now(), sandboxId: box.id, sandboxName: box.name }],
					newer: read,
				};
			});
		return read;
	};
	const egressLogOf = (accountId: string, filters: EgressLogFilters): EgressLogPage => {
		const boxes = [...sandboxes.values()].filter((box) => box.accountId === accountId);
		const all = boxes
			.flatMap((box) => egressEntriesOf(box).map((entry) => ({ ...entry, sandboxId: box.id, sandboxName: box.name })))
			.sort((a, b) => b.at - a.at);
		if (options.egress === "older-kantel") {
			return { items: all.filter((entry) => entry.sandboxId !== SCRATCH.id), whole: true, unread: [SCRATCH.name] };
		}
		if (options.egress !== "long") return { items: all, whole: true, newer: newerEgress() };
		// The same requests over and over, further back each time, eight to a page.
		const pageFrom = (from: number): EgressLogPage => {
			const items = Array.from({ length: 8 }, (_, n) => from + n).flatMap((n) => {
				const sample = all[n % all.length];
				return sample === undefined ? [] : [{ ...sample, id: `${sample.id}_${n}`, at: sample.at - n * 7 * MINUTE }];
			});
			return {
				items: items.filter((entry) => egressShown(entry, filters)),
				...(from < 40 && all.length > 0 ? { more: () => gate(() => pageFrom(from + 8)) } : {}),
				...(from === 0 ? { newer: newerEgress() } : {}),
			};
		};
		return pageFrom(0);
	};
	/** Moves a sandbox to `to` after `settleMs`, as a host would report. */
	const settle = (id: string, to: (box: Sandbox) => Sandbox) => {
		setTimeout(() => {
			const box = sandboxes.get(id);
			if (box !== undefined) put(to(box));
		}, settleMs);
	};
	/** Its state now, as a stop or a pause takes it, first in its history and its newest. */
	const snapshotNow = (box: Sandbox): Pick<Sandbox, "snapshot"> => {
		const snap = snapshotOf(box, nextId("snp"), now(), "stop");
		history.set(box.id, [snap, ...(history.get(box.id) ?? [])]);
		return { snapshot: { id: snap.id, takenAt: snap.takenAt } };
	};
	const slugOf = (accountId: string) => accounts.find((account) => account.id === accountId)?.slug ?? "you";
	/** How many of the account's sandboxes mount what `uses` picks: what Kantel counts as `mountedBy`. */
	const mountCount = (accountId: string, uses: (from: MountSource) => boolean): number =>
		[...sandboxes.values()].filter(
			(box) => box.accountId === accountId && (box.mounts ?? []).some((mount) => uses(mount.source)),
		).length;
	const bundleUses = (digest: string) => (from: MountSource) => from.kind === "bundle" && from.digest === digest;
	const bucketUses = (id: string) => (from: MountSource) =>
		(from.kind === "bucket" || from.kind === "manifest") && from.bucketSourceId === id;
	/** Refuses a delete while a sandbox that still exists mounts it, as Kantel's API does with `conflict`. */
	const requireUnmounted = (count: number) => {
		const refusal = inUseText(count);
		if (refusal !== undefined) throw Object.assign(new Error(`${refusal}.`), { code: "conflict" });
	};

	const source: ComputeSource = {
		hosting,
		domain: "kantel.example.com",
		accounts: {
			viewer: () => gate(() => (options.notSuperAdmin === true ? { ...VIEWER, superAdmin: false } : VIEWER)),
			list: () =>
				gate(() =>
					accounts.map((account) => ({ ...account, members: members.get(account.id)?.length ?? account.members })),
				),
			createOrganisation: (input) =>
				gate(() => {
					const account: ComputeAccount = {
						id: nextId("org"),
						kind: "organisation",
						name: input.name,
						slug: input.slug,
						role: "owner",
						members: 1,
						planId: "plan_starter",
					};
					accounts.push(account);
					members.set(account.id, [
						{ id: VIEWER.id, name: VIEWER.name, email: VIEWER.email, role: "owner", joinedAt: now() },
					]);
					planOf = new Map(planOf).set(account.id, "plan_starter");
					return account;
				}),
			join: (code) =>
				gate(() => {
					if (code.trim().length < 6) throw new Error("That code isn't right. Check it and try again.");
					// A code made for another email, refused as the API refuses it.
					if (code.trim().startsWith("kji_other")) {
						throw Object.assign(
							new Error(
								`This invite is for ada@example.com, but you're signed in as ${VIEWER.email}. Sign in as ada@example.com to join.`,
							),
							{ code: "forbidden" },
						);
					}
					const account: ComputeAccount = {
						id: nextId("org"),
						kind: "organisation",
						name: "Design partners",
						slug: "partners",
						role: "member",
						members: 4,
					};
					accounts.push(account);
					return account;
				}),
			members: (accountId) => gate(() => members.get(accountId) ?? []),
			invites: (accountId) => gate(() => invites.get(accountId) ?? []),
			invite: (accountId, input) =>
				gate(() => {
					const invite: OrganisationInvite = { id: nextId("inv"), email: input.email, role: input.role, sentAt: now() };
					invites.set(accountId, [...(invites.get(accountId) ?? []), invite]);
					// The code comes back once, with the invite just made, and is never listed.
					return { ...invite, code: fakeSecret("kji_") };
				}),
			revokeInvite: (accountId, inviteId) =>
				gate(() => {
					invites.set(
						accountId,
						(invites.get(accountId) ?? []).filter((invite) => invite.id !== inviteId),
					);
				}),
			removeMember: (accountId, memberId) =>
				gate(() => {
					members.set(
						accountId,
						(members.get(accountId) ?? []).filter((member) => member.id !== memberId),
					);
				}),
			leave: (accountId) =>
				gate(() => {
					const at = accounts.findIndex((account) => account.id === accountId);
					if (at > 0) accounts.splice(at, 1);
				}),
			rename: (accountId, name) =>
				gate(() => {
					const at = accounts.findIndex((account) => account.id === accountId);
					const account = accounts[at];
					if (account === undefined) throw new Error(`No account ${accountId}.`);
					const renamed = { ...account, name };
					accounts[at] = renamed;
					return renamed;
				}),
			setPersonalTokens: (accountId, policy) =>
				gate(() => {
					const at = accounts.findIndex((account) => account.id === accountId);
					const account = accounts[at];
					if (account === undefined) throw new Error(`No account ${accountId}.`);
					const changed = { ...account, personalTokens: policy };
					accounts[at] = changed;
					return changed;
				}),
			setSnapshotCopies: (accountId, on) =>
				gate(() => {
					const at = accounts.findIndex((account) => account.id === accountId);
					const account = accounts[at];
					if (account === undefined) throw new Error(`No account ${accountId}.`);
					const changed = { ...account, snapshotCopies: on };
					accounts[at] = changed;
					return changed;
				}),
			setRole: (accountId, memberId, role) =>
				gate(() => {
					const list = members.get(accountId) ?? [];
					const member = list.find((each) => each.id === memberId);
					if (member === undefined) throw new Error(`No member ${memberId}.`);
					const changed = { ...member, role };
					members.set(
						accountId,
						list.map((each) => (each.id === memberId ? changed : each)),
					);
					return changed;
				}),
		},
		sandboxes: {
			// A pool's shapes are the sample's, with no microVMs where none of its hosts that are up runs them.
			shapes: (_accountId: string, _hostId?: string, poolId?: string) =>
				gate(() => ({
					isolate: DEFAULT_SANDBOX_SHAPES.isolate,
					microvm:
						poolId === undefined || poolHosts(poolId, "microvm").length > 0
							? DEFAULT_SANDBOX_SHAPES.microvm
							: { ...DEFAULT_SANDBOX_SHAPES.microvm, available: false },
					...(hosting === "hosted" && DEFAULT_SANDBOX_SHAPES.rates !== undefined
						? { rates: DEFAULT_SANDBOX_SHAPES.rates }
						: {}),
				})),
			// The sample's hosts as a super-admin sees them: each one shared, so any account may be put on one.
			hosts: () =>
				gate(() =>
					HOSTS.map((sample) => {
						const host = hosts.get(sample.id) ?? sample;
						return {
							id: host.id,
							name: host.name,
							state: host.state,
							kinds: host.kvm ? (["microvm", "isolate"] as const) : (["isolate"] as const),
							shared: true,
							...(host.poolId === undefined ? {} : { poolId: host.poolId }),
						};
					}),
				),
			// The pools the Hosts page has, which the `pools` option chooses: `fail` can't be read.
			pools: () =>
				gate(() => {
					if (poolKind === "fail") throw new Error("Kantel couldn't read the pools right now.");
					return [...pools.values()].map(poolView);
				}),
			// Each in its host's pool as the `pools` option puts the hosts.
			list: (accountId) =>
				gate(() =>
					[...sandboxes.values()]
						.filter((box) => box.accountId === accountId)
						.map((box) => {
							const poolId = box.hostId === undefined ? undefined : hosts.get(box.hostId)?.poolId;
							const grants = sandboxGrants.get(box.id);
							return {
								...box,
								...(poolId === undefined ? {} : { poolId }),
								...(grants === undefined ? {} : { grants }),
							};
						})
						.sort((a, b) => b.createdAt - a.createdAt),
				),
			create: (input: CreateSandboxInput) =>
				answer("create", async () => {
					// The sample's hosts run microVMs, so that is what Kantel would pick.
					const kind = input.kind === "auto" ? "microvm" : input.kind;
					// In a pool, on one of its hosts that is up and runs the type; refused as Kantel refuses it, naming the pool.
					const pooled = input.poolId === undefined ? undefined : poolHosts(input.poolId, kind);
					if (input.poolId !== undefined && pooled?.length === 0) {
						const name = pools.get(input.poolId)?.name ?? input.poolId;
						throw Object.assign(new Error(`No host in pool ${name} can run ${article(kind)} sandbox now`), {
							code: "unavailable",
						});
					}
					const hostId = input.hostId ?? pooled?.[0]?.id;
					const made = input.templateId === undefined ? undefined : await templates?.get(input.templateId);
					// A template's own vCPUs and memory when the sliders weren't moved off them.
					const shape =
						input.shape ?? (made === undefined ? undefined : { vcpus: made.spec.vcpus, memoryMb: made.spec.memoryMb });
					const id = nextId("sbx");
					const name = input.name?.trim() || `sandbox-${id.slice(-4)}`;
					const box: Sandbox = {
						id,
						name,
						hostname: hostnameOf(name, slugOf(input.accountId)),
						accountId: input.accountId,
						kind,
						size:
							shape === undefined
								? "medium"
								: ((presetOf(DEFAULT_SANDBOX_SHAPES, shape)?.name ?? "medium") as SandboxSize),
						...(shape === undefined
							? kind === "isolate"
								? {}
								: { resources: sampleResources("medium") }
							: {
									resources: {
										vcpus: shape.vcpus,
										memoryGb: shape.memoryMb / 1024,
										// The disk chosen, else as a host gives it: a preset's own, else the smallest preset's with
										// at least its memory.
										diskGb: kind === "isolate" ? 0 : (input.shape?.diskGb ?? sampleDisk(shape.memoryMb)),
									},
								}),
						state: "starting",
						createdAt: now(),
						createdBy: VIEWER.name,
						creator: { kind: "user", id: VIEWER.id },
						autoStopMinutes: input.autoStopMinutes ?? null,
						...(input.autoStopMinutes === undefined ? {} : { stopsAt: now() + input.autoStopMinutes * MINUTE }),
						...(input.idleStopMinutes === undefined
							? {}
							: { idleStopMinutes: input.idleStopMinutes, idleStopsAt: now() + input.idleStopMinutes * MINUTE }),
						usage: flat(),
						...(hosting === "hosted" ? { costCents: 0 } : {}),
						// The host asked for, else where the sample's placement puts each type.
						...((hostId ?? (kind === "isolate" ? "hst_home" : "hst_hetzner_1")) === "hst_home"
							? { hostId: "hst_home", hostName: "home-server" }
							: hostId === undefined || hostId === "hst_hetzner_1"
								? { hostId: "hst_hetzner_1", hostName: "hetzner-fsn1-01" }
								: {
										hostId,
										hostName: HOSTS.find((host) => host.id === hostId)?.name ?? hostId,
									}),
						shared: input.accountId !== PERSONAL.id,
						...(input.environmentIds === undefined || input.environmentIds.length === 0
							? {}
							: { environments: refsOf(input.environmentIds) }),
						...(made === undefined
							? {}
							: {
									template: {
										id: made.id,
										name: made.name,
										version: made.version,
										// Only a snapshot of its current version restores, and only into the vCPUs and memory it was
										// built as.
										start:
											startingSnapshot(made) === undefined ||
											shape?.vcpus !== made.spec.vcpus ||
											shape.memoryMb !== made.spec.memoryMb
												? "boot"
												: "snapshot",
									},
								}),
					};
					put(box);
					history.set(id, []);
					// An isolate is up almost at once; a microVM from a snapshot in about a second.
					settle(id, (current) => ({ ...current, state: "running", usage: usageSeries(id.length, 0.3) }));
					return box;
				}),
			stop: (id) =>
				answer(`stop ${id}`, () => {
					const box = put({ ...find(sandboxes, id, "sandbox"), state: "stopping" });
					settle(id, (current) => {
						const { stopsAt: _, ...rest } = current;
						return { ...rest, state: "stopped", ...snapshotNow(current), usage: flat() };
					});
					return box;
				}),
			pause: (id) =>
				answer(`pause ${id}`, () => {
					const box = put({ ...find(sandboxes, id, "sandbox"), state: "stopping" });
					settle(id, (current) => {
						const { stopsAt: _, ...rest } = current;
						return { ...rest, state: "paused", ...snapshotNow(current), usage: flat() };
					});
					return box;
				}),
			resume: (id) =>
				answer(`resume ${id}`, () => {
					const { error: _, ...current } = find(sandboxes, id, "sandbox");
					const box = put({ ...current, state: "starting", stopsAt: now() + HOUR });
					settle(id, (latest) => {
						// Running, it has its pending environments' files and repositories.
						pendingEnvironments.delete(id);
						return { ...latest, state: "running", usage: usageSeries(id.length + 3, 0.3) };
					});
					return box;
				}),
			fork: (id) =>
				answer(`fork ${id}`, () => {
					const { snapshot: _, ...from } = find(sandboxes, id, "sandbox");
					const forkId = nextId("sbx");
					const name = `${from.name}-fork`;
					const box: Sandbox = {
						...from,
						id: forkId,
						name,
						hostname: hostnameOf(name, slugOf(from.accountId)),
						state: "starting",
						createdAt: now(),
						createdBy: VIEWER.name,
						creator: { kind: "user", id: VIEWER.id },
						stopsAt: now() + HOUR,
						usage: flat(),
						forkedFrom: from.id,
						...(hosting === "hosted" ? { costCents: 0 } : {}),
					};
					put(box);
					history.set(forkId, []);
					settle(forkId, (current) => ({ ...current, state: "running", usage: usageSeries(forkId.length, 0.3) }));
					return box;
				}),
			// As Kantel does: the same sandbox, a microVM now, running once its files are in.
			upgrade: (id) =>
				gate(() => {
					const current = find(sandboxes, id, "sandbox");
					if (current.kind !== "isolate") return current;
					const box = put({ ...current, kind: "microvm", state: "running" });
					return box;
				}),
			// The other online hosts of its host's pool that run microVMs. No dry run: each restarts, with no estimate.
			moveTargets: (box) =>
				gate(() => {
					const own = hosts.get(box.hostId ?? "");
					if (own === undefined) return [];
					return [...hosts.values()]
						.filter((host) => host.id !== own.id && host.poolId === own.poolId && host.state === "online" && host.kvm)
						.map((host) => ({ hostId: host.id, hostName: host.name }));
				}),
			// As Kantel does: `moving` while its disk is copied, then while it starts there, and running there once moved.
			move: (id, choice) =>
				gate(async () => {
					const current = find(sandboxes, id, "sandbox");
					const hostName = hosts.get(choice.hostId)?.name ?? choice.hostId;
					const move = { hostId: choice.hostId, hostName, keepMemory: false, startedAt: now() };
					put({ ...current, state: "moving", move: { ...move, phase: "copying" } });
					await new Promise((resolve) => setTimeout(resolve, settleMs * 2));
					put({ ...find(sandboxes, id, "sandbox"), move: { ...move, phase: "starting" } });
					await new Promise((resolve) => setTimeout(resolve, settleMs));
					const { move: _, ...moved } = find(sandboxes, id, "sandbox");
					return put({ ...moved, state: "running", hostId: choice.hostId, hostName, stopsAt: now() + HOUR });
				}),
			recover: (id) =>
				gate(() => {
					const { error: _, ...current } = find(sandboxes, id, "sandbox");
					const box = put({ ...current, state: "starting" });
					settle(id, (latest) => ({ ...latest, state: "running", stopsAt: now() + HOUR }));
					return box;
				}),
			// As a recover, but it comes back on its base image's latest version: nothing outdated about it any more.
			restartOnLatest: (id) =>
				gate(() => {
					const { error: _, base, ...current } = find(sandboxes, id, "sandbox");
					const onLatest =
						base === undefined
							? {}
							: {
									base: {
										image: base.image,
										outdated: false,
										...(base.latest === undefined
											? base.version === undefined
												? {}
												: { version: base.version }
											: { version: base.latest.version, latest: base.latest }),
									},
								};
					const box = put({ ...current, ...onLatest, state: "starting" });
					settle(id, (latest) => ({
						...latest,
						state: "running",
						stopsAt: now() + HOUR,
						usage: usageSeries(id.length + 5, 0.3),
					}));
					return box;
				}),
			remove: (id) =>
				gate(() => {
					find(sandboxes, id, "sandbox");
					sandboxes.delete(id);
					history.delete(id);
				}),
			screen: (id) =>
				gate(() => {
					find(sandboxes, id, "sandbox");
					return {};
				}),
			cliLogin: cliLoginCommand("https://kantel.example.com"),
			sshKey: (id, publicKey) =>
				gate(() => {
					const box = find(sandboxes, id, "sandbox");
					const target = {
						sandboxId: box.id,
						user: "user",
						host: "kantel.example.com",
						port: 443,
						proxyUrl: `wss://kantel.example.com/v1/hosts/tunnel/${fakeSecret("").slice(0, 24)}`,
					};
					const shown = {
						hostKeyFingerprint: "SHA256:q8Yf3uZb1nO0xT4rWk7mJcVd2sLhP9aE6gRiKy5tBvU",
						expiresAt: now() + 10 * MINUTE,
					};
					if (publicKey !== undefined) return { command: sshWithoutCliCommand(target), ...shown };
					const keyFile = { name: `kantel-${box.id}`, path: `~/Downloads/kantel-${box.id}` };
					return {
						command: sshWithoutCliCommand(target, keyFile.path),
						privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${fakeSecret("sample")}\n-----END OPENSSH PRIVATE KEY-----\n`,
						keyFile,
						...shown,
					};
				}),
			events: (id) =>
				gate(() => {
					const box = find(sandboxes, id, "sandbox");
					const items = box.id === API_SERVER.id ? EVENTS.map((event) => moved(event, ["at"])) : [];
					return { items: box.state === "lost" ? [lostEvent(box, now()), ...items] : items };
				}),
			history: (id, newer) =>
				gate(() => {
					const box = find(sandboxes, id, "sandbox");
					// Commands ran only in a sandbox that has been up: one starting for the first time has none yet.
					if (box.state === "starting" && box.snapshot === undefined) return { items: [] };
					const items = COMMANDS.map((command) => moved(command, ["startedAt"]))
						// A stop ends what ran.
						.map((command) =>
							command.state === "running" && box.state !== "running"
								? { ...command, state: "killed" as const, durationMs: MINUTE }
								: { ...command, ...stopped.get(command.id) },
						)
						.filter(
							({ id, startedAt }) =>
								newer === undefined ||
								((startedAt >= newer.since || newer.also.includes(id)) && newer.except?.includes(id) !== true),
						);
					return { items };
				}),
			commandOutput: sampleCommandOutput(),
			// Only one that runs is ever stopped.
			stopCommand: (_id, commandId) =>
				gate(() => {
					const end = stopped.get(commandId) ?? { state: "killed", exitCode: 137, durationMs: 2 * MINUTE };
					stopped.set(commandId, end);
					return end;
				}),
			get: (id) => gate(() => find(sandboxes, id, "sandbox")),
			environments: {
				list: (sandboxId) => gate(() => sandboxEnvironmentsOf(sandboxId)),
				attach: (sandboxId, environmentId, position) =>
					gate(() => {
						const box = find(sandboxes, sandboxId, "sandbox");
						const env = find(environments, environmentId, "environment");
						if (env.accountId !== box.accountId) throw new Error(`No environment ${environmentId}.`);
						// Attaching one it has moves it.
						const ids = (box.environments ?? []).map((ref) => ref.id).filter((id) => id !== env.id);
						if (ids.length >= MAX_SANDBOX_ENVIRONMENTS) {
							throw new Error(`A sandbox has at most ${MAX_SANDBOX_ENVIRONMENTS} environments.`);
						}
						ids.splice(position ?? ids.length, 0, env.id);
						put({ ...box, environments: refsOf(ids) });
						// A running sandbox gets its files and repositories now; a stopped one when it next starts.
						const pending = pendingEnvironments.get(box.id) ?? new Set<string>();
						if (box.state === "running") pending.delete(env.id);
						else pending.add(env.id);
						pendingEnvironments.set(box.id, pending);
						return sandboxEnvironmentsOf(box.id);
					}),
				detach: (sandboxId, environmentId) =>
					gate(() => {
						const box = find(sandboxes, sandboxId, "sandbox");
						const ids = (box.environments ?? []).map((ref) => ref.id);
						if (!ids.includes(environmentId)) throw new Error("That environment isn't one of this sandbox's.");
						const left = ids.filter((id) => id !== environmentId);
						const { environments: _, ...rest } = box;
						put(left.length === 0 ? rest : { ...rest, environments: refsOf(left) });
						pendingEnvironments.get(box.id)?.delete(environmentId);
						return sandboxEnvironmentsOf(box.id);
					}),
			},
			setAutoStop: (id, minutes) =>
				gate(() => {
					const { stopsAt: _, ...box } = find(sandboxes, id, "sandbox");
					return put(
						minutes === undefined
							? { ...box, autoStopMinutes: null }
							: { ...box, autoStopMinutes: minutes, stopsAt: now() + minutes * MINUTE },
					);
				}),
			setIdleStop: (id, minutes) =>
				gate(() => {
					const { idleStopMinutes: _, idleStopsAt: __, ...box } = find(sandboxes, id, "sandbox");
					return put(
						minutes === undefined ? box : { ...box, idleStopMinutes: minutes, idleStopsAt: now() + minutes * MINUTE },
					);
				}),
			// Live on this browser's clock, whatever time the rest is at: the graphs move.
			usageSeries: (id, since) => gate(() => sandboxUsage(id, since, Date.now())),
			...(allMetrics
				? {
						// Every 5 seconds over the last hour, 5-minute means over a day, hourly over a week, as the API keeps them.
						usageHistory: (id: string, range: UsageRange) =>
							gate(() => {
								// On this browser's clock, as the live read is.
								const to = Date.now();
								const { spanMs, intervalMs } = HISTORY[range];
								return sandboxUsage(id, to - spanMs, to, intervalMs, true);
							}),
						processes: (id: string) =>
							gate(() => {
								const box = find(sandboxes, id, "sandbox");
								return box.state === "running" ? sampleProcesses(box) : [];
							}),
					}
				: {}),
			rename: (id, name) =>
				gate(() => {
					const box = find(sandboxes, id, "sandbox");
					const problem = sandboxNameProblem(name);
					if (problem !== undefined) throw new Error(problem);
					// As the API's: the name only, its address stays.
					return put({ ...box, name });
				}),
			ports: (id) => gate(() => [...(ports.get(id) ?? [])].sort((a, b) => a.port - b.port)),
			exposePort: (id, port, isPublic) =>
				gate(() => {
					const box = find(sandboxes, id, "sandbox");
					const url = `https://${port}-${box.hostname}`;
					const entry: SandboxPort = { port, url, public: isPublic, createdAt: now() };
					ports.set(id, [...(ports.get(id) ?? []).filter((each) => each.port !== port), entry]);
					// A private port's answer carries its token, once.
					return isPublic ? entry : { ...entry, url: `${url}?token=${fakeSecret("").slice(0, 16)}` };
				}),
			hidePort: (id, port) =>
				gate(() => {
					ports.set(
						id,
						(ports.get(id) ?? []).filter((each) => each.port !== port),
					);
				}),
			files: {
				list: (id, path) =>
					gate(() => ({
						items: sampleFolder(sandboxes.get(id)?.kind, path).map((entry) => moved(entry, ["modifiedAt"])),
					})),
				read: (_id, path, range) => gate(() => samplePart(path, range)),
			},
		},
		snapshots: {
			saved: (accountId) =>
				gate(() =>
					[...saved.values()]
						.filter((entry) => entry.accountId === accountId)
						.sort((a, b) => b.createdAt - a.createdAt),
				),
			history: (sandboxId) => gate(() => ({ items: [...(history.get(sandboxId) ?? [])] })),
			save: (sandboxId, name, options) =>
				gate(() => {
					const box = find(sandboxes, sandboxId, "sandbox");
					if ([...saved.values()].some((entry) => entry.accountId === box.accountId && entry.name === name)) {
						throw new Error(`There's already a saved snapshot called ${name}.`);
					}
					const entry: SavedSnapshot = {
						id: nextId("ssn"),
						name,
						accountId: box.accountId,
						sandboxId: box.id,
						sandboxName: box.name,
						kind: box.kind,
						createdAt: now(),
						createdBy: VIEWER.name,
						sizeBytes: Math.round(sampleSpec(box).diskGb * 1024 ** 3 * 0.1),
						uses: 0,
						...(options?.memory === true ? { memory: true } : {}),
						// Saved on the base the sandbox is on now.
						...(box.base === undefined ? {} : { base: box.base }),
					};
					saved.set(entry.id, entry);
					return entry;
				}),
			removeSaved: (id) =>
				gate(() => {
					saved.delete(id);
				}),
			removeSnapshot: (id) =>
				gate(() => {
					for (const [sandboxId, list] of history) {
						history.set(
							sandboxId,
							list.filter((snap) => snap.id !== id),
						);
					}
				}),
			list: (snapshotId, path) =>
				gate(() => ({
					items: sampleFolder(snapshotKind(snapshotId), path).map((entry) => moved(entry, ["modifiedAt"])),
				})),
			kindOf: (snapshotId) => gate(() => snapshotKind(snapshotId) ?? "microvm"),
			survivor: ({ id, hostId }) =>
				gate(() =>
					[...saved.values()]
						.filter((entry) => entry.sandboxId === id && heldElsewhere(SAVED_HOSTS[entry.id] ?? [], hostId))
						.sort((a, b) => b.createdAt - a.createdAt)
						.at(0),
				),
			// One saved here is on the sandbox's host alone until a copy is asked for.
			hosts: (snapshotId) =>
				gate(() => {
					const entry = saved.get(snapshotId);
					if (entry === undefined) throw new Error(`No saved snapshot ${snapshotId}.`);
					return (
						SAVED_HOSTS[snapshotId] ?? [
							{ hostId: "hst_hetzner_1", hostName: "hetzner-fsn1-01", state: "held", memory: entry.memory === true },
						]
					);
				}),
			read: (_snapshotId, path, range) => gate(() => samplePart(path, range)),
			maxFileBytes: SNAPSHOT_FILE_MAX_BYTES,
		},
		personalTokens: {
			list: () => gate(() => [...personalTokens.values()].sort((a, b) => b.createdAt - a.createdAt)),
			create: (input) =>
				gate(() => {
					const secret = fakeSecret("kpt_");
					const token: PersonalToken = {
						id: nextId("pat"),
						name: input.name,
						prefix: secret.slice(0, 8),
						...(input.scopes === undefined ? {} : { scopes: input.scopes }),
						...(input.accounts === undefined ? {} : { accounts: input.accounts }),
						createdAt: now(),
						expiresAt: now() + input.expiresInDays * DAY,
					};
					personalTokens.set(token.id, token);
					return { token, secret };
				}),
			revoke: (id) =>
				gate(() => {
					const revoked = { ...find(personalTokens, id, "personal token"), revokedAt: now() };
					personalTokens.set(id, revoked);
					return revoked;
				}),
		},
		keys: {
			list: (accountId) =>
				gate(() =>
					[...keys.values()].filter((key) => key.accountId === accountId).sort((a, b) => b.createdAt - a.createdAt),
				),
			create: (input) =>
				gate(() => {
					const secret = fakeSecret("kt_live_");
					const key: ApiKey = {
						id: nextId("key"),
						name: input.name,
						prefix: secret.slice(0, 12),
						accountId: input.accountId,
						scopes: [...input.scopes] as ApiScope[],
						createdAt: now(),
						createdBy: VIEWER.name,
						...(input.expiresInDays === undefined ? {} : { expiresAt: now() + input.expiresInDays * DAY }),
					};
					keys.set(key.id, key);
					return { key, secret };
				}),
			revoke: (id) =>
				gate(() => {
					const key = { ...find(keys, id, "key"), revokedAt: now() };
					keys.set(id, key);
					return key;
				}),
		},
		proxy: {
			get: (accountId) =>
				gate(
					() =>
						proxies.get(accountId) ??
						(accountId === LLEVERAGE.id
							? { ...PROXY }
							: {
									accountId,
									enabled: false,
									policy: "open",
									allow: [],
									deny: [],
									logRequests: false,
								}),
				),
			update: (accountId, change) =>
				gate(async () => {
					const current = proxies.get(accountId) ?? (await source.proxy.get(accountId));
					const { upstream, expected, ...rest } = change;
					// As with Kantel's API, a change made from an older read is refused.
					if (expected !== undefined && !sameProxySettings(expected, current)) {
						throw Object.assign(
							new Error("The proxy settings changed since you read them; read them again and redo the change"),
							{ code: "conflict" },
						);
					}
					const merged: ProxySettings = { ...current, ...rest };
					// As with Kantel's API, nothing allowed is closed: closing empties the allow list, and Allowed hosts with
					// none allowed reads back as closed.
					const next: ProxySettings =
						merged.policy === "closed"
							? { ...merged, allow: [] }
							: merged.policy === "allowlist" && merged.allow.length === 0
								? { ...merged, policy: "closed" }
								: merged;
					const withUpstream: ProxySettings =
						upstream === undefined
							? next
							: upstream === null
								? (({ upstream: _, ...without }) => without)(next)
								: {
										...next,
										upstream: {
											url: upstream.url,
											// No `auth` keeps the credentials; an empty one removes them.
											authSet: upstream.auth === undefined ? current.upstream?.authSet === true : upstream.auth !== "",
										},
									};
					proxies.set(accountId, withUpstream);
					return withUpstream;
				}),
		},
		...(templates === undefined ? {} : { templates }),
		environments: {
			...(noProtectedValues ? { protectedValues: false } : {}),
			list: (accountId) =>
				gate(() =>
					[...environments.values()]
						.filter((env) => env.accountId === accountId)
						.sort((a, b) => a.name.localeCompare(b.name)),
				),
			get: (id) => gate(() => find(environments, id, "environment")),
			create: (input) =>
				gate(() => {
					const name = input.name.trim();
					if ([...environments.values()].some((env) => env.accountId === input.accountId && env.name === name)) {
						throw new Error(`There's already an environment called ${name}.`);
					}
					const env: Environment = {
						id: nextId("env"),
						accountId: input.accountId,
						name,
						...(input.description === undefined || input.description === "" ? {} : { description: input.description }),
						variables: [],
						files: [],
						repos: [],
						grants: [],
						sandboxCount: 0,
						createdAt: now(),
						updatedAt: now(),
					};
					environments.set(env.id, env);
					return env;
				}),
			update: (id, change) =>
				gate(() => {
					const env = find(environments, id, "environment");
					const { description: _, ...rest } = env;
					const description = change.description ?? env.description;
					return putEnvironment({
						...rest,
						name: change.name?.trim() || env.name,
						...(description === undefined || description === "" ? {} : { description }),
					});
				}),
			// It comes off every sandbox that has it.
			remove: (id) =>
				gate(() => {
					find(environments, id, "environment");
					environments.delete(id);
					for (const box of sandboxes.values()) {
						if (box.environments?.some((ref) => ref.id === id) !== true) continue;
						const left = box.environments.filter((ref) => ref.id !== id);
						const { environments: _, ...rest } = box;
						put(left.length === 0 ? rest : { ...rest, environments: left });
						pendingEnvironments.get(box.id)?.delete(id);
					}
				}),
			setVariable: (id, input) =>
				gate(() => {
					const env = find(environments, id, "environment");
					const existing = env.variables.find((variable) => variable.name === input.name);
					if (input.protected && noProtectedValues)
						throw Object.assign(new Error(NO_PROTECTED_VALUES), { code: "not_supported" });
					if (input.protected && input.bindings.length === 0) {
						throw new Error("A protected variable needs at least one host it's bound to.");
					}
					if (input.value === undefined && (existing === undefined || existing.protected !== input.protected)) {
						throw new Error(`Give ${input.name} a value.`);
					}
					const value = input.value ?? existing?.value;
					const variable = {
						name: input.name,
						protected: input.protected,
						...(input.protected || value === undefined ? {} : { value }),
						bindings: input.protected ? input.bindings : [],
						updatedAt: now(),
					};
					return putEnvironment({
						...env,
						variables:
							existing === undefined
								? [...env.variables, variable]
								: env.variables.map((each) => (each.name === input.name ? variable : each)),
					});
				}),
			removeVariable: (id, name) =>
				gate(() => {
					const env = find(environments, id, "environment");
					return putEnvironment({ ...env, variables: env.variables.filter((variable) => variable.name !== name) });
				}),
			setFile: (id, input) =>
				gate(() => {
					if (noProtectedValues) throw Object.assign(new Error(NO_PROTECTED_VALUES), { code: "not_supported" });
					const env = find(environments, id, "environment");
					const existing = env.files.find((file) => file.path === input.path);
					if (input.content === undefined && existing === undefined)
						throw new Error(`Give ${input.path} its contents.`);
					const file = {
						path: input.path,
						mode: input.mode,
						sizeBytes: input.content === undefined ? (existing?.sizeBytes ?? 0) : new Blob([input.content]).size,
						updatedAt: now(),
					};
					return putEnvironment({
						...env,
						files:
							existing === undefined
								? [...env.files, file]
								: env.files.map((each) => (each.path === input.path ? file : each)),
					});
				}),
			removeFile: (id, path) =>
				gate(() => {
					const env = find(environments, id, "environment");
					return putEnvironment({ ...env, files: env.files.filter((file) => file.path !== path) });
				}),
			setRepos: (id, repos) =>
				gate(() => {
					const env = find(environments, id, "environment");
					const urls = repos.map((repo) => repo.url);
					const twice = urls.find((url, at) => urls.indexOf(url) !== at);
					if (twice !== undefined) throw new Error(`${twice} is in the list twice.`);
					return putEnvironment({ ...env, repos });
				}),
			setGrants: (id, grants, expected) =>
				gate(() => {
					const env = find(environments, id, "environment");
					requireGrants(expected, env.grants, "The environment's grants");
					return putEnvironment({ ...env, grants });
				}),
		},
		egress: {
			get: (sandboxId) => gate(() => egressOf(sandboxId)),
			log: (accountId, filters) => gate(() => egressLogOf(accountId, filters)),
			setGrants: (sandboxId, grants, expected) =>
				gate(() => {
					find(sandboxes, sandboxId, "sandbox");
					requireGrants(expected, sandboxGrants.get(sandboxId) ?? [], "The sandbox's grants");
					sandboxGrants.set(sandboxId, grants);
					return egressOf(sandboxId);
				}),
		},
		webhooks: {
			list: (accountId) => gate(() => [...webhooks.values()].filter((hook) => hook.accountId === accountId)),
			create: (input) =>
				gate(() => {
					const secret = fakeSecret("whsec_");
					const webhook: Webhook = {
						id: nextId("whk"),
						accountId: input.accountId,
						url: input.url,
						...(input.description === undefined || input.description === "" ? {} : { description: input.description }),
						events: [...input.events],
						enabled: true,
						createdAt: now(),
						secretPrefix: secret.slice(0, 10),
					};
					webhooks.set(webhook.id, webhook);
					return { webhook, secret };
				}),
			update: (id, change) =>
				gate(() => {
					const webhook = { ...find(webhooks, id, "webhook"), ...change };
					webhooks.set(id, webhook);
					return webhook;
				}),
			remove: (id) =>
				gate(() => {
					webhooks.delete(id);
				}),
			deliveries: (id) => gate(() => ({ items: deliveries.get(id) ?? [] })),
			test: (id) =>
				gate(() => {
					const hook = find(webhooks, id, "webhook");
					const sent: WebhookDelivery = {
						id: nextId("dlv"),
						event: hook.events[0] ?? "sandbox.running",
						at: now(),
						status: 200,
						durationMs: 143,
						attempt: 1,
						ok: true,
					};
					deliveries.set(id, [sent, ...(deliveries.get(id) ?? [])]);
					webhooks.set(id, { ...hook, lastDelivery: sent });
					return sent;
				}),
		},
		telemetry: {
			get: (accountId) =>
				gate(
					() =>
						telemetry.get(accountId) ??
						(accountId === LLEVERAGE.id
							? { ...TELEMETRY, lastExport: { at: at(TELEMETRY.lastExport?.at ?? base), ok: true } }
							: {
									accountId,
									enabled: false,
									endpoint: "",
									protocol: "http/protobuf",
									headers: [],
									metrics: true,
									events: true,
									attributes: {},
								}),
				),
			update: (accountId, change) =>
				gate(async () => {
					const current = telemetry.get(accountId) ?? (await source.telemetry.get(accountId));
					const { headers, ...rest } = change;
					const names = new Set(current.headers);
					for (const [name, value] of Object.entries(headers ?? {})) {
						if (value === null) names.delete(name);
						else names.add(name);
					}
					const next: TelemetrySettings = { ...current, ...rest, headers: [...names] };
					telemetry.set(accountId, next);
					return next;
				}),
			test: (accountId) =>
				gate(async () => {
					const current = telemetry.get(accountId) ?? (await source.telemetry.get(accountId));
					if (current.endpoint === "") return { ok: false, message: "Set an endpoint first." };
					return { ok: true, message: "Sent a test metric and event. The collector answered 200 in 182 ms." };
				}),
		},
		...(mountsOn
			? {
					mounts: {
						bundles: (accountId) =>
							gate(() =>
								[...bundles.values()]
									.filter((bundle) => bundle.accountId === accountId)
									.map((bundle) => ({ ...bundle, mountedBy: mountCount(accountId, bundleUses(bundle.digest)) }))
									.sort((a, b) => b.createdAt - a.createdAt),
							),
						removeBundle: (accountId, digest) =>
							gate(() => {
								const key = bundleKey(accountId, digest);
								if (!bundles.has(key)) throw new Error(`No bundle ${digest}.`);
								requireUnmounted(mountCount(accountId, bundleUses(digest)));
								bundles.delete(key);
							}),
						bucketSources: (accountId) =>
							gate(() =>
								[...bucketSources.values()]
									.filter((bucket) => bucket.accountId === accountId)
									.map((bucket) => ({ ...bucket, mountedBy: mountCount(accountId, bucketUses(bucket.id)) }))
									.sort((a, b) => a.createdAt - b.createdAt),
							),
						removeBucketSource: (id) =>
							gate(() => {
								const bucket = find(bucketSources, id, "bucket source");
								requireUnmounted(mountCount(bucket.accountId, bucketUses(id)));
								bucketSources.delete(id);
							}),
					},
				}
			: {}),
		...(stickyOn
			? {
					stickyDisks: {
						list: (accountId) => gate(() => [...stickyDisks.values()].filter((disk) => disk.accountId === accountId)),
						// The account's pools, as the Hosts page has them: `fail` can't be read, `none` has none.
						pools: () =>
							gate((): StickyDiskPool[] => {
								if (poolKind === "fail") throw new Error("Kantel couldn't read the pools right now.");
								return [...pools.values()].map(poolView);
							}),
						create: (input) =>
							gate(() => {
								if (
									[...stickyDisks.values()].some(
										(disk) => disk.accountId === input.accountId && disk.name === input.name,
									)
								) {
									throw Object.assign(new Error(`The account has a sticky disk named ${input.name}`), {
										code: "conflict",
									});
								}
								if (input.poolId !== undefined) find(pools, input.poolId, "pool");
								const disk: StickyDisk = {
									id: nextId("sdk"),
									accountId: input.accountId,
									name: input.name,
									...(input.description === undefined ? {} : { description: input.description }),
									sizeGb: input.sizeGb,
									versions: [],
									...(input.poolId === undefined ? {} : { poolId: input.poolId }),
									createdAt: now(),
								};
								stickyDisks.set(disk.id, disk);
								return disk;
							}),
						remove: (id) =>
							gate(() => {
								find(stickyDisks, id, "sticky disk");
								stickyDisks.delete(id);
							}),
					},
				}
			: {}),
		...(options.runners === undefined
			? {}
			: {
					runners: createRunnerFixtures({
						scenario: options.runners,
						empty,
						now,
						accountId: LLEVERAGE.id,
						gate,
						pools: () => [...pools.values()].map(poolView),
						// The sample's, and the one its runners are made from.
						templates: async () => [
							...((await templates?.list(LLEVERAGE.id)) ?? []),
							{ id: "tpl_runner", name: "github-runner" },
						],
						shapes: () => DEFAULT_SANDBOX_SHAPES,
					}),
				}),
		...(options.notSuperAdmin === true
			? {}
			: {
					hosts: {
						// An update finishes a few seconds after it's asked for, as a host's restart does.
						list: () =>
							gate(() => {
								for (const [id, host] of hosts) {
									const done = updateDone.get(id);
									if (host.updating === undefined || done === undefined || Date.now() < done) continue;
									const { updating, updateAvailable: _, ...rest } = host;
									hosts.set(id, { ...rest, version: updating.version });
									updateDone.delete(id);
								}
								return [...hosts.values()].map(withEvacuation);
							}),
						evacuate: (id) =>
							gate(() => {
								const host = find(hosts, id, "host");
								if (host.state === "offline" || host.state === "joining") {
									throw new Error(`${host.name} isn't connected: move its sandboxes off once it's back.`);
								}
								const under = evacuationView(id);
								if (under?.state === "running") return under;
								const to = [...hosts.values()]
									.filter((other) => other.id !== id && other.poolId === host.poolId && other.state === "online")
									.map((other) => other.id);
								const isolates = FIXTURE_ISOLATES[id] ?? 0;
								const items: HostEvacuationSandbox[] = [
									...Array.from(
										{ length: host.sandboxes - isolates },
										(_, index): HostEvacuationSandbox => ({
											id: `sbx_${id.slice(4, 10)}${index}`,
											name: `${host.name.split("-")[0]}-agent-${index + 1}`,
											kind: "microvm",
											...(to.length === 0
												? { state: "skipped" as const, reason: "No other host in its pool can take it now" }
												: { state: "waiting" as const }),
										}),
									),
									...Array.from(
										{ length: Math.min(isolates, 3) },
										(_, index): HostEvacuationSandbox => ({
											id: `sbx_${id.slice(4, 10)}i${index}`,
											name: `script-${index + 1}`,
											kind: "isolate",
											state: "skipped",
											reason: "An isolate doesn't move to another host",
										}),
									),
								];
								evacuations.set(id, { startedAt: Date.now(), items, to });
								hosts.set(id, { ...host, state: "draining" });
								return evacuationView(id) as HostEvacuation;
							}),
						evacuation: (id) => gate(() => evacuationView(id)),
						update: (id) =>
							gate(() => {
								const host = find(hosts, id, "host");
								if (host.updateAvailable === undefined) throw new Error(`${host.name} is up to date.`);
								if (host.state === "offline")
									throw new Error(`${host.name} isn't connected: update it once it's back.`);
								const { updateFailed: _, ...rest } = host;
								const next = { ...rest, updating: { version: host.updateAvailable, since: now() } };
								hosts.set(id, next);
								updateDone.set(id, Date.now() + 8_000);
								return next;
							}),
						// The release the sample hosts are behind.
						checkForUpdates: () => gate(() => ({ checked: true, latestVersion: "0.4.2" })),
						usage: (id, since) =>
							gate(() => {
								const host = find(hosts, id, "host");
								const memLimitBytes = host.memoryGb * 1024 ** 3;
								const diskTotalBytes = host.diskGb * 1024 ** 3;
								if (host.state === "offline" || host.state === "joining") {
									return { intervalMs: 5_000, memLimitBytes, diskTotalBytes, points: [] };
								}
								// Round what's allocated on it, which is what its sandboxes could use.
								return stubUsage(id, {
									since,
									now: Date.now(),
									memLimitBytes,
									diskTotalBytes,
									busy: Math.max(0.03, (host.used.vcpus / Math.max(1, host.vcpus)) * 0.6),
									memory: Math.max(0.05, (host.used.memoryGb / Math.max(1, host.memoryGb)) * 0.8),
									disk: host.used.diskGb / Math.max(1, host.diskGb),
								});
							}),
						// The command as the control plane makes it (packages/compute, createHostJoinToken): the host's name and
						// labels go with the token, not on the command line.
						join: () =>
							gate(() => {
								const token = fakeSecret("kth_");
								return {
									id: nextId("hjt"),
									token,
									expiresAt: now() + HOUR,
									command: `curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url ${publicUrl().publicUrl} --token ${token}`,
								};
							}),
						publicUrl: {
							get: () => gate(publicUrl),
							set: (url) =>
								gate(() => {
									if (url !== null && !/^https?:\/\/[^/\s]+\/?$/.test(url.trim())) {
										throw new Error("The public URL is an origin, with no path, such as https://kantel.example.com");
									}
									publicUrlSet = url === null ? undefined : url.trim().replace(/\/$/, "");
									return publicUrl();
								}),
						},
						drain: (id) =>
							gate(() => {
								const host = { ...find(hosts, id, "host"), state: "draining" as const };
								hosts.set(id, host);
								return withEvacuation(host);
							}),
						undrain: (id) =>
							gate(() => {
								const host = { ...find(hosts, id, "host"), state: "online" as const };
								hosts.set(id, host);
								return host;
							}),
						remove: (id) =>
							gate(() => {
								hosts.delete(id);
							}),
						setSnapshotLimit: (id, bytes) =>
							gate(() => {
								const { savedSnapshotLimitBytes: _, ...rest } = find(hosts, id, "host");
								const host: Host = bytes === null ? rest : { ...rest, savedSnapshotLimitBytes: bytes };
								hosts.set(id, host);
								return host;
							}),
						// As Kantel's API moves a host: only a draining one with no sandboxes, refused otherwise with the reason.
						...(poolKind === "none"
							? {}
							: {
									move: (id: string, poolId: string) =>
										gate(() => {
											const host = find(hosts, id, "host");
											const into = find(pools, poolId, "pool");
											if (host.poolId === into.id) return host;
											if (host.state !== "draining") {
												throw Object.assign(
													new Error(
														"Drain the host before moving it to another pool, and move it once it has no sandboxes",
													),
													{ code: "conflict" },
												);
											}
											if (host.sandboxes > 0) {
												throw Object.assign(new Error("The host still has sandboxes: move it once they are deleted"), {
													code: "conflict",
												});
											}
											const moved = { ...host, poolId: into.id };
											hosts.set(id, moved);
											return moved;
										}),
									pools: {
										list: () =>
											gate(() => {
												if (poolKind === "fail") throw new Error("Kantel couldn't read the pools right now.");
												return [...pools.values()].map(poolView);
											}),
										create: (name: string) =>
											gate(() => {
												poolNamed(name);
												const pool: Pool = { id: nextId("pool"), name, default: false, hosts: 0, createdAt: now() };
												pools.set(pool.id, pool);
												return poolView(pool);
											}),
										rename: (id: string, name: string) =>
											gate(() => {
												poolNamed(name, id);
												const pool = { ...find(pools, id, "pool"), name };
												pools.set(id, pool);
												return poolView(pool);
											}),
										makeDefault: (id: string) =>
											gate(() => {
												find(pools, id, "pool");
												for (const [key, pool] of pools) pools.set(key, { ...pool, default: key === id });
												return poolView(find(pools, id, "pool"));
											}),
										remove: (id: string) =>
											gate(() => {
												const pool = poolView(find(pools, id, "pool"));
												if (pool.default) {
													throw Object.assign(
														new Error(`${pool.name} is the default pool: make another the default first`),
														{ code: "conflict" },
													);
												}
												if (pool.hosts > 0) {
													throw Object.assign(
														new Error(
															`${pool.name} still has ${pool.hosts === 1 ? "a host" : `${pool.hosts} hosts`} in it: move them to another pool first`,
														),
														{ code: "conflict" },
													);
												}
												pools.delete(id);
											}),
									},
								}),
					},
					images: {
						overview: () =>
							gate(() =>
								empty
									? {
											images: [],
											templates: [],
											indexUrl: "https://github.com/lleverage-ai/kantel/releases/download/base-images/index.json",
										}
									: sampleImages(at),
							),
					},
				}),
		devices: {
			get: (userCode) => gate(() => deviceLogin(userCode)),
			approve: (userCode) => gate(() => decide(userCode, "approved")),
			deny: (userCode) => gate(() => decide(userCode, "denied")),
		},
		...(hosting !== "hosted"
			? {}
			: {
					billing: {
						plans: () => gate(() => PLANS),
						summary: (accountId) => gate(() => summaryFor(accountId)),
						changePlan: (accountId, planId) =>
							gate(() => {
								planOf = new Map(planOf).set(accountId, planId);
								return summaryFor(accountId);
							}),
					},
				}),
	};

	function summaryFor(accountId: string): BillingSummary {
		const plan = PLANS.find((entry) => entry.id === planOf.get(accountId)) ?? (PLANS[1] as Plan);
		const boxes = [...sandboxes.values()].filter((box) => box.accountId === accountId);
		const used = boxes.reduce((sum, box) => sum + (box.costCents ?? 0), 0);
		const start = Date.UTC(2026, 10, 1) + shift;
		return {
			accountId,
			plan,
			periodStart: start,
			periodEnd: Date.UTC(2026, 11, 1) + shift,
			usedCents: used,
			running: boxes.filter((box) => box.state === "running").length,
			savedSnapshots: [...saved.values()].filter((entry) => entry.accountId === accountId).length,
			daily: [Math.round(used * 0.35), Math.round(used * 0.45), Math.round(used * 0.2)],
		};
	}

	return source;
}
