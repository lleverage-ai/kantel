/** API keys, and personal access tokens: the caller's own, made in the console or by `kantel login`. */
import {
	AccountScopedQuery,
	ApiKey,
	ApiKeyList,
	ApiKeyPath,
	CreateApiKeyBody,
	CreatePersonalTokenBody,
	IssuedApiKey,
	IssuedPersonalToken,
	PersonalToken,
	PersonalTokenList,
	PersonalTokenPath,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { changeErrors, describe, readErrors, scope } from "./common.ts";

export const listApiKeys = defineRoute({
	operationId: "listApiKeys",
	method: "GET",
	path: "/api-keys",
	tag: "api-keys",
	summary: "List API keys",
	description: describe("The account's keys, revoked ones included.", scope("account:read")),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The keys.", schema: ApiKeyList },
	errors: ["invalid", "forbidden"],
});

export const createApiKey = defineRoute({
	operationId: "createApiKey",
	method: "POST",
	path: "/api-keys",
	tag: "api-keys",
	summary: "Create an API key",
	description: describe(
		"Makes a scoped key in the account. Its secret is answered once. A key can only make keys with scopes it holds",
		"itself.",
		scope("account:admin"),
	),
	body: CreateApiKeyBody,
	idempotent: true,
	answer: { status: 201, description: "The key and its secret.", schema: IssuedApiKey },
	errors: ["invalid", "forbidden"],
});

export const getApiKey = defineRoute({
	operationId: "getApiKey",
	method: "GET",
	path: "/api-keys/{apiKeyId}",
	tag: "api-keys",
	summary: "Get an API key",
	description: describe(scope("account:read")),
	params: ApiKeyPath,
	answer: { status: 200, description: "The key.", schema: ApiKey },
	errors: readErrors,
});

export const rotateApiKey = defineRoute({
	operationId: "rotateApiKey",
	method: "POST",
	path: "/api-keys/{apiKeyId}/rotate",
	tag: "api-keys",
	summary: "Rotate an API key",
	description: describe("Replaces its secret; the old one stops working at once.", scope("account:admin")),
	params: ApiKeyPath,
	idempotent: true,
	answer: { status: 200, description: "The key and its new secret.", schema: IssuedApiKey },
	errors: changeErrors,
});

export const revokeApiKey = defineRoute({
	operationId: "revokeApiKey",
	method: "DELETE",
	path: "/api-keys/{apiKeyId}",
	tag: "api-keys",
	summary: "Revoke an API key",
	description: describe("It stops working at once.", scope("account:admin")),
	params: ApiKeyPath,
	answer: { status: 200, description: "The key, revoked.", schema: ApiKey },
	errors: readErrors,
});

export const apiKeyRoutes = { listApiKeys, createApiKey, getApiKey, rotateApiKey, revokeApiKey } as const;

export const listPersonalTokens = defineRoute({
	operationId: "listPersonalTokens",
	method: "GET",
	path: "/personal-tokens",
	tag: "api-keys",
	summary: "List your personal access tokens",
	description: describe(
		"The caller's own personal access tokens, newest first, revoked and expired ones included. A person or a personal",
		"token; not an API key.",
	),
	answer: { status: 200, description: "The tokens.", schema: PersonalTokenList },
	errors: ["forbidden"],
});

export const createPersonalToken = defineRoute({
	operationId: "createPersonalToken",
	method: "POST",
	path: "/personal-tokens",
	tag: "api-keys",
	summary: "Create a personal access token",
	description: describe(
		"Makes a token that acts as the caller, in every account they belong to or the ones `accounts` names, with their",
		"role there, capped by its scopes. Its secret is answered once. It lasts 90 days unless `expiresInDays` says, at",
		"most 366. A person, or a personal token making one that does no more than it, in no more accounts, for no",
		"longer; not an API key.",
	),
	body: CreatePersonalTokenBody,
	idempotent: true,
	answer: { status: 201, description: "The token and its secret.", schema: IssuedPersonalToken },
	errors: ["invalid", "forbidden"],
});

export const revokePersonalToken = defineRoute({
	operationId: "revokePersonalToken",
	method: "DELETE",
	path: "/personal-tokens/{tokenId}",
	tag: "api-keys",
	summary: "Revoke a personal access token",
	description: describe(
		"It stops working at once, and so does access given with it (tunnels, exposed ports). Your own tokens only; a",
		"token may revoke itself, as `kantel logout` does.",
	),
	params: PersonalTokenPath,
	answer: { status: 200, description: "The token, revoked.", schema: PersonalToken },
	errors: readErrors,
});

export const personalTokenRoutes = { listPersonalTokens, createPersonalToken, revokePersonalToken } as const;
