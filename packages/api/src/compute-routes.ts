/**
 * The compute plane's routes: sandboxes (isolates and microVMs) behind one API, with their commands, files, ports,
 * desktop, browser and SSH, their snapshots, and the accounts, scoped API keys, proxy, environments, templates,
 * webhooks, OpenTelemetry export and hosts around them. A self-hosted gateway always serves them.
 *
 * Every route but a device sign-in's start and poll (`public`) takes a bearer: a scoped API key (`ksk_…`), or a person's
 * sign-in. A key acts in its own account; a person
 * acts in their personal account unless a route's `account` names an organisation they belong to. Each route names the
 * scope a key needs in its description, and a key without it is `forbidden`.
 */
import {
	Account,
	AccountJoinToken,
	AccountList,
	AccountPath,
	AccountScopedQuery,
	AccountUsage,
	ApiKey,
	ApiKeyList,
	ApiKeyPath,
	ApproveDeviceLoginBody,
	AttachSandboxEnvironmentBody,
	BaseImageList,
	BrowserAccess,
	BucketSource,
	BucketSourceList,
	BucketSourcePath,
	Bundle,
	BundleList,
	BundlePath,
	Caller,
	Command,
	CommandFollow,
	CommandOutput,
	CommandPage,
	CommandPath,
	CommitStickyDiskPath,
	CompleteFilePartsBody,
	CreateAccountJoinTokenBody,
	CreateAccountPoolBody,
	CreateApiKeyBody,
	CreateBucketSourceBody,
	CreateEnvironmentBody,
	CreateGithubRunnersBody,
	CreateHostJoinTokenBody,
	CreateInviteBody,
	CreateOrganisationBody,
	CreatePersonalTokenBody,
	CreatePoolBody,
	CreateSandboxBody,
	CreateStickyDiskBody,
	CreateTemplateBody,
	CreateWebhookBody,
	DesktopAccess,
	DeviceLogin,
	DeviceLoginPath,
	DeviceLoginRequest,
	DeviceLoginResult,
	EgressLog,
	Environment,
	EnvironmentFileQuery,
	EnvironmentList,
	EnvironmentPath,
	EnvironmentVariablePath,
	EventPage,
	ExposedPort,
	ExposedPortList,
	ExposePortBody,
	ExtractArchiveQuery,
	ExtractedArchive,
	FetchHostSnapshotBody,
	FetchHostStickyDiskBody,
	FileContent,
	FileEntry,
	FileList,
	FilePart,
	FilePartsQuery,
	FilePathQuery,
	FileUrl,
	FileUrlBody,
	FinishGithubAppBody,
	FollowCommandQuery,
	ForkedSandboxes,
	ForkSandboxBody,
	GithubAppForm,
	GithubRunnerJobList,
	GithubRunnerKindPath,
	GithubRunners,
	GithubRunnersCheck,
	GithubRunnersList,
	GithubRunnersPath,
	GithubRunnersWithSecret,
	GrantKeys,
	Host,
	HostEvacuation,
	HostJoinToken,
	HostList,
	HostPath,
	HostReadingsQuery,
	HostReleaseCheck,
	HostUsage,
	HostUsageList,
	HostUsageQuery,
	Invite,
	InviteList,
	InvitePath,
	IssuedApiKey,
	IssuedPersonalToken,
	JoinOrganisationBody,
	ListCommandsQuery,
	ListEgressQuery,
	ListEventsQuery,
	ListFilesQuery,
	ListGithubRunnersQuery,
	ListSandboxesQuery,
	ListSnapshotsQuery,
	ListTemplatesQuery,
	LiveFrame,
	Member,
	MemberList,
	MemberPath,
	MoveSandboxBody,
	PageQueryCompute,
	PersonalToken,
	PersonalTokenList,
	PersonalTokenPath,
	PollDeviceLoginBody,
	Pool,
	PoolList,
	PoolPath,
	PortPath,
	ProxySettings,
	PublicUrl,
	PublishTemplateBaseBody,
	PutEgressGrantsBody,
	PutEnvironmentReposBody,
	PutGithubRunnerKindBody,
	PutProxySettingsBody,
	PutTelemetryBody,
	ReadCommandOutputQuery,
	ReadFileQuery,
	ReadSnapshotFileQuery,
	RefreshedMountList,
	RefreshMountsBody,
	ResumeSandboxBody,
	RunCommandBody,
	Sandbox,
	SandboxEgress,
	SandboxEgressQuery,
	SandboxEnvironmentPath,
	SandboxEnvironments,
	SandboxMovePlan,
	SandboxPage,
	SandboxPath,
	SandboxProcessesQuery,
	SandboxProcessList,
	SandboxReadingsList,
	SandboxReadingsQuery,
	SandboxShapes,
	SandboxShapesQuery,
	SandboxUsage,
	SaveSnapshotBody,
	SetBucketSourceCredentialsBody,
	SetEnvironmentFileBody,
	SetEnvironmentGitSigningBody,
	SetEnvironmentVariableBody,
	SetPublicUrlBody,
	Snapshot,
	SnapshotFilesQuery,
	SnapshotPage,
	SnapshotPath,
	SshAccess,
	SshAccessBody,
	StartDeviceLoginBody,
	StartGithubAppBody,
	StartSandboxBody,
	StickyDisk,
	StickyDiskList,
	StickyDiskPath,
	StickyDiskVersion,
	StopSandboxBody,
	TakeSnapshotBody,
	TelemetryExport,
	TelemetryTest,
	Template,
	TemplateBaseChannel,
	TemplateBaseList,
	TemplateList,
	TemplatePath,
	TemplateSnapshotList,
	TemplateVersionList,
	UpdateAccountBody,
	UpdateEnvironmentBody,
	UpdateGithubRunnerKindBody,
	UpdateGithubRunnersBody,
	UpdateHostBody,
	UpdateMemberBody,
	UpdatePoolBody,
	UpdateSandboxBody,
	UpdateTemplateBody,
	UpdateWebhookBody,
	UpgradeSandboxBody,
	UploadBundleQuery,
	UsageQuery,
	ViewAccessBody,
	WatchEventsQuery,
	Webhook,
	WebhookDelivery,
	WebhookDeliveryPage,
	WebhookList,
	WebhookPath,
	WebhookWithSecret,
	WriteFileBody,
	WriteFilePartQuery,
} from "./compute-schema.ts";
import { defineRoute } from "./route.ts";

const scope = (needed: string) => `A key needs \`${needed}\`.`;
const SUPER_ADMIN = "A deployment super-admin only (a key needs `hosts:admin`).";
const describe = (...parts: string[]) => parts.join(" ");
const readErrors = ["invalid", "forbidden", "not_found"] as const;
const changeErrors = ["invalid", "forbidden", "not_found", "conflict"] as const;
const lifecycleErrors = ["invalid", "forbidden", "not_found", "conflict", "not_supported", "unavailable"] as const;

// Who is calling, accounts and organisations.

export const getCaller = defineRoute({
	operationId: "getCaller",
	method: "GET",
	path: "/whoami",
	tag: "accounts",
	summary: "Who is calling",
	description: describe(
		"The person or key calling, the accounts they may act in (their personal account first), the deployment's mode,",
		"and whether it keeps protected variables and secret files (`protectedValues`), so a client can check before it",
		"makes an environment that needs them. Any key may call it.",
	),
	answer: { status: 200, description: "The caller.", schema: Caller },
	errors: [],
});

export const deleteCaller = defineRoute({
	operationId: "deleteCaller",
	method: "DELETE",
	path: "/whoami",
	tag: "accounts",
	summary: "Delete your account",
	description: describe(
		"Deletes the calling person and their personal account: its hosts are removed, every API key that acts for them",
		"is revoked, they leave every organisation, and their sign-ins end. Their private sandboxes in an organisation",
		"stay, stopped, as when they leave it. `conflict` while their personal account has sandboxes, saved snapshots or",
		"bundles, or while they are an organisation's last owner. Once accepted, it carries on in the background until",
		"everything has gone. People only, and not a deployment super-admin.",
	),
	answer: { status: 204, description: "Deleted." },
	errors: ["forbidden", "conflict"],
});

export const listAccounts = defineRoute({
	operationId: "listAccounts",
	method: "GET",
	path: "/accounts",
	tag: "accounts",
	summary: "List accounts",
	description: describe(
		"The caller's personal account and every organisation they belong to; for a key, its own account.",
		scope("account:read"),
	),
	answer: { status: 200, description: "The accounts.", schema: AccountList },
	errors: ["forbidden"],
});

export const createOrganisation = defineRoute({
	operationId: "createOrganisation",
	method: "POST",
	path: "/accounts",
	tag: "accounts",
	summary: "Create an organisation",
	description: describe("Makes an organisation account with the caller as its owner. People only: a key is refused."),
	body: CreateOrganisationBody,
	idempotent: true,
	answer: { status: 201, description: "The organisation.", schema: Account },
	errors: ["invalid", "forbidden", "exhausted"],
});

export const getAccount = defineRoute({
	operationId: "getAccount",
	method: "GET",
	path: "/accounts/{accountId}",
	tag: "accounts",
	summary: "Get an account",
	description: describe(scope("account:read")),
	params: AccountPath,
	answer: { status: 200, description: "The account.", schema: Account },
	errors: readErrors,
});

export const updateAccount = defineRoute({
	operationId: "updateAccount",
	method: "PATCH",
	path: "/accounts/{accountId}",
	tag: "accounts",
	summary: "Change an account",
	description: describe("Renames it or sets new sandboxes' default visibility; needs admin.", scope("account:admin")),
	params: AccountPath,
	body: UpdateAccountBody,
	answer: { status: 200, description: "The account.", schema: Account },
	errors: changeErrors,
});

export const deleteOrganisation = defineRoute({
	operationId: "deleteOrganisation",
	method: "DELETE",
	path: "/accounts/{accountId}",
	tag: "accounts",
	summary: "Delete an organisation",
	description: describe(
		"Deletes an organisation with no sandboxes or saved snapshots left (`conflict` otherwise); needs its owner.",
		"A personal account can't be deleted here. People only.",
	),
	params: AccountPath,
	answer: { status: 204, description: "Deleted." },
	errors: changeErrors,
});

export const getAccountUsage = defineRoute({
	operationId: "getAccountUsage",
	method: "GET",
	path: "/accounts/{accountId}/usage",
	tag: "accounts",
	summary: "Get an account's usage",
	description: describe("Running time and cost since `since`, and the account's limits.", scope("account:read")),
	params: AccountPath,
	query: UsageQuery,
	answer: { status: 200, description: "The usage.", schema: AccountUsage },
	errors: readErrors,
});

export const listMembers = defineRoute({
	operationId: "listMembers",
	method: "GET",
	path: "/accounts/{accountId}/members",
	tag: "accounts",
	summary: "List an organisation's members",
	description: describe(scope("account:read")),
	params: AccountPath,
	answer: { status: 200, description: "The members.", schema: MemberList },
	errors: readErrors,
});

export const updateMember = defineRoute({
	operationId: "updateMember",
	method: "PATCH",
	path: "/accounts/{accountId}/members/{userId}",
	tag: "accounts",
	summary: "Change a member's role",
	description: describe(
		"Needs admin; only an owner makes or unmakes an owner, and the last owner stays.",
		scope("account:admin"),
	),
	params: MemberPath,
	body: UpdateMemberBody,
	answer: { status: 200, description: "The member.", schema: Member },
	errors: changeErrors,
});

export const removeMember = defineRoute({
	operationId: "removeMember",
	method: "DELETE",
	path: "/accounts/{accountId}/members/{userId}",
	tag: "accounts",
	summary: "Remove a member",
	description: describe(
		"Removes a member, or lets a member leave. Their private sandboxes in the organisation stay, stopped, for an",
		"admin to delete or share. The last owner can't leave.",
		scope("account:admin"),
	),
	params: MemberPath,
	answer: { status: 204, description: "Removed." },
	errors: changeErrors,
});

export const listInvites = defineRoute({
	operationId: "listInvites",
	method: "GET",
	path: "/accounts/{accountId}/invites",
	tag: "accounts",
	summary: "List an organisation's open invites",
	description: describe("Codes are not shown again.", scope("account:admin")),
	params: AccountPath,
	answer: { status: 200, description: "The invites.", schema: InviteList },
	errors: readErrors,
});

export const createInvite = defineRoute({
	operationId: "createInvite",
	method: "POST",
	path: "/accounts/{accountId}/invites",
	tag: "accounts",
	summary: "Invite someone to an organisation",
	description: describe(
		"Makes a join code, shown once, for one person or for anyone holding it; needs admin.",
		scope("account:admin"),
	),
	params: AccountPath,
	body: CreateInviteBody,
	idempotent: true,
	answer: { status: 201, description: "The invite, with its code.", schema: Invite },
	errors: changeErrors,
});

export const revokeInvite = defineRoute({
	operationId: "revokeInvite",
	method: "DELETE",
	path: "/accounts/{accountId}/invites/{inviteId}",
	tag: "accounts",
	summary: "Revoke an invite",
	description: describe(scope("account:admin")),
	params: InvitePath,
	answer: { status: 204, description: "Revoked." },
	errors: readErrors,
});

export const joinOrganisation = defineRoute({
	operationId: "joinOrganisation",
	method: "POST",
	path: "/accounts/join",
	tag: "accounts",
	summary: "Join an organisation",
	description: describe(
		"Joins the organisation an invite's code is for, with the invite's role. People only. An expired or used code is",
		"`expired`.",
	),
	body: JoinOrganisationBody,
	answer: { status: 200, description: "The organisation joined.", schema: Account },
	errors: ["invalid", "forbidden", "not_found", "expired", "conflict"],
});

export const accountRoutes = {
	getCaller,
	deleteCaller,
	listAccounts,
	createOrganisation,
	joinOrganisation,
	getAccount,
	updateAccount,
	deleteOrganisation,
	getAccountUsage,
	listMembers,
	updateMember,
	removeMember,
	listInvites,
	createInvite,
	revokeInvite,
} as const;

// Sandboxes.

export const listSandboxes = defineRoute({
	operationId: "listSandboxes",
	method: "GET",
	path: "/sandboxes",
	tag: "sandboxes",
	summary: "List sandboxes",
	description: describe(
		"The account's sandboxes the caller may see, newest first: by default the ones starting, running or stopping;",
		"`all` adds stopped, paused and errored ones. Deleted ones are left out.",
		scope("sandboxes:read"),
	),
	query: ListSandboxesQuery,
	answer: { status: 200, description: "A page of sandboxes.", schema: SandboxPage },
	errors: ["invalid", "forbidden", "not_found"],
});

export const getSandboxShapes = defineRoute({
	operationId: "getSandboxShapes",
	method: "GET",
	path: "/sandbox-shapes",
	tag: "sandboxes",
	summary: "Get the shapes a sandbox may be",
	description: describe(
		"What a new sandbox in the account may be, from the hosts it may use: an isolate's memory, a microVM's vCPUs and",
		"memory, the hosts' presets and what an hour costs. With `host`, from that host alone.",
		scope("sandboxes:read"),
	),
	query: SandboxShapesQuery,
	answer: { status: 200, description: "The shapes.", schema: SandboxShapes },
	errors: ["invalid", "forbidden", "not_found"],
});

export const createSandbox = defineRoute({
	operationId: "createSandbox",
	method: "POST",
	path: "/sandboxes",
	tag: "sandboxes",
	summary: "Create a sandbox",
	description: describe(
		"Makes a sandbox and starts it: an isolate unless `type` says `microvm`, or `auto` for a microVM where a host",
		"offers one; from a snapshot when `from` names one.",
		"`resources` sets its vCPUs and memory, and a microVM's disk (`diskGb`), which may also go alone or beside `size`",
		"(`getSandboxShapes` says what may be asked); `size`, a named size, still works for now.",
		"Answers as soon as it is placed (`starting`), or once it runs with `wait`. A full deployment is `exhausted`; no",
		"host able to run the type is `unavailable`.",
		"`mounts` (experimental) are for microVMs only: an isolate's are refused (`not_supported`), because an isolate",
		"is a shell over files the host keeps, with no file system of its own to mount a drive or a bucket",
		"into. A mount whose bundle or bucket source isn't the account's is `not_found`; with the deployment's",
		"`KANTEL_MOUNTS` switch off, any `mounts` are `not_supported`.",
		scope("sandboxes:write"),
	),
	body: CreateSandboxBody,
	idempotent: true,
	answer: { status: 201, description: "The sandbox.", schema: Sandbox },
	errors: ["invalid", "forbidden", "not_found", "conflict", "exhausted", "not_supported", "unavailable"],
});

export const getSandbox = defineRoute({
	operationId: "getSandbox",
	method: "GET",
	path: "/sandboxes/{sandboxId}",
	tag: "sandboxes",
	summary: "Get a sandbox",
	description: describe(scope("sandboxes:read")),
	params: SandboxPath,
	answer: { status: 200, description: "The sandbox.", schema: Sandbox },
	errors: readErrors,
});

export const updateSandbox = defineRoute({
	operationId: "updateSandbox",
	method: "PATCH",
	path: "/sandboxes/{sandboxId}",
	tag: "sandboxes",
	summary: "Change a sandbox",
	description: describe(
		"Renames it, changes its auto-stop or idle stop or moves its stop time (`extendMinutes`), shares it with its organisation or",
		"makes it private again, or replaces its labels.",
		scope("sandboxes:write"),
	),
	params: SandboxPath,
	body: UpdateSandboxBody,
	idempotent: true,
	answer: { status: 200, description: "The sandbox.", schema: Sandbox },
	errors: changeErrors,
});

export const startSandbox = defineRoute({
	operationId: "startSandbox",
	method: "POST",
	path: "/sandboxes/{sandboxId}/start",
	tag: "sandboxes",
	summary: "Start a sandbox",
	description: describe(
		"Boots a stopped, paused or errored sandbox fresh from its newest disk snapshot: programs start again, and a",
		"paused sandbox's memory is let go, unless `dropMemory` is `false`, which refuses to. To carry on where a paused",
		"sandbox left off, `resume` it instead. A running sandbox is answered as it is.",
		scope("sandboxes:write"),
	),
	params: SandboxPath,
	body: StartSandboxBody,
	answer: { status: 200, description: "The sandbox, starting.", schema: Sandbox },
	errors: [...lifecycleErrors, "exhausted"],
});

export const stopSandbox = defineRoute({
	operationId: "stopSandbox",
	method: "POST",
	path: "/sandboxes/{sandboxId}/stop",
	tag: "sandboxes",
	summary: "Stop or pause a sandbox",
	description: describe(
		"Saves its disk as a snapshot and lets the machine go; running programs end. With `keepMemory`, pauses it",
		"instead, keeping its memory too (microVMs only; `not_supported` on an isolate). A stopped sandbox costs",
		"nothing to run.",
		scope("sandboxes:write"),
	),
	params: SandboxPath,
	body: StopSandboxBody,
	answer: { status: 200, description: "The sandbox, stopping.", schema: Sandbox },
	errors: lifecycleErrors,
});

export const resumeSandbox = defineRoute({
	operationId: "resumeSandbox",
	method: "POST",
	path: "/sandboxes/{sandboxId}/resume",
	tag: "sandboxes",
	summary: "Resume a sandbox",
	description: describe(
		"Carries on a paused sandbox from its memory, or starts a stopped one from its newest snapshot, on the same",
		"size or the one given. Same ID; a new machine.",
		scope("sandboxes:write"),
	),
	params: SandboxPath,
	body: ResumeSandboxBody,
	answer: { status: 200, description: "The sandbox, starting.", schema: Sandbox },
	errors: [...lifecycleErrors, "exhausted"],
});

export const forkSandbox = defineRoute({
	operationId: "forkSandbox",
	method: "POST",
	path: "/sandboxes/{sandboxId}/fork",
	tag: "sandboxes",
	summary: "Fork a sandbox",
	description: describe(
		"Makes `count` new sandboxes, each a copy of this one's newest snapshot (or `snapshotId`); a running microVM on",
		"a host that can fork live is copied with its memory. The source doesn't change. A microVM fork is its source's",
		"machine (its `resources` from the start) unless `size` names another, and gets the source's exposed ports, each",
		"public or gated as it was, at its own URLs once it runs (only for a caller with `access`, as they are exposed as",
		"the caller).",
		scope("sandboxes:write"),
	),
	params: SandboxPath,
	body: ForkSandboxBody,
	idempotent: true,
	answer: { status: 201, description: "The new sandboxes.", schema: ForkedSandboxes },
	errors: [...lifecycleErrors, "exhausted"],
});

export const upgradeSandbox = defineRoute({
	operationId: "upgradeSandbox",
	method: "POST",
	path: "/sandboxes/{sandboxId}/upgrade",
	tag: "sandboxes",
	summary: "Upgrade an isolate to a microVM",
	description: describe(
		"Turns a running or stopped isolate into a microVM with the same ID, name, labels, env, environments, egress",
		"grants and protected variables. Its `/workspace` files are put in the microVM at `/home/user/workspace`, and",
		"`/workspace` there is a link to them, so paths an agent used keep working. A stopped isolate comes back as a",
		"running microVM. Upgrade when a command answers `needsMicrovm`, or before work an isolate can't do (`git`,",
		"Node or Python packages, a build, Docker). Answers once the microVM runs (unless `wait` is `false`), and a",
		"microVM is answered as it is. If the microVM can't be made, the call fails and the isolate is left as it was.",
		"Commands and file calls made meanwhile wait for it. Its isolate time ends and its microVM time starts at the",
		"upgrade; a `sandbox.upgraded` event records it.",
		scope("sandboxes:write"),
	),
	params: SandboxPath,
	body: UpgradeSandboxBody,
	idempotent: true,
	answer: { status: 200, description: "The sandbox, now a microVM.", schema: Sandbox },
	errors: [...lifecycleErrors, "exhausted"],
});

export const moveSandbox = defineRoute({
	operationId: "moveSandbox",
	method: "POST",
	path: "/sandboxes/{sandboxId}/move",
	tag: "sandboxes",
	summary: "Move a sandbox to another host",
	description: describe(
		"Moves a microVM to another host in its pool, with the same ID, name, settings and URLs: its disk and its sticky",
		"disks' copies (their uncommitted writes too) are copied to that host, it is started there, and only then is it",
		"placed there and its copy on the old host deleted. It never leaves its pool. A running or paused one keeps its",
		"memory (`keepMemory`, default true) where both hosts' CPU and runtime match: a running one is copied as it runs,",
		"then stopped keeping its memory, what it wrote since and its memory are copied, and it is restored there, its",
		"programs carrying on after a pause of about its memory's copy. Between hosts that don't match, or with",
		"`keepMemory` `false`, it restarts: it is copied as it runs, stopped (its processes end), what it wrote since is",
		"copied, and it boots on the new host, unavailable for seconds rather than for the whole copy; its `move` says",
		"why before anything is copied (`restartReason`), and its `moved` after; `GET /sandboxes/{sandboxId}/move` says",
		"beforehand, for each host it may move to, whether its memory is kept there and the pause expected. `hostId` picks",
		"the host; else the scheduler does, among the pool's hosts that can take it, one that keeps its memory first.",
		"While it moves its `state` is `moving`, and `move` says how far. Answers once it runs on the new host (unless",
		"`wait` is `false`). If it can't be moved, the call fails and it is left where it was: a running sandbox that was",
		"stopped for the move is started there again (from its memory, where the move kept it). Its automatic snapshots",
		"from before stay on the old host.",
		scope("sandboxes:write"),
	),
	params: SandboxPath,
	body: MoveSandboxBody,
	idempotent: true,
	answer: { status: 200, description: "The sandbox, running on its new host (or `moving`).", schema: Sandbox },
	errors: [...lifecycleErrors, "exhausted"],
});

export const planSandboxMove = defineRoute({
	operationId: "planSandboxMove",
	method: "GET",
	path: "/sandboxes/{sandboxId}/move",
	tag: "sandboxes",
	summary: "Plan a sandbox's move",
	description: describe(
		"A move's dry run: moves nothing, and answers each host in its pool a move may take it to now (as the scheduler",
		"would place it, room and all), whether a move there keeps its memory (both hosts' CPU and runtime match) or",
		"restarts it, and why, and the pause expected where it keeps it: its memory (a running sandbox's resident",
		"memory, a paused one's memory file) over the rate the hosts last measured their link at, else 1 Gbit/s. Refused",
		"as a move would be when it can't move.",
		scope("sandboxes:write"),
	),
	params: SandboxPath,
	answer: { status: 200, description: "Where it may move, and what each way does.", schema: SandboxMovePlan },
	errors: [...lifecycleErrors],
});

export const recoverSandbox = defineRoute({
	operationId: "recoverSandbox",
	method: "POST",
	path: "/sandboxes/{sandboxId}/recover",
	tag: "sandboxes",
	summary: "Recover a sandbox",
	description: describe(
		"Restarts the machine of a sandbox that doesn't answer or is in `error`, on its disk as it is. Memory is lost.",
		scope("sandboxes:write"),
	),
	params: SandboxPath,
	idempotent: true,
	answer: { status: 200, description: "The sandbox, starting.", schema: Sandbox },
	errors: lifecycleErrors,
});

/** What the image patching routes say of their switch. */
const IMAGE_PATCHING =
	"Experimental: `not_supported` unless the deployment has turned image patching on (`KANTEL_IMAGE_PATCHING`).";

export const restartSandboxOnLatest = defineRoute({
	operationId: "restartSandboxOnLatest",
	method: "POST",
	path: "/sandboxes/{sandboxId}/restart-on-latest",
	tag: "sandboxes",
	summary: "Restart a sandbox on the latest base",
	description: describe(
		"Restarts the machine on the newest base image, on its disk as it is: a running sandbox's disk is saved and it is",
		"stopped first (as `stop` does, without its memory), then it boots cold on the latest base. Memory is lost, and so",
		"are running programs. A running sandbox is never patched underneath: this is how an outdated one (`base.outdated`)",
		"moves on. Answers once it is starting. A sandbox starting, stopping or being deleted is `conflict`; one another call",
		"moves after this restart has stopped it is `aborted`.",
		scope("sandboxes:write"),
		IMAGE_PATCHING,
	),
	params: SandboxPath,
	idempotent: true,
	answer: { status: 200, description: "The sandbox, starting.", schema: Sandbox },
	errors: [...lifecycleErrors, "exhausted", "aborted"],
});

export const deleteSandbox = defineRoute({
	operationId: "deleteSandbox",
	method: "DELETE",
	path: "/sandboxes/{sandboxId}",
	tag: "sandboxes",
	summary: "Delete a sandbox permanently",
	description: describe(
		"Erases it and its automatic snapshots for good; saved snapshots of it stay. It can't be undone. One on an account's own host is deleted there, even after the host has lost track of it (its earlier delete's answer lost): while that host is offline the delete is refused (`unavailable`) and the sandbox is kept, and once the host is revoked the sandbox is written off.",
		scope("sandboxes:delete"),
	),
	params: SandboxPath,
	idempotent: true,
	answer: { status: 200, description: "The sandbox, deleting.", schema: Sandbox },
	errors: changeErrors,
});

export const getSandboxUsage = defineRoute({
	operationId: "getSandboxUsage",
	method: "GET",
	path: "/sandboxes/{sandboxId}/usage",
	tag: "sandboxes",
	summary: "Get a sandbox's usage",
	description: describe(
		"CPU, memory, running time and cost per interval, and in `series` its readings as they came (every 5 seconds over",
		"the last hour from a current host). Poll with `since` set to the last series point's `at` for only the newer",
		"points.",
		scope("sandboxes:read"),
	),
	params: SandboxPath,
	query: UsageQuery,
	answer: { status: 200, description: "The usage.", schema: SandboxUsage },
	errors: readErrors,
});

export const listSandboxUsage = defineRoute({
	operationId: "listSandboxUsage",
	method: "GET",
	path: "/sandbox-usage",
	tag: "sandboxes",
	summary: "Get several sandboxes' readings",
	description: describe(
		"The `series` of `getSandboxUsage` for each sandbox named, in one call: for live graphs of a list. One the caller",
		"may not see, or that is gone, is left out.",
		scope("sandboxes:read"),
	),
	query: SandboxReadingsQuery,
	answer: { status: 200, description: "Their readings.", schema: SandboxReadingsList },
	errors: ["invalid", "forbidden"],
});

export const listSandboxProcesses = defineRoute({
	operationId: "listSandboxProcesses",
	method: "GET",
	path: "/sandboxes/{sandboxId}/processes",
	tag: "sandboxes",
	summary: "List a sandbox's busiest processes",
	description: describe(
		"A running microVM's busiest processes, as `top` would list them: each one's CPU over a short sample (about half a",
		"second, read when asked) and resident memory, by CPU, then memory. Read from the sandbox's guest agent and kept",
		"nowhere. A sandbox that isn't running is `conflict`. An isolate, which shares its runtime with the account's",
		"other isolates, is `not_supported`, as is a sandbox whose host or guest agent is from before they could be listed.",
		"Command lines are what the sandbox runs, arguments and all, so this needs the scope that running `ps` would.",
		scope("exec"),
	),
	params: SandboxPath,
	query: SandboxProcessesQuery,
	answer: { status: 200, description: "Its busiest processes.", schema: SandboxProcessList },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported", "unavailable"],
});

export const sandboxRoutes = {
	listSandboxes,
	getSandboxShapes,
	createSandbox,
	getSandbox,
	updateSandbox,
	startSandbox,
	stopSandbox,
	resumeSandbox,
	forkSandbox,
	upgradeSandbox,
	moveSandbox,
	planSandboxMove,
	recoverSandbox,
	restartSandboxOnLatest,
	deleteSandbox,
	getSandboxUsage,
	listSandboxUsage,
	listSandboxProcesses,
} as const;

// Commands and files.

export const runCommand = defineRoute({
	operationId: "runCommand",
	method: "POST",
	path: "/sandboxes/{sandboxId}/commands",
	tag: "commands",
	summary: "Run a command",
	description: describe(
		"Runs a command line in a running sandbox and answers when it ends, with its exit code and output, or at",
		"`timeoutMs` (`timed_out`, the command killed). `detached` answers at once and lets it run with no limit unless",
		"`timeoutMs` gives one. A call to a sandbox that is starting waits for it to run, up to 60 seconds, apart from",
		"`timeoutMs`. A stopped, paused or failed sandbox is `conflict`, with a `SandboxNotRunning` in `details`: resume it",
		"first.",
		scope("exec"),
	),
	params: SandboxPath,
	body: RunCommandBody,
	idempotent: true,
	answer: { status: 200, description: "The command, ended (or running, when detached).", schema: Command },
	errors: ["invalid", "forbidden", "not_found", "conflict", "unavailable"],
});

export const listCommands = defineRoute({
	operationId: "listCommands",
	method: "GET",
	path: "/sandboxes/{sandboxId}/commands",
	tag: "commands",
	summary: "List a sandbox's commands",
	description: describe(
		"Its commands, newest first, also while it is stopped or `lost`, each with the end of its output (`outputBytes`): one with",
		"more says so (`outputCut`). A page is about 4 MiB at most, so it may hold fewer than `limit`; `nextCursor` goes on.",
		scope("exec"),
	),
	params: SandboxPath,
	query: ListCommandsQuery,
	answer: { status: 200, description: "A page of commands.", schema: CommandPage },
	errors: readErrors,
});

export const getCommand = defineRoute({
	operationId: "getCommand",
	method: "GET",
	path: "/sandboxes/{sandboxId}/commands/{commandId}",
	tag: "commands",
	summary: "Get a command",
	description: describe(
		"Its state, and once it has ended its exit code and output. While it runs, its output so far, where its sandbox",
		"reports it (a microVM on a current kantel-host), detached or not.",
		scope("exec"),
	),
	params: CommandPath,
	answer: { status: 200, description: "The command.", schema: Command },
	errors: readErrors,
});

export const readCommandOutput = defineRoute({
	operationId: "readCommandOutput",
	method: "GET",
	path: "/sandboxes/{sandboxId}/commands/{commandId}/output",
	tag: "commands",
	summary: "Read a command's output",
	description: describe(
		"Any part of a command's stdout or stderr, up to 1 MiB a read, by `offset` and `length`, while it runs and after",
		"it ends. A microVM keeps 64 MiB of each stream on its own disk until it is deleted, through stops and its",
		"machine failing; read it while the sandbox runs, as files are (a stopped one is `conflict`, with a",
		"`SandboxNotRunning`, unless the command exited and its own `stdout` and `stderr` hold all of it, as UTF-8).",
		"Elsewhere, and once it is `lost`, it reads what the command holds: its first 1 MiB.",
		scope("exec"),
	),
	params: CommandPath,
	query: ReadCommandOutputQuery,
	answer: { status: 200, description: "The part read.", schema: CommandOutput },
	errors: ["invalid", "forbidden", "not_found", "conflict"],
});

export const followCommand = defineRoute({
	operationId: "followCommand",
	method: "GET",
	path: "/sandboxes/{sandboxId}/commands/{commandId}/follow",
	tag: "commands",
	summary: "Follow a command",
	description: describe(
		"A command's state and what is new of its output, in one answer that is held until there is something to say: more",
		"of a stream than the offset given, or the command's end, or `waitMs`. Call it again from each part's `offset` plus",
		"its length until the command is no longer `running`. With no offsets it waits for the end alone. Prefer it to",
		"calling `getCommand` on a timer. Output shows within about a second while it comes, and within about two after a",
		"quiet spell. Too many held at once, for a sandbox or a caller, is `exhausted`: call `getCommand` every few seconds",
		"instead.",
		scope("exec"),
	),
	params: CommandPath,
	query: FollowCommandQuery,
	answer: { status: 200, description: "Its state, and its new output.", schema: CommandFollow },
	errors: ["invalid", "forbidden", "not_found", "conflict", "exhausted"],
});

export const killCommand = defineRoute({
	operationId: "killCommand",
	method: "DELETE",
	path: "/sandboxes/{sandboxId}/commands/{commandId}",
	tag: "commands",
	summary: "Kill a command",
	description: describe(
		"Ends a running command and the processes it started; one that has ended is answered as it is. Where its host's",
		"kantel-host is too old to stop it, it is marked killed all the same and its `stderr` says it may still be running.",
		scope("exec"),
	),
	params: CommandPath,
	answer: { status: 200, description: "The command.", schema: Command },
	errors: readErrors,
});

export const readFile = defineRoute({
	operationId: "readFile",
	method: "GET",
	path: "/sandboxes/{sandboxId}/files",
	tag: "files",
	summary: "Read a file",
	description: describe(
		"A file of up to 1 MiB, as UTF-8 text unless `encoding` asks for base64. A larger file is read in parts of up " +
			"to 1 MiB with `offset` and `length`; `size` in the answer is the whole file's. Use base64 for a part of a " +
			"binary file, or of a text file cut mid-character.",
		scope("files"),
	),
	params: SandboxPath,
	query: ReadFileQuery,
	answer: { status: 200, description: "The file.", schema: FileContent },
	errors: ["invalid", "forbidden", "not_found", "conflict"],
});

export const writeFile = defineRoute({
	operationId: "writeFile",
	method: "PUT",
	path: "/sandboxes/{sandboxId}/files",
	tag: "files",
	summary: "Write a file",
	description: describe("Writes a file, making its directories, replacing what was there.", scope("files")),
	params: SandboxPath,
	body: WriteFileBody,
	answer: { status: 200, description: "The file written.", schema: FileEntry },
	errors: ["invalid", "forbidden", "not_found", "conflict"],
});

export const deleteFile = defineRoute({
	operationId: "deleteFile",
	method: "DELETE",
	path: "/sandboxes/{sandboxId}/files",
	tag: "files",
	summary: "Delete a file",
	description: describe("Deletes a file, or a directory and everything in it.", scope("files")),
	params: SandboxPath,
	query: FilePathQuery,
	answer: { status: 204, description: "Deleted." },
	errors: ["invalid", "forbidden", "not_found", "conflict"],
});

export const listFiles = defineRoute({
	operationId: "listFiles",
	method: "GET",
	path: "/sandboxes/{sandboxId}/files/list",
	tag: "files",
	summary: "List a directory",
	description: describe(scope("files")),
	params: SandboxPath,
	query: ListFilesQuery,
	answer: { status: 200, description: "The directory's entries.", schema: FileList },
	errors: ["invalid", "forbidden", "not_found", "conflict"],
});

// Signed file URLs and archives, with mounts (experimental, behind the deployment's KANTEL_MOUNTS switch).

const MOUNTS =
	"Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`).";

export const createUploadUrl = defineRoute({
	operationId: "createUploadUrl",
	method: "POST",
	path: "/sandboxes/{sandboxId}/files/upload-url",
	tag: "files",
	summary: "Get an upload URL for a file",
	description: describe(
		"A short-lived URL on the API, streamed straight to the sandbox's host: `PUT` the file to it as the raw request",
		"body, of any size, with no `Authorization` header; the answer is `{ path, size }`. Missing directories are made, and a file already there is replaced only once the upload",
		"is complete. The URL is bound to this sandbox and path, and expires after `ttlSeconds`. A path in a read-only",
		"mount is refused (`conflict`). The sandbox must be running when the URL is used. Treat it as a secret.",
		scope("files"),
		MOUNTS,
	),
	params: SandboxPath,
	body: FileUrlBody,
	answer: { status: 200, description: "The URL.", schema: FileUrl },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported"],
});

export const createDownloadUrl = defineRoute({
	operationId: "createDownloadUrl",
	method: "POST",
	path: "/sandboxes/{sandboxId}/files/download-url",
	tag: "files",
	summary: "Get a download URL for a file",
	description: describe(
		"A short-lived URL on the API, streamed straight from the sandbox's host: `GET` it, with no `Authorization`",
		"header, for the file's bytes as they are when it is fetched, whatever its size (`HEAD` for its size alone). The URL is bound to this sandbox and path, and expires",
		"after `ttlSeconds`. The sandbox must be running when the URL is used. Treat it as a secret.",
		scope("files"),
		MOUNTS,
	),
	params: SandboxPath,
	body: FileUrlBody,
	answer: { status: 200, description: "The URL.", schema: FileUrl },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported"],
});

export const extractArchive = defineRoute({
	operationId: "extractArchive",
	method: "PUT",
	path: "/sandboxes/{sandboxId}/files/archive",
	tag: "files",
	summary: "Extract an archive into a directory",
	description: describe(
		"Writes every file, directory and symbolic link of a tar (or a gzipped tar) into `path`, in one call. An entry",
		"whose name is absolute or climbs out of `path` (`..`), a link that points out of it, an entry under such a link,",
		"and hard links, devices and FIFOs are refused (`invalid`) before anything is written. A `path` in a read-only",
		"mount, or with one under it, is refused (`conflict`). Files are owned by the sandbox's user, with their modes",
		"from the tar.",
		scope("files"),
		MOUNTS,
	),
	params: SandboxPath,
	query: ExtractArchiveQuery,
	rawBody: {
		media: ["application/x-tar", "application/gzip"],
		description: "The archive: a tar (POSIX or GNU), gzipped or not.",
	},
	answer: { status: 200, description: "What was extracted.", schema: ExtractedArchive },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported", "unavailable"],
});

// Files in parts: any size, without base64.

const PARTS =
	"A file goes up in parts, in any order and at once if you like, each the raw bytes from its `offset`, under an " +
	"`upload` ID of yours; then one completion with its size and SHA-256. Nothing is at `path` until the completion " +
	"has checked both, and then the file replaces what was there in one step. microVMs only.";

export const writeFilePart = defineRoute({
	operationId: "writeFilePart",
	method: "PUT",
	path: "/sandboxes/{sandboxId}/files/parts",
	tag: "files",
	summary: "Write a part of a file",
	description: describe(
		PARTS,
		"A part is the request's raw body, at most 64 MiB (67108864 bytes); the file is at most 64 GiB, and no more than",
		"the sandbox's disk has free (`exhausted`). Sending a part again writes it again. The parts are kept beside the",
		"file, on the sandbox's disk, until the upload is completed or aborted; an upload with no part for an hour, and",
		"every upload of a sandbox that stops without its memory, is discarded.",
		scope("files"),
	),
	params: SandboxPath,
	query: WriteFilePartQuery,
	rawBody: { media: ["application/octet-stream"], description: "The part's bytes, at most 64 MiB." },
	answer: { status: 200, description: "The part written.", schema: FilePart },
	errors: ["invalid", "forbidden", "not_found", "conflict", "exhausted", "not_supported", "unavailable"],
});

export const completeFileParts = defineRoute({
	operationId: "completeFileParts",
	method: "POST",
	path: "/sandboxes/{sandboxId}/files/parts/complete",
	tag: "files",
	summary: "Complete a file written in parts",
	description: describe(
		"Checks that the parts written come to `size` bytes with the SHA-256 `sha256`, then moves the file into place",
		"with `mode` (default `0644`), owned by the sandbox's user, replacing what was at `path`. A check that fails is",
		"`invalid`, and the upload is discarded with nothing at `path`: send it again under a new `upload` ID. Completing",
		"again answers as the first time while `path` still has that size and SHA-256, so a lost answer can be asked",
		"for again; an upload that isn't known is `conflict`.",
		scope("files"),
	),
	params: SandboxPath,
	body: CompleteFilePartsBody,
	answer: { status: 200, description: "The file written.", schema: FileEntry },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported", "unavailable"],
});

export const abortFileParts = defineRoute({
	operationId: "abortFileParts",
	method: "DELETE",
	path: "/sandboxes/{sandboxId}/files/parts",
	tag: "files",
	summary: "Abort a file written in parts",
	description: describe(
		"Discards an upload's parts. What is at `path` is untouched. An upload that isn't known is fine too.",
		scope("files"),
	),
	params: SandboxPath,
	query: FilePartsQuery,
	answer: { status: 204, description: "Discarded." },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported", "unavailable"],
});

export const commandRoutes = {
	runCommand,
	listCommands,
	getCommand,
	readCommandOutput,
	followCommand,
	killCommand,
} as const;
export const fileRoutes = {
	readFile,
	writeFile,
	deleteFile,
	listFiles,
	writeFilePart,
	completeFileParts,
	abortFileParts,
	createUploadUrl,
	createDownloadUrl,
	extractArchive,
} as const;

// Ports, desktop, browser and SSH.

export const listPorts = defineRoute({
	operationId: "listPorts",
	method: "GET",
	path: "/sandboxes/{sandboxId}/ports",
	tag: "access",
	summary: "List a sandbox's public ports",
	description: describe(scope("access")),
	params: SandboxPath,
	answer: { status: 200, description: "The ports.", schema: ExposedPortList },
	errors: readErrors,
});

export const exposePort = defineRoute({
	operationId: "exposePort",
	method: "POST",
	path: "/sandboxes/{sandboxId}/ports",
	tag: "access",
	summary: "Expose a port",
	description: describe(
		"Gives a port in the sandbox an HTTPS URL through its host's tunnel. The app must listen on the port; on",
		"`0.0.0.0` or `localhost` both work. Exposing it again answers its URL.",
		scope("access"),
	),
	params: SandboxPath,
	body: ExposePortBody,
	idempotent: true,
	answer: { status: 201, description: "The port's URL.", schema: ExposedPort },
	errors: [...changeErrors, "not_supported"],
});

export const hidePort = defineRoute({
	operationId: "hidePort",
	method: "DELETE",
	path: "/sandboxes/{sandboxId}/ports/{port}",
	tag: "access",
	summary: "Hide a port",
	description: describe("Its URL stops working at once.", scope("access")),
	params: PortPath,
	answer: { status: 204, description: "Hidden." },
	errors: readErrors,
});

export const openSsh = defineRoute({
	operationId: "openSsh",
	method: "POST",
	path: "/sandboxes/{sandboxId}/ssh",
	tag: "access",
	summary: "Get SSH access",
	description: describe(
		"Lets a key in to the sandbox's SSH gateway for a while, and answers the command that connects. microVMs only.",
		scope("access"),
	),
	params: SandboxPath,
	body: SshAccessBody,
	answer: { status: 201, description: "How to connect.", schema: SshAccess },
	errors: [...changeErrors, "not_supported"],
});

export const openDesktop = defineRoute({
	operationId: "openDesktop",
	method: "POST",
	path: "/sandboxes/{sandboxId}/desktop",
	tag: "access",
	summary: "Open the desktop",
	description: describe(
		"A short-lived URL that streams the sandbox's Linux desktop to a browser, to watch or drive. microVMs only.",
		scope("access"),
	),
	params: SandboxPath,
	body: ViewAccessBody,
	answer: { status: 201, description: "The desktop's URL.", schema: DesktopAccess },
	errors: [...changeErrors, "not_supported"],
});

export const openBrowser = defineRoute({
	operationId: "openBrowser",
	method: "POST",
	path: "/sandboxes/{sandboxId}/browser",
	tag: "access",
	summary: "Open the browser",
	description: describe(
		"Starts the sandbox's Chromium if it isn't running, and answers a live view URL and a CDP URL for Playwright or",
		"Puppeteer. microVMs only.",
		scope("access"),
	),
	params: SandboxPath,
	body: ViewAccessBody,
	answer: { status: 201, description: "The browser's URLs.", schema: BrowserAccess },
	errors: [...changeErrors, "not_supported"],
});

export const accessRoutes = { listPorts, exposePort, hidePort, openSsh, openDesktop, openBrowser } as const;

// Snapshots.

export const listSnapshots = defineRoute({
	operationId: "listSnapshots",
	method: "GET",
	path: "/snapshots",
	tag: "snapshots",
	summary: "List snapshots",
	description: describe(
		"The account's snapshots, newest first: saved ones, one sandbox's history (`sandboxId`), or both.",
		scope("snapshots:read"),
	),
	query: ListSnapshotsQuery,
	answer: { status: 200, description: "A page of snapshots.", schema: SnapshotPage },
	errors: ["invalid", "forbidden"],
});

export const takeSnapshot = defineRoute({
	operationId: "takeSnapshot",
	method: "POST",
	path: "/sandboxes/{sandboxId}/snapshots",
	tag: "snapshots",
	summary: "Take a snapshot now",
	description: describe(
		"Adds a snapshot of the sandbox's disk to its history now, without stopping it. Kantel also takes them by itself.",
		scope("snapshots:write"),
	),
	params: SandboxPath,
	body: TakeSnapshotBody,
	idempotent: true,
	answer: { status: 201, description: "The snapshot, being taken.", schema: Snapshot },
	// `exhausted`: its host hasn't the disk free for it.
	errors: [...lifecycleErrors, "exhausted"],
});

export const saveSnapshot = defineRoute({
	operationId: "saveSnapshot",
	method: "POST",
	path: "/snapshots",
	tag: "snapshots",
	summary: "Save a snapshot",
	description: describe(
		"Keeps a sandbox's state now, or one snapshot of its history, under a name until it is deleted. New sandboxes",
		"start from it with `from: <name>`. A name in use is `conflict` unless `replace`.",
		scope("snapshots:write"),
	),
	body: SaveSnapshotBody,
	idempotent: true,
	answer: { status: 201, description: "The saved snapshot.", schema: Snapshot },
	errors: [...lifecycleErrors, "exhausted"],
});

export const getSnapshot = defineRoute({
	operationId: "getSnapshot",
	method: "GET",
	path: "/snapshots/{snapshotId}",
	tag: "snapshots",
	summary: "Get a snapshot",
	description: describe(scope("snapshots:read")),
	params: SnapshotPath,
	answer: { status: 200, description: "The snapshot.", schema: Snapshot },
	errors: readErrors,
});

export const listSnapshotFiles = defineRoute({
	operationId: "listSnapshotFiles",
	method: "GET",
	path: "/snapshots/{snapshotId}/files",
	tag: "snapshots",
	summary: "List a snapshot's files",
	description: describe("One directory of the snapshot's disk, for a file browser.", scope("snapshots:read")),
	params: SnapshotPath,
	query: SnapshotFilesQuery,
	answer: { status: 200, description: "The directory's entries.", schema: FileList },
	errors: [...readErrors, "not_supported"],
});

export const readSnapshotFile = defineRoute({
	operationId: "readSnapshotFile",
	method: "GET",
	path: "/snapshots/{snapshotId}/file",
	tag: "snapshots",
	summary: "Read a file from a snapshot",
	description: describe("A file of up to 1 MiB from the snapshot's disk.", scope("snapshots:read")),
	params: SnapshotPath,
	query: ReadSnapshotFileQuery,
	answer: { status: 200, description: "The file.", schema: FileContent },
	errors: [...readErrors, "not_supported"],
});

export const deleteSnapshot = defineRoute({
	operationId: "deleteSnapshot",
	method: "DELETE",
	path: "/snapshots/{snapshotId}",
	tag: "snapshots",
	summary: "Delete a snapshot",
	description: describe(
		"Deletes a saved snapshot, or one of a sandbox's history. A sandbox's newest snapshot, which a resume needs, is",
		"`conflict` while the sandbox is stopped.",
		scope("snapshots:write"),
	),
	params: SnapshotPath,
	answer: { status: 204, description: "Deleted." },
	errors: changeErrors,
});

export const snapshotRoutes = {
	listSnapshots,
	takeSnapshot,
	saveSnapshot,
	getSnapshot,
	listSnapshotFiles,
	readSnapshotFile,
	deleteSnapshot,
} as const;

// API keys.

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

// Personal access tokens: the caller's own, made in the console or by `kantel login`.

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

// Signing in a device in a browser: the command line's `kantel login`, as RFC 8628's device authorisation grant. The
// device starts it and polls with no credential; a signed-in person approves it on the console's page, and the device's
// next poll gets a new API key made for that person.

export const startDeviceLogin = defineRoute({
	operationId: "startDeviceLogin",
	method: "POST",
	path: "/auth/device",
	tag: "auth",
	summary: "Start a device sign-in",
	description: describe(
		"Answers a code to show the person and the console page to open, where a signed-in person approves it. Then poll",
		"`pollDeviceLogin` with the `deviceCode`. Takes no credential. A code lasts 15 minutes.",
	),
	body: StartDeviceLoginBody,
	public: true,
	answer: { status: 201, description: "The sign-in, pending.", schema: DeviceLogin },
	errors: ["invalid", "exhausted"],
});

export const pollDeviceLogin = defineRoute({
	operationId: "pollDeviceLogin",
	method: "POST",
	path: "/auth/device/token",
	tag: "auth",
	summary: "Poll a device sign-in",
	description: describe(
		"Its state, and once approved the new key's secret, answered to the first poll that sees it. Takes no credential:",
		"the `deviceCode` is the secret.",
	),
	body: PollDeviceLoginBody,
	public: true,
	answer: { status: 200, description: "Its state, with the key once approved.", schema: DeviceLoginResult },
	errors: ["invalid", "not_found"],
});

export const getDeviceLogin = defineRoute({
	operationId: "getDeviceLogin",
	method: "GET",
	path: "/auth/device/{userCode}",
	tag: "auth",
	summary: "Get a device sign-in",
	description: describe("What is asking to sign in with this code, for the approval page.", "A person only."),
	params: DeviceLoginPath,
	answer: { status: 200, description: "The sign-in.", schema: DeviceLoginRequest },
	errors: readErrors,
});

export const approveDeviceLogin = defineRoute({
	operationId: "approveDeviceLogin",
	method: "POST",
	path: "/auth/device/{userCode}/approve",
	tag: "auth",
	summary: "Approve a device sign-in",
	description: describe(
		"Makes an API key for the person, named after the device, and hands it to the device's next poll. A person only,",
		"who needs admin or owner in the account (`account:admin`), as for `createApiKey`.",
	),
	params: DeviceLoginPath,
	body: ApproveDeviceLoginBody,
	answer: { status: 200, description: "The sign-in, approved.", schema: DeviceLoginRequest },
	errors: changeErrors,
});

export const denyDeviceLogin = defineRoute({
	operationId: "denyDeviceLogin",
	method: "POST",
	path: "/auth/device/{userCode}/deny",
	tag: "auth",
	summary: "Deny a device sign-in",
	description: describe("The device's next poll is `denied`. A person only."),
	params: DeviceLoginPath,
	answer: { status: 200, description: "The sign-in, denied.", schema: DeviceLoginRequest },
	errors: changeErrors,
});

export const deviceLoginRoutes = {
	startDeviceLogin,
	pollDeviceLogin,
	getDeviceLogin,
	approveDeviceLogin,
	denyDeviceLogin,
} as const;

// The proxy.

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

// Environments: what sandboxes start with. And each sandbox's egress.

const RUNNING_AT_ONCE = "Running sandboxes made from it pick the change up at once.";

export const listEnvironments = defineRoute({
	operationId: "listEnvironments",
	method: "GET",
	path: "/environments",
	tag: "environments",
	summary: "List environments",
	description: describe("The account's environments, oldest first.", scope("account:read")),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The environments.", schema: EnvironmentList },
	errors: ["invalid", "forbidden"],
});

export const createEnvironment = defineRoute({
	operationId: "createEnvironment",
	method: "POST",
	path: "/environments",
	tag: "environments",
	summary: "Create an environment",
	description: describe(
		"An empty environment, named uniquely in the account. A sandbox starts with it when its create names it.",
		scope("account:admin"),
	),
	body: CreateEnvironmentBody,
	idempotent: true,
	answer: { status: 201, description: "The environment.", schema: Environment },
	errors: ["invalid", "forbidden", "conflict"],
});

export const getEnvironment = defineRoute({
	operationId: "getEnvironment",
	method: "GET",
	path: "/environments/{environmentId}",
	tag: "environments",
	summary: "Get an environment",
	description: describe("Never a protected variable's value nor a secret file's contents.", scope("account:read")),
	params: EnvironmentPath,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: readErrors,
});

export const updateEnvironment = defineRoute({
	operationId: "updateEnvironment",
	method: "PATCH",
	path: "/environments/{environmentId}",
	tag: "environments",
	summary: "Change an environment",
	description: describe("Renames it or changes its description.", scope("account:admin")),
	params: EnvironmentPath,
	body: UpdateEnvironmentBody,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: changeErrors,
});

export const deleteEnvironment = defineRoute({
	operationId: "deleteEnvironment",
	method: "DELETE",
	path: "/environments/{environmentId}",
	tag: "environments",
	summary: "Delete an environment",
	description: describe(
		"Sandboxes made from it keep what they started with, but their protected variables stop resolving at once.",
		scope("account:admin"),
	),
	params: EnvironmentPath,
	answer: { status: 204, description: "Deleted." },
	errors: readErrors,
});

export const setEnvironmentVariable = defineRoute({
	operationId: "setEnvironmentVariable",
	method: "PUT",
	path: "/environments/{environmentId}/variables/{name}",
	tag: "environments",
	summary: "Set an environment variable",
	description: describe(
		"Adds or changes a variable. A protected one needs at least one binding, and its value is kept encrypted and never",
		"shown again; leave `value` out to change only its bindings. A new value for a protected variable is a rotation:",
		"sandboxes keep their placeholders, and their next request carries the new value.",
		RUNNING_AT_ONCE,
		"Kantel's own names (`KANTEL_*`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, in any case) are refused. Protected",
		"values need the deployment's secrets key (`not_supported` without one).",
		scope("account:admin"),
	),
	params: EnvironmentVariablePath,
	body: SetEnvironmentVariableBody,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported"],
});

export const deleteEnvironmentVariable = defineRoute({
	operationId: "deleteEnvironmentVariable",
	method: "DELETE",
	path: "/environments/{environmentId}/variables/{name}",
	tag: "environments",
	summary: "Delete an environment variable",
	description: describe(
		"A protected variable stops resolving in the sandboxes made from the environment at once.",
		scope("account:admin"),
	),
	params: EnvironmentVariablePath,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: readErrors,
});

export const setEnvironmentFile = defineRoute({
	operationId: "setEnvironmentFile",
	method: "PUT",
	path: "/environments/{environmentId}/files",
	tag: "environments",
	summary: "Set a secret file",
	description: describe(
		"Adds or replaces a file new sandboxes start with, written once they are running. Its contents are kept encrypted",
		"and never shown again; leave `content` out to change only its mode. Needs the deployment's secrets key",
		"(`not_supported` without one).",
		scope("account:admin"),
	),
	params: EnvironmentPath,
	body: SetEnvironmentFileBody,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported"],
});

export const deleteEnvironmentFile = defineRoute({
	operationId: "deleteEnvironmentFile",
	method: "DELETE",
	path: "/environments/{environmentId}/files",
	tag: "environments",
	summary: "Delete a secret file",
	description: describe("Sandboxes made from the environment keep their copy.", scope("account:admin")),
	params: EnvironmentPath,
	query: EnvironmentFileQuery,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: readErrors,
});

export const putEnvironmentRepos = defineRoute({
	operationId: "putEnvironmentRepos",
	method: "PUT",
	path: "/environments/{environmentId}/repos",
	tag: "environments",
	summary: "Set an environment's repositories",
	description: describe(
		"Replaces them. New sandboxes clone each once they are running (`git clone --depth 1`), through the egress proxy.",
		scope("account:admin"),
	),
	params: EnvironmentPath,
	body: PutEnvironmentReposBody,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: changeErrors,
});

export const putEnvironmentGrants = defineRoute({
	operationId: "putEnvironmentGrants",
	method: "PUT",
	path: "/environments/{environmentId}/grants",
	tag: "environments",
	summary: "Set an environment's egress grants",
	description: describe("Replaces them.", RUNNING_AT_ONCE, scope("account:admin")),
	params: EnvironmentPath,
	body: PutEgressGrantsBody,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: changeErrors,
});

export const setEnvironmentGitSigning = defineRoute({
	operationId: "setEnvironmentGitSigning",
	method: "PUT",
	path: "/environments/{environmentId}/git-signing",
	tag: "environments",
	summary: "Set an environment's host-side Git signing key",
	description: describe(
		"Sets or rotates an OpenPGP or OpenSSH private key used to sign Git commits and annotated tags on the host.",
		"The private key and optional passphrase are sealed at rest, held in host memory only, and never exposed to",
		"sandboxes, snapshots or forks. Leave `privateKey` out to update `allowedEmails` while keeping the stored key.",
		"Needs the deployment's secrets key (`not_supported` without one).",
		RUNNING_AT_ONCE,
		scope("account:admin"),
	),
	params: EnvironmentPath,
	body: SetEnvironmentGitSigningBody,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported"],
});

export const deleteEnvironmentGitSigning = defineRoute({
	operationId: "deleteEnvironmentGitSigning",
	method: "DELETE",
	path: "/environments/{environmentId}/git-signing",
	tag: "environments",
	summary: "Remove an environment's host-side Git signing key",
	description: describe(
		"Removes the environment's Git signing key and clears it from running sandboxes immediately.",
		scope("account:admin"),
	),
	params: EnvironmentPath,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: readErrors,
});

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

export const putSandboxGrants = defineRoute({
	operationId: "putSandboxGrants",
	method: "PUT",
	path: "/sandboxes/{sandboxId}/grants",
	tag: "environments",
	summary: "Set a sandbox's egress grants",
	description: describe(
		"Replaces its own grants, on top of its environment's. A running sandbox picks them up at once.",
		scope("account:admin"),
	),
	params: SandboxPath,
	body: PutEgressGrantsBody,
	answer: { status: 200, description: "Its egress.", schema: SandboxEgress },
	errors: changeErrors,
});

export const listSandboxEnvironments = defineRoute({
	operationId: "listSandboxEnvironments",
	method: "GET",
	path: "/sandboxes/{sandboxId}/environments",
	tag: "environments",
	summary: "List a sandbox's environments",
	description: describe(
		"In order, each with what a later one (or the sandbox's own env) sets instead, and whether its secret files and",
		"repositories are still to be set up.",
		scope("sandboxes:read"),
	),
	params: SandboxPath,
	answer: { status: 200, description: "Its environments.", schema: SandboxEnvironments },
	errors: readErrors,
});

export const attachSandboxEnvironment = defineRoute({
	operationId: "attachSandboxEnvironment",
	method: "POST",
	path: "/sandboxes/{sandboxId}/environments",
	tag: "environments",
	summary: "Attach an environment to a sandbox",
	description: describe(
		"Adds an environment to a sandbox that exists, last unless `position` says otherwise. Its variables are worked out",
		"again from all its environments as they are now, then its own env: new commands see them at once (and, on a host",
		"that supports it, services that read `/etc/kantel/env`). Its grants and protected variables apply at once. A running sandbox gets the",
		"environment's secret files and repositories now; a stopped one when it next runs. Running processes keep the",
		"environment they started with. Attaching one it has already moves it to `position`. At most 10.",
		scope("exec"),
	),
	params: SandboxPath,
	body: AttachSandboxEnvironmentBody,
	answer: { status: 200, description: "Its environments.", schema: SandboxEnvironments },
	errors: changeErrors,
});

export const detachSandboxEnvironment = defineRoute({
	operationId: "detachSandboxEnvironment",
	method: "DELETE",
	path: "/sandboxes/{sandboxId}/environments/{environmentId}",
	tag: "environments",
	summary: "Detach an environment from a sandbox",
	description: describe(
		"Takes an environment off a sandbox: its variables are worked out again without it, its protected variables stop",
		"resolving at once and its grants go. Secret files it wrote and repositories it cloned stay.",
		scope("exec"),
	),
	params: SandboxEnvironmentPath,
	answer: { status: 200, description: "Its environments.", schema: SandboxEnvironments },
	errors: readErrors,
});

export const environmentComputeRoutes = {
	listEnvironments,
	createEnvironment,
	getEnvironment,
	updateEnvironment,
	deleteEnvironment,
	setEnvironmentVariable,
	deleteEnvironmentVariable,
	setEnvironmentFile,
	deleteEnvironmentFile,
	putEnvironmentRepos,
	putEnvironmentGrants,
	setEnvironmentGitSigning,
	deleteEnvironmentGitSigning,
	listEgress,
	getSandboxEgress,
	putSandboxGrants,
	listSandboxEnvironments,
	attachSandboxEnvironment,
	detachSandboxEnvironment,
} as const;

// Templates (experimental): microVM profiles, versioned, and the snapshots built from them.

const TEMPLATES = "Experimental: `not_supported` unless the deployment has turned templates on (`KANTEL_TEMPLATES`).";

export const listTemplates = defineRoute({
	operationId: "listTemplates",
	method: "GET",
	path: "/templates",
	tag: "templates",
	summary: "List templates",
	description: describe(
		"The account's templates, oldest first, each with its build. With `baseDigest`, only those built from or pinned to",
		"that base.",
		scope("account:read"),
		TEMPLATES,
	),
	query: ListTemplatesQuery,
	answer: { status: 200, description: "The templates.", schema: TemplateList },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const createTemplate = defineRoute({
	operationId: "createTemplate",
	method: "POST",
	path: "/templates",
	tag: "templates",
	summary: "Create a template",
	description: describe(
		"A template at version 1, named uniquely in the account. Its snapshot builds in the background on each kind of",
		"host the account may use; until one is ready, sandboxes made from it boot its image and run its setup themselves.",
		"A Dockerfile or image reference is built first, on a host that builds custom images: its sandboxes wait for that",
		"build (`unavailable` until then), as nothing else holds the image.",
		scope("account:admin"),
		TEMPLATES,
	),
	body: CreateTemplateBody,
	idempotent: true,
	answer: { status: 201, description: "The template.", schema: Template },
	errors: ["invalid", "forbidden", "conflict", "not_supported"],
});

export const getTemplate = defineRoute({
	operationId: "getTemplate",
	method: "GET",
	path: "/templates/{templateId}",
	tag: "templates",
	summary: "Get a template",
	description: describe("With its build, and how far behind a pinned base is.", scope("account:read"), TEMPLATES),
	params: TemplatePath,
	answer: { status: 200, description: "The template.", schema: Template },
	errors: [...readErrors, "not_supported"],
});

export const updateTemplate = defineRoute({
	operationId: "updateTemplate",
	method: "PATCH",
	path: "/templates/{templateId}",
	tag: "templates",
	summary: "Change a template",
	description: describe(
		"Renames it or changes its description; a new `spec` makes the next version, which builds in the background.",
		"Sandboxes start only from a snapshot of the template's current version, so they boot fresh until it's ready; a",
		"Dockerfile's or image reference's wait for the new version's image to build.",
		scope("account:admin"),
		TEMPLATES,
	),
	params: TemplatePath,
	body: UpdateTemplateBody,
	answer: { status: 200, description: "The template.", schema: Template },
	errors: [...changeErrors, "not_supported"],
});

export const deleteTemplate = defineRoute({
	operationId: "deleteTemplate",
	method: "DELETE",
	path: "/templates/{templateId}",
	tag: "templates",
	summary: "Delete a template",
	description: describe(
		"Deletes it, its versions and its built snapshots. Sandboxes made from it keep running.",
		scope("account:admin"),
		TEMPLATES,
	),
	params: TemplatePath,
	answer: { status: 204, description: "Deleted." },
	errors: [...readErrors, "not_supported"],
});

export const listTemplateVersions = defineRoute({
	operationId: "listTemplateVersions",
	method: "GET",
	path: "/templates/{templateId}/versions",
	tag: "templates",
	summary: "List a template's versions",
	description: describe("Newest first.", scope("account:read"), TEMPLATES),
	params: TemplatePath,
	answer: { status: 200, description: "Its versions.", schema: TemplateVersionList },
	errors: [...readErrors, "not_supported"],
});

export const listTemplateSnapshots = defineRoute({
	operationId: "listTemplateSnapshots",
	method: "GET",
	path: "/templates/{templateId}/snapshots",
	tag: "templates",
	summary: "List a template's snapshots",
	description: describe(
		"Its built snapshots and builds, newest first, discarded ones included: a cache, not the account's snapshots.",
		scope("account:read"),
		TEMPLATES,
	),
	params: TemplatePath,
	answer: { status: 200, description: "Its snapshots.", schema: TemplateSnapshotList },
	errors: [...readErrors, "not_supported"],
});

export const rebuildTemplate = defineRoute({
	operationId: "rebuildTemplate",
	method: "POST",
	path: "/templates/{templateId}/rebuild",
	tag: "templates",
	summary: "Rebuild a template",
	description: describe(
		"Builds its snapshots again, failed ones included. A ready one is kept, stale, and sandboxes go on starting from",
		"it until its replacement is ready, and after a rebuild that fails; with none, they boot fresh until the new ones",
		"are ready, or, for a Dockerfile or image reference, wait for its image to build.",
		scope("account:admin"),
		TEMPLATES,
	),
	params: TemplatePath,
	idempotent: true,
	answer: { status: 200, description: "The template, building.", schema: Template },
	errors: [...readErrors, "not_supported"],
});

export const listTemplateBases = defineRoute({
	operationId: "listTemplateBases",
	method: "GET",
	path: "/template-bases",
	tag: "templates",
	summary: "List base images' channels",
	description: describe(
		"Every base channel templates may follow, with the digests it has published. Any signed-in caller.",
		TEMPLATES,
	),
	answer: { status: 200, description: "The channels.", schema: TemplateBaseList },
	errors: ["not_supported"],
});

export const publishTemplateBase = defineRoute({
	operationId: "publishTemplateBase",
	method: "POST",
	path: "/template-bases",
	tag: "templates",
	summary: "Publish a base image's digest",
	description: describe(
		"Makes `digest` the channel's current one, made if it is new. Every template following the channel rebuilds in",
		"the background; pinned ones don't, and say how far behind they are.",
		SUPER_ADMIN,
		TEMPLATES,
	),
	body: PublishTemplateBaseBody,
	answer: { status: 200, description: "The channel.", schema: TemplateBaseChannel },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const templateRoutes = {
	listTemplates,
	createTemplate,
	getTemplate,
	updateTemplate,
	deleteTemplate,
	listTemplateVersions,
	listTemplateSnapshots,
	rebuildTemplate,
	listTemplateBases,
	publishTemplateBase,
} as const;

// Events, webhooks and telemetry.

export const listEvents = defineRoute({
	operationId: "listEvents",
	method: "GET",
	path: "/events",
	tag: "events",
	summary: "List events",
	description: describe(
		"The account's events, newest first: what webhooks deliver, and a sandbox's history with `sandboxId`.",
		scope("sandboxes:read"),
	),
	query: ListEventsQuery,
	answer: { status: 200, description: "A page of events.", schema: EventPage },
	errors: ["invalid", "forbidden"],
});

export const listWebhooks = defineRoute({
	operationId: "listWebhooks",
	method: "GET",
	path: "/webhooks",
	tag: "webhooks",
	summary: "List webhooks",
	description: describe(scope("account:admin")),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The webhooks.", schema: WebhookList },
	errors: ["invalid", "forbidden"],
});

export const createWebhook = defineRoute({
	operationId: "createWebhook",
	method: "POST",
	path: "/webhooks",
	tag: "webhooks",
	summary: "Create a webhook",
	description: describe("Its signing secret is answered once.", scope("account:admin")),
	body: CreateWebhookBody,
	idempotent: true,
	answer: { status: 201, description: "The webhook and its signing secret.", schema: WebhookWithSecret },
	errors: ["invalid", "forbidden", "exhausted"],
});

export const getWebhook = defineRoute({
	operationId: "getWebhook",
	method: "GET",
	path: "/webhooks/{webhookId}",
	tag: "webhooks",
	summary: "Get a webhook",
	description: describe(scope("account:admin")),
	params: WebhookPath,
	answer: { status: 200, description: "The webhook.", schema: Webhook },
	errors: readErrors,
});

export const updateWebhook = defineRoute({
	operationId: "updateWebhook",
	method: "PATCH",
	path: "/webhooks/{webhookId}",
	tag: "webhooks",
	summary: "Change a webhook",
	description: describe(scope("account:admin")),
	params: WebhookPath,
	body: UpdateWebhookBody,
	answer: { status: 200, description: "The webhook.", schema: Webhook },
	errors: changeErrors,
});

export const deleteWebhook = defineRoute({
	operationId: "deleteWebhook",
	method: "DELETE",
	path: "/webhooks/{webhookId}",
	tag: "webhooks",
	summary: "Delete a webhook",
	description: describe("Its queued deliveries are dropped.", scope("account:admin")),
	params: WebhookPath,
	answer: { status: 204, description: "Deleted." },
	errors: readErrors,
});

export const rotateWebhookSecret = defineRoute({
	operationId: "rotateWebhookSecret",
	method: "POST",
	path: "/webhooks/{webhookId}/rotate",
	tag: "webhooks",
	summary: "Rotate a webhook's signing secret",
	description: describe(
		"Deliveries are signed with the new secret from now; one already under way may carry the old signature.",
		scope("account:admin"),
	),
	params: WebhookPath,
	idempotent: true,
	answer: { status: 200, description: "The webhook and its new secret.", schema: WebhookWithSecret },
	errors: readErrors,
});

export const testWebhook = defineRoute({
	operationId: "testWebhook",
	method: "POST",
	path: "/webhooks/{webhookId}/test",
	tag: "webhooks",
	summary: "Send a test delivery",
	description: describe("Sends a signed `sandbox.created` event for a made-up sandbox now.", scope("account:admin")),
	params: WebhookPath,
	answer: { status: 200, description: "The delivery, made.", schema: WebhookDelivery },
	errors: readErrors,
});

export const listWebhookDeliveries = defineRoute({
	operationId: "listWebhookDeliveries",
	method: "GET",
	path: "/webhooks/{webhookId}/deliveries",
	tag: "webhooks",
	summary: "List a webhook's deliveries",
	description: describe("The last 30 days, newest first.", scope("account:admin")),
	params: WebhookPath,
	query: PageQueryCompute,
	answer: { status: 200, description: "A page of deliveries.", schema: WebhookDeliveryPage },
	errors: readErrors,
});

export const getTelemetry = defineRoute({
	operationId: "getTelemetry",
	method: "GET",
	path: "/telemetry",
	tag: "telemetry",
	summary: "Get the OpenTelemetry export",
	description: describe("Absent: `not_found`.", scope("account:admin")),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The export.", schema: TelemetryExport },
	errors: readErrors,
});

export const putTelemetry = defineRoute({
	operationId: "putTelemetry",
	method: "PUT",
	path: "/telemetry",
	tag: "telemetry",
	summary: "Set the OpenTelemetry export",
	description: describe(
		"Sets or replaces the account's one OTLP/HTTP endpoint, sends an empty export to test it, and answers what the",
		"collector said. Header values are kept encrypted and never shown again.",
		scope("account:admin"),
	),
	body: PutTelemetryBody,
	answer: { status: 200, description: "The export and its test.", schema: TelemetryTest },
	errors: ["invalid", "forbidden"],
});

export const deleteTelemetry = defineRoute({
	operationId: "deleteTelemetry",
	method: "DELETE",
	path: "/telemetry",
	tag: "telemetry",
	summary: "Remove the OpenTelemetry export",
	description: describe(scope("account:admin")),
	query: AccountScopedQuery,
	answer: { status: 204, description: "Removed." },
	errors: ["invalid", "forbidden"],
});

export const watchEvents = defineRoute({
	operationId: "watchEvents",
	method: "GET",
	path: "/events/live",
	tag: "events",
	summary: "Watch sandboxes live",
	description: describe(
		"Server-sent events, one frame each, as the account's sandboxes change state: who changed one makes no difference " +
			"(the console, the CLI, the API or an SDK, an auto-stop, a host). First a `hello`, then a `sandbox` frame as each " +
			"sandbox the caller may see changes, and a `hello` again where some may have been missed. A comment line every " +
			"25 s keeps it open: when nothing has come for a minute, it is dead. The server ends it after 10 minutes, with an " +
			"`end` frame, once the caller may no longer watch, or when the caller has stopped reading it: reconnect, with the " +
			"`end`'s `position` if it had one, and read what you show again on each `hello` that isn't `resumed`.",
		scope("sandboxes:read"),
	),
	query: WatchEventsQuery,
	answer: { status: 200, description: "The account's live changes." },
	stream: { frame: LiveFrame, eventsOnly: true },
	errors: ["invalid", "forbidden"],
});

export const eventRoutes = { listEvents, watchEvents } as const;
// Sticky disks.

const STICKY_OFF = "`not_supported` while sticky disks are off (`KANTEL_STICKY_DISKS=experimental`).";

export const listStickyDisks = defineRoute({
	operationId: "listStickyDisks",
	method: "GET",
	path: "/sticky-disks",
	tag: "sticky-disks",
	summary: "List sticky disks",
	description: describe(STICKY_OFF, scope("account:read")),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The account's sticky disks.", schema: StickyDiskList },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const createStickyDisk = defineRoute({
	operationId: "createStickyDisk",
	method: "POST",
	path: "/sticky-disks",
	tag: "sticky-disks",
	summary: "Create a sticky disk",
	description: describe(
		"An empty disk until its first commit. Attach it to a microVM with `stickyDisks` in a create.",
		STICKY_OFF,
		scope("account:admin"),
	),
	body: CreateStickyDiskBody,
	idempotent: true,
	answer: { status: 201, description: "The sticky disk.", schema: StickyDisk },
	errors: ["invalid", "forbidden", "conflict", "not_supported"],
});

export const getStickyDisk = defineRoute({
	operationId: "getStickyDisk",
	method: "GET",
	path: "/sticky-disks/{stickyDiskId}",
	tag: "sticky-disks",
	summary: "Get a sticky disk",
	description: describe("With its newest versions.", scope("account:read")),
	params: StickyDiskPath,
	answer: { status: 200, description: "The sticky disk.", schema: StickyDisk },
	errors: [...readErrors, "not_supported"],
});

export const deleteStickyDisk = defineRoute({
	operationId: "deleteStickyDisk",
	method: "DELETE",
	path: "/sticky-disks/{stickyDiskId}",
	tag: "sticky-disks",
	summary: "Delete a sticky disk",
	description: describe(
		"Its versions go from every host. Sandboxes with a copy keep it until they are deleted.",
		scope("account:admin"),
	),
	params: StickyDiskPath,
	answer: { status: 204, description: "Deleted." },
	errors: [...readErrors, "not_supported"],
});

export const commitStickyDisk = defineRoute({
	operationId: "commitStickyDisk",
	method: "POST",
	path: "/sandboxes/{sandboxId}/sticky-disks/{stickyDiskId}/commit",
	tag: "sticky-disks",
	summary: "Commit a sandbox's copy of a sticky disk",
	description: describe(
		"Makes the sandbox's copy, as it is now, the disk's next version: later sandboxes on its host start from it. The",
		"sandbox must be running; its filesystem is frozen for the moment the copy takes. Commit only from sandboxes you",
		"trust: every later sandbox reads what this one wrote.",
		scope("snapshots:write"),
	),
	params: CommitStickyDiskPath,
	answer: { status: 201, description: "The new version.", schema: StickyDiskVersion },
	errors: [...lifecycleErrors],
});

export const stickyDiskRoutes = {
	listStickyDisks,
	createStickyDisk,
	getStickyDisk,
	deleteStickyDisk,
	commitStickyDisk,
} as const;

// GitHub Actions runners.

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

export const webhookRoutes = {
	listWebhooks,
	createWebhook,
	getWebhook,
	updateWebhook,
	deleteWebhook,
	rotateWebhookSecret,
	testWebhook,
	listWebhookDeliveries,
} as const;
export const telemetryRoutes = { getTelemetry, putTelemetry, deleteTelemetry } as const;

// Hosts: the deployment's super-admins only. The host agent's own protocol is not part of the public API.

export const listHosts = defineRoute({
	operationId: "listHosts",
	method: "GET",
	path: "/admin/hosts",
	tag: "hosts",
	summary: "List hosts",
	description: describe("Every host that has joined, revoked ones included.", SUPER_ADMIN),
	answer: { status: 200, description: "The hosts.", schema: HostList },
	errors: ["forbidden"],
});

export const getHost = defineRoute({
	operationId: "getHost",
	method: "GET",
	path: "/admin/hosts/{hostId}",
	tag: "hosts",
	summary: "Get a host",
	description: describe(SUPER_ADMIN),
	params: HostPath,
	answer: { status: 200, description: "The host.", schema: Host },
	errors: readErrors,
});

export const updateHost = defineRoute({
	operationId: "updateHost",
	method: "PATCH",
	path: "/admin/hosts/{hostId}",
	tag: "hosts",
	summary: "Change a host",
	description: describe(
		"Renames it, replaces its labels, drains it, moves it to another pool (a drained host with no sandboxes), or sets",
		"its limit on each account's saved snapshots.",
		SUPER_ADMIN,
	),
	params: HostPath,
	body: UpdateHostBody,
	answer: { status: 200, description: "The host.", schema: Host },
	errors: changeErrors,
});

export const revokeHost = defineRoute({
	operationId: "revokeHost",
	method: "DELETE",
	path: "/admin/hosts/{hostId}",
	tag: "hosts",
	summary: "Revoke a host",
	description: describe(
		"Revokes its credential and closes its connection. Its sandboxes keep their disks but can't be reached until it",
		"joins again. `unavailable`, and not revoked, when its credential is kept by a part of the deployment that is",
		"off (an account's own host, with account hosts switched off).",
		SUPER_ADMIN,
	),
	params: HostPath,
	answer: { status: 200, description: "The host, revoked.", schema: Host },
	errors: [...readErrors, "unavailable"],
});

export const updateHostAgent = defineRoute({
	operationId: "updateHostAgent",
	method: "POST",
	path: "/admin/hosts/{hostId}/update",
	tag: "hosts",
	summary: "Update a host's agent",
	description: describe(
		"Asks the host to update its host agent to `latestVersion`, which it does when `updateAvailable` says so: it",
		"fetches that release's `kantel-host`, checks it against the release's `SHA256SUMS` and restarts into it. Its",
		"sandboxes keep running, but connections to them through Kantel (SSH, terminals, ports) drop for the few seconds",
		"it takes to connect again. Answers once the host has the new binary, with `updating` set until it connects on",
		"it. `conflict` when it's revoked or already up to date, `unavailable` when it isn't connected or the latest",
		"release can't be read, and `not_supported` when the host refuses.",
		SUPER_ADMIN,
	),
	params: HostPath,
	answer: { status: 200, description: "The host, updating.", schema: Host },
	errors: [...readErrors, "conflict", "unavailable", "not_supported"],
});

export const startHostEvacuation = defineRoute({
	operationId: "startHostEvacuation",
	method: "POST",
	path: "/admin/hosts/{hostId}/evacuation",
	tag: "hosts",
	summary: "Move every sandbox off a host",
	description: describe(
		"It drains the host first, where it isn't draining yet, then moves each running, stopped and paused sandbox on it",
		"to another host in its pool, two at a time, each as `POST /sandboxes/{sandboxId}/move` does by default: its memory",
		"kept where the hosts' CPU and runtime match, restarted otherwise. A stopped sandbox boots on its new host, as a moved",
		"one does. Those that can't move (an isolate, one kept to its host by its create, one in error, one no other host in",
		"its pool can take) are skipped with the reason; a move that fails leaves its sandbox where it was, with the reason.",
		"It carries on across a control plane restart. Undrain the host to stop it: a move under way finishes. Asked again",
		"while one is running, it answers that one; after one has ended, it begins again with the sandboxes still there.",
		"`conflict` when the host is revoked, `unavailable` while it isn't connected, `not_supported` where the",
		"deployment's hosts don't move sandboxes.",
		SUPER_ADMIN,
	),
	params: HostPath,
	answer: { status: 200, description: "The evacuation, under way.", schema: HostEvacuation },
	errors: lifecycleErrors,
});

export const getHostEvacuation = defineRoute({
	operationId: "getHostEvacuation",
	method: "GET",
	path: "/admin/hosts/{hostId}/evacuation",
	tag: "hosts",
	summary: "Get a host's evacuation",
	description: describe(
		"How far its last evacuation has got: each sandbox's state, where it went, and why one was skipped or failed.",
		"`not_found` when it has had none.",
		SUPER_ADMIN,
	),
	params: HostPath,
	answer: { status: 200, description: "The evacuation.", schema: HostEvacuation },
	errors: readErrors,
});

export const fetchHostStickyDisk = defineRoute({
	operationId: "fetchHostStickyDisk",
	method: "POST",
	path: "/admin/hosts/{hostId}/sticky-disk-fetches",
	tag: "hosts",
	summary: "Fetch a sticky disk version onto a host",
	description: describe(
		"Has the host fetch a version of a sticky disk from the hosts in its pool that hold it, over the pool's mesh",
		"(its pool needs sync on). The host moves only the blocks that differ from the newest version of the disk it",
		"holds, and lists the version among its sticky disks once it has it. Answers once the fetch has started.",
		"`not_found` for a disk or version the catalogue doesn't have, or one the host may not hold (another account's, or",
		"a disk of another pool);",
		"`conflict` when no other host in its pool holds it, or the host is revoked; `not_supported` when the host doesn't",
		"fetch from its peers (an older kantel-host) or the deployment can't sign fetch grants; `unavailable` while it's",
		"away. Experimental.",
		SUPER_ADMIN,
	),
	params: HostPath,
	body: FetchHostStickyDiskBody,
	answer: { status: 204, description: "The fetch has started." },
	errors: lifecycleErrors,
});

export const fetchHostSnapshot = defineRoute({
	operationId: "fetchHostSnapshot",
	method: "POST",
	path: "/admin/hosts/{hostId}/snapshot-fetches",
	tag: "hosts",
	summary: "Fetch a saved snapshot onto a host",
	description: describe(
		"Has the host fetch a copy of a saved snapshot from the hosts in its pool that hold it, over the pool's mesh (its",
		"pool needs sync on). The host first makes sure it has the root image the snapshot's disk is a layer over (the host",
		"image version, downloaded from its release, or the template's root filesystem, fetched from a peer), then fetches",
		"the disk, and the memory too only when its CPU and runtime match the ones the snapshot was made on; otherwise its",
		"copy boots on its disk. It lists the snapshot among its holdings once it has it. Answers once the fetch has started.",
		"`not_found` for a snapshot that isn't a saved one, or one the host may not hold (another account's, or of another",
		"pool); `conflict` when no other host in its pool holds it, or the host is revoked; `not_supported` when the host",
		"doesn't fetch snapshots from its peers (an older kantel-host) or the deployment can't sign fetch grants;",
		"`unavailable` while it's away. Experimental.",
		SUPER_ADMIN,
	),
	params: HostPath,
	body: FetchHostSnapshotBody,
	answer: { status: 204, description: "The fetch has started." },
	errors: lifecycleErrors,
});

export const checkHostUpdates = defineRoute({
	operationId: "checkHostUpdates",
	method: "POST",
	path: "/admin/hosts/check-for-updates",
	tag: "hosts",
	summary: "Check for host updates",
	description: describe(
		"Reads Kantel's latest kantel-host release again now, rather than within the hour, so hosts behind a release",
		"just published show `updateAvailable` at once. It reads the release itself and names no version. At most one",
		"check every 30 seconds: within that, `checked` is false and nothing more is read. `not_supported` when the",
		"deployment sets the version hosts run (`KANTEL_HOST_VERSION`) or reads no release, `unavailable` when the",
		"release can't be read.",
		SUPER_ADMIN,
	),
	answer: { status: 200, description: "What the check found.", schema: HostReleaseCheck },
	errors: ["forbidden", "unavailable", "not_supported"],
});

export const createHostJoinToken = defineRoute({
	operationId: "createHostJoinToken",
	method: "POST",
	path: "/admin/hosts/join-tokens",
	tag: "hosts",
	summary: "Make a host join token",
	description: describe(
		"A one-use token, shown once, and the one-line command that installs the host agent on a Linux machine and joins",
		"it with the token.",
		SUPER_ADMIN,
	),
	body: CreateHostJoinTokenBody,
	idempotent: true,
	answer: { status: 201, description: "The token and its command.", schema: HostJoinToken },
	errors: ["invalid", "forbidden"],
});

export const getHostUsage = defineRoute({
	operationId: "getHostUsage",
	method: "GET",
	path: "/admin/hosts/{hostId}/usage",
	tag: "hosts",
	summary: "Get a host's usage",
	description: describe(
		"Its CPU, memory and disk as it reported them, every 5 seconds over the last hour. Poll with `since` set to the",
		"last point's `at` for only the newer points.",
		SUPER_ADMIN,
	),
	params: HostPath,
	query: HostUsageQuery,
	answer: { status: 200, description: "The host's readings.", schema: HostUsage },
	errors: readErrors,
});

export const getPublicUrl = defineRoute({
	operationId: "getPublicUrl",
	method: "GET",
	path: "/admin/public-url",
	tag: "hosts",
	summary: "Get the public URL",
	description: describe(
		"Where hosts reach this control plane: the address join commands give them, and whether only a host on the same",
		"machine could use it.",
		SUPER_ADMIN,
	),
	answer: { status: 200, description: "The public URL.", schema: PublicUrl },
	errors: ["forbidden"],
});

export const setPublicUrl = defineRoute({
	operationId: "setPublicUrl",
	method: "PUT",
	path: "/admin/public-url",
	tag: "hosts",
	summary: "Set the public URL",
	description: describe(
		"Sets where hosts reach this control plane, for the join commands made from now on, ahead of the deployment's own",
		"`KANTEL_PUBLIC_URL`. `null` goes back to the deployment's own. Hosts that have joined keep the address they",
		"joined with.",
		SUPER_ADMIN,
	),
	body: SetPublicUrlBody,
	answer: { status: 200, description: "The public URL.", schema: PublicUrl },
	errors: ["invalid", "forbidden"],
});

// The grant key: what the control plane signs fetch grants with (docs/design/disk-store.md, 2c).

const GRANT_KEYS =
	"`not_supported` when the deployment has no grant key: sticky disks are off, or there is no secrets key " +
	"(`KANTEL_SECRETS_KEY`) to keep one.";

export const getGrantKeys = defineRoute({
	operationId: "getGrantKeys",
	method: "GET",
	path: "/admin/grant-key",
	tag: "hosts",
	summary: "Get the grant keys",
	description: describe(
		"The Ed25519 key the control plane signs hosts' fetch grants with, made on first use; the key a rotation made, until",
		"it begins signing; and the keys rotated out that hosts still accept. Only public keys: private keys are kept sealed",
		"and never shown.",
		GRANT_KEYS,
		SUPER_ADMIN,
	),
	answer: { status: 200, description: "The grant keys.", schema: GrantKeys },
	errors: ["forbidden", "unavailable", "not_supported"],
});

export const rotateGrantKey = defineRoute({
	operationId: "rotateGrantKey",
	method: "POST",
	path: "/admin/grant-key/rotate",
	tag: "hosts",
	summary: "Rotate the grant key",
	description: describe(
		"Makes a new grant key and sends connected hosts their welcome again with it (`next`). It signs grants from 3",
		"minutes on, once every connected host has it, and the key it replaces is still accepted for 16 minutes after that,",
		"a grant's lifetime and a minute, so fetches under way finish. Hosts too old to hold more than one key take the new",
		"one when it begins signing, and fetch again with a new grant one the old key signed. Each call rotates again: a",
		"key published and not yet signing is replaced.",
		GRANT_KEYS,
		SUPER_ADMIN,
	),
	answer: { status: 200, description: "The grant keys after the rotation.", schema: GrantKeys },
	errors: ["forbidden", "unavailable", "not_supported"],
});

// Pools: sets of hosts, each host in exactly one, where sandboxes are placed (docs/design/disk-store.md, "Pools").

const POOL_MOVE =
	"A host is moved between pools with `pool` on a host's change, once it is drained and has no sandboxes.";

export const listPools = defineRoute({
	operationId: "listPools",
	method: "GET",
	path: "/admin/pools",
	tag: "hosts",
	summary: "List the deployment's pools",
	description: describe(
		"The pools the deployment's shared hosts are in, the default first made if there is none yet.",
		SUPER_ADMIN,
	),
	answer: { status: 200, description: "The pools.", schema: PoolList },
	errors: ["forbidden"],
});

export const createPool = defineRoute({
	operationId: "createPool",
	method: "POST",
	path: "/admin/pools",
	tag: "hosts",
	summary: "Make a pool of shared hosts",
	description: describe(
		"An empty pool, for join tokens and moves to put shared hosts in. `conflict` when the name is taken.",
		POOL_MOVE,
		SUPER_ADMIN,
	),
	body: CreatePoolBody,
	idempotent: true,
	answer: { status: 201, description: "The pool.", schema: Pool },
	errors: ["invalid", "forbidden", "conflict"],
});

export const updatePool = defineRoute({
	operationId: "updatePool",
	method: "PATCH",
	path: "/admin/pools/{poolId}",
	tag: "hosts",
	summary: "Change a pool of shared hosts",
	description: describe("Renames it, or makes it the deployment's default pool.", SUPER_ADMIN),
	params: PoolPath,
	body: UpdatePoolBody,
	answer: { status: 200, description: "The pool.", schema: Pool },
	errors: changeErrors,
});

export const deletePool = defineRoute({
	operationId: "deletePool",
	method: "DELETE",
	path: "/admin/pools/{poolId}",
	tag: "hosts",
	summary: "Delete a pool of shared hosts",
	description: describe("Only an empty pool that isn't the default: `conflict` while a host is in it.", SUPER_ADMIN),
	params: PoolPath,
	answer: { status: 204, description: "Deleted." },
	errors: changeErrors,
});

export const hostRoutes = {
	listHosts,
	createHostJoinToken,
	getHost,
	getHostUsage,
	updateHost,
	updateHostAgent,
	startHostEvacuation,
	getHostEvacuation,
	fetchHostStickyDisk,
	fetchHostSnapshot,
	checkHostUpdates,
	revokeHost,
	getPublicUrl,
	setPublicUrl,
	getGrantKeys,
	rotateGrantKey,
	listPools,
	createPool,
	updatePool,
	deletePool,
} as const;

// Kantel's base images and how far behind each is (image patching, experimental): the deployment's super-admins only.

export const listBaseImages = defineRoute({
	operationId: "listBaseImages",
	method: "GET",
	path: "/admin/hosts/images",
	tag: "hosts",
	summary: "List base images",
	description: describe(
		"Kantel's base images as the index its build publishes them: each image's latest version on the `stable` channel,",
		"its newest versions and what their CVE scans found, and the templates built on them. An index that can't be read",
		"is answered as `error`, with no images.",
		SUPER_ADMIN,
		IMAGE_PATCHING,
	),
	answer: { status: 200, description: "The base images.", schema: BaseImageList },
	errors: ["forbidden", "not_supported"],
});

export const baseImageRoutes = { listBaseImages } as const;

// An account's own hosts, added by its people rather than by the deployment's super-admin. Only that account's
// sandboxes run on them. Experimental: a deployment serves these only with KANTEL_ACCOUNT_HOSTS=experimental, and
// answers `not_supported` otherwise.

const ACCOUNT_HOSTS =
	"Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`).";

export const createAccountJoinToken = defineRoute({
	operationId: "createAccountJoinToken",
	method: "POST",
	path: "/hosts/join-tokens",
	tag: "account-hosts",
	summary: "Make a join token for one of your own hosts",
	description: describe(
		"A one-use token, shown once, and the one-line command that installs the host agent on a Linux machine and joins",
		"it to the account (the caller's personal account unless `account` names an organisation). The host dials out",
		"to this deployment and keeps the connection open, so it needs no inbound port. Once it has joined, the account's",
		"new sandboxes go on its own hosts, and no other account's sandboxes ever do.",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	body: CreateAccountJoinTokenBody,
	idempotent: true,
	answer: { status: 201, description: "The token and its command.", schema: AccountJoinToken },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const listAccountHosts = defineRoute({
	operationId: "listAccountHosts",
	method: "GET",
	path: "/hosts",
	tag: "account-hosts",
	summary: "List an account's hosts",
	description: describe(
		"The hosts joined to the account, revoked ones included. The deployment's shared hosts aren't listed.",
		scope("account:read"),
		ACCOUNT_HOSTS,
	),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The hosts.", schema: HostList },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const getAccountHost = defineRoute({
	operationId: "getAccountHost",
	method: "GET",
	path: "/hosts/{hostId}",
	tag: "account-hosts",
	summary: "Get one of an account's hosts",
	description: describe(scope("account:read"), ACCOUNT_HOSTS),
	params: HostPath,
	answer: { status: 200, description: "The host.", schema: Host },
	errors: [...readErrors, "not_supported"],
});

export const getAccountHostUsage = defineRoute({
	operationId: "getAccountHostUsage",
	method: "GET",
	path: "/hosts/{hostId}/usage",
	tag: "account-hosts",
	summary: "Get one of an account's hosts' usage",
	description: describe(
		"Its CPU, memory and disk as it reported them, every 5 seconds over the last hour. Poll with `since` set to the",
		"last point's `at` for only the newer points.",
		scope("account:read"),
		ACCOUNT_HOSTS,
	),
	params: HostPath,
	query: HostUsageQuery,
	answer: { status: 200, description: "The host's readings.", schema: HostUsage },
	errors: [...readErrors, "not_supported"],
});

export const listHostUsage = defineRoute({
	operationId: "listHostUsage",
	method: "GET",
	path: "/host-usage",
	tag: "account-hosts",
	summary: "Get several hosts' usage",
	description: describe(
		"`getAccountHostUsage` for each host named, in one call; for a super-admin (scope `hosts:admin`), any host. One the",
		"caller may not see is left out.",
		scope("account:read"),
	),
	query: HostReadingsQuery,
	answer: { status: 200, description: "The hosts' readings.", schema: HostUsageList },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const updateAccountHost = defineRoute({
	operationId: "updateAccountHost",
	method: "PATCH",
	path: "/hosts/{hostId}",
	tag: "account-hosts",
	summary: "Change one of an account's hosts",
	description: describe(
		"Renames it, replaces its labels, drains it, moves it to another pool (a drained host with no sandboxes), or sets",
		"its limit on each account's saved snapshots.",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	params: HostPath,
	body: UpdateHostBody,
	answer: { status: 200, description: "The host.", schema: Host },
	errors: [...changeErrors, "not_supported"],
});

export const updateAccountHostAgent = defineRoute({
	operationId: "updateAccountHostAgent",
	method: "POST",
	path: "/hosts/{hostId}/update",
	tag: "account-hosts",
	summary: "Update the agent of one of an account's hosts",
	description: describe(
		"Asks the host to update its host agent to `latestVersion`, which it does when `updateAvailable` says so: it",
		"fetches that release's `kantel-host`, checks it against the release's `SHA256SUMS` and restarts into it. Its",
		"sandboxes keep running, but connections to them through Kantel (SSH, terminals, ports) drop for the few seconds",
		"it takes to connect again. Answers once the host has the new binary, with `updating` set until it connects on",
		"it. `conflict` when it's revoked or already up to date, `unavailable` when it isn't connected or the latest",
		"release can't be read, and `not_supported` when the host refuses.",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	params: HostPath,
	answer: { status: 200, description: "The host, updating.", schema: Host },
	errors: [...readErrors, "conflict", "unavailable", "not_supported"],
});

export const startAccountHostEvacuation = defineRoute({
	operationId: "startAccountHostEvacuation",
	method: "POST",
	path: "/hosts/{hostId}/evacuation",
	tag: "account-hosts",
	summary: "Move every sandbox off one of an account's hosts",
	description: describe(
		"It drains the host first, where it isn't draining yet, then moves each running, stopped and paused sandbox on it",
		"to another host in its pool, two at a time, each as `POST /sandboxes/{sandboxId}/move` does by default: its memory",
		"kept where the hosts' CPU and runtime match, restarted otherwise. A stopped sandbox boots on its new host, as a moved",
		"one does. Those that can't move (an isolate, one kept to its host by its create, one in error, one no other host in",
		"its pool can take) are skipped with the reason; a move that fails leaves its sandbox where it was, with the reason.",
		"It carries on across a control plane restart. Undrain the host to stop it: a move under way finishes. Asked again",
		"while one is running, it answers that one; after one has ended, it begins again with the sandboxes still there.",
		"`conflict` when the host is revoked, `unavailable` while it isn't connected, `not_supported` where the",
		"deployment's hosts don't move sandboxes.",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	params: HostPath,
	answer: { status: 200, description: "The evacuation, under way.", schema: HostEvacuation },
	errors: lifecycleErrors,
});

export const getAccountHostEvacuation = defineRoute({
	operationId: "getAccountHostEvacuation",
	method: "GET",
	path: "/hosts/{hostId}/evacuation",
	tag: "account-hosts",
	summary: "Get the evacuation of one of an account's hosts",
	description: describe(
		"How far its last evacuation has got: each sandbox's state, where it went, and why one was skipped or failed.",
		"`not_found` when it has had none.",
		scope("account:read"),
		ACCOUNT_HOSTS,
	),
	params: HostPath,
	answer: { status: 200, description: "The evacuation.", schema: HostEvacuation },
	errors: [...readErrors, "not_supported"],
});

export const removeAccountHost = defineRoute({
	operationId: "removeAccountHost",
	method: "DELETE",
	path: "/hosts/{hostId}",
	tag: "account-hosts",
	summary: "Remove one of an account's hosts",
	description: describe(
		"Revokes its credential and closes its connection. Its sandboxes keep their disks but can't be reached until it",
		"joins again. Run `sudo kantel-host uninstall` on the machine to take the agent off it.",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	params: HostPath,
	answer: { status: 200, description: "The host, revoked.", schema: Host },
	errors: [...readErrors, "not_supported"],
});

export const listAccountPools = defineRoute({
	operationId: "listAccountPools",
	method: "GET",
	path: "/pools",
	tag: "account-hosts",
	summary: "List an account's pools",
	description: describe(
		"The pools the account's own hosts are in, the default first made if there is none yet.",
		scope("account:read"),
		ACCOUNT_HOSTS,
	),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The pools.", schema: PoolList },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const createAccountPool = defineRoute({
	operationId: "createAccountPool",
	method: "POST",
	path: "/pools",
	tag: "account-hosts",
	summary: "Make a pool of an account's hosts",
	description: describe(
		"An empty pool, for join tokens and moves to put the account's hosts in. `conflict` when the account has a pool",
		"of that name.",
		POOL_MOVE,
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	body: CreateAccountPoolBody,
	idempotent: true,
	answer: { status: 201, description: "The pool.", schema: Pool },
	errors: ["invalid", "forbidden", "conflict", "not_supported"],
});

export const updateAccountPool = defineRoute({
	operationId: "updateAccountPool",
	method: "PATCH",
	path: "/pools/{poolId}",
	tag: "account-hosts",
	summary: "Change one of an account's pools",
	description: describe(
		"Renames it, or makes it the account's default pool. A name is looked for in the caller's own account (its",
		"personal account, or an API key's).",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	params: PoolPath,
	body: UpdatePoolBody,
	answer: { status: 200, description: "The pool.", schema: Pool },
	errors: [...changeErrors, "not_supported"],
});

export const deleteAccountPool = defineRoute({
	operationId: "deleteAccountPool",
	method: "DELETE",
	path: "/pools/{poolId}",
	tag: "account-hosts",
	summary: "Delete one of an account's pools",
	description: describe(
		"Only an empty pool that isn't the default: `conflict` while a host is in it.",
		scope("account:admin"),
		ACCOUNT_HOSTS,
	),
	params: PoolPath,
	answer: { status: 204, description: "Deleted." },
	errors: [...changeErrors, "not_supported"],
});

// Bundles and bucket sources: what mounts are made from (experimental, behind the deployment's KANTEL_MOUNTS switch).

export const uploadBundle = defineRoute({
	operationId: "uploadBundle",
	method: "POST",
	path: "/bundles",
	tag: "mounts",
	summary: "Upload a bundle",
	description: describe(
		"Stores a tar of files once in the account (the caller's personal account unless `account` names an",
		"organisation), named by its SHA-256, for sandboxes to mount read-only (`mounts` on create). Uploading a tar the",
		"account has already is answered with that bundle (200), and stores nothing again. With `digest`, bytes that",
		"don't match are refused.",
		scope("sandboxes:write"),
		MOUNTS,
	),
	query: UploadBundleQuery,
	rawBody: { media: ["application/x-tar"], description: "The tar, as it is: not gzipped." },
	answer: { status: 201, description: "The bundle, stored.", schema: Bundle },
	otherAnswers: [{ status: 200, description: "The account had it already.", schema: Bundle }],
	errors: ["invalid", "forbidden", "not_supported"],
});

export const listBundles = defineRoute({
	operationId: "listBundles",
	method: "GET",
	path: "/bundles",
	tag: "mounts",
	summary: "List bundles",
	description: describe("The account's bundles, newest first.", scope("sandboxes:read"), MOUNTS),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The bundles.", schema: BundleList },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const getBundle = defineRoute({
	operationId: "getBundle",
	method: "GET",
	path: "/bundles/{digest}",
	tag: "mounts",
	summary: "Get a bundle",
	description: describe(scope("sandboxes:read"), MOUNTS),
	params: BundlePath,
	query: AccountScopedQuery,
	answer: { status: 200, description: "The bundle.", schema: Bundle },
	errors: [...readErrors, "not_supported"],
});

export const deleteBundle = defineRoute({
	operationId: "deleteBundle",
	method: "DELETE",
	path: "/bundles/{digest}",
	tag: "mounts",
	summary: "Delete a bundle",
	description: describe(
		"Removes it from the account. Refused (`conflict`) while a sandbox of the account that still exists mounts it,",
		"stopped ones included, since they mount it again when they start: delete those sandboxes first.",
		scope("sandboxes:write"),
		MOUNTS,
	),
	params: BundlePath,
	query: AccountScopedQuery,
	answer: { status: 204, description: "Deleted." },
	errors: [...changeErrors, "not_supported"],
});

export const createBucketSource = defineRoute({
	operationId: "createBucketSource",
	method: "POST",
	path: "/bucket-sources",
	tag: "mounts",
	summary: "Create a bucket source",
	description: describe(
		"A bucket the account's sandboxes may mount prefixes or manifests of (`mounts` on create), with the credentials",
		"that read it.",
		"The credentials are kept encrypted and never shown again; only the host of a sandbox that mounts the bucket is",
		"given them, and never the sandbox. Credentials need the deployment's secrets key (`not_supported` without one).",
		scope("account:admin"),
		MOUNTS,
	),
	body: CreateBucketSourceBody,
	idempotent: true,
	answer: { status: 201, description: "The bucket source.", schema: BucketSource },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const listBucketSources = defineRoute({
	operationId: "listBucketSources",
	method: "GET",
	path: "/bucket-sources",
	tag: "mounts",
	summary: "List bucket sources",
	description: describe("The account's bucket sources, oldest first.", scope("account:read"), MOUNTS),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The bucket sources.", schema: BucketSourceList },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const getBucketSource = defineRoute({
	operationId: "getBucketSource",
	method: "GET",
	path: "/bucket-sources/{bucketSourceId}",
	tag: "mounts",
	summary: "Get a bucket source",
	description: describe("Never its credentials.", scope("account:read"), MOUNTS),
	params: BucketSourcePath,
	answer: { status: 200, description: "The bucket source.", schema: BucketSource },
	errors: [...readErrors, "not_supported"],
});

export const setBucketSourceCredentials = defineRoute({
	operationId: "setBucketSourceCredentials",
	method: "PUT",
	path: "/bucket-sources/{bucketSourceId}/credentials",
	tag: "mounts",
	summary: "Replace a bucket source's credentials",
	description: describe(
		"Replaces the credentials that read the bucket, such as a short-lived token before it expires: hosts take the",
		"new ones the next time they ask for the source, which is within ten minutes, and from a minute before the old",
		"ones' `expiresAt`. Files already read stay in the host's cache. Credentials already past their `expiresAt` are",
		"`invalid`, and an access token is for a `gcs` source only. Needs the deployment's secrets key (`not_supported`",
		"without one).",
		scope("account:admin"),
		MOUNTS,
	),
	params: BucketSourcePath,
	body: SetBucketSourceCredentialsBody,
	answer: { status: 200, description: "The bucket source.", schema: BucketSource },
	errors: [...changeErrors, "not_supported"],
});

export const deleteBucketSource = defineRoute({
	operationId: "deleteBucketSource",
	method: "DELETE",
	path: "/bucket-sources/{bucketSourceId}",
	tag: "mounts",
	summary: "Delete a bucket source",
	description: describe(
		"Removes it and its credentials. Refused (`conflict`) while a sandbox of the account that still exists mounts it,",
		"stopped ones included: delete those sandboxes first.",
		scope("account:admin"),
		MOUNTS,
	),
	params: BucketSourcePath,
	answer: { status: 204, description: "Deleted." },
	errors: [...changeErrors, "not_supported"],
});

export const refreshSandboxMounts = defineRoute({
	operationId: "refreshSandboxMounts",
	method: "POST",
	path: "/sandboxes/{sandboxId}/mounts/refresh",
	tag: "mounts",
	summary: "Bring a sandbox's bucket mounts up to date",
	description: describe(
		"Lists each bucket mount's prefix again (just the one at `path` with it) and answers once the sandbox shows that",
		"listing: anything in the bucket before the call is there for the next file the sandbox opens, and anything",
		"deleted is gone. Call it after changing a bucket a sandbox mounts, such as publishing a new version of a skill,",
		"before the sandbox uses it. A file already open keeps reading the version it opened. Each `listedAt` is when the",
		"listing began. A listing that fails, or a sandbox that doesn't take it, is `unavailable`, naming the mount: the",
		"mount carries on with what it showed before. A bundle or manifest mount at `path` is `invalid` (it never changes:",
		"mount another digest or manifest), and a `path` with no mount `not_found`. A sandbox that is starting is waited for; one that is stopped",
		"or paused is `conflict`: resume it first. A sandbox with no bucket mounts answers no items.",
		scope("sandboxes:write"),
		MOUNTS,
	),
	params: SandboxPath,
	body: RefreshMountsBody,
	answer: { status: 200, description: "Each bucket mount, as the sandbox shows it now.", schema: RefreshedMountList },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported", "unavailable"],
});

export const mountRoutes = {
	refreshSandboxMounts,
	uploadBundle,
	listBundles,
	getBundle,
	deleteBundle,
	createBucketSource,
	listBucketSources,
	getBucketSource,
	setBucketSourceCredentials,
	deleteBucketSource,
} as const;

export const accountHostRoutes = {
	createAccountJoinToken,
	listAccountHosts,
	getAccountHost,
	getAccountHostUsage,
	listHostUsage,
	updateAccountHost,
	updateAccountHostAgent,
	startAccountHostEvacuation,
	getAccountHostEvacuation,
	removeAccountHost,
	listAccountPools,
	createAccountPool,
	updateAccountPool,
	deleteAccountPool,
} as const;

/** Every compute-plane route, in the order the document and the SDK list them. */
export const computeRoutes = {
	...accountRoutes,
	...sandboxRoutes,
	...commandRoutes,
	...fileRoutes,
	...accessRoutes,
	...snapshotRoutes,
	...apiKeyRoutes,
	...personalTokenRoutes,
	...deviceLoginRoutes,
	...proxyRoutes,
	...environmentComputeRoutes,
	...templateRoutes,
	...eventRoutes,
	...webhookRoutes,
	...githubRunnerRoutes,
	...stickyDiskRoutes,
	...telemetryRoutes,
	// Before the hosts' `/admin/hosts/{hostId}`, which would otherwise take `images` for a host's ID.
	...baseImageRoutes,
	...hostRoutes,
	...accountHostRoutes,
	...mountRoutes,
} as const;

export type ComputeRoutes = typeof computeRoutes;

/** The compute routes that take no credential: a server answers them without signing the caller in. */
export const publicComputeRoutes = { startDeviceLogin, pollDeviceLogin } as const;
export type PublicComputeRoutes = typeof publicComputeRoutes;
/** The compute routes that sign the caller in first. */
export type SignedInComputeRoutes = Omit<ComputeRoutes, keyof PublicComputeRoutes>;
