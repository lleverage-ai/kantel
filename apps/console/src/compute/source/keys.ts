// API keys, and a person's own access tokens.

import type { ApiKey, PersonalToken as ApiPersonalToken } from "@kantel/api/sdk";
import type { ApiKeysSource, PersonalTokensSource, PersonalToken as UiPersonalToken } from "@kantel/ui";
import { actorName, type Context } from "./shared.ts";

type UiApiKey = Awaited<ReturnType<ApiKeysSource["list"]>>[number];

function apiKeyOf(key: ApiKey): UiApiKey {
	return {
		id: key.id,
		name: key.name,
		prefix: key.prefix,
		accountId: key.accountId,
		scopes: key.scopes,
		createdAt: key.createdAt,
		createdBy: actorName(key.createdBy),
		...(key.lastUsedAt === undefined ? {} : { lastUsedAt: key.lastUsedAt }),
		...(key.expiresAt === undefined ? {} : { expiresAt: key.expiresAt }),
		...(key.revokedAt === undefined ? {} : { revokedAt: key.revokedAt }),
	};
}

export function keysSource({ api }: Context): ApiKeysSource {
	return {
		list: async (accountId) => (await api.listApiKeys({ account: accountId })).items.map(apiKeyOf),
		create: async (input) => {
			const issued = await api.createApiKey({
				account: input.accountId,
				name: input.name,
				scopes: input.scopes,
				...(input.expiresInDays === undefined ? {} : { expiresInDays: input.expiresInDays }),
			});
			return { key: apiKeyOf(issued.key), secret: issued.secret };
		},
		revoke: async (id) => apiKeyOf(await api.revokeApiKey(id)),
	};
}

const personalTokenOf = (token: ApiPersonalToken): UiPersonalToken => ({
	id: token.id,
	name: token.name,
	prefix: token.prefix,
	...(token.scopes === undefined ? {} : { scopes: token.scopes }),
	...(token.accounts === undefined ? {} : { accounts: token.accounts }),
	createdAt: token.createdAt,
	expiresAt: token.expiresAt,
	...(token.lastUsedAt === undefined ? {} : { lastUsedAt: token.lastUsedAt }),
	...(token.revokedAt === undefined ? {} : { revokedAt: token.revokedAt }),
});

export function personalTokensSource({ api }: Context): PersonalTokensSource {
	return {
		list: async () => (await api.listPersonalTokens()).items.map(personalTokenOf),
		create: async (input) => {
			const issued = await api.createPersonalToken({
				name: input.name,
				...(input.scopes === undefined ? {} : { scopes: [...input.scopes] }),
				...(input.accounts === undefined ? {} : { accounts: [...input.accounts] }),
				expiresInDays: input.expiresInDays,
			});
			return { token: personalTokenOf(issued.token), secret: issued.secret };
		},
		revoke: async (id) => personalTokenOf(await api.revokePersonalToken(id)),
	};
}
