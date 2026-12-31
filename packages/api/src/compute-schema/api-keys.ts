/**
 * API keys and their scopes, and personal access tokens: a person's own credential, for the command line and their
 * scripts. A token acts as its person, in every account they belong to (or the ones it names), with their role there,
 * capped by its scopes.
 */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { accountQuery, id } from "./common.ts";
import { CreatedBy } from "./sandboxes.ts";

export const ApiKeyScope = Type.Union(
	[
		Type.Literal("sandboxes:read"),
		Type.Literal("sandboxes:write"),
		Type.Literal("sandboxes:delete"),
		Type.Literal("exec"),
		Type.Literal("files"),
		Type.Literal("access"),
		Type.Literal("snapshots:read"),
		Type.Literal("snapshots:write"),
		Type.Literal("account:read"),
		Type.Literal("account:admin"),
		Type.Literal("hosts:admin"),
	],
	{
		title: "ApiKeyScope",
		description:
			"What a key may do. `sandboxes:read`: list and inspect sandboxes, their usage and events. `sandboxes:write`: " +
			"create, change, start, stop, pause, resume, fork and recover. `sandboxes:delete`: delete for good. `exec`: run " +
			"commands. `files`: read and write files. `access`: SSH, desktop, browser and public ports. `snapshots:read`, " +
			"`snapshots:write`: snapshots and saved snapshots. `account:read`: the account, its members, keys, environments, " +
			"templates and sandboxes' egress. `account:admin`: members, keys, webhooks, telemetry, the proxy, environments, " +
			"templates and sandboxes' grants. `hosts:admin`: the deployment's hosts and template bases, for " +
			"a super-admin's key only.",
	},
);

export const ApiKey = Type.Object(
	{
		id: id("The key's ID, such as `key_5n2p8r`."),
		accountId: Type.String(),
		name: Type.String(),
		prefix: Type.String({ description: "The secret's first characters, such as `ksk_5n2p`, to tell keys apart." }),
		scopes: Type.Array(ApiKeyScope),
		sandboxIds: Type.Optional(
			Type.Array(Type.String(), { description: "Limited to these sandboxes (and the ones it creates)." }),
		),
		createdBy: CreatedBy,
		createdAt: Timestamp,
		expiresAt: Type.Optional(Timestamp),
		lastUsedAt: Type.Optional(
			Type.Integer({
				description: "When the key last signed a call in, to within a minute. Absent until its first use.",
			}),
		),
		revokedAt: Type.Optional(Timestamp),
	},
	{ title: "ApiKey", description: "A scoped API key. Its secret is never stored or shown after it is made." },
);

export const ApiKeyList = Type.Object({ items: Type.Array(ApiKey) }, { title: "ApiKeyList" });

export const ApiKeyPath = Type.Object({ apiKeyId: id("The key's ID.") }, { title: "ApiKeyPath" });

export const ApiKeyPreset = Type.Union(
	[Type.Literal("read-only"), Type.Literal("agent"), Type.Literal("ci"), Type.Literal("admin")],
	{
		title: "ApiKeyPreset",
		description:
			"A named set of scopes. `read-only`: the `:read` scopes. `agent`: what a coding agent needs to make and drive its " +
			"own sandboxes, everything but `sandboxes:delete` and the account and host scopes. `ci`: `agent` plus " +
			"`sandboxes:delete`. `admin`: every scope but `hosts:admin`.",
	},
);

export const CreateApiKeyBody = Type.Object(
	{
		account: accountQuery,
		name: Type.String({ minLength: 1, maxLength: 100 }),
		scopes: Type.Optional(Type.Array(ApiKeyScope, { minItems: 1 })),
		preset: Type.Optional(ApiKeyPreset),
		sandboxIds: Type.Optional(Type.Array(Type.String())),
		expiresInDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650, description: "Absent: it never expires." })),
	},
	{
		title: "CreateApiKeyBody",
		description: "Give `scopes` or a `preset` (or both, which adds them). A key can't hold a scope its maker lacks.",
	},
);

export const IssuedApiKey = Type.Object(
	{ key: ApiKey, secret: Type.String({ description: "The key itself, `ksk_…`. Shown once: store it now." }) },
	{ title: "IssuedApiKey" },
);

/** The longest a personal access token may last, in days, and how long it lasts unless its maker says. */
export const PERSONAL_TOKEN_MAX_DAYS = 366;

export const PERSONAL_TOKEN_DEFAULT_DAYS = 90;

export const PersonalToken = Type.Object(
	{
		id: id("The token's ID, such as `pat_5n2p8r`."),
		name: Type.String(),
		prefix: Type.String({ description: "The secret's first characters, such as `kpt_5n2p`, to tell tokens apart." }),
		scopes: Type.Optional(
			Type.Array(ApiKeyScope, {
				description:
					"At most these, on top of the person's role in each account. Absent: whatever their role allows. Never " +
					"`hosts:admin`: a token doesn't act as a deployment super-admin.",
			}),
		),
		accounts: Type.Optional(
			Type.Array(Type.String(), {
				description: "Only these accounts. Absent: every account its person belongs to, ones they join later included.",
			}),
		),
		createdAt: Timestamp,
		expiresAt: Timestamp,
		lastUsedAt: Type.Optional(
			Type.Integer({ description: "When it last signed a call in, to within a minute. Absent until its first use." }),
		),
		revokedAt: Type.Optional(Timestamp),
	},
	{
		title: "PersonalToken",
		description: "A personal access token (`kpt_…`). Its secret is never stored or shown after it is made.",
	},
);

export const PersonalTokenList = Type.Object({ items: Type.Array(PersonalToken) }, { title: "PersonalTokenList" });

export const PersonalTokenPath = Type.Object({ tokenId: id("The token's ID.") }, { title: "PersonalTokenPath" });

export const CreatePersonalTokenBody = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 100 }),
		scopes: Type.Optional(Type.Array(ApiKeyScope, { minItems: 1 })),
		preset: Type.Optional(ApiKeyPreset),
		accounts: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "Absent: every account of yours." })),
		expiresInDays: Type.Optional(
			Type.Integer({ minimum: 1, maximum: PERSONAL_TOKEN_MAX_DAYS, description: "Default 90, at most 366." }),
		),
	},
	{
		title: "CreatePersonalTokenBody",
		description:
			"`scopes` or a `preset` (or both, which adds them) cap what it may do; with neither, it does whatever your role " +
			"allows. A token making a token can't make one that does more than it, in more accounts, or for longer.",
	},
);

export const IssuedPersonalToken = Type.Object(
	{
		token: PersonalToken,
		secret: Type.String({ description: "The token itself, `kpt_…`. Shown once: store it now." }),
	},
	{ title: "IssuedPersonalToken" },
);

export type ApiKeyScope = Static<typeof ApiKeyScope>;
export type ApiKeyPreset = Static<typeof ApiKeyPreset>;
export type ApiKey = Static<typeof ApiKey>;
export type PersonalToken = Static<typeof PersonalToken>;
export type CreatePersonalTokenBody = Static<typeof CreatePersonalTokenBody>;

/** Every scope, in the order the docs list them. */
export const API_KEY_SCOPES: readonly ApiKeyScope[] = [
	"sandboxes:read",
	"sandboxes:write",
	"sandboxes:delete",
	"exec",
	"files",
	"access",
	"snapshots:read",
	"snapshots:write",
	"account:read",
	"account:admin",
	"hosts:admin",
];

/** The scopes each preset stands for. */
export const API_KEY_PRESETS: { readonly [preset in ApiKeyPreset]: readonly ApiKeyScope[] } = {
	"read-only": ["sandboxes:read", "snapshots:read", "account:read"],
	agent: [
		"sandboxes:read",
		"sandboxes:write",
		"exec",
		"files",
		"access",
		"snapshots:read",
		"snapshots:write",
		"account:read",
	],
	ci: [
		"sandboxes:read",
		"sandboxes:write",
		"sandboxes:delete",
		"exec",
		"files",
		"access",
		"snapshots:read",
		"snapshots:write",
		"account:read",
	],
	admin: API_KEY_SCOPES.filter((scope) => scope !== "hosts:admin"),
};
