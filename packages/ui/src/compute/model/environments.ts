// Environments, and the ones a sandbox has.

/** At most this many environments on one sandbox, as the API allows. */
export const MAX_SANDBOX_ENVIRONMENTS = 10;

/** An environment as a sandbox or its egress names it. */
export interface EnvironmentRef {
	readonly id: string;
	readonly name: string;
}

/** What of one of a sandbox's environments it doesn't take, because a later one (or its own env) sets it instead. */
export interface SandboxEnvironmentShadowed {
	/** Its variables a later environment, or the sandbox's own env, sets instead. */
	readonly variables: readonly string[];
	/** Its secret files' paths a later environment writes instead. */
	readonly files: readonly string[];
	/** Its repositories' paths a later environment clones into instead. */
	readonly repos: readonly string[];
}

/** One of a sandbox's environments, in its place in their order. */
export interface SandboxEnvironment extends EnvironmentRef {
	readonly shadowed: SandboxEnvironmentShadowed;
	/** Some of its secret files and repositories aren't set up: a running sandbox's are being, any other's are as it starts. */
	readonly pending: boolean;
	/** The sandbox runs, and what is pending couldn't be set up: it is when the sandbox next starts. Absent: not so, or Kantel can't say. */
	readonly pendingUntilStart?: boolean;
}

/** A sandbox's environments, in order. */
export interface SandboxEnvironmentList {
	readonly environments: readonly SandboxEnvironment[];
	/** Its host hasn't taken the grants and protected variables they give it yet. Absent: it has, or Kantel can't say. */
	readonly rulesPending?: boolean;
}

/**
 * A sandbox's environments. An attach puts one last (so it wins) unless `position` says otherwise; attaching one it
 * has moves it. Its variables reach new commands at once, its grants and protected values apply once its host has them,
 * and a running sandbox gets its files and repositories now, a stopped one when it next starts. A detach takes its
 * variables and grants away and stops its protected values resolving, as soon; files written and repositories cloned stay. Running
 * processes keep the env they started with either way.
 */
export interface SandboxEnvironmentsSource {
	list(sandboxId: string): Promise<SandboxEnvironmentList>;
	attach(sandboxId: string, environmentId: string, position?: number): Promise<SandboxEnvironmentList>;
	detach(sandboxId: string, environmentId: string): Promise<SandboxEnvironmentList>;
}

/** The HTTP methods a binding or a grant can name. */
export const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

export type HttpMethod = (typeof HTTP_METHODS)[number];

/**
 * Where a protected variable's value may go: a host (`api.github.com`, `*.example.com`), and optionally only paths
 * under these prefixes and only these methods. The host's egress proxy swaps the sandbox's placeholder for the value
 * only on a request that matches.
 */
export interface DestinationBinding {
	readonly host: string;
	/** Empty: any path. */
	readonly pathPrefixes: readonly string[];
	/** Empty: any method. */
	readonly methods: readonly HttpMethod[];
}

/**
 * A variable every sandbox using the environment has. A plain one is its value in the sandbox. A
 * protected one is a `kph_` placeholder in the sandbox, its own per sandbox, that the host's egress proxy swaps for the
 * value on requests to its bindings: the value never enters the sandbox.
 */
export interface EnvironmentVariable {
	readonly name: string;
	readonly protected: boolean;
	/** A plain variable's value. Absent for a protected one: its value is write-only. */
	readonly value?: string;
	/** A protected variable's destinations, at least one. Empty for a plain one. */
	readonly bindings: readonly DestinationBinding[];
	readonly updatedAt: number;
}

/** A file every new sandbox starts with, written to its disk. Its contents are write-only. */
export interface EnvironmentFile {
	/** Absolute: `/home/user/.npmrc`. */
	readonly path: string;
	/** Its permissions, such as `0o600`. */
	readonly mode: number;
	readonly sizeBytes: number;
	readonly updatedAt: number;
}

/** A repository every new sandbox starts with, cloned through the egress proxy. */
export interface EnvironmentRepo {
	/** `https://github.com/lleverage-ai/kantel`. */
	readonly url: string;
	/** Where it's cloned; default `~/<name>`. */
	readonly path?: string;
	/** A branch, tag or commit; default the repository's default branch. */
	readonly ref?: string;
}

/**
 * An egress rule: let a sandbox reach a host, or refuse it, with no one asked. Deny wins. A rule that names methods
 * or paths makes the proxy look inside that host's HTTPS, as it does for a protected variable's host.
 */
export interface EgressGrant {
	readonly id: string;
	readonly action: "allow" | "deny";
	readonly host: string;
	/** Empty: every method. */
	readonly methods: readonly HttpMethod[];
	/** Path patterns (`/repos/lleverage-ai/*`). Empty: every path. */
	readonly paths: readonly string[];
}

/** What a sandbox starts with: variables, secret files and repositories, and its egress grants. */
export interface Environment {
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly description?: string;
	readonly variables: readonly EnvironmentVariable[];
	readonly files: readonly EnvironmentFile[];
	readonly repos: readonly EnvironmentRepo[];
	readonly grants: readonly EgressGrant[];
	/** How many sandboxes use it now. */
	readonly sandboxCount: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

/** Add or change a variable. */
export interface VariableInput {
	readonly name: string;
	readonly protected: boolean;
	/** The value. Absent on an edit of a protected variable: it keeps its value (a rotation sends one). */
	readonly value?: string;
	readonly bindings: readonly DestinationBinding[];
}

/** Add or replace a secret file. */
export interface FileInput {
	readonly path: string;
	readonly mode: number;
	/** Absent on an edit: the file keeps its contents. */
	readonly content?: string;
}

export interface EnvironmentsSource {
	/**
	 * `false`: the deployment keeps no protected variables or secret files (it has no secrets key), so the pages say so and
	 * offer neither. Absent or `true`: they are offered.
	 */
	readonly protectedValues?: boolean;
	list(accountId: string): Promise<readonly Environment[]>;
	get(id: string): Promise<Environment>;
	create(input: { accountId: string; name: string; description?: string }): Promise<Environment>;
	update(id: string, change: { name?: string; description?: string }): Promise<Environment>;
	/**
	 * Deletes it, and takes it off every sandbox that uses it: they keep the files and repositories it gave them, and its
	 * protected variables stop resolving.
	 */
	remove(id: string): Promise<void>;
	/** Adds or changes a variable by name. A new value for a protected one reaches its running sandboxes at once. */
	setVariable(id: string, input: VariableInput): Promise<Environment>;
	removeVariable(id: string, name: string): Promise<Environment>;
	setFile(id: string, input: FileInput): Promise<Environment>;
	removeFile(id: string, path: string): Promise<Environment>;
	setRepos(id: string, repos: readonly EnvironmentRepo[]): Promise<Environment>;
	/** Replaces its grants. With `expected`, refused with `conflict` if they are no longer those. */
	setGrants(id: string, grants: readonly EgressGrant[], expected?: readonly EgressGrant[]): Promise<Environment>;
}

/**
 * A sandbox's environments' names in their order, for a line of text: "backend-dev", "backend-dev and evals",
 * "a, b and c". Undefined for none.
 */
export function environmentNamesText(environments: readonly EnvironmentRef[] | undefined): string | undefined {
	const names = (environments ?? []).map((env) => env.name);
	if (names.length === 0) return undefined;
	if (names.length === 1) return names[0];
	return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
