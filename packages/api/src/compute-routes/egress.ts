/** The egress proxy, and each sandbox's egress. */
import {
	AccountScopedQuery,
	EgressLog,
	ListEgressQuery,
	ProxySettings,
	PutProxySettingsBody,
	SandboxEgress,
	SandboxEgressQuery,
	SandboxPath,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { describe, readErrors, scope } from "./common.ts";

export const getProxySettings = defineRoute({
	operationId: "getProxySettings",
	method: "GET",
	path: "/proxy",
	tag: "proxy",
	summary: "Get the proxy settings",
	description: describe("Where the account's sandboxes' outbound traffic may go.", scope("account:read")),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The settings.", schema: ProxySettings },
	errors: ["invalid", "forbidden"],
});

export const putProxySettings = defineRoute({
	operationId: "putProxySettings",
	method: "PUT",
	path: "/proxy",
	tag: "proxy",
	summary: "Set the proxy settings",
	description: describe(
		"Replaces them. Running sandboxes pick them up within a minute. An upstream's header values are kept encrypted",
		"and never shown again; leave `upstream.headers` out to keep the ones it has. With `expected`, the settings as you",
		"read them, a write made from an older read is refused with `conflict`.",
		scope("account:admin"),
	),
	body: PutProxySettingsBody,
	answer: { status: 200, description: "The settings.", schema: ProxySettings },
	errors: ["invalid", "forbidden", "conflict", "not_supported"],
});

export const proxyRoutes = { getProxySettings, putProxySettings } as const;

export const listEgress = defineRoute({
	operationId: "listEgress",
	method: "GET",
	path: "/egress",
	tag: "environments",
	summary: "List an account's egress log",
	description: describe(
		"What the hosts' proxies let through or refused, newest first, for every sandbox the account has now that the",
		"caller could read one by one. Kantel keeps each sandbox's newest 1000.",
		scope("account:read"),
	),
	query: ListEgressQuery,
	answer: { status: 200, description: "A page of the log.", schema: EgressLog },
	errors: readErrors,
});

export const getSandboxEgress = defineRoute({
	operationId: "getSandboxEgress",
	method: "GET",
	path: "/sandboxes/{sandboxId}/egress",
	tag: "environments",
	summary: "Get a sandbox's egress",
	description: describe(
		"Its environment, its protected variables (each placeholder's first 8 characters, never a value), its grants and",
		"the newest of its egress log: what its host's proxy let through or refused.",
		scope("account:read"),
	),
	params: SandboxPath,
	query: SandboxEgressQuery,
	answer: { status: 200, description: "Its egress.", schema: SandboxEgress },
	errors: readErrors,
});
