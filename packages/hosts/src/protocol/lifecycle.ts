/**
 * A sandbox as its host sees it, and what a start, a resume and a change of its env carry.
 */

import type { HostStickyDiskStatus } from "./disks.ts";
import type { HostEgress, HostGitSigning } from "./egress.ts";
import type { HostGuest } from "./guest.ts";
import type { HostIsolateRuntime, SandboxTier } from "./hosts.ts";
import type { HostMountStatus } from "./mounts.ts";

export type SandboxState = "starting" | "running" | "stopping" | "stopped" | "error" | "deleted";

/** A sandbox as its host sees it. */
export interface HostSandbox {
	readonly id: string;
	/** The placement it was made for, as its create or fork named it (`HOST_FEATURES.admissions`). */
	readonly admission?: string;
	readonly tier: SandboxTier;
	readonly size: string;
	readonly state: SandboxState;
	readonly address?: string;
	/** A stopped sandbox kept its memory, so a resume continues its processes. */
	readonly memory?: boolean;
	readonly error?: string;
	readonly createdAt: number;
	/** The operation's timings in milliseconds, by step. */
	readonly timings?: { readonly [step: string]: number };
	/**
	 * How the machine of the create, fork or resume that answered with this started, by phase (a microVM on a host from
	 * this version on): `timings` in a shape that doesn't change with the path it took.
	 */
	readonly phases?: HostStartPhases;
	/**
	 * How a create was served, or a microVM's resume: `snapshot` (restored) or `boot`; for an isolate, `pool` (one its account's VM had pre-loaded) or
	 * `account` (its account's VM already ran).
	 */
	readonly source?: string;
	/**
	 * The host images version its root file system is; absent when unknown (images not versioned). One older than the
	 * host's `images.version` is outdated until restarted with `rebase`.
	 */
	readonly base?: string;
	/**
	 * When it was put on `base` (unix milliseconds, the host's clock: a create, a rebase or its first pinning), with
	 * `base` only. Reports of a sandbox's base are ordered by it.
	 */
	readonly baseAt?: number;
	/** Its mounts' statuses, from a host with a mounts feature. */
	readonly mounts?: readonly HostMountStatus[];
	/** Its sticky disks (`HOST_FEATURES.stickyDisks`): each with the version its copy came from, and its state. */
	readonly stickyDisks?: readonly HostStickyDiskStatus[];
	/**
	 * With `mounts`: when the host last set them (unix milliseconds, the host's clock, later each time). Reports of a
	 * sandbox's mounts (a call's answer, a `sandbox.mounts` event, the replay after a reconnect) are ordered by it.
	 */
	readonly mountsAt?: number;
	/** What a microVM's image has, as its guest agent found it; absent from a host too old to say. */
	readonly guest?: HostGuest;
	/** For an isolate, what its runtime can do (`HostFacts.isolate`); absent from a host too old to say. */
	readonly isolate?: HostIsolateRuntime;
	/**
	 * `unresponsive` while a running microVM's guest agent doesn't answer (`HOST_FEATURES.guestHealth`), with
	 * `healthReason` saying why in words; absent while it answers, and from a host without the feature.
	 */
	readonly health?: string;
	readonly healthReason?: string;
	/** When its `health` last changed (the host's clock, ms), which orders reports of it; absent: it never has. */
	readonly healthAt?: number;
	/**
	 * When a start or resume last booted a microVM from its disk, in place of the memory it had (`healthAt`'s clock): one
	 * restored from its memory since keeps it. Later than the `healthAt` its last run was recorded with
	 * (`Placement.machineAt`), that run's memory is gone. Absent: never, or a host too old to say.
	 */
	readonly bootedAt?: number;
	/** In `sandbox.upgrade`'s answer: what of the isolate went into the microVM, its entries and its files' bytes. */
	readonly moved?: { readonly files: number; readonly bytes: number };
}

/** How a microVM's disk was made for its start: cloned (`reflink`), copied in full, moved (a live fork's), or new. */
export type HostDiskMade = "reflink" | "copy" | "move" | "new";

/** How long a microVM took to start on its host, in milliseconds, by phase (`HostSandbox.phases`). */
export interface HostStartPhases {
	/** How its disk was made; absent when it kept its own (a resume). */
	readonly disk?: HostDiskMade;
	readonly diskMs: number;
	/** A live fork's snapshot of its running source. */
	readonly snapshotMs?: number;
	/** Its Firecracker process started and the machine booted, or its snapshot loaded. */
	readonly bootMs: number;
	/** From then until its guest agent answered (on a cold boot, the guest's kernel and init too). */
	readonly agentMs: number;
	/** The whole operation on the host: these and the rest (its network, identity and mounts). */
	readonly totalMs: number;
}

/**
 * `sandbox.start` and `sandbox.resume`'s params, past the sandbox's ID (the Go side's `ResumeParams`).
 */
export interface HostResumeParams {
	readonly egress?: HostEgress;
	/**
	 * The sandbox's whole env from this boot on, an empty one being none: what its guest's env file holds once it runs. A
	 * host from before it ignores it, and boots the sandbox with the env it was last given.
	 */
	readonly env?: { readonly [name: string]: string };
	/** Public metadata of the sandbox's host-side Git signing key. */
	readonly gitSigning?: HostGitSigning;
	/** Explicitly clears any prior Git signing config on the sandbox when none applies. */
	readonly clearGitSigning?: boolean;
	/** Orders the boot's signing change (including clears) against newer sandbox.signing notifications. */
	readonly signingVersion?: number;
	/** Orders the boot's egress (its `egressRevision`); with one, no `egress` is the host's default, a clear. */
	readonly revision?: number;
	/**
	 * On `sandbox.start` (a cold boot): first move the sandbox onto the host's current images. Its own disk stays, its
	 * memory snapshot is dropped. `sandbox.resume` ignores it.
	 */
	readonly rebase?: boolean;
}

/** `env.fetch`'s answer: a sandbox's whole env, as Kantel has it now. */
export interface HostEnvAnswer {
	readonly env: { readonly [name: string]: string };
}

/** `sandbox.env`'s params (`HOST_FEATURES.sandboxEnv`): the sandbox's whole env from now (an empty one is none). */
export interface HostEnvParams {
	readonly sandboxId: string;
	readonly env: { readonly [name: string]: string };
}
