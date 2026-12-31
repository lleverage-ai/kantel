/** GitHub Actions runners. */
import {
	CreateGithubRunnersBody,
	FinishGithubAppBody,
	GithubAppForm,
	GithubRunnerJobList,
	GithubRunnerKindPath,
	GithubRunners,
	GithubRunnersCheck,
	GithubRunnersList,
	GithubRunnersPath,
	GithubRunnersWithSecret,
	ListGithubRunnersQuery,
	PutGithubRunnerKindBody,
	StartGithubAppBody,
	UpdateGithubRunnerKindBody,
	UpdateGithubRunnersBody,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { changeErrors, describe, readErrors, scope } from "./common.ts";

const GITHUB_RUNNERS_OFF = "`not_supported` while GitHub runners are off (`KANTEL_GITHUB_RUNNERS=experimental`).";

export const listGithubRunners = defineRoute({
	operationId: "listGithubRunners",
	method: "GET",
	path: "/github-runners",
	tag: "github-runners",
	summary: "List GitHub runner integrations",
	description: describe(GITHUB_RUNNERS_OFF, scope("account:admin")),
	query: ListGithubRunnersQuery,
	answer: { status: 200, description: "The integrations.", schema: GithubRunnersList },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const createGithubRunners = defineRoute({
	operationId: "createGithubRunners",
	method: "POST",
	path: "/github-runners",
	tag: "github-runners",
	summary: "Connect a GitHub App for runners",
	description: describe(
		"From then on, each `workflow_job` the App's webhook sends whose `runs-on` labels a pool's label matches gets a",
		"runner: a microVM made from the pool's template on the account's hosts, deleted once its job ends. Answers the",
		"webhook's URL and secret (shown once) to give the App. Its runners act through an API key it makes, named for it;",
		"revoking that key stops them. Needs protected values (`KANTEL_SECRETS_KEY`), as the App's key is kept sealed.",
		GITHUB_RUNNERS_OFF,
		scope("account:admin"),
	),
	body: CreateGithubRunnersBody,
	idempotent: true,
	answer: { status: 201, description: "The integration and its webhook secret.", schema: GithubRunnersWithSecret },
	errors: ["invalid", "forbidden", "not_found", "not_supported"],
});

export const getGithubRunners = defineRoute({
	operationId: "getGithubRunners",
	method: "GET",
	path: "/github-runners/{githubRunnersId}",
	tag: "github-runners",
	summary: "Get a GitHub runner integration",
	description: describe("With each pool's queue and runners (`status`).", scope("account:admin")),
	params: GithubRunnersPath,
	answer: { status: 200, description: "The integration.", schema: GithubRunners },
	errors: [...readErrors, "not_supported"],
});

export const updateGithubRunners = defineRoute({
	operationId: "updateGithubRunners",
	method: "PATCH",
	path: "/github-runners/{githubRunnersId}",
	tag: "github-runners",
	summary: "Change a GitHub runner integration",
	description: describe(
		"Runners already made keep the pool they were made for; disabling it makes no more, and leaves its queue to wait.",
		scope("account:admin"),
	),
	params: GithubRunnersPath,
	body: UpdateGithubRunnersBody,
	answer: { status: 200, description: "The integration.", schema: GithubRunners },
	errors: [...changeErrors, "not_supported"],
});

export const deleteGithubRunners = defineRoute({
	operationId: "deleteGithubRunners",
	method: "DELETE",
	path: "/github-runners/{githubRunnersId}",
	tag: "github-runners",
	summary: "Disconnect a GitHub App",
	description: describe(
		"Deletes its runners' sandboxes, whatever they are running, and revokes its API key. Jobs still queued on GitHub",
		"wait there for another runner.",
		scope("account:admin"),
	),
	params: GithubRunnersPath,
	answer: { status: 204, description: "Deleted." },
	errors: [...readErrors, "not_supported"],
});

export const listGithubRunnerJobs = defineRoute({
	operationId: "listGithubRunnerJobs",
	method: "GET",
	path: "/github-runners/{githubRunnersId}/jobs",
	tag: "github-runners",
	summary: "List a GitHub runner integration's jobs",
	description: describe(
		"The jobs it knows of (those its webhook told it of, and those it found queued on GitHub when it compared queues), newest first, and why any still waits.",
		scope("account:admin"),
	),
	params: GithubRunnersPath,
	answer: { status: 200, description: "Its jobs.", schema: GithubRunnerJobList },
	errors: [...readErrors, "not_supported"],
});

export const startGithubApp = defineRoute({
	operationId: "startGithubApp",
	method: "POST",
	path: "/github-runners/app",
	tag: "github-runners",
	summary: "Start making a GitHub App for runners",
	description: describe(
		"Answers the form that makes the App on GitHub, with its webhook, permissions and events filled in (GitHub's App",
		"manifest flow). GitHub then sends the browser to the console's Runners page with a `code` and the `state`, for",
		"`finishGithubApp` within the hour. Nothing is kept until then.",
		GITHUB_RUNNERS_OFF,
		scope("account:admin"),
	),
	body: StartGithubAppBody,
	answer: { status: 200, description: "The form.", schema: GithubAppForm },
	errors: ["invalid", "forbidden", "not_found", "not_supported"],
});

export const finishGithubApp = defineRoute({
	operationId: "finishGithubApp",
	method: "POST",
	path: "/github-runners/app/finish",
	tag: "github-runners",
	summary: "Connect the GitHub App just made",
	description: describe(
		"Trades GitHub's `code` for the App's private key and webhook secret, which go from GitHub to Kantel, are kept",
		"sealed and are never answered. Only for the person who started it. The App still has to be installed",
		"(`checkGithubRunners` says where).",
		GITHUB_RUNNERS_OFF,
		scope("account:admin"),
	),
	body: FinishGithubAppBody,
	answer: { status: 201, description: "The integration.", schema: GithubRunners },
	errors: ["invalid", "forbidden", "not_found", "not_supported"],
});

export const checkGithubRunners = defineRoute({
	operationId: "checkGithubRunners",
	method: "GET",
	path: "/github-runners/{githubRunnersId}/check",
	tag: "github-runners",
	summary: "Check a GitHub runner integration with GitHub",
	description: describe(
		"Asks GitHub whether the App is installed, sends its webhooks here, may register runners and had its last webhook",
		"taken.",
		scope("account:admin"),
	),
	params: GithubRunnersPath,
	answer: { status: 200, description: "What GitHub says.", schema: GithubRunnersCheck },
	errors: [...readErrors, "not_supported"],
});

export const rotateGithubRunnersSecret = defineRoute({
	operationId: "rotateGithubRunnersSecret",
	method: "POST",
	path: "/github-runners/{githubRunnersId}/rotate",
	tag: "github-runners",
	summary: "Replace a GitHub runner integration's webhook secret",
	description: describe(
		"Answers a new webhook secret (shown once) to give the App. The old one is refused from now, so GitHub's webhooks",
		"are too until the App has the new one. Runners already made carry on.",
		scope("account:admin"),
	),
	params: GithubRunnersPath,
	idempotent: true,
	answer: { status: 200, description: "The integration and its new webhook secret.", schema: GithubRunnersWithSecret },
	errors: [...readErrors, "not_supported"],
});

export const putGithubRunnerKind = defineRoute({
	operationId: "putGithubRunnerKind",
	method: "PUT",
	path: "/github-runners/{githubRunnersId}/kinds/{label}",
	tag: "github-runners",
	summary: "Add or change one runner kind",
	description: describe(
		"Sets the kind with this `runs-on` label, whole, and leaves the integration's others as they are. Runners already",
		"made finish as they were made.",
		scope("account:admin"),
	),
	params: GithubRunnerKindPath,
	body: PutGithubRunnerKindBody,
	answer: { status: 200, description: "The integration.", schema: GithubRunners },
	errors: [...changeErrors, "not_supported"],
});

export const updateGithubRunnerKind = defineRoute({
	operationId: "updateGithubRunnerKind",
	method: "PATCH",
	path: "/github-runners/{githubRunnersId}/kinds/{label}",
	tag: "github-runners",
	summary: "Change some of a runner kind's settings",
	description: describe(
		"Changes the settings it names and leaves the kind's others as they are, whoever set them; `null` removes one.",
		"Runners already made finish as they were made.",
		scope("account:admin"),
	),
	params: GithubRunnerKindPath,
	body: UpdateGithubRunnerKindBody,
	answer: { status: 200, description: "The integration.", schema: GithubRunners },
	errors: [...changeErrors, "not_supported"],
});

export const deleteGithubRunnerKind = defineRoute({
	operationId: "deleteGithubRunnerKind",
	method: "DELETE",
	path: "/github-runners/{githubRunnersId}/kinds/{label}",
	tag: "github-runners",
	summary: "Remove one runner kind",
	description: describe("Its runners finish the jobs they have; its queued jobs get none.", scope("account:admin")),
	params: GithubRunnerKindPath,
	answer: { status: 204, description: "Removed." },
	errors: [...readErrors, "not_supported"],
});

export const githubRunnerRoutes = {
	listGithubRunners,
	createGithubRunners,
	startGithubApp,
	finishGithubApp,
	getGithubRunners,
	updateGithubRunners,
	deleteGithubRunners,
	listGithubRunnerJobs,
	checkGithubRunners,
	rotateGithubRunnersSecret,
	putGithubRunnerKind,
	updateGithubRunnerKind,
	deleteGithubRunnerKind,
} as const;
