/**
 * An account's own hosts and pools, added by its people rather than by the deployment's super-admin. Only that
 * account's sandboxes run on them. Experimental: a deployment serves these only with
 * KANTEL_ACCOUNT_HOSTS=experimental, and answers `not_supported` otherwise.
 */
import {
	AccountJoinToken,
	AccountScopedQuery,
	CreateAccountJoinTokenBody,
	CreateAccountPoolBody,
	Host,
	HostEvacuation,
	HostList,
	HostPath,
	HostReadingsQuery,
	HostUsage,
	HostUsageList,
	HostUsageQuery,
	Pool,
	PoolList,
	PoolPath,
	UpdateHostBody,
	UpdatePoolBody,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { changeErrors, describe, lifecycleErrors, POOL_MOVE, readErrors, scope } from "./common.ts";

const ACCOUNT_HOSTS =
	"Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`).";

export const createAccountJoinToken = defineRoute({
	operationId: "createAccountJoinToken",
	method: "POST",
	path: "/hosts/join-tokens",
	tag: "account-hosts",
	summary: "Make a join token for one of your own hosts",
	description: describe(
		"A one-use token, shown once, and the one-line command that installs the host agent on a Linux machine and joins",
		"it to the account (the caller's personal account unless `account` names an organisation). The host dials out",
		"to this deployment and keeps the connection open, so it needs no inbound port. Once it has joined, the account's",
		"new sandboxes go on its own hosts, and no other account's sandboxes ever do.",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	body: CreateAccountJoinTokenBody,
	idempotent: true,
	answer: { status: 201, description: "The token and its command.", schema: AccountJoinToken },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const listAccountHosts = defineRoute({
	operationId: "listAccountHosts",
	method: "GET",
	path: "/hosts",
	tag: "account-hosts",
	summary: "List an account's hosts",
	description: describe(
		"The hosts joined to the account, revoked ones included. The deployment's shared hosts aren't listed.",
		scope("account:read"),
		ACCOUNT_HOSTS,
	),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The hosts.", schema: HostList },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const getAccountHost = defineRoute({
	operationId: "getAccountHost",
	method: "GET",
	path: "/hosts/{hostId}",
	tag: "account-hosts",
	summary: "Get one of an account's hosts",
	description: describe(scope("account:read"), ACCOUNT_HOSTS),
	params: HostPath,
	answer: { status: 200, description: "The host.", schema: Host },
	errors: [...readErrors, "not_supported"],
});

export const getAccountHostUsage = defineRoute({
	operationId: "getAccountHostUsage",
	method: "GET",
	path: "/hosts/{hostId}/usage",
	tag: "account-hosts",
	summary: "Get one of an account's hosts' usage",
	description: describe(
		"Its CPU, memory and disk as it reported them, every 5 seconds over the last hour. Poll with `since` set to the",
		"last point's `at` for only the newer points.",
		scope("account:read"),
		ACCOUNT_HOSTS,
	),
	params: HostPath,
	query: HostUsageQuery,
	answer: { status: 200, description: "The host's readings.", schema: HostUsage },
	errors: [...readErrors, "not_supported"],
});

export const listHostUsage = defineRoute({
	operationId: "listHostUsage",
	method: "GET",
	path: "/host-usage",
	tag: "account-hosts",
	summary: "Get several hosts' usage",
	description: describe(
		"`getAccountHostUsage` for each host named, in one call; for a super-admin (scope `hosts:admin`), any host. One the",
		"caller may not see is left out.",
		scope("account:read"),
	),
	query: HostReadingsQuery,
	answer: { status: 200, description: "The hosts' readings.", schema: HostUsageList },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const updateAccountHost = defineRoute({
	operationId: "updateAccountHost",
	method: "PATCH",
	path: "/hosts/{hostId}",
	tag: "account-hosts",
	summary: "Change one of an account's hosts",
	description: describe(
		"Renames it, replaces its labels, drains it, moves it to another pool (a drained host with no sandboxes), or sets",
		"its limit on each account's saved snapshots.",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	params: HostPath,
	body: UpdateHostBody,
	answer: { status: 200, description: "The host.", schema: Host },
	errors: [...changeErrors, "not_supported"],
});

export const updateAccountHostAgent = defineRoute({
	operationId: "updateAccountHostAgent",
	method: "POST",
	path: "/hosts/{hostId}/update",
	tag: "account-hosts",
	summary: "Update the agent of one of an account's hosts",
	description: describe(
		"Asks the host to update its host agent to `latestVersion`, which it does when `updateAvailable` says so: it",
		"fetches that release's `kantel-host`, checks it against the release's `SHA256SUMS` and restarts into it. Its",
		"sandboxes keep running, but connections to them through Kantel (SSH, terminals, ports) drop for the few seconds",
		"it takes to connect again. Answers once the host has the new binary, with `updating` set until it connects on",
		"it. `conflict` when it's revoked or already up to date, `unavailable` when it isn't connected or the latest",
		"release can't be read, and `not_supported` when the host refuses.",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	params: HostPath,
	answer: { status: 200, description: "The host, updating.", schema: Host },
	errors: [...readErrors, "conflict", "unavailable", "not_supported"],
});

export const startAccountHostEvacuation = defineRoute({
	operationId: "startAccountHostEvacuation",
	method: "POST",
	path: "/hosts/{hostId}/evacuation",
	tag: "account-hosts",
	summary: "Move every sandbox off one of an account's hosts",
	description: describe(
		"It drains the host first, where it isn't draining yet, then moves each running, stopped and paused sandbox on it",
		"to another host in its pool, two at a time, each as `POST /sandboxes/{sandboxId}/move` does by default: its memory",
		"kept where the hosts' CPU and runtime match, restarted otherwise. A stopped sandbox boots on its new host, as a moved",
		"one does. Those that can't move (an isolate, one kept to its host by its create, one in error, one no other host in",
		"its pool can take) are skipped with the reason; a move that fails leaves its sandbox where it was, with the reason.",
		"It carries on across a control plane restart. Undrain the host to stop it: a move under way finishes. Asked again",
		"while one is running, it answers that one; after one has ended, it begins again with the sandboxes still there.",
		"`conflict` when the host is revoked, `unavailable` while it isn't connected, `not_supported` where the",
		"deployment's hosts don't move sandboxes.",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	params: HostPath,
	answer: { status: 200, description: "The evacuation, under way.", schema: HostEvacuation },
	errors: lifecycleErrors,
});

export const getAccountHostEvacuation = defineRoute({
	operationId: "getAccountHostEvacuation",
	method: "GET",
	path: "/hosts/{hostId}/evacuation",
	tag: "account-hosts",
	summary: "Get the evacuation of one of an account's hosts",
	description: describe(
		"How far its last evacuation has got: each sandbox's state, where it went, and why one was skipped or failed.",
		"`not_found` when it has had none.",
		scope("account:read"),
		ACCOUNT_HOSTS,
	),
	params: HostPath,
	answer: { status: 200, description: "The evacuation.", schema: HostEvacuation },
	errors: [...readErrors, "not_supported"],
});

export const removeAccountHost = defineRoute({
	operationId: "removeAccountHost",
	method: "DELETE",
	path: "/hosts/{hostId}",
	tag: "account-hosts",
	summary: "Remove one of an account's hosts",
	description: describe(
		"Revokes its credential and closes its connection. Its sandboxes keep their disks but can't be reached until it",
		"joins again. Run `sudo kantel-host uninstall` on the machine to take the agent off it.",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	params: HostPath,
	answer: { status: 200, description: "The host, revoked.", schema: Host },
	errors: [...readErrors, "not_supported"],
});

export const listAccountPools = defineRoute({
	operationId: "listAccountPools",
	method: "GET",
	path: "/pools",
	tag: "account-hosts",
	summary: "List an account's pools",
	description: describe(
		"The pools the account's own hosts are in, the default first made if there is none yet.",
		scope("account:read"),
		ACCOUNT_HOSTS,
	),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The pools.", schema: PoolList },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const createAccountPool = defineRoute({
	operationId: "createAccountPool",
	method: "POST",
	path: "/pools",
	tag: "account-hosts",
	summary: "Make a pool of an account's hosts",
	description: describe(
		"An empty pool, for join tokens and moves to put the account's hosts in. `conflict` when the account has a pool",
		"of that name.",
		POOL_MOVE,
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	body: CreateAccountPoolBody,
	idempotent: true,
	answer: { status: 201, description: "The pool.", schema: Pool },
	errors: ["invalid", "forbidden", "conflict", "not_supported"],
});

export const updateAccountPool = defineRoute({
	operationId: "updateAccountPool",
	method: "PATCH",
	path: "/pools/{poolId}",
	tag: "account-hosts",
	summary: "Change one of an account's pools",
	description: describe(
		"Renames it, or makes it the account's default pool. A name is looked for in the caller's own account (its",
		"personal account, or an API key's).",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	params: PoolPath,
	body: UpdatePoolBody,
	answer: { status: 200, description: "The pool.", schema: Pool },
	errors: [...changeErrors, "not_supported"],
});

export const deleteAccountPool = defineRoute({
	operationId: "deleteAccountPool",
	method: "DELETE",
	path: "/pools/{poolId}",
	tag: "account-hosts",
	summary: "Delete one of an account's pools",
	description: describe(
		"Only an empty pool that isn't the default: `conflict` while a host is in it.",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	params: PoolPath,
	answer: { status: 204, description: "Deleted." },
	errors: [...changeErrors, "not_supported"],
});

export const accountHostRoutes = {
	createAccountJoinToken,
	listAccountHosts,
	getAccountHost,
	getAccountHostUsage,
	listHostUsage,
	updateAccountHost,
	updateAccountHostAgent,
	startAccountHostEvacuation,
	getAccountHostEvacuation,
	removeAccountHost,
	listAccountPools,
	createAccountPool,
	updateAccountPool,
	deleteAccountPool,
} as const;
