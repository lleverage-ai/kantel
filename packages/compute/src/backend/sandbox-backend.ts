/**
 * The backend itself: what every one does, then what one may.
 */

import type { BackendUsageReport } from "../usage/usage-series.ts";
import type { BackendKeptCommands, ExecRequest, ExecResult } from "./commands.ts";
import type { BackendDiskSync, BackendStickyHoldings, CommittedStickyDisk } from "./disks.ts";
import type { BackendPolicyUpdates } from "./egress.ts";
import type {
	BackendFileEntry,
	BackendFileList,
	BackendFileParts,
	BackendFileStreams,
	FileRange,
	FileRead,
	FilesPage,
} from "./files.ts";
import type { BackendProcessList, SshGrant, UsageSample } from "./guest.ts";
import type { BackendCapabilities, BackendJoinedHosts, BackendScheduler } from "./hosts.ts";
import type { BootOptions, DestroyOptions, Placement, SandboxSpec } from "./lifecycle.ts";
import type { BackendMountRefresh } from "./mounts.ts";
import type { BackendMoves } from "./moves.ts";
import type { BackendSettling } from "./outcomes.ts";
import type { KeepSnapshotOptions, TakenSnapshot, TakeSnapshotOptions } from "./snapshots.ts";
import type { BuiltTemplate, TemplateBuildSpec, TemplateRuntime, TemplateSnapshotBytes } from "./templates.ts";
import type { UpgradedPlacement, UpgradeOutcome, UpgradeSpec } from "./upgrades.ts";

/**
 * What every backend does, then what one may: each of those whole, absent where the backend can't do it, so its callers
 * ask once. Paths are absolute (the control plane resolves relative ones against the user's home).
 */
export interface SandboxBackend {
	/** The types, sizes and hosts available now. */
	capabilities(): Promise<BackendCapabilities>;
	/**
	 * Whether one of its hosts is connected now (a sandbox's `hostReachable`); undefined for a host it doesn't have. Asked
	 * for the sandboxes of every answer, so a connected host is answered without a read.
	 */
	hostConnected(hostId: string): Promise<boolean | undefined>;
	/**
	 * Whether one of its hosts is connected, waiting a few seconds for one whose connection has just dropped: hosts are
	 * back in moments, and a call that needs one waits rather than fail.
	 */
	hostReached(hostId: string): Promise<boolean>;
	/**
	 * Places and boots a new machine. `createOutcomeUnknown` when its host was sent it and didn't answer
	 * (`settling` says what came of it).
	 */
	create(spec: SandboxSpec): Promise<Placement>;
	/**
	 * Boots a stopped, paused or errored sandbox fresh from a disk snapshot; a paused one's memory is let go. One that
	 * fails after letting go of it rejects with `bootDroppedMemory`'s error; any other failure kept it. One its host was
	 * sent and never answered rejects with `startOutcomeUnknown`'s: `settling` says what came of it. `resume` and
	 * `recover` reject with both as this does.
	 */
	start(sandboxId: string, options: BootOptions): Promise<Placement>;
	/**
	 * Image patching: whether a `start` with `rebase` (and `rebaseTo`) can land now, checked before a running sandbox is
	 * stopped for it. Rejects when it can't: the machine its disk is on isn't among `eligibleHosts`, doesn't patch
	 * images (`not_supported`), or isn't on `rebaseTo` yet (`unavailable`); never where a backend has no versioned images
	 * (a rebase there is a plain start). Answers whether the machine is running there, where its host says: a sandbox
	 * recorded as `error` may still be, and is stopped before the rebase's cold boot.
	 */
	prepareRebase(
		sandboxId: string,
		options: { readonly eligibleHosts: readonly string[]; readonly rebaseTo?: string },
	): Promise<{ readonly running?: boolean } | undefined>;
	/**
	 * Saves the disk as a snapshot and lets the machine go, or with `keepMemory` pauses it, keeping its memory too
	 * (`not_supported` where the type can't pause). Answers the disk snapshot taken. With `waitForHost`, a stop whose
	 * machine's host is away (not connected, or gone while it waited) waits a while for it to be back and is sent again,
	 * rather than failing `unavailable` at once. `egressRevision` is the sandbox's as the stop was begun: each boot has a
	 * later one, so a backend that orders them refuses (`conflict`) a stop that comes after the run it was for. One that
	 * fails with its machine down says so (`stopLeft`).
	 */
	stop(
		sandboxId: string,
		options: { readonly keepMemory: boolean; readonly waitForHost?: boolean; readonly egressRevision?: number },
	): Promise<TakenSnapshot>;
	/** Carries a paused sandbox on from its memory, or boots a stopped one from `fromSnapshot`. */
	resume(sandboxId: string, options: BootOptions): Promise<Placement>;
	/**
	 * Makes one new machine per target, each a copy of the source's snapshot `snapshot`, or of its live disk when absent
	 * (the source must be running then).
	 */
	fork(
		source: { readonly sandboxId: string; readonly snapshot?: string },
		targets: readonly SandboxSpec[],
	): Promise<Placement[]>;
	/** Restarts a sandbox's machine on its disk as it is (or on `fromSnapshot` when the disk is gone); memory is lost. */
	recover(sandboxId: string, options: BootOptions): Promise<Placement>;
	/**
	 * Lets the machine go for good; its snapshots are deleted separately.
	 */
	destroy(sandboxId: string, options?: DestroyOptions): Promise<void>;
	/**
	 * Makes an isolate a microVM with the same ID (`POST /sandboxes/{id}/upgrade`): a machine made as a create of `spec`
	 * (type `microvm`) would make it, running, with the isolate's `/workspace` in `UPGRADE_WORKSPACE` and `/workspace` a
	 * link to it; the isolate is let go only once the microVM runs with them. A stopped isolate's files are what it
	 * stopped with (`spec.fromSnapshot`, its stop's snapshot, where the backend keeps them there). Its own host does it
	 * where it can (`ISOLATE_UPGRADE_FEATURE`, in `spec.eligibleHosts`, with room); else the microVM goes on another host
	 * and the files are moved to it, up to `UPGRADE_MOVE_LIMITS`, the isolate held still meanwhile
	 * (`ISOLATE_FREEZE_FEATURE`). Rejects, with the isolate as it was, when the microVM can't be made or the files can't
	 * be moved; `upgradeOutcomeUnknown` when that isn't known (`settleUpgrade` says). Sent again with the same
	 * `operationId`, it answers the first's outcome. From a snapshot (`spec.intoSnapshot`) the microVM goes on the
	 * snapshot's host, as a create from it does: its own host when that holds it, else that host with the files moved
	 * there.
	 */
	upgrade(sandboxId: string, spec: UpgradeSpec, operationId: string): Promise<UpgradedPlacement>;
	/**
	 * The outcome of upgrade `operationId` (`upgrade`'s third argument), for one whose answer was lost: once one under
	 * way has ended, done with its microVM, or failed, rolled back (any microVM made for it deleted, the isolate as it
	 * was) so that it can't land later. Each upgrade is done at most once by its ID. Rejects `unavailable` while it can't
	 * be told (the host away).
	 */
	settleUpgrade(sandboxId: string, operationId: string): Promise<UpgradeOutcome>;
	/** Runs a command line and answers when it ends, or at its timeout. */
	exec(sandboxId: string, request: ExecRequest): Promise<ExecResult>;
	/**
	 * Kills a running command by its `ExecRequest.commandId`, and what it started. It throws `not_supported` where the
	 * sandbox can't stop a command (a host too old).
	 */
	killCommand(sandboxId: string, commandId: string): Promise<void>;
	/** Reads a file, or with a range, at most `range.length` bytes of it from `range.offset`. */
	readFile(sandboxId: string, path: string, range?: FileRange): Promise<FileRead>;
	/** Writes a file, making its directories, replacing what was there. */
	writeFile(
		sandboxId: string,
		path: string,
		content: Uint8Array,
		mode?: number,
		/**
		 * `fence`: an environment set-up's (`StoredSandbox.provisionFence`); a host drops a write below one it has taken.
		 * `piece`: with a fence, the piece of set-up it is part of (`ProvisionWork.id`): a host that has that piece's write of
		 * the path already leaves the file as it is, and answers as if it had written it. One from before it writes it again.
		 * `base64`: canonical standard base64 of `content` already validated by the caller, so a host backend can pass it
		 * straight through without re-encoding.
		 * `ifAbsent`: only where nothing is, decided as the file is put in place. A file or a link there is refused with
		 * `fileThere`, a directory `conflict`; `not_supported`, with nothing written, where the sandbox's host can't.
		 */
		options?: {
			readonly fence?: number;
			readonly piece?: string;
			readonly base64?: string;
			readonly ifAbsent?: boolean;
		},
	): Promise<BackendFileEntry>;
	/** Deletes a file, or a directory and everything in it. */
	deleteFile(sandboxId: string, path: string): Promise<void>;
	/** A folder's entries: `page` of them, or all, which a backend may answer whatever it is asked. */
	listFiles(sandboxId: string, path: string, page?: FilesPage): Promise<BackendFileList>;
	/**
	 * Takes a snapshot of a running sandbox's disk without stopping it, and its memory too with `memory` where the
	 * backend can keep it (`TakenSnapshot.memory` says whether it did).
	 */
	takeSnapshot(sandboxId: string, options?: TakeSnapshotOptions): Promise<TakenSnapshot>;
	/**
	 * Keeps what a snapshot holds (`ref`, an automatic one: a stop's or a history entry) as a snapshot of its own, under
	 * a new ref, without taking it again: a saved snapshot of a stopped sandbox. The new ref's bytes outlast whatever the
	 * backend does with automatic snapshots (a host prunes them, and removes them with their sandbox), and deleting
	 * either ref leaves the other. `ref` stays as it was. The answer's `memory` is whether the new ref holds memory (an
	 * older automatic snapshot may have lost its own); absent, as `ref` does. It throws `not_found` once `ref`'s bytes are
	 * gone. Answering `undefined` (a host too old to keep a copy): the saved snapshot shares its source's ref, and goes
	 * when the host drops the source's bytes; nothing is reserved for it.
	 */
	keepSnapshot(ref: string, options?: KeepSnapshotOptions): Promise<TakenSnapshot | undefined>;
	/**
	 * The full size of each snapshot on a host now (all its files, shared ones included), by ref: what the periodic
	 * refresh reads (`snapshot.list`), asked for when a host's limit on saved bytes must count a save recorded before
	 * full sizes were (`savedBytesOver`). `undefined` when the host doesn't measure its snapshots, whose recorded sizes
	 * then count no file for one holder only. Throws when the host can't answer.
	 */
	snapshotSizes(hostId: string): Promise<ReadonlyMap<string, number> | undefined>;
	/** As `listFiles`, in a snapshot. Rejects with `snapshotNotHeld`'s where the host `ref` names hasn't the snapshot. */
	listSnapshotFiles(ref: string, path: string, page?: FilesPage): Promise<BackendFileList>;
	/** A file of a snapshot and its size, without its bytes where it is larger than `maxBytes`. Rejects as `listSnapshotFiles`. */
	readSnapshotFile(ref: string, path: string, maxBytes: number): Promise<FileRead>;
	deleteSnapshot(ref: string): Promise<void>;
	/**
	 * Gives a port its URL through the host's tunnel. Unless public, the URL carries a token, shown only in this answer.
	 * `grantee` (in this and the `open*` calls) names who asked, as `encodeGrantee` writes it, so a relay can end the
	 * access once theirs ends (`ComputeService.stillAllowed`). `ifAbsent`: only when the port isn't exposed already; one
	 * that is stays as it is (its access, token and grantee) and the call is refused (`conflict`), as a fork copying its
	 * source's ports asks, so it never replaces one exposed by hand meanwhile. `createdAt` is when the exposure it answers
	 * was made, where it keeps that: another for each new one, which is how a sandbox's record says which it lists.
	 */
	exposePort(
		sandboxId: string,
		port: number,
		options: {
			readonly public: boolean;
			readonly subdomain: string;
			readonly grantee?: string;
			readonly ifAbsent?: boolean;
		},
	): Promise<{ readonly url: string; readonly createdAt?: number }>;
	hidePort(sandboxId: string, port: number): Promise<void>;
	openSsh(
		sandboxId: string,
		options: { readonly publicKey?: string; readonly ttlMinutes: number; readonly grantee?: string },
	): Promise<SshGrant>;
	openDesktop(
		sandboxId: string,
		options: { readonly viewOnly: boolean; readonly ttlMinutes: number; readonly grantee?: string },
	): Promise<{ readonly url: string; readonly embedUrl: string }>;
	/**
	 * The browser's live view and CDP URLs. `url` shows the browser alone, apart from the desktop, where the sandbox's
	 * machine runs it on a surface of its own, as the backend finds it on that machine now (a report kept from another
	 * boot of its image can be stale); else the desktop it runs on. The answer's `surface` says which (absent: `desktop`).
	 */
	openBrowser(
		sandboxId: string,
		options: { readonly viewOnly: boolean; readonly ttlMinutes: number; readonly grantee?: string },
	): Promise<{ readonly url: string; readonly cdpUrl: string; readonly surface?: "browser" | "desktop" }>;
	/**
	 * A CPU and memory reading of a running sandbox, read when asked: the fallback for a host that doesn't send its
	 * readings (`ComputeService.recordUsage`) yet. `signal` ends the lookup and call when the caller stops waiting.
	 */
	usage(sandboxId: string, signal?: AbortSignal): Promise<UsageSample>;
	/**
	 * The sandbox's env changed (an environment attached or detached): the host keeps the new one, and a running
	 * microVM's guest rewrites its env file so new shells see it. A host too old for it does nothing: the sandbox gets it
	 * when it next boots. `taken` is called, where the host says so before its answer, once only the guest is left.
	 */
	updateEnv(sandboxId: string, env: { readonly [name: string]: string }, taken?: () => void): Promise<void>;
	/** The runtime of each host that can build and boot template snapshots, one entry a host. */
	templateRuntimes(): Promise<TemplateRuntime[]>;
	/**
	 * Builds a template snapshot on `spec.hostId`; rejects with why when the build or its setup fails, and `exhausted`
	 * when the host has no room for the build now (it is tried again later).
	 */
	buildTemplate(spec: TemplateBuildSpec): Promise<BuiltTemplate>;
	/**
	 * Deletes a template snapshot's bytes from its host, resolving once they are gone, or were never there. Never a user
	 * snapshot's (`deleteSnapshot`).
	 */
	deleteTemplateSnapshot(bytes: TemplateSnapshotBytes): Promise<void>;
	/** Makes a running sandbox's copy of a sticky disk the disk's `version`, on its host (`sticky.commit`). */
	commitStickyDisk(sandboxId: string, diskId: string, version: string): Promise<CommittedStickyDisk>;
	/**
	 * Deletes a sticky disk's versions from every connected host that runs sticky disks; idempotent. Answers the hosts
	 * that may hold some still: those away, and those the delete failed on. One revoked is never asked nor named.
	 */
	deleteStickyDisk(diskId: string): Promise<readonly string[]>;
	/** What each connected host last reported holding of sticky disks. The catalogue keeps every version of one not here. */
	stickyHoldings(): Promise<readonly BackendStickyHoldings[]>;
	/** Absent: creates and boots are always answered (the stub), and one left starting stays as it is. */
	readonly settling?: BackendSettling;
	/** Absent: sandboxes don't move here (`not_supported`). */
	readonly moves?: BackendMoves;
	/** Absent: it has one host, always there, which is never lost (the stub). */
	readonly scheduler?: BackendScheduler;
	/** Absent: no host joins it (the stub), so there is nothing to tell one, and none is updated from here. */
	readonly joinedHosts?: BackendJoinedHosts;
	/** Absent: hosts don't sync. */
	readonly diskSync?: BackendDiskSync;
	/** Absent: a sandbox has what it was booted with until it next boots, and nothing holds its protected values. */
	readonly policyUpdates?: BackendPolicyUpdates;
	/** Absent: a command's result and output are what its `exec` answers, and no more. */
	readonly keptCommands?: BackendKeptCommands;
	/** Absent: files aren't streamed, nor archives extracted. */
	readonly fileStreams?: BackendFileStreams;
	/** Absent: files aren't written in parts. */
	readonly fileParts?: BackendFileParts;
	/**
	 * A running sandbox's `limit` busiest processes. It throws `not_supported` where the sandbox can't list them (an
	 * isolate, a host or guest agent too old). Absent: no sandbox of the backend's lists them.
	 */
	processes?(sandboxId: string, limit: number): Promise<BackendProcessList>;
	/**
	 * Brings a running sandbox's bucket mounts up to date with their buckets: it resolves only once each one at `path`
	 * (every bucket mount without it) shows the sandbox a listing that began after the call, with each mount's status
	 * then. A listing that fails, or a sandbox that doesn't take it, throws `unavailable` naming the mount; a bundle at
	 * `path` is `invalid`, and a host that can't promise any of that `not_supported`. Absent: no sandbox of the
	 * backend's can.
	 */
	refreshMounts?(sandboxId: string, path?: string): Promise<BackendMountRefresh[]>;
	/**
	 * The ticks a backend with no host to send them makes itself (the stub): one report per host for each tick after
	 * `since` up to `until`, oldest first, as a host would have sent them. Absent: its hosts send their own.
	 */
	usageReports?(since: number, until: number): Promise<BackendUsageReport[]>;
}
