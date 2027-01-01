// API keys, and the viewer's own access tokens.

import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { ApiKey, PersonalToken } from "../compute-model.ts";
import { LLEVERAGE } from "./accounts.ts";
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
		prefix: "kt_live_4f8a",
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
		prefix: "kt_live_91c2",
		accountId: LLEVERAGE.id,
		scopes: ["sandboxes:read", "sandboxes:write", "exec", "files", "access", "snapshots:read"],
		createdAt: FIXTURE_NOW - 3 * DAY,
		createdBy: "Tom Davies",
		lastUsedAt: FIXTURE_NOW - 40 * MINUTE,
	},
	{
		id: "key_grafana",
		name: "Usage dashboard",
		prefix: "kt_live_0b7d",
		accountId: LLEVERAGE.id,
		scopes: ["sandboxes:read", "snapshots:read", "account:read"],
		createdAt: FIXTURE_NOW - 60 * DAY,
		createdBy: "Bethan Price",
		lastUsedAt: FIXTURE_NOW - 2 * DAY,
	},
	{
		id: "key_old",
		name: "Old deploy key",
		prefix: "kt_live_77e0",
		accountId: LLEVERAGE.id,
		scopes: ["sandboxes:write"],
		createdAt: FIXTURE_NOW - 120 * DAY,
		createdBy: "Dean Smit",
		lastUsedAt: FIXTURE_NOW - 50 * DAY,
		revokedAt: FIXTURE_NOW - 30 * DAY,
	},
];
