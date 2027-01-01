/**
 * Hosts, the super-admin's and an account's own, how they join, and the keys the control plane signs their grants
 * with.
 */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { accountQuery, id } from "./common.ts";
import { SandboxType } from "./sandbox-shapes.ts";
import { UsageSparklines } from "./usage.ts";

export const HostState = Type.Union(
	[Type.Literal("online"), Type.Literal("unreachable"), Type.Literal("draining"), Type.Literal("revoked")],
	{
		title: "HostState",
		description:
			"`online`: connected and taking sandboxes. `unreachable`: its connection dropped; its sandboxes can't be reached " +
			"until it is back. `draining`: connected, but takes no new sandboxes. `revoked`: its credential is revoked.",
	},
);

const bytes = (description: string) => Type.Integer({ minimum: 0, description });

export const HostDiskUsage = Type.Object(
	{
		totalBytes: bytes("The size of the filesystem that holds the host's files."),
		usedBytes: bytes("What is used on it, by anything."),
		savedSnapshotsBytes: bytes(
			"Saved snapshots: of the snapshot files counted here, those every account's saved snapshots on the host hold, " +
				"each file once.",
		),
		automaticSnapshotsBytes: bytes(
			"The rest of the host's snapshots: automatic ones, and any Kantel has no record of.",
		),
		sandboxesBytes: bytes("Sandboxes' own disks, and their memory while they're stopped."),
		imagesBytes: bytes("Base images: the guest kernel and root filesystems, and templates' root filesystems."),
		templatesBytes: bytes("Template snapshots, which new sandboxes start from."),
		bundlesBytes: bytes("The cache of bundle images that sandboxes mount."),
		otherBytes: bytes("The rest of the used space: the operating system, logs and other programs."),
		measuredAt: Timestamp,
	},
	{
		title: "HostDiskUsage",
		description:
			"What takes the space on a host's disk, as the host measured it last (every few minutes), counting only files " +
			"on the filesystem that holds the host's files. Each file counts once, in the first of these it is in: " +
			"bundles, images, templates, sandboxes, snapshots. Memory a stop's snapshot shares with its sandbox counts " +
			"for the sandbox. Snapshots are split into saved and automatic by Kantel's own records, not by the host.",
	},
);

const mib = (description: string) => Type.Integer({ minimum: 0, description });

const percent = (description: string) => Type.Number({ minimum: 0, maximum: 100, description });

export const HostMemory = Type.Object(
	{
		mode: Type.Union([Type.Literal("reserved"), Type.Literal("used")], {
			description:
				"How the host admits microVMs' memory. `reserved`: by what they were given, up to `maxRatio` times " +
				"`capacityMiB`. `used` (memory over-commit, experimental): by `committedMiB`, what they use and may soon use, " +
				"within what the machine has available and up to `maxRatio` times `capacityMiB` given.",
		}),
		state: Type.Union([Type.Literal("ok"), Type.Literal("tight"), Type.Literal("refusing"), Type.Literal("critical")], {
			description:
				"How short of memory the host is. `tight`: it reclaims guests' page cache. `refusing`: it refuses new " +
				"sandboxes. `critical`: it ends the largest process in the guest holding the most memory.",
		}),
		totalMiB: mib("The machine's memory, or the limit of the control group kantel-host runs in."),
		reserveMiB: mib("What is kept for the host's own processes and never given to sandboxes."),
		capacityMiB: mib("`totalMiB` less `reserveMiB`."),
		reservedMiB: mib("What the host's sandboxes were given."),
		committedMiB: mib(
			"What its microVMs count for: each its peak of the last minutes plus headroom, at most its size.",
		),
		guestUsedMiB: mib("What its microVMs' guests say they use, page cache aside."),
		residentMiB: mib("What its microVMs hold of the machine's memory, their guests' page cache included."),
		availableMiB: mib("What the machine has available now (MemAvailable)."),
		swapUsedMiB: mib("Swap in use on the machine."),
		pressureSome: percent("Memory pressure: the share of the last 10 seconds some task waited on memory."),
		pressureFull: percent("The share of the last 10 seconds every task waited on memory."),
		maxRatio: Type.Number({
			minimum: 0,
			description: "The most sandboxes may be given, as a multiple of `capacityMiB`.",
		}),
		measuredAt: Type.Optional(Timestamp),
	},
	{
		title: "HostMemory",
		description: "A host's memory, in MiB, as it last reported it (every heartbeat).",
	},
);

export const HostMeshPeer = Type.Object(
	{
		hostId: id("The peer's host ID: another host of the same pool."),
		path: Type.String({
			description:
				"How the host reaches it. `direct`: straight to one of its endpoints, with a handshake in the last 3 minutes. " +
				"`none`: no handshake in the last 3 minutes, so it can't reach it now. A newer host may say another.",
		}),
		endpoint: Type.Optional(
			Type.String({ description: "The address and UDP port it reaches the peer on now, such as `203.0.113.7:51820`." }),
		),
		lastHandshake: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"When it last completed a handshake with the peer, epoch milliseconds, UTC. Absent before the first.",
			}),
		),
		rttMs: Type.Optional(
			Type.Number({
				minimum: 0,
				description:
					"The round trip of its last probe of the peer's mesh address, in milliseconds. Absent when that got no answer.",
			}),
		),
	},
	{ title: "HostMeshPeer", description: "One mesh peer as a host reaches it, as the host last reported it." },
);

export const HostMesh = Type.Object(
	{
		address: Type.String({ description: "The host's own address on its pool's mesh, an IPv6 address." }),
		peers: Type.Array(HostMeshPeer, { description: "The other hosts of its pool, each as it reaches it." }),
	},
	{
		title: "HostMesh",
		description:
			"How a host reaches the other hosts of its pool over the pool's WireGuard mesh, as it last reported it (every " +
			"heartbeat). Absent from a host without a mesh (its pool's sync is off, or its host agent is older) and from one " +
			"that isn't connected.",
	},
);

export const HostEvacuationState = Type.Union(
	[Type.Literal("running"), Type.Literal("done"), Type.Literal("failed"), Type.Literal("stopped")],
	{
		title: "HostEvacuationState",
		description:
			"`running`: its sandboxes are being moved off, at most two at a time. `done`: each has moved, or was skipped " +
			"with its reason. `failed`: it ended with a move that failed, or it couldn't carry on (`reason`). `stopped`: the " +
			"host was undrained, which ends it; a move under way then finishes.",
	},
);

/** What a host's evacuation and its summary on the host both have. */
const evacuationProgress = {
	state: HostEvacuationState,
	reason: Type.Optional(
		Type.String({ description: "Why it failed or stopped, where that wasn't a sandbox's move (each says its own)." }),
	),
	startedAt: Timestamp,
	endedAt: Type.Optional(Timestamp),
	moved: Type.Integer({ minimum: 0, description: "The sandboxes moved to another host." }),
	remaining: Type.Integer({ minimum: 0, description: "Those still to move, or moving now." }),
	skipped: Type.Integer({ minimum: 0, description: "Those that can't move, each with its reason." }),
	failed: Type.Integer({ minimum: 0, description: "Those whose move failed: each is where it was, as it was." }),
};

export const HostEvacuationProgress = Type.Object(evacuationProgress, {
	title: "HostEvacuationProgress",
	description: "How far the host's last evacuation (`POST /hosts/{hostId}/evacuation`) has got.",
});

export const HostEvacuationSandbox = Type.Object(
	{
		sandboxId: id("The sandbox's ID."),
		name: Type.Optional(Type.String({ description: "Its name, where the caller may see the sandbox." })),
		type: SandboxType,
		state: Type.Union(
			[
				Type.Literal("waiting"),
				Type.Literal("moving"),
				Type.Literal("moved"),
				Type.Literal("skipped"),
				Type.Literal("failed"),
			],
			{
				description:
					"`waiting`: its turn hasn't come (or it is starting or stopping, and is taken once it has). `moving`: its " +
					"move is under way (`phase`). `moved`: it is on `hostId` now. `skipped`: it can't move (`reason`): an " +
					"isolate, kept to its host by its create, in error, or no other host in its pool can take it. `failed`: its " +
					"move failed (`reason`), and it is where it was.",
			},
		),
		phase: Type.Optional(
			Type.Union(
				[Type.Literal("copying"), Type.Literal("stopping"), Type.Literal("final-copy"), Type.Literal("starting")],
				{ description: "Where its move has got, while it moves: as its own `move.phase`." },
			),
		),
		hostId: Type.Optional(Type.String({ description: "The host it moved to." })),
		keptMemory: Type.Optional(
			Type.Boolean({
				description: "Moved, whether its memory went with it, so its programs carried on; `false`, it restarted there.",
			}),
		),
		reason: Type.Optional(
			Type.String({ description: "Why it was skipped, why its move failed, or why it restarted where it moved." }),
		),
	},
	{ title: "HostEvacuationSandbox", description: "One sandbox of a host's evacuation." },
);

export const HostEvacuation = Type.Object(
	{
		hostId: id("The host's ID."),
		...evacuationProgress,
		sandboxes: Type.Array(HostEvacuationSandbox, {
			description: "Each sandbox that was on the host when it began, or came onto it since, in the order taken.",
		}),
	},
	{
		title: "HostEvacuation",
		description:
			"Moving every sandbox off a draining host, each to another host in its pool, so it can be updated, resized or " +
			"retired: two at a time, each as a move does by default (keeping its memory where the hosts match, restarting " +
			"it otherwise). It carries on across a control plane restart.",
	},
);

export const Host = Type.Object(
	{
		id: id("The host's ID, such as `host_6t5r4e`."),
		name: Type.String(),
		state: HostState,
		version: Type.Optional(Type.String({ description: "Its host agent's version." })),
		latestVersion: Type.Optional(
			Type.String({
				description:
					"The version hosts should run: the deployment's `KANTEL_HOST_VERSION` when it sets one, otherwise Kantel's " +
					"latest release. Absent when neither is known.",
			}),
		),
		updateAvailable: Type.Optional(
			Type.Boolean({
				description:
					"True when it runs an older version than `latestVersion` (any other, when the deployment sets " +
					"`KANTEL_HOST_VERSION`), so it can be updated. Absent otherwise.",
			}),
		),
		updating: Type.Optional(
			Type.Object(
				{
					version: Type.String({ description: "The version it's moving to." }),
					requestedAt: Timestamp,
				},
				{
					title: "HostUpdate",
					description:
						"An update asked for in the last 10 minutes that the host hasn't connected on yet. Absent once it " +
						"has, once it says it failed (`updateFailed`), or after 10 minutes, when it didn't take.",
				},
			),
		),
		updateFailed: Type.Optional(
			Type.Object(
				{
					version: Type.String({ description: "The version it was to move to." }),
					reason: Type.String({ description: "Why it didn't, as the host says." }),
					at: Timestamp,
				},
				{
					title: "HostUpdateFailure",
					description:
						"How its last update failed. Absent when none has since its host agent started, while another is under " +
						"way, and from a host agent from before it said.",
				},
			),
		),
		os: Type.Optional(Type.String()),
		arch: Type.Optional(Type.Union([Type.Literal("x86_64"), Type.Literal("aarch64")])),
		tiers: Type.Array(SandboxType, { description: "The sandbox types it runs." }),
		kvm: Type.Boolean(),
		nestedVirtualisation: Type.Boolean(),
		cpuFingerprint: Type.Optional(
			Type.String({
				description:
					"Its CPU as a microVM sees it: vendor, family, model and a hash of the CPUID features it offers a guest, " +
					"such as `AuthenticAMD family 25 model 97, features sha256:0123456789abcdef`. A snapshot's memory restores " +
					"only onto a host with the same. Absent for a host without microVMs, or one from before it said.",
			}),
		),
		runtimeFingerprints: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"The microVM runtimes it restores snapshots with, one for each host image it has: Firecracker, guest " +
					"kernel, image, sticky drives and balloon, such as " +
					"`firecracker=v1.17.0;kernel=6.1.102+0123456789ab;image=host-images-20261103;sticky=4`. A snapshot's " +
					"memory restores only onto a host with its runtime among these and the same CPU. Absent for a host " +
					"without microVMs, or one from before it said.",
			}),
		),
		vmsConfined: Type.Optional(
			Type.Boolean({
				description:
					"Whether each VM the host starts has its Firecracker process run as a user of its own, seeing only that VM's " +
					"files. `false`: the machine couldn't do that, so they run as the host agent's own user, and only the VM " +
					"itself keeps a sandbox in. Absent for a host that runs no VMs, or one from before it said.",
			}),
		),
		refusesNewMicrovms: Type.Optional(
			Type.Boolean({
				description:
					"`true` when the deployment puts no new microVM on this host: it asks a shared host for `vmsConfined: true` " +
					"first (`KANTEL_REQUIRE_CONFINED_VMS`), and this one says `false` or nothing. MicroVMs already on it run on, " +
					"start again and fork there, and move off it. Absent otherwise.",
			}),
		),
		capacity: Type.Object(
			{
				vcpus: Type.Integer(),
				memoryMb: Type.Integer(),
				diskGb: Type.Integer(),
			},
			{ title: "HostCapacity" },
		),
		allocated: Type.Object(
			{
				sandboxes: Type.Integer(),
				vcpus: Type.Integer(),
				memoryMb: Type.Integer(),
				diskGb: Type.Integer(),
			},
			{ title: "HostAllocated" },
		),
		labels: Type.Record(Type.String(), Type.String()),
		accountId: Type.Optional(
			id(
				"The account the host belongs to, when it was added to one by its people: only that account's " +
					"sandboxes run on it. Absent for a host the deployment's super-admin joined, which any account's sandboxes " +
					"may use.",
			),
		),
		poolId: Type.Optional(
			id(
				"The pool it is in (`Pool`): one of its account's pools, or of the deployment's for a shared host. Absent " +
					"only from a host this control plane hasn't seen since pools came in.",
			),
		),
		joinTokenId: Type.Optional(
			id(
				"The ID of the join token it joined with (`HostJoinToken`), so whoever made the token can tell the host is " +
					"theirs. Absent from a host that joined before this was kept.",
			),
		),
		joinedAt: Timestamp,
		lastSeenAt: Type.Optional(Timestamp),
		drainedAt: Type.Optional(
			Type.Integer({
				description: "Unix timestamp in ms when the host entered draining state. Absent when not draining.",
			}),
		),
		usage: Type.Optional(UsageSparklines),
		diskUsage: Type.Optional(HostDiskUsage),
		memory: Type.Optional(HostMemory),
		mesh: Type.Optional(HostMesh),
		evacuation: Type.Optional(HostEvacuationProgress),
		savedSnapshotBytesLimit: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"The most bytes of saved snapshots each account may keep on this host. Each saved snapshot counts at its full " +
					"size, the files it shares with other snapshots included, so copies that share files count separately. " +
					"A save past it answers `exhausted`, counting what the account saved on this host; a copy of a snapshot saved " +
					"on another host is made here only where the account's saves and copies here leave room for it. Absent: no limit.",
			}),
		),
	},
	{
		title: "Host",
		description: "A machine that runs sandboxes. It dials out to the control plane; it takes no inbound ports.",
	},
);

export const HostList = Type.Object({ items: Type.Array(Host) }, { title: "HostList" });

export const HostPath = Type.Object({ hostId: id("The host's ID.") }, { title: "HostPath" });

export const UpdateHostBody = Type.Object(
	{
		name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
		labels: Type.Optional(Type.Record(Type.String(), Type.String())),
		draining: Type.Optional(Type.Boolean({ description: "Stop placing new sandboxes on it." })),
		pool: Type.Optional(
			Type.String({
				minLength: 1,
				description:
					"Moves it to this pool, an ID or name among its owner's pools (its account's, or the deployment's for a " +
					"shared host), on its own with no other change. Only a draining host with no sandboxes moves (`conflict` " +
					"otherwise): drain it, let its sandboxes go, move it, then undrain it.",
			}),
		),
		savedSnapshotBytesLimit: Type.Optional(
			Type.Union([Type.Integer({ minimum: 0 }), Type.Null()], {
				description:
					"The most bytes of saved snapshots each account may keep on this host (`Host.savedSnapshotBytesLimit`); " +
					"`null` removes the limit.",
			}),
		),
	},
	{ title: "UpdateHostBody" },
);

export const FetchHostStickyDiskBody = Type.Object(
	{
		stickyDiskId: id("The sticky disk's ID."),
		version: id("The version to fetch: one a host in the same pool holds."),
	},
	{ title: "FetchHostStickyDiskBody" },
);

export const FetchHostSnapshotBody = Type.Object(
	{
		snapshotId: id("The saved snapshot's ID."),
	},
	{ title: "FetchHostSnapshotBody" },
);

export const CreateHostJoinTokenBody = Type.Object(
	{
		name: Type.Optional(Type.String({ maxLength: 100 })),
		labels: Type.Optional(Type.Record(Type.String(), Type.String())),
		pool: Type.Optional(
			Type.String({
				minLength: 1,
				description: "The pool the host joins, an ID or name among the deployment's pools. Default: its default pool.",
			}),
		),
		expiresInMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 10080, description: "Default 60." })),
	},
	{ title: "CreateHostJoinTokenBody" },
);

export const HostJoinToken = Type.Object(
	{
		id: id("The token's ID."),
		token: Type.String({ description: "`kth_…`, shown once. It joins one host." }),
		command: Type.String({ description: "The one-line command that installs and registers a host with it." }),
		expiresAt: Timestamp,
	},
	{ title: "HostJoinToken" },
);

export const PublicUrl = Type.Object(
	{
		publicUrl: Type.String({
			description:
				"Where hosts reach this control plane: the address in every join command, such as `https://kantel.example.com`.",
		}),
		source: Type.Union([Type.Literal("console"), Type.Literal("deployment")], {
			description:
				"`console`: a super-admin set it here. `deployment`: the deployment's own (`KANTEL_PUBLIC_URL`, or the address the call came in at).",
		}),
		deploymentUrl: Type.String({ description: "The deployment's own, which `publicUrl` goes back to when cleared." }),
		loopback: Type.Boolean({
			description:
				"`publicUrl` is a loopback address (`127.0.0.1`, `localhost`): only a host on the same machine can join.",
		}),
	},
	{ title: "PublicUrl" },
);

const GrantKeyId = Type.String({ description: "The key's ID, which each grant it signs names as `kid`." });

const GrantPublicKey = Type.String({ description: "The Ed25519 public key, its 32 raw bytes in base64url." });

export const GrantKeys = Type.Object(
	{
		current: Type.Object(
			{
				id: GrantKeyId,
				publicKey: GrantPublicKey,
				since: Type.Integer({
					description: "When it was made, on first use or by a rotation: epoch milliseconds, UTC.",
				}),
			},
			{ description: "The key that signs grants now." },
		),
		next: Type.Optional(
			Type.Object(
				{
					id: GrantKeyId,
					publicKey: GrantPublicKey,
					from: Type.Integer({ description: "When it begins signing: epoch milliseconds, UTC." }),
				},
				{
					description:
						"The key a rotation made, which hosts already accept and which signs from `from`, 3 minutes after the " +
						"rotation, once every connected host has it. Absent between rotations.",
				},
			),
		),
		retired: Type.Array(
			Type.Object({
				id: GrantKeyId,
				publicKey: GrantPublicKey,
				until: Type.Integer({
					description:
						"When hosts stop accepting grants it signed, a grant's lifetime and a minute after the next key began " +
						"signing: epoch milliseconds, UTC.",
				}),
			}),
			{ description: "Keys rotated out that hosts still accept, oldest first." },
		),
	},
	{ title: "GrantKeys" },
);

export const HostReleaseCheck = Type.Object(
	{
		checked: Type.Boolean({
			description:
				"True when this call read Kantel's latest release again. False when another check was made in the last 30 " +
				"seconds, whose answer stands: nothing more was read.",
		}),
		latestVersion: Type.Optional(
			Type.String({
				description:
					"The latest kantel-host release now known, which hosts' `latestVersion` and `updateAvailable` follow. Absent " +
					"when none has been read.",
			}),
		),
	},
	{ title: "HostReleaseCheck" },
);

export const SetPublicUrlBody = Type.Object(
	{
		publicUrl: Type.Union([Type.String({ maxLength: 2048 }), Type.Null()], {
			description: "An http(s) origin, such as `https://kantel.example.com`; `null` goes back to the deployment's own.",
		}),
	},
	{ title: "SetPublicUrlBody" },
);

export const CreateAccountJoinTokenBody = Type.Object(
	{
		account: accountQuery,
		name: Type.Optional(
			Type.String({ maxLength: 100, description: "The host's name. Default: the machine's hostname." }),
		),
		labels: Type.Optional(Type.Record(Type.String(), Type.String())),
		pool: Type.Optional(
			Type.String({
				minLength: 1,
				description: "The pool the host joins, an ID or name. Default: the account's default pool.",
			}),
		),
		expiresInMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 10080, description: "Default 60." })),
	},
	{ title: "CreateAccountJoinTokenBody" },
);

export const AccountJoinToken = Type.Object(
	{
		id: id("The token's ID."),
		accountId: id("The account the host joins: only its sandboxes will run there."),
		token: Type.String({ description: "`kth_…`, shown once. It joins one host, once, before `expiresAt`." }),
		command: Type.String({
			description:
				"The one-line command that installs the host agent on a Linux machine and joins it with the token. The host " +
				"dials out to this deployment and keeps that connection open, so it needs no inbound port.",
		}),
		expiresAt: Timestamp,
	},
	{ title: "AccountJoinToken" },
);

export type Host = Static<typeof Host>;
export type HostMesh = Static<typeof HostMesh>;
export type HostEvacuation = Static<typeof HostEvacuation>;
export type HostEvacuationProgress = Static<typeof HostEvacuationProgress>;
export type HostEvacuationSandbox = Static<typeof HostEvacuationSandbox>;
export type HostEvacuationState = Static<typeof HostEvacuationState>;
export type HostMeshPeer = Static<typeof HostMeshPeer>;
export type HostDiskUsage = Static<typeof HostDiskUsage>;
export type HostMemory = Static<typeof HostMemory>;
export type HostState = Static<typeof HostState>;
export type HostJoinToken = Static<typeof HostJoinToken>;
export type PublicUrl = Static<typeof PublicUrl>;
export type GrantKeys = Static<typeof GrantKeys>;
export type AccountJoinToken = Static<typeof AccountJoinToken>;
