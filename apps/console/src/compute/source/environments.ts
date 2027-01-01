// Environments, and the ones a sandbox has (TASK-4826). The API leaves an empty list out of a binding or a grant (any
// path, any method); the UI keeps it as `[]`. A protected variable's value is write-only on both sides: the API never
// answers one, and the UI sends one only when it is new or rotated.

import type {
	DestinationBinding as ApiBinding,
	Environment as ApiEnvironment,
	EgressGrant as ApiGrant,
	EnvironmentRepo as ApiRepo,
	SandboxEnvironments as ApiSandboxEnvironments,
	EnvironmentVariable as ApiVariable,
	EgressGrantInput,
} from "@kantel/api/sdk";
import type {
	EnvironmentsSource,
	DestinationBinding as UiBinding,
	Environment as UiEnvironment,
	EgressGrant as UiGrant,
	SandboxEnvironmentList as UiSandboxEnvironmentList,
	EnvironmentVariable as UiVariable,
} from "@kantel/ui";
import type { Context } from "./shared.ts";

type UiEnvironmentFile = UiEnvironment["files"][number];
type UiRepo = UiEnvironment["repos"][number];
type UiMethod = UiBinding["methods"][number];

/**
 * The UI's methods are the common seven; the API takes any method in capitals. One outside the seven, set through the
 * API, is kept as it is rather than dropped: dropping the only method of a binding or a grant would widen it to every
 * method, and a save from the page would send it back so.
 */
export const uiMethods = (methods: readonly string[] | undefined): readonly UiMethod[] =>
	(methods ?? []) as readonly UiMethod[];

export const bindingOf = (binding: ApiBinding): UiBinding => ({
	host: binding.host,
	pathPrefixes: binding.pathPrefixes ?? [],
	methods: uiMethods(binding.methods),
});

const apiBinding = (binding: UiBinding): ApiBinding => ({
	host: binding.host,
	...(binding.pathPrefixes.length === 0 ? {} : { pathPrefixes: binding.pathPrefixes }),
	...(binding.methods.length === 0 ? {} : { methods: binding.methods }),
});

const variableOf = (variable: ApiVariable): UiVariable => ({
	name: variable.name,
	protected: variable.protected,
	// The API answers a plain variable's value only.
	...(variable.value === undefined ? {} : { value: variable.value }),
	bindings: variable.bindings.map(bindingOf),
	updatedAt: variable.updatedAt,
});

const fileOf = (file: ApiEnvironment["files"][number]): UiEnvironmentFile => ({
	path: file.path,
	mode: file.mode,
	sizeBytes: file.sizeBytes,
	updatedAt: file.updatedAt,
});

const repoOf = (repo: ApiRepo): UiRepo => ({
	url: repo.url,
	...(repo.path === undefined ? {} : { path: repo.path }),
	...(repo.ref === undefined ? {} : { ref: repo.ref }),
});

// The UI's repository has the API's fields; a ref that is a commit, which the UI's hint allows, the API refuses: it
// clones a branch or a tag.
const apiRepo = (repo: UiRepo): ApiRepo => ({
	url: repo.url,
	...(repo.path === undefined || repo.path === "" ? {} : { path: repo.path }),
	...(repo.ref === undefined || repo.ref === "" ? {} : { ref: repo.ref }),
});

export const grantOf = (grant: ApiGrant): UiGrant => ({
	id: grant.id,
	action: grant.action,
	host: grant.host,
	methods: uiMethods(grant.methods),
	paths: grant.paths ?? [],
});

/** A grant the page has just added has an ID of the page's making (`grt_new_1`): the API gives it its own. */
const NEW_GRANT = /^grt_new_/;

export const grantInput = (grant: UiGrant): EgressGrantInput => ({
	...(NEW_GRANT.test(grant.id) ? {} : { id: grant.id }),
	action: grant.action,
	host: grant.host,
	...(grant.methods.length === 0 ? {} : { methods: grant.methods }),
	...(grant.paths.length === 0 ? {} : { paths: grant.paths }),
});

/** A grant write's `expected`: the grants as read, so Kantel refuses the write if they have changed since. */
export const expectedOf = (expected: readonly UiGrant[] | undefined): { expected?: EgressGrantInput[] } =>
	expected === undefined ? {} : { expected: expected.map(grantInput) };

const environmentOf = (environment: ApiEnvironment): UiEnvironment => ({
	id: environment.id,
	accountId: environment.accountId,
	name: environment.name,
	...(environment.description === undefined ? {} : { description: environment.description }),
	variables: environment.variables.map(variableOf),
	files: environment.files.map(fileOf),
	repos: environment.repos.map(repoOf),
	grants: environment.grants.map(grantOf),
	sandboxCount: environment.sandboxCount,
	createdAt: environment.createdAt,
	updatedAt: environment.updatedAt,
});

/** A sandbox's environments, as its own route answers them; their names go in the console's, for its other views. */
export function sandboxEnvironmentsOf(answer: ApiSandboxEnvironments, context: Context): UiSandboxEnvironmentList {
	const environments = answer.environments.map((environment) => {
		context.environmentNames.set(environment.id, environment.name);
		return {
			id: environment.id,
			name: environment.name,
			shadowed: {
				variables: environment.shadowed.variables,
				files: environment.shadowed.files,
				repos: environment.shadowed.repos,
			},
			pending: environment.pending,
			...(environment.pendingUntilStart === true ? { pendingUntilStart: true } : {}),
		};
	});
	return { environments, ...(answer.rulesPending === true ? { rulesPending: true } : {}) };
}

export function environmentsSource(context: Context): EnvironmentsSource {
	const { api } = context;
	const view = (environment: ApiEnvironment): UiEnvironment => {
		context.environmentNames.set(environment.id, environment.name);
		return environmentOf(environment);
	};
	return {
		// As the deployment says on the caller: one with no secrets key refuses protected values, so the page offers none.
		...(context.caller.protectedValues === false ? { protectedValues: false } : {}),
		list: async (accountId) => (await api.listEnvironments({ account: accountId })).items.map(view),
		get: async (id) => view(await api.getEnvironment(id)),
		create: async (input) =>
			view(
				await api.createEnvironment({
					account: input.accountId,
					name: input.name,
					...(input.description === undefined || input.description === "" ? {} : { description: input.description }),
				}),
			),
		// An empty description clears it, as the API's does.
		update: async (id, change) =>
			view(
				await api.updateEnvironment(id, {
					...(change.name === undefined ? {} : { name: change.name }),
					...(change.description === undefined ? {} : { description: change.description }),
				}),
			),
		remove: async (id) => {
			await api.deleteEnvironment(id);
			context.environmentNames.delete(id);
		},
		setVariable: async (id, input) =>
			view(
				await api.setEnvironmentVariable(id, input.name, {
					protected: input.protected,
					// Left out on a protected variable, it keeps its value: a change of its bindings alone.
					...(input.value === undefined ? {} : { value: input.value }),
					// Only a protected variable has bindings: the API refuses them on a plain one.
					...(input.protected ? { bindings: input.bindings.map(apiBinding) } : {}),
				}),
			),
		removeVariable: async (id, name) => view(await api.deleteEnvironmentVariable(id, name)),
		// The page's contents are text, sent as UTF-8.
		setFile: async (id, input) =>
			view(
				await api.setEnvironmentFile(id, {
					path: input.path,
					mode: input.mode,
					...(input.content === undefined ? {} : { content: input.content, encoding: "utf8" as const }),
				}),
			),
		removeFile: async (id, path) => view(await api.deleteEnvironmentFile(id, { path })),
		setRepos: async (id, repos) => view(await api.putEnvironmentRepos(id, { repos: repos.map(apiRepo) })),
		setGrants: async (id, grants, expected) =>
			view(await api.putEnvironmentGrants(id, { grants: grants.map(grantInput), ...expectedOf(expected) })),
	};
}
