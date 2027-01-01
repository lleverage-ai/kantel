/**
 * What a sandbox may reach: destinations and egress grants, the egress proxy, and each sandbox's egress and its log.
 */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { accountQuery, cursor, id, limit } from "./common.ts";

const HttpMethodName = Type.String({
	pattern: "^[A-Z]{1,16}$",
	description: "An HTTP method in capitals, such as `GET` or `POST`.",
});

const hostPattern = (what: string) =>
	Type.String({
		minLength: 1,
		maxLength: 253,
		description: `${what}: \`api.github.com\`, or \`*.example.com\` for its subdomains (not \`example.com\` itself).`,
	});

const pathList = (description: string) =>
	Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxItems: 32, description }));

const methodList = (description: string) => Type.Optional(Type.Array(HttpMethodName, { maxItems: 16, description }));

export const DestinationBinding = Type.Object(
	{
		host: hostPattern("The host, on port 443"),
		pathPrefixes: pathList("Only paths under these, such as `/repos/`. Absent or empty: any path."),
		methods: methodList("Only these methods. Absent or empty: any method."),
	},
	{
		title: "DestinationBinding",
		description:
			"Where a protected variable's value may go: the host's egress proxy swaps the sandbox's placeholder for the value " +
			"only on a request that matches, and refuses a request that carries the placeholder anywhere else.",
	},
);

const grantFields = {
	action: Type.Union([Type.Literal("allow"), Type.Literal("deny")]),
	host: hostPattern("The host"),
	methods: methodList("Only these methods. Absent or empty: every method."),
	paths: pathList(
		"Path patterns, `*` one segment and `**` the rest, such as `/repos/lleverage-ai/*`. Absent or empty: every path.",
	),
};

export const EgressGrant = Type.Object(
	{ id: id("The grant's ID, such as `grt_4kq9x2mt`."), ...grantFields },
	{
		title: "EgressGrant",
		description:
			"An egress rule on top of the account's proxy settings: let a sandbox reach a host, or refuse it. Deny wins. A " +
			"grant naming methods or paths makes the proxy look inside that host's HTTPS, as a protected variable's host does.",
	},
);

export const EgressGrantInput = Type.Object(
	{ id: Type.Optional(Type.String({ description: "Keep a grant's ID; absent, a new one is made." })), ...grantFields },
	{ title: "EgressGrantInput" },
);

export const ProxySettings = Type.Object(
	{
		accountId: Type.String(),
		enabled: Type.Boolean({ description: "Send sandboxes' outbound traffic through the proxy." }),
		defaultAction: Type.Union([Type.Literal("allow"), Type.Literal("deny")], {
			description: "What happens to a host no rule names.",
		}),
		allow: Type.Array(Type.String(), { description: "Hosts always let through: `api.github.com`, `*.npmjs.org`." }),
		deny: Type.Array(Type.String(), { description: "Hosts always refused; deny wins over allow." }),
		upstream: Type.Optional(
			Type.Object(
				{
					url: Type.String({ description: "Another proxy every allowed request goes on to, such as a Mehen." }),
					headerNames: Type.Array(Type.String(), {
						description: "The names of the headers Kantel sends it; their values are never shown.",
					}),
				},
				{ title: "ProxyUpstream" },
			),
		),
		attribution: Type.Boolean({
			description:
				"Tell the upstream which sandbox and account each request came from, in signed `Kantel-Sandbox` and " +
				"`Kantel-Account` headers.",
		}),
		updatedAt: Timestamp,
	},
	{
		title: "ProxySettings",
		description: "Where sandboxes' outbound traffic may go, and through what, for one account. Experimental.",
	},
);

export const ProxySettingsExpected = Type.Object(
	{
		enabled: Type.Boolean(),
		defaultAction: Type.Union([Type.Literal("allow"), Type.Literal("deny")]),
		allow: Type.Array(Type.String()),
		deny: Type.Array(Type.String()),
		upstream: Type.Optional(Type.Object({ url: Type.String(), headerNames: Type.Array(Type.String()) })),
		attribution: Type.Boolean(),
	},
	{
		title: "ProxySettingsExpected",
		description:
			"The settings as you last read them: `GET /proxy`'s answer will do. Given, the write is refused with `conflict` " +
			"if they have changed since, so an edit made from an older read can't undo someone else's: read them again and " +
			"redo the edit. Left out, the settings are replaced whatever they hold.",
	},
);

export const PutProxySettingsBody = Type.Object(
	{
		account: accountQuery,
		enabled: Type.Boolean(),
		defaultAction: Type.Optional(Type.Union([Type.Literal("allow"), Type.Literal("deny")])),
		allow: Type.Optional(Type.Array(Type.String())),
		deny: Type.Optional(Type.Array(Type.String())),
		upstream: Type.Optional(
			Type.Union([
				Type.Object({
					url: Type.String(),
					headers: Type.Optional(
						Type.Record(Type.String(), Type.String(), { description: "Kept encrypted, never shown again." }),
					),
				}),
				Type.Null(),
			]),
		),
		attribution: Type.Optional(Type.Boolean()),
		expected: Type.Optional(ProxySettingsExpected),
	},
	{ title: "PutProxySettingsBody" },
);

export const EgressEntry = Type.Object(
	{
		id: id("The entry's ID."),
		at: Timestamp,
		method: Type.String({ description: "`CONNECT` for a tunnel the proxy didn't look inside." }),
		host: Type.String(),
		port: Type.Integer(),
		path: Type.Optional(
			Type.String({ description: "The path, when the proxy saw it (plain HTTP or inspected HTTPS); never the query." }),
		),
		decision: Type.Union([Type.Literal("allowed"), Type.Literal("denied")]),
		reason: Type.Optional(Type.String({ description: "Why it was denied, or what failed, in words." })),
		rule: Type.Optional(
			Type.String({ description: "The rule that decided it, such as `deny DELETE api.github.com /repos/*`." }),
		),
		code: Type.Optional(
			Type.String({ description: "A refusal's `X-Kantel-Proxy-Error` code, such as `placeholder-unbound`." }),
		),
		variable: Type.Optional(
			Type.String({
				description:
					"The protected variable whose placeholder was refused, by name. An older host names it in `reason` alone.",
			}),
		),
		noRule: Type.Optional(
			Type.Boolean({
				description:
					"True where it was denied only because no rule allows its host, so one that does would let it through. An " +
					"older host says so in `reason` alone.",
			}),
		),
		swapped: Type.Array(Type.String(), {
			description: "The protected variables whose values the proxy put in, by name.",
		}),
		inspected: Type.Boolean({ description: "Whether the proxy looked inside the HTTPS." }),
		status: Type.Optional(Type.Integer({ description: "The answer's status, when the proxy saw one." })),
		bytesUp: Type.Integer(),
		bytesDown: Type.Integer(),
	},
	{
		title: "EgressEntry",
		description: "One request or connection a sandbox made through its host's egress proxy. Never a value.",
	},
);

export const EgressLogEntry = Type.Object(
	{ ...EgressEntry.properties, sandboxId: Type.String(), sandboxName: Type.String() },
	{ title: "EgressLogEntry", description: "One entry of an account's egress log, with the sandbox it came from." },
);

const followCursor = Type.Optional(
	Type.String({
		description:
			"Pass it back as `follow` for only what has arrived since. Absent from an answer to `follow`: too much arrived " +
			"to say, or where it had got to is gone, so read the newest page again.",
	}),
);

export const EgressLog = Type.Object(
	{
		items: Type.Array(EgressLogEntry),
		nextCursor: Type.Optional(
			Type.String({
				description:
					"Present when more may follow. With a filter a page can have few items, or none, and still have one: it " +
					"looks through a bounded number of entries.",
			}),
		),
		followCursor,
	},
	{ title: "EgressLog", description: "A page of an account's egress log, newest first." },
);

export const ListEgressQuery = Type.Object(
	{
		account: accountQuery,
		sandboxId: Type.Optional(Type.String({ description: "Only this sandbox's, a deleted one's too while kept." })),
		decision: Type.Optional(EgressEntry.properties.decision),
		swapped: Type.Optional(
			Type.Boolean({ description: "Only requests a protected variable's value was put into (or, `false`, wasn't)." }),
		),
		search: Type.Optional(
			Type.String({
				maxLength: 253,
				description: "Only those with this in their host, port (but 80 and 443) and path, in any case.",
			}),
		),
		limit,
		cursor,
		follow: Type.Optional(
			Type.String({
				description:
					"An earlier answer's `followCursor`: only the entries that arrived since, whenever they were made. One may " +
					"come twice, so go by its `id`. Takes the place of `cursor` and `limit`.",
			}),
		),
	},
	{ title: "ListEgressQuery" },
);

export const SandboxProtectedVariable = Type.Object(
	{
		name: Type.String(),
		placeholderPrefix: Type.String({ description: "The first 8 characters of its placeholder, such as `kph_7Qx2`." }),
		bindings: Type.Array(DestinationBinding),
		environmentId: Type.Optional(Type.String({ description: "The environment whose value it takes." })),
	},
	{ title: "SandboxProtectedVariable", description: "A protected variable as one sandbox has it: never its value." },
);

export const SandboxEgress = Type.Object(
	{
		sandboxId: Type.String(),
		sandboxName: Type.String(),
		accountId: Type.String(),
		environment: Type.Optional(
			Type.Object(
				{ id: Type.String(), name: Type.String() },
				{ title: "SandboxEgressEnvironment", description: "Its first environment. Deprecated: read `environments`." },
			),
		),
		environments: Type.Array(
			Type.Object({ id: Type.String(), name: Type.String() }, { title: "SandboxEgressEnvironmentRef" }),
			{ description: "Its environments, in order." },
		),
		protectedVariables: Type.Array(SandboxProtectedVariable),
		environmentGrants: Type.Array(EgressGrant, { description: "Its environments' grants, which it has too." }),
		grants: Type.Array(EgressGrant, { description: "Its own grants, on top of its environments'." }),
		entries: Type.Array(EgressEntry, { description: "Newest first; Kantel keeps the newest 1000." }),
		followCursor: Type.Optional(
			Type.String({
				description: "For `GET /egress` with this `sandboxId`: its `follow`, for what arrives after this.",
			}),
		),
		pending: Type.Optional(
			Type.Boolean({
				description:
					"True while its machine runs, or may (in `error`), and its host hasn't said it has its latest rules, so it " +
					"may go by earlier ones: they are sent until the host has them. Otherwise absent, as from a Kantel from " +
					"before this.",
			}),
		),
	},
	{ title: "SandboxEgress", description: "A sandbox's egress: what it was made with, its own grants and its log." },
);

export const SandboxEgressQuery = Type.Object(
	{
		limit: Type.Optional(
			Type.Integer({ minimum: 1, maximum: 1000, description: "At most this many entries; default 100." }),
		),
	},
	{ title: "SandboxEgressQuery" },
);

export type ProxySettings = Static<typeof ProxySettings>;
export type ProxySettingsExpected = Static<typeof ProxySettingsExpected>;
export type DestinationBinding = Static<typeof DestinationBinding>;
export type EgressGrant = Static<typeof EgressGrant>;
export type EgressGrantInput = Static<typeof EgressGrantInput>;
export type EgressEntry = Static<typeof EgressEntry>;
export type EgressLogEntry = Static<typeof EgressLogEntry>;
export type EgressLog = Static<typeof EgressLog>;
export type ListEgressQuery = Static<typeof ListEgressQuery>;
export type SandboxProtectedVariable = Static<typeof SandboxProtectedVariable>;
export type SandboxEgress = Static<typeof SandboxEgress>;
