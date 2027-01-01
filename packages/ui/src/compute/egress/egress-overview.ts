// What rules an account's egress, for the Egress page: its proxy settings, every rule from the account, its environments
// and its sandboxes in one list with what each applies to, and the protected variables and where they may be sent. And
// what a denied request in its log could be let through by.

import type {
	DestinationBinding,
	EgressGrant,
	EgressLogEntry,
	Environment,
	EnvironmentRef,
	ProxySettings,
	Sandbox,
} from "../compute-model.ts";

/** What a rule applies to: every sandbox in the account (the proxy's lists), an environment's sandboxes, or one. */
export type RuleScope =
	| { readonly kind: "account" }
	| { readonly kind: "environment"; readonly id: string; readonly name: string }
	| { readonly kind: "sandbox"; readonly id: string; readonly name: string };

/** One rule on the Rules tab. */
export interface EgressRule {
	/** Unique on the page: the scope's and the rule's. */
	readonly key: string;
	readonly action: EgressGrant["action"];
	readonly host: string;
	/** Empty: every method. A rule for every sandbox is for whole hosts: it has none. */
	readonly methods: EgressGrant["methods"];
	/** Empty: every path. */
	readonly paths: readonly string[];
	readonly scope: RuleScope;
	/** The grant it is, for an environment's or a sandbox's. */
	readonly grant?: EgressGrant;
}

/** A protected variable and the hosts it may be sent to: where the proxy swaps in its value. */
export interface ProtectedVariableRow {
	readonly name: string;
	readonly bindings: readonly DestinationBinding[];
	readonly environment: { readonly id: string; readonly name: string };
}

/** A log entry, with its sandbox's environments where the page knows them. */
export interface LoggedEntry extends EgressLogEntry {
	/** In order. Absent or empty: none. */
	readonly environments?: readonly EnvironmentRef[];
}

/** The account's egress settings, each part there once it is read. */
export interface EgressOverview {
	readonly proxy?: ProxySettings;
	readonly environments?: readonly Environment[];
	readonly sandboxes?: readonly Sandbox[];
}

const grantRule = (grant: EgressGrant, scope: RuleScope): EgressRule => ({
	key: `${scope.kind}:${scope.kind === "account" ? "" : scope.id}:${grant.id}`,
	action: grant.action,
	host: grant.host,
	methods: grant.methods,
	paths: grant.paths,
	scope,
	grant,
});

/** Every rule, the account's first (allows, then denies), then each environment's, then each sandbox's own. */
export function rulesOf(overview: EgressOverview): EgressRule[] {
	const account: RuleScope = { kind: "account" };
	const listed = (action: EgressRule["action"], hosts: readonly string[]): EgressRule[] =>
		hosts.map((host) => ({ key: `account:${action}:${host}`, action, host, methods: [], paths: [], scope: account }));
	const { proxy, environments = [], sandboxes = [] } = overview;
	return [
		// Closed allows nothing, whatever the list says.
		...listed("allow", proxy === undefined || proxy.policy === "closed" ? [] : proxy.allow),
		...listed("deny", proxy?.deny ?? []),
		...environments.flatMap((env) =>
			env.grants.map((grant) => grantRule(grant, { kind: "environment", id: env.id, name: env.name })),
		),
		...sandboxes.flatMap((box) =>
			(box.grants ?? []).map((grant) => grantRule(grant, { kind: "sandbox", id: box.id, name: box.name })),
		),
	];
}

/** Each environment's protected variables, with where they may be sent. */
export function protectedVariablesOf(overview: EgressOverview): ProtectedVariableRow[] {
	return (overview.environments ?? []).flatMap((env) =>
		env.variables
			.filter((variable) => variable.protected)
			.map((variable) => ({
				name: variable.name,
				bindings: variable.bindings,
				environment: { id: env.id, name: env.name },
			})),
	);
}

/** The refusal code for a protected variable's placeholder sent to a host it isn't bound to. */
export const UNBOUND_CODE = "placeholder-unbound";

/** What could let a denied request through: bind the variable whose placeholder it carried, or allow its host. */
export type DenialFix =
	| {
			readonly kind: "bind";
			readonly variable?: string;
			readonly environment: { readonly id: string; readonly name: string };
	  }
	| { readonly kind: "allow" };

/**
 * The fixes a denial offers, in the order shown. A placeholder sent to an unbound host is fixed in the environment its
 * value comes from, by binding the variable there (its name, when the host gives it): of a sandbox's several, the one
 * that wins the name, so the last of them that has it. With several and no name, there's no saying which. A host the
 * rules don't allow is fixed by a rule. A request a deny rule refused, or one to the cloud metadata address, offers
 * none: the rule is on the Rules tab.
 */
export function denialFixes(entry: LoggedEntry, variables: readonly ProtectedVariableRow[]): DenialFix[] {
	if (entry.decision !== "denied") return [];
	if (entry.code === UNBOUND_CODE) {
		const envs = entry.environments ?? [];
		const refused = entry.variable ?? FIRST_NAME.exec(entry.reason ?? "")?.[0];
		const named = variables.find(
			(variable) => variable.name === refused && envs.some((env) => env.id === variable.environment.id),
		);
		if (named === undefined)
			return envs.length === 1 && envs[0] !== undefined ? [{ kind: "bind", environment: envs[0] }] : [];
		// The environment whose value it takes: the last of its environments that has it.
		const from = [...envs]
			.reverse()
			.find((env) => variables.some((each) => each.name === named.name && each.environment.id === env.id));
		return from === undefined ? [] : [{ kind: "bind", variable: named.name, environment: from }];
	}
	// The host records every policy refusal as `denied`, with `noRule` where no rule allows the host. Only that one can be
	// let through by allowing it: a deny rule wins over an allow, and a sandbox with no network has none to allow.
	if (entry.code !== undefined && entry.code !== DENIED_CODE) return [];
	if (entry.rule !== undefined || isMetadataHost(entry.host)) return [];
	if (entry.noRule !== true && entry.reason !== undefined && !ALLOW_LIST_MISS.test(entry.reason)) return [];
	return [{ kind: "allow" }];
}

/** The host's code for a request its rules refused. */
const DENIED_CODE = "denied";
/**
 * What an older host says in its reason alone, before it sent `noRule` and `variable`: that no allow list or grant names
 * the host, and the variable a placeholder was for, which the reason begins with ("GH_TOKEN may not be sent to …").
 */
const ALLOW_LIST_MISS = /allow list/i;
const FIRST_NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

/** The cloud metadata address, which is always blocked. */
const isMetadataHost = (host: string): boolean => host === "169.254.169.254";

/** "Any", "DELETE /repos/*", "POST, GET /v1/". */
export function methodsAndPaths(rule: Pick<EgressRule, "methods" | "paths">): string {
	const methods = rule.methods.join(", ");
	const paths = rule.paths.join(", ");
	if (methods === "" && paths === "") return "Any";
	return [methods, paths].filter((part) => part !== "").join(" ");
}
