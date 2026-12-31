import {
	AccountJoinToken,
	AccountScopedQuery,
	BaseImageList,
	BucketSource,
	BucketSourceList,
	BucketSourcePath,
	Bundle,
	BundleList,
	BundlePath,
	CommitStickyDiskPath,
	CreateAccountJoinTokenBody,
	CreateAccountPoolBody,
	CreateBucketSourceBody,
	CreateGithubRunnersBody,
	CreateHostJoinTokenBody,
	CreatePoolBody,
	CreateStickyDiskBody,
	FetchHostSnapshotBody,
	FetchHostStickyDiskBody,
	FinishGithubAppBody,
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
	ListGithubRunnersQuery,
	Pool,
	PoolList,
	PoolPath,
	PublicUrl,
	PutGithubRunnerKindBody,
	PutTelemetryBody,
	RefreshedMountList,
	RefreshMountsBody,
	SandboxPath,
	SetBucketSourceCredentialsBody,
	SetPublicUrlBody,
	StartGithubAppBody,
	StickyDisk,
	StickyDiskList,
	StickyDiskPath,
	StickyDiskVersion,
	TelemetryExport,
	TelemetryTest,
	UpdateGithubRunnerKindBody,
	UpdateGithubRunnersBody,
	UpdateHostBody,
	UpdatePoolBody,
	UploadBundleQuery,
} from "./compute-schema.ts";
import { defineRoute } from "./route.ts";

// Events, webhooks and telemetry.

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
import { accessRoutes } from "./compute-routes/access.ts";
import { accountRoutes } from "./compute-routes/accounts.ts";
import { apiKeyRoutes, personalTokenRoutes } from "./compute-routes/api-keys.ts";
import { commandRoutes } from "./compute-routes/commands.ts";
import {
	changeErrors,
	describe,
	IMAGE_PATCHING,
	lifecycleErrors,
	MOUNTS,
	POOL_MOVE,
	readErrors,
	SUPER_ADMIN,
	scope,
} from "./compute-routes/common.ts";
import { deviceLoginRoutes, pollDeviceLogin, startDeviceLogin } from "./compute-routes/device-login.ts";
import { proxyRoutes } from "./compute-routes/egress.ts";
import { environmentComputeRoutes } from "./compute-routes/environments.ts";
import { eventRoutes, webhookRoutes } from "./compute-routes/events.ts";
import { fileRoutes } from "./compute-routes/files.ts";
import { sandboxRoutes } from "./compute-routes/sandboxes.ts";
import { snapshotRoutes } from "./compute-routes/snapshots.ts";
import { templateRoutes } from "./compute-routes/templates.ts";

export * from "./compute-routes/access.ts";
export * from "./compute-routes/accounts.ts";
export * from "./compute-routes/api-keys.ts";
export * from "./compute-routes/commands.ts";
export * from "./compute-routes/device-login.ts";
export * from "./compute-routes/egress.ts";
export * from "./compute-routes/environments.ts";
export * from "./compute-routes/events.ts";
export * from "./compute-routes/files.ts";
export * from "./compute-routes/sandboxes.ts";
export * from "./compute-routes/snapshots.ts";
export * from "./compute-routes/templates.ts";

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
