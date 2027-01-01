// Environments (variables, files, repositories and egress grants), and the ones each sandbox has.

import { DAY, HOUR } from "../../primitives/format.ts";
import type {
	DestinationBinding,
	EgressGrant,
	Environment,
	EnvironmentRef,
	EnvironmentsSource,
	Sandbox,
	SandboxEnvironmentList,
	SandboxesSource,
} from "../compute-model.ts";
import { MAX_SANDBOX_ENVIRONMENTS } from "../compute-model.ts";
import { LLEVERAGE } from "./accounts.ts";
import { nextId } from "./ids.ts";
import type { ComputeFixtureOptions } from "./options.ts";
import { RENDER } from "./sandbox-samples.ts";
import { type FixtureClock, type FixtureState, find, put } from "./state.ts";
import { FIXTURE_NOW } from "./time.ts";

const GITHUB: DestinationBinding = { host: "api.github.com", pathPrefixes: [], methods: [] };

/** The organisation's environments: one for backend work, one for evals, and one for GitHub that goes with others. */
export const ENVIRONMENTS: readonly Environment[] = [
	{
		id: "env_backend",
		accountId: LLEVERAGE.id,
		name: "backend-dev",
		description: "The API and its workers, with GitHub, npm and OpenAI.",
		variables: [
			{ name: "NODE_ENV", protected: false, value: "development", bindings: [], updatedAt: FIXTURE_NOW - 6 * DAY },
			{
				name: "DATABASE_URL",
				protected: false,
				value: "postgres://app:app@localhost:5432/app",
				bindings: [],
				updatedAt: FIXTURE_NOW - 6 * DAY,
			},
			{
				name: "GH_TOKEN",
				protected: true,
				bindings: [GITHUB, { host: "github.com", pathPrefixes: ["/lleverage-ai/"], methods: [] }],
				updatedAt: FIXTURE_NOW - 2 * HOUR,
			},
			{
				name: "NPM_TOKEN",
				protected: true,
				bindings: [{ host: "registry.npmjs.org", pathPrefixes: [], methods: ["GET", "PUT"] }],
				updatedAt: FIXTURE_NOW - 3 * DAY,
			},
			{
				name: "OPENAI_API_KEY",
				protected: true,
				bindings: [{ host: "api.openai.com", pathPrefixes: ["/v1/"], methods: ["POST", "GET"] }],
				updatedAt: FIXTURE_NOW - 5 * DAY,
			},
		],
		files: [
			{ path: "/home/user/.npmrc", mode: 0o600, sizeBytes: 112, updatedAt: FIXTURE_NOW - 3 * DAY },
			{ path: "/home/user/.config/app/dev.env", mode: 0o600, sizeBytes: 486, updatedAt: FIXTURE_NOW - 6 * DAY },
		],
		repos: [
			{ url: "https://github.com/lleverage-ai/kantel", ref: "main" },
			{ url: "https://github.com/lleverage-ai/agent-sdk", path: "/home/user/src/agent-sdk" },
		],
		grants: [
			{ id: "grt_gh", action: "allow", host: "api.github.com", methods: [], paths: [] },
			{ id: "grt_gh_delete", action: "deny", host: "api.github.com", methods: ["DELETE"], paths: ["/repos/*"] },
			{ id: "grt_npm", action: "allow", host: "registry.npmjs.org", methods: [], paths: [] },
			{ id: "grt_tracker", action: "deny", host: "*.example-tracker.io", methods: [], paths: [] },
		],
		sandboxCount: 2,
		createdAt: FIXTURE_NOW - 6 * DAY,
		updatedAt: FIXTURE_NOW - 2 * HOUR,
	},
	{
		id: "env_evals",
		accountId: LLEVERAGE.id,
		name: "evals",
		description: "The nightly eval runners.",
		variables: [
			{ name: "EVAL_SUITE", protected: false, value: "nightly", bindings: [], updatedAt: FIXTURE_NOW - 2 * DAY },
			{
				name: "ANTHROPIC_API_KEY",
				protected: true,
				bindings: [{ host: "api.anthropic.com", pathPrefixes: ["/v1/messages"], methods: ["POST"] }],
				updatedAt: FIXTURE_NOW - 2 * DAY,
			},
		],
		files: [],
		repos: [{ url: "https://github.com/lleverage-ai/evals" }],
		grants: [{ id: "grt_anthropic", action: "allow", host: "api.anthropic.com", methods: [], paths: [] }],
		sandboxCount: 1,
		createdAt: FIXTURE_NOW - 2 * DAY,
		updatedAt: FIXTURE_NOW - 2 * DAY,
	},
	{
		id: "env_github",
		accountId: LLEVERAGE.id,
		name: "lleverage-github",
		description: "A GitHub token for the lleverage-ai organisation, to put after any environment that needs one.",
		variables: [
			{
				name: "GH_TOKEN",
				protected: true,
				bindings: [GITHUB, { host: "github.com", pathPrefixes: ["/lleverage-ai/"], methods: [] }],
				updatedAt: FIXTURE_NOW - DAY,
			},
			{ name: "GIT_AUTHOR_NAME", protected: false, value: "Kantel", bindings: [], updatedAt: FIXTURE_NOW - DAY },
		],
		files: [{ path: "/home/user/.config/gh/hosts.yml", mode: 0o600, sizeBytes: 164, updatedAt: FIXTURE_NOW - DAY }],
		repos: [{ url: "https://github.com/lleverage-ai/kantel" }],
		grants: [{ id: "grt_gh_org", action: "allow", host: "github.com", methods: [], paths: ["/lleverage-ai/*"] }],
		sandboxCount: 2,
		createdAt: FIXTURE_NOW - 3 * DAY,
		updatedAt: FIXTURE_NOW - DAY,
	},
];

/** What the fixtures refuse a protected value or a secret file with under `noProtectedValues`, as the API does. */
const NO_PROTECTED_VALUES =
	"This deployment doesn't support protected variables or secret files; plain variables still work";

/** The environments a source starts with, as its options have them. */
export function seedEnvironments(options: ComputeFixtureOptions, { moved }: FixtureClock): Map<string, Environment> {
	const noProtectedValues = options.noProtectedValues === true;
	return new Map(
		(options.empty === true ? [] : ENVIRONMENTS).map((env) => [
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
}

/** What a source starts with waiting for a sandbox to start: lleverage-github's, on the stopped render-farm. */
export const seedPendingEnvironments = (options: ComputeFixtureOptions): Map<string, Set<string>> =>
	new Map(options.empty === true ? [] : [[RENDER.id, new Set(["env_github"])]]);

/** Refuses a grant write made from an older read, as Kantel's API does with `conflict`. */
export const requireGrants = (
	expected: readonly EgressGrant[] | undefined,
	now: readonly EgressGrant[],
	what: string,
) => {
	const key = (grants: readonly EgressGrant[]) =>
		JSON.stringify(grants.map((grant) => [grant.id, grant.action, grant.host, grant.methods, grant.paths]));
	if (expected !== undefined && key(expected) !== key(now)) {
		throw Object.assign(new Error(`${what} changed since you read them; read them again and redo the change`), {
			code: "conflict",
		});
	}
};

/** A sandbox's environments as they are now, in order: one deleted since is gone. */
export const environmentsOf = ({ environments }: FixtureState, box: Sandbox): Environment[] =>
	(box.environments ?? []).flatMap((ref) => {
		const env = environments.get(ref.id);
		return env === undefined ? [] : [env];
	});

/** Refs to environments by ID, in order, with their names now. */
export const refsOf = ({ environments }: FixtureState, ids: readonly string[]): EnvironmentRef[] =>
	ids.map((id) => ({ id, name: find(environments, id, "environment").name }));

/** Each name's (or path's) environment: the last that has it, as the API's resolver decides. */
export const winners = (envs: readonly Environment[], keys: (env: Environment) => readonly string[]) => {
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

export const variableNames = (env: Environment) => env.variables.map((variable) => variable.name);
const filePaths = (env: Environment) => env.files.map((file) => file.path);
const repoPaths = (env: Environment) => env.repos.map(repoPath);

export function createSandboxEnvironmentFixtures(state: FixtureState): SandboxesSource["environments"] {
	const { sandboxes, environments, pendingEnvironments, gate } = state;
	const sandboxEnvironmentsOf = (sandboxId: string): SandboxEnvironmentList => {
		const envs = environmentsOf(state, find(sandboxes, sandboxId, "sandbox"));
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
	return {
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
				put(sandboxes, { ...box, environments: refsOf(state, ids) });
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
				put(sandboxes, left.length === 0 ? rest : { ...rest, environments: refsOf(state, left) });
				pendingEnvironments.get(box.id)?.delete(environmentId);
				return sandboxEnvironmentsOf(box.id);
			}),
	};
}

export function createEnvironmentFixtures(state: FixtureState): EnvironmentsSource {
	const { options, sandboxes, environments, pendingEnvironments, gate, now } = state;
	const noProtectedValues = options.noProtectedValues === true;
	const putEnvironment = (env: Environment): Environment => put(environments, { ...env, updatedAt: now() });
	return {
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
					put(sandboxes, left.length === 0 ? rest : { ...rest, environments: left });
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
				if (input.content === undefined && existing === undefined) throw new Error(`Give ${input.path} its contents.`);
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
	};
}
