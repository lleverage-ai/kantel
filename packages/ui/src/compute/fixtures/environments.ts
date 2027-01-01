// Environments (variables, files, repositories and egress grants), and the ones each sandbox has.

import { DAY, HOUR } from "../../primitives/format.ts";
import type { DestinationBinding, Environment } from "../compute-model.ts";
import { LLEVERAGE } from "./accounts.ts";
import { FIXTURE_NOW } from "./time.ts";

const GITHUB: DestinationBinding = { host: "api.github.com", pathPrefixes: [], methods: [] };

/** The organisation's environments: one for backend work, one for evals, and one for GitHub that goes with others. */
export const ENVIRONMENTS: readonly Environment[] = [
	{
		id: "env_backend",
		accountId: LLEVERAGE.id,
		name: "backend-dev",
		description: "The API and its workers, with GitHub, npm and OpenAI.",
		variables: [
			{ name: "NODE_ENV", protected: false, value: "development", bindings: [], updatedAt: FIXTURE_NOW - 6 * DAY },
			{
				name: "DATABASE_URL",
				protected: false,
				value: "postgres://app:app@localhost:5432/app",
				bindings: [],
				updatedAt: FIXTURE_NOW - 6 * DAY,
			},
			{
				name: "GH_TOKEN",
				protected: true,
				bindings: [GITHUB, { host: "github.com", pathPrefixes: ["/lleverage-ai/"], methods: [] }],
				updatedAt: FIXTURE_NOW - 2 * HOUR,
			},
			{
				name: "NPM_TOKEN",
				protected: true,
				bindings: [{ host: "registry.npmjs.org", pathPrefixes: [], methods: ["GET", "PUT"] }],
				updatedAt: FIXTURE_NOW - 3 * DAY,
			},
			{
				name: "OPENAI_API_KEY",
				protected: true,
				bindings: [{ host: "api.openai.com", pathPrefixes: ["/v1/"], methods: ["POST", "GET"] }],
				updatedAt: FIXTURE_NOW - 5 * DAY,
			},
		],
		files: [
			{ path: "/home/user/.npmrc", mode: 0o600, sizeBytes: 112, updatedAt: FIXTURE_NOW - 3 * DAY },
			{ path: "/home/user/.config/app/dev.env", mode: 0o600, sizeBytes: 486, updatedAt: FIXTURE_NOW - 6 * DAY },
		],
		repos: [
			{ url: "https://github.com/lleverage-ai/kantel", ref: "main" },
			{ url: "https://github.com/lleverage-ai/agent-sdk", path: "/home/user/src/agent-sdk" },
		],
		grants: [
			{ id: "grt_gh", action: "allow", host: "api.github.com", methods: [], paths: [] },
			{ id: "grt_gh_delete", action: "deny", host: "api.github.com", methods: ["DELETE"], paths: ["/repos/*"] },
			{ id: "grt_npm", action: "allow", host: "registry.npmjs.org", methods: [], paths: [] },
			{ id: "grt_tracker", action: "deny", host: "*.example-tracker.io", methods: [], paths: [] },
		],
		sandboxCount: 2,
		createdAt: FIXTURE_NOW - 6 * DAY,
		updatedAt: FIXTURE_NOW - 2 * HOUR,
	},
	{
		id: "env_evals",
		accountId: LLEVERAGE.id,
		name: "evals",
		description: "The nightly eval runners.",
		variables: [
			{ name: "EVAL_SUITE", protected: false, value: "nightly", bindings: [], updatedAt: FIXTURE_NOW - 2 * DAY },
			{
				name: "ANTHROPIC_API_KEY",
				protected: true,
				bindings: [{ host: "api.anthropic.com", pathPrefixes: ["/v1/messages"], methods: ["POST"] }],
				updatedAt: FIXTURE_NOW - 2 * DAY,
			},
		],
		files: [],
		repos: [{ url: "https://github.com/lleverage-ai/evals" }],
		grants: [{ id: "grt_anthropic", action: "allow", host: "api.anthropic.com", methods: [], paths: [] }],
		sandboxCount: 1,
		createdAt: FIXTURE_NOW - 2 * DAY,
		updatedAt: FIXTURE_NOW - 2 * DAY,
	},
	{
		id: "env_github",
		accountId: LLEVERAGE.id,
		name: "lleverage-github",
		description: "A GitHub token for the lleverage-ai organisation, to put after any environment that needs one.",
		variables: [
			{
				name: "GH_TOKEN",
				protected: true,
				bindings: [GITHUB, { host: "github.com", pathPrefixes: ["/lleverage-ai/"], methods: [] }],
				updatedAt: FIXTURE_NOW - DAY,
			},
			{ name: "GIT_AUTHOR_NAME", protected: false, value: "Kantel", bindings: [], updatedAt: FIXTURE_NOW - DAY },
		],
		files: [{ path: "/home/user/.config/gh/hosts.yml", mode: 0o600, sizeBytes: 164, updatedAt: FIXTURE_NOW - DAY }],
		repos: [{ url: "https://github.com/lleverage-ai/kantel" }],
		grants: [{ id: "grt_gh_org", action: "allow", host: "github.com", methods: [], paths: ["/lleverage-ai/*"] }],
		sandboxCount: 2,
		createdAt: FIXTURE_NOW - 3 * DAY,
		updatedAt: FIXTURE_NOW - DAY,
	},
];
