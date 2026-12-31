/**
 * GitHub Actions runners: a GitHub App's `workflow_job` webhooks make an ephemeral microVM per job on the account's
 * hosts.
 */
import Type, { type Static, type TSchema } from "typebox";
import { Timestamp } from "../schema.ts";
import { accountQuery, id } from "./common.ts";

const RunnerLabel = Type.String({
	pattern: "^[a-z0-9][a-z0-9._-]{0,62}$",
	description: "The `runs-on` label that picks this pool, such as `kantel-8vcpu`. Lower case.",
});

/** What a runner kind is, and the runner pool it was called before kinds lived in pools: `GithubRunnerPool`'s fields. */
const runnerKindFields = {
	label: RunnerLabel,
	template: Type.String({
		minLength: 1,
		description:
			"The template each runner's microVM is made from, an ID or name in the account. Its image must have the GitHub " +
			"Actions runner at `runnerCommand`'s path.",
	}),
	resources: Type.Object(
		{
			vcpus: Type.Integer({ minimum: 1, maximum: 32 }),
			memoryMb: Type.Integer({ minimum: 512 }),
			diskGb: Type.Optional(Type.Integer({ minimum: 1, maximum: 4096 })),
		},
		{
			title: "GithubRunnerResources",
			description:
				"A microVM's shape, held to what a create takes (`SandboxShapeInput`): memory in its steps and per-vCPU range.",
		},
	),
	hostLabels: Type.Optional(
		Type.Record(Type.String(), Type.String(), {
			description:
				"Run only on hosts with each of these labels, among the hosts of the pool the kind is in. A new kind goes in " +
				"the pool whose hosts they select.",
		}),
	),
	environments: Type.Optional(
		Type.Array(Type.String(), {
			maxItems: 10,
			description:
				"Environments each runner starts with, IDs or names in the account, such as one holding a cache token.",
		}),
	),
	maxRunners: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 500,
			description: "The most runners the pool has at once, starting or running. Default 20.",
		}),
	),
	timeoutMinutes: Type.Optional(
		Type.Integer({
			minimum: 5,
			maximum: 4320,
			description:
				"How long a runner may live, start to finish, before it is deleted whatever it is doing. Default 360.",
		}),
	),
	stickyDisks: Type.Optional(
		Type.Array(
			Type.Object(
				{
					disk: Type.String({ minLength: 1, description: "A sticky disk of the account, by ID or name." }),
					path: Type.String({ pattern: "^/[^\\0]*$", maxLength: 255, description: "Where each runner mounts it." }),
					commit: Type.Optional(
						Type.Object(
							{
								branches: Type.Array(Type.String({ minLength: 1, maxLength: 255 }), {
									minItems: 1,
									maxItems: 20,
									description:
										"Branches whose successful scheduled jobs commit the runner's copy: the repository's default branch, such as `main`.",
								}),
								beforeCommit: Type.Optional(
									Type.String({
										maxLength: 4096,
										description:
											"A shell command run as root in the runner before its copy is committed, such as one that prunes the cache " +
											"and stops Docker. A commit is skipped when it fails.",
									}),
								),
							},
							{
								title: "GithubRunnerStickyCommit",
								description:
									"When a runner's copy becomes the disk's next version: after a job that succeeded on that runner, on a run " +
									"GitHub says is a scheduled run of one of `branches` in the job's own repository. Push and manual runs don't " +
									"commit for now: GitHub gives a tag's run the tag's name as its branch, and says nothing that tells them apart. " +
									"Pull requests never commit.",
							},
						),
					),
				},
				{ title: "GithubRunnerStickyDisk" },
			),
			{ maxItems: 2, description: "Sticky disks each runner gets a copy of (`KANTEL_STICKY_DISKS`)." },
		),
	),
	runnerCommand: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 4096,
			description:
				"The shell command that starts the runner, run as the sandbox's default user (`user`, not root) with the " +
				"just-in-time configuration in `KANTEL_RUNNER_JITCONFIG` and the egress proxy's variables. Default `sudo -n " +
				"--preserve-env=HTTP_PROXY,HTTPS_PROXY,NO_PROXY,http_proxy,https_proxy,no_proxy,NODE_USE_ENV_PROXY " +
				"runuser -u runner -- " +
				'/home/runner/actions-runner/run.sh --jitconfig "$KANTEL_RUNNER_JITCONFIG"`.',
		}),
	),
	repositories: Type.Optional(
		Type.Array(Type.String({ pattern: "^[^/\\s]+/[^/\\s]+$" }), {
			maxItems: 500,
			description:
				"Only jobs of these repositories (`owner/name`) get this pool's runners; a job of any other that asks for its " +
				"label is `ignored`. Absent: any the integration serves. It keeps one repository's jobs off another's runners " +
				"only with `scope: repository`: a runner registered on the organization may take any job with its labels.",
		}),
	),
};

export const GithubRunnerPool = Type.Object(runnerKindFields, {
	title: "GithubRunnerPool",
	description:
		"Runners of one shape, picked by a `runs-on` label: a runner kind, as the integration's `pools` read and write it " +
		"until callers move to the pools' `runners`. A kind written here stays in the pool it is in; a new one goes in the " +
		"pool its sticky disks are in, else the one pool whose hosts `hostLabels` select, else the account's default pool.",
});

export const GithubRunnerKind = Type.Object(
	{
		integration: id("The GitHub runner integration whose App registers its runners, such as `ghr_3m4n5b`."),
		...runnerKindFields,
		hostLabels: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description: "Of the pool's hosts, run only on those with each of these labels.",
			}),
		),
	},
	{
		title: "GithubRunnerKind",
		description:
			"Runners of one shape in a pool, picked by a `runs-on` label: made only on the pool's hosts, with sticky disks of " +
			"the pool. An integration's labels are unique across its pools.",
	},
);

export const GithubRunnersScope = Type.Union([Type.Literal("organization"), Type.Literal("repository")], {
	description:
		"Where runners are registered: on the GitHub organization (in `runnerGroupId`'s group), or on each job's repository.",
});

export const GithubRunnerJobState = Type.Union(
	[Type.Literal("queued"), Type.Literal("in_progress"), Type.Literal("completed"), Type.Literal("ignored")],
	{
		description:
			"`queued` until a runner takes it, `in_progress` while one runs it, then `completed`. `ignored`: no pool's label " +
			"matches it, or its repository isn't one the integration, or the pool its label picks, runs jobs for.",
	},
);

export const GithubRunnerJob = Type.Object(
	{
		id: id("GitHub's ID for the job."),
		runId: Type.Integer(),
		repository: Type.String(),
		name: Type.String(),
		labels: Type.Array(Type.String()),
		pool: Type.Optional(Type.String({ description: "The pool whose label it matched." })),
		state: GithubRunnerJobState,
		conclusion: Type.Optional(Type.String()),
		sandboxId: Type.Optional(Type.String({ description: "The runner's sandbox that took it." })),
		queuedAt: Timestamp,
		startedAt: Type.Optional(Timestamp),
		completedAt: Type.Optional(Timestamp),
		reason: Type.Optional(Type.String({ description: "Why it is ignored, or why it still waits." })),
	},
	{ title: "GithubRunnerJob" },
);

export const GithubRunners = Type.Object(
	{
		id: id("The runner integration's ID, such as `ghr_3m4n5b`."),
		accountId: Type.String(),
		name: Type.String(),
		appId: Type.Integer({ description: "The GitHub App's ID." }),
		owner: Type.String({
			description: "The GitHub organization (or user) the App is installed on, such as `octo-org`.",
		}),
		scope: GithubRunnersScope,
		runnerGroupId: Type.Optional(Type.Integer({ description: "The organization's runner group the runners join." })),
		repositories: Type.Optional(
			Type.Array(Type.String(), {
				description: "Only jobs of these repositories (`owner/name`) get runners. Absent: any the App is installed on.",
			}),
		),
		pools: Type.Array(GithubRunnerPool),
		enabled: Type.Boolean(),
		webhookUrl: Type.String({
			description:
				"Where the GitHub App sends its webhooks: subscribe it to `workflow_job`, with the webhook secret this answered.",
		}),
		installationId: Type.Optional(
			Type.Integer({ description: "The App's installation, as the first webhook from it named it." }),
		),
		lastWebhookAt: Type.Optional({
			...Timestamp,
			description: "When a webhook with the right signature last came, to the minute.",
		}),
		lastError: Type.Optional(
			Type.Object(
				{ at: Timestamp, message: Type.String() },
				{ title: "GithubRunnersError", description: "The last failure talking to GitHub or making a runner." },
			),
		),
		status: Type.Optional(
			Type.Array(
				Type.Object(
					{
						label: Type.String(),
						poolId: Type.Optional(Type.String({ description: "The pool whose hosts its runners are made on." })),
						queued: Type.Integer({ description: "Jobs waiting for a runner." }),
						starting: Type.Integer({ description: "Runners being made or booting." }),
						idle: Type.Integer({ description: "Runners up and waiting for GitHub to give them a job." }),
						busy: Type.Integer({ description: "Runners running a job." }),
						waitingSince: Type.Optional(Timestamp),
						waitingFor: Type.Optional(
							Type.String({ description: "Why the oldest queued job has no runner yet, when it has waited." }),
						),
					},
					{ title: "GithubRunnerPoolStatus" },
				),
				{ description: "Each pool's queue and runners, on a get or when `status=true`." },
			),
		),
		jobs: Type.Optional(
			Type.Array(GithubRunnerJob, {
				description:
					"Every waiting and running job, plus the newest 20 ended jobs, newest first; present when `jobs=true`.",
			}),
		),
		createdAt: Timestamp,
		updatedAt: Timestamp,
	},
	{
		title: "GithubRunners",
		description:
			"A GitHub App whose `workflow_job` webhooks Kantel answers with ephemeral runners: one microVM per job, made from " +
			"a pool's template on the account's hosts, given a just-in-time runner configuration, and deleted once the job " +
			"ends. Jobs that find no room wait in a queue until there is.",
	},
);

export const ListGithubRunnersQuery = Type.Object(
	{
		account: accountQuery,
		status: Type.Optional(Type.Boolean({ description: "Include each pool's queue and runners (`status`)." })),
		jobs: Type.Optional(Type.Boolean({ description: "Include each integration's shown jobs (`jobs`)." })),
	},
	{ title: "ListGithubRunnersQuery" },
);

export const GithubRunnersList = Type.Object({ items: Type.Array(GithubRunners) }, { title: "GithubRunnersList" });

export const GithubRunnersPath = Type.Object(
	{ githubRunnersId: id("The runner integration's ID.") },
	{ title: "GithubRunnersPath" },
);

export const CreateGithubRunnersBody = Type.Object(
	{
		account: accountQuery,
		name: Type.String({ minLength: 1, maxLength: 100 }),
		appId: Type.Integer({ minimum: 1 }),
		privateKey: Type.String({
			minLength: 64,
			maxLength: 16_384,
			description: "The GitHub App's private key, as GitHub gives it (PEM). Kept sealed; never answered.",
		}),
		owner: Type.String({ minLength: 1, maxLength: 100 }),
		scope: Type.Optional(GithubRunnersScope),
		runnerGroupId: Type.Optional(Type.Integer({ minimum: 1 })),
		repositories: Type.Optional(Type.Array(Type.String({ pattern: "^[^/\\s]+/[^/\\s]+$" }), { maxItems: 500 })),
		pools: Type.Optional(
			Type.Array(GithubRunnerPool, {
				minItems: 1,
				maxItems: 20,
				description: "Its runner kinds, as runner pools. Absent: none yet, for a pool's `runners` to name it.",
			}),
		),
	},
	{ title: "CreateGithubRunnersBody" },
);

export const UpdateGithubRunnersBody = Type.Object(
	{
		name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
		appId: Type.Optional(Type.Integer({ minimum: 1 })),
		privateKey: Type.Optional(Type.String({ minLength: 64, maxLength: 16_384 })),
		owner: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
		scope: Type.Optional(GithubRunnersScope),
		runnerGroupId: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
		repositories: Type.Optional(
			Type.Union([Type.Array(Type.String({ pattern: "^[^/\\s]+/[^/\\s]+$" }), { maxItems: 500 }), Type.Null()]),
		),
		pools: Type.Optional(
			Type.Array(GithubRunnerPool, {
				maxItems: 20,
				description:
					"Its runner kinds, as runner pools, in place of those it has, in whichever pools they are. Empty: none.",
			}),
		),
		enabled: Type.Optional(Type.Boolean()),
	},
	{ title: "UpdateGithubRunnersBody" },
);

export const GithubRunnersWithSecret = Type.Object(
	{
		githubRunners: GithubRunners,
		webhookSecret: Type.String({ description: "The secret to give the GitHub App's webhook. Shown once." }),
	},
	{ title: "GithubRunnersWithSecret" },
);

export const GithubRunnersCheck = Type.Object(
	{
		problems: Type.Array(Type.String(), {
			description: "What keeps jobs from getting runners as GitHub has it, each a sentence. Empty: nothing found.",
		}),
		secretProblem: Type.Optional(
			Type.String({
				description: "The one of `problems` that a new webhook secret puts right (`rotateGithubRunnersSecret`).",
			}),
		),
		installUrl: Type.Optional(
			Type.String({ description: "Where to install the App: it isn't on `owner` yet, so nothing runs." }),
		),
		runnerGroups: Type.Optional(
			Type.Array(
				Type.Object(
					{
						id: Type.Integer(),
						name: Type.String(),
						publicRepositories: Type.Boolean({ description: "Whether public repositories may use it." }),
					},
					{ title: "GithubRunnerGroup" },
				),
				{ description: "The organization's runner groups, once the App is installed there." },
			),
		),
	},
	{ title: "GithubRunnersCheck" },
);

const { label: _label, ...runnerKindSettings } = runnerKindFields;

export const PutGithubRunnerKindBody = Type.Object(
	{
		pool: Type.Optional(
			Type.String({
				description:
					"The account's pool to make its runners on, by ID or name. Absent: the pool it is in; for a new kind, the " +
					"pool its sticky disks are in, else the one pool whose hosts `hostLabels` select, else the default pool.",
			}),
		),
		...runnerKindSettings,
	},
	{ title: "PutGithubRunnerKindBody" },
);

/** A setting a change may also remove, with `null`. */
const removable = <Field extends TSchema>(field: Field) => Type.Optional(Type.Union([field, Type.Null()]));

const { template, resources, ...optionalKindSettings } = runnerKindSettings;

export const UpdateGithubRunnerKindBody = Type.Object(
	{
		pool: Type.Optional(
			Type.String({
				description: "The account's pool to move it to, by ID or name. Absent: it stays in the pool it is in.",
			}),
		),
		template: Type.Optional(template),
		resources: Type.Optional(resources),
		hostLabels: removable(optionalKindSettings.hostLabels),
		environments: removable(optionalKindSettings.environments),
		maxRunners: removable(optionalKindSettings.maxRunners),
		timeoutMinutes: removable(optionalKindSettings.timeoutMinutes),
		stickyDisks: removable(optionalKindSettings.stickyDisks),
		runnerCommand: removable(optionalKindSettings.runnerCommand),
		repositories: removable(optionalKindSettings.repositories),
	},
	{ title: "UpdateGithubRunnerKindBody" },
);

export const GithubRunnerKindPath = Type.Object(
	{ githubRunnersId: id("The runner integration's ID."), label: RunnerLabel },
	{ title: "GithubRunnerKindPath" },
);

export const StartGithubAppBody = Type.Object(
	{
		account: accountQuery,
		owner: Type.Optional(
			Type.String({
				pattern: "^[A-Za-z0-9][A-Za-z0-9-]{0,99}$",
				description:
					"The GitHub organization to make the App on, whose runners join its default runner group. Absent: the " +
					"person's own GitHub account, with runners on each job's repository.",
			}),
		),
	},
	{ title: "StartGithubAppBody" },
);

export const GithubAppForm = Type.Object(
	{
		url: Type.String({ description: "GitHub's page to post the form to, from the person's browser." }),
		manifest: Type.String({ description: "The form's one field, `manifest`: the App to make, as JSON." }),
	},
	{ title: "GithubAppForm" },
);

export const FinishGithubAppBody = Type.Object(
	{
		code: Type.String({
			pattern: "^[A-Za-z0-9_-]{1,200}$",
			description: "The `code` GitHub sent the browser back with.",
		}),
		state: Type.String({ minLength: 1, maxLength: 4096, description: "The `state` it sent back with it." }),
	},
	{ title: "FinishGithubAppBody" },
);

export const GithubRunnerJobList = Type.Object(
	{
		items: Type.Array(GithubRunnerJob, {
			description: "Every waiting and running job, plus the newest 20 ended jobs, newest first.",
		}),
	},
	{ title: "GithubRunnerJobList" },
);

export type GithubRunnerPool = Static<typeof GithubRunnerPool>;
export type GithubRunnerKind = Static<typeof GithubRunnerKind>;
export type UpdateGithubRunnerKindBody = Static<typeof UpdateGithubRunnerKindBody>;
export type GithubRunners = Static<typeof GithubRunners>;
export type GithubRunnersScope = Static<typeof GithubRunnersScope>;
export type CreateGithubRunnersBody = Static<typeof CreateGithubRunnersBody>;
export type UpdateGithubRunnersBody = Static<typeof UpdateGithubRunnersBody>;
export type GithubRunnerJob = Static<typeof GithubRunnerJob>;
export type GithubRunnersCheck = Static<typeof GithubRunnersCheck>;
export type GithubRunnerJobState = Static<typeof GithubRunnerJobState>;
