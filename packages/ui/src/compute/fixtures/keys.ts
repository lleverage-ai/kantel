// API keys, and the viewer's own access tokens.

import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { ApiKey, ApiKeysSource, ApiScope, PersonalToken, PersonalTokensSource } from "../compute-model.ts";
import { LLEVERAGE, VIEWER } from "./accounts.ts";
import { fakeSecret, nextId } from "./ids.ts";
import { type FixtureState, find } from "./state.ts";
import { FIXTURE_NOW } from "./time.ts";

/** Tom's personal access tokens: his laptop's, signed in with kantel login, and a deploy script's in one account. */
export const PERSONAL_TOKENS: readonly PersonalToken[] = [
	{
		id: "pat_laptop",
		name: "kantel on toms-laptop",
		prefix: "kpt_7Qd2",
		createdAt: FIXTURE_NOW - 12 * DAY,
		expiresAt: FIXTURE_NOW + 78 * DAY,
		lastUsedAt: FIXTURE_NOW - 4 * MINUTE,
	},
	{
		id: "pat_deploy",
		name: "Deploy script",
		prefix: "kpt_Lm9x",
		scopes: [
			"sandboxes:read",
			"sandboxes:write",
			"exec",
			"files",
			"access",
			"snapshots:read",
			"snapshots:write",
			"account:read",
		],
		accounts: ["org_lleverage"],
		createdAt: FIXTURE_NOW - 40 * DAY,
		expiresAt: FIXTURE_NOW + 2 * DAY,
		lastUsedAt: FIXTURE_NOW - 6 * HOUR,
	},
	{
		id: "pat_old",
		name: "kantel on build-02",
		prefix: "kpt_Rr3a",
		createdAt: FIXTURE_NOW - 120 * DAY,
		expiresAt: FIXTURE_NOW - 30 * DAY,
		lastUsedAt: FIXTURE_NOW - 31 * DAY,
	},
];

export const KEYS: readonly ApiKey[] = [
	{
		id: "key_ci",
		name: "GitHub Actions",
		prefix: "ksk_4f8a",
		accountId: LLEVERAGE.id,
		scopes: [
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
		createdAt: FIXTURE_NOW - 20 * DAY,
		createdBy: "Alex Kemp",
		lastUsedAt: FIXTURE_NOW - 4 * MINUTE,
		expiresAt: FIXTURE_NOW + 70 * DAY,
	},
	{
		id: "key_claude",
		name: "Claude Code on Tom's laptop",
		prefix: "ksk_91c2",
		accountId: LLEVERAGE.id,
		scopes: ["sandboxes:read", "sandboxes:write", "exec", "files", "access", "snapshots:read"],
		createdAt: FIXTURE_NOW - 3 * DAY,
		createdBy: "Tom Davies",
		lastUsedAt: FIXTURE_NOW - 40 * MINUTE,
	},
	{
		id: "key_grafana",
		name: "Usage dashboard",
		prefix: "ksk_0b7d",
		accountId: LLEVERAGE.id,
		scopes: ["sandboxes:read", "snapshots:read", "account:read"],
		createdAt: FIXTURE_NOW - 60 * DAY,
		createdBy: "Bethan Price",
		lastUsedAt: FIXTURE_NOW - 2 * DAY,
	},
	{
		id: "key_old",
		name: "Old deploy key",
		prefix: "ksk_77e0",
		accountId: LLEVERAGE.id,
		scopes: ["sandboxes:write"],
		createdAt: FIXTURE_NOW - 120 * DAY,
		createdBy: "Dean Smit",
		lastUsedAt: FIXTURE_NOW - 50 * DAY,
		revokedAt: FIXTURE_NOW - 30 * DAY,
	},
];

export function createPersonalTokenFixtures({ options, gate, now, moved }: FixtureState): PersonalTokensSource {
	const personalTokens = new Map<string, PersonalToken>(
		(options.empty === true ? [] : PERSONAL_TOKENS).map((token) => [
			token.id,
			moved(token, ["createdAt", "lastUsedAt", "expiresAt", "revokedAt"]),
		]),
	);
	return {
		list: () => gate(() => [...personalTokens.values()].sort((a, b) => b.createdAt - a.createdAt)),
		create: (input) =>
			gate(() => {
				const secret = fakeSecret("kpt_");
				const token: PersonalToken = {
					id: nextId("pat"),
					name: input.name,
					prefix: secret.slice(0, 8),
					...(input.scopes === undefined ? {} : { scopes: input.scopes }),
					...(input.accounts === undefined ? {} : { accounts: input.accounts }),
					createdAt: now(),
					expiresAt: now() + input.expiresInDays * DAY,
				};
				personalTokens.set(token.id, token);
				return { token, secret };
			}),
		revoke: (id) =>
			gate(() => {
				const revoked = { ...find(personalTokens, id, "personal token"), revokedAt: now() };
				personalTokens.set(id, revoked);
				return revoked;
			}),
	};
}

export function createKeyFixtures({ options, gate, now, moved }: FixtureState): ApiKeysSource {
	const keys = new Map<string, ApiKey>(
		(options.empty === true ? [] : KEYS).map((key) => [
			key.id,
			moved(key, ["createdAt", "lastUsedAt", "expiresAt", "revokedAt"]),
		]),
	);
	return {
		list: (accountId) =>
			gate(() =>
				[...keys.values()].filter((key) => key.accountId === accountId).sort((a, b) => b.createdAt - a.createdAt),
			),
		create: (input) =>
			gate(() => {
				const secret = fakeSecret("ksk_");
				const key: ApiKey = {
					id: nextId("key"),
					name: input.name,
					prefix: secret.slice(0, 8),
					accountId: input.accountId,
					scopes: [...input.scopes] as ApiScope[],
					createdAt: now(),
					createdBy: VIEWER.name,
					...(input.expiresInDays === undefined ? {} : { expiresAt: now() + input.expiresInDays * DAY }),
				};
				keys.set(key.id, key);
				return { key, secret };
			}),
		revoke: (id) =>
			gate(() => {
				const key = { ...find(keys, id, "key"), revokedAt: now() };
				keys.set(id, key);
				return key;
			}),
	};
}
