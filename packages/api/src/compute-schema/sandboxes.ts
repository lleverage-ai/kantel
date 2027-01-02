/** Sandboxes: what they are, and what creates, changes, moves and forks them. */
import { MAX_MOUNTS } from "@kantel/contracts/mounts";
import { SANDBOX_NAME_MAX_LENGTH } from "@kantel/contracts/sandbox";
import Type, { type Static } from "typebox";
import { PlacementReason, Timestamp } from "../schema.ts";
import { SandboxBase } from "./base-images.ts";
import { accountQuery, cursor, id, limit, MOUNTS_EXPERIMENTAL, nextCursor } from "./common.ts";
import { EgressGrant } from "./egress.ts";
import { Mount, SandboxMount } from "./mounts.ts";
import { SandboxResources, SandboxShape, SandboxShapeInput, SandboxSizeName, SandboxType } from "./sandbox-shapes.ts";
import { SandboxStickyDisk, SandboxStickyDiskInput } from "./sticky-disks.ts";
import { Cost, UsageSummary } from "./usage.ts";

export const SandboxVisibility = Type.Union([Type.Literal("private"), Type.Literal("organisation")], {
	title: "SandboxVisibility",
	description:
		"`private`: only the person who made it (and API keys of theirs) may see or use it. `organisation`: every member " +
		"of its organisation may. A personal account's sandboxes are always `private`.",
});

export const SandboxState = Type.Union(
	[
		Type.Literal("starting"),
		Type.Literal("running"),
		Type.Literal("stopping"),
		Type.Literal("stopped"),
		Type.Literal("paused"),
		Type.Literal("moving"),
		Type.Literal("error"),
		Type.Literal("lost"),
		Type.Literal("deleting"),
		Type.Literal("deleted"),
	],
	{
		title: "SandboxState",
		description:
			"`starting`: being placed and booted. `running`: commands run now. `stopping`: its disk is being saved. " +
			"`moving`: being moved to another host (`POST /sandboxes/{sandboxId}/move`; its `move` says how far), then " +
			"started there; commands and file calls wait for it as they do for a start, except while a running sandbox's " +
			"first copy is made (`copying`), when it still runs them. " +
			"`stopped`: no machine; its disk is kept as its newest snapshot, and running programs are gone. `paused`: like " +
			"`stopped`, but its memory is kept too, so `resume` carries on where it left off (microVMs only). `error`: the " +
			"last operation failed or the machine was lost; its `nextStep` says what to do. `lost`: its host stayed disconnected " +
			"past the deployment's deadline (`KANTEL_HOST_LOST_AFTER_MINUTES`, 5 minutes by default), so Kantel no longer " +
			"counts on its machine or disk; the host deletes it if it comes back, and the only call it takes is a delete. " +
			"A sandbox whose `onHostLost` is `recreate` is made again on another host instead, where it can be. " +
			"`deleting`, `deleted`: erased for good, with its snapshots.",
	},
);

export const SandboxNextStep = Type.Union(
	[Type.Literal("resume"), Type.Literal("recover"), Type.Literal("delete"), Type.Literal("wait")],
	{
		title: "SandboxNextStep",
		description:
			"What to do first about a sandbox that isn't working. `resume`: it is in `error`, and a resume keeps the most: its " +
			"disk, any memory it was paused with, and its machine where that still runs. If the resume fails too, `recover` it, " +
			"which boots it from its disk without its memory. `recover`: it is running, but its guest agent doesn't answer. " +
			"`delete`: nothing can start it again, or a delete of it failed partway. `wait`: its host no longer has it, so a " +
			"resume or a recovery fails until whoever runs the host puts that right; a fork of its newest snapshot, if it has " +
			"one, starts without it. Later versions may add others.",
	},
);

export const SandboxOnHostLost = Type.Union([Type.Literal("recreate"), Type.Literal("lost")], {
	title: "SandboxOnHostLost",
	description:
		"What becomes of a sandbox when its host stays disconnected past the deployment's deadline " +
		"(`KANTEL_HOST_LOST_AFTER_MINUTES`). `lost` (the default): it moves to `lost`, with a `sandbox.lost` event, and " +
		"can only be deleted. `recreate`: it is made again under the same ID on another connected host in its pool, " +
		"from its newest saved snapshot, and comes back running if it was running or starting, and stopped otherwise, " +
		"with a `sandbox.recreated` event naming the snapshot. What it did since that snapshot is gone with its host. " +
		"It is lost instead (`sandbox.lost`, its `reason` saying why) when it has no saved snapshot another host in its " +
		"pool holds or can fetch, when no other host in its pool can take it, or when it is an isolate or kept to its " +
		"host (its create named one). Its old host deletes its copy if it comes back, before it is used.",
});

export const SandboxNotRunningCode = Type.Union(
	[
		Type.Literal("sandbox_starting"),
		Type.Literal("sandbox_stopping"),
		Type.Literal("sandbox_stopped"),
		Type.Literal("sandbox_paused"),
		Type.Literal("sandbox_error"),
		Type.Literal("sandbox_deleting"),
		Type.Literal("sandbox_unresponsive"),
		Type.Literal("sandbox_lost"),
	],
	{
		title: "SandboxNotRunningCode",
		description:
			"Why a call that needs a running sandbox was refused. `sandbox_starting`: it was still starting when the call's " +
			"wait for it ran out; send the call again. `sandbox_stopping`, `sandbox_stopped`, `sandbox_paused`, " +
			"`sandbox_error`: resume it (`POST /sandboxes/{sandboxId}/resume`), then send the call again. " +
			"`sandbox_deleting`: it is being deleted. `sandbox_unresponsive`: it is running, but its guest agent doesn't " +
			"answer (its `health` is `unresponsive`; `stopReason` says why, such as out of memory): recover it " +
			"(`POST /sandboxes/{sandboxId}/recover`, a restart that keeps its disk), or wait for the agent to answer again. " +
			"`sandbox_lost`: its host was lost (its state is `lost`); it can only be deleted.",
	},
);

export const SandboxNotRunning = Type.Object(
	{
		code: SandboxNotRunningCode,
		sandboxId: Type.String(),
		state: SandboxState,
		stopReason: Type.Optional(
			Type.String({
				description:
					"Why it stopped, paused or failed, where Kantel recorded it (the sandbox's `reason`): `auto-stop` when its " +
					"auto-stop time came, `idle-stop` when it went `idleStopMinutes` without use, a rule's reason when Kantel " +
					"stopped it, or what failed. A stop someone asked for has none. Not `details.reason`, which is a placement's.",
			}),
		),
		hint: Type.String({
			description:
				"What to do, in words, such as `Resume it with kantel resume sbx_4kq9x2mt or POST " +
				"/v1/sandboxes/sbx_4kq9x2mt/resume, then try again`.",
		}),
		nextStep: Type.Optional(SandboxNextStep),
	},
	{
		title: "SandboxNotRunning",
		description:
			"The `details` of the `conflict` (409) a call that needs a running sandbox (commands, files, ports, file URLs, " +
			"archives) answers when the sandbox isn't running. A call made while it is starting waits for it, up to 60 " +
			"seconds, before it answers `sandbox_starting`. Kantel never resumes a stopped sandbox for such a call.",
	},
);

export const SandboxHealth = Type.Union([Type.Literal("ok"), Type.Literal("degraded"), Type.Literal("unresponsive")], {
	title: "SandboxHealth",
	description:
		"`degraded`: the machine is up but its host can't fully reach it; it keeps running. `unresponsive`: it is " +
		"running, but its guest agent has stopped answering its host (out of memory, say; its `reason` says why), so its " +
		"commands and files are refused at once (`sandbox_unresponsive`) rather than left to hang. Recover it (a restart " +
		"that keeps its disk), or stop and start it; it is `ok` again by itself should its agent answer first.",
});

export const GuestFeature = Type.Object(
	{
		available: Type.Boolean(),
		detail: Type.Optional(
			Type.String({ description: "What the guest agent found, such as `Xtigervnc, Openbox, Selkies`." }),
		),
		reason: Type.Optional(
			Type.String({ description: "Why it isn't available, in words, such as `No desktop in this image`." }),
		),
	},
	{ title: "GuestFeature", description: "One thing a microVM's image has or lacks." },
);

export const GuestCapabilities = Type.Object(
	{
		reportedAt: Timestamp,
		agent: Type.Object(
			{
				version: Type.String(),
				injected: Type.Boolean({
					description:
						"Kantel put its guest agent into the image at boot (any Linux image), rather than the image shipping it.",
				}),
			},
			{ title: "GuestAgent" },
		),
		os: Type.Object(
			{
				id: Type.String({ description: "`/etc/os-release`'s `ID`, such as `debian`, `alpine` or `ubuntu`." }),
				name: Type.String({ description: "Its pretty name, such as `Debian GNU/Linux 13 (trixie)`." }),
				version: Type.Optional(Type.String({ description: "`VERSION_ID`, such as `13` or `3.22.2`." })),
			},
			{ title: "GuestOs" },
		),
		arch: Type.String({ description: "The machine, as `uname -m` says it: `x86_64` or `aarch64`." }),
		libc: Type.Union([Type.Literal("glibc"), Type.Literal("musl"), Type.Literal("none")], {
			description: "The image's C library; `none` for a static userland such as busybox's.",
		}),
		shell: Type.Optional(
			Type.String({ description: "The shell a `command` runs in, such as `/bin/bash`; absent: `argv` only." }),
		),
		init: Type.Union([Type.Literal("systemd"), Type.Literal("kantel")], {
			description: "PID 1: the image's systemd, or Kantel's own init when the image has none.",
		}),
		desktop: GuestFeature,
		browser: GuestFeature,
		// The browser alone: Chromium on a display of its own, with a stream of just that display, apart from the
		// desktop. Absent from a guest agent too old to say.
		browserSurface: Type.Optional(GuestFeature),
		docker: Type.Object(
			{
				...GuestFeature.properties,
				kvm: Type.Boolean({ description: "`/dev/kvm` opens inside, so containers and VMs in it can nest." }),
			},
			{ title: "GuestDocker" },
		),
	},
	{
		title: "GuestCapabilities",
		description:
			"What a microVM's image has, as its guest agent found it when it last started: its OS, and whether it has a " +
			"desktop, a browser (and `browserSurface`, the browser alone on a display of its own) and Docker.",
	},
);

export const SandboxCapabilities = Type.Object(
	{
		exec: Type.Boolean(),
		files: Type.Boolean(),
		javascript: Type.Boolean({
			description:
				"Whether its commands can run JavaScript with `node`: always in a microVM; in an isolate, where its host's isolate " +
				"runtime has it (each run a fresh V8 isolate, with no npm packages).",
		}),
		python: Type.Boolean({
			description:
				"Whether its commands can run Python with `python` (`python3`): always in a microVM; in an isolate, where its " +
				"host's isolate runtime has it (Pyodide, with the packages it ships, none installed from the internet).",
		}),
		ssh: Type.Boolean(),
		desktop: Type.Boolean(),
		browser: Type.Boolean(),
		browserSurface: Type.Optional(
			Type.Boolean({
				description:
					"Experimental. Whether `openBrowser`'s `url` shows the browser alone rather than the desktop it runs on: the image " +
					"has a display and a stream for its browser. Absent: false.",
			}),
		),
		ports: Type.Boolean(),
		docker: Type.Boolean(),
		kvm: Type.Boolean({ description: "`/dev/kvm` inside, for nested virtualisation." }),
		pause: Type.Boolean({ description: "Whether it can be paused with its memory kept." }),
		guest: Type.Optional(GuestCapabilities),
	},
	{
		title: "SandboxCapabilities",
		description:
			"What this sandbox can do, from its type and its host, and for a microVM from what its guest agent found in its " +
			"image (`guest`): `desktop`, `browser`, `docker` and `kvm` are false where the image lacks them.",
	},
);

export const CreatedBy = Type.Object(
	{
		kind: Type.Union([Type.Literal("user"), Type.Literal("api_key")]),
		id: Type.String({ description: "The user's or the API key's ID." }),
		name: Type.Optional(Type.String()),
	},
	{ title: "CreatedBy" },
);

export const SandboxTemplate = Type.Object(
	{
		id: Type.String({ description: "The template's ID, `tpl_…`." }),
		name: Type.String(),
		version: Type.Integer({ description: "The template's version it was made from." }),
		snapshotId: Type.Optional(
			Type.String({ description: "The template snapshot it started from, `tsn_…`; absent for a fresh boot." }),
		),
		start: Type.Union([Type.Literal("snapshot"), Type.Literal("boot")], {
			description:
				"`snapshot`: it started from the template's built snapshot. `boot`: none was ready, so it booted the template's " +
				"image and ran its setup itself (a custom image: the one its build made).",
		}),
	},
	{ title: "SandboxTemplate", description: "The template a sandbox was made from." },
);

export const SandboxStartup = Type.Object(
	{
		disk: Type.Optional(
			Type.Union([Type.Literal("reflink"), Type.Literal("copy"), Type.Literal("move"), Type.Literal("new")], {
				description:
					"How its disk was made: `reflink`, a clone of the snapshot's disk that shares its blocks (at once, on a " +
					"host whose disk is XFS or btrfs); `copy`, a full copy of the snapshot's data (a host on ext4, which has no " +
					"reflinks); `move`, a live fork's own snapshot's disk; `new`, an empty disk. Absent when it kept its own (a " +
					"resume).",
			}),
		),
		diskMs: Type.Number({ description: "Making its disk, in milliseconds." }),
		fetchMs: Type.Optional(
			Type.Number({
				description:
					"For a sandbox made from a saved snapshot on a host that didn't hold it: its host fetching the snapshot's " +
					"disk from another host in its pool first, in milliseconds, until the host reported it (each 15 seconds or " +
					"so). Not in `hostMs`.",
			}),
		),
		restoredMemory: Type.Optional(
			Type.Boolean({
				description:
					"For a sandbox made from a snapshot that holds memory: whether its memory was restored, its processes " +
					"carrying on (`true`), or it booted on the snapshot's disk alone (`false`), on a host whose copy of the " +
					"snapshot has no memory it can restore (another CPU or runtime, or its memory not fetched yet).",
			}),
		),
		snapshotMs: Type.Optional(
			Type.Number({
				description: "For a fork of a running sandbox: the live snapshot of its source it was made from.",
			}),
		),
		bootMs: Type.Number({
			description: "Its machine booted, or its snapshot loaded into it (a restore with memory), in milliseconds.",
		}),
		agentMs: Type.Number({
			description:
				"From then until its guest agent answered, in milliseconds: on a cold boot, the guest's kernel and init too.",
		}),
		hostMs: Type.Number({
			description:
				"The whole start on its host, in milliseconds: these phases and the rest (its network, identity and mounts).",
		}),
		totalMs: Type.Number({
			description:
				"From Kantel's call to its host until the host answered, in milliseconds, its fetch (`fetchMs`) included. " +
				"Well over `hostMs` and `fetchMs` is time on the way to and from the host, not on it.",
		}),
	},
	{
		title: "SandboxStartup",
		description:
			"How its machine's latest start (a create, fork, start or resume) took its time, phase by phase, as its host " +
			"measured it: a slow disk phase is a full copy of its disk, a slow boot or agent phase a busy host. microVMs " +
			"only, and only from a host that reports it.",
	},
);

export const Sandbox = Type.Object(
	{
		id: id("The sandbox's ID, such as `sbx_4kq9x2mt`."),
		accountId: Type.String(),
		name: Type.String(),
		subdomain: Type.String({
			description: "Its name under the deployment's sandbox domain, which its public port URLs start with.",
		}),
		type: SandboxType,
		size: Type.Optional(SandboxSizeName),
		shape: Type.Optional(SandboxShape),
		resources: Type.Optional(SandboxResources),
		image: Type.Optional(
			Type.String({
				description:
					"The image a microVM was made from, where the deployment knows it: a template's, such as " +
					"`kantel/sandbox@sha256:…`. Absent where its host booted the image it has: `capabilities.guest.os` says what " +
					"that is.",
			}),
		),
		state: SandboxState,
		health: Type.Optional(SandboxHealth),
		reason: Type.Optional(
			Type.String({
				description:
					"Why it is in `error` or `degraded`, in words; or why Kantel stopped or paused it: `auto-stop` when its " +
					"auto-stop time came, `idle-stop` when it went `idleStopMinutes` without use, or a rule's reason. A stop " +
					"someone asked for has none.",
			}),
		),
		// Absent while nothing is wrong with it.
		nextStep: Type.Optional(SandboxNextStep),
		placementReason: Type.Optional(PlacementReason),
		visibility: SandboxVisibility,
		capabilities: SandboxCapabilities,
		labels: Type.Record(Type.String(), Type.String(), { description: "The caller's own labels." }),
		autoStopMinutes: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], {
			description: "How long after a start or resume it stops by itself; `null` never.",
		}),
		stopsAt: Type.Optional(
			Type.Integer({ description: "When it will stop by itself, while running; the console's stops-in." }),
		),
		idleStopMinutes: Type.Optional(
			Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], {
				description:
					"How long it may go without use before it stops by itself (`idle-stop`), beside its auto-stop; `null` or " +
					"absent never. Use is a command (run, followed or killed), and traffic over SSH, the desktop or browser, " +
					"and its hosted ports. Stopping keeps its disk, as any stop does.",
			}),
		),
		lastActiveAt: Type.Optional(
			Type.Integer({
				description:
					"When it was last used, while running with an idle stop: its start, or its latest use, to within about 20 seconds.",
			}),
		),
		idleStopsAt: Type.Optional(
			Type.Integer({
				description:
					"When its idle stop will stop it if it isn't used before then, while running with one: `lastActiveAt` " +
					"plus `idleStopMinutes`. It stops within about 30 seconds after, once every gateway's record of use is in.",
			}),
		),
		// Only `recreate` is answered: absent is `lost`, the default.
		onHostLost: Type.Optional(SandboxOnHostLost),
		autoUpgrade: Type.Optional(
			Type.Boolean({
				description:
					"An isolate that becomes a microVM by itself when a command needs one (the command's `needsMicrovm`): Kantel " +
					"upgrades it (`upgradeSandbox`) and runs the command again there, once. Absent: false.",
			}),
		),
		autoUpgradeFrom: Type.Optional(
			Type.String({
				description:
					"The snapshot its `autoUpgrade` starts the microVM from, as it was named (a snapshot's ID or a saved " +
					"snapshot's name), read again at the upgrade: a saved snapshot saved again under the name gives its newest. " +
					"Absent: the deployment's default microVM.",
			}),
		),
		upgradedFrom: Type.Optional(
			Type.Object(
				{
					type: SandboxType,
					at: Timestamp,
					snapshotId: Type.Optional(
						Type.String({ description: "The snapshot its microVM was started from (`upgradeSandbox`'s `from`)." }),
					),
				},
				{
					title: "SandboxUpgrade",
					description:
						"A microVM that was an isolate until `at`, when it was upgraded with its ID, files and settings.",
				},
			),
		),
		move: Type.Optional(
			Type.Object(
				{
					phase: Type.Union(
						[Type.Literal("copying"), Type.Literal("stopping"), Type.Literal("final-copy"), Type.Literal("starting")],
						{
							description:
								"`copying`: its disk and sticky disks are being copied to the new host (a running sandbox's as it " +
								"runs, so it still runs commands). `stopping`: a running sandbox is being stopped, its processes " +
								"ending. `final-copy`: what it wrote since its first copy is being copied. `starting`: they are " +
								"there, and it is starting on it.",
						},
					),
					hostId: Type.Optional(
						Type.String({ description: "The host it is moving to, where the caller may know it, once chosen." }),
					),
					keepMemory: Type.Boolean({
						description:
							"Whether its memory moves too, so it carries on where it left off on the new host: asked for (the " +
							"default), and the hosts' CPU and runtime match. `false`: it boots on its disk there, its running " +
							"programs ending (`restartReason` says why, where it had memory that might have moved). Said once its " +
							"new host is chosen, before anything is copied.",
					}),
					restartReason: Type.Optional(
						Type.String({
							description:
								"Why its memory doesn't move with it although it was asked to: the new host's CPU or runtime differs from " +
								"its host's, or a host can't move memory yet.",
						}),
					),
					startedAt: Timestamp,
				},
				{
					title: "SandboxMove",
					description: "A move to another host under way (its `state` is `moving`).",
				},
			),
		),
		moved: Type.Optional(
			Type.Object(
				{
					at: Timestamp,
					keptMemory: Type.Boolean({
						description: "Its memory moved with it, so its programs carried on; `false`, it booted on its disk there.",
					}),
					restartReason: Type.Optional(
						Type.String({
							description: "Why its memory didn't move with it although that was asked for, as its `move` said.",
						}),
					),
				},
				{
					title: "SandboxMoved",
					description:
						"Its last move to another host: when it ran there (`at`), and whether its memory went with it. Absent from a " +
						"sandbox never moved, and from one moved before Kantel kept it.",
				},
			),
		),
		latestSnapshotId: Type.Optional(Type.String({ description: "The snapshot a resume or fork would use." })),
		latestSnapshotAt: Type.Optional(
			Type.Integer({
				description:
					"When `latestSnapshotId` was taken (its `createdAt`), in milliseconds. Absent from a gateway before it, and where that snapshot's record is gone.",
			}),
		),
		source: Type.Optional(
			Type.Object(
				{
					snapshotId: Type.Optional(Type.String()),
					sandboxId: Type.Optional(Type.String({ description: "Set when it was forked from another sandbox." })),
				},
				{ title: "SandboxSource", description: "What it was made from." },
			),
		),
		environmentId: Type.Optional(
			Type.String({ description: "Its first environment (`environmentIds[0]`). Deprecated: read `environmentIds`." }),
		),
		environmentIds: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Its environments, in order: where two set the same variable, file or repository path, the later one wins. " +
					"Absent: none.",
			}),
		),
		template: Type.Optional(SandboxTemplate),
		grants: Type.Array(EgressGrant, { description: "Its own egress grants, on top of its environments'." }),
		mounts: Type.Optional(
			Type.Array(SandboxMount, {
				description: `Its read-only mounts, as its create named them, each with its status. Absent: none. ${MOUNTS_EXPERIMENTAL}`,
			}),
		),
		stickyDisks: Type.Optional(
			Type.Array(SandboxStickyDisk, {
				description: "Its sticky disks, each with the version its copy came from and its state. Absent: none.",
			}),
		),
		createdBy: CreatedBy,
		createdAt: Timestamp,
		startedAt: Type.Optional(Timestamp),
		stoppedAt: Type.Optional(Timestamp),
		cost: Cost,
		usage: UsageSummary,
		hostId: Type.Optional(
			Type.String({
				description:
					"The host it runs on (or last ran on): shown to a super-admin, and to anyone who can see the sandbox when it " +
					"is one of its account's own hosts. Absent until it is placed, and for a shared host to anyone else.",
			}),
		),
		hostName: Type.Optional(Type.String({ description: "That host's name, with `hostId`." })),
		poolId: Type.Optional(
			Type.String({
				description:
					"The pool it was placed in (`Pool`): its hosts are that pool's. Absent for a sandbox made before pools.",
			}),
		),
		hostReachable: Type.Optional(
			Type.Boolean({
				description:
					"Whether the host it is placed on is connected to Kantel now. `false`: it isn't, so Kantel can't reach the " +
					"sandbox or confirm what its machine is doing, and `state` is its last known state. Calls that need it " +
					"running (commands, files, ports, SSH, the desktop and browser) answer `unavailable` until the host " +
					"reconnects; a stop waits a while for it. Answered whether or not `hostId` is shown. Absent until it is placed.",
			}),
		),
		base: Type.Optional(SandboxBase),
		startup: Type.Optional(SandboxStartup),
	},
	{ title: "Sandbox" },
);

export const SandboxPage = Type.Object({ items: Type.Array(Sandbox), nextCursor }, { title: "SandboxPage" });

export const SandboxPath = Type.Object({ sandboxId: id("The sandbox's ID.") }, { title: "SandboxPath" });

export const ListSandboxesQuery = Type.Object(
	{
		account: accountQuery,
		state: Type.Optional(SandboxState),
		all: Type.Optional(
			Type.Boolean({ description: "Include stopped, paused and errored sandboxes. Default: only active ones." }),
		),
		label: Type.Optional(
			Type.Record(Type.String(), Type.String(), { description: "Only those with each label: `label.ticket=PROJ-12`." }),
		),
		host: Type.Optional(
			Type.String({
				description:
					"Only those on this host, a host's ID or name: one of the account's own hosts, or for a super-admin any host.",
			}),
		),
		name: Type.Optional(Type.String({ description: "Only those with exactly this name: names needn't be unique." })),
		mine: Type.Optional(
			Type.Boolean({
				description: "Only the caller's own: the ones they made, in the console or with any of their API keys.",
			}),
		),
		limit,
		cursor,
	},
	{ title: "ListSandboxesQuery" },
);

export const NewSandboxType = Type.Union([Type.Literal("isolate"), Type.Literal("microvm"), Type.Literal("auto")], {
	title: "NewSandboxType",
	description:
		"What to make: a `SandboxType`, or `auto`, a microVM where a host the sandbox may go on (its `host`, `pool` and " +
		"`hostLabels`) runs them, else an isolate; the answer's `type` says which. A create of type `auto` that names " +
		"something only a microVM has (`size`, `image`, `mounts`, `stickyDisks`, vCPUs or a disk) makes a microVM, or is " +
		"refused as one. A Kantel from before `auto` refuses it (`invalid`) and makes nothing. Default: what `from` is a " +
		"snapshot of, a microVM from a `template`, else an isolate.",
});

export const CreateSandboxBody = Type.Object(
	{
		account: accountQuery,
		name: Type.Optional(
			Type.String({
				maxLength: SANDBOX_NAME_MAX_LENGTH,
				description: "Default: a generated name, such as `brave-otter`.",
			}),
		),
		type: Type.Optional(NewSandboxType),
		size: Type.Optional(SandboxSizeName),
		resources: Type.Optional(SandboxShapeInput),
		image: Type.Optional(
			Type.String({
				description:
					"Chooses nothing: a microVM boots the image its host has, and only that one's name is taken, " +
					"`ubuntu-26.04` for Kantel's own. Any other is refused, `invalid`. Leave it out; to start with your own " +
					"tools, use `from` or `template`.",
			}),
		),
		from: Type.Optional(
			Type.String({
				description: "Start from this snapshot: a snapshot's ID or a saved snapshot's name in the account.",
			}),
		),
		autoStopMinutes: Type.Optional(
			Type.Union([Type.Integer({ minimum: 1, maximum: 43200 }), Type.Null()], {
				description: "Default 60. `null`: never stop by itself.",
			}),
		),
		idleStopMinutes: Type.Optional(
			Type.Union([Type.Integer({ minimum: 1, maximum: 43200 }), Type.Null()], {
				description:
					"Stop it once it has gone this long without use (`idle-stop`), whatever its auto-stop says; with " +
					"`autoStopMinutes: null`, it runs while it is used. Default `null`: no idle stop. See the sandbox's " +
					"`idleStopMinutes` for what counts as use.",
			}),
		),
		visibility: Type.Optional(SandboxVisibility),
		labels: Type.Optional(Type.Record(Type.String(), Type.String())),
		env: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description:
					"Environment variables every command sees, after its environments'. Not secrets: they are shown to anyone who " +
					"may exec. Kantel's own names (`KANTEL_*`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, in any case) are refused.",
			}),
		),
		environment: Type.Optional(
			Type.String({
				description:
					"Start with this environment, an environment's ID or name in the account: its plain variables, a placeholder " +
					"for each protected one, its secret files and repositories, and its grants. `env` may not name one of its " +
					"protected variables. Give `environments` for more than one.",
			}),
		),
		environments: Type.Optional(
			Type.Array(Type.String(), {
				minItems: 1,
				maxItems: 10,
				description:
					"Start with these environments, each an ID or name in the account, in order: as `environment` gives one, and " +
					"where two set the same variable, file or repository path, the later one wins. Not with `environment`.",
			}),
		),
		template: Type.Optional(
			Type.String({
				description:
					"Make a microVM from this template, a template's ID or name in the account (experimental, " +
					"`KANTEL_TEMPLATES`): from its newest built snapshot when one is ready, else by booting its image and running " +
					"its setup. A Dockerfile or image reference boots only once its current version's image is built (`unavailable` " +
					"until then), on the host that built it. Its variables go under the environment's and `env`, its grants with the sandbox's own, and with " +
					"`size` left out its resources are the machine's, exactly (`resources`), named by the smallest size with " +
					"them. Not with `from` or `image`. A template with setup needs a key with `exec` too: a host may boot it " +
					"fresh whatever its snapshot, running the setup with the sandbox's variables.",
			}),
		),
		stickyDisks: Type.Optional(
			Type.Array(SandboxStickyDiskInput, {
				maxItems: 2,
				description:
					"Sticky disks to attach (experimental, a microVM's): each a copy of the newest version its host has, mounted " +
					"at its path. Needs a host that runs them.",
			}),
		),
		hostLabels: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description: 'Place it only on a host with each label, such as `{ site: "home" }`.',
			}),
		),
		pool: Type.Optional(
			Type.String({
				minLength: 1,
				description:
					"Place it in this pool, an ID or name: one of the account's pools, else (where the caller may use shared " +
					"hosts) one of the deployment's. Its host is that pool's, and `hostLabels` choose among the pool's hosts. " +
					"`unavailable` saying which pool when none of its hosts can take it now. Default: the account's default " +
					"pool when the account has hosts of its own, else the deployment's default pool, as before pools.",
			}),
		),
		host: Type.Optional(
			Type.String({
				minLength: 1,
				description:
					"Place it on this host, a host's ID or name: one of the account's own hosts, or for a super-admin a shared " +
					"one (any other is `not_found`). It stays on that host, as every sandbox stays where it was placed. " +
					"`unavailable` (`host_unavailable`) when that host is offline, draining, doesn't run the type, lacks a " +
					"`hostLabels` label or (for a create from a snapshot) doesn't hold the snapshot. Default: whichever host " +
					"placement picks.",
			}),
		),
		mounts: Type.Optional(
			Type.Array(Mount, {
				maxItems: MAX_MOUNTS,
				description:
					`Files from outside the sandbox, read-only inside it: at most ${MAX_MOUNTS}, at paths that don't overlap. ` +
					"A bundle or bucket source it names must be the account's. microVMs only: an isolate is refused " +
					"(`not_supported`). A host that can't mount a source marks that mount `failed`, and the sandbox runs " +
					`without it. A fork keeps its source's mounts. ${MOUNTS_EXPERIMENTAL}`,
			}),
		),
		autoUpgrade: Type.Optional(
			Type.Boolean({
				description:
					"For an isolate: when its runtime says a command needs something an isolate lacks (a program such as " +
					"`tar`, a package manager, Docker), upgrade it to a microVM (`upgradeSandbox`, the deployment's default " +
					"size) and run the whole command again there, once: what it did before the step that failed is done " +
					"again. Setting it needs `sandboxes:write`, and with it any caller that may run commands in the " +
					"sandbox (`exec`) may cause the upgrade. Only a `needsMicrovm` the runtime says counts, never one read " +
					"from the command's output (`inferred`). Default false: the command answers `needsMicrovm` and the " +
					"isolate stays as it is.",
			}),
		),
		autoUpgradeFrom: Type.Optional(
			Type.String({
				description:
					"What its `autoUpgrade` makes the microVM from: a microVM's snapshot, a snapshot's ID or a saved snapshot's " +
					"name in the account, as `upgradeSandbox`'s `from` takes it. Checked now and read again at the upgrade, so " +
					"a saved snapshot saved again under the name gives its newest; one gone by then fails the upgrade, and the " +
					"command's answer stands. Default: the deployment's default microVM. An isolate's only.",
			}),
		),
		onHostLost: Type.Optional(SandboxOnHostLost),
		wait: Type.Optional(
			Type.Boolean({ description: "Answer once it is `running` (or `error`) rather than as soon as it is placed." }),
		),
	},
	{
		title: "CreateSandboxBody",
		description: "Every field is optional: `{}` makes a running isolate in the caller's account.",
	},
);

export const UpdateSandboxBody = Type.Object(
	{
		name: Type.Optional(Type.String({ maxLength: SANDBOX_NAME_MAX_LENGTH })),
		autoStopMinutes: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 43200 }), Type.Null()])),
		idleStopMinutes: Type.Optional(
			Type.Union([Type.Integer({ minimum: 1, maximum: 43200 }), Type.Null()], {
				description: "Its idle stop; `null` turns it off. A running sandbox's idle time counts from now.",
			}),
		),
		extendMinutes: Type.Optional(
			Type.Integer({ minimum: 1, maximum: 43200, description: "Move `stopsAt` to this long from now." }),
		),
		visibility: Type.Optional(SandboxVisibility),
		labels: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Replaces its labels." })),
		autoUpgrade: Type.Optional(
			Type.Boolean({
				description:
					"Turns its `autoUpgrade` on or off: an isolate that becomes a microVM by itself when its runtime says a " +
					"command needs one, and runs the whole command again there. Once on, any caller that may run commands " +
					"in it may cause the upgrade.",
			}),
		),
		autoUpgradeFrom: Type.Optional(
			Type.Union([Type.String(), Type.Null()], {
				description:
					"Sets what its `autoUpgrade` makes the microVM from, as a create's `autoUpgradeFrom` takes it; `null` goes " +
					"back to the deployment's default microVM.",
			}),
		),
		onHostLost: Type.Optional(SandboxOnHostLost),
	},
	{ title: "UpdateSandboxBody" },
);

export const UpgradeSandboxBody = Type.Object(
	{
		size: Type.Optional(SandboxSizeName),
		resources: Type.Optional(SandboxShapeInput),
		image: Type.Optional(
			Type.String({
				description: "As a create's: chooses nothing, and any name but the host's own image's is refused.",
			}),
		),
		from: Type.Optional(
			Type.String({
				description:
					"Start the microVM from this snapshot of a microVM, a snapshot's ID or a saved snapshot's name in the " +
					"account, as a create from it does: its disk, its memory where it holds it (and then its machine), on the " +
					"host that holds it. The isolate's `/workspace` files are laid over what it has in `/home/user/workspace`: " +
					"where both have a file the isolate's wins, and nothing of the snapshot's is deleted. It keeps the snapshot's " +
					"disk, so not with `resources.diskGb`. Only a snapshot whose guest agent lays files into a real directory " +
					"alone (saved from a sandbox on a current host) can be upgraded into; one older is refused, `not_supported`. " +
					"Default: a new microVM on its host's own image.",
			}),
		),
		wait: Type.Optional(
			Type.Boolean({
				description:
					"Answer once the microVM runs with the isolate's files (the default), or `false` as soon as the upgrade has " +
					"begun (`starting`). Either way a failed upgrade leaves the isolate as it was.",
			}),
		),
	},
	{
		title: "UpgradeSandboxBody",
		description:
			"The microVM to make: `size` or `resources`, and `from`, as a create takes them. Every field is " +
			"optional: `{}` makes the deployment's default microVM.",
	},
);

export const SandboxMoveTarget = Type.Object(
	{
		hostId: Type.String({ description: "A host it may move to now." }),
		keepsMemory: Type.Boolean({
			description:
				"A move there keeps its memory (the hosts' CPU and runtime match), so it carries on there; `false`, it " +
				"restarts there, booting on its disk.",
		}),
		restartReason: Type.Optional(
			Type.String({
				description: "Why a move there restarts it, where it has memory that might have moved.",
			}),
		),
		pauseMs: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"Where it keeps its memory, about how long it is paused for it: its memory's size (`memoryBytes`) over " +
					"the link's rate (`bytesPerSecond`), in milliseconds. A restart's pause is only its stop, the blocks it " +
					"wrote since its first copy and its boot.",
			}),
		),
		memoryBytes: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"Where it keeps its memory, the memory a move copies: a running sandbox's resident memory (what its " +
					"guest has touched; the rest is zero, and costs nothing), a paused one's memory file.",
			}),
		),
		bytesPerSecond: Type.Optional(
			Type.Integer({
				minimum: 1,
				description:
					"The rate `pauseMs` is estimated at: the rate the new host's last fetch from its host ran at (or the " +
					"other way), as the hosts measure it, else 1 Gbit/s (`rateMeasured` false).",
			}),
		),
		rateMeasured: Type.Optional(
			Type.Boolean({ description: "`bytesPerSecond` was measured by the hosts, rather than assumed." }),
		),
	},
	{ title: "SandboxMoveTarget" },
);

export const SandboxMovePlan = Type.Object(
	{
		targets: Type.Optional(
			Type.Array(SandboxMoveTarget, {
				description:
					"Each host it may move to now, as the scheduler would place it (room and all), with what a move there does " +
					"with its memory and the pause it takes. Absent where its hosts can't say, or the caller may not know its host.",
			}),
		),
	},
	{
		title: "SandboxMovePlan",
		description:
			"A move's dry run (`GET /sandboxes/{sandboxId}/move`): where a move may take it, and what each way does with its memory.",
	},
);

export const MoveSandboxBody = Type.Object(
	{
		hostId: Type.Optional(
			Type.String({
				description:
					"The host to move it to: another host in its pool that it may use. Default: the one the scheduler picks, as for " +
					"a create, among the pool's hosts that can take a moved sandbox.",
			}),
		),
		keepMemory: Type.Optional(
			Type.Boolean({
				description:
					"Keep its memory, so a running or paused sandbox carries on where it left off (default true). Its memory " +
					"moves where both hosts' CPU and runtime fingerprints match: a running one is copied as it runs, then " +
					"stopped keeping its memory, and what it wrote since and its memory are copied and restored there, so it is " +
					"paused for about its memory's copy. Kantel picks a host where it can be kept first; on one where it can't " +
					"(`hostId` names one, or there is no other), it restarts there instead, and its `move` says why " +
					"(`restartReason`) before anything is copied; `GET /sandboxes/{sandboxId}/move` says which beforehand. `false` restarts it: it boots on its disk on the new host, a " +
					"running one copied as it runs, stopped, copied again (only what it wrote since) and started, unavailable " +
					"only for that stop, the last copy and its boot. A stopped sandbox has no memory.",
			}),
		),
		wait: Type.Optional(
			Type.Boolean({
				description:
					"Answer once it runs on the new host (the default), or `false` as soon as the move has begun (`moving`). " +
					"Either way a failed move leaves it where and as it was.",
			}),
		),
	},
	{
		title: "MoveSandboxBody",
		description: "Where to move it, and whether its memory goes with it. Every field is optional.",
	},
);

export const StopSandboxBody = Type.Object(
	{
		keepMemory: Type.Optional(
			Type.Boolean({
				description: "Pause instead: keep its memory as well as its disk (`paused`). microVMs only. Default false.",
			}),
		),
		wait: Type.Optional(Type.Boolean({ description: "Answer once it is `stopped` or `paused`." })),
	},
	{ title: "StopSandboxBody" },
);

export const ResumeSandboxBody = Type.Object(
	{
		size: Type.Optional(SandboxSizeName),
		wait: Type.Optional(Type.Boolean({ description: "Answer once it is `running` (or `error`)." })),
	},
	{ title: "ResumeSandboxBody" },
);

export const RecoverSandboxBody = Type.Object(
	{ wait: ResumeSandboxBody.properties.wait },
	{ title: "RecoverSandboxBody" },
);

export const StartSandboxBody = Type.Object(
	{
		...ResumeSandboxBody.properties,
		dropMemory: Type.Optional(
			Type.Boolean({
				description:
					"Whether a paused sandbox's memory may be let go. `false` refuses to start a paused one (`conflict`, with " +
					"`details.code` `sandbox_paused`), which `resume` carries on instead; any other state starts as usual. Default " +
					"`true`, as every start did before this field.",
			}),
		),
	},
	{ title: "StartSandboxBody" },
);

export const ForkSandboxBody = Type.Object(
	{
		name: Type.Optional(Type.String({ maxLength: SANDBOX_NAME_MAX_LENGTH })),
		snapshotId: Type.Optional(
			Type.String({ description: "Fork from this snapshot of the sandbox. Default: its newest, or its live state." }),
		),
		size: Type.Optional(SandboxSizeName),
		count: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "How many copies; default 1." })),
		visibility: Type.Optional(SandboxVisibility),
		labels: Type.Optional(Type.Record(Type.String(), Type.String())),
		wait: Type.Optional(Type.Boolean()),
	},
	{ title: "ForkSandboxBody" },
);

export const ForkedSandboxes = Type.Object({ items: Type.Array(Sandbox) }, { title: "ForkedSandboxes" });

export type NewSandboxType = Static<typeof NewSandboxType>;
export type SandboxState = Static<typeof SandboxState>;
export type SandboxNextStep = Static<typeof SandboxNextStep>;
export type SandboxOnHostLost = Static<typeof SandboxOnHostLost>;
export type SandboxNotRunningCode = Static<typeof SandboxNotRunningCode>;
export type SandboxNotRunning = Static<typeof SandboxNotRunning>;
export type SandboxVisibility = Static<typeof SandboxVisibility>;
export type SandboxCapabilities = Static<typeof SandboxCapabilities>;
export type GuestCapabilities = Static<typeof GuestCapabilities>;
export type GuestFeature = Static<typeof GuestFeature>;
export type Sandbox = Static<typeof Sandbox>;
export type CreateSandboxBody = Static<typeof CreateSandboxBody>;
export type RecoverSandboxBody = Static<typeof RecoverSandboxBody>;
export type ForkSandboxBody = Static<typeof ForkSandboxBody>;
export type UpgradeSandboxBody = Static<typeof UpgradeSandboxBody>;
export type MoveSandboxBody = Static<typeof MoveSandboxBody>;
export type SandboxMovePlan = Static<typeof SandboxMovePlan>;
export type SandboxMoveTarget = Static<typeof SandboxMoveTarget>;
export type SandboxTemplate = Static<typeof SandboxTemplate>;
export type SandboxStartup = Static<typeof SandboxStartup>;
