/**
 * Making, booting and ending a machine: what each is given, and where the machine is then.
 */
import type { computeSchema } from "@kantel/api";
import type { BackendStickyDisk, BackendStickyDiskStatus } from "./disks.ts";
import type { BackendEgress, BackendGitSigning } from "./egress.ts";
import type { BackendShape, MachineResources } from "./hosts.ts";
import type { BackendMount, BackendMountStatus } from "./mounts.ts";
import type { SnapshotCopies } from "./snapshots.ts";
import type { SandboxTemplateBoot } from "./templates.ts";

/** A machine to make. */
export interface SandboxSpec {
	readonly sandboxId: string;
	/**
	 * Which attempt at making it this is (its record's `lifecycle` as the create or fork was sent): kept with its
	 * placement, so that `BackendSettling.create` takes word on this attempt only. Absent: the first.
	 */
	readonly attempt?: number;
	readonly accountId: string;
	readonly type: computeSchema.SandboxType;
	/** Its name under the sandbox domain, which its port URLs start with. */
	readonly subdomain: string;
	readonly size?: computeSchema.SandboxSizeName;
	/**
	 * What it asked for: a microVM's vCPUs and memory (`size` is then the preset it matches, if any), or an isolate's
	 * memory (`vcpus` 0). Absent: `size`, or the default.
	 */
	readonly shape?: BackendShape;
	readonly image?: string;
	/** Environment variables every command sees. */
	readonly env: { readonly [name: string]: string };
	/** The hosts it may be placed on: online, not draining, with the asked-for labels and type. */
	readonly eligibleHosts: readonly string[];
	/**
	 * The pool the sandbox is kept to: the one `eligibleHosts` were chosen in, or a snapshot's or a fork's source's. A
	 * host in another pool by the time it is placed there refuses it (as its spec's `fork`, on its source's host).
	 * Absent: no pool is kept to (one from before pools).
	 */
	readonly poolId?: string;
	/** Start from this snapshot's disk (a `ref` the backend answered); absent, from an empty disk. */
	readonly fromSnapshot?: string;
	/**
	 * With `fromSnapshot`: the hosts holding it, and whether another host may fetch it first. Absent: only the host its
	 * ref names, where it names one.
	 */
	readonly snapshotCopies?: SnapshotCopies;
	/** The account's egress proxy settings when they're on; a backend that can't enforce them ignores them. */
	readonly egress?: BackendEgress;
	/** The sandbox's `egressRevision` as this was read, which orders it even with no `egress` (`BootOptions.egressRevision`). */
	readonly egressRevision?: number;
	/** Public metadata for the sandbox's host-side Git signing key; private material stays on the host via `signing.fetch`. */
	readonly gitSigning?: BackendGitSigning;
	/** On a fork: explicitly clear any signing config inherited from the source when the fork has none. */
	readonly clearGitSigning?: boolean;
	/** Monotonic signing revision for ordering creates, forks and clears on the host. */
	readonly signingVersion?: number;
	/** Made from a template (microVMs only): from its built snapshot, or by booting its base image fresh. */
	readonly template?: SandboxTemplateBoot;
	/**
	 * Read-only mounts (experimental, `KANTEL_MOUNTS`): microVMs only. A backend answers each one's status in
	 * `Placement.mounts`; one it doesn't answer is marked `failed` by the service, so a backend that predates mounts
	 * never leaves one looking mounted.
	 */
	readonly mounts?: readonly BackendMount[];
	/** Sticky disks to attach (`stickyDisks`): it goes only where the backend can attach them. */
	readonly stickyDisks?: readonly BackendStickyDisk[];
	/**
	 * A sandbox made again under its ID after its host was lost (`onHostLost` `recreate`): `hostId`, whose fence
	 * (`BackendScheduler.fence`) holds its placement there. It goes on another host, and the lost host's copy stays fenced, deleted
	 * when that host connects again and before it is used. Refused (`conflict`) where its placement is anything else; a
	 * create that fails leaves the fence as it was. A backend whose hosts are never lost (no `scheduler`) ignores it.
	 */
	readonly replacesLost?: { readonly hostId: string };
}

/** Where a machine was placed, and what it can do. */
export interface Placement {
	readonly hostId: string;
	/**
	 * The pool its host was in as the backend admitted it there: the one its spec kept it to (`SandboxSpec.poolId`), or
	 * for a spec that kept it to none, the one it landed in. The sandbox is recorded in it. Absent where the backend
	 * doesn't say (the stub, a host whose pool the registry doesn't know yet).
	 */
	readonly poolId?: string;
	readonly resources?: MachineResources;
	readonly capabilities: computeSchema.SandboxCapabilities;
	/**
	 * The base image version its root file system is: a host images version (`host-images-20261104.812`) for a sandbox
	 * on a host with image patching, or a container image's `sha256:` digest. Absent where the backend doesn't know (the
	 * stub, a host whose images aren't versioned), and the sandbox's record keeps what it had.
	 */
	readonly base?: string;
	/**
	 * With `base`: when the machine was put on it, by the backend's own clock (a host's root filesystem link time).
	 * The record keeps it, and a later report of the base replaces it only when it says a later time.
	 */
	readonly baseAt?: number;
	/**
	 * The status of each of the spec's or boot's mounts the backend handled, by path. A mount it doesn't answer for is
	 * `failed` ("this host can't mount …"). A later change (`pending` to `ready`) comes through
	 * `ComputeService.reportMounts`.
	 */
	readonly mounts?: readonly BackendMountStatus[];
	/** Its sticky disks' statuses, from a create that named some. */
	readonly stickyDisks?: readonly BackendStickyDiskStatus[];
	/**
	 * A create from a template snapshot that booted the template fresh instead, running its setup: its host no longer
	 * held the snapshot (or couldn't restore it), or had no room and another host booted it.
	 */
	readonly bootedFresh?: boolean;
	/**
	 * When a multi-runtime template create restored a host-specific snapshot (`SandboxTemplateBoot.hostSnapshots`) whose
	 * snapshot ID differs from the primary `snapshot`, the backend reports the snapshot ID that host actually restored.
	 */
	readonly templateSnapshotId?: string;
	/** Resolved base image provenance of `templateSnapshotId`, when restoring a secondary runtime snapshot. */
	readonly templateImage?: string;
	/**
	 * This boot started its machine from the disk, not from memory (a resume whose host had none of it left, say). Absent:
	 * it was restored, or ran already, or the backend doesn't say.
	 */
	readonly bootedCold?: boolean;
	/**
	 * When its machine was last booted from its disk, whichever boot did it, by `machineAt`'s clock: later than the run its
	 * record has (`machineAt`), what that run had in memory is gone. Absent where the backend doesn't say.
	 */
	readonly bootedAt?: number;
	/**
	 * With `mounts`: when the backend set them (its own clock, later with each change), which orders them against its
	 * later reports (`ComputeService.reportMounts`). Absent where the backend doesn't say.
	 */
	readonly mountsAt?: number;
	/**
	 * When the backend started the machine it answers for, by its own clock (a host's first health stamp for it, which only
	 * moves on): the record keeps it, so a later report of an exit can be told apart from an earlier machine's
	 * (`ComputeService.reportExit`). Absent where the backend doesn't say.
	 */
	readonly machineAt?: number;
	/**
	 * Its guest agent's health as its host reported it, for a machine that ran before this answer (a create settled from
	 * its host's report, `BackendSettling.create`): `unresponsive` with why, and its stamp (`healthAt`), which orders later reports.
	 * Absent: a fresh boot's, which answers.
	 */
	readonly reportedHealth?: {
		readonly unresponsive: boolean;
		readonly reason?: string;
		readonly healthAt?: number;
	};
	/**
	 * How its machine's start took its time on its host, by phase, without `totalMs` (the service measures that around
	 * the call). Absent where the backend doesn't say (the stub, an older host, an isolate).
	 */
	readonly startup?: Omit<computeSchema.SandboxStartup, "totalMs">;
}

/** How to boot a machine for a sandbox that has none. */
export interface BootOptions {
	/** The disk to boot from: the sandbox's newest snapshot. Absent, an empty disk. */
	readonly fromSnapshot?: string;
	readonly size?: computeSchema.SandboxSizeName;
	/**
	 * A microVM's vCPUs and memory as it now is: kept on a restart, absent once a restart names another size (then it is
	 * that size). A backend that can change a stopped machine's shape boots it as this.
	 */
	readonly shape?: BackendShape;
	readonly env: { readonly [name: string]: string };
	readonly eligibleHosts: readonly string[];
	readonly egress?: BackendEgress;
	/** Public metadata for the sandbox's host-side Git signing key. */
	readonly gitSigning?: BackendGitSigning;
	/** Explicitly clear any previous Git signing config on this boot when the sandbox has none. */
	readonly clearGitSigning?: boolean;
	/** Monotonic signing revision for ordering boots and clears on the host. */
	readonly signingVersion?: number;
	/** The sandbox's mounts, mounted again on the new machine. */
	readonly mounts?: readonly BackendMount[];
	/**
	 * The ports the sandbox's record still lists as exposed (kept through its stop): they reach the new machine as they
	 * were, with the same URL and token. Any other exposure of the sandbox ends as it boots. Absent: none is kept.
	 */
	readonly ports?: readonly number[];
	/**
	 * The revision of the sandbox's egress the boot carries, with no egress too: the boot states its egress (none is the
	 * host's default), and an update read before it is refused as older.
	 */
	readonly egressRevision?: number;
	/**
	 * On `start` only (a cold boot): move the sandbox onto its host's current base images first, keeping its own disk
	 * and dropping any memory it kept (image patching, `restartSandboxOnLatest`). A backend with no versioned images (the
	 * stub) ignores it, and so does a host without the `image-patching` feature.
	 */
	readonly rebase?: boolean;
	/**
	 * With `rebase`: the base version the rebase is to land on (the index's `stable`), which the machine refuses to boot
	 * onto any other. Absent, the host's current one.
	 */
	readonly rebaseTo?: string;
}

/** What a destroy is told of the sandbox besides its ID. */
export interface DestroyOptions {
	/**
	 * Only the machine this create (or fork) attempt made (`SandboxSpec.attempt`): one of another attempt, which may be
	 * under way now, is left, and so is a sandbox with none.
	 */
	readonly attempt?: number;
	/**
	 * The host its record says it is on. A backend with no placement for it (one its host deleted and forgot, whose
	 * delete's answer was lost) settles it by that host: written off when the host is revoked or gone, deleted there when
	 * the host answers, and refused while the host can't be reached, so a disk that may still be there isn't forgotten.
	 */
	readonly hostId?: string;
	/** The sandbox's as the delete is made: one that comes after a later boot is refused (`conflict`), as a stop is. */
	readonly egressRevision?: number;
}
