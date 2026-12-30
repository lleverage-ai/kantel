/**
 * The host registry and the compute plane's dispatch: join tokens, registration, the hosts' connections (through the
 * hub), the operator's view and changes, and sandboxes placed on hosts and reached through them.
 *
 * The public sandbox API (docs/site/src/content/docs/api/reference/sandboxes.md) is built over `sandboxes` here; this
 * package doesn't decide who may use which sandbox, only where it runs and how it is reached.
 */
import {
	type TarEntry,
	UPGRADE_MOVE_LIMITS,
	UPGRADE_WORKSPACE,
	upgradeOutcomeUnknown,
	writeTar,
} from "@kantel/compute";
import { type Clock, isKantelError, KantelError, placementError, systemClock } from "@kantel/contracts";
import type { HostCluster } from "./cluster.ts";
import {
	cpuFingerprintText,
	parseHostCapacity,
	parseHostFacts,
	parseHostUsage,
	parseMountStatuses,
	storedCapacity,
	storedFacts,
	withoutAdmission,
} from "./facts.ts";
import { createReliableHub, type HostCallOptions, type ReliableHub } from "./host-calls.ts";
import {
	type CallOptions,
	createHostHub,
	DEFAULT_CALL_TIMEOUT_MS,
	type FileOpenParams,
	HostCallError,
	type HostLinkClose,
	type OpenedFile,
	type PortSink,
	type PortStream,
} from "./hub.ts";
import { meshAddressFor, meshPeerChanged, meshPeersAmong, meshPrefix, runsMesh } from "./mesh.ts";
import { type MoveMemoryWay, moveLinkRate, moveMemoryWay, movePauseMs } from "./move-memory.ts";
import {
	GUEST_FEATURES,
	HOST_CLOSE_REVOKED,
	HOST_FEATURES,
	type HostBucketSource,
	type HostCapacity,
	type HostDiskFetchParams,
	type HostDiskLimits,
	type HostDiskLocateParams,
	type HostDiskLocateResult,
	type HostDiskUsage,
	type HostEgress,
	type HostEgressRecord,
	type HostEnvAnswer,
	type HostExecResult,
	type HostFacts,
	type HostFetchProgress,
	type HostGitSigning,
	type HostGrantKey,
	type HostHello,
	type HostImageChannel,
	type HostIsolateRuntime,
	type HostMemoryReport,
	type HostMeshHealth,
	type HostMeshPeer,
	HostMethods,
	type HostMount,
	type HostMountStatus,
	type HostObjectKind,
	type HostSandbox,
	type HostSandboxExportParams,
	type HostSandboxExportResult,
	type HostSandboxMemory,
	type HostSandboxUsage,
	type HostSecrets,
	type HostSigningKey,
	type HostSigningRecord,
	type HostSize,
	type HostStickyDisk,
	type HostStickyHolding,
	type HostTemplateBoot,
	type HostTemplateBuild,
	type HostTemplateBuilt,
	type HostUpdateFailure,
	type HostUsageReport,
	type HostWelcome,
	type HostWelcomeMesh,
	needsEgressPolicy,
	SANDBOX_MEMORY_KIND,
	type SandboxTier,
} from "./protocol.ts";
import {
	DEFAULT_HOST_UPDATE_URL,
	type HostReleases,
	needsUpdate,
	plainVersion,
	type ReleaseCheck,
} from "./releases.ts";
import {
	bootsFreshInstead,
	buildFitsOn,
	type Candidate,
	type HeldMemory,
	type Placement as HostPlacement,
	hostSizeNamed,
	isRefusal,
	makesCustomShapes,
	place,
	type Shape,
	shapeOn,
	sizeOn,
} from "./scheduler.ts";
import { snapshotRef } from "./snapshot-refs.ts";
import { admits, type HostRecord, type HostStore, isLeftover, type PlacementRecord } from "./store.ts";

/** Whether a host reports enforcing egress grants and protected variables. */
export const enforcesPolicy = (host: HostRecord): boolean =>
	storedFacts(host.facts)?.features?.includes(HOST_FEATURES.egressPolicy) === true;

/** Whether a host reports supporting host-side Git signing. */
export const supportsGitSigning = (host: HostRecord): boolean =>
	storedFacts(host.facts)?.features?.includes(HOST_FEATURES.gitSigning) === true;

/** The feature a host needs to mount each kind of source, and what a mount it can't do says. */
const MOUNT_KINDS = {
	bundle: { feature: HOST_FEATURES.mountsBundle, refusal: "This host can't mount bundles yet" },
	bucket: { feature: HOST_FEATURES.mountsBucket, refusal: "This host can't mount buckets yet" },
	manifest: { feature: HOST_FEATURES.mountsManifest, refusal: "This host can't mount manifests yet" },
} as const;

/** A boot's mounts as a host with some features takes them. */
export interface MountHandoff {
	/** The mounts the host can do, for the call's `mounts` (sent only when there are some). */
	readonly send: readonly HostMount[];
	/**
	 * Every mount's status once the host answered with `sandbox`, in the order given: `failed` (and `unsent`) for one it
	 * can't do, else what it reported for that path, or `pending`. Undefined when there were no mounts.
	 */
	status(sandbox: HostSandbox | undefined): HandoffMountStatus[] | undefined;
}

/**
 * A mount's status after a hand-off. `unsent`: the host was never sent it (it can't do that kind), so this `failed` is
 * the only word it will get, whatever the order of the host's own reports.
 */
export type HandoffMountStatus = HostMountStatus & { readonly unsent?: true };

/**
 * Splits `mounts` by what a host with `features` can mount. A host that predates mounts would ignore the field and
 * answer as if it had mounted them, so it is sent only those it reports doing, and the others are `failed` at once.
 */
export function mountHandoff(
	features: readonly string[] | undefined,
	mounts: readonly HostMount[] | undefined,
): MountHandoff {
	const all = mounts ?? [];
	const can = (mount: HostMount) => features?.includes(MOUNT_KINDS[mount.kind].feature) === true;
	return {
		send: all.filter(can),
		status(sandbox) {
			if (all.length === 0) return undefined;
			const reported = new Map((parseMountStatuses(sandbox?.mounts) ?? []).map((status) => [status.path, status]));
			return all.map((mount): HandoffMountStatus => {
				if (!can(mount)) {
					return { path: mount.path, status: "failed", error: MOUNT_KINDS[mount.kind].refusal, unsent: true };
				}
				return reported.get(mount.path) ?? { path: mount.path, status: "pending" };
			});
		},
	};
}

/** `mounts` for a call's params: present only when there are some. */
const mountsParam = (handoff: MountHandoff) => (handoff.send.length === 0 ? {} : { mounts: handoff.send });

/** A bundle's tar as the compute plane answers it for a host. */
export interface HostBundle {
	readonly sizeBytes: number;
	readonly body: ReadableStream<Uint8Array>;
}
/** Whether a host reports templates (`HOST_FEATURES.templates`): only such a host is sent a build or a template create. */
export const runsTemplates = (host: HostRecord): boolean =>
	storedFacts(host.facts)?.features?.includes(HOST_FEATURES.templates) === true;
/**
 * Whether a host builds templates' custom images in a build microVM (`HOST_FEATURES.templateImages`, beside
 * `templates`): only such a host is sent a custom image's build or create.
 */
export const buildsTemplateImages = (host: HostRecord): boolean =>
	runsTemplates(host) && storedFacts(host.facts)?.features?.includes(HOST_FEATURES.templateImages) === true;

export const JOIN_TOKEN_PREFIX = "kth_";
export const HOST_CREDENTIAL_PREFIX = "khc_";

/** A host as the operator sees it (the API contract's `Host`). */
export interface HostView {
	readonly id: string;
	readonly name: string;
	readonly state: "online" | "unreachable" | "draining" | "revoked";
	readonly version?: string;
	/** The version hosts should run: the operator's (`desiredVersion`), else Kantel's latest release, once read. */
	readonly latestVersion?: string;
	/** It runs an older version than `latestVersion` (any other, when the operator set it), so it can be updated. */
	readonly updateAvailable?: boolean;
	/** How its last update failed (`HostUpdateFailure`), as it last said. */
	readonly updateFailed?: HostUpdateFailure;
	readonly os?: string;
	readonly arch?: "x86_64" | "aarch64";
	readonly tiers: readonly SandboxTier[];
	/** The microVM sizes it offers. */
	readonly sizes: readonly HostSize[];
	/** The disk it gives a microVM off its sizes, where it says. */
	readonly disk?: HostDiskLimits;
	readonly kvm: boolean;
	readonly nestedVirtualisation: boolean;
	/** What it does beyond protocol 1 as first released (`HOST_FEATURES`). */
	readonly features: readonly string[];
	/** What its isolate runtime can do, as it last said (its hello's facts); absent until it has said. */
	readonly isolate?: HostIsolateRuntime;
	/** Its CPU fingerprint as text (`cpuFingerprintText`), from its facts; absent until it has said. */
	readonly cpuFingerprint?: string;
	/** Its microVM runtime fingerprints (`HostRuntime.runtime`), from its facts; absent until it has said. */
	readonly runtimeFingerprints?: readonly string[];
	readonly capacity: { readonly vcpus: number; readonly memoryMb: number; readonly diskGb: number };
	/**
	 * The disk it had free when it last reported (its hello or a heartbeat), what placement admits a create against;
	 * `capacity.diskGb` is the same, else what it had free when it started. Absent until it has reported.
	 */
	readonly freeDiskGb?: number;
	/** What takes the space on its disk, from its latest heartbeat that measured it (`HostDiskUsage`). */
	readonly diskUsage?: HostDiskUsage;
	/** Its memory, from its latest report. */
	readonly memory?: Omit<HostMemoryReport, "admission">;
	/**
	 * How it reaches its mesh peers, from its latest report, while it is connected: a report from before it dropped
	 * says nothing about now. Absent from a host without a mesh (its pool's sync off, or an older host agent).
	 */
	readonly mesh?: HostMeshHealth;
	readonly allocated: {
		readonly sandboxes: number;
		readonly vcpus: number;
		readonly memoryMb: number;
		readonly diskGb: number;
	};
	readonly labels: { readonly [key: string]: string };
	/** The account whose own host it is, which alone may use it; absent for a shared host. */
	readonly accountId?: string;
	/** The pool it is in (`HostRecord.poolId`); absent until the compute plane has said. */
	readonly poolId?: string;
	/**
	 * Its address in its pool's mesh (`HostRecord.mesh`): only for a host that runs the mesh, given in the pool it is in
	 * now. Whether the pool has sync on, so the address is up, is the compute plane's to say.
	 */
	readonly meshAddress?: string;
	readonly joinedAt: number;
	readonly lastSeenAt?: number;
	readonly drainedAt?: number;
}

export interface JoinTokenView {
	readonly id: string;
	/** Shown once. */
	readonly token: string;
	readonly command: string;
	readonly expiresAt: number;
}

/** A pool's placement settings, as the compute plane keeps them (`Pool.vcpusPerCpu`, `Pool.placement` balanced). */
export interface PoolPlacement {
	readonly vcpusPerCpu?: number;
	readonly balanced?: boolean;
}

export interface CreateSandboxInput {
	readonly sandboxId?: string;
	/**
	 * The caller's attempt at making this sandbox (`SandboxSpec.attempt`), kept on its placement (`PlacementRecord.attempt`)
	 * so a report of it is known to be about this attempt.
	 */
	readonly attempt?: number;
	readonly tier: SandboxTier;
	/** A microVM's named size, as asked for before shapes. Default `default`; `shape` wins. */
	readonly size?: string;
	/**
	 * A microVM's vCPUs and memory, and its disk where one is chosen, or an isolate's memory (`vcpus` 0). A shape off the
	 * host's named sizes boots from scratch; an isolate's memory is recorded on its host, not enforced.
	 */
	readonly shape?: Shape;
	/**
	 * The organisation or account; isolates of one owner share a VM. An account's own host takes only that
	 * owner's sandboxes, so a sandbox with no owner never goes on one.
	 */
	readonly owner?: string;
	readonly labels?: { readonly [key: string]: string };
	readonly env?: { readonly [key: string]: string };
	readonly sshAuthorizedKeys?: readonly string[];
	readonly egress?: HostEgress;
	readonly gitSigning?: HostGitSigning;
	readonly signingVersion?: number;
	/** Only these hosts may take it (the control plane's eligible hosts: online, not draining, labelled). */
	readonly hostIds?: readonly string[];
	/**
	 * The pool `hostIds` were chosen in: a host in another as it admits it (moved since) refuses it. Absent, or where the
	 * registry doesn't know the host's pool yet, any.
	 */
	readonly poolId?: string;
	/** Start from this snapshot, which is on the one host `hostIds` names. */
	readonly from?: string;
	/** Read-only mounts: those the chosen host can do are sent, the others answered `failed` (`mountHandoff`). */
	readonly mounts?: readonly HostMount[];
	/** Sticky disks (microVMs only): it goes only on a host that runs them (`HOST_FEATURES.stickyDisks`). */
	readonly stickyDisks?: readonly HostStickyDisk[];
	/**
	 * Made from a template (microVMs only); one with a `snapshot` goes on the one host `hostIds` names, which holds it,
	 * and restores it only when it was built as the create's size or shape.
	 */
	readonly template?: HostTemplateBoot;
	/**
	 * Per-host template snapshot IDs (`tsn_…`) when eligible hosts restore different runtime snapshots. When the chosen
	 * host appears here (and did not fall back to `freshHosts`), its entry overrides `template.snapshot`.
	 */
	readonly templateSnapshots?: Readonly<Record<string, string>>;
	/** Per-host base image provenance matching `templateSnapshots`, persisted on admission for lost-create settlement. */
	readonly templateSnapshotImages?: Readonly<Record<string, string>>;
	/**
	 * With a template `snapshot`: the other hosts the create may use, which don't hold it. The emptiest of them boots the
	 * template fresh instead when the hosts holding it would be much fuller (`bootsFreshInstead`); else they're ignored.
	 */
	readonly freshHosts?: readonly string[];
	/**
	 * The sandbox is made again here after its host was lost (`ComputeServiceOptions.hostLostAfterMs`, a sandbox whose
	 * `onHostLost` is `recreate`): its placement is the one that lost host's fence holds (`sandboxes.fence`), or what an
	 * earlier try of this left, and the new one takes it over, owing that host the fenced copy's removal (`cleanup`,
	 * `fenced`), done when it connects again, before it is used. Refused (`conflict`) when the placement is anything
	 * else, or owes another host a removal already. A create that fails puts the fenced placement back as it was.
	 */
	readonly replacesLost?: { readonly hostId: string };
}

/**
 * A microVM to make from an isolate (`sandboxes.upgrade`): a microVM create's input, without a template or mounts. One
 * `from` a snapshot goes on the snapshot's host, the one `hostIds` names, as a create from it does.
 */
export type UpgradeSandboxInput = Omit<CreateSandboxInput, "sandboxId" | "tier" | "mounts" | "template">;

/** An upgrade's microVM: its placement, and whether its own host (`host`) or Kantel (`control-plane`) moved its files. */
export interface UpgradedSandbox extends SandboxPlacement {
	readonly path: "host" | "control-plane";
	readonly files: number;
	readonly bytes: number;
}

/**
 * A microVM's move to another host in its pool (`sandboxes.move`, docs/design/disk-store.md, "Moving a sandbox to
 * another host"): Kantel's ID for it, which its source exports as the version of the sandbox's object and its target
 * fetches; the hosts it may go to, or the one asked for; whether it runs; and how it starts there.
 */
export interface MoveSandboxInput {
	readonly operationId: string;
	/** Its account: an account's own host takes only that account's sandboxes. */
	readonly owner?: string;
	/** Only these hosts may take it (the control plane's eligible hosts); its own is never one. */
	readonly hostIds?: readonly string[];
	/** The one host asked for, among `hostIds`. */
	readonly to?: string;
	/** The pool it is kept to: the target must be in it as it admits the move, as its own host is. */
	readonly poolId?: string;
	/** Present when the moved sandbox uses host-side Git signing (restricts targets to signing-capable hosts). */
	readonly gitSigning?: HostGitSigning;
	/**
	 * The start's params on the target, for the features it reports, as a boot sends them (its egress, revision and the
	 * mounts that host takes), and how to read the mounts' statuses from its answer.
	 */
	readonly start: (features: readonly string[]) => {
		readonly params: object;
		readonly mounts?: (sandbox: HostSandbox) => readonly HostMountStatus[] | undefined;
	};
	/** Told, with the target, once the sandbox's files are there and it starts there. */
	readonly onStarting?: (hostId: string) => void;
	/**
	 * It runs (`HOST_FEATURES.sandboxMoveRunning` on both hosts): copied as it runs, then stopped without its memory,
	 * copied again over the first copy (only the blocks written since), and started on the target.
	 */
	readonly running?: boolean;
	/**
	 * Awaited, with the target, before a running sandbox is stopped for its final copy: rejects when it may not be
	 * stopped (it changed meanwhile), and the move is rolled back with the sandbox running where it was.
	 */
	readonly onStopping?: (hostId: string) => Promise<void>;
	/** Told, with the target, once a running sandbox is stopped and its final copy is being made. */
	readonly onFinalCopy?: (hostId: string) => void;
	/**
	 * Keep its memory (`HOST_FEATURES.sandboxMoveMemory` on both hosts), where the target's CPU and runtime match: a
	 * running sandbox is stopped keeping it, and a paused one's goes, so it carries on there. A target where it can be
	 * kept is chosen first. Elsewhere it restarts, as without.
	 */
	readonly keepMemory?: boolean;
	/**
	 * Awaited once the target is chosen and the move kept on the placement, before anything is sent: the target, and
	 * whether its memory goes too (and why not; the reason names no host). A rejection gives the move up, its intent
	 * cleared, or, where that can't be done (or the move was sent before), rejects `upgradeOutcomeUnknown`, for
	 * `settleMove`.
	 */
	readonly onPlanned?: (hostId: string, memory: MoveMemoryWay) => Promise<void>;
}

/** A move's dry run (`sandboxes.planMove`): its account, the hosts it may go to, its pool, and whether it runs. */
export interface MovePlanInput {
	readonly owner?: string;
	readonly hostIds?: readonly string[];
	readonly poolId?: string;
	readonly running?: boolean;
	readonly gitSigning?: HostGitSigning;
}

/**
 * One host a move may take a sandbox to, as a dry run answers it: whether a move there keeps its memory (and why not),
 * and for one that does, the pause it is expected to take (`pauseMs`: `memoryBytes` over the link's rate, as the hosts
 * measured it or, with neither measured, assumed).
 */
export interface MovePlanHost {
	readonly hostId: string;
	readonly memory: MoveMemoryWay;
	readonly memoryBytes?: number;
	readonly pauseMs?: number;
	readonly bytesPerSecond?: number;
	readonly rateMeasured?: boolean;
}

/** The version a running sandbox's first copy is exported as, made as it runs: its move's, marked. */
export const moveLiveVersion = (operationId: string): string => `${operationId}-live`;

/** Where an upgrade's tar is put in the microVM before its host extracts it (and deletes it). */
const UPGRADE_STAGING = "/tmp/.kantel-upgrade.tar";
/** Makes `/workspace` a link to the upgraded files, as root: an empty directory there is replaced. */
const UPGRADE_LINK = `set -e\nif [ -d /workspace ] && [ ! -L /workspace ]; then rmdir /workspace; fi\nln -sfn ${UPGRADE_WORKSPACE} /workspace`;
/** How long an isolate's host may take to hold it still for an upgrade: its wait for a command under way, and more. */
const FREEZE_TIMEOUT_MS = 3 * 60_000;
/** How much of a file one read from an isolate's host takes, as Kantel moves its files to another host. */
const UPGRADE_READ_BYTES = 8 * 1024 * 1024;
/** The most of the tar one write carries to the microVM's host: a bigger one goes in parts, joined there. */
const UPGRADE_WRITE_BYTES = 24 * 1024 * 1024;

/** How many of an isolate's files are read at once as Kantel moves them to another host. */
const UPGRADE_READS = 16;

/** An entry of an isolate's `/workspace` as an upgrade to another host lists it, before its files are read. */
type WorkspaceEntry =
	| { readonly kind: "directory"; readonly name: string }
	| { readonly kind: "symlink"; readonly name: string; readonly target: string }
	| {
			readonly kind: "file";
			readonly name: string;
			readonly path: string;
			readonly size: number;
			readonly mode: number;
	  };

/**
 * The target a link at `name` (relative to `/workspace`) gets in an upgrade's tar, as kantel-host's own upgrade makes
 * it (`workspaceLink` in apps/host/internal/isolate/upgrade.go): one to `/workspace` or a path under it, which the
 * isolate resolves in its workspace, made relative to the link's directory (the rest of the path as it was, `..` and
 * all), so it points at the same file in the microVM and the host's extractor, which refuses an absolute link, takes
 * it. Any other is left as it was: one out of the workspace is refused there.
 */
const workspaceLink = (name: string, target: string): string => {
	const top = "/workspace";
	if (target !== top && !target.startsWith(`${top}/`)) return target;
	const rest = target.slice(top.length).replace(/^\/+/, "");
	const up = "../".repeat(name.split("/").length - 1);
	if (rest === "") return up === "" ? "." : up.slice(0, -1);
	return up + rest;
};

/**
 * Whether `target`, read as text from a link at `name` (relative to `/workspace`), stays in the workspace: the microVM's
 * extractor's test (`linkInside` in apps/host/internal/guest/extract.go), which never reads through the links it names.
 */
const linkStaysInside = (name: string, target: string): boolean => {
	if (target === "" || target.startsWith("/")) return false;
	let depth = name.split("/").length - 1;
	for (const part of target.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (depth === 0) return false;
			depth--;
		} else depth++;
	}
	return true;
};

/** Bounds on `resolveInWorkspace`'s work, which reads targets the guest wrote (as in kantel-host's). */
const MAX_LINK_TARGET = 4096;
const MAX_LINK_STEPS = 4096;
const MAX_LINK_HOPS = 40;

/** A listed entry, as `resolveInWorkspace` needs it: a directory, a file, or a link and its target. */
type ListedKind = { readonly kind: "directory" | "file" } | { readonly kind: "symlink"; readonly target: string };

/**
 * Walks `target` (relative, or absolute in `/workspace`) from `dir` as the isolate does, following the links it passes
 * through (not a last one, which is what the link names), at most `MAX_LINK_HOPS`. Every component it passes through
 * must be a directory or a link in `listed`, as the isolate needs it to be (a missing one, or a file, is ENOENT or
 * ENOTDIR there): one that isn't, a walk out of the workspace, a loop or too much work answers undefined. Else the path
 * in the workspace ("" for its top) it ends at. As `resolveInWorkspace` in apps/host/internal/isolate/upgrade.go.
 */
const resolveInWorkspace = (
	listed: ReadonlyMap<string, ListedKind>,
	dir: string,
	target: string,
): string | undefined => {
	const cur: string[] = target.startsWith("/") || dir === "" ? [] : dir.split("/");
	// What is left to walk, last component first, so each step takes one off the end.
	const pending: string[] = [];
	const push = (to: string): boolean => {
		if (to.length > MAX_LINK_TARGET) return false;
		let rest = to;
		if (to.startsWith("/")) {
			if (to !== "/workspace" && !to.startsWith("/workspace/")) return false;
			cur.length = 0;
			rest = to.slice("/workspace".length);
		}
		// "." stays, as a trailing "/" does (as "."): what comes before either must be a directory, as in the isolate.
		const parts = rest.split("/");
		if (rest.endsWith("/") && parts.length > 1) parts[parts.length - 1] = ".";
		for (let index = parts.length - 1; index >= 0; index--) {
			const part = parts[index];
			if (part !== undefined && part !== "") pending.push(part);
		}
		return true;
	};
	if (!push(target)) return undefined;
	let hops = 0;
	let steps = 0;
	for (let part = pending.pop(); part !== undefined; part = pending.pop()) {
		if (++steps > MAX_LINK_STEPS) return undefined;
		if (part === ".") continue;
		if (part === "..") {
			if (cur.length === 0) return undefined;
			cur.pop();
			continue;
		}
		cur.push(part);
		// The last component: what the link names, there or not.
		if (pending.length === 0) break;
		const entry = listed.get(cur.join("/"));
		if (entry?.kind === "directory") continue;
		if (entry?.kind !== "symlink") return undefined;
		if (++hops > MAX_LINK_HOPS) return undefined;
		cur.pop();
		if (!push(entry.target)) return undefined;
	}
	return cur.join("/");
};

/**
 * The target a link at `name` gets in an upgrade's tar, as kantel-host's own upgrade makes it (`exportLink` in
 * apps/host/internal/isolate/upgrade.go): `workspaceLink`'s, where that stays in the workspace as text; else, where the
 * isolate resolves it in the workspace through a link it names (`jump -> deep/sub`, then `jump/../../file`), the path to
 * that file relative to the link's directory. Any other is left as it was: the extractor refuses it.
 */
const exportLink = (listed: ReadonlyMap<string, ListedKind>, name: string, target: string): string => {
	const text = workspaceLink(name, target);
	if (linkStaysInside(name, text)) return text;
	const at = name.lastIndexOf("/");
	const resolved = resolveInWorkspace(listed, at < 0 ? "" : name.slice(0, at), text);
	if (resolved === undefined) return text;
	const up = "../".repeat(name.split("/").length - 1);
	if (resolved === "") return up === "" ? "." : up.slice(0, -1);
	return up + resolved;
};

/** A file of a sandbox, as `sandbox.files.list` answers it. */
interface ListedFile {
	readonly path: string;
	readonly type: string;
	readonly size: number;
	readonly mode?: number;
	readonly target?: string;
}

function base64Of(bytes: Uint8Array): string {
	let binary = "";
	for (let at = 0; at < bytes.length; at += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	}
	return btoa(binary);
}

function bytesOf(base64: string): Uint8Array {
	const binary = atob(base64);
	const out = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) out[index] = binary.charCodeAt(index);
	return out;
}

/** A template build as the compute plane asks for it: the host gives the disk, as it would for a create of the shape. */
export type TemplateBuildInput = Omit<HostTemplateBuild, "diskGiB">;

/** A microVM host's runtime, from its facts: what a template snapshot made there restores onto. */
export interface HostTemplateRuntime {
	readonly hostId: string;
	/** Absent for a host from before templates. */
	readonly guestKernel?: string;
	readonly firecracker?: string;
	/** It builds templates' custom images in a build microVM (`HOST_FEATURES.templateImages`). */
	readonly customImages?: boolean;
}

/**
 * How long a template build may take: its base image pulled, a boot, and its setup (which the host bounds at 30
 * minutes). A create from a template is given as long: booting fresh, it pulls the image and runs the setup too.
 */
export const TEMPLATE_BUILD_TIMEOUT_MS = 50 * 60_000;
/** How long a custom image's template build may take: its build microVM (which the host bounds at 45 minutes) too. */
export const TEMPLATE_IMAGE_BUILD_TIMEOUT_MS = 100 * 60_000;
/**
 * How long a fork, or a create from a sandbox's snapshot, may take: the host writes the machine's memory and copies its
 * disk, gigabytes each, which on a busy disk took 150-300 s for a 4 vCPU / 16 GB microVM with 16 GB on its disk. Past
 * the default call timeout the sandbox was put in `error` while its host went on and started it.
 */
export const DISK_COPY_TIMEOUT_MS = 30 * 60_000;
/**
 * How long a move's call whose host's connection went as it waited waits for the host to connect again, to be sent
 * again (`HostsServiceOptions.moveReconnectWaitMs`). A host's connection to the control plane drops now and then (a
 * gateway's link reset, an update), and the copy it was making carries on past it.
 */
export const MOVE_RECONNECT_WAIT_MS = 2 * 60_000;
/** How long a move waiting for its host to connect again waits between looks. */
const MOVE_RECONNECT_POLL_MS = 1_000;
/** How often a host still making a sandbox its hello named is asked what came of it (`followStarting`). */
const STARTING_POLL_MS = 1_000;
/**
 * How long a move's copy to a host that reports its fetches' bytes (`HOST_FEATURES.fetchBytes`) may go without its
 * fetch moving before it is given up, once `DISK_COPY_TIMEOUT_MS` from its first send have passed: a copy over a slow
 * link goes on for as long as its bytes keep arriving. The host gives up a request to a holder after 2 minutes
 * without a byte, and tries each holder again.
 */
export const MOVE_COPY_STALL_MS = 10 * 60_000;
/** The most a move's copy to a host that reports its fetches' bytes is waited for, however it moves. */
export const MOVE_COPY_CEILING_MS = 24 * 60 * 60_000;
/** How often a move's copy's progress is looked at: as often as its target reports it, on its heartbeat. */
const MOVE_COPY_POLL_MS = 15_000;

/** How far each fetch had got at a move's last look at its target's (`copyMoved`): its bytes and blocks in place. */
type FetchesSeen = ReadonlyMap<string, { readonly bytes: number; readonly inPlace: number }>;

/**
 * Whether a move's copy of `sandboxId` moved since `seen`, by its target's fetches as it last reported them
 * (`HostCapacity.fetches`), and how far they have got now. A fetch of the sandbox's (its disk's, or its memory's) moved
 * when its bytes or blocks in place went up. With none of its own under way, any of the host's moving is: its own
 * waits its turn behind them, or for the root image its disk is over.
 */
function copyMoved(
	fetches: readonly HostFetchProgress[],
	sandboxId: string,
	seen: FetchesSeen,
): { readonly moved: boolean; readonly seen: FetchesSeen } {
	const running = fetches.filter((fetch) => fetch.state === "running");
	const own = running.filter(
		(fetch) => fetch.objectId === sandboxId && (fetch.kind === "sandbox" || fetch.kind === SANDBOX_MEMORY_KIND),
	);
	const now = new Map<string, { bytes: number; inPlace: number }>();
	let moved = false;
	for (const fetch of own.length > 0 ? own : running) {
		const key = `${fetch.kind}/${fetch.objectId}/${fetch.version}`;
		const at = { bytes: fetch.bytes ?? 0, inPlace: fetch.inPlace };
		const before = seen.get(key) ?? { bytes: 0, inPlace: 0 };
		if (at.bytes > before.bytes || at.inPlace > before.inPlace) moved = true;
		now.set(key, at);
	}
	return { moved, seen: now };
}

/** Join tokens kept elsewhere, such as by the compute API, which mints them (`createHostJoinToken`). */
export interface ExternalJoinTokens {
	/**
	 * Whether an account still takes hosts. Asked once a host joined with an account's token is stored: one whose account
	 * closed meanwhile (its person deleted their account) is revoked before its credential is handed back.
	 */
	accountOpen?(accountId: string): Promise<boolean>;
	/**
	 * Spends the token with this SHA-256 hex once: its name and labels, the account an account's join token joins the
	 * host to, and the pool; or undefined if unknown, used or expired.
	 */
	spendJoinToken(
		hash: string,
		hostId: string,
		now: number,
	): Promise<
		| {
				readonly id: string;
				readonly name?: string;
				readonly labels: { readonly [key: string]: string };
				readonly accountId?: string;
				readonly poolId?: string;
		  }
		| undefined
	>;
}

/**
 * What hosts ask of the compute plane over their link, which owns the sandboxes' records: their protected values, and
 * keeping their egress logs. Each is given the host the connection was checked against.
 */
export interface HostComputeLink {
	/** A sandbox's protected values, or `undefined` unless the sandbox is on `hostId`. */
	secrets(hostId: string, sandboxId: string): Promise<HostSecrets | undefined>;
	/** A sandbox's env as the compute plane has it now, or `undefined` unless the sandbox is on `hostId`. */
	env?(hostId: string, sandboxId: string): Promise<HostEnvAnswer | undefined>;
	/** A sandbox's Git signing key for host memory only, or `undefined` unless the sandbox is on `hostId`. */
	signing?(hostId: string, sandboxId: string): Promise<HostSigningKey | undefined>;
	recordEgress(hostId: string, records: readonly HostEgressRecord[]): Promise<void>;
	recordSigning?(hostId: string, records: readonly HostSigningRecord[]): Promise<void>;
	/**
	 * Fills in the bases a host reports for its own sandboxes (`HostSandbox.base`, image patching: its hello and events)
	 * and snapshots (its snapshot list, read once a connection), so what was made before it versioned its images shows
	 * its base without another boot (`ComputeService.recordBases`). A snapshot is named by its ref (`snapshotRef`:
	 * `<hostId>/<id>`, or a saved snapshot's ID alone).
	 */
	recordBases?(
		hostId: string,
		reports: {
			readonly sandboxes?: readonly { readonly sandboxId: string; readonly base: string; readonly baseAt?: number }[];
			readonly snapshots?: readonly { readonly ref: string; readonly base: string }[];
		},
	): Promise<void>;
	/**
	 * Updates the sizes of a host's snapshots to what they take on its disk now (`HOST_FEATURES.snapshotSizes`), from its
	 * snapshot list, read once a connection and every `SNAPSHOT_SIZES_REFRESH_MS`: each snapshot's bytes and what of them
	 * are its own, and the files several share, by their refs. A snapshot is named by its ref (`snapshotRef`:
	 * `<hostId>/<id>`, or a saved snapshot's ID alone) (`ComputeService.recordSnapshotSizes`).
	 */
	recordSnapshotSizes?(
		hostId: string,
		sizes: readonly { readonly ref: string; readonly sizeBytes: number; readonly uniqueBytes?: number }[],
		shared?: readonly { readonly refs: readonly string[]; readonly bytes: number }[],
	): Promise<void>;
	/**
	 * A host's `bucket.fetch`: the bucket source with its credentials opened, or `undefined` unless the sandbox is on
	 * `hostId` and mounts it (`ComputeService.bucketSourceForHost`).
	 */
	bucketSource?(hostId: string, sandboxId: string, bucketSourceId: string): Promise<HostBucketSource | undefined>;
	/**
	 * A host's holdings, from each hello and heartbeat that says what it holds, received at `at`: the catalogue's copies
	 * on that host are made what it reports (`ComputeService.recordHoldings`). Called by the gateway holding the
	 * connection alone.
	 */
	recordHoldings?(hostId: string, at: number, holdings: HostHoldingsReport): Promise<void>;
	/** A host's `disk.locate` (`ComputeService.locateDisk`). */
	locateDisk?(hostId: string, params: HostDiskLocateParams): Promise<HostDiskLocateResult>;
	/**
	 * A grant for host `to` to fetch a version of an object of `accountId`'s from the hosts `from`
	 * (`ComputeService.grantFetch`), signed with the control plane's grant key: a move's (kind `sandbox`), whose holders
	 * the registry knows. `not_supported` while there is no grant key.
	 */
	grantFetch?(grant: {
		readonly kind: "sandbox" | typeof SANDBOX_MEMORY_KIND;
		readonly objectId: string;
		readonly version: string;
		readonly accountId: string;
		readonly from: readonly string[];
		readonly to: string;
	}): Promise<string>;
	/**
	 * The grant keys hosts accept fetch grants from, for their welcomes (`ComputeService.grantKeys`): the one that signs
	 * first, then those rotated out. Undefined while there are none. A failure is logged and the welcome goes without, so
	 * a host still connects (and keeps the keys it has).
	 */
	grantKeys?(): Promise<readonly HostGrantKey[] | undefined>;
	/**
	 * A host's later word on a sandbox's mounts, a `sandbox.mounts` event (`ComputeService.reportMounts`): only for a
	 * sandbox whose placement is on that host. `mountsAt` is when the host set them (absent from an older host).
	 */
	reportMounts?(
		hostId: string,
		sandboxId: string,
		mounts: readonly HostMountStatus[],
		mountsAt?: number,
	): Promise<void>;
	/**
	 * A host's word on whether a running microVM's guest agent answers (`HOST_FEATURES.guestHealth`): `health`
	 * `unresponsive` with its `reason` while it doesn't, absent once it does (`ComputeService.reportHealth`), `healthAt`
	 * ordering them. Only for a sandbox whose placement is on that host.
	 */
	reportHealth?(
		hostId: string,
		sandboxId: string,
		health: string | undefined,
		reason: string | undefined,
		healthAt?: number,
	): Promise<void>;
	/**
	 * A host's word that a sandbox's machine there ended without Kantel asking: it reports the sandbox `stopped` (or
	 * `error`) with an `error` saying why, in an event when the VM exits (its memory guard, the kernel's OOM killer at
	 * its limit, a crash) or in its hello after a restart (`ComputeService.reportExit`). A stop Kantel asks for leaves
	 * no error, so it is never sent for one; the compute plane takes it only for a sandbox it has `running` there, and
	 * only for the machine its run booted: `healthAt` is the host's last health stamp for the machine that ended
	 * (absent from a host that predates sending it with a stopped sandbox).
	 */
	reportExit?(hostId: string, sandboxId: string, error: string, healthAt?: number): Promise<void>;
	/**
	 * A host connected here (its hello welcomed) or its connection here ended: whether its sandboxes can be reached
	 * changed (`ComputeService.reportHostConnection`). Called by the gateway holding the connection alone.
	 */
	hostConnection?(hostId: string, connected: boolean): Promise<void>;
	/**
	 * A lost host's fenced sandbox is about to be deleted on it (`sandboxes.fence`): the compute plane records it as lost,
	 * with its event, if a loss pass hadn't yet (`ComputeService.reportSandboxLost`), and answers whether the host may
	 * delete it now: false while a move or upgrade under way defers its loss, when it stays fenced, to be asked again. A
	 * failure leaves it fenced, and the host unused, to be tried again.
	 */
	sandboxLost?(hostId: string, sandboxId: string, attempt?: number): Promise<boolean>;
	/**
	 * Whether a pool has sync on (`ComputeService.poolSync`): only its hosts that run the mesh get their place in it
	 * (`HostWelcome.mesh`) and their peers (`mesh.peers`). Absent, no pool has.
	 */
	poolSync?(poolId: string): Promise<boolean>;
	/**
	 * A pool's placement settings (`ComputeService.poolPlacement`): the most vCPUs it lets each of its hosts book for each
	 * of its CPUs, past which placement counts a host as full, and whether it balances its sandboxes evenly over its hosts
	 * rather than preferring those with a sticky disk's head or a template's snapshot. Undefined, or absent, neither.
	 */
	poolPlacement?(poolId: string): Promise<PoolPlacement | undefined>;
	/**
	 * A bundle's tar for a host, or `undefined` unless the sandbox is on `hostId` and mounts it
	 * (`ComputeService.bundleForHost`).
	 */
	bundle?(hostId: string, sandboxId: string, digest: string): Promise<HostBundle | undefined>;
	/**
	 * A use of a sandbox through the relay (`ComputeService.noteActivity`, for its idle stop): a port stream opened to it
	 * (`sandboxes.openPort`: SSH, the desktop or browser, a hosted port's request or WebSocket), and each frame either
	 * way. Called for every frame, so it must be cheap. Absent: nothing counts.
	 */
	activity?(sandboxId: string): void;
	/**
	 * Keeps a host's usage tick, checked (`parseHostUsage`). `shared`: it came from the replica holding the host's
	 * connection, not from the host (`recordSharedUsage`). Absent: ticks are dropped.
	 */
	recordUsage?(
		hostId: string,
		usage: HostUsageReport & { readonly sandboxes: readonly HostSandboxUsage[] },
		options?: { readonly shared?: boolean },
	): Promise<void>;
	/**
	 * The host images Kantel wants hosts on, for their welcome (image patching, experimental): from the base image index's
	 * `host` entry, its `stable` version. Absent (the feature off), or undefined (no such version), the welcome has none
	 * and hosts keep the images they have. A failure is logged and the welcome goes without, so a host still connects.
	 */
	images?(): Promise<HostImageChannel | undefined>;
}

export interface HostsServiceOptions {
	readonly store: HostStore;
	readonly clock?: Clock;
	/** Where hosts reach this deployment, for the join command: `https://kantel.example.com`. */
	readonly publicUrl: string;
	/**
	 * The join command, with `{url}` and `{token}`. Default: the host installer from Kantel's latest GitHub Release,
	 * `curl -fsSL https://github.com/lleverage-ai/kantel/releases/latest/download/install.sh | sudo sh -s -- --url {url} --token {token}`.
	 */
	readonly joinCommand?: string;
	/**
	 * The version hosts should run, and where they get it (`{version}`, `{os}`, `{arch}`; default
	 * `DEFAULT_HOST_UPDATE_URL`). With `desiredVersion`, every connected host is told to move to it.
	 */
	readonly desiredVersion?: string;
	readonly updateUrl?: string;
	/**
	 * Kantel's latest release, without `desiredVersion`: hosts older than it are said to be out of date
	 * (`HostView.updateAvailable`), and `updateAgent` moves one to it. Nothing moves a host on its own.
	 */
	readonly releases?: HostReleases;
	readonly heartbeatSeconds?: number;
	/**
	 * How long a host's connection may carry nothing before it is closed and the host taken as disconnected (default three
	 * heartbeats, `HostHubOptions.heartbeatDeadlineMs`).
	 */
	readonly heartbeatDeadlineMs?: number;
	readonly callTimeoutMs?: number;
	/**
	 * How long calls wait for a host whose link has just dropped (`host-calls.ts`; default `HOST_RETURN_WAIT_MS`). 0
	 * waits for nothing, and asks nothing again.
	 */
	readonly reconnectWaitMs?: number;
	/** How long an upgrade's call to its isolate's host waits for its answer (default `DISK_COPY_TIMEOUT_MS`). */
	readonly upgradeTimeoutMs?: number;
	/** How long a move's call whose host's connection went waits for it to connect again (default `MOVE_RECONNECT_WAIT_MS`). */
	readonly moveReconnectWaitMs?: number;
	/** What an upgrade moves between hosts at most (default `UPGRADE_MOVE_LIMITS`). */
	readonly upgradeMoveLimits?: { readonly files: number; readonly bytes: number };
	readonly log?: (message: string) => void;
	/** Called when a host RPC settles, with its duration in ms and method name, for per-request host wait attribution. */
	readonly onHostCall?: (durationMs: number, method: string) => void;
	/** Called once each time a host WebSocket link closes (`HostHubOptions.onLinkClose`). */
	readonly onLinkClose?: (event: HostLinkClose) => void;
	/** When the hosting process or Durable Object started, for link-close `uptimeMs` (`HostHubOptions.startedAt`). */
	readonly startedAt?: number;
	/**
	 * With several gateway replicas: records the hosts connected here, and sends calls for hosts connected to another
	 * replica there (`cluster.ts`).
	 */
	readonly cluster?: HostCluster;
}

export interface SandboxPlacement {
	readonly sandbox: HostSandbox;
	readonly hostId: string;
	/** The placement as written once the host answered, so the caller needn't read it back. */
	readonly placement?: PlacementRecord;
	/** Whether the host offers nested virtualisation, so the caller needn't read the host for it. */
	readonly nestedVirtualisation?: boolean;
	/** Each of the input's mounts' status (`MountHandoff.status`); absent when it named none. */
	readonly mounts?: readonly HostMountStatus[];
	/**
	 * The pool its host was in as it admitted it (`admits`), which the sandbox is in: the one asked for, where it was kept
	 * to one, or for one that wasn't, where it landed. Absent where the registry doesn't know the host's pool yet.
	 */
	readonly poolId?: string;
}

/**
 * What a capacity report says a host holds: its sticky disks' versions (`HostCapacity.stickyDisks`), its objects of
 * other kinds (`HostCapacity.holdings`), and the versions it is fetching (`HostCapacity.fetches`). Each absent says
 * nothing.
 */
export interface HostHoldingsReport {
	readonly stickyDisks?: readonly HostStickyHolding[];
	readonly objects?: HostCapacity["holdings"];
	readonly fetches?: HostCapacity["fetches"];
}

/**
 * What a host's last capacity report says of a version of a disk store object: when Kantel received the report (absent
 * with none), whether the host holds the version, and its fetch there as listed, `queued`, `running` or `failed` with
 * its error. Without `fetch`, the report lists no fetch of it, or says nothing of fetches (a host that doesn't fetch, or
 * from before it said).
 */
export interface HostObjectFetch {
	readonly at?: number;
	readonly held: boolean;
	readonly fetch?: HostFetchProgress;
}

/** A connected host's last capacity report's sticky disk holdings (`HostCapacity.stickyDisks`). */
export interface HostStickyReport {
	readonly hostId: string;
	/** When Kantel received the report: the host measured it a moment before. */
	readonly at: number;
	/** The versions it holds. Absent: it doesn't say (a host without sticky disks, or from before them), not none. */
	readonly stickyDisks?: readonly HostStickyHolding[];
}

export interface HostsService {
	readonly hub: ReliableHub;
	/** Deletes a sticky disk's version (or all its versions) from a host that runs sticky disks; `unavailable` if away. */
	stickyDelete(hostId: string, diskId: string, version?: string): Promise<void>;
	/** What each host connected here last reported holding of sticky disks, and when that report arrived. */
	stickyReports(): Promise<HostStickyReport[]>;
	/**
	 * Has a host fetch a disk version from its peers (`disk.fetch`, `HOST_FEATURES.diskSync`), resolving once the fetch
	 * has started, to when the host answered (the clock a capacity report's `HostObjectFetch.at` is on): a report received
	 * after says how this fetch goes. `unavailable` if away.
	 */
	diskFetch(hostId: string, params: HostDiskFetchParams): Promise<number>;
	/**
	 * What a host's last capacity report, as kept, says of a version of a disk store object (`HostObjectFetch`): whether
	 * it holds it (`HostCapacity.holdings`), as a fetch it was told of has arrived once it does, and how its fetch goes
	 * (`HostCapacity.fetches`).
	 */
	objectFetch(hostId: string, kind: HostObjectKind, objectId: string, version: string): Promise<HostObjectFetch>;
	/** Registration spends join tokens from here from now on, not the registry's own. */
	useJoinTokens(tokens: ExternalJoinTokens): void;
	/**
	 * Hosts' `secrets.fetch` and egress reports go to the compute plane from now on: it is made after this service, over
	 * a backend made from it. Before, a fetch is answered `unavailable` and a report is dropped.
	 */
	useCompute(link: HostComputeLink): void;
	/**
	 * A usage tick another replica passed on, from a host connected to it (`HostCluster.shareUsage`): checked, and kept
	 * as `shared`. The caller has checked that the replica holds the host.
	 */
	recordSharedUsage(hostId: string, usage: unknown): Promise<void>;
	createJoinToken(input: {
		readonly name?: string;
		readonly labels?: { readonly [key: string]: string };
		readonly expiresInMinutes?: number;
	}): Promise<JoinTokenView>;
	/** Trades a join token for a host ID and its credential (shown once). */
	register(input: {
		readonly token: string;
		readonly name?: string;
		readonly labels?: { readonly [key: string]: string };
		readonly facts?: HostFacts;
	}): Promise<{ readonly hostId: string; readonly credential: string }>;
	/** The host a credential is for, unless it is unknown or revoked. */
	authenticate(credential: string): Promise<HostRecord | undefined>;
	/**
	 * A bundle's tar, for a host (`GET /v1/hosts/bundles/{digest}`): `undefined` unless the sandbox is on `hostId` and
	 * mounts it; `unavailable` before the compute plane is linked.
	 */
	bundle(hostId: string, sandboxId: string, digest: string): Promise<HostBundle | undefined>;
	/**
	 * Every host. With `allocations: false` no placements are read and `allocated` is all zero: for a caller that needs
	 * only what the hosts are (the compute backend's capabilities), at one statement rather than one per host.
	 */
	list(options?: { readonly allocations?: boolean }): Promise<HostView[]>;
	get(hostId: string): Promise<HostView>;
	update(
		hostId: string,
		change: {
			readonly name?: string;
			readonly labels?: { readonly [key: string]: string };
			readonly draining?: boolean;
			/** The drain's or undrain's place in the compute plane's order: taken only over an older one. */
			readonly drainEpoch?: number;
			/** The pool the compute plane put it in: a move, once it has drained. */
			readonly poolId?: string;
		},
	): Promise<HostView>;
	revoke(hostId: string): Promise<HostView>;
	/**
	 * A pool's settings changed (its sync, as `HostComputeLink.poolSync` reads it now): each of its hosts that runs the
	 * mesh is sent its peers (none, with sync off) and its welcome again, which brings its mesh up or takes it down.
	 */
	poolChanged(poolId: string): Promise<void>;
	/**
	 * The control plane's grant keys changed (`ComputeHooks.grantKeys`): every host, wherever it is connected, is sent its
	 * welcome again, which carries them. A host missed is told on a heartbeat within `GRANT_KEYS_REFRESH_MS`.
	 */
	grantKeysChanged(): Promise<void>;
	/**
	 * Whether a sandbox is placed on the host, one being made there included (a lost one not), an upgrade under way
	 * makes its microVM there, or an upgraded isolate there is still to be deleted.
	 */
	holds(hostId: string): Promise<boolean>;
	/**
	 * Asks a connected host to update its kantel-host to `latestVersion`: it fetches the binary, checks it against the
	 * release's SHA256SUMS and restarts into it, its sandboxes running on. Answers once the binary is in place, with the
	 * version it is moving to; the host connects again on it a few seconds later. `conflict` when it's revoked or already
	 * on that version (or a newer one), `unavailable` when it isn't connected or no version is known, and `not_supported`
	 * when the host refuses.
	 */
	updateAgent(hostId: string): Promise<{ readonly version: string }>;
	/**
	 * Reads Kantel's latest kantel-host release again now (`HostReleases.check`), rather than on its hourly schedule, so
	 * hosts behind a release just published show as out of date at once: on every replica sharing the store. Done at most
	 * every `CHECK_GAP_MS`; within it, `checked` is false and nothing is read. `not_supported` when this control plane
	 * reads no release (the operator set the version, or KANTEL_HOST_RELEASES is `off`), `unavailable` when it can't be
	 * read.
	 */
	checkForUpdates(): Promise<ReleaseCheck>;
	readonly sandboxes: {
		create(input: CreateSandboxInput): Promise<SandboxPlacement>;
		/**
		 * The host a create of `input` would go on now, as `create` places it among the hosts it may use, without placing
		 * it: for a create whose snapshot that host fetches first. Refused as `create` would refuse it.
		 */
		choose(input: CreateSandboxInput): Promise<string>;
		fork(
			sandboxId: string,
			input?: {
				readonly newId?: string;
				readonly egress?: HostEgress;
				readonly gitSigning?: HostGitSigning;
				readonly clearGitSigning?: boolean;
				readonly signingVersion?: number;
				/** The fork's own environment (its own protected placeholders); absent, its source's. */
				readonly env?: { readonly [key: string]: string };
				/** The fork's mounts, as for a create (`mountHandoff`, with its source's host). */
				readonly mounts?: readonly HostMount[];
				/** The pool it is kept to, as a create's (`CreateSandboxInput.poolId`): its source's host must be in it. */
				readonly poolId?: string;
			},
		): Promise<SandboxPlacement>;
		/**
		 * Makes an isolate a microVM with the same ID and its files: on its own host where that host does it
		 * (`HOST_FEATURES.isolateUpgrade`, with room), else on another that may take it, the files moved by Kantel (up to
		 * `UPGRADE_MOVE_LIMITS`), the isolate deleted from its host once the microVM runs with them. A failure leaves the
		 * isolate as it was, placed where it was. Answers the microVM's placement, how its files went and how many.
		 */
		upgrade(sandboxId: string, input: UpgradeSandboxInput & { readonly operationId: string }): Promise<UpgradedSandbox>;
		/**
		 * Upgrade `operationId`'s outcome, for one whose answer or gateway was lost: done (the microVM, placed), or failed
		 * and rolled back. Rejects while a host it needs can't be reached.
		 */
		settleUpgrade(
			sandboxId: string,
			operationId: string,
		): Promise<
			| { readonly state: "done"; readonly upgraded: UpgradedSandbox }
			| { readonly state: "failed"; readonly reason?: string }
		>;
		/**
		 * Moves a stopped microVM to another host in its pool (`HOST_FEATURES.sandboxMove` on both), with its ID: its disk
		 * and sticky drives exported on its host and fetched by the target from it over the pool's mesh, then started there.
		 * The move is kept on the placement before anything is sent, the target reserved, and the placement switched only
		 * once the sandbox runs there; its source's copy is then deleted, owed until that host confirms it. A failure before
		 * the switch rolls it back: the target's copy cancelled, the source's export deleted, the sandbox stopped where it
		 * was. `upgradeOutcomeUnknown` when that can't be done yet (`settleMove` says). Sent again with the same
		 * `operationId`, it goes on with the first.
		 */
		move(sandboxId: string, input: MoveSandboxInput): Promise<SandboxPlacement>;
		/**
		 * A move's dry run: each host a move of the sandbox may take it to now (as `move` would choose among them, room
		 * and all), with what it does with its memory and the pause it would take. Nothing is kept or sent but the
		 * sandbox's host's `sandbox.memory`. Refused as `move` refuses one that can't move.
		 */
		planMove(sandboxId: string, input: MovePlanInput): Promise<readonly MovePlanHost[]>;
		/**
		 * Move `operationId`'s outcome, for one whose answer or gateway was lost: done (switched, the sandbox running on its
		 * new host), or failed and rolled back. Rejects while a host it needs can't be reached.
		 */
		settleMove(
			sandboxId: string,
			operationId: string,
		): Promise<
			| { readonly state: "done"; readonly moved: SandboxPlacement }
			| { readonly state: "failed"; readonly reason?: string }
		>;
		/** Any other method of a sandbox, on its host: stop, resume, exec, files, snapshots. */
		call<T = unknown>(sandboxId: string, method: string, params?: object, options?: CallOptions): Promise<T>;
		/**
		 * Deletes it where it is placed. With no placement, `not_found`, unless `options.hostId` names the host the compute
		 * plane's record says it is on: then it is settled by that host. Written off when the host is revoked or gone; deleted
		 * there when the host answers (one it no longer has is gone already); refused (`unavailable`) while the host can't be
		 * reached, so a disk that may still be on it isn't forgotten. One fenced (`fence`) whose host is away is done: its
		 * fence deletes it there when the host connects again.
		 */
		delete(sandboxId: string, options?: { readonly hostId?: string }): Promise<void>;
		/**
		 * Fences a lost host's sandboxes (`ComputeService`'s `hostLostAfterMs`): each of `sandboxIds` placed on `hostId` is
		 * kept there as `lost`, taking nothing its host reports, until the host connects again and deletes it, before it is
		 * used (`onFence`). Only while the host hasn't been seen since `seenAt`, the `lastSeenAt` it was judged lost by
		 * (absent: never seen), judged in each fence's own write (`HostStore.updatePlacementUnseen`): its hello moves it, so
		 * once a host has connected again, a fence for that loss is refused (`conflict`) and can never land after, whatever
		 * the host does next. Answers those fenced, now or before: one fenced already is answered whatever its host did since.
		 */
		fence(
			hostId: string,
			sandboxIds: readonly string[],
			seenAt: number | undefined,
		): Promise<readonly { readonly sandboxId: string; readonly attempt?: number }[]>;
		/**
		 * The sandboxes placed on a host, what a lost host's fence may cover: not a copy owed it by another's move or
		 * upgrade, nor one moving. One placed there whose compute record doesn't name it yet (a create or fork admitted
		 * there, its answer never seen) is among them.
		 */
		placedOnHost(hostId: string): Promise<readonly { readonly sandboxId: string; readonly attempt?: number }[]>;
		placement(sandboxId: string): Promise<PlacementRecord | undefined>;
		openPort(sandboxId: string, port: number, sink: PortSink): Promise<PortStream>;
		/**
		 * Opens a file of the sandbox as a stream on its host (`HostHub.openFile`). Not relayed between gateway replicas:
		 * `unavailable` when the host is connected to another one.
		 */
		openFile(sandboxId: string, params: Omit<FileOpenParams, "sandboxId">, sink: PortSink): Promise<OpenedFile>;
	};
	/** Template snapshots, which hosts build and keep apart from sandboxes' snapshots (microVMs only). */
	readonly templates: {
		/** The runtime of each connected microVM host that isn't draining and runs templates (`HOST_FEATURES.templates`). */
		runtimes(): Promise<HostTemplateRuntime[]>;
		/**
		 * Builds one on `hostId`, which must be one the build's owner may use, as a create's host must, and run templates.
		 * Admitted as a create is, it holds its machine's memory and disk until it ends: `exhausted` while the host has no
		 * room for them, whether this replica sees that or the host refuses it (`capacity`), having less room than its
		 * last report said (another replica's builds and creates since). Either is for trying again later.
		 */
		build(hostId: string, input: TemplateBuildInput): Promise<HostTemplateBuilt>;
		delete(hostId: string, snapshotId: string): Promise<void>;
	};
	close(): void;
}

function base64url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

const secret = (prefix: string) => `${prefix}${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
const shortId = (prefix: string) =>
	`${prefix}_${base64url(crypto.getRandomValues(new Uint8Array(9)))
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "")}`;

/** A secret's SHA-256, hex: what the records keep. */
export async function hashSecret(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const DEFAULT_JOIN_COMMAND =
	"curl -fsSL https://github.com/lleverage-ai/kantel/releases/latest/download/install.sh | sudo sh -s -- --url {url} --token {token}";
const LABEL_KEY = /^[a-z0-9][a-z0-9._/-]{0,62}$/i;
/** How many times a create places itself when creates at once take the vCPUs its pool lets the host chosen book. */
const VCPU_PLACE_ATTEMPTS = 3;
/** States that hold the sandbox's vCPUs and memory on its host; a stopped one holds only its disk. */
const LIVE = new Set(["starting", "running", "stopping"]);
/** How long a host has to fetch and check a new kantel-host before an update is given up on: 5 minutes. */
const UPDATE_TIMEOUT_MS = 5 * 60 * 1000;
/** How often a connected host is told again which images Kantel wants it on (image patching): 15 minutes. */
export const IMAGES_REFRESH_MS = 15 * 60 * 1000;

/**
 * How often a connected host that runs the mesh has what it was last told of its pool's mesh checked against what it
 * should have now, on a heartbeat: a telling missed (a read that failed, a replica that couldn't be reached, a change
 * whose telling failed after it was written) is made good within this.
 */
export const MESH_REFRESH_MS = 60 * 1000;

/**
 * How often a connected host has the grant keys it was last told checked against the control plane's, on a heartbeat:
 * a rotation's telling missed, or one done on another replica's store write alone, is made good within this.
 */
export const GRANT_KEYS_REFRESH_MS = 60 * 1000;
/**
 * How often a connected host's placements are looked at for a fence (`sandboxes.fence`), on a heartbeat: one written by
 * a replica that didn't yet see the host connected to another is carried out within this.
 */
const FENCE_CHECK_MS = 60 * 1000;

/**
 * How often a connected host's heartbeats are written to the store: half of `SEEN_BEFORE_START_MS` (120 s), so a process
 * that starts again still expects back the hosts connected before. In between, this process answers from the newest one
 * it had (`liveHeartbeats`). Other replicas have only the store to go by, so with any, one that says something else of
 * what they place by is written at once.
 */
export const HOST_HEARTBEAT_PERSIST_MS = 60 * 1000;

/**
 * How far free memory or committable memory must move before another replica needs an early store write rather than
 * waiting for the 60 s checkpoint (`HOST_HEARTBEAT_PERSIST_MS`); crossing `LOW_MEMORY_MIB` always writes early.
 */
const PLACEMENT_MEMORY_DELTA_MIB = 512;
const LOW_MEMORY_MIB = 2048;
/**
 * How far free disk must move before another replica needs an early store write; crossing `LOW_DISK_GIB` always
 * writes early.
 */
const PLACEMENT_DISK_DELTA_GIB = 10;
const LOW_DISK_GIB = 20;

/** What other replicas place by, of a host's report, apart from free memory/disk which are compared with thresholds. */
function placedBy({
	load1: _load1,
	disk: _disk,
	freeMemoryMiB: _freeMemoryMiB,
	freeDiskGiB: _freeDiskGiB,
	memory,
	mesh,
	...capacity
}: HostCapacity): string {
	return JSON.stringify({
		...capacity,
		...(memory === undefined
			? {}
			: {
					memory: [
						memory.mode,
						memory.state,
						memory.capacityMiB,
						memory.reservedMiB,
						memory.admission === undefined
							? undefined
							: [
									memory.admission.reservableMiB,
									memory.admission.startMiB,
									memory.admission.headroomMiB,
									memory.admission.headroomPercent,
								],
					],
				}),
		...(mesh === undefined
			? {}
			: { mesh: [mesh.address, mesh.peers.map((peer) => [peer.hostId, peer.path, peer.fetchBytesPerSecond])] }),
	});
}

/** Whether a numeric capacity gauge moved enough (or crossed its low-water mark) to matter to placement on another replica. */
function gaugeMoved(previous: number | undefined, current: number | undefined, delta: number, low: number): boolean {
	if (previous === current) return false;
	if (previous === undefined || current === undefined) return true;
	if (Math.abs(current - previous) >= delta) return true;
	return previous < low !== current < low;
}

/** Whether `current` differs from `previous` in a way that matters to placement on another gateway replica. */
function placementChanged(
	previous: { readonly key: string; readonly capacity: HostCapacity },
	key: string,
	current: HostCapacity,
): boolean {
	if (previous.key !== key) return true;
	if (gaugeMoved(previous.capacity.freeMemoryMiB, current.freeMemoryMiB, PLACEMENT_MEMORY_DELTA_MIB, LOW_MEMORY_MIB)) {
		return true;
	}
	if (gaugeMoved(previous.capacity.freeDiskGiB, current.freeDiskGiB, PLACEMENT_DISK_DELTA_GIB, LOW_DISK_GIB)) {
		return true;
	}
	return gaugeMoved(
		previous.capacity.memory?.admission?.committableMiB,
		current.memory?.admission?.committableMiB,
		PLACEMENT_MEMORY_DELTA_MIB,
		LOW_MEMORY_MIB,
	);
}

/** How often a connected host's snapshot list is read again for their sizes (`HOST_FEATURES.snapshotSizes`). */
export const SNAPSHOT_SIZES_REFRESH_MS = 10 * 60 * 1000;

/** The most groups of shared files a host's snapshot list may name (`HostSharedBytes`). */
export const MAX_SHARED_GROUPS = 10_000;

function labelsOf(value: unknown): { [key: string]: string } {
	if (value === undefined) return {};
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new KantelError("invalid", "Labels are an object of strings");
	}
	const out: { [key: string]: string } = {};
	for (const [key, label] of Object.entries(value)) {
		if (!LABEL_KEY.test(key) || typeof label !== "string" || label.length > 200) {
			throw new KantelError("invalid", `Label ${key} is not a valid label`);
		}
		out[key] = label;
	}
	return out;
}

const SANDBOX_ID = /^[a-z0-9][a-z0-9_-]{2,62}$/;
/** The calls that boot a sandbox on its host: its create, fork, start and resume. */
const BOOTS: ReadonlySet<string> = new Set([
	HostMethods.create,
	HostMethods.fork,
	HostMethods.start,
	HostMethods.resume,
]);

/** A shape as asked: whole vCPUs (0 for an isolate) and memory in MiB, at least 128, and a microVM's whole GiB of disk. */
function shapeIn(shape: Shape, tier: SandboxTier): Shape {
	const { vcpus, memoryMiB, diskGiB } = shape;
	if (!Number.isInteger(vcpus) || !Number.isInteger(memoryMiB) || memoryMiB < 128) {
		throw new KantelError("invalid", "A shape is whole vCPUs and at least 128 MiB of memory");
	}
	if (tier === "microvm" ? vcpus < 1 : vcpus !== 0) {
		throw new KantelError("invalid", tier === "microvm" ? "A microVM has at least 1 vCPU" : "An isolate has no vCPUs");
	}
	if (diskGiB === undefined) return { vcpus, memoryMiB };
	if (tier !== "microvm") throw new KantelError("invalid", "An isolate has no disk of its own");
	if (!Number.isInteger(diskGiB) || diskGiB < 1) throw new KantelError("invalid", "A disk is whole GiB, at least 1");
	return { vcpus, memoryMiB, diskGiB };
}

/** Kantel's errors for host calls that were sent and never answered (`HostCallError.unanswered`). */
const unansweredErrors = new WeakSet<object>();

/**
 * Refusals of a create's or fork's answer that came after its admission was taken (`settleAdmitted`): what it made is
 * dealt with there, and the placement as it is now (another's) is never removed for it (`unplace`).
 */
const lateErrors = new WeakSet<object>();

/**
 * Whether `error` is a host call that was sent and never answered: its link dropped, it timed out or was aborted, or the
 * replica holding the host lost it. The host may have carried it out, so nothing it would have changed is undone.
 */
export function unanswered(error: unknown): boolean {
	return typeof error === "object" && error !== null && unansweredErrors.has(error);
}

/** Kantel's errors for host calls whose host wasn't there to answer (`HostCallError.disconnected`). */
const awayErrors = new WeakSet<object>();

/**
 * Whether `error` is a host call whose host wasn't there, as this replica saw it: not connected, or gone while the call
 * waited. A peer replica's relay of the call doesn't carry it.
 */
export function hostWasAway(error: unknown): boolean {
	return typeof error === "object" && error !== null && awayErrors.has(error);
}

/** Kantel's errors for commands whose host said their sandbox was stopped keeping its memory as they ran. */
const suspendedErrors = new WeakSet<object>();

/**
 * Whether `error` is a host's answer that a command's call broke as its sandbox was stopped keeping its memory (a pause,
 * or a move to another host that keeps it): the command carries on in that memory (`HostErrorCode` `suspended`). It is
 * `unavailable` as Kantel's error, as it is to a control plane from before.
 */
export function suspendedOnHost(error: unknown): boolean {
	return typeof error === "object" && error !== null && suspendedErrors.has(error);
}

/** Kantel's errors for starts whose host said it let go of the sandbox's memory before they failed. */
const memoryDroppedErrors = new WeakSet<object>();

/**
 * Whether `error` is a host's answer that a failed start let go of the memory the sandbox was stopped with
 * (`HostError.memoryDropped`, `HOST_FEATURES.startMemoryDropped`).
 */
export function memoryDroppedOnHost(error: unknown): boolean {
	return typeof error === "object" && error !== null && memoryDroppedErrors.has(error);
}

/** A host's error as Kantel's: the codes line up where they can. */
export function kantelErrorFromHost(error: unknown): unknown {
	if (!(error instanceof HostCallError)) return error;
	const mapped = kantelCodeError(error);
	if (error.unanswered) unansweredErrors.add(mapped);
	if (error.disconnected) awayErrors.add(mapped);
	if (error.code === "suspended") suspendedErrors.add(mapped);
	if (error.memoryDropped) memoryDroppedErrors.add(mapped);
	return mapped;
}

function kantelCodeError(error: HostCallError): KantelError {
	const code =
		error.code === "not_found" || error.code === "invalid" || error.code === "conflict"
			? error.code
			: error.code === "capacity"
				? "exhausted"
				: error.code === "unsupported"
					? "not_supported"
					: "unavailable";
	return code === "exhausted"
		? placementError(code, "insufficient_capacity", error.message)
		: new KantelError(code, error.message);
}

export function createHostsService(options: HostsServiceOptions): HostsService {
	/** The newest report of each host connected here that isn't stored yet, which every read of a host below has over what is. */
	const liveHeartbeats = new Map<
		string,
		{ readonly capacity: HostCapacity; readonly capacityAt: number; readonly lastSeenAt: number }
	>();
	const newest = (host: HostRecord): HostRecord => {
		const live = liveHeartbeats.get(host.id);
		return live === undefined ? host : { ...host, ...live };
	};
	// Over the store itself, not a copy: what a caller changes on it later still holds.
	const store: HostStore = Object.assign(Object.create(options.store) as HostStore, {
		getHost: async (hostId: string) => {
			const host = await options.store.getHost(hostId);
			return host === undefined ? undefined : newest(host);
		},
		listHosts: async () => (await options.store.listHosts()).map(newest),
	});
	/** What was last stored of each of them, and when (`HOST_HEARTBEAT_PERSIST_MS`). */
	const persistedHeartbeats = new Map<
		string,
		{ readonly key: string; readonly capacity: HostCapacity; readonly lastSeenAt: number }
	>();
	const clock = options.clock ?? systemClock;
	const log = options.log ?? ((message: string) => console.error(message));
	const upgradeTimeoutMs = options.upgradeTimeoutMs ?? DISK_COPY_TIMEOUT_MS;
	const moveReconnectWaitMs = options.moveReconnectWaitMs ?? MOVE_RECONNECT_WAIT_MS;
	/** Aborted by `close`: a move waiting for its host to connect again stops waiting. */
	const closing = new AbortController();
	/** Resolves after `ms`, or at once when the service closes. */
	const pauseUnlessClosed = (ms: number) =>
		new Promise<void>((resolve) => {
			if (closing.signal.aborted) return resolve();
			const done = () => {
				clearTimeout(timer);
				closing.signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			closing.signal.addEventListener("abort", done, { once: true });
		});
	/**
	 * How long a gateway's claim on rolling back an upgrade lasts (`upgrade.settling`): past its two calls' time and some,
	 * so a gateway still at it is never taken for gone.
	 */
	const settleLeaseMs = 2 * (options.callTimeoutMs ?? 120_000) + 60_000;
	const moveLimits = options.upgradeMoveLimits ?? UPGRADE_MOVE_LIMITS;
	let joinTokens: ExternalJoinTokens = store;
	/** The compute plane, once linked (`useCompute`): it is made after this service, so each use reads it afresh. */
	const compute: { link?: HostComputeLink } = {};
	/**
	 * What this replica placed on each host, each stamped with when, until the host's next report. A report clears it here
	 * when it comes in on this replica's connection; for a host whose connection another replica holds, a placement
	 * counts only while it is newer than the host's `lastSeenAt` in the shared registry, which that replica writes on
	 * every hello and heartbeat. So no replica goes on seeing a host as full after the host has reported again.
	 */
	const reserved = new Map<string, { at: number; memoryMiB: number; diskGiB: number }[]>();
	/**
	 * The template builds this replica started on each host and no report of the host has named yet, by snapshot ID:
	 * each holds its machine's memory and disk from before its call until a report names it (`HostCapacity.builds`, whose
	 * free memory and disk leave it out from then on) or the call ends, so it is counted once, and neither another build
	 * nor a create this replica places takes its room meanwhile. A fast check only: the host admits each build and create
	 * itself against everything it runs, every replica's included (`capacity` when it hasn't room), and counts a build in
	 * its reports until its machine has gone, however long after the call that is.
	 */
	const building = new Map<string, Map<string, { readonly memoryMiB: number; readonly diskGiB: number }>>();
	/**
	 * What this replica placed on `host` since its last report, and what its builds there hold that no report has named.
	 * A build a report names is let go here for good: the host counts it from then on, and a later report without it
	 * means it has ended.
	 */
	const reservedOn = (host: HostRecord) => {
		const since = host.lastSeenAt ?? Number.NEGATIVE_INFINITY;
		const live = (reserved.get(host.id) ?? []).filter((entry) => entry.at > since);
		if (live.length === 0) reserved.delete(host.id);
		else reserved.set(host.id, live);
		const builds = building.get(host.id);
		for (const snapshotId of host.capacity?.builds ?? []) builds?.delete(snapshotId);
		if (builds?.size === 0) building.delete(host.id);
		const held = [...live, ...(builds?.values() ?? [])];
		return {
			memoryMiB: held.reduce((sum, entry) => sum + entry.memoryMiB, 0),
			diskGiB: held.reduce((sum, entry) => sum + entry.diskGiB, 0),
			// As the host counts them (`freeMemoryOn`): a build in full.
			memory: [
				...live.map((entry) => ({ memoryMiB: entry.memoryMiB })),
				...[...(builds?.values() ?? [])].map((entry) => ({ memoryMiB: entry.memoryMiB, build: true })),
			] satisfies HeldMemory[],
		};
	};
	/** The vCPUs of the live microVMs among `placements` (`LIVE`): what a host's CPUs are booked for. */
	const bookedVcpus = (placements: readonly PlacementRecord[]): number =>
		placements
			.filter((placement) => placement.tier === "microvm" && LIVE.has(placement.state))
			.reduce((sum, placement) => sum + placement.vcpus, 0);
	/** When each host's last invalid usage tick was logged. */
	const badUsageLogged = new Map<string, number>();
	const report = (work: Promise<unknown>) => {
		void work.catch((error) => log(`[hosts] ${error instanceof Error ? error.message : String(error)}`));
	};

	const baseWelcome = (host: HostRecord): HostWelcome => ({
		hostId: host.id,
		heartbeatSeconds: options.heartbeatSeconds ?? 15,
		...(host.poolId === undefined ? {} : { poolId: host.poolId }),
		// Hosts keep no warm pools; an older one that keeps some makes no more on this (see `endLegacyPools`).
		pools: {},
		...(host.draining ? { draining: true } : {}),
		...(options.desiredVersion === undefined ? {} : { desiredVersion: options.desiredVersion }),
		...(options.updateUrl === undefined ? {} : { updateUrl: options.updateUrl }),
		// Ticks are acknowledged once this gateway's compute plane has taken them (`onUsage`): with none linked, nothing
		// would be, so the host is told nothing and does as with an older Kantel.
		...(compute.link?.recordUsage === undefined ? {} : { usageAcks: true }),
		holdingsDelta: true,
	});
	/**
	 * Whether a host may be in its pool's mesh as far as the host is concerned: it runs the mesh and is in a pool, with
	 * a compute plane linked that says which pools have sync on.
	 */
	const meshable = (host: HostRecord): host is HostRecord & { readonly poolId: string } =>
		runsMesh(host) && host.poolId !== undefined && compute.link?.poolSync !== undefined;

	/**
	 * The host as written with its mesh address in its pool: the one it has there, or a new one none of the pool's other
	 * hosts has (`mesh.ts`), written only while it is still in that pool without one. Unchanged for a host not meshable.
	 */
	const withMeshAddress = async (host: HostRecord): Promise<HostRecord> => {
		if (!meshable(host) || host.mesh?.poolId === host.poolId) return host;
		const poolId = host.poolId;
		const taken = new Set<string>();
		for (const other of await store.listHosts()) {
			if (other.id !== host.id && other.poolId === poolId && other.mesh?.poolId === poolId) {
				taken.add(other.mesh.address);
			}
		}
		const address = await meshAddressFor(poolId, host.id, taken);
		if (address === undefined) {
			log(`[hosts] no mesh address left for host ${host.id} in pool ${poolId}`);
			return host;
		}
		const written = await store.updateHost(host.id, (latest) =>
			latest.poolId !== poolId || latest.mesh?.poolId === poolId ? undefined : { ...latest, mesh: { poolId, address } },
		);
		return written ?? (await store.getHost(host.id)) ?? host;
	};

	/**
	 * The host's place in its pool's mesh, for its welcome: its address, the pool's prefix and its peers (every other
	 * host of the pool that runs the mesh, revoked ones not). Undefined for a host that doesn't run the mesh, isn't in a
	 * pool, or whose pool has sync off. Rejects when that can't be read: a welcome without the mesh takes the host's mesh
	 * down, so none is sent then (a hello is refused, and the host tries again; a rewelcome is skipped).
	 */
	const meshFor = async (
		host: HostRecord,
		/** The hosts to find its peers among: read now unless given. */
		hosts?: readonly HostRecord[],
	): Promise<HostWelcomeMesh | undefined> => {
		if (!meshable(host)) return undefined;
		if ((await compute.link?.poolSync?.(host.poolId)) !== true) return undefined;
		const addressed = await withMeshAddress(host);
		if (addressed.mesh === undefined || addressed.mesh.poolId !== host.poolId) return undefined;
		return {
			address: addressed.mesh.address,
			prefix: await meshPrefix(host.poolId),
			peers: meshPeersAmong(addressed, hosts ?? (await store.listHosts())),
		};
	};

	/**
	 * The host's mesh peers now, for `mesh.peers`: undefined for a host that doesn't run the mesh or isn't in a pool
	 * (nothing is sent), none while its pool has sync off.
	 */
	const meshPeersNow = async (hostId: string): Promise<HostMeshPeer[] | undefined> => {
		const host = await store.getHost(hostId);
		if (host === undefined || !meshable(host)) return undefined;
		const peers =
			(await compute.link?.poolSync?.(host.poolId)) === true ? meshPeersAmong(host, await store.listHosts()) : [];
		const told = meshTold.get(hostId);
		if (told !== undefined) meshTold.set(hostId, { ...told, peers: JSON.stringify(peers) });
		return peers;
	};

	/**
	 * What each host that runs the mesh, connected here, was last told of its pool's mesh: its address and prefix (none,
	 * its mesh down) by its last welcome, and its peers by that or a later `mesh.peers`.
	 */
	const meshTold = new Map<
		string,
		{ readonly mesh?: { readonly address: string; readonly prefix: string }; readonly peers?: string }
	>();
	/** When each host's mesh was last checked (`reconcileMesh`). */
	const meshCheckedAt = new Map<string, number>();
	/**
	 * Every host, as read for the checks of one `MESH_REFRESH_MS`: one read of the registry a pass for all the hosts
	 * connected here, not one each. A check that finds a difference has the hub read afresh what it sends, so a stale
	 * read sends nothing stale, and a difference it misses is found on the next pass.
	 */
	let meshHosts: { readonly at: number; readonly read: Promise<HostRecord[]> } | undefined;
	const meshHostsNow = (): Promise<HostRecord[]> => {
		const at = clock.now();
		if (meshHosts === undefined || at - meshHosts.at >= MESH_REFRESH_MS) {
			const read = store.listHosts();
			meshHosts = { at, read };
			read.catch(() => {
				if (meshHosts?.read === read) meshHosts = undefined;
			});
		}
		return meshHosts.read;
	};

	/**
	 * Tells a host connected here what it should have of its pool's mesh now, where that differs from what it was last
	 * told, every `MESH_REFRESH_MS` on its heartbeat: its welcome again when its mesh should come up, go down or move,
	 * else its peers when they differ. So a telling missed is made good: the tellings on a change are only the fast way.
	 * A read that fails is tried on a later heartbeat.
	 */
	const reconcileMesh = (hostId: string) => {
		const told = meshTold.get(hostId);
		if (told === undefined || compute.link?.poolSync === undefined) return;
		const at = clock.now();
		if (at - (meshCheckedAt.get(hostId) ?? Number.NEGATIVE_INFINITY) < MESH_REFRESH_MS) return;
		meshCheckedAt.set(hostId, at);
		report(
			(async () => {
				const hosts = await meshHostsNow();
				const host = hosts.find((each) => each.id === hostId);
				if (host === undefined || host.revoked) return;
				const wanted = await meshFor(host, hosts);
				if (wanted?.address !== told.mesh?.address || wanted?.prefix !== told.mesh?.prefix) {
					rewelcome(host);
				} else if (wanted !== undefined && JSON.stringify(wanted.peers) !== told.peers) {
					hub.remesh(hostId);
				}
			})(),
		);
	};

	/**
	 * The grant keys each host connected here was last told by a welcome, as their IDs in order ("" none), and when a key
	 * it was told of begins signing, if one does: its welcome is due again then, with that key first.
	 */
	const grantKeysTold = new Map<string, { readonly ids: string; readonly due?: number }>();
	/** When each host's grant keys were last checked (`reconcileGrantKeys`). */
	const grantKeysCheckedAt = new Map<string, number>();
	const grantKeyIds = (keys: readonly HostGrantKey[] | undefined) => (keys ?? []).map((key) => key.id).join(" ");
	/** The grant keys as read for the checks of one `GRANT_KEYS_REFRESH_MS`: one read a pass for every host here. */
	let grantKeysRead: { readonly at: number; readonly read: Promise<string> } | undefined;
	const grantKeysNow = (read: () => Promise<readonly HostGrantKey[] | undefined>): Promise<string> => {
		const at = clock.now();
		if (grantKeysRead === undefined || at - grantKeysRead.at >= GRANT_KEYS_REFRESH_MS) {
			const reading = read().then(grantKeyIds);
			grantKeysRead = { at, read: reading };
			reading.catch(() => {
				if (grantKeysRead?.read === reading) grantKeysRead = undefined;
			});
		}
		return grantKeysRead.read;
	};

	/**
	 * Sends a host connected here its welcome again when the grant keys it was last told aren't the control plane's now,
	 * every `GRANT_KEYS_REFRESH_MS` on its heartbeat, and on the first heartbeat after a key it was told of begins signing:
	 * a rotation's telling that missed it, a published key now signing, a rotated-out key whose time is up, or a welcome
	 * that went without them when they couldn't be read. A read that fails is tried on a later pass.
	 */
	const reconcileGrantKeys = (hostId: string) => {
		const told = grantKeysTold.get(hostId);
		const read = compute.link?.grantKeys;
		if (told === undefined || read === undefined) return;
		const at = clock.now();
		// A key it was told of begins signing: checked on this heartbeat, with a read of its own, so a host that holds one
		// key only (from before rotation) has the new one within seconds.
		const due = told.due !== undefined && told.due <= at;
		if (!due && at - (grantKeysCheckedAt.get(hostId) ?? Number.NEGATIVE_INFINITY) < GRANT_KEYS_REFRESH_MS) return;
		grantKeysCheckedAt.set(hostId, at);
		report(
			(async () => {
				if (!due && (await grantKeysNow(read)) === told.ids) return;
				// Read again before telling: the pass's read may be from before a change this host was told already.
				const latest = grantKeyIds(await read());
				const known = grantKeysTold.get(hostId);
				if (latest === known?.ids) {
					// Nothing new yet (the control plane's clock behind this one's): the regular check follows it from here.
					if (known?.due !== undefined) grantKeysTold.set(hostId, { ids: known.ids });
					return;
				}
				const host = await store.getHost(hostId);
				if (host !== undefined && !host.revoked) rewelcome(host);
			})(),
		);
	};

	/** Runs a telling of hosts on a change, logging rather than failing it: `reconcileMesh` makes good one that fails. */
	const tellMesh = async (work: Promise<void>) => {
		await work.catch((error: unknown) => {
			log(
				`[hosts] couldn't tell hosts of a mesh change (made good later): ${error instanceof Error ? error.message : String(error)}`,
			);
		});
	};

	/**
	 * Sends every host of a pool that runs the mesh its peers again, but `except`: one of them joined, left, was revoked
	 * or has a new key, address or endpoints. Nothing while the pool has sync off: its hosts' meshes are down. Each is
	 * asked of the hub whether or not it looks connected here: the hub finds the replica holding it as it is now, and one
	 * still saying hello has its welcome read again once sent.
	 */
	const remeshPool = async (poolId: string | undefined, except?: string) => {
		if (poolId === undefined || (await compute.link?.poolSync?.(poolId)) !== true) return;
		for (const member of await store.listHosts()) {
			if (member.id === except || member.poolId !== poolId || !runsMesh(member)) continue;
			hub.remesh(member.id);
		}
	};

	/**
	 * Sends a host its welcome again. The hub reads it afresh (`welcomeNow`), here or on the replica holding the host, so
	 * the welcome handed over is never what is sent: the record's own fields will do, with no mesh to read.
	 */
	const rewelcome = (host: HostRecord) => hub.rewelcome(host.id, baseWelcome(host));

	/** What `read` answers, or undefined (logged) when it fails: the welcome goes without it. */
	const welcomePart = <T>(host: HostRecord, what: string, read: (() => Promise<T | undefined>) | undefined) =>
		read === undefined
			? undefined
			: read().catch((error: unknown) => {
					log(
						`[hosts] no ${what} in host ${host.id}'s welcome: ${error instanceof Error ? error.message : String(error)}`,
					);
					return undefined;
				});
	// With image patching, the grant key and the mesh all off the welcome is made at once, as before: no await between a
	// hello and its answer.
	const welcomeFor = (host: HostRecord): HostWelcome | Promise<HostWelcome> => {
		const base = baseWelcome(host);
		const images = welcomePart(host, "images", compute.link?.images);
		const grantKeys = welcomePart(host, "grant keys", compute.link?.grantKeys);
		// The mesh isn't left out when it can't be read, as the others are: a welcome without it takes the host's mesh down
		// (`meshFor`).
		const mesh = meshable(host) ? meshFor(host) : undefined;
		if (images === undefined && grantKeys === undefined && mesh === undefined) return base;
		return Promise.all([images, grantKeys, mesh]).then(([images, grantKeys, mesh]) => ({
			...base,
			...(images === undefined ? {} : { images }),
			// The key that signs as `grantKey` too, for hosts from before rotation.
			...(grantKeys?.[0] === undefined ? {} : { grantKey: grantKeys[0].publicKey, grantKeys }),
			...(mesh === undefined ? {} : { mesh }),
		}));
	};

	/**
	 * When each host connected here was last told the images Kantel wants it on (image patching). A host that stays
	 * connected is told again on a heartbeat once `IMAGES_REFRESH_MS` have passed: a release published since its hello
	 * reaches it, and one it failed to take is tried again, without waiting for it to reconnect.
	 */
	const imagesToldAt = new Map<string, number>();
	/** A host sandbox's `baseAt`, when it says one. */
	const baseAtOf = (sandbox: { baseAt?: unknown }): { baseAt?: number } =>
		typeof sandbox.baseAt === "number" && sandbox.baseAt > 0 ? { baseAt: sandbox.baseAt } : {};
	/** A host sandbox's guest health (`HostSandbox.health`), when it says one. */
	const healthOf = (sandbox: { health?: unknown }): string | undefined =>
		typeof sandbox.health === "string" && sandbox.health !== "" ? sandbox.health.slice(0, 40) : undefined;
	/** Why, in words, at most 1,000 characters. */
	const healthReasonOf = (sandbox: { healthReason?: unknown }): string | undefined =>
		typeof sandbox.healthReason === "string" && sandbox.healthReason !== ""
			? sandbox.healthReason.slice(0, 1000)
			: undefined;
	/**
	 * Why a host's report says the sandbox's machine there ended without Kantel asking, in the host's words (at most
	 * 1,000 characters): it is `stopped` or `error` with an `error`. A stop Kantel asked for clears the error, so it has
	 * none; every exit the host didn't cause by a call (its memory guard, an OOM kill, a crash, its restart) has one.
	 */
	const exitOf = (sandbox: { state: string; error?: unknown }): string | undefined =>
		(sandbox.state === "stopped" || sandbox.state === "error") &&
		typeof sandbox.error === "string" &&
		sandbox.error.trim() !== ""
			? sandbox.error.slice(0, 1000)
			: undefined;
	/** Each host's events here whose exit report is still being taken (`onEvent`), which its next hello waits for. */
	const exitsReporting = new Map<string, Set<Promise<void>>>();
	/**
	 * Hosts' `deleted` events still being applied, by sandbox: a delete whose answer was lost waits for them before it
	 * judges, from the placement, whether its host said it was done (`sandboxes.delete`).
	 */
	const deletionsApplying = new Map<string, Promise<void>>();
	/** When it last changed, when the host says. */
	const healthAtOf = (sandbox: { healthAt?: unknown }): number | undefined =>
		typeof sandbox.healthAt === "number" && Number.isSafeInteger(sandbox.healthAt) && sandbox.healthAt > 0
			? sandbox.healthAt
			: undefined;
	/** Hosts whose snapshot bases haven't been read on their connection yet (image patching hosts only). */
	const snapshotBasesDue = new Set<string>();
	/**
	 * When each connected host that measures its snapshots (`HOST_FEATURES.snapshotSizes`) last had its snapshot list
	 * read for their sizes: absent until its first heartbeat, when it is read.
	 */
	const snapshotSizesReadAt = new Map<string, number>();
	/** Hosts that measure their snapshots, from their hello. */
	const measuresSnapshots = new Set<string>();
	/**
	 * Reads a host's snapshots, once a connection and then every `SNAPSHOT_SIZES_REFRESH_MS`, and passes on what they
	 * report: their bases, once a connection (snapshots saved before the host versioned its images have none recorded,
	 * and the host pins them when image patching starts), and their sizes on the disk now, from a host that measures them.
	 */
	const readSnapshots = (hostId: string) => {
		const link = compute.link;
		const bases = snapshotBasesDue.delete(hostId) && link?.recordBases !== undefined;
		const at = clock.now();
		const sizes =
			link?.recordSnapshotSizes !== undefined &&
			measuresSnapshots.has(hostId) &&
			at - (snapshotSizesReadAt.get(hostId) ?? Number.NEGATIVE_INFINITY) >= SNAPSHOT_SIZES_REFRESH_MS;
		if (!bases && !sizes) return;
		if (sizes) snapshotSizesReadAt.set(hostId, at);
		report(
			(async () => {
				const listed = await hub.call<{
					snapshots?: readonly { id?: unknown; base?: unknown; sizeBytes?: unknown; uniqueBytes?: unknown }[] | null;
					shared?: readonly { snapshots?: unknown; bytes?: unknown }[] | null;
				}>(hostId, HostMethods.snapshotList, { sandboxId: "" });
				const bytes = (value: unknown): value is number =>
					typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
				const baseReports: { ref: string; base: string }[] = [];
				const sizeReports: { ref: string; sizeBytes: number; uniqueBytes?: number }[] = [];
				for (const snap of listed.snapshots ?? []) {
					if (typeof snap.id !== "string") continue;
					const ref = snapshotRef(hostId, snap.id);
					if (typeof snap.base === "string" && snap.base !== "") baseReports.push({ ref, base: snap.base });
					if (bytes(snap.sizeBytes)) {
						sizeReports.push({
							ref,
							sizeBytes: snap.sizeBytes,
							...(bytes(snap.uniqueBytes) ? { uniqueBytes: snap.uniqueBytes } : {}),
						});
					}
				}
				// The files several snapshots share, by their holders: at most one group per set of holders, so as many as
				// the snapshots at most in practice; a list longer than that is a host's mistake, and is left out.
				const shared: { refs: string[]; bytes: number }[] = [];
				const groups = Array.isArray(listed.shared) ? listed.shared : [];
				if (groups.length <= MAX_SHARED_GROUPS) {
					for (const group of groups) {
						const ids = group.snapshots;
						if (!bytes(group.bytes) || !Array.isArray(ids) || ids.length < 2) continue;
						if (!ids.every((id): id is string => typeof id === "string")) continue;
						shared.push({ refs: ids.map((id) => snapshotRef(hostId, id)), bytes: group.bytes });
					}
				}
				if (bases && baseReports.length > 0) await link?.recordBases?.(hostId, { snapshots: baseReports });
				if (sizes && sizeReports.length > 0) await link?.recordSnapshotSizes?.(hostId, sizeReports, shared);
			})(),
		);
	};

	const refreshImages = (hostId: string) => {
		if (compute.link?.images === undefined) return;
		const now = clock.now();
		const told = imagesToldAt.get(hostId);
		if (told === undefined) {
			imagesToldAt.set(hostId, now);
			return;
		}
		if (now - told < IMAGES_REFRESH_MS) return;
		imagesToldAt.set(hostId, now);
		report(
			(async () => {
				const host = await store.getHost(hostId);
				if (host === undefined || host.revoked) return;
				const welcome = await welcomeFor(host);
				// No images (the index can't be read): nothing new to say, and the host keeps what it has.
				if (welcome.images !== undefined) hub.rewelcome(hostId, welcome);
			})(),
		);
	};

	/**
	 * Keeps a report's holdings (sticky disks' versions, objects of other kinds, and fetches) in the catalogue, received
	 * at `at`, in its own time and one at a time per host. The catalogue takes only a host's newest report, on any gateway
	 * (`DiskHolderWrites`), so one held up here never undoes a newer. Nothing from a report that doesn't say what it
	 * holds: absent isn't none.
	 */
	const holdingsRecorded = new Map<string, Promise<void>>();
	/** Last reported holdings per connected host, carried forward on heartbeats that omit unchanged holdings. */
	const lastHoldings = new Map<string, Pick<HostCapacity, "stickyDisks" | "holdings" | "fetches">>();
	const withCarriedHoldings = (hostId: string, capacity: HostCapacity): HostCapacity => {
		const prev = lastHoldings.get(hostId);
		const stickyDisks = capacity.stickyDisks ?? prev?.stickyDisks;
		const holdings = capacity.holdings ?? prev?.holdings;
		const fetches = capacity.fetches ?? prev?.fetches;
		lastHoldings.set(hostId, {
			...(stickyDisks === undefined ? {} : { stickyDisks }),
			...(holdings === undefined ? {} : { holdings }),
			...(fetches === undefined ? {} : { fetches }),
		});
		return {
			...capacity,
			...(stickyDisks === undefined ? {} : { stickyDisks }),
			...(holdings === undefined ? {} : { holdings }),
			...(fetches === undefined ? {} : { fetches }),
		};
	};
	const recordHoldings = (hostId: string, at: number, capacity: HostCapacity) => {
		const link = compute.link;
		const { stickyDisks, holdings: objects, fetches } = capacity;
		if (
			link?.recordHoldings === undefined ||
			(stickyDisks === undefined && objects === undefined && fetches === undefined)
		)
			return;
		const held: HostHoldingsReport = {
			...(stickyDisks === undefined ? {} : { stickyDisks }),
			...(objects === undefined ? {} : { objects }),
			...(fetches === undefined ? {} : { fetches }),
		};
		const previous = holdingsRecorded.get(hostId) ?? Promise.resolve();
		const next = previous.then(() => link.recordHoldings?.(hostId, at, held));
		const settled = next.catch(() => undefined);
		holdingsRecorded.set(hostId, settled);
		void settled.then(() => {
			if (holdingsRecorded.get(hostId) === settled) holdingsRecorded.delete(hostId);
		});
		report(next);
	};

	/** The placements each host's hello said it was still making, followed once it is welcomed (`followStarting`). */
	const startingOn = new Map<string, PlacementRecord[]>();
	/**
	 * What came of a create or fork its host was still making as it said hello: the host carries it on past the link it was
	 * asked on, and one that fails then is said to nobody (the gateway that asked may have gone). Its host is asked, which
	 * answers once it is made; one it then doesn't have is `lost`, as one missing from its hello is. Only over the
	 * placement as the hello found it, and only while the host stays: its next hello starts again.
	 */
	const followStarting = async (placement: PlacementRecord): Promise<void> => {
		const { sandboxId, hostId } = placement;
		const still = (latest: PlacementRecord | undefined): latest is PlacementRecord =>
			latest?.hostId === hostId &&
			latest.createdAt === placement.createdAt &&
			latest.state === "starting" &&
			latest.fenced === undefined;
		while (!closing.signal.aborted && still(await store.getPlacement(sandboxId))) {
			let state = "lost";
			let size: unknown;
			try {
				const sandbox = await onHost<HostSandbox>(
					hostId,
					HostMethods.get,
					{ sandboxId },
					{ timeoutMs: TEMPLATE_BUILD_TIMEOUT_MS },
				);
				({ state, size } = sandbox);
			} catch (error) {
				if (!(error instanceof KantelError && error.code === "not_found")) return;
			}
			if (state !== "starting") {
				const host = await store.getHost(hostId);
				const at = clock.now();
				await store.updatePlacement(sandboxId, (latest) =>
					still(latest) ? { ...asReported(latest, { state, size }, host, at), updatedAt: at } : undefined,
				);
				return;
			}
			await pauseUnlessClosed(STARTING_POLL_MS);
		}
	};

	const hello = async (hostId: string, message: HostHello): Promise<void> => {
		const host = await store.getHost(hostId);
		if (host === undefined || host.revoked) throw new Error("This host is revoked");
		const facts = parseHostFacts(message.facts);
		if (!facts.ok) throw new Error(`The hello's facts aren't valid: ${facts.reason}`);
		const capacity = parseHostCapacity(message.capacity);
		if (!capacity.ok) throw new Error(`The hello's capacity isn't valid: ${capacity.reason}`);
		if (message.sandboxes !== null && message.sandboxes !== undefined && !Array.isArray(message.sandboxes)) {
			throw new Error("The hello's sandboxes aren't a list");
		}
		const now = clock.now();
		// Only what the host reports: what an operator set meanwhile (its name, labels, drain) stands.
		const before = host;
		const reported = await store.updateHost(hostId, (latest) => ({
			...latest,
			facts: facts.value,
			capacity: capacity.value,
			capacityAt: now,
			lastSeenAt: now,
		}));
		if (reported === undefined || reported.revoked) throw new Error("This host is revoked");
		liveHeartbeats.delete(hostId);
		persistedHeartbeats.set(hostId, { key: placedBy(capacity.value), capacity: capacity.value, lastSeenAt: now });
		lastHoldings.set(hostId, {
			...(capacity.value.stickyDisks === undefined ? {} : { stickyDisks: capacity.value.stickyDisks }),
			...(capacity.value.holdings === undefined ? {} : { holdings: capacity.value.holdings }),
			...(capacity.value.fetches === undefined ? {} : { fetches: capacity.value.fetches }),
		});
		// Its place in its pool's mesh: its address given before its peers are told of it, and they are told when it is
		// new to them, or its key, address or endpoints changed (a reinstall makes a new key; a move of network, new
		// endpoints).
		const addressed = await withMeshAddress(reported).catch((error: unknown) => {
			log(`[hosts] no mesh address for host ${hostId}: ${error instanceof Error ? error.message : String(error)}`);
			return reported;
		});
		if (meshPeerChanged(before, addressed)) report(tellMesh(remeshPool(addressed.poolId, hostId)));
		meshCheckedAt.set(hostId, now);
		recordHoldings(hostId, now, capacity.value);
		reserved.delete(hostId);
		// Reconcile: what the host holds is the truth about state; a placement the host no longer has is lost.
		// Go marshals an empty list as null (kantel-host 0.1.0-dev on a host with no sandboxes).
		const sandboxes = message.sandboxes ?? [];
		const held = new Map(sandboxes.map((sandbox) => [sandbox.id, sandbox]));
		const bases: { sandboxId: string; base: string; baseAt?: number }[] = [];
		// Its running sandboxes' guest health, where it watches it: one that went unresponsive, or answered again, while
		// it was away is caught up.
		const watchesHealth = facts.value.features?.includes(HOST_FEATURES.guestHealth) === true;
		const exits: { sandboxId: string; error: string; healthAt?: number }[] = [];
		// What is left here of sandboxes deleted since their upgrade, isolates still to delete (`forgetPlacement`): owed
		// this host, not reconciled as its sandboxes are, on any gateway, after any restart.
		const leftovers = new Set<string>();
		const starting: PlacementRecord[] = [];
		for (const placement of await store.placementsOn(hostId)) {
			if (isLeftover(placement)) {
				leftovers.add(placement.sandboxId);
				held.delete(placement.sandboxId);
				continue;
			}
			// Lost with its host (`sandboxes.fence`): nothing the host says of it is taken, as it is deleted there before the
			// host is used (`onFence`).
			if (placement.fenced !== undefined) {
				held.delete(placement.sandboxId);
				continue;
			}
			const sandbox = held.get(placement.sandboxId);
			if (sandbox?.state === "starting" && placement.state === "starting") starting.push(placement);
			const latest = asReported(placement, sandbox ?? { state: "lost" }, reported, now);
			if (latest !== placement) {
				await applyReport(
					placement.sandboxId,
					hostId,
					sandbox?.tier ?? placement.tier,
					sandbox ?? { state: "lost" },
					reported,
				);
			}
			// One whose machine ended while the host was away, or that the host's restart ended (`the host restarted while
			// it ran`), is caught up: the compute plane may still have it running.
			const exit = sandbox === undefined ? undefined : exitOf(sandbox);
			if (exit !== undefined && sandbox !== undefined) {
				exits.push({ sandboxId: placement.sandboxId, error: exit, healthAt: healthAtOf(sandbox) });
			}
			if (watchesHealth && sandbox?.state === "running" && compute.link?.reportHealth !== undefined) {
				report(
					compute.link.reportHealth(
						hostId,
						placement.sandboxId,
						healthOf(sandbox),
						healthReasonOf(sandbox),
						healthAtOf(sandbox),
					),
				);
			}
			// What its disk is on, where the host says (one without image patching doesn't, and nothing is erased).
			if (typeof sandbox?.base === "string" && sandbox.base !== "") {
				bases.push({ sandboxId: placement.sandboxId, base: sandbox.base, ...baseAtOf(sandbox) });
			}
			held.delete(placement.sandboxId);
		}
		if (bases.length > 0 && compute.link?.recordBases !== undefined) {
			report(compute.link.recordBases(hostId, { sandboxes: bases }));
		}
		// Taken before the host is welcomed, so no call reaches it until they are, after the exits its events here are still
		// reporting (from its last connection): one landing after a start of its sandbox would put the run that start
		// booted in error. Each is also fenced to the machine it names (`healthAt`), which a host that predates sending it
		// doesn't. One that fails is logged, and the host connects.
		await Promise.allSettled([...(exitsReporting.get(hostId) ?? [])]);
		for (const exit of exits) {
			await compute.link?.reportExit?.(hostId, exit.sandboxId, exit.error, exit.healthAt).catch((error: unknown) => {
				const why = error instanceof Error ? error.message : String(error);
				log(`[hosts] couldn't report sandbox ${exit.sandboxId}'s exit on host ${hostId}: ${why}`);
			});
		}
		if (starting.length > 0) startingOn.set(hostId, starting);
		else startingOn.delete(hostId);
		// Its snapshots' bases, once it is welcomed (the hello doesn't carry them): on its first heartbeat.
		if (facts.value.features?.includes(HOST_FEATURES.imagePatching) === true) snapshotBasesDue.add(hostId);
		else snapshotBasesDue.delete(hostId);
		// Its snapshots' sizes, read on its first heartbeat and then every so often, where it measures them.
		snapshotSizesReadAt.delete(hostId);
		if (facts.value.features?.includes(HOST_FEATURES.snapshotSizes) === true) measuresSnapshots.add(hostId);
		else measuresSnapshots.delete(hostId);
		// Isolates upgrades left here, their microVMs placed elsewhere: deleted once it is welcomed. Those already owed it
		// stay owed (one deleted whose removal wasn't recorded, which it no longer names): each is checked when it is done.
		const owed = new Set<string>([...(cleanupsDue.get(hostId) ?? []), ...leftovers]);
		for (const sandboxId of held.keys()) {
			if ((await store.getPlacement(sandboxId))?.cleanup?.hostId === hostId) owed.add(sandboxId);
		}
		for (const sandboxId of owed) held.delete(sandboxId);
		if (owed.size > 0) cleanupsDue.set(hostId, owed);
		else cleanupsDue.delete(hostId);
		if (held.size > 0) {
			log(`[hosts] host ${hostId} holds sandboxes Kantel didn't place: ${[...held.keys()].slice(0, 10).join(", ")}`);
		}
		log(`[hosts] host ${hostId} connected (${facts.value.version}, ${sandboxes.length} sandboxes)`);
	};

	/**
	 * A welcome is the host as written once it is claimed, with a drain an operator set while it reconciled; one set
	 * after this read reaches the hub's `rewelcome` (routed here, now it is claimed), which reads it again after this one.
	 */
	const welcomeNow = async (hostId: string): Promise<HostWelcome> => {
		const latest = await store.getHost(hostId);
		if (latest === undefined || latest.revoked) throw new Error("This host is revoked");
		// What it is told of the mesh, for `reconcileMesh`: only a host that runs it. A welcome made at once is answered at
		// once, with no await more than before.
		const noted = (welcome: HostWelcome): HostWelcome => {
			const due = welcome.grantKeys?.find((key) => key.from !== undefined)?.from;
			grantKeysTold.set(hostId, { ids: grantKeyIds(welcome.grantKeys), ...(due === undefined ? {} : { due }) });
			const mesh = welcome.mesh;
			if (!runsMesh(latest)) meshTold.delete(hostId);
			else if (mesh === undefined) meshTold.set(hostId, {});
			else {
				meshTold.set(hostId, {
					mesh: { address: mesh.address, prefix: mesh.prefix },
					peers: JSON.stringify(mesh.peers),
				});
			}
			return welcome;
		};
		const welcome = welcomeFor(latest);
		return welcome instanceof Promise ? welcome.then(noted) : noted(welcome);
	};

	/** When each host still reporting warm machines was last told to keep none. */
	const poolsEnded = new Map<string, number>();
	/**
	 * A host from before warm pools were removed that still reports warm machines is told to keep none, by the call it
	 * knows, not only by its welcome: its pools may come from a welcome sent before this control plane, on a connection
	 * still open. Once a minute at most, until it reports none. That kantel-host has no call that ends an idle warm VM:
	 * told this, it makes no more, its next create of that size takes the one it has, and its update (a version that
	 * clears its old pool directory on start) or restart ends the rest.
	 */
	const endLegacyPools = (hostId: string, reported: unknown) => {
		const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
		const warm = isRecord(reported) ? reported.warm : undefined;
		const keeps = isRecord(warm) && Object.values(warm).some((count) => typeof count === "number" && count > 0);
		if (!keeps) {
			poolsEnded.delete(hostId);
			return;
		}
		const at = clock.now();
		if (at - (poolsEnded.get(hostId) ?? Number.NEGATIVE_INFINITY) < 60_000) return;
		poolsEnded.set(hostId, at);
		log(`[hosts] host ${hostId} still keeps warm machines; telling it to keep none`);
		report(local.call(hostId, HostMethods.legacyPools, {}));
	};

	const cluster = options.cluster;
	const local = createHostHub({
		async onHello(hostId, message) {
			await hello(hostId, message);
			imagesToldAt.set(hostId, clock.now());
			// Recorded before the welcome, so no replica routes elsewhere once the host takes calls here.
			await cluster?.claim(hostId);
			return welcomeNow(hostId);
		},
		// A change of settings is sent as read afresh, so an older one never lands after a newer.
		welcomeNow(hostId) {
			return welcomeNow(hostId);
		},
		meshPeersNow(hostId) {
			return meshPeersNow(hostId);
		},
		onHeartbeat(hostId, reported) {
			const receivedAt = clock.now();
			const parsed = parseHostCapacity(reported);
			if (!parsed.ok) {
				log(`[hosts] host ${hostId} sent a heartbeat that isn't valid (${parsed.reason}); ignored`);
				return;
			}
			endLegacyPools(hostId, reported);
			const rawCapacity = parsed.value;
			const capacity = withCarriedHoldings(hostId, rawCapacity);
			reserved.delete(hostId);
			refreshImages(hostId);
			reconcileMesh(hostId);
			reconcileGrantKeys(hostId);
			readSnapshots(hostId);
			runCleanups(hostId);
			if (
				fencesDue.has(hostId) ||
				(cluster !== undefined && receivedAt - (fencesCheckedAt.get(hostId) ?? 0) >= FENCE_CHECK_MS)
			) {
				fencesCheckedAt.set(hostId, receivedAt);
				report(fenceConnected(hostId));
			}
			const key = placedBy(capacity);
			const live = { capacity, capacityAt: receivedAt, lastSeenAt: receivedAt };
			liveHeartbeats.set(hostId, live);
			const persisted = persistedHeartbeats.get(hostId);
			if (
				persisted === undefined ||
				(cluster !== undefined && placementChanged(persisted, key, capacity)) ||
				receivedAt - persisted.lastSeenAt >= HOST_HEARTBEAT_PERSIST_MS
			) {
				report(
					(async () => {
						await store.updateHost(hostId, (host) => ({ ...host, ...live, lastSeenAt: clock.now() }));
						// Unless it went, or said more, as this was written.
						if (liveHeartbeats.get(hostId) !== live) return;
						liveHeartbeats.delete(hostId);
						persistedHeartbeats.set(hostId, { key, capacity, lastSeenAt: receivedAt });
					})(),
				);
			}
			recordHoldings(hostId, receivedAt, rawCapacity);
		},
		onEvent(hostId, event) {
			const sandbox = event.sandbox;
			if (typeof sandbox !== "object" || sandbox === null) return;
			if (typeof sandbox.id !== "string" || typeof sandbox.state !== "string") return;
			const work = (async () => {
				const placement = await store.getPlacement(sandbox.id);
				// A fenced one is lost, whatever its host says of it: its fence deletes it there.
				if (placement === undefined || placement.hostId !== hostId || placement.fenced !== undefined) return;
				const base = (sandbox as { base?: unknown }).base;
				if (typeof base === "string" && base !== "" && sandbox.state !== "deleted") {
					await compute.link?.recordBases?.(hostId, {
						sandboxes: [{ sandboxId: sandbox.id, base, ...baseAtOf(sandbox as { baseAt?: unknown }) }],
					});
				}
				// The call that caused the event usually recorded it already (a create's `running`). Applied to the placement
				// as it is now, still this host's and of the sandbox's tier: an upgrade's handover since stands.
				const tier = (sandbox as { tier?: unknown }).tier ?? placement.tier;
				if (sandbox.state === "deleted") {
					// What was left here of a sandbox deleted since its upgrade: its isolate is gone, as this host says.
					if (await store.removePlacementIf(sandbox.id, (latest) => isLeftover(latest) && latest.hostId === hostId)) {
						return;
					}
					await forgetPlacement(sandbox.id, (latest) => latest.hostId === hostId && latest.tier === tier);
					return;
				}
				await applyReport(sandbox.id, hostId, tier, sandbox, await store.getHost(hostId));
				// A running sandbox's guest health, which a host with `guestHealth` sends an event for each time it changes.
				if (sandbox.state === "running") {
					await compute.link?.reportHealth?.(
						hostId,
						sandbox.id,
						healthOf(sandbox),
						healthReasonOf(sandbox),
						healthAtOf(sandbox),
					);
				}
				// Its machine ended without Kantel asking (its memory guard, an OOM kill, a crash): the compute plane has it
				// running until told.
				const exit = exitOf(sandbox);
				if (exit !== undefined) await compute.link?.reportExit?.(hostId, sandbox.id, exit, healthAtOf(sandbox));
			})();
			if (sandbox.state === "deleted") {
				const before = deletionsApplying.get(sandbox.id);
				const applying = (before === undefined ? work : Promise.allSettled([before, work]).then(() => undefined)).catch(
					() => undefined,
				);
				deletionsApplying.set(sandbox.id, applying);
				void applying.finally(() => {
					if (deletionsApplying.get(sandbox.id) === applying) deletionsApplying.delete(sandbox.id);
				});
			}
			// An exit's, until it is taken: the host's next hello here waits for it (`hello`).
			if (exitOf(sandbox) !== undefined) {
				const reporting = exitsReporting.get(hostId) ?? new Set<Promise<void>>();
				exitsReporting.set(hostId, reporting);
				reporting.add(work);
				void work
					.finally(() => {
						reporting.delete(work);
						if (reporting.size === 0 && exitsReporting.get(hostId) === reporting) exitsReporting.delete(hostId);
					})
					.catch(() => undefined);
			}
			report(work);
		},
		async secrets(hostId, sandboxId) {
			if (compute.link === undefined) throw new Error("The compute plane isn't linked yet");
			return compute.link.secrets(hostId, sandboxId);
		},
		async env(hostId, sandboxId) {
			if (compute.link?.env === undefined) throw new Error("The compute plane isn't linked yet");
			return compute.link.env(hostId, sandboxId);
		},
		async signing(hostId, sandboxId) {
			if (compute.link?.signing === undefined) throw new Error("The compute plane isn't linked yet");
			return compute.link.signing(hostId, sandboxId);
		},
		onEgress(hostId, records) {
			if (compute.link !== undefined) report(compute.link.recordEgress(hostId, records));
		},
		onSigning(hostId, records) {
			if (compute.link?.recordSigning !== undefined) report(compute.link.recordSigning(hostId, records));
		},
		async bucketSource(hostId, sandboxId, bucketSourceId) {
			if (compute.link?.bucketSource === undefined) throw new Error("The compute plane keeps no bucket sources here");
			return compute.link.bucketSource(hostId, sandboxId, bucketSourceId);
		},
		async diskLocate(hostId, params) {
			// A move's export: where it is the registry knows, not the catalogue.
			if (params.kind === "sandbox" || params.kind === SANDBOX_MEMORY_KIND) return locateMove(hostId, params);
			if (compute.link?.locateDisk === undefined) {
				throw new KantelError("not_supported", "The compute plane keeps no disk catalogue here");
			}
			return compute.link.locateDisk(hostId, params);
		},
		onMounts(hostId, sandboxId, mounts, mountsAt) {
			const link = compute.link;
			if (link?.reportMounts === undefined) return;
			// Only for a sandbox placed on this host, by its placement record, which is written before the host is asked
			// to boot it: a report can come before the compute plane has recorded the boot's host (a first create's, or a
			// restart's on another host), and that plane takes a starting sandbox's report from the host this names.
			report(
				(async () => {
					if ((await store.getPlacement(sandboxId))?.hostId !== hostId) return;
					await link.reportMounts?.(hostId, sandboxId, mounts, mountsAt);
				})(),
			);
		},
		onUsage(hostId, reported): Promise<void> | undefined {
			if (compute.link?.recordUsage === undefined && cluster === undefined) return undefined;
			const parsed = parseHostUsage(reported);
			if (!parsed.ok) {
				// A tick comes every few seconds: say so once an hour per host, not every time.
				const at = clock.now();
				if (at - (badUsageLogged.get(hostId) ?? Number.NEGATIVE_INFINITY) >= 3_600_000) {
					badUsageLogged.set(hostId, at);
					log(`[hosts] host ${hostId} sent a usage tick that isn't valid (${parsed.reason}); ignored`);
				}
				return undefined;
			}
			// Taken here, by the replica holding the host's connection, which exports it: what the hub acknowledges once
			// it resolves. Passing it on to the other replicas is for their graphs, and isn't waited for; it goes once the
			// tick is taken here (in the order taken), so a replica that has a tick passed on has it from one that took it.
			const taken = compute.link?.recordUsage?.(hostId, parsed.value);
			if (taken === undefined) {
				cluster?.shareUsage(hostId, parsed.value);
				return undefined;
			}
			report(taken);
			if (cluster !== undefined) {
				taken.then(
					() => cluster.shareUsage(hostId, parsed.value),
					() => undefined,
				);
			}
			return taken;
		},
		onDisconnected(hostId) {
			log(`[hosts] host ${hostId} disconnected`);
			returning.dropped(hostId);
			imagesToldAt.delete(hostId);
			snapshotBasesDue.delete(hostId);
			snapshotSizesReadAt.delete(hostId);
			measuresSnapshots.delete(hostId);
			poolsEnded.delete(hostId);
			meshTold.delete(hostId);
			meshCheckedAt.delete(hostId);
			grantKeysTold.delete(hostId);
			grantKeysCheckedAt.delete(hostId);
			fencesCheckedAt.delete(hostId);
			liveHeartbeats.delete(hostId);
			persistedHeartbeats.delete(hostId);
			lastHoldings.delete(hostId);
			cluster?.release(hostId);
			report(
				(async () => {
					await store.updateHost(hostId, (host) => ({ ...host, lastSeenAt: clock.now() }));
				})(),
			);
			// When the control plane itself is stopping (`close()`), hosts were closed by us, not lost: don't stamp them gone
			// so they keep their reconnect grace after the restart.
			if (!closing.signal.aborted && compute.link?.hostConnection !== undefined) {
				report(compute.link.hostConnection(hostId, false));
			}
		},
		async onFence(hostId, call) {
			// One deferred is tried again once the host is welcomed (`onWelcomed`), and on its heartbeats after.
			await runFences(hostId, call);
		},
		onWelcomed(hostId) {
			returning.welcomed(hostId);
			const starting = startingOn.get(hostId) ?? [];
			startingOn.delete(hostId);
			for (const placement of starting) report(followStarting(placement));
			// A fence written after `onFence` read them, while this connection wasn't yet connected: done now.
			fencesCheckedAt.set(hostId, clock.now());
			report(fenceConnected(hostId));
			if (compute.link?.hostConnection !== undefined) report(compute.link.hostConnection(hostId, true));
		},
		...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
		...(options.heartbeatDeadlineMs === undefined ? {} : { heartbeatDeadlineMs: options.heartbeatDeadlineMs }),
		...(options.log === undefined ? {} : { log: options.log }),
		...(options.onLinkClose === undefined ? {} : { onLinkClose: options.onLinkClose }),
		...(options.startedAt === undefined ? {} : { startedAt: options.startedAt }),
		...(options.clock === undefined ? {} : { now: () => clock.now() }),
	});
	// What every call goes through: one whose host's link drops waits for it and is asked again (`host-calls.ts`).
	// In multi-replica mode, a placement forwarded to this replica marks the host's next heartbeat to persist `lastSeenAt`
	// even if capacity returns to its prior values (e.g. create then delete before the next tick) so peer replicas clear
	// their reservations (`reservedOn`).
	const clusteredLocal: typeof local =
		cluster === undefined
			? local
			: {
					...local,
					call<T = unknown>(hostId: string, method: string, params: unknown, callOptions?: CallOptions): Promise<T> {
						if (method === HostMethods.create || method === HostMethods.start || method === HostMethods.resume) {
							persistedHeartbeats.delete(hostId);
						}
						return local.call<T>(hostId, method, params, callOptions);
					},
				};
	const returning = createReliableHub(cluster === undefined ? local : cluster.route(clusteredLocal), {
		host: (hostId) => store.getHost(hostId),
		now: () => clock.now(),
		callTimeoutMs: options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
		closing: closing.signal,
		...(options.reconnectWaitMs === undefined ? {} : { waitMs: options.reconnectWaitMs }),
	});
	// Timed here, so a request's time on its host includes any wait for that host to be back.
	const onHostCall = options.onHostCall;
	const hub: ReliableHub =
		onHostCall === undefined
			? returning.hub
			: {
					...returning.hub,
					call<T = unknown>(
						hostId: string,
						method: string,
						params: unknown,
						callOptions?: HostCallOptions,
					): Promise<T> {
						const started = performance.now();
						return returning.hub.call<T>(hostId, method, params, callOptions).finally(() => {
							try {
								onHostCall(performance.now() - started, method);
							} catch {
								// Timing hook errors must never alter a host call's outcome.
							}
						});
					},
				};
	// A host another replica gained or lost: this one's answer for it changed only now, perhaps after a console here read
	// its sandboxes on the word of the replica that held it, so it's said again from here.
	cluster?.onRemoteChange((hostId) => compute.link?.hostConnection?.(hostId, hub.connected(hostId)));

	// Read the latest release now, so the first list after a start has it rather than starting the read itself.
	options.releases?.known();

	/** The version hosts should run now, and whether the operator set it; undefined until a release is known. */
	const target = (latest: string | undefined): { readonly version: string; readonly pinned: boolean } | undefined =>
		options.desiredVersion !== undefined
			? { version: options.desiredVersion, pinned: true }
			: latest === undefined
				? undefined
				: { version: latest, pinned: false };

	const view = async (host: HostRecord, allocations = true): Promise<HostView> => {
		const placements = allocations ? await store.placementsOn(host.id) : [];
		const live = placements.filter((placement) => LIVE.has(placement.state));
		const facts = storedFacts(host.facts);
		const reported = storedCapacity(host.capacity);
		const arch =
			facts?.arch === "amd64" || facts?.arch === "x86_64"
				? "x86_64"
				: facts?.arch === "arm64" || facts?.arch === "aarch64"
					? "aarch64"
					: undefined;
		// One whose link dropped a moment ago is expected back, and calls wait for it: it isn't out of reach yet.
		const state = host.revoked
			? "revoked"
			: !hub.expected(host.id, host)
				? "unreachable"
				: host.draining
					? "draining"
					: "online";
		// What's kept: a list never waits on reading the release, which only starts here when it's stale.
		const versionView = (version: string | undefined) => {
			const wanted = target(options.releases?.known());
			if (wanted === undefined) return {};
			return {
				latestVersion: wanted.version,
				...(needsUpdate(version, wanted.version, wanted.pinned) ? { updateAvailable: true } : {}),
			};
		};
		return {
			id: host.id,
			name: host.name,
			state,
			...(facts === undefined ? {} : { version: facts.version, os: facts.os }),
			...versionView(facts?.version),
			...(arch === undefined ? {} : { arch }),
			tiers: facts?.tiers ?? [],
			sizes: facts?.sizes ?? [],
			...(facts?.disk === undefined ? {} : { disk: { ...facts.disk } }),
			kvm: facts?.kvm ?? false,
			nestedVirtualisation: facts?.nested ?? false,
			features: [...(facts?.features ?? [])],
			...(facts?.isolate === undefined ? {} : { isolate: { ...facts.isolate } }),
			...(facts?.cpu === undefined ? {} : { cpuFingerprint: cpuFingerprintText(facts.cpu) }),
			...(facts?.runtimes === undefined ? {} : { runtimeFingerprints: facts.runtimes.map((each) => each.runtime) }),
			// Disk is free space, which changes as the host runs: the latest heartbeat's, else the hello's.
			capacity: {
				vcpus: facts?.cpus ?? 0,
				memoryMb: facts?.memoryMiB ?? 0,
				diskGb: reported?.freeDiskGiB ?? facts?.diskGiB ?? 0,
			},
			...(reported === undefined ? {} : { freeDiskGb: reported.freeDiskGiB }),
			...(reported?.disk === undefined ? {} : { diskUsage: { ...reported.disk } }),
			...(reported?.updateFailed === undefined ? {} : { updateFailed: { ...reported.updateFailed } }),
			...(reported?.memory === undefined ? {} : { memory: withoutAdmission(reported.memory) }),
			...(reported?.mesh === undefined || !hub.connected(host.id) || state === "revoked"
				? {}
				: { mesh: { address: reported.mesh.address, peers: reported.mesh.peers.map((peer) => ({ ...peer })) } }),
			allocated: {
				sandboxes: placements.filter((placement) => placement.state !== "lost").length,
				vcpus: live.reduce((sum, placement) => sum + placement.vcpus, 0),
				memoryMb: live.reduce((sum, placement) => sum + placement.memoryMiB, 0),
				diskGb: placements.reduce((sum, placement) => sum + placement.diskGiB, 0),
			},
			labels: { ...facts?.labels, ...host.labels },
			...(host.accountId === undefined ? {} : { accountId: host.accountId }),
			...(host.poolId === undefined ? {} : { poolId: host.poolId }),
			...(runsMesh(host) && host.mesh !== undefined && host.mesh.poolId === host.poolId
				? { meshAddress: host.mesh.address }
				: {}),
			joinedAt: host.joinedAt,
			...(host.lastSeenAt === undefined ? {} : { lastSeenAt: host.lastSeenAt }),
			...(host.draining && host.drainedAt !== undefined ? { drainedAt: host.drainedAt } : {}),
		};
	};

	/** A stored host with its reports checked: one that isn't shaped as a report counts as none, so it can't break placement. */
	const sane = (host: HostRecord): HostRecord => {
		const { facts: _facts, capacity: _capacity, ...rest } = host;
		const facts = storedFacts(host.facts);
		const capacity = storedCapacity(host.capacity);
		return {
			...rest,
			...(facts === undefined ? {} : { facts }),
			...(capacity === undefined ? {} : { capacity }),
		};
	};

	const hostOf = async (hostId: string): Promise<HostRecord> => {
		const host = await store.getHost(hostId);
		if (host === undefined) throw new KantelError("not_found", "No such host");
		return host;
	};

	const placementOf = async (sandboxId: string): Promise<PlacementRecord> => {
		const placement = await store.getPlacement(sandboxId);
		if (placement === undefined) throw new KantelError("not_found", "No such sandbox");
		return placement;
	};

	/**
	 * The deployment's attribution key signs headers any account's upstream trusts, so only the operator's own (shared)
	 * hosts get it. An account's own host is that account's machine: it gets the account's
	 * rules and upstream headers, unsigned. Every egress a host receives (create, fork, start, resume, a live update)
	 * passes here.
	 */
	const trusted = async (hostId: string, params: object, known?: HostRecord): Promise<object> => {
		const egress = (params as { egress?: HostEgress | null }).egress;
		if (egress === undefined || egress === null || egress.attributionKey === undefined) return params;
		const host = known ?? (await store.getHost(hostId));
		if (host !== undefined && host.accountId === undefined) return params;
		const { attributionKey: _, ...unsigned } = egress;
		return { ...params, egress: unsigned };
	};

	/**
	 * Refuses an egress with grants or protected variables for a host that doesn't report enforcing them: a host that
	 * predates them would drop the fields and answer as if it had applied them.
	 */
	const requireEnforced = async (hostId: string, params: object, known?: HostRecord, boot = false): Promise<void> => {
		if (!needsEgressPolicy((params as { egress?: HostEgress | null }).egress)) return;
		const host = known ?? (await store.getHost(hostId));
		if (host !== undefined && enforcesPolicy(host)) return;
		const message = `The host ${host?.name ?? hostId} doesn't enforce egress grants or protected variables; upgrade its kantel-host`;
		throw boot
			? placementError("not_supported", "no_host_enforces_egress", message)
			: new KantelError("not_supported", message);
	};

	const requireGitSigning = async (hostId: string, params: object, known?: HostRecord, boot = false): Promise<void> => {
		const hasSigning =
			(params as { gitSigning?: HostGitSigning }).gitSigning !== undefined ||
			((params as { signing?: HostGitSigning | null }).signing !== undefined &&
				(params as { signing?: HostGitSigning | null }).signing !== null);
		if (!hasSigning) return;
		const host = known ?? (await store.getHost(hostId));
		if (host !== undefined && supportsGitSigning(host)) return;
		const message = `The host ${host?.name ?? hostId} doesn't support host-side Git signing; upgrade its kantel-host`;
		throw boot
			? placementError("not_supported", "no_host_for_type", message)
			: new KantelError("not_supported", message);
	};

	const onHost = async <T>(
		hostId: string,
		method: string,
		params: object,
		callOptions?: HostCallOptions,
		known?: HostRecord,
	): Promise<T> => {
		// A boot puts a sandbox on a host: when that host can't take it, the error says why, as a placement's does.
		const boot = BOOTS.has(method);
		await requireEnforced(hostId, params, known, boot);
		await requireGitSigning(hostId, params, known, boot);
		try {
			return await hub.call<T>(hostId, method, await trusted(hostId, params, known), callOptions);
		} catch (error) {
			const converted = kantelErrorFromHost(error);
			// Only a boot that never reached its host is a placement refused (`host_unavailable`): one sent whose host went
			// while it waited may have been done there, which isn't known, so it isn't said to have failed (`unplace`).
			if (
				boot &&
				error instanceof HostCallError &&
				error.disconnected &&
				!error.unanswered &&
				converted instanceof KantelError
			) {
				throw placementError(converted.code, "host_unavailable", converted.message);
			}
			throw converted;
		}
	};

	/**
	 * A placement as its host reports it, however the report comes (a create's or fork's answer, an event, a hello, a
	 * call's result): its state, and the size the host made where that isn't the one placement chose (a memory snapshot
	 * restores as its own size, another name for the same vCPUs and memory, whose disk may differ), resolved by the
	 * host's own sizes or a custom size's name, so its resources are what the host made. The one place a report changes
	 * a placement.
	 */
	const asReported = (
		placement: PlacementRecord,
		report: { readonly state: string; readonly size?: unknown },
		host: HostRecord | undefined,
		now: number,
	): PlacementRecord => {
		const made =
			typeof report.size === "string" && report.size !== "" && report.size !== placement.size
				? hostSizeNamed(host, report.size)
				: undefined;
		if (made === undefined && report.state === placement.state) return placement;
		return {
			...placement,
			...(made === undefined
				? {}
				: { size: made.name, vcpus: made.vcpus, memoryMiB: made.memoryMiB, diskGiB: made.diskGiB }),
			state: report.state,
			updatedAt: now,
		};
	};

	/**
	 * A host's report of a sandbox (an event, its hello, a call's answer), applied to its placement as it is now, never to
	 * the one read before: only while that placement is still on `hostId`, and of the tier reported (`tier`, or the one
	 * read for a report that doesn't say), so a report read before an upgrade's handover can't write back the isolate,
	 * its host or its upgrade. Only its state and size change. Answers what was written, or undefined.
	 */
	const applyReport = (
		sandboxId: string,
		hostId: string,
		tier: unknown,
		reported: { readonly state: string; readonly size?: unknown },
		host: HostRecord | undefined,
	): Promise<PlacementRecord | undefined> =>
		store.updatePlacement(sandboxId, (latest) => {
			if (latest.hostId !== hostId || latest.tier !== tier) return undefined;
			const next = asReported(latest, reported, host, clock.now());
			return next === latest ? undefined : next;
		});

	const settle = async (
		placement: PlacementRecord,
		sandbox: HostSandbox,
		host?: HostRecord,
	): Promise<PlacementRecord> => {
		const settled = { ...asReported(placement, sandbox, host, clock.now()), updatedAt: clock.now() };
		await store.putPlacement(settled);
		return settled;
	};

	/**
	 * Records what a host said of a create or fork it made, as `settle` does, but only on its own admission as it is now
	 * (its host, and when it was written), so a delete that took the placement meanwhile isn't undone. A create that made
	 * a lost host's sandbox again (`replacing`, `replacesLost`) is recorded on the admission as it is, and only while it
	 * is unfenced, so what changed meanwhile is kept: the lost host's copy removed (`cleanup`), or this host lost in turn
	 * and its copy fenced (LLE-19676). `conflict` where the admission is no longer its own: the answer is too late, and
	 * nothing is deleted by its ID here. Fenced, its host's loss settles the sandbox and its fence deletes the copy; a
	 * newer admission, a move, or a removal owed this host (`cleanup`) is left to that. Deleted meanwhile (a delete took
	 * its placement before its host made it, leaving none, or only another host's copy to remove, `isLeftover`), the
	 * copy it made is recorded fenced on its host (`fenceOrphan`), so its fence deletes it, now or when the host is back,
	 * on any gateway (LLE-19700).
	 */
	const settleAdmitted = async (
		admitted: PlacementRecord,
		sandbox: HostSandbox,
		host: HostRecord | undefined,
		replacing: boolean,
	): Promise<PlacementRecord> => {
		const name = host?.name ?? admitted.hostId;
		if (!replacing) {
			// As `settle` writes it, over its own admission only, in one statement.
			const settled = { ...asReported(admitted, sandbox, host, clock.now()), updatedAt: clock.now() };
			if (await store.replacePlacement(settled)) return settled;
		} else {
			const written = await store.updatePlacement(admitted.sandboxId, (latest) =>
				latest.hostId === admitted.hostId && latest.createdAt === admitted.createdAt && latest.fenced === undefined
					? { ...asReported(latest, sandbox, host, clock.now()), updatedAt: clock.now() }
					: undefined,
			);
			if (written !== undefined) return written;
		}
		const fenced = await fenceOrphan(admitted);
		if (!fenced) await deleteStray(admitted);
		const late = fenced
			? new KantelError("conflict", `The sandbox was deleted while it was being made on host ${name}`)
			: new KantelError(
					"conflict",
					replacing
						? `The sandbox's host ${name} was lost while it was being made there`
						: `The sandbox was replaced while it was being made on host ${name}`,
				);
		lateErrors.add(late);
		throw late;
	};

	/**
	 * The copy a create or fork made on its host after its admission went, where it can't be fenced there
	 * (`fenceOrphan`) because the sandbox is placed on another host now (a create of the same ID since): deleted on its
	 * host now, which has just answered. Never where the placement is on that host (its own fence, or a newer admission
	 * there, whose copy has this ID), owes that host a copy's removal (which deletes it), or has a move or upgrade under
	 * way (which may have a copy there). Best effort: one its host doesn't take is logged.
	 */
	const deleteStray = async (admitted: PlacementRecord): Promise<void> => {
		const latest = await store.getPlacement(admitted.sandboxId);
		if (
			latest === undefined ||
			latest.hostId === admitted.hostId ||
			latest.cleanup?.hostId === admitted.hostId ||
			latest.move !== undefined ||
			latest.upgrade !== undefined
		) {
			return;
		}
		await onHost(admitted.hostId, HostMethods.delete, { sandboxId: admitted.sandboxId }).then(
			() => log(`[hosts] sandbox ${admitted.sandboxId}'s late copy deleted on host ${admitted.hostId}`),
			(error: unknown) => {
				const why = error instanceof Error ? error.message : String(error);
				log(`[hosts] couldn't delete sandbox ${admitted.sandboxId}'s late copy on host ${admitted.hostId}: ${why}`);
			},
		);
	};

	/**
	 * Records the copy a create or fork made on `host` after its sandbox was deleted (its admission taken by the
	 * delete) as fenced there, as a lost host's is: its fence deletes it (`runFences`), now if the host is connected, else
	 * when it is back. Only while the sandbox has no placement left, or only another host's copy to remove (`isLeftover`,
	 * kept as what is owed, `cleanup`), judged in the write: never over a live placement, a move, a new admission, or a
	 * copy owed this host. Its own `createdAt` (now), so a delete that read the admission before never takes it for that
	 * (`delete`'s removal is of the placement it read). Marked `orphan`, with no attempt: a deletion's, never taken for
	 * a loss of its host by the compute plane. Whether it did.
	 */
	const fenceOrphan = async (admitted: PlacementRecord): Promise<boolean> => {
		const hostId = admitted.hostId;
		const at = clock.now();
		const { cleanup: _owed, fenced: _fenced, move: _move, upgrade: _upgrade, attempt: _attempt, ...copy } = admitted;
		const orphan: PlacementRecord = {
			...copy,
			state: "lost",
			fenced: at,
			orphan: true,
			createdAt: at,
			updatedAt: at,
		};
		const over = await store.updatePlacement(admitted.sandboxId, (latest) =>
			isLeftover(latest) && latest.hostId !== hostId ? { ...orphan, cleanup: latest.cleanup } : undefined,
		);
		if (over === undefined && !(await store.insertPlacement(orphan))) return false;
		log(`[hosts] sandbox ${admitted.sandboxId} was deleted as host ${hostId} made it: its copy there is fenced`);
		report(fenceConnected(hostId));
		return true;
	};

	/** Refusals because another create took the last of a host's vCPUs under its pool's cap first (`vcpusTaken`). */
	const vcpusTakenErrors = new WeakSet<object>();
	const vcpusTaken = (hostName: string) => {
		const error = placementError(
			"exhausted",
			"insufficient_capacity",
			`The host ${hostName} booked the vCPUs its pool allows to another sandbox first`,
		);
		vcpusTakenErrors.add(error);
		return error;
	};

	/**
	 * Admits a new placement (a create, a snapshot's restore, a never-placed start, a fork) on its host: the one rule
	 * every one is put under (`admits`), in one write (`placeOnTakingHost`). Answers the pool its host was in as it took
	 * it, which the sandbox is in. `unavailable`, `host_unavailable`, writing nothing, while the host drains, once it is
	 * revoked, or once it is in another pool than `poolId`.
	 */
	const admit = async (
		placement: PlacementRecord,
		poolId: string | undefined,
		hostName: string,
		maxVcpus?: number,
	): Promise<{ readonly poolId?: string }> => {
		const admitted = await store.placeOnTakingHost(placement, poolId, maxVcpus);
		if (admitted === "vcpus") throw vcpusTaken(hostName);
		// A late copy of a deleted sandbox with this ID, still to be deleted on its host (`fenceOrphan`).
		if (admitted === "orphan") {
			throw new KantelError("conflict", "A sandbox with that ID is still being deleted on its host; try again later");
		}
		if (admitted === undefined) {
			throw placementError(
				"unavailable",
				"host_unavailable",
				`The host ${hostName} is draining, or was moved to another pool`,
			);
		}
		return admitted;
	};

	/**
	 * A create or fork that failed. What the host refused, or a call that never reached it, made nothing: its placement
	 * goes. One sent and never answered may have made the sandbox there, so its placement stays, `starting`, counted on
	 * that host, until the host says: its event once it is made, or its next hello (what it holds, or `lost`). Answers the
	 * error to throw, which says the outcome isn't known.
	 */
	const unplace = async (
		placement: PlacementRecord,
		host: HostRecord | undefined,
		error: unknown,
	): Promise<unknown> => {
		if (!unanswered(error)) {
			await store.removePlacement(placement.sandboxId);
			return error;
		}
		const name = host?.name ?? placement.hostId;
		log(`[hosts] host ${placement.hostId} didn't answer for sandbox ${placement.sandboxId}; kept as placed there`);
		const known = new KantelError(
			"unavailable",
			`Host ${name} didn't answer (${error instanceof Error ? error.message : String(error)}): whether it made the sandbox is known once it reconnects`,
		);
		unansweredErrors.add(known);
		return known;
	};

	/**
	 * As a create or fork is asked again of its host (`HostCallOptions.onAskAgain`): whether its admission is still its
	 * own. One the host's hello didn't name is `lost` by it, which it isn't while it is asked for again.
	 */
	const stillStarting = async (admitted: PlacementRecord): Promise<boolean> => {
		const ours = (latest: PlacementRecord) =>
			latest.hostId === admitted.hostId && latest.createdAt === admitted.createdAt && latest.fenced === undefined;
		const again = await store.updatePlacement(admitted.sandboxId, (latest) =>
			ours(latest) && latest.state === "lost" ? { ...latest, state: "starting", updatedAt: clock.now() } : undefined,
		);
		if (again !== undefined) return true;
		const latest = await store.getPlacement(admitted.sandboxId);
		return latest !== undefined && ours(latest);
	};

	/**
	 * Refuses a create or fork whose ID is placed already. One its host has since said it doesn't have (`lost`, by its
	 * hello) may be made again: the compute plane retries a create that went unanswered this way. One still `starting`
	 * from such a create isn't known either way yet; one its host has is there, for a delete to end.
	 */
	const refuseTaken = (existing: PlacementRecord | undefined) => {
		// A late copy of a deleted sandbox (`orphan`) is still to be deleted on its host: never placed over.
		if (existing?.orphan === true) {
			throw new KantelError("conflict", "A sandbox with that ID is still being deleted on its host; try again later");
		}
		if (existing === undefined || existing.state === "lost") return;
		if (existing.state === "starting") {
			throw new KantelError(
				"conflict",
				"A sandbox with that ID is being made, or its host hasn't said yet whether it made it; try again once it has",
			);
		}
		throw new KantelError("conflict", "A sandbox with that ID exists");
	};

	/**
	 * What a create that makes a lost host's sandbox again (`CreateSandboxInput.replacesLost`) owes that host, from its
	 * placement as it is: the fenced copy's removal (`cleanup`, `fenced`) where that host's fence holds it, and owes no
	 * other host anything; what an earlier try of it owes, where that try's host said it doesn't have it (`lost`, never
	 * fenced); nothing where it has no placement (its fence was done, the copy deleted). `conflict` otherwise: a try still
	 * being made, a placement owing another host, or one that isn't this lost host's.
	 */
	const lostCopyOf = (
		existing: PlacementRecord | undefined,
		lostHost: string,
	): PlacementRecord["cleanup"] | undefined => {
		if (existing === undefined) return undefined;
		// A late copy of a deleted sandbox (`orphan`) isn't a lost host's: it is still to be deleted.
		const clear = existing.move === undefined && existing.upgrade === undefined && existing.orphan !== true;
		if (clear && existing.hostId === lostHost && existing.fenced !== undefined && existing.cleanup === undefined) {
			return { hostId: lostHost, operationId: shortId("lst"), tier: existing.tier, fenced: true };
		}
		const owes = existing.cleanup;
		if (
			clear &&
			existing.hostId !== lostHost &&
			existing.state === "lost" &&
			existing.fenced === undefined &&
			(owes === undefined || (owes.fenced === true && owes.hostId === lostHost))
		) {
			return owes;
		}
		throw new KantelError(
			"conflict",
			existing.state === "starting"
				? "The sandbox is being made again on another host, or its host hasn't said yet whether it made it"
				: "The sandbox's placement isn't the one its lost host's fence holds, or a copy of it on another host is still to be deleted",
		);
	};

	/**
	 * Puts back the placement a create that made a lost host's sandbox again took over (`replacesLost`), once that create
	 * failed: only while the placement is still the one it wrote, so what was fenced stays fenced and its copy's removal
	 * owed. Where there was none, the create's goes.
	 */
	const putBackLost = async (written: PlacementRecord, previous: PlacementRecord | undefined): Promise<void> => {
		const ours = (latest: PlacementRecord) =>
			latest.hostId === written.hostId && latest.createdAt === written.createdAt && latest.state === "starting";
		// The fenced copy's removal, done meanwhile (its host back): not owed again.
		const cleaned = (latest: PlacementRecord) => written.cleanup !== undefined && latest.cleanup === undefined;
		// Nothing to put back: there was none, or what was there was that fenced copy, deleted now.
		const gone = (latest: PlacementRecord) =>
			previous === undefined || (cleaned(latest) && previous.hostId === written.cleanup?.hostId);
		const left = await store.updatePlacement(written.sandboxId, (latest) => {
			if (previous === undefined || !ours(latest) || gone(latest)) return undefined;
			if (cleaned(latest)) {
				const { cleanup: _done, ...rest } = previous;
				return { ...rest, updatedAt: clock.now() };
			}
			return { ...previous, updatedAt: clock.now() };
		});
		if (left === undefined) await store.removePlacementIf(written.sandboxId, (latest) => ours(latest) && gone(latest));
	};

	const poolSettings = (settings: PoolPlacement | undefined) => ({
		...(settings?.vcpusPerCpu === undefined ? {} : { vcpusPerCpu: settings.vcpusPerCpu }),
		...(settings?.balanced === true ? { balanced: true } : {}),
	});

	/**
	 * Where a create goes (`place`) among the hosts `input` may use (`hostIds`, of `listed`): its tier and shape checked,
	 * then only hosts that run what it needs (templates, egress policy, sticky disks), and among them the one placement
	 * prefers with room. Refused `exhausted` (a refusal's reason) when none has room, or of the hosts named, none is up.
	 */
	async function placeAmong(
		input: CreateSandboxInput,
		listed: readonly HostRecord[],
	): Promise<{
		readonly tier: SandboxTier;
		readonly shape: Shape | undefined;
		readonly chosen: HostPlacement;
		/** Its template as the host chosen boots it: without its snapshot where an emptier host boots it fresh. */
		readonly template: HostTemplateBoot | undefined;
	}> {
		const tier = input.tier;
		if (tier !== "microvm" && tier !== "isolate") throw new KantelError("invalid", "tier is microvm or isolate");
		const shape = input.shape === undefined ? undefined : shapeIn(input.shape, tier);
		const only = input.hostIds === undefined ? undefined : new Set(input.hostIds);
		// A sandbox's snapshot is on the hosts named: the one it was taken on and those with a copy, or one about to fetch it.
		if (input.from !== undefined && (only === undefined || only.size === 0)) {
			throw new KantelError("invalid", "A sandbox made from a snapshot goes on a host that holds it");
		}
		// The hosts without the template snapshot that may boot it fresh instead.
		const fresh = new Set(
			input.template?.snapshot === undefined || only === undefined
				? []
				: (input.freshHosts ?? []).filter((hostId) => !only.has(hostId)),
		);
		if (input.template !== undefined && tier !== "microvm") {
			throw new KantelError("invalid", "A sandbox made from a template is a microVM");
		}
		// A template snapshot is on the hosts named: the one that built it and those with a copy, any of which restores it.
		if (input.template?.snapshot !== undefined && (only === undefined || only.size === 0)) {
			throw new KantelError("invalid", "A sandbox made from a template snapshot goes on a host that holds it");
		}
		const usable = listed
			.map(sane)
			.filter((host) => only === undefined || only.has(host.id) || fresh.has(host.id))
			// An account's own host takes only that account's sandboxes, whatever the caller named.
			.filter((host) => host.accountId === undefined || host.accountId === input.owner);
		// A template goes only to a host that runs templates; a custom image's only to one that builds them.
		const templating =
			input.template === undefined
				? usable
				: usable.filter(input.template.image === undefined ? runsTemplates : buildsTemplateImages);
		if (templating.length === 0 && usable.length > 0) {
			throw placementError(
				"not_supported",
				"no_host_for_template",
				"No host that could take it runs templates; upgrade kantel-host",
			);
		}
		// Grants and protected variables go only where they are enforced.
		const enforcing = needsEgressPolicy(input.egress) ? templating.filter(enforcesPolicy) : templating;
		if (enforcing.length === 0 && templating.length > 0) {
			throw placementError(
				"not_supported",
				"no_host_enforces_egress",
				"No host that could take it enforces egress grants or protected variables; upgrade kantel-host",
			);
		}
		// Sticky disks go only where they can be attached.
		const sticky = (input.stickyDisks?.length ?? 0) > 0;
		if (sticky && tier !== "microvm") throw new KantelError("invalid", "Sticky disks are a microVM's");
		const stickyHosts = sticky
			? enforcing.filter((host) => host.facts?.features?.includes(HOST_FEATURES.stickyDisks) === true)
			: enforcing;
		if (stickyHosts.length === 0 && enforcing.length > 0) {
			throw placementError(
				"not_supported",
				"no_host_for_type",
				"No host that could take it runs sticky disks; upgrade kantel-host",
			);
		}
		// Host-side Git signing goes only to microVM hosts that support it.
		const wantsGitSigning = input.gitSigning !== undefined && tier === "microvm";
		const hosts = wantsGitSigning ? stickyHosts.filter(supportsGitSigning) : stickyHosts;
		if (hosts.length === 0 && stickyHosts.length > 0) {
			throw placementError(
				"not_supported",
				"no_host_for_type",
				"No host that could take it supports host-side Git signing; upgrade kantel-host",
			);
		}
		// Every candidate's placements in one read: the owners' isolates there, and the vCPUs booked.
		const placed = await store.placementsOnHosts(hosts.map((host) => host.id));
		// Each pool's vCPU cap, read once for its hosts.
		const settings = new Map<string, PoolPlacement | undefined>();
		if (tier === "microvm" && compute.link?.poolPlacement !== undefined) {
			for (const poolId of new Set(hosts.flatMap((host) => (host.poolId === undefined ? [] : [host.poolId])))) {
				settings.set(poolId, await compute.link.poolPlacement(poolId));
			}
		}
		const candidates: Candidate[] = await Promise.all(
			hosts.map(async (host) => {
				const placements = placed.get(host.id) ?? [];
				const held = reservedOn(host);
				return {
					host,
					connected: hub.connected(host.id),
					reservedMemoryMiB: held.memoryMiB,
					reservedDiskGiB: held.diskGiB,
					heldMemory: held.memory,
					owners: new Set(
						placements
							.filter((placement) => placement.tier === "isolate" && placement.owner !== undefined)
							.map((placement) => placement.owner as string),
					),
					bookedVcpus: bookedVcpus(placements),
					...poolSettings(host.poolId === undefined ? undefined : settings.get(host.poolId)),
				};
			}),
		);
		const request = {
			tier,
			...(input.size === undefined ? {} : { size: input.size }),
			...(shape === undefined ? {} : { shape }),
			...(input.owner === undefined ? {} : { owner: input.owner }),
			...(input.labels === undefined ? {} : { labels: input.labels }),
			// A host holding each disk's head (the version asked for) is preferred.
			...(sticky ? { stickyDisks: input.stickyDisks } : {}),
		};
		let template = input.template;
		let chosen = place(
			request,
			candidates.filter((candidate) => !fresh.has(candidate.host.id)),
		);
		// On a host with the template snapshot, unless that host would be much fuller than the emptiest without it, which
		// boots the template fresh instead. With no room on any host with it, the caller boots it fresh elsewhere.
		let swappedFresh = false;
		if (!isRefusal(chosen) && fresh.size > 0) {
			const instead = place(
				request,
				candidates.filter((candidate) => fresh.has(candidate.host.id)),
			);
			if (!isRefusal(instead) && template !== undefined && bootsFreshInstead(chosen, instead)) {
				const { snapshot: _restore, ...boot } = template;
				template = boot;
				chosen = instead;
				swappedFresh = true;
			}
		}
		if (!isRefusal(chosen) && !swappedFresh && template !== undefined && input.templateSnapshots !== undefined) {
			const hostSnapshot = input.templateSnapshots[chosen.host.id];
			if (hostSnapshot !== undefined) {
				template = { ...template, snapshot: hostSnapshot };
			}
		}
		if (isRefusal(chosen)) {
			// From a snapshot it goes only on the hosts that hold it: those not being up is the reason, not a lack of hosts.
			const pinned = input.from !== undefined || input.template?.snapshot !== undefined;
			const reason = pinned && chosen.code === "no_host" ? "host_unavailable" : chosen.code;
			throw placementError("exhausted", reason, chosen.reason);
		}
		return { tier, shape, chosen, template };
	}

	const tooMuchToMove = (what: string) =>
		new KantelError(
			"not_supported",
			`The isolate has ${what} to move to a microVM on another host (at most ${moveLimits.files} files and ${Math.round(moveLimits.bytes / (1024 * 1024))} MiB); upgrade it on a host that runs both isolates and microVMs`,
		);

	/**
	 * An isolate's `/workspace` as an upgrade to another host moves it, listed while it is held still (each directory in
	 * one call): refused here, before a microVM is made or a file read, when its listing is past `UPGRADE_MOVE_LIMITS`.
	 */
	const listWorkspace = async (sandboxId: string, fromHost: string): Promise<WorkspaceEntry[]> => {
		const entries: WorkspaceEntry[] = [];
		let listedBytes = 0;
		const queue = ["/workspace"];
		for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
			const { entries: listed } = await onHost<{ entries: ListedFile[] | null }>(fromHost, HostMethods.fileList, {
				sandboxId,
				path: dir,
			});
			for (const entry of listed ?? []) {
				if (!entry.path.startsWith("/workspace/")) continue;
				const name = entry.path.slice("/workspace/".length);
				if (name === "" || name.split("/").includes("..")) continue;
				if (entries.length >= moveLimits.files) throw tooMuchToMove("too many files");
				if (entry.type === "dir" || entry.type === "directory") {
					entries.push({ kind: "directory", name });
					queue.push(entry.path);
				} else if (entry.type === "symlink") {
					entries.push({ kind: "symlink", name, target: entry.target ?? "" });
				} else {
					listedBytes += entry.size;
					if (listedBytes > moveLimits.bytes) throw tooMuchToMove("too many bytes");
					entries.push({ kind: "file", name, path: entry.path, size: entry.size, mode: entry.mode ?? 0 });
				}
			}
		}
		// Each link's target as the microVM takes it (`exportLink`), read against everything listed.
		const listed = new Map<string, ListedKind>();
		for (const entry of entries) {
			listed.set(
				entry.name,
				entry.kind === "symlink" ? { kind: "symlink", target: entry.target } : { kind: entry.kind },
			);
		}
		return entries.map((entry) =>
			entry.kind === "symlink" ? { ...entry, target: exportLink(listed, entry.name, entry.target) } : entry,
		);
	};

	/**
	 * Moves an isolate's `/workspace` (`listWorkspace`) from its host to a new microVM of the same ID on another (an
	 * upgrade its own host can't make), while the isolate is held still (`sandbox.upgrade.freeze`), so what is read is
	 * one version: each file read a part at a time, `UPGRADE_READS` at once, all of it as one tar held here (at most
	 * `UPGRADE_MOVE_LIMITS`, counted again as read), written into the microVM, in parts where it is big, and extracted at
	 * `UPGRADE_WORKSPACE` by the microVM's host with its own code, as an archive upload is.
	 */
	const moveFiles = async (
		sandboxId: string,
		listing: readonly WorkspaceEntry[],
		fromHost: string,
		toHost: string,
	): Promise<{ readonly files: number; readonly bytes: number }> => {
		const entries: TarEntry[] = new Array(listing.length);
		let bytes = 0;
		const readFile = async (entry: Extract<WorkspaceEntry, { kind: "file" }>): Promise<Uint8Array> => {
			const parts: Uint8Array[] = [];
			let size = entry.size;
			for (let offset = 0; offset === 0 || offset < size; ) {
				const read = await onHost<{ data: string; fileSize?: number }>(fromHost, HostMethods.fileRead, {
					sandboxId,
					path: entry.path,
					offset,
					length: UPGRADE_READ_BYTES,
				});
				const part = bytesOf(read.data);
				// Counted as read, not as listed: what is copied is what the limit holds to.
				bytes += part.length;
				if (bytes > moveLimits.bytes) throw tooMuchToMove("too many bytes");
				parts.push(part);
				size = read.fileSize ?? part.length;
				offset += part.length;
				if (part.length === 0) break;
			}
			const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
			let at = 0;
			for (const part of parts) {
				whole.set(part, at);
				at += part.length;
			}
			return whole;
		};
		// Each read is a round trip to the isolate's host: a few at once, in the listing's order, the first failure
		// ending them all.
		let next = 0;
		let failed = false;
		const reader = async () => {
			while (!failed && next < listing.length) {
				const index = next++;
				const entry = listing[index];
				if (entry === undefined) continue;
				try {
					entries[index] =
						entry.kind === "file"
							? { kind: "file", name: entry.name, mode: entry.mode & 0o777 || 0o644, bytes: await readFile(entry) }
							: entry;
				} catch (error) {
					failed = true;
					throw error;
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(UPGRADE_READS, Math.max(listing.length, 1)) }, reader));
		const tar = writeTar(entries);
		if (tar.length <= UPGRADE_WRITE_BYTES) {
			await onHost(toHost, HostMethods.fileWrite, {
				sandboxId,
				path: UPGRADE_STAGING,
				data: base64Of(tar),
				mode: 0o600,
			});
		} else {
			const names: string[] = [];
			for (let at = 0; at < tar.length; at += UPGRADE_WRITE_BYTES) {
				const name = `${UPGRADE_STAGING}.${String(names.length).padStart(6, "0")}`;
				await onHost(toHost, HostMethods.fileWrite, {
					sandboxId,
					path: name,
					data: base64Of(tar.subarray(at, at + UPGRADE_WRITE_BYTES)),
					mode: 0o600,
				});
				names.push(name);
			}
			const joined = await onHost<HostExecResult>(toHost, HostMethods.exec, {
				sandboxId,
				argv: ["sh", "-c", `cat ${names.join(" ")} > ${UPGRADE_STAGING} && rm -f ${names.join(" ")}`],
				user: "root",
				timeoutMs: 120_000,
			});
			if (joined.exitCode !== 0) {
				throw new KantelError(
					"unavailable",
					`The isolate's files couldn't be put together in the microVM: ${joined.stderr.trim()}`,
				);
			}
		}
		await onHost(
			toHost,
			HostMethods.fileExtract,
			// Only into a real directory, refusing a link at or above it: the guest agent's own check, the one place the rule
			// is kept. A microVM from a snapshot was made only with an agent that reports it (`GUEST_FEATURES`); one of the
			// host's own image, with nothing of the account's in it yet, may have an older agent, which ignores it.
			{ sandboxId, archive: UPGRADE_STAGING, target: UPGRADE_WORKSPACE, realTarget: true },
			{ timeoutMs: DISK_COPY_TIMEOUT_MS },
		);
		return { files: entries.length, bytes };
	};

	const reserve = (hostId: string, memoryMiB: number, diskGiB: number) => {
		reserved.set(hostId, [...(reserved.get(hostId) ?? []), { at: clock.now(), memoryMiB, diskGiB }]);
	};

	/** A microVM's placement as an upgrade makes it: its isolate's, on `host` at `size`. */
	const placementOn = (
		sandboxId: string,
		host: Pick<HostRecord, "id">,
		size: HostSize,
		source: PlacementRecord,
		owner: string | undefined,
	): PlacementRecord => ({
		sandboxId,
		hostId: host.id,
		tier: "microvm",
		size: size.name,
		...(owner === undefined ? (source.owner === undefined ? {} : { owner: source.owner }) : { owner }),
		vcpus: size.vcpus,
		memoryMiB: size.memoryMiB,
		diskGiB: size.diskGiB,
		state: "starting",
		createdAt: source.createdAt,
		updatedAt: clock.now(),
	});

	/** Commits an upgrade its own host did: the placement the microVM's, at `size`. */
	const commitOnHost = async (
		sandboxId: string,
		host: HostRecord,
		size: HostSize,
		sandbox: HostSandbox,
	): Promise<UpgradedSandbox> => {
		const source = await placementOf(sandboxId);
		return {
			sandbox,
			hostId: host.id,
			placement: await settle(placementOn(sandboxId, host, size, source, source.owner), sandbox, host),
			nestedVirtualisation: host.facts?.nested ?? false,
			path: "host",
			files: sandbox.moved?.files ?? 0,
			bytes: sandbox.moved?.bytes ?? 0,
			// Its own host's, which held the isolate all along, so stayed in its pool.
			...(host.poolId === undefined ? {} : { poolId: host.poolId }),
		};
	};

	/** Whether a placement is still the isolate upgrade `operationId` is under way on. */
	const upgradingBy = (placement: PlacementRecord | undefined, operationId: string): placement is PlacementRecord =>
		placement?.tier === "isolate" && placement.upgrade?.operationId === operationId;

	/**
	 * Clears upgrade `operationId` off its isolate's placement (`settling` by `token`, where given), as the placement is
	 * now: its host's reports since are kept, and a placement another gateway settled, or a later upgrade's, is left as
	 * it is. Whether it did.
	 */
	const clearUpgrade = async (sandboxId: string, operationId: string, token?: string): Promise<boolean> =>
		(await store.updatePlacement(sandboxId, (latest) => {
			if (!upgradingBy(latest, operationId)) return undefined;
			if (token !== undefined && latest.upgrade?.settling?.by !== token) return undefined;
			const { upgrade: _done, ...placed } = latest;
			return { ...placed, updatedAt: clock.now() };
		})) !== undefined;

	/**
	 * Rolls back an upgrade that copied files to another host: the microVM made there (or perhaps made: its create's
	 * answer may be lost) deleted, the isolate thawed, its placement as it was.
	 *
	 * Claimed first, in the store every gateway shares (`upgrade.settling`, for `settleLeaseMs`), so only one gateway
	 * sends the compensating calls at a time, and each is sent only while its claim and the upgrade still stand: a
	 * rollback that is late (its gateway slow, its claim lapsed and another's done since, a newer upgrade begun) never
	 * deletes the newer one's microVM or puts back a placement over it. `done` once rolled back; `unreachable` when a
	 * host couldn't be reached (the claim let go, the upgrade left on the placement to be settled later); `busy` while
	 * another gateway has it; `superseded` when it is no longer this rollback's (settled elsewhere).
	 */
	const rollBackCopy = async (
		sandboxId: string,
		sourceHostId: string,
		targetId: string,
		operationId: string,
	): Promise<"done" | "unreachable" | "busy" | "superseded"> => {
		const gone = (error: unknown) => isKantelError(error) && error.code === "not_found";
		const token = shortId("rbk");
		const claimed = await store.updatePlacement(sandboxId, (latest) => {
			if (!upgradingBy(latest, operationId) || latest.upgrade === undefined) return undefined;
			const held = latest.upgrade.settling;
			if (held !== undefined && held.until > clock.now()) return undefined;
			return {
				...latest,
				upgrade: { ...latest.upgrade, settling: { by: token, until: clock.now() + settleLeaseMs } },
			};
		});
		if (claimed === undefined) {
			return upgradingBy(await store.getPlacement(sandboxId), operationId) ? "busy" : "superseded";
		}
		const stillOurs = async () => {
			const read = await store.getPlacement(sandboxId);
			return upgradingBy(read, operationId) && read.upgrade?.settling?.by === token;
		};
		/** Lets the claim go, so the next attempt needn't wait for it to lapse. */
		const letGo = () =>
			store
				.updatePlacement(sandboxId, (latest) => {
					if (!upgradingBy(latest, operationId) || latest.upgrade?.settling?.by !== token) return undefined;
					const { settling: _gone, ...upgrade } = latest.upgrade;
					return { ...latest, upgrade };
				})
				.catch(() => undefined);
		for (const [hostId, method, params] of [
			[targetId, HostMethods.delete, { sandboxId }],
			[sourceHostId, HostMethods.upgradeThaw, { sandboxId, operationId }],
		] as const) {
			if (!(await stillOurs())) return "superseded";
			try {
				await onHost(hostId, method, params);
			} catch (error) {
				if (!gone(error)) {
					await letGo();
					return "unreachable";
				}
			}
		}
		return (await clearUpgrade(sandboxId, operationId, token)) ? "done" : "superseded";
	};

	/**
	 * An upgrade's outcome, settled: one committed (the placement a microVM's) is done; one its own host was doing is
	 * asked of that host, which answers it once ended or rolls back one it never finished; one copying files to another
	 * host is rolled back. Rejects while a host it needs can't be reached.
	 */
	const settleWith = async (
		sandboxId: string,
		operationId: string,
	): Promise<
		| { readonly state: "done"; readonly upgraded: UpgradedSandbox }
		| { readonly state: "failed"; readonly reason?: string }
	> => {
		const placement = await placementOf(sandboxId);
		if (placement.tier === "microvm") {
			const sandbox = await onHost<HostSandbox>(placement.hostId, HostMethods.get, { sandboxId });
			const host = await store.getHost(placement.hostId);
			return {
				state: "done",
				upgraded: {
					sandbox,
					hostId: placement.hostId,
					placement,
					nestedVirtualisation: host?.facts?.nested ?? false,
					path: placement.cleanup === undefined ? "host" : "control-plane",
					files: sandbox.moved?.files ?? 0,
					bytes: sandbox.moved?.bytes ?? 0,
					// The pool of the host it is placed on, which holds it, so can't have moved since it was admitted.
					...(host?.poolId === undefined ? {} : { poolId: host.poolId }),
				},
			};
		}
		const upgrade = placement.upgrade;
		if (upgrade?.operationId !== operationId) return { state: "failed", reason: "The upgrade never began" };
		if (upgrade.phase === "copy") {
			const rolled = await rollBackCopy(sandboxId, placement.hostId, upgrade.target, operationId);
			if (rolled === "unreachable") {
				throw new KantelError("unavailable", "A host the upgrade used can't be reached to roll it back yet");
			}
			// Another gateway's: asked again later, the placement then says what became of it.
			if (rolled !== "done") throw new KantelError("unavailable", "The upgrade is being settled by another gateway");
			return { state: "failed", reason: "The upgrade didn't finish, and was rolled back" };
		}
		const host = await store.getHost(upgrade.target);
		const outcome = await onHost<{ state: string; sandbox?: HostSandbox; error?: string }>(
			upgrade.target,
			HostMethods.upgradeSettle,
			{ sandboxId, operationId },
			// It waits for an upgrade under way there, however long that takes.
			{ timeoutMs: DISK_COPY_TIMEOUT_MS },
		);
		if (outcome.state === "done" && outcome.sandbox !== undefined && host !== undefined && upgrade.size !== undefined) {
			return { state: "done", upgraded: await commitOnHost(sandboxId, sane(host), upgrade.size, outcome.sandbox) };
		}
		// Its host undid it: the isolate's placement as it is now, only while this upgrade is still on it.
		await clearUpgrade(sandboxId, operationId);
		return { state: "failed", ...(outcome.error === undefined ? {} : { reason: outcome.error }) };
	};

	/**
	 * Removes the isolate an upgrade left on `hostId` once its microVM was placed elsewhere (`cleanup`), and clears what
	 * is owed: now, after the upgrade, and when that host is back (its hello names the isolate, its heartbeat sends the
	 * delete). Answers the placement as left, or undefined when the host couldn't do it now.
	 */
	const cleanUpSource = async (
		hostId: string,
		sandboxId: string,
		/** How to reach the host: a lost host's fence's calls, before it is used (`onFence`); else as any call. */
		call?: (method: string, params: unknown) => Promise<unknown>,
	): Promise<PlacementRecord | undefined> => {
		const placement = await store.getPlacement(sandboxId);
		const owed = placement?.cleanup;
		if (owed?.hostId !== hostId) return placement;
		try {
			const params = owed.fenced
				? // A lost host's fenced copy (`replacesLost`) goes as a fence's does, its automatic snapshots with it (the
					// compute plane forgot them with its loss), and only of its tier.
					{ sandboxId, tier: owed.tier ?? "microvm" }
				: {
						sandboxId,
						// Its snapshots kept: the sandbox lives on, and they stay its, an isolate's (a host from before
						// `keepSnapshots` deletes them as a delete does). A moved microVM's source copy is deleted only as the copy
						// that move exported (`exported`), so a delete sent late never removes a later move's copy back on that host.
						keepSnapshots: true,
						// Only of the tier it left: an upgrade's isolate, never a microVM moved back to that host since.
						tier: owed.tier ?? "isolate",
						...(owed.tier === "microvm" ? { exported: owed.operationId } : {}),
					};
			if (call === undefined) await onHost(hostId, HostMethods.delete, params);
			else {
				try {
					await call(HostMethods.delete, params);
				} catch (error) {
					throw kantelErrorFromHost(error);
				}
			}
		} catch (error) {
			// Before its host is used, one that can't be done keeps it unused, as a fence does.
			if (call !== undefined && !(isKantelError(error) && error.code === "not_found")) throw error;
			if (!(isKantelError(error) && error.code === "not_found")) {
				const why = error instanceof Error ? error.message : String(error);
				log(
					`[hosts] the isolate ${sandboxId} left on ${hostId} by its upgrade wasn't deleted (${why}); again once it's back`,
				);
				cleanupsDue.set(hostId, new Set([...(cleanupsDue.get(hostId) ?? []), sandboxId]));
				return undefined;
			}
		}
		// The isolate is gone: what was left of a sandbox deleted since (`forgetPlacement`) goes with it, and a live
		// sandbox's placement no longer owes it. A delete that leaves the placement here meanwhile is caught by the second
		// removal.
		// Only what this operation left: a later one's (a move away again) is its own debt.
		const leftoverHere = (latest: PlacementRecord) =>
			isLeftover(latest) && latest.hostId === hostId && latest.cleanup?.operationId === owed.operationId;
		if (await store.removePlacementIf(sandboxId, leftoverHere)) return undefined;
		const cleaned = await store.updatePlacement(sandboxId, (latest) => {
			// Only the debt this deleted: a later one to the same host (a move away again) stays owed.
			if (latest.cleanup?.hostId !== hostId || latest.cleanup.operationId !== owed.operationId) return undefined;
			if (leftoverHere(latest)) return undefined;
			const { cleanup: _done, ...placed } = latest;
			return { ...placed, updatedAt: clock.now() };
		});
		if (cleaned === undefined && (await store.removePlacementIf(sandboxId, leftoverHere))) return undefined;
		return cleaned ?? (await store.getPlacement(sandboxId));
	};

	/**
	 * Removes a sandbox's placement (only while `should` says so), but not an isolate an upgrade left on another host
	 * still to be deleted (`cleanup`): that stays, as the isolate's own record on its host (its `hostId` the cleanup's),
	 * so the host is held (`holds`) and the isolate deleted when it is back, on any gateway, until `cleanUpSource` has
	 * done it. Whether it changed anything.
	 */
	const forgetPlacement = async (
		sandboxId: string,
		should: (placement: PlacementRecord) => boolean,
	): Promise<boolean> => {
		const left = await store.updatePlacement(sandboxId, (latest) => {
			const owed = latest.cleanup;
			if (!should(latest) || owed === undefined || owed.hostId === latest.hostId) return undefined;
			// A lost host's fence (`fenced`) was this host's: what is owed the other is deleted as any leftover is.
			const { upgrade: _upgrade, move: _move, fenced: _fenced, ...rest } = latest;
			return {
				...rest,
				hostId: owed.hostId,
				tier: owed.tier ?? "isolate",
				state: "deleting",
				updatedAt: clock.now(),
			};
		});
		if (left !== undefined) {
			const owedHost = left.hostId;
			cleanupsDue.set(owedHost, new Set([...(cleanupsDue.get(owedHost) ?? []), sandboxId]));
			if (hub.connected(owedHost)) runCleanups(owedHost);
			return true;
		}
		// Never what is left: only `cleanUpSource`, once the isolate is gone, removes that.
		return store.removePlacementIf(sandboxId, (latest) => !isLeftover(latest) && should(latest));
	};

	/**
	 * Deletes what a lost host's fence (`sandboxes.fence`) left on it: for each fenced placement, the compute plane first
	 * records the sandbox as lost (`ComputeHooks.sandboxLost`: done already, unless a loss pass stopped between the fence
	 * and its record), then the host is asked to delete it with `call`, and then the placement goes, all but a copy still
	 * owed another host (`forgetPlacement`). A sandbox the host doesn't have is done. One whose loss the compute plane
	 * defers (a move or upgrade of it under way) is left, fenced and kept, for a later try (its host's heartbeats): the
	 * count of those is answered. Throws once one can't be done, leaving it and the rest fenced: the host isn't used until
	 * they are.
	 */
	const runFences = async (
		hostId: string,
		call: (method: string, params: unknown) => Promise<unknown>,
	): Promise<number> => {
		const pending = await store.fencedOn(hostId);
		const fenced = pending.filter((placement) => placement.fenced !== undefined && placement.hostId === hostId);
		let deferred = 0;
		for (const placement of fenced) {
			// A late copy of a deleted sandbox (`orphan`) is only deleted: its sandbox wasn't lost.
			if (
				placement.orphan !== true &&
				(await compute.link?.sandboxLost?.(hostId, placement.sandboxId, placement.attempt)) === false
			) {
				deferred += 1;
				continue;
			}
			try {
				await call(HostMethods.delete, { sandboxId: placement.sandboxId });
			} catch (error) {
				const converted = kantelErrorFromHost(error);
				if (!(isKantelError(converted) && converted.code === "not_found")) throw converted;
			}
			await forgetPlacement(placement.sandboxId, (latest) => latest.hostId === hostId && latest.fenced !== undefined);
			log(`[hosts] sandbox ${placement.sandboxId} deleted on host ${hostId}, which was lost with it`);
		}
		// The fenced copies of sandboxes made again on other hosts since (`replacesLost`): deleted as these are, first.
		for (const placement of pending) {
			if (placement.cleanup?.hostId !== hostId || placement.cleanup.fenced !== true) continue;
			await cleanUpSource(hostId, placement.sandboxId, call);
			log(
				`[hosts] sandbox ${placement.sandboxId}'s copy deleted on host ${hostId}, lost with it: it runs elsewhere now`,
			);
		}
		return deferred;
	};

	/** Hosts with a fence to finish while connected: tried again on each heartbeat until it is done. */
	const fencesDue = new Set<string>();
	/**
	 * When each connected host's placements were last looked at for a fence (`FENCE_CHECK_MS`): one another replica wrote
	 * as the host connected here, before that replica saw it connected, is found within a minute.
	 */
	const fencesCheckedAt = new Map<string, number>();
	/**
	 * Finishes a connected host's fence: one written as it connected, or that failed after it was. Until it is done, the
	 * host may still run those sandboxes, which the compute plane has lost already, so it is tried on every heartbeat.
	 */
	const fenceConnected = async (hostId: string): Promise<void> => {
		if (!hub.connected(hostId)) return;
		fencesDue.delete(hostId);
		try {
			const deferred = await runFences(hostId, (method, params) => onHost(hostId, method, params as object));
			if (deferred > 0) fencesDue.add(hostId);
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			log(`[hosts] host ${hostId}'s lost sandboxes weren't all deleted (${why}); again on its next heartbeat`);
			fencesDue.add(hostId);
		}
	};

	/** The isolates upgrades left on each host, deleted on its next heartbeat (once it is welcomed). */
	const cleanupsDue = new Map<string, Set<string>>();
	const runCleanups = (hostId: string) => {
		const due = cleanupsDue.get(hostId);
		if (due === undefined) return;
		cleanupsDue.delete(hostId);
		for (const sandboxId of due) report(cleanUpSource(hostId, sandboxId).then(() => undefined));
	};

	/** Whether a placement is still the move `operationId` is under way on: the sandbox on its source, not switched. */
	const movingBy = (placement: PlacementRecord | undefined, operationId: string): placement is PlacementRecord =>
		placement?.tier === "microvm" && placement.move?.operationId === operationId;

	/**
	 * Clears move `operationId` off its placement (`settling` by `token`, where given), as the placement is now: its
	 * host's reports since are kept, and a placement another gateway settled, or a later move's, is left as it is.
	 * Whether it did.
	 */
	const clearMove = async (sandboxId: string, operationId: string, token?: string): Promise<boolean> =>
		(await store.updatePlacement(sandboxId, (latest) => {
			if (!movingBy(latest, operationId)) return undefined;
			if (token !== undefined && latest.move?.settling?.by !== token) return undefined;
			const { move: _done, ...placed } = latest;
			return { ...placed, updatedAt: clock.now() };
		})) !== undefined;

	/**
	 * Rolls back a move that hasn't switched: the target's copy cancelled (`sandbox.import.cancel`: whatever it fetched,
	 * and a sandbox it made or started there, deleted, and never made after by an import still under way), the source's
	 * export deleted (a running sandbox's first copy too), the move cleared off the placement, which never left the
	 * source. A sandbox the move stopped there is left stopped: the compute plane starts it again. Claimed first, as an upgrade's
	 * rollback is (`move.settling`, for `settleLeaseMs`), so only one gateway sends the compensating calls at a time, and
	 * each only while its claim and the move still stand. `done` once rolled back; `unreachable` when a host couldn't be
	 * reached (the claim let go, the move left on the placement to be settled later); `busy` while another gateway has
	 * it; `superseded` when it is no longer this rollback's.
	 */
	const rollBackMove = async (
		sandboxId: string,
		operationId: string,
	): Promise<"done" | "unreachable" | "busy" | "superseded"> => {
		const token = shortId("rbm");
		const claimed = await store.updatePlacement(sandboxId, (latest) => {
			if (!movingBy(latest, operationId) || latest.move === undefined) return undefined;
			const held = latest.move.settling;
			if (held !== undefined && held.until > clock.now()) return undefined;
			return {
				...latest,
				move: {
					...latest.move,
					settling: { by: token, until: clock.now() + settleLeaseMs },
					rollingBack: true,
				},
			};
		});
		if (claimed?.move === undefined) {
			return movingBy(await store.getPlacement(sandboxId), operationId) ? "busy" : "superseded";
		}
		const stillOurs = async () => {
			const read = await store.getPlacement(sandboxId);
			return movingBy(read, operationId) && read.move?.settling?.by === token;
		};
		const letGo = () =>
			store
				.updatePlacement(sandboxId, (latest) => {
					if (!movingBy(latest, operationId) || latest.move?.settling?.by !== token) return undefined;
					const { settling: _gone, ...move } = latest.move;
					return { ...latest, move };
				})
				.catch(() => undefined);
		// A running sandbox's move made a first copy too, as a version of its own.
		const versions = claimed.move.live === true ? [operationId, moveLiveVersion(operationId)] : [operationId];
		for (const [hostId, method] of [
			[claimed.move.target, HostMethods.sandboxImportCancel],
			[claimed.hostId, HostMethods.sandboxExportDelete],
		] as const) {
			if (!(await stillOurs())) return "superseded";
			// A host an operator revoked never connects again: nothing of the move is left there to undo.
			const host = await store.getHost(hostId);
			if (host === undefined || host.revoked) continue;
			for (const version of versions) {
				try {
					await onHost(hostId, method, { sandboxId, version });
				} catch (error) {
					if (!(isKantelError(error) && error.code === "not_found")) {
						await letGo();
						return "unreachable";
					}
				}
			}
		}
		return (await clearMove(sandboxId, operationId, token)) ? "done" : "superseded";
	};

	/** Whether move `operationId` switched the placement (`moved`, kept until another move), its copy deleted or not. */
	const switchedBy = (placement: PlacementRecord | undefined, operationId: string): boolean =>
		placement?.moved !== undefined &&
		placement.moved.operationId === operationId &&
		placement.hostId !== placement.moved.from;

	/** A switched move's sandbox, as its new host has it. */
	const movedTo = async (placement: PlacementRecord): Promise<SandboxPlacement> => {
		const sandbox = await onHost<HostSandbox>(placement.hostId, HostMethods.get, { sandboxId: placement.sandboxId });
		const host = await store.getHost(placement.hostId);
		return {
			sandbox,
			hostId: placement.hostId,
			placement,
			nestedVirtualisation: host?.facts?.nested ?? false,
			...(host?.poolId === undefined ? {} : { poolId: host.poolId }),
		};
	};

	/**
	 * A move's outcome, settled: one switched (`moved`) is done; one not switched is rolled back, however far it got.
	 * Rejects while a host it needs can't be reached, or another gateway is settling it.
	 */
	const settleMoveWith = async (
		sandboxId: string,
		operationId: string,
	): Promise<
		| { readonly state: "done"; readonly moved: SandboxPlacement }
		| { readonly state: "failed"; readonly reason?: string }
	> => {
		const placement = await store.getPlacement(sandboxId);
		if (placement === undefined) return { state: "failed", reason: "The sandbox is gone" };
		if (switchedBy(placement, operationId)) return { state: "done", moved: await movedTo(placement) };
		if (!movingBy(placement, operationId)) return { state: "failed", reason: "The move never began, or was undone" };
		const rolled = await rollBackMove(sandboxId, operationId);
		if (rolled === "unreachable") {
			throw new KantelError("unavailable", "A host the move used can't be reached to roll it back yet");
		}
		if (rolled === "busy") throw new KantelError("unavailable", "The move is being settled by another gateway");
		if (rolled === "superseded") {
			// Not this rollback's to finish: switched meanwhile, or another gateway's. Read again.
			const now = await store.getPlacement(sandboxId);
			if (now !== undefined && switchedBy(now, operationId)) return { state: "done", moved: await movedTo(now) };
			if (movingBy(now, operationId)) {
				throw new KantelError("unavailable", "The move is being settled by another gateway");
			}
		}
		return { state: "failed", reason: "The move didn't finish, and was rolled back" };
	};

	/**
	 * `disk.locate` for a move's export (kind `sandbox`): only to the move's target, while the move is under way with
	 * that version and its source has made it (its map digest kept), from the source, at its mesh address, with a grant
	 * naming the sandbox's account. `not_found` otherwise: a fetch of it is no use.
	 */
	/**
	 * The hosts a microVM placed as `source` may move to, as a move chooses among them: its host (which must move
	 * sandboxes, a running one's too with `live`, be in its pool's mesh with sync on, and be connected), the other hosts
	 * of its pool it may use (`listed`), those of them that can take it (`able`: they move sandboxes, are in the mesh and
	 * of the same architecture), and the request and candidates the scheduler places it with.
	 */
	const moveCandidates = async (
		source: PlacementRecord,
		input: {
			readonly owner?: string;
			readonly hostIds?: readonly string[];
			readonly to?: string;
			readonly gitSigning?: HostGitSigning;
		},
		live: boolean,
	) => {
		const sourceHost = sane(await hostOf(source.hostId));
		const meshed = (host: HostRecord) =>
			host.mesh !== undefined && host.poolId !== undefined && host.mesh.poolId === host.poolId;
		const moves = (host: HostRecord) =>
			host.facts?.features?.includes(HOST_FEATURES.sandboxMove) === true &&
			(!live || host.facts.features.includes(HOST_FEATURES.sandboxMoveRunning));
		if (!moves(sourceHost)) {
			throw new KantelError(
				"not_supported",
				live
					? `The sandbox's host ${sourceHost.name} can't move a running sandbox; stop it first, or upgrade its kantel-host`
					: `The sandbox's host ${sourceHost.name} can't move sandboxes; upgrade its kantel-host`,
			);
		}
		if (!meshed(sourceHost) || !(await (compute.link?.poolSync?.(sourceHost.poolId ?? "") ?? false))) {
			throw new KantelError(
				"not_supported",
				"The sandbox's host isn't in its pool's mesh: turn the pool's sync on to move sandboxes between its hosts",
			);
		}
		if (!(await hub.reached(sourceHost.id))) {
			throw new KantelError("unavailable", `The sandbox's host ${sourceHost.name} isn't connected`);
		}
		const only = input.hostIds === undefined ? undefined : new Set(input.hostIds);
		// Never off its pool (its host's, which it is in), nor onto a host it may not use.
		const listed = (await store.listHosts())
			.map(sane)
			.filter((host) => host.id !== sourceHost.id && (only === undefined || only.has(host.id)))
			.filter((host) => input.to === undefined || host.id === input.to)
			.filter((host) => host.accountId === undefined || host.accountId === input.owner)
			.filter((host) => host.poolId !== undefined && host.poolId === sourceHost.poolId);
		if (input.to !== undefined && listed.length === 0) {
			throw placementError(
				"unavailable",
				"host_unavailable",
				"The host asked for isn't one this sandbox may move to: another host in its pool that it may use",
			);
		}
		// A host that fetches it (`sandboxMove`, in the mesh) and boots its disk: its root image is the same
		// architecture's, and the host gets the image itself (`sandbox.import` refuses one it can't have).
		const able = listed.filter(
			(host) =>
				moves(host) &&
				meshed(host) &&
				host.facts?.arch === sourceHost.facts?.arch &&
				(input.gitSigning === undefined || supportsGitSigning(host)),
		);
		const shape = /^custom-/.test(source.size)
			? { vcpus: source.vcpus, memoryMiB: source.memoryMiB, diskGiB: source.diskGiB }
			: undefined;
		const request = {
			tier: "microvm" as const,
			...(shape === undefined ? { size: source.size } : { shape }),
			...(input.owner === undefined ? {} : { owner: input.owner }),
		};
		const candidateOf = (host: HostRecord): Candidate => {
			const held = reservedOn(host);
			return {
				host,
				connected: hub.connected(host.id),
				reservedMemoryMiB: held.memoryMiB,
				reservedDiskGiB: held.diskGiB,
				heldMemory: held.memory,
				owners: new Set(),
			};
		};
		return { sourceHost, listed, able, request, candidateOf, custom: shape !== undefined };
	};

	/**
	 * What a move of a sandbox with its memory would carry, as its host says (`sandbox.memory`): undefined from a host
	 * that doesn't move memory, which keeps none.
	 */
	const memoryOf = async (sourceHost: HostRecord, sandboxId: string): Promise<HostSandboxMemory | undefined> => {
		if (sourceHost.facts?.features?.includes(HOST_FEATURES.sandboxMoveMemory) !== true) return undefined;
		const told = await onHost<HostSandboxMemory>(sourceHost.id, HostMethods.sandboxMemory, { sandboxId });
		if (typeof told?.memory !== "boolean" || typeof told.bytes !== "number" || !Number.isFinite(told.bytes)) {
			throw new KantelError("unavailable", "The sandbox's host answered what its memory is in a shape it doesn't take");
		}
		return {
			memory: told.memory,
			bytes: Math.max(0, told.bytes),
			...(typeof told.runtime === "string" && told.runtime !== "" ? { runtime: told.runtime } : {}),
			...(typeof told.refused === "string" && told.refused !== "" ? { refused: told.refused } : {}),
		};
	};

	const locateMove = async (hostId: string, params: HostDiskLocateParams): Promise<HostDiskLocateResult> => {
		const missing = () => new KantelError("not_found", "No such move under way to this host");
		const placement = await store.getPlacement(params.objectId);
		const move = placement?.move;
		if (placement === undefined || move === undefined || move.target !== hostId) throw missing();
		// Its export, its memory, or a running sandbox's first copy.
		const digest =
			params.kind === SANDBOX_MEMORY_KIND
				? params.version === move.operationId
					? move.memoryDigest
					: undefined
				: params.version === move.operationId
					? move.mapDigest
					: move.live === true && params.version === moveLiveVersion(move.operationId)
						? move.liveDigest
						: undefined;
		if (digest === undefined) throw missing();
		return grantMove(placement, move.target, digest, params.version, params.kind === SANDBOX_MEMORY_KIND);
	};

	/**
	 * Where a version of a move's export (its own, or a running sandbox's first copy) is for its target: its source, at
	 * its mesh address, with a grant naming the target.
	 */
	const grantMove = async (
		placement: PlacementRecord,
		target: string,
		mapDigest: string,
		version: string,
		memory = false,
	): Promise<HostDiskLocateResult & { readonly grant: string }> => {
		const source = await store.getHost(placement.hostId);
		const address = source?.mesh?.address;
		if (address === undefined) {
			throw new KantelError("unavailable", "The sandbox's host has no address in its pool's mesh");
		}
		if (compute.link?.grantFetch === undefined) {
			throw new KantelError("not_supported", "The compute plane signs no fetch grants here");
		}
		if (placement.owner === undefined) throw new KantelError("invalid", "The sandbox has no account");
		const grant = await compute.link.grantFetch({
			kind: memory ? SANDBOX_MEMORY_KIND : "sandbox",
			objectId: placement.sandboxId,
			version,
			accountId: placement.owner,
			from: [placement.hostId],
			to: target,
		});
		return { mapDigest, holders: [{ hostId: placement.hostId, address }], grant };
	};

	/**
	 * The machine a template build boots on `host`: what the host would make for a create of the vCPUs and memory asked
	 * for (`shapeOn`: one of its named sizes, or a custom shape where it makes them), disk and all, so a sandbox of that
	 * shape restored from the build is the machine a fresh boot of it would be. `not_supported` where it can make neither.
	 */
	const buildShape = (host: HostRecord, input: TemplateBuildInput): HostSize => {
		const shaped = shapeOn(host, { tier: "microvm", shape: { vcpus: input.vcpus, memoryMiB: input.memoryMiB } });
		if (shaped === undefined) {
			throw new KantelError(
				"not_supported",
				`The host ${host.name} can't make a microVM of ${input.vcpus} vCPUs and ${input.memoryMiB} MiB to build the template in`,
			);
		}
		return shaped.size;
	};

	/**
	 * Admits a template build to `host` as placement admits a sandbox: refused (`exhausted`) unless the memory and disk
	 * its last report left free, less what this replica placed and is building there unreported, fit its machine.
	 * Admitted, it holds them (`building`) until a report names the build or the caller lets the hold go, when the call
	 * has ended. The host admits it again, and alone for certain (`build`).
	 */
	const admitBuild = (
		host: HostRecord,
		snapshotId: string,
		shape: { readonly memoryMiB: number; readonly diskGiB: number },
	) => {
		if (!hub.connected(host.id)) {
			throw placementError("unavailable", "host_unavailable", `The host ${host.name} isn't connected`);
		}
		if (host.draining) throw placementError("unavailable", "host_unavailable", `The host ${host.name} is draining`);
		const capacity = host.capacity;
		const held = reservedOn(host);
		if (
			capacity === undefined ||
			!buildFitsOn(capacity, held.memory, shape.memoryMiB) ||
			capacity.freeDiskGiB - held.diskGiB < shape.diskGiB
		) {
			throw placementError(
				"exhausted",
				"insufficient_capacity",
				`The host ${host.name} has no room to build the template now`,
			);
		}
		const hold = { memoryMiB: shape.memoryMiB, diskGiB: shape.diskGiB };
		const holds = building.get(host.id) ?? new Map();
		holds.set(snapshotId, hold);
		building.set(host.id, holds);
		return () => {
			const current = building.get(host.id);
			if (current?.get(snapshotId) === hold) current.delete(snapshotId);
			if (current?.size === 0) building.delete(host.id);
		};
	};

	return {
		hub,
		async stickyDelete(hostId, diskId, version) {
			// Routed as any call to a host: on this replica's connection or another's.
			await onHost(hostId, HostMethods.stickyDelete, { diskId, ...(version === undefined ? {} : { version }) });
		},
		async objectFetch(hostId, kind, objectId, version) {
			const host = await store.getHost(hostId);
			const capacity = storedCapacity(host?.capacity);
			const held =
				capacity?.holdings?.[kind]?.some(
					(each) => each.objectId === objectId && each.versions.some((stored) => stored.version === version),
				) === true;
			const fetch = capacity?.fetches?.find(
				(each) => each.kind === kind && each.objectId === objectId && each.version === version,
			);
			return {
				...(capacity === undefined || host?.capacityAt === undefined ? {} : { at: host.capacityAt }),
				held,
				...(fetch === undefined ? {} : { fetch }),
			};
		},
		async diskFetch(hostId, params) {
			// Routed as any call to a host: on this replica's connection or another's.
			await onHost(hostId, HostMethods.diskFetch, params);
			return clock.now();
		},
		async stickyReports() {
			// Only hosts connected here: one away (or on another replica) is left to whoever holds it now.
			const reports: HostStickyReport[] = [];
			for (const host of await store.listHosts()) {
				if (host.revoked || host.capacityAt === undefined || !hub.connected(host.id)) continue;
				const capacity = storedCapacity(host.capacity);
				if (capacity === undefined) continue;
				reports.push({
					hostId: host.id,
					at: host.capacityAt,
					...(capacity.stickyDisks === undefined ? {} : { stickyDisks: capacity.stickyDisks }),
				});
			}
			return reports;
		},
		async createJoinToken(input) {
			const minutes = input.expiresInMinutes ?? 60;
			if (!Number.isInteger(minutes) || minutes < 5 || minutes > 10_080) {
				throw new KantelError("invalid", "expiresInMinutes is between 5 and 10080");
			}
			if (input.name !== undefined && (typeof input.name !== "string" || input.name.length > 100)) {
				throw new KantelError("invalid", "A host's name is at most 100 characters");
			}
			const token = secret(JOIN_TOKEN_PREFIX);
			const now = clock.now();
			const record = {
				id: shortId("hjt"),
				hash: await hashSecret(token),
				...(input.name === undefined ? {} : { name: input.name }),
				labels: labelsOf(input.labels),
				createdAt: now,
				expiresAt: now + minutes * 60_000,
			};
			await store.insertJoinToken(record);
			const url = options.publicUrl.replace(/\/+$/, "");
			const command = (options.joinCommand ?? DEFAULT_JOIN_COMMAND)
				.replaceAll("{url}", url)
				.replaceAll("{token}", token);
			return { id: record.id, token, command, expiresAt: record.expiresAt };
		},
		useJoinTokens(tokens) {
			joinTokens = tokens;
		},
		useCompute(link) {
			compute.link = link;
		},
		async recordSharedUsage(hostId, usage) {
			if (compute.link?.recordUsage === undefined) return;
			const parsed = parseHostUsage(usage);
			if (!parsed.ok) throw new KantelError("invalid", `The usage tick isn't valid: ${parsed.reason}`);
			await compute.link.recordUsage(hostId, parsed.value, { shared: true });
		},
		async register(input) {
			if (typeof input.token !== "string" || !input.token.startsWith(JOIN_TOKEN_PREFIX)) {
				throw new KantelError("forbidden", "That isn't a host join token");
			}
			const reported = input.facts === undefined ? undefined : parseHostFacts(input.facts);
			if (reported?.ok === false) throw new KantelError("invalid", `facts aren't valid: ${reported.reason}`);
			const facts = reported?.value;
			const hostId = shortId("host");
			const now = clock.now();
			const token = await joinTokens.spendJoinToken(await hashSecret(input.token), hostId, now);
			if (token === undefined) throw new KantelError("forbidden", "The join token is unknown, used or expired");
			const credential = secret(HOST_CREDENTIAL_PREFIX);
			const name =
				token.name ?? (typeof input.name === "string" && input.name.length > 0 ? input.name.slice(0, 100) : hostId);
			await store.insertHost({
				id: hostId,
				name,
				labels: { ...labelsOf(input.labels), ...token.labels },
				credentialHash: await hashSecret(credential),
				revoked: false,
				draining: false,
				...(token.accountId === undefined ? {} : { accountId: token.accountId }),
				...(token.poolId === undefined ? {} : { poolId: token.poolId }),
				joinedAt: now,
				...(facts === undefined ? {} : { facts }),
			});
			if (
				token.accountId !== undefined &&
				joinTokens.accountOpen !== undefined &&
				!(await joinTokens.accountOpen(token.accountId))
			) {
				await store.updateHost(hostId, (host) => ({ ...host, revoked: true }));
				throw new KantelError("forbidden", "The account this token joins is being deleted");
			}
			const into = token.accountId === undefined ? "" : ` into account ${token.accountId}`;
			log(`[hosts] host ${hostId} (${name}) joined with token ${token.id}${into}`);
			return { hostId, credential };
		},
		async bundle(hostId, sandboxId, digest) {
			if (compute.link?.bundle === undefined) throw new KantelError("unavailable", "This gateway keeps no bundles");
			return compute.link.bundle(hostId, sandboxId, digest);
		},
		async authenticate(credential) {
			if (!credential.startsWith(HOST_CREDENTIAL_PREFIX)) return undefined;
			const host = await store.hostByCredential(await hashSecret(credential));
			return host === undefined || host.revoked ? undefined : host;
		},
		async list(listOptions) {
			const allocations = listOptions?.allocations !== false;
			return Promise.all((await store.listHosts()).map((host) => view(host, allocations)));
		},
		async get(hostId) {
			return view(await hostOf(hostId));
		},
		async update(hostId, change) {
			const host = await hostOf(hostId);
			if (host.revoked) throw new KantelError("conflict", "The host is revoked");
			if (
				change.name !== undefined &&
				(typeof change.name !== "string" || change.name.length < 1 || change.name.length > 100)
			) {
				throw new KantelError("invalid", "A host's name is 1 to 100 characters");
			}
			if (change.poolId !== undefined && (typeof change.poolId !== "string" || change.poolId.length === 0)) {
				throw new KantelError("invalid", "A pool's ID is a non-empty string");
			}
			const labels = change.labels === undefined ? undefined : labelsOf(change.labels);
			// On the host as stored now, so a report that lands meanwhile neither undoes this nor is undone by it.
			const next = await store.updateHost(hostId, (latest) => {
				// A drain or undrain ordered before the latest one taken is passed over (its other changes stand).
				const ordered =
					change.draining !== undefined &&
					(change.drainEpoch === undefined || change.drainEpoch > (latest.drainEpoch ?? 0));
				const { drainedAt: keptDrainedAt, ...rest } = latest;
				const nextDraining = ordered ? change.draining === true : latest.draining;
				const nextDrainedAt = nextDraining ? (ordered && !latest.draining ? clock.now() : keptDrainedAt) : undefined;
				return {
					...rest,
					...(change.name === undefined ? {} : { name: change.name }),
					...(labels === undefined ? {} : { labels }),
					...(ordered ? { draining: change.draining === true } : {}),
					...(nextDrainedAt === undefined ? {} : { drainedAt: nextDrainedAt }),
					...(ordered && change.drainEpoch !== undefined ? { drainEpoch: change.drainEpoch } : {}),
					...(change.poolId === undefined ? {} : { poolId: change.poolId }),
				};
			});
			if (next === undefined) throw new KantelError("not_found", "No such host");
			if (next.revoked) throw new KantelError("conflict", "The host is revoked");
			const redrained = next.draining !== host.draining;
			// Moved to another pool: it leaves the old pool's mesh at once and joins the new one's, with an address there
			// given before the new pool's hosts are told of it, and its own welcome says where it is now.
			const moved = next.poolId !== host.poolId;
			const settled = moved ? await withMeshAddress(next) : next;
			if (redrained || (moved && runsMesh(settled))) rewelcome(settled);
			if (moved && runsMesh(host)) {
				await tellMesh(remeshPool(host.poolId, hostId));
				await tellMesh(remeshPool(settled.poolId, hostId));
			}
			return view(settled);
		},
		async updateAgent(hostId) {
			const host = await hostOf(hostId);
			if (host.revoked) throw new KantelError("conflict", "The host is revoked");
			if (!(await hub.reached(hostId))) {
				throw new KantelError("unavailable", `${host.name} isn't connected: it can be updated once it's back`);
			}
			const wanted = target(await options.releases?.latest());
			if (wanted === undefined) {
				throw options.releases === undefined
					? new KantelError("not_supported", "This control plane names no kantel-host version for hosts to run")
					: new KantelError("unavailable", "Kantel couldn't read the latest kantel-host release. Try again later");
			}
			const version = storedFacts(host.facts)?.version;
			if (!needsUpdate(version, wanted.version, wanted.pinned)) {
				throw new KantelError("conflict", `${host.name} already runs kantel-host ${version ?? wanted.version}`);
			}
			const to = plainVersion(wanted.version);
			try {
				// The host answers once it has the binary in place: a download of tens of MB, so longer than a call's wait.
				await hub.call(
					hostId,
					HostMethods.hostUpdate,
					{ version: to, url: options.updateUrl ?? DEFAULT_HOST_UPDATE_URL },
					{ timeoutMs: UPDATE_TIMEOUT_MS },
				);
			} catch (error) {
				const converted = kantelErrorFromHost(error);
				// Sent and never answered (it timed out, or its link dropped): the host may still finish the download and
				// restart, so it's taken to be updating rather than refused, and the caller's record of it lapses if it doesn't.
				if (!unanswered(converted)) throw converted;
				log(`[hosts] ${host.name} (${hostId}) didn't answer its update to ${to}; it may still be updating`);
				return { version: to };
			}
			log(`[hosts] ${host.name} (${hostId}) is updating kantel-host from ${version ?? "unknown"} to ${to}`);
			return { version: to };
		},
		async checkForUpdates() {
			const check = options.releases?.check;
			// The operator's version is the one hosts run: the latest release isn't what they're compared with.
			if (check === undefined || options.desiredVersion !== undefined) {
				throw new KantelError("not_supported", "This control plane doesn't read Kantel's latest kantel-host release");
			}
			try {
				const found = await check.call(options.releases);
				if (found.checked) log(`[hosts] checked the latest kantel-host: ${found.latestVersion ?? "none"}`);
				return found;
			} catch (error) {
				throw new KantelError("unavailable", error instanceof Error ? error.message : String(error));
			}
		},
		async holds(hostId) {
			// In one read (`occupying`): an upgrade's handover moves its placement from one host to the other and records
			// the isolate to delete in one write, which one read sees before or after, on either host.
			return (await store.occupying(hostId)).length > 0;
		},
		async revoke(hostId) {
			const host = await hostOf(hostId);
			const next = { ...host, revoked: true };
			await store.putHost(next);
			hub.disconnect(hostId, HOST_CLOSE_REVOKED, "The host's credential was revoked");
			// Out of its pool's mesh at once: its peers are sent their list without it.
			if (runsMesh(host)) await tellMesh(remeshPool(host.poolId, hostId));
			return view(next);
		},
		async grantKeysChanged() {
			// Every host, as `poolChanged` asks each: the hub finds the replica holding it, and reads its welcome afresh there.
			grantKeysRead = undefined;
			for (const host of await store.listHosts()) {
				if (!host.revoked) rewelcome(host);
			}
		},
		async poolChanged(poolId) {
			if (compute.link?.poolSync === undefined) return;
			for (const member of await store.listHosts()) {
				if (member.poolId !== poolId || !runsMesh(member)) continue;
				// Its peers (none with sync off), then its welcome, which brings its mesh up with them or takes it down. Asked
				// of the hub whether or not it looks connected here, as `remeshPool` does.
				hub.remesh(member.id);
				rewelcome(member);
			}
		},
		sandboxes: {
			async choose(input) {
				return (await placeAmong(input, await store.listHosts())).chosen.host.id;
			},
			async create(input) {
				const sandboxId = input.sandboxId ?? shortId("sbx");
				if (!SANDBOX_ID.test(sandboxId)) throw new KantelError("invalid", "Not a valid sandbox ID");
				// Two reads that don't depend on each other: one round trip.
				const [existing, listed] = await Promise.all([store.getPlacement(sandboxId), store.listHosts()]);
				// Made again after its host was lost: over that host's fence, owing it the fenced copy's removal.
				const replacing = input.replacesLost;
				const owed = replacing === undefined ? undefined : lostCopyOf(existing, replacing.hostId);
				if (replacing === undefined) refuseTaken(existing);
				// Never on the lost host itself.
				const candidates = replacing === undefined ? listed : listed.filter((host) => host.id !== replacing.hostId);
				const sticky = (input.stickyDisks?.length ?? 0) > 0;
				const placed = async () => {
					const { tier, shape, chosen, template } = await placeAmong(input, candidates);
					const now = clock.now();
					const placement: PlacementRecord = {
						sandboxId,
						hostId: chosen.host.id,
						tier,
						size: chosen.size.name,
						...(input.owner === undefined ? {} : { owner: input.owner }),
						vcpus: chosen.size.vcpus,
						memoryMiB: chosen.size.memoryMiB,
						diskGiB: chosen.size.diskGiB,
						state: "starting",
						createdAt: now,
						updatedAt: now,
						...(input.attempt === undefined ? {} : { attempt: input.attempt }),
						...(template?.snapshot === undefined ? {} : { templateSnapshotId: template.snapshot }),
						...(template?.snapshot !== undefined && input.templateSnapshotImages?.[chosen.host.id] !== undefined
							? { templateImage: input.templateSnapshotImages[chosen.host.id] }
							: {}),
						...(input.template?.snapshot !== undefined && template?.snapshot === undefined
							? { templateBootedFresh: true as const }
							: {}),
						...(owed === undefined ? {} : { cleanup: owed }),
					};
					// Only while its host still takes sandboxes in its pool, and, under its pool's vCPU cap, still has the vCPUs: a
					// drain or move since the hosts were read refuses it, and so do creates at once that took the last vCPUs.
					const admitted = await admit(placement, input.poolId, chosen.host.name, chosen.maxVcpus);
					return { tier, shape, chosen, template, placement, admitted };
				};
				// A create another took the vCPUs from places again, on what is booked now: another host, or none.
				let attempt: Awaited<ReturnType<typeof placed>> | undefined;
				let waited = false;
				for (let tries = 1; attempt === undefined; tries++) {
					try {
						attempt = await placed();
					} catch (error) {
						if (error instanceof Object && vcpusTakenErrors.has(error) && tries < VCPU_PLACE_ATTEMPTS) continue;
						// Refused with a host it may use just dropped, which may be the one with room: placed again once one is back.
						if (waited || !isKantelError(error, "exhausted")) throw error;
						waited = true;
						const away = candidates.filter(
							(host) =>
								(input.hostIds === undefined || input.hostIds.includes(host.id)) &&
								!hub.connected(host.id) &&
								hub.expected(host.id, host),
						);
						const back = away.map(async (host) => {
							if (!(await hub.reached(host.id))) throw error;
						});
						await Promise.any(back).catch(() => {
							throw error;
						});
					}
				}
				const { tier, shape, chosen, template, placement, admitted } = attempt;
				if (owed?.fenced === true) {
					if (hub.connected(owed.hostId)) report(fenceConnected(owed.hostId));
					else fencesDue.add(owed.hostId);
				}
				reserve(chosen.host.id, chosen.size.memoryMiB, chosen.size.diskGiB);
				const mounts = mountHandoff(chosen.host.facts?.features, input.mounts);
				try {
					const sandbox = await onHost<HostSandbox>(
						chosen.host.id,
						HostMethods.create,
						{
							sandboxId,
							tier,
							// A custom shape goes as its numbers (the host names it); a named size by its name.
							size: tier === "isolate" || chosen.custom ? "" : chosen.size.name,
							...(chosen.custom
								? { vcpus: chosen.size.vcpus, memoryMiB: chosen.size.memoryMiB, diskGiB: chosen.size.diskGiB }
								: {}),
							// What an isolate asked for, recorded by a host that knows of it.
							...(tier === "isolate" && shape !== undefined && makesCustomShapes(chosen.host)
								? { memoryMiB: shape.memoryMiB }
								: {}),
							...(input.from === undefined ? {} : { from: input.from }),
							// Its template boots as the size or custom shape placed, restoring its snapshot only if built as that.
							...(template === undefined ? {} : { template }),
							...(input.owner === undefined ? {} : { owner: input.owner }),
							...(input.env === undefined ? {} : { env: input.env }),
							...(input.sshAuthorizedKeys === undefined ? {} : { sshAuthorizedKeys: input.sshAuthorizedKeys }),
							...(input.egress === undefined ? {} : { egress: input.egress }),
							...(input.gitSigning === undefined || tier !== "microvm" ? {} : { gitSigning: input.gitSigning }),
							...(input.signingVersion === undefined || tier !== "microvm"
								? {}
								: { signingVersion: input.signingVersion }),
							...mountsParam(mounts),
							...(sticky ? { stickyDisks: input.stickyDisks } : {}),
						},
						// From a template, as long as a build: a fresh boot pulls its base image and runs its setup. From a sandbox's
						// snapshot, as long as its disk takes to copy.
						{
							...(template !== undefined
								? { timeoutMs: TEMPLATE_BUILD_TIMEOUT_MS }
								: input.from !== undefined
									? { timeoutMs: DISK_COPY_TIMEOUT_MS }
									: {}),
							onAskAgain: () => stillStarting(placement),
						},
						chosen.host,
					);
					const settled = await settleAdmitted(placement, sandbox, chosen.host, replacing !== undefined);
					const statuses = mounts.status(sandbox);
					return {
						sandbox,
						hostId: chosen.host.id,
						placement: settled,
						nestedVirtualisation: chosen.host.facts?.nested ?? false,
						...(statuses === undefined ? {} : { mounts: statuses }),
						...admitted,
					};
				} catch (error) {
					if (lateErrors.has(error as object)) throw error;
					// What a lost host's fence held is put back: its copy's removal is still owed.
					if (replacing !== undefined && !unanswered(error)) {
						await putBackLost(placement, existing);
						throw error;
					}
					throw await unplace(placement, chosen.host, error);
				}
			},
			async fork(sandboxId, input = {}) {
				const source = await placementOf(sandboxId);
				const newId = input.newId ?? shortId("sbx");
				if (!SANDBOX_ID.test(newId)) throw new KantelError("invalid", "Not a valid sandbox ID");
				refuseTaken(await store.getPlacement(newId));
				const now = clock.now();
				// Its own placement: no attempt of its source's carries over.
				const { attempt: _sourceAttempt, ...sourced } = source;
				const placement: PlacementRecord = {
					...sourced,
					sandboxId: newId,
					state: "starting",
					createdAt: now,
					updatedAt: now,
				};
				// Admitted as a create is, on its source's host: refused while that host drains, or once it is in another pool.
				const admitted = await admit(placement, input.poolId, source.hostId);
				try {
					// The host is read only for a fork with mounts, to know which it can do.
					const features =
						(input.mounts?.length ?? 0) === 0
							? undefined
							: storedFacts((await store.getHost(source.hostId))?.facts)?.features;
					const mounts = mountHandoff(features, input.mounts);
					const sandbox = await onHost<HostSandbox>(
						source.hostId,
						HostMethods.fork,
						{
							sandboxId,
							newId,
							snapshotId: shortId("snap"),
							...(input.egress === undefined ? {} : { egress: input.egress }),
							...(source.tier !== "microvm"
								? {}
								: {
										...(input.gitSigning === undefined ? {} : { gitSigning: input.gitSigning }),
										...(input.clearGitSigning === true ? { clearGitSigning: true } : {}),
										...(input.signingVersion === undefined ? {} : { signingVersion: input.signingVersion }),
									}),
							...(input.env === undefined ? {} : { env: input.env }),
							...mountsParam(mounts),
						},
						{ timeoutMs: DISK_COPY_TIMEOUT_MS, onAskAgain: () => stillStarting(placement) },
					);
					const statuses = mounts.status(sandbox);
					return {
						sandbox,
						hostId: source.hostId,
						placement: await settleAdmitted(placement, sandbox, undefined, false),
						...(statuses === undefined ? {} : { mounts: statuses }),
						...admitted,
					};
				} catch (error) {
					if (lateErrors.has(error as object)) throw error;
					throw await unplace(placement, await store.getHost(source.hostId), error);
				}
			},
			async upgrade(sandboxId, input) {
				const { operationId } = input;
				const source = await placementOf(sandboxId);
				if (source.tier !== "isolate") throw new KantelError("conflict", "The sandbox is a microVM already");
				if (source.upgrade !== undefined && source.upgrade.operationId !== operationId) {
					throw new KantelError("conflict", "Another upgrade of the sandbox is under way");
				}
				const shape = input.shape === undefined ? undefined : shapeIn(input.shape, "microvm");
				const only = input.hostIds === undefined ? undefined : new Set(input.hostIds);
				if (input.from !== undefined && only?.size !== 1) {
					throw new KantelError("invalid", "A microVM made from a snapshot goes on the snapshot's host");
				}
				const listed = (await store.listHosts())
					.map(sane)
					.filter((host) => only === undefined || only.has(host.id))
					.filter((host) => host.accountId === undefined || host.accountId === input.owner)
					.filter((host) => !needsEgressPolicy(input.egress) || enforcesPolicy(host))
					.filter((host) => input.gitSigning === undefined || supportsGitSigning(host));
				const request = {
					tier: "microvm" as const,
					...(input.size === undefined ? {} : { size: input.size }),
					...(shape === undefined ? {} : { shape }),
					...(input.owner === undefined ? {} : { owner: input.owner }),
					...(input.labels === undefined ? {} : { labels: input.labels }),
				};
				const candidateOf = (host: HostRecord): Candidate => {
					const held = reservedOn(host);
					return {
						host,
						connected: hub.connected(host.id),
						reservedMemoryMiB: held.memoryMiB,
						reservedDiskGiB: held.diskGiB,
						heldMemory: held.memory,
						owners: new Set(),
					};
				};
				/** A create's params for the microVM, as `create` sends them for the size or shape placed. */
				const paramsFor = (chosen: { readonly size: HostSize; readonly custom: boolean }) => ({
					sandboxId,
					tier: "microvm",
					size: chosen.custom ? "" : chosen.size.name,
					...(chosen.custom
						? { vcpus: chosen.size.vcpus, memoryMiB: chosen.size.memoryMiB, diskGiB: chosen.size.diskGiB }
						: {}),
					...(input.from === undefined ? {} : { from: input.from }),
					// Its files go in only through a guest agent that extracts into a real directory alone: the snapshot's own agent
					// (its image's, or the one its memory held) may predate that, and is refused before anything is written.
					...(input.from === undefined ? {} : { guestFeatures: [GUEST_FEATURES.extractRealTarget] }),
					...(input.owner === undefined ? {} : { owner: input.owner }),
					...(input.env === undefined ? {} : { env: input.env }),
					...(input.egress === undefined ? {} : { egress: input.egress }),
					...(input.gitSigning === undefined ? {} : { gitSigning: input.gitSigning }),
					...(input.signingVersion === undefined ? {} : { signingVersion: input.signingVersion }),
				});
				/**
				 * The upgrade, kept on the isolate's placement before anything is sent: where its microVM may be, so one whose
				 * gateway or answer is lost is settled (`settleUpgrade`) rather than guessed.
				 */
				const intend = async (target: HostRecord, size: HostSize, phase: "host" | "copy") => {
					// Only on the isolate it was read as, with no other upgrade on it: never over a newer placement, and never on
					// one a lost host's fence holds (`sandboxes.fence`), whose loss the upgrade would otherwise hold up.
					const written = await store.updatePlacement(sandboxId, (latest) =>
						latest.tier === "isolate" &&
						latest.hostId === source.hostId &&
						latest.fenced === undefined &&
						(latest.upgrade === undefined || latest.upgrade.operationId === operationId)
							? { ...latest, upgrade: { operationId, target: target.id, phase, size }, updatedAt: clock.now() }
							: undefined,
					);
					if (written === undefined) throw new KantelError("conflict", "Another upgrade of the sandbox is under way");
				};
				// Its own host, where it makes microVMs from its isolates: the files go from its blob store into the microVM
				// there, never through Kantel.
				const own = listed.find(
					(host) => host.id === source.hostId && host.facts?.features?.includes(HOST_FEATURES.isolateUpgrade) === true,
				);
				// From a snapshot on the isolate's own host, only that host can make the microVM: one from before it takes a
				// snapshot in an upgrade can't.
				const pinnedHere = input.from !== undefined && only?.has(source.hostId) === true;
				if (pinnedHere && own?.facts?.features?.includes(HOST_FEATURES.isolateUpgradeFrom) !== true) {
					throw placementError(
						"not_supported",
						"host_unavailable",
						"The isolate's host, where the snapshot is, can't make a microVM from a snapshot in an upgrade; upgrade its kantel-host",
					);
				}
				const here = own === undefined ? undefined : place(request, [candidateOf(own)]);
				if (own !== undefined && here !== undefined && !isRefusal(here)) {
					await intend(own, here.size, "host");
					reserve(own.id, here.size.memoryMiB, here.size.diskGiB);
					let made: HostSandbox | undefined;
					try {
						made = await onHost<HostSandbox>(
							own.id,
							HostMethods.upgrade,
							{ ...paramsFor(here), operationId },
							{ timeoutMs: upgradeTimeoutMs },
							own,
						);
					} catch (error) {
						if (unanswered(error)) {
							// Its host may have done it, whatever became of the answer: asked, never guessed.
							const outcome = await settleWith(sandboxId, operationId).catch(() => undefined);
							if (outcome === undefined) {
								throw upgradeOutcomeUnknown(
									`Host ${own.name} didn't answer the upgrade (${error instanceof Error ? error.message : String(error)}), and can't be asked yet what it did`,
								);
							}
							if (outcome.state === "done") return outcome.upgraded;
							throw new KantelError(
								"unavailable",
								`The upgrade didn't happen: ${outcome.reason ?? "its host rolled it back"}`,
							);
						}
						// The host refused it, and rolled back what it did: the isolate is as it was, placed as it was (as it is now,
						// and only while this upgrade is on it).
						await clearUpgrade(sandboxId, operationId);
						// No room there after all: another host, as when it had none to begin with. Any other failure stands, as does
						// any from a snapshot only this host holds.
						if (!isKantelError(error) || (error.code !== "exhausted" && error.code !== "not_supported")) throw error;
						if (pinnedHere) throw error;
						log(`[hosts] host ${own.id} couldn't upgrade ${sandboxId} itself (${error.message}); moving it`);
					}
					if (made !== undefined) {
						// Its host has replaced the isolate: only recording that is left. A failure here is no refusal, and the
						// placement keeps the upgrade (or has the microVM, if the write landed), so it is settled by its ID.
						try {
							return await commitOnHost(sandboxId, own, here.size, made);
						} catch (error) {
							throw upgradeOutcomeUnknown(
								`Host ${own.name} made the microVM, but it couldn't be recorded yet (${error instanceof Error ? error.message : String(error)})`,
							);
						}
					}
				}
				// Another host makes the microVM, under the same ID while the isolate, held still on its own host
				// (`sandbox.upgrade.freeze`: what was under way ended, nothing written after), stays the placement until the
				// files are in; then the placement moves, and the isolate's removal is owed its host until it is done.
				const others = listed.filter(
					(host) => host.id !== source.hostId && host.facts?.features?.includes(HOST_FEATURES.filesExtract) === true,
				);
				// From a snapshot, only a host that asks the snapshot's guest agent what it can do before the files go in
				// (`guestFeatures`): one from before it would ignore that and `realTarget` both.
				const able =
					input.from === undefined
						? others
						: others.filter((host) => host.facts?.features?.includes(HOST_FEATURES.guestFeatures) === true);
				const chosen = place(request, able.map(candidateOf));
				if (isRefusal(chosen) && able.length < others.length && !isRefusal(place(request, others.map(candidateOf)))) {
					throw placementError(
						"not_supported",
						"host_unavailable",
						"The snapshot's host can't check its guest agent before an upgrade's files go in; upgrade its kantel-host",
					);
				}
				if (isRefusal(chosen) && pinnedHere) {
					throw placementError(
						"exhausted",
						"host_unavailable",
						"The isolate's host, where the snapshot is, has no room for the microVM",
					);
				}
				if (isRefusal(chosen)) {
					// From a snapshot it goes only on the snapshot's host, as a create from it does: that host not being up is why.
					throw placementError(
						"exhausted",
						input.from !== undefined && chosen.code === "no_host" ? "host_unavailable" : chosen.code,
						able.length === 0 && input.from === undefined
							? "No host can make a microVM from this isolate: its own host doesn't run microVMs, and no other that may take it does"
							: chosen.reason,
					);
				}
				const sourceHost = sane((await store.getHost(source.hostId)) ?? ({ id: source.hostId } as HostRecord));
				if (sourceHost.facts?.features?.includes(HOST_FEATURES.isolateFreeze) !== true) {
					throw new KantelError(
						"not_supported",
						"The isolate's host can't hold it still for its files to move to another host; upgrade its kantel-host",
					);
				}
				const target = chosen.host;
				// Before the create is sent: a microVM may be there from then on, whatever becomes of its answer.
				await intend(target, chosen.size, "copy");
				// Kept before the host is read again, as a create's placement is kept only on a host taking sandboxes: a drain
				// written before this read refuses it (and its intent goes, nothing sent yet), and one written after finds the
				// intent, so a move of the drained host waits for it (`holds`).
				// (A retry of the same upgrade keeps the intent it may have acted on: its target is counted already.)
				const taking = source.upgrade === undefined ? await store.getHost(target.id) : target;
				if (!admits(taking, input.poolId)) {
					await store.updatePlacement(sandboxId, (latest) => {
						if (latest.upgrade?.operationId !== operationId || latest.upgrade.target !== target.id) return undefined;
						const { upgrade: _intent, ...rest } = latest;
						return rest;
					});
					throw placementError(
						"unavailable",
						"host_unavailable",
						`The host ${target.name} is draining, or was moved to another pool`,
					);
				}
				reserve(target.id, chosen.size.memoryMiB, chosen.size.diskGiB);
				/** Rolls the copy back: only before the placement is the microVM's, while the isolate is still there. */
				const rollBack = async (error: unknown): Promise<never> => {
					// Anything that stops the rollback short of done (its claim or a check of it failing in the store, as much as
					// a host not answering) leaves the outcome unknown, for the settle to finish: never a failure, which compute
					// would take as the isolate put back.
					const rolled = await rollBackCopy(sandboxId, source.hostId, target.id, operationId).catch(
						() => "unreachable" as const,
					);
					if (rolled === "done") throw error;
					throw upgradeOutcomeUnknown(
						rolled === "unreachable"
							? `The upgrade failed (${error instanceof Error ? error.message : String(error)}) and couldn't be rolled back yet: a host didn't answer`
							: `The upgrade failed (${error instanceof Error ? error.message : String(error)}), and another gateway is settling it`,
					);
				};
				let sandbox: HostSandbox;
				let moved: { readonly files: number; readonly bytes: number };
				try {
					await onHost(
						source.hostId,
						HostMethods.upgradeFreeze,
						{ sandboxId, operationId },
						{ timeoutMs: FREEZE_TIMEOUT_MS },
					);
					// Listed before the microVM is made: too much to move is refused without one.
					const listing = await listWorkspace(sandboxId, source.hostId);
					// From a snapshot, as long as its disk takes to copy, as a create from it.
					sandbox = await onHost<HostSandbox>(
						target.id,
						HostMethods.create,
						paramsFor(chosen),
						input.from === undefined ? undefined : { timeoutMs: DISK_COPY_TIMEOUT_MS },
						target,
					);
					moved = await moveFiles(sandboxId, listing, source.hostId, target.id);
					const linked = await onHost<HostExecResult>(target.id, HostMethods.exec, {
						sandboxId,
						argv: ["sh", "-c", UPGRADE_LINK],
						user: "root",
						timeoutMs: 30_000,
					});
					if (linked.exitCode !== 0) {
						throw new KantelError(
							"unavailable",
							`/workspace couldn't be linked in the microVM: ${linked.stderr.trim()}`,
						);
					}
				} catch (error) {
					return rollBack(error);
				}
				// The microVM is the sandbox now, owing its isolate's host the isolate's removal. A write that fails may still
				// have landed: read back, the placement says which, and only one that never moved is rolled back.
				let placement: PlacementRecord;
				try {
					placement = await settle(
						{
							...placementOn(sandboxId, target, chosen.size, source, input.owner),
							cleanup: { hostId: source.hostId, operationId },
						},
						sandbox,
						target,
					);
				} catch (error) {
					const read = await store.getPlacement(sandboxId).catch(() => undefined);
					if (read?.tier === "microvm" && read.hostId === target.id) placement = read;
					else if (read?.tier === "isolate" && read.upgrade?.operationId === operationId) return rollBack(error);
					else {
						throw upgradeOutcomeUnknown(
							`The microVM's placement couldn't be recorded (${error instanceof Error ? error.message : String(error)}), nor read back yet`,
						);
					}
				}
				// From here the isolate may be deleted: nothing rolls back. A removal not done, or not recorded, stays owed
				// (`cleanup`), done once its host is back.
				const cleaned = await cleanUpSource(source.hostId, sandboxId).catch((error: unknown) => {
					const why = error instanceof Error ? error.message : String(error);
					log(
						`[hosts] the isolate ${sandboxId}'s removal from ${source.hostId} wasn't recorded (${why}); again once it's back`,
					);
					cleanupsDue.set(source.hostId, new Set([...(cleanupsDue.get(source.hostId) ?? []), sandboxId]));
					return undefined;
				});
				return {
					sandbox,
					hostId: target.id,
					placement: cleaned ?? placement,
					nestedVirtualisation: target.facts?.nested ?? false,
					path: "control-plane" as const,
					...moved,
					// The target's as it admitted it, once its intent was written.
					...(taking.poolId === undefined ? {} : { poolId: taking.poolId }),
				};
			},
			async settleUpgrade(sandboxId, operationId) {
				return settleWith(sandboxId, operationId);
			},
			async move(sandboxId, input) {
				const { operationId } = input;
				let source = await placementOf(sandboxId);
				// Sent again once it has switched: done, as it is; once its rollback has begun, that is finished instead.
				if (switchedBy(source, operationId)) return movedTo(source);
				if (source.move?.operationId === operationId && source.move.rollingBack === true) {
					const outcome = await settleMoveWith(sandboxId, operationId);
					if (outcome.state === "done") return outcome.moved;
					throw new KantelError("unavailable", `The move didn't happen: ${outcome.reason ?? "it was rolled back"}`);
				}
				if (source.tier !== "microvm" || isLeftover(source)) {
					throw new KantelError("conflict", "Only a microVM moves to another host");
				}
				if (source.upgrade !== undefined) throw new KantelError("conflict", "The sandbox is being upgraded");
				if (source.move !== undefined && source.move.operationId !== operationId) {
					throw new KantelError("conflict", "Another move of the sandbox is under way");
				}
				// What an earlier move or upgrade left on another host is deleted first: the switch below owes its source the
				// same, and one placement owes one host at a time.
				if (source.cleanup !== undefined && source.cleanup.hostId !== source.hostId) {
					const owed = source.cleanup.hostId;
					source = (await cleanUpSource(owed, sandboxId)) ?? source;
					if (source.cleanup !== undefined) {
						throw new KantelError(
							"unavailable",
							`What the sandbox's last move left on host ${owed} isn't deleted yet; try again once that host is back`,
						);
					}
				}
				// A running sandbox's (its intent says, once written): copied as it runs, stopped, copied again over that.
				const live = source.move === undefined ? input.running === true : source.move.live === true;
				// Running as its host last said, or stopped (it exited meanwhile): its stop below is then done already.
				const movable = (state: string) => state === "stopped" || (live && state === "running");
				if (source.move === undefined && !movable(source.state)) {
					throw new KantelError(
						"conflict",
						`The sandbox is ${source.state} on its host: only a ${live ? "running or stopped" : "stopped"} sandbox moves`,
					);
				}
				const { sourceHost, listed, able, request, candidateOf, custom } = await moveCandidates(source, input, live);
				// What its memory is, where it is asked to keep it: told by its host (a host that can't say keeps none).
				const keepAsked = source.move === undefined && input.keepMemory === true;
				const memory = keepAsked ? await memoryOf(sourceHost, sandboxId) : undefined;
				const wayTo = (host: HostRecord): MoveMemoryWay =>
					source.move !== undefined
						? { kept: source.move.memory === true }
						: moveMemoryWay(sourceHost, host, memory, keepAsked);
				// A retry of the same move goes on to the target its intent names.
				const retried = source.move === undefined ? undefined : listed.find((host) => host.id === source.move?.target);
				// Asked to keep its memory: a host it can be kept on is chosen first, else any (which restarts it).
				const keepers = keepAsked ? able.filter((host) => wayTo(host).kept) : [];
				const preferred = keepers.length === 0 ? undefined : place(request, keepers.map(candidateOf));
				const chosen =
					retried !== undefined && source.move !== undefined
						? { host: retried, size: source.move.size, custom, fullness: 0 }
						: preferred !== undefined && !isRefusal(preferred)
							? preferred
							: place(request, able.map(candidateOf));
				if (isRefusal(chosen)) {
					throw placementError(
						"exhausted",
						chosen.code,
						able.length === 0
							? listed.length === 0
								? "No other host in the sandbox's pool may take it"
								: `No other host in the sandbox's pool can take a moved sandbox: each needs a kantel-host that moves ${live ? "running " : ""}sandboxes, in the pool's mesh, of the same architecture`
							: chosen.reason,
					);
				}
				const target = chosen.host;
				const way = wayTo(target);
				const size = {
					name: source.size,
					vcpus: chosen.size.vcpus,
					memoryMiB: chosen.size.memoryMiB,
					diskGiB: chosen.size.diskGiB,
				};
				// The move, kept on the placement before anything is sent: where its copy may be, so one whose gateway or
				// answer is lost is settled (`settleMove`) rather than guessed. Only on the stopped microVM it was read as,
				// with no other move or upgrade on it, and never on one a lost host's fence holds (`sandboxes.fence`).
				const intended = await store.updatePlacement(sandboxId, (latest) =>
					latest.hostId === source.hostId &&
					latest.tier === "microvm" &&
					latest.upgrade === undefined &&
					latest.fenced === undefined &&
					(latest.move === undefined
						? movable(latest.state) && latest.cleanup === undefined
						: latest.move.operationId === operationId && latest.move.target === target.id)
						? {
								...latest,
								move: latest.move ?? {
									operationId,
									target: target.id,
									phase: "copy",
									size,
									...(live ? { live: true as const } : {}),
									...(way.kept ? { memory: true as const } : {}),
								},
								updatedAt: clock.now(),
							}
						: undefined,
				);
				if (intended?.move === undefined) {
					throw new KantelError("conflict", "The sandbox changed, or another move of it began; try again");
				}
				// Read again once the intent is written, as an upgrade's target is: a drain or a pool move written before this
				// read refuses it (its intent goes, nothing sent yet), and one written after finds the intent (`holds`).
				const taking = source.move === undefined ? await store.getHost(target.id) : target;
				if (!admits(taking, input.poolId ?? sourceHost.poolId)) {
					await clearMove(sandboxId, operationId);
					throw placementError(
						"unavailable",
						"host_unavailable",
						`The host ${target.name} is draining, or was moved to another pool`,
					);
				}
				// Said before anything is sent: where it goes, and whether its memory goes too (or why it restarts). One the
				// caller can't record gives the move up, its intent cleared.
				try {
					await input.onPlanned?.(target.id, way);
				} catch (error) {
					// Given up only once its intent is gone; a move sent again may have sent things already, and one whose
					// intent couldn't be cleared is still on the placement: either is settled (`settleMove`), never forgotten.
					const cleared = source.move === undefined && (await clearMove(sandboxId, operationId).catch(() => false));
					if (cleared) throw error;
					throw upgradeOutcomeUnknown(
						`The move couldn't be recorded as it began (${error instanceof Error ? error.message : String(error)}), and is settled instead`,
					);
				}
				reserve(target.id, size.memoryMiB, size.diskGiB);
				/** Rolls the move back: only before the placement is switched, with the sandbox still on its source. */
				const rollBack = async (error: unknown): Promise<never> => {
					const rolled = await rollBackMove(sandboxId, operationId).catch(() => "unreachable" as const);
					if (rolled === "done") throw error;
					throw upgradeOutcomeUnknown(
						rolled === "unreachable"
							? `The move failed (${error instanceof Error ? error.message : String(error)}) and couldn't be rolled back yet: a host didn't answer`
							: `The move failed (${error instanceof Error ? error.message : String(error)}), and another gateway is settling it`,
					);
				};
				let started: HostSandbox;
				let mounts: readonly HostMountStatus[] | undefined;
				/**
				 * Changes the move on the placement, only while it is this one's and no rollback has begun (one that has may be
				 * cancelling the target's copies as this runs).
				 */
				const moveOn = async (
					change: (move: NonNullable<PlacementRecord["move"]>) => NonNullable<PlacementRecord["move"]>,
				) => {
					const written = await store.updatePlacement(sandboxId, (latest) =>
						movingBy(latest, operationId) &&
						latest.move !== undefined &&
						latest.move.rollingBack !== true &&
						latest.move.settling === undefined
							? { ...latest, move: change(latest.move) }
							: undefined,
					);
					if (written === undefined) throw new KantelError("conflict", "The move was undone meanwhile");
					return written;
				};
				/**
				 * Watches a move's copy to `hostId`, sent first at `first`, by the fetches its host reports
				 * (`HOST_FEATURES.fetchBytes`), every `MOVE_COPY_POLL_MS`: its `signal` aborts once the copy hasn't moved
				 * (`copyMoved`) for `MOVE_COPY_STALL_MS`, and not before `DISK_COPY_TIMEOUT_MS` from `first`. Through the
				 * call's every send, so a copy sent again keeps when it last moved. A read of the host that fails is tried at
				 * the next look.
				 */
				const watchCopy = (hostId: string, first: number) => {
					const controller = new AbortController();
					let seen: FetchesSeen = new Map();
					let movedAt = first;
					let stopped = false;
					let timer: ReturnType<typeof setTimeout> | undefined;
					const look = async () => {
						try {
							const host = await store.getHost(hostId);
							const now = clock.now();
							const looked = copyMoved(host?.capacity?.fetches ?? [], sandboxId, seen);
							seen = looked.seen;
							if (looked.moved) movedAt = now;
							if (now >= Math.max(first + DISK_COPY_TIMEOUT_MS, movedAt + MOVE_COPY_STALL_MS)) {
								controller.abort();
								return;
							}
						} catch {
							// Looked at again next time.
						}
						if (!stopped) timer = setTimeout(() => void look(), MOVE_COPY_POLL_MS);
					};
					timer = setTimeout(() => void look(), MOVE_COPY_POLL_MS);
					return {
						signal: controller.signal,
						/** How long the copy had gone without moving. */
						stalledMs: () => clock.now() - movedAt,
						stop: () => {
							stopped = true;
							if (timer !== undefined) clearTimeout(timer);
						},
					};
				};
				/**
				 * One of the move's copies, or its source's stop, on `host`: sent again, with its params made afresh (a grant
				 * renewed), when its host's connection goes as it waits (`hostWasAway`). The host carries the copy on past its
				 * connection, and the same call again answers it: an export the version it made, an import its fetch under way
				 * or done, a stop fenced on the first copy the sandbox stopped. Only while the host is back within
				 * `moveReconnectWaitMs`, within the call's own time from its first send, and the move is still this one with no
				 * rollback begun (`moveOn`'s test), and never once the service closes; any other failure is the call's own.
				 * The call's time is `DISK_COPY_TIMEOUT_MS`, but an import on a host that reports its fetches' bytes
				 * (`HOST_FEATURES.fetchBytes`), which goes on while its fetch moves (`watchCopy`), within
				 * `MOVE_COPY_CEILING_MS`.
				 */
				const copyCall = async <T>(
					hostId: string,
					method: string,
					params: () => Promise<object>,
					known?: HostRecord,
				): Promise<T> => {
					const first = clock.now();
					// An import on a host that reports its fetches' bytes is waited for while its fetch moves.
					const watched =
						method === HostMethods.sandboxImport && known?.facts?.features?.includes(HOST_FEATURES.fetchBytes) === true;
					const until = first + (watched ? MOVE_COPY_CEILING_MS : DISK_COPY_TIMEOUT_MS);
					const stall = watched ? watchCopy(hostId, first) : undefined;
					/** Whether the copy was given up as stalled (a function: its signal aborts as the call waits). */
					const stalled = () => stall?.signal.aborted === true;
					try {
						for (;;) {
							try {
								return await onHost<T>(
									hostId,
									method,
									await params(),
									{
										timeoutMs: Math.max(1, until - clock.now()),
										...(stall === undefined ? {} : { signal: stall.signal }),
									},
									known,
								);
							} catch (error) {
								if (stall !== undefined && stalled()) {
									throw new KantelError(
										"unavailable",
										`The sandbox's copy to its new host made no progress for ${Math.round(stall.stalledMs() / 60_000)} minutes`,
									);
								}
								if (!hostWasAway(error)) throw error;
								const back = Math.min(until, clock.now() + moveReconnectWaitMs);
								do {
									if (clock.now() >= back || closing.signal.aborted || stalled()) throw error;
									await pauseUnlessClosed(MOVE_RECONNECT_POLL_MS);
								} while (!hub.connected(hostId));
								const latest = await store.getPlacement(sandboxId);
								if (
									!movingBy(latest, operationId) ||
									latest?.move?.rollingBack === true ||
									latest?.move?.settling !== undefined
								) {
									throw new KantelError("conflict", "The move was undone meanwhile");
								}
								log(`[hosts] the move of ${sandboxId}'s ${method} on host ${hostId} lost its answer; sent again`);
							}
						}
					} finally {
						stall?.stop();
					}
				};
				/** A version of the sandbox exported on its source, and its map digests (its memory's too, with `memory`). */
				const exportOf = async (params: HostSandboxExportParams): Promise<HostSandboxExportResult> => {
					const exported = await copyCall<HostSandboxExportResult>(
						sourceHost.id,
						HostMethods.sandboxExport,
						async () => params,
					);
					const digest = (value: unknown) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
					if (!digest(exported.mapDigest)) {
						throw new KantelError("unavailable", "The sandbox's host answered its export without a map digest");
					}
					if (params.memory === true && !digest(exported.memoryMapDigest)) {
						throw new KantelError(
							"unavailable",
							"The sandbox's host answered its export without its memory's map digest",
						);
					}
					return exported;
				};
				const liveVersion = moveLiveVersion(operationId);
				// How far a move sent again got: a running sandbox's first copy and stop aren't made again once done (its
				// target's staged first copy goes once its final copy is the sandbox there).
				const reached = intended.move.phase;
				try {
					if (live && reached === "copy") {
						// Its first copy, made as it runs (a crash-consistent copy, made at once), fetched by the target and kept
						// staged there; its map digest kept for the target's own `disk.locate`.
						const { mapDigest: first } = await exportOf({ sandboxId, version: liveVersion, live: true });
						const copying = await moveOn((move) => ({ ...move, liveDigest: first }));
						await copyCall(
							target.id,
							HostMethods.sandboxImport,
							async () => ({
								sandboxId,
								version: liveVersion,
								...(await grantMove(copying, target.id, first, liveVersion)),
								stage: true,
							}),
							target,
						);
						// Then stopped, its memory let go or kept: recorded first, so a rollback from here knows it may have stopped it.
						await moveOn((move) => ({ ...move, phase: "stop" }));
					}
					if (live && (reached === "copy" || reached === "stop")) {
						await input.onStopping?.(target.id);
						// Fenced on the source by its first copy there: once a rollback has deleted that, a stop sent late (this
						// gateway stalled as another settled the move and started it again) is refused, never stopping it.
						// Kept, its memory is what its final export copies; a rollback resumes it from that where it was.
						const stop = { sandboxId, memory: intended.move.memory === true, export: liveVersion };
						await copyCall(sourceHost.id, HostMethods.stop, async () => stop);
						await moveOn((move) => ({ ...move, phase: "final-copy" }));
						input.onFinalCopy?.(target.id);
					}
					// Its export (a running sandbox's over its first copy, which maps only the blocks written since), whose map
					// digest is kept for the target's own `disk.locate` (a grant renewed, a fetch asked again).
					// Its memory too where it is kept, as the same version of its memory's object.
					const keeps = intended.move.memory === true;
					const { mapDigest, memoryMapDigest: memoryDigest } = await exportOf({
						sandboxId,
						version: operationId,
						...(live ? { base: liveVersion } : {}),
						...(keeps ? { memory: true } : {}),
					});
					const recorded = await moveOn((move) => ({
						...move,
						mapDigest,
						...(keeps && memoryDigest !== undefined ? { memoryDigest } : {}),
					}));
					await copyCall(
						target.id,
						HostMethods.sandboxImport,
						async () => {
							const location = await grantMove(recorded, target.id, mapDigest, operationId);
							const memoryAt =
								keeps && memoryDigest !== undefined
									? await grantMove(recorded, target.id, memoryDigest, operationId, true)
									: undefined;
							return {
								sandboxId,
								version: operationId,
								...location,
								...(live ? { base: liveVersion } : {}),
								...(memoryAt === undefined
									? {}
									: {
											memory: {
												mapDigest: memoryAt.mapDigest ?? memoryDigest,
												holders: memoryAt.holders,
												grant: memoryAt.grant,
											},
										}),
							};
						},
						target,
					);
					await moveOn((move) => ({ ...move, phase: "start" }));
					input.onStarting?.(target.id);
					const boot = input.start(target.facts?.features ?? []);
					// With its memory, resumed from it (a start boots on the disk, its memory dropped).
					started = await onHost<HostSandbox>(
						target.id,
						intended.move.memory === true ? HostMethods.resume : HostMethods.start,
						{ sandboxId, ...boot.params },
						undefined,
						target,
					);
					mounts = boot.mounts?.(started);
				} catch (error) {
					return rollBack(error);
				}
				// The sandbox runs on its target: the placement switches there in one conditional write, owing its source its
				// copy's removal. A write that fails may still have landed: read back, the placement says which, and only one
				// that never switched is rolled back.
				const switched = (latest: PlacementRecord): PlacementRecord | undefined => {
					if (!movingBy(latest, operationId) || latest.hostId !== source.hostId) return undefined;
					// Never once a rollback has begun (claimed now, or once, and let go when a host didn't answer): it may be
					// cancelling the target's copy as this runs, or have done so.
					if (latest.move?.settling !== undefined || latest.move?.rollingBack === true) return undefined;
					const { move: _done, ...rest } = latest;
					return {
						...asReported(
							{
								...rest,
								hostId: target.id,
								size: size.name,
								vcpus: size.vcpus,
								memoryMiB: size.memoryMiB,
								diskGiB: size.diskGiB,
							},
							started,
							target,
							clock.now(),
						),
						cleanup: { hostId: source.hostId, operationId, tier: "microvm" },
						moved: { operationId, from: source.hostId },
						updatedAt: clock.now(),
					};
				};
				let placement: PlacementRecord;
				try {
					const written = await store.updatePlacement(sandboxId, switched);
					if (written === undefined) {
						const read = await store.getPlacement(sandboxId);
						if (read?.hostId === target.id && read.moved?.operationId === operationId) placement = read;
						// Undone meanwhile (a delete, or another gateway's rollback): what was started on the target goes too.
						else return rollBack(new KantelError("conflict", "The sandbox changed while it moved"));
					} else placement = written;
				} catch (error) {
					const read = await store.getPlacement(sandboxId).catch(() => undefined);
					if (read?.hostId === target.id && read.moved?.operationId === operationId) placement = read;
					else if (movingBy(read, operationId)) return rollBack(error);
					else {
						throw upgradeOutcomeUnknown(
							`The moved sandbox's placement couldn't be recorded (${error instanceof Error ? error.message : String(error)}), nor read back yet`,
						);
					}
				}
				// From here its source's copy (and the export) may be deleted: nothing rolls back. A removal not done, or not
				// recorded, stays owed (`cleanup`), done once its host is back.
				const cleaned = await cleanUpSource(source.hostId, sandboxId).catch((error: unknown) => {
					const why = error instanceof Error ? error.message : String(error);
					log(
						`[hosts] the moved sandbox ${sandboxId}'s removal from ${source.hostId} wasn't recorded (${why}); again once it's back`,
					);
					cleanupsDue.set(source.hostId, new Set([...(cleanupsDue.get(source.hostId) ?? []), sandboxId]));
					return undefined;
				});
				return {
					sandbox: started,
					hostId: target.id,
					placement: cleaned ?? placement,
					nestedVirtualisation: target.facts?.nested ?? false,
					...(mounts === undefined ? {} : { mounts }),
					...(taking?.poolId === undefined ? {} : { poolId: taking.poolId }),
				};
			},
			async planMove(sandboxId, input) {
				const source = await placementOf(sandboxId);
				if (source.tier !== "microvm" || isLeftover(source)) {
					throw new KantelError("conflict", "Only a microVM moves to another host");
				}
				const live = input.running === true;
				const { sourceHost, able, request, candidateOf } = await moveCandidates(source, input, live);
				const memory = await memoryOf(sourceHost, sandboxId);
				const plan: MovePlanHost[] = [];
				for (const host of able) {
					// Only where a move would go now, room and all.
					if (isRefusal(place(request, [candidateOf(host)]))) continue;
					const way = moveMemoryWay(sourceHost, host, memory, true);
					if (!way.kept || memory === undefined) {
						plan.push({ hostId: host.id, memory: way });
						continue;
					}
					const rate = moveLinkRate(sourceHost, host);
					plan.push({
						hostId: host.id,
						memory: way,
						memoryBytes: memory.bytes,
						pauseMs: movePauseMs(memory.bytes, rate),
						bytesPerSecond: rate.bytesPerSecond,
						rateMeasured: rate.measured,
					});
				}
				return plan;
			},
			async settleMove(sandboxId, operationId) {
				return settleMoveWith(sandboxId, operationId);
			},
			async call<T>(sandboxId: string, method: string, params: object = {}, callOptions?: CallOptions) {
				if (
					method === HostMethods.create ||
					method === HostMethods.fork ||
					method === HostMethods.portOpen ||
					method === HostMethods.fileOpen
				) {
					throw new KantelError("invalid", `${method} has its own entry point`);
				}
				if (method.startsWith("host.")) throw new KantelError("forbidden", "Host methods aren't a sandbox's");
				const placement = await placementOf(sandboxId);
				const extra = method === HostMethods.stop && !("snapshotId" in params) ? { snapshotId: shortId("snap") } : {};
				const result = await onHost<T>(placement.hostId, method, { ...params, ...extra, sandboxId }, callOptions);
				const state = method === HostMethods.stop ? "stopped" : (result as { state?: unknown } | undefined)?.state;
				if (
					typeof state === "string" &&
					(method === HostMethods.stop || (result as { id?: unknown }).id === sandboxId)
				) {
					const size = (result as { size?: unknown } | undefined)?.size;
					const tier = (result as { tier?: unknown } | undefined)?.tier ?? placement.tier;
					await applyReport(sandboxId, placement.hostId, tier, { state, size }, await store.getHost(placement.hostId));
				}
				return result;
			},
			async delete(sandboxId, deleteOptions) {
				const placed = await store.getPlacement(sandboxId);
				if (placed === undefined) {
					const hostId = deleteOptions?.hostId;
					if (hostId === undefined) throw new KantelError("not_found", "No such sandbox");
					// No placement, while the compute plane's record has it on this host: its host deleted it and its placement
					// went (its `deleted` event came before the delete's answer, which was lost), or it was never recorded. The
					// host is asked again, so nothing of it is left there; a revoked one never answers, and it is written off.
					const host = await store.getHost(hostId);
					if (host === undefined || host.revoked) {
						log(`[hosts] sandbox ${sandboxId} written off: it has no placement, and its host ${hostId} is revoked`);
						return;
					}
					try {
						await onHost(hostId, HostMethods.delete, { sandboxId }, undefined, host);
					} catch (error) {
						if (!(error instanceof KantelError && error.code === "not_found")) throw error;
					}
					log(`[hosts] sandbox ${sandboxId} deleted on host ${hostId}, where it had no placement`);
					return;
				}
				// Lost with its host: deleted there by its fence when the host is back, so nothing waits for it now. One whose
				// host is connected (its fence under way, or not done yet) is deleted there now, as any is.
				if (placed.fenced !== undefined && !hub.connected(placed.hostId)) {
					log(
						`[hosts] sandbox ${sandboxId} deleted: its host ${placed.hostId} was lost, and deletes it when it's back`,
					);
					return;
				}
				let placement = placed;
				// A move under way leaves nothing on its target. It is fenced first, in the store (its rollback begun, so it
				// never switches from here), then its copy there cancelled, and the delete goes on against the placement as it
				// is then: on the target, if the move switched before the fence. While the target can't be told, the delete
				// fails and the move stays fenced on the placement, so a retry, or its rollback, still knows where the copy is.
				if (placement.move !== undefined) {
					const fenced = await store.updatePlacement(sandboxId, (latest) =>
						latest.move === undefined || latest.move.rollingBack === true
							? undefined
							: { ...latest, move: { ...latest.move, rollingBack: true } },
					);
					placement = fenced ?? (await placementOf(sandboxId));
				}
				const moving = placement.move;
				if (moving !== undefined) {
					const target = await store.getHost(moving.target);
					// A running sandbox's first copy, staged there, too.
					const versions =
						moving.live === true ? [moving.operationId, moveLiveVersion(moving.operationId)] : [moving.operationId];
					for (const version of target === undefined || target.revoked ? [] : versions) {
						try {
							await onHost(moving.target, HostMethods.sandboxImportCancel, { sandboxId, version });
						} catch (error) {
							if (!(isKantelError(error) && error.code === "not_found")) {
								throw new KantelError(
									"unavailable",
									`The sandbox is being moved to host ${target?.name ?? moving.target}, which can't be told to drop its copy yet (${error instanceof Error ? error.message : String(error)}); try the delete again`,
								);
							}
						}
					}
				}
				const host = await store.getHost(placement.hostId);
				if (host === undefined || host.revoked) {
					// Its host was revoked (or removed) by an operator: it never connects again to say, so deleting the sandbox
					// writes off its placement. That is the operator's decision; nothing here claims the machine is gone.
					log(`[hosts] sandbox ${sandboxId} written off: its host ${placement.hostId} is revoked`);
					await forgetPlacement(sandboxId, (latest) => latest.hostId === placement.hostId);
					return;
				}
				// Asked of its host: it deleted it, or it had none (`not_found`). "forgotten": its host said it deleted it (its
				// `deleted` event, which a host sends before its answer, forgot the placement), and then its link dropped before
				// the answer: done, not failed. Failing it would leave the sandbox in error with no placement, which only its
				// host's word can settle. A `deleted` event that arrived before the link dropped is applied first: its placement's
				// removal may still be on its way to the store. (One a host sent to another gateway replica isn't seen here: the
				// delete fails, and deleting it again settles it by its host, `deleteOptions.hostId`.)
				const askHost = async (hostId: string): Promise<"deleted" | "none" | "forgotten"> => {
					try {
						await onHost(hostId, HostMethods.delete, { sandboxId });
						return "deleted";
					} catch (error) {
						// Gone on the host already is gone.
						if (error instanceof KantelError && error.code === "not_found") return "none";
						if (unanswered(error)) await deletionsApplying.get(sandboxId);
						if (unanswered(error) && (await store.getPlacement(sandboxId)) === undefined) {
							log(`[hosts] sandbox ${sandboxId} deleted: its host said so before its answer was lost`);
							return "forgotten";
						}
						throw error;
					}
				};
				// Only as placed where it was deleted: what a deleted event left of it elsewhere meanwhile stays, and so does a
				// placement made on that host since (a late copy, fenced there, `fenceOrphan`). Its host's word that it deleted it
				// ends it for that placement. Its word that it had none ends it only while the placement is as it was read: a
				// create (or fork) not answered yet may make it on its host after that word, and its answer, recorded on the
				// placement meanwhile (`settleAdmitted`), means it is there now, so the host is asked again (LLE-19700). An answer
				// that comes after the placement went is fenced on its host instead, so its fence deletes it.
				for (let asked = 1; ; asked += 1) {
					const said = await askHost(placement.hostId);
					if (said === "forgotten") return;
					const read = placement;
					const ours = (latest: PlacementRecord) =>
						latest.hostId === read.hostId && latest.createdAt === read.createdAt;
					const ended = (latest: PlacementRecord) =>
						ours(latest) && (said === "deleted" || latest.state === read.state);
					if (await forgetPlacement(sandboxId, ended)) return;
					const latest = await store.getPlacement(sandboxId);
					if (said === "deleted" || latest === undefined || isLeftover(latest) || !ours(latest)) return;
					if (asked >= 3) {
						throw new KantelError(
							"unavailable",
							`The sandbox kept changing on host ${host.name} as it was deleted; try the delete again`,
						);
					}
					log(`[hosts] sandbox ${sandboxId} changed on host ${read.hostId} as it was deleted: asked again`);
					placement = latest;
				}
			},
			async fence(hostId, sandboxIds, seenAt) {
				const at = clock.now();
				const fenced: { readonly sandboxId: string; readonly attempt?: number }[] = [];
				for (const sandboxId of sandboxIds) {
					// Never on a host seen since it was judged lost: back, so not lost. Its hello moved `lastSeenAt` before it was
					// used, so a fence that lost to it is refused here, in the write, and never lands after another caller's refusal.
					const written = await store.updatePlacementUnseen(sandboxId, hostId, seenAt, (latest) =>
						latest.hostId !== hostId ||
						latest.fenced !== undefined ||
						isLeftover(latest) ||
						// A move or an upgrade under way owes another host's copy its settling first: never fenced over it.
						latest.move !== undefined ||
						latest.upgrade !== undefined
							? undefined
							: { ...latest, state: "lost", fenced: at, updatedAt: at },
					);
					if (written === "seen") throw new KantelError("conflict", `The host ${hostId} was seen since it was lost`);
					// Fenced on this host, now or by an earlier pass: what the compute plane may lose with it. Never a late copy of a
					// deleted sandbox fenced only to be deleted (`orphan`): its sandbox wasn't lost there.
					const latest = await store.getPlacement(sandboxId);
					if (latest?.hostId === hostId && latest.fenced !== undefined && latest.orphan !== true) {
						fenced.push({ sandboxId, ...(latest.attempt === undefined ? {} : { attempt: latest.attempt }) });
					}
				}
				log(`[hosts] host ${hostId} was lost: ${fenced.length} sandbox(es) fenced, deleted there when it's back`);
				// Back as they were written: fenced now, rather than on its next connection.
				if (hub.connected(hostId)) await fenceConnected(hostId);
				return fenced;
			},
			async placedOnHost(hostId) {
				return (await store.placementsOn(hostId))
					.filter(
						(placement) =>
							placement.hostId === hostId &&
							!isLeftover(placement) &&
							placement.move === undefined &&
							placement.upgrade === undefined &&
							// A late copy of a deleted sandbox, fenced to be deleted (`orphan`), is no sandbox to lose.
							placement.orphan !== true &&
							// One its host said it no longer had is nothing there to lose: an earlier attempt's, say.
							(placement.state !== "lost" || placement.fenced !== undefined),
					)
					.map((placement) => ({
						sandboxId: placement.sandboxId,
						...(placement.attempt === undefined ? {} : { attempt: placement.attempt }),
					}));
			},
			placement(sandboxId) {
				return store.getPlacement(sandboxId);
			},
			async openPort(sandboxId, port, sink) {
				if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new KantelError("invalid", "Not a port");
				const placement = await placementOf(sandboxId);
				// Every relayed stream is someone using the sandbox: its opening, and its bytes either way, count toward its
				// idle stop. An open stream that carries nothing (an SSH session left alone) doesn't.
				const used = () => compute.link?.activity?.(sandboxId);
				let stream: PortStream;
				try {
					stream = await hub.openPort(placement.hostId, sandboxId, port, {
						...(sink.acks === true ? { acks: true } : {}),
						data(bytes) {
							used();
							sink.data(bytes);
						},
						end: (reason) => sink.end(reason),
					});
				} catch (error) {
					throw kantelErrorFromHost(error);
				}
				used();
				return {
					stream: stream.stream,
					write(bytes) {
						used();
						stream.write(bytes);
					},
					close: () => stream.close(),
					ack: (taken) => stream.ack?.(taken),
				};
			},
			async openFile(sandboxId, params, sink) {
				if (params.op !== "read" && params.op !== "write") throw new KantelError("invalid", "op is read or write");
				const placement = await placementOf(sandboxId);
				// A file stream's bytes aren't relayed between replicas (`cluster.ts` relays calls and port streams only): the
				// compute service falls back to the file calls, which are.
				if (!local.connected(placement.hostId) && hub.connected(placement.hostId)) {
					throw new KantelError("not_supported", "File streams need the sandbox's host connected to this gateway");
				}
				try {
					return await hub.openFile(placement.hostId, { ...params, sandboxId }, sink);
				} catch (error) {
					throw kantelErrorFromHost(error);
				}
			},
		},
		templates: {
			async runtimes() {
				const out: HostTemplateRuntime[] = [];
				for (const host of (await store.listHosts()).map(sane)) {
					if (host.revoked || host.draining || !hub.connected(host.id) || !runsTemplates(host)) continue;
					const facts = host.facts;
					if (facts === undefined || !facts.tiers.includes("microvm")) continue;
					out.push({
						hostId: host.id,
						...(facts.guestKernel === undefined ? {} : { guestKernel: facts.guestKernel }),
						...(facts.firecracker === undefined ? {} : { firecracker: facts.firecracker }),
						...(buildsTemplateImages(host) ? { customImages: true } : {}),
					});
				}
				return out;
			},
			async build(hostId, input) {
				const host = sane(await hostOf(hostId));
				// An account's own host builds only that account's templates, as it takes only its sandboxes.
				if (host.revoked || (host.accountId !== undefined && host.accountId !== input.owner)) {
					throw new KantelError("unavailable", `The host ${host.name} can't build this template`);
				}
				if (host.facts?.tiers.includes("microvm") !== true) {
					throw new KantelError("not_supported", `The host ${host.name} doesn't run microVMs, which templates make`);
				}
				if (!runsTemplates(host)) {
					throw new KantelError(
						"not_supported",
						`The host ${host.name} doesn't run templates; upgrade its kantel-host`,
					);
				}
				// A custom image only to a host that builds it in a build microVM: an older one would drop `image` and build the
				// base instead.
				if (input.image !== undefined && !buildsTemplateImages(host)) {
					throw new KantelError(
						"not_supported",
						`The host ${host.name} doesn't build templates' custom images; switch its templateBuilder on`,
					);
				}
				// A copy only to a host that keeps it to the entry's image: an older one would drop `copy`, and might build or
				// pull another image under the entry's ID.
				if (
					input.copy !== undefined &&
					storedFacts(host.facts)?.features?.includes(HOST_FEATURES.templateImageCopies) !== true
				) {
					throw new KantelError(
						"not_supported",
						`The host ${host.name} doesn't copy templates' custom images; upgrade its kantel-host`,
					);
				}
				const shape = buildShape(host, input);
				const params: HostTemplateBuild = {
					...input,
					vcpus: shape.vcpus,
					memoryMiB: shape.memoryMiB,
					diskGiB: shape.diskGiB,
				};
				// Its machine's memory and disk, held from before the call until a report counts the build or the call ends.
				const release = admitBuild(host, input.snapshotId, shape);
				try {
					return await onHost<HostTemplateBuilt>(
						hostId,
						HostMethods.templateBuild,
						params,
						{ timeoutMs: input.image === undefined ? TEMPLATE_BUILD_TIMEOUT_MS : TEMPLATE_IMAGE_BUILD_TIMEOUT_MS },
						host,
					);
				} finally {
					release();
				}
			},
			async delete(hostId, snapshotId) {
				await onHost(hostId, HostMethods.templateDelete, { snapshotId });
			},
		},
		close() {
			closing.abort();
			hub.closeAll(1001, "The control plane is stopping");
		},
	};
}

export { sizeOn };
