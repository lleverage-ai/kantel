/** Sandboxes. */
import {
	CreateSandboxBody,
	ForkedSandboxes,
	ForkSandboxBody,
	ListSandboxesQuery,
	MoveSandboxBody,
	RecoverSandboxBody,
	ResumeSandboxBody,
	Sandbox,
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
	StartSandboxBody,
	StopSandboxBody,
	UpdateSandboxBody,
	UpgradeSandboxBody,
	UsageQuery,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { changeErrors, describe, IMAGE_PATCHING, lifecycleErrors, readErrors, scope } from "./common.ts";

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
		"Makes `count` new sandboxes, each a copy of this one: of `snapshotId`, else as it is now while it runs (a microVM",
		"with its memory), else of its newest snapshot. The source doesn't change. A microVM fork is its source's",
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
	body: RecoverSandboxBody,
	idempotent: true,
	answer: { status: 200, description: "The sandbox, starting.", schema: Sandbox },
	errors: lifecycleErrors,
});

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
