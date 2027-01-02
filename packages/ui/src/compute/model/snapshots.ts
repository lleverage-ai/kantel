// Snapshots, and the files in one.

import { AUTOMATIC_SNAPSHOT_TTL_MS } from "@kantel/contracts";
import { DAY, HOUR, MINUTE } from "../../primitives/format.ts";
import type { SandboxBase } from "./images.ts";
import type { Sandbox, SandboxKind } from "./sandbox.ts";
import type { HistoryPage } from "./sandboxes.ts";

/**
 * Why a snapshot was taken: on a stop or pause, or asked for (`manual`). `periodic`, while it ran, is one the API may
 * name and doesn't take.
 */
export type SnapshotReason = "stop" | "manual" | "periodic";

/** When a sandbox's own snapshots are taken, and how long each is kept. */
export const HISTORY_TAKEN = `Taken when it stops, kept for ${AUTOMATIC_SNAPSHOT_TTL_MS / DAY} days`;

/** A snapshot in a sandbox's own history, kept for a while then dropped. */
export interface SandboxSnapshot {
	readonly id: string;
	readonly sandboxId: string;
	readonly takenAt: number;
	readonly reason: SnapshotReason;
	readonly sizeBytes: number;
	/** When it may be dropped: a sandbox's newest is kept past it. */
	readonly expiresAt?: number;
}

/** A snapshot saved under a name: kept until deleted, and new sandboxes start from it. */
export interface SavedSnapshot {
	readonly id: string;
	readonly name: string;
	readonly accountId: string;
	/** The sandbox it was saved from, if it still exists. */
	readonly sandboxId?: string;
	readonly sandboxName: string;
	readonly kind: SandboxKind;
	/** What it holds, in its saver's words. */
	readonly description?: string;
	/** Its saver's own labels, such as `git.base` for the commit a checkout in it is at. */
	readonly labels?: { readonly [key: string]: string };
	readonly createdAt: number;
	/** Who saved it: unknown for one saved before Kantel kept that. */
	readonly createdBy?: string;
	readonly sizeBytes: number;
	/** Sandboxes started from it. */
	readonly uses: number;
	/**
	 * The base image it was saved on. Sandboxes started from an outdated one start on the old base; a snapshot saved
	 * from a sandbox restarted on the latest refreshes it.
	 */
	readonly base?: SandboxBase;
	/**
	 * Whether it holds its sandbox's memory as well as its disk. A sandbox made from one that does is the machine it was
	 * saved from, whatever New sandbox's sliders say.
	 */
	readonly memory?: boolean;
	/** The vCPUs and memory of the microVM it was saved from, where the source says. */
	readonly machine?: { readonly vcpus: number; readonly memoryMb: number };
}

/**
 * A host a saved snapshot is on, as its hosts last reported: the one it was saved on first, then each with a copy or
 * fetching one. Kantel names only the hosts the viewer may know of: a shared host, for anyone but a super-admin, has
 * no ID or name.
 */
export interface SnapshotHost {
	readonly hostId?: string;
	/** Its name, where `hostId` is given. */
	readonly hostName?: string;
	/** `held`: the host has the snapshot's disk. `fetching`: it is copying it from another host. */
	readonly state: "held" | "fetching";
	/** Whether a sandbox made from it there restores its memory. Always false for a snapshot without memory. */
	readonly memory: boolean;
}

/** A file or folder in a snapshot. */
export interface SnapshotEntry {
	readonly name: string;
	/** From the snapshot's root, with no leading slash: `home/user/app/package.json`. */
	readonly path: string;
	readonly kind: "file" | "folder";
	readonly sizeBytes?: number;
	readonly modifiedAt?: number;
}

/** Where a part of a file starts, and the most it holds, in bytes. */
export interface FileRange {
	readonly offset: number;
	readonly length: number;
}

/**
 * A part of a file as read: its bytes from the range's offset, and the whole file's size. It may hold more than the
 * range asked for where the file can only be read whole (a snapshot's, up to 1 MiB).
 */
export interface FilePart {
	readonly bytes: Uint8Array;
	readonly size: number;
}

/** The largest file the API reads from a snapshot. */
export const SNAPSHOT_FILE_MAX_BYTES = 1024 * 1024;

/** A file the source won't read for a preview (a snapshot's over the API's 1 MiB): its name and size, no contents. */
export class FileTooLargeError extends Error {
	override readonly name = "FileTooLargeError";
	constructor(readonly size?: number) {
		super("This file is too big to show here.");
	}
}

/**
 * A folder or file the sandbox won't read: outside what it has (an isolate has only /workspace), or not there. Trying
 * again won't change it, so the browser says so in a line, never as an error to try again.
 */
export class FilesRefusedError extends Error {
	override readonly name = "FilesRefusedError";
}

/** There is a file where one was to be put, and nobody has said to replace it. */
export class FileThereError extends Error {
	override readonly name = "FileThereError";
}

/** How a file is put in a sandbox. */
export interface FileUpload {
	/** Replace a file that is there. Without it, one that is there is left, and `FileThereError` says so. */
	readonly replace: boolean;
	/** How many of its bytes have gone, as they go. */
	readonly onSent: (bytes: number) => void;
	/** Lets go of it: what was there stays, unless it had all arrived. */
	readonly signal: AbortSignal;
}

/** How a running sandbox is saved. */
export interface SaveSnapshotOptions {
	/**
	 * Keep its memory as well as its disk: a sandbox made from it carries on where it was, but only on the same machine.
	 * Absent: the disk alone.
	 */
	readonly memory?: boolean;
}

export interface SnapshotsSource {
	/** The account's saved snapshots. `show` gets those read so far, where they come in parts; `signal` aborts the read. */
	saved(
		accountId: string,
		show?: (soFar: readonly SavedSnapshot[]) => void,
		signal?: AbortSignal,
	): Promise<readonly SavedSnapshot[]>;
	/**
	 * The newest snapshot saved from a sandbox lost with its host that another host holds, so a new one can start from
	 * it: undefined where every saved snapshot was checked and none is elsewhere. Fails where it can't finish checking.
	 */
	survivor(
		sandbox: Pick<Sandbox, "id" | "accountId" | "hostId">,
		signal?: AbortSignal,
	): Promise<SavedSnapshot | undefined>;
	/** Each sandbox's own snapshots. Without its account, the sandbox is asked for that first. */
	history(sandboxId: string, accountId?: string): Promise<HistoryPage<SandboxSnapshot>>;
	save(sandboxId: string, name: string, options?: SaveSnapshotOptions): Promise<SavedSnapshot>;
	removeSaved(id: string): Promise<void>;
	removeSnapshot(id: string): Promise<void>;
	/** A folder in a snapshot, saved or historical: a part of its entries at a time, in any order. */
	list(snapshotId: string, path: string): Promise<HistoryPage<SnapshotEntry>>;
	/** A part of a file, read when it's opened. */
	read(snapshotId: string, path: string, range: FileRange): Promise<FilePart>;
	/** The largest file `read` gives (`SNAPSHOT_FILE_MAX_BYTES`). */
	readonly maxFileBytes: number;
	/**
	 * The kind of sandbox a snapshot is of, which says where its files start (an isolate's at /workspace), for a link to
	 * its files that doesn't say. Absent: such a link shows the whole of the snapshot from its root.
	 */
	kindOf?(snapshotId: string): Promise<SandboxKind>;
	/**
	 * The hosts a saved snapshot is on, or undefined where the source doesn't list them (a gateway from before it).
	 * Absent: a saved snapshot's menu doesn't offer Hosts.
	 */
	hosts?(snapshotId: string): Promise<readonly SnapshotHost[] | undefined>;
}

/** Whether a host other than the one `lost` holds a snapshot on `hosts`. An unnamed host alone may be the lost one. */
export const heldElsewhere = (hosts: readonly SnapshotHost[], lost: string | undefined): boolean => {
	const held = hosts.filter(({ state }) => state === "held");
	return held.length > 1 || held.some(({ hostId }) => hostId !== undefined && lost !== undefined && hostId !== lost);
};

/**
 * "in 3 days", under Expires, or nothing for one that isn't about to go, as one past its time is there because Kantel keeps
 * it. A sandbox's newest (`newest`, by ID) is kept for as long as it is that.
 */
export function snapshotLeftText(
	{ id, expiresAt }: Pick<SandboxSnapshot, "id" | "expiresAt">,
	newest: string | undefined,
	now: number,
): string | undefined {
	if (id === newest) return "Not while newest";
	return expiresAt === undefined ? undefined : untilText(expiresAt, now);
}

/** "Expires in 3 days", "Expires in 5h", "Expired". */
export function expiresText(expiresAt: number, now: number): string {
	const left = untilText(expiresAt, now);
	return left === undefined ? "Expired" : `Expires ${left}`;
}

/** "in 69 days", "in 5h", "in 3m": how long until `at`, or undefined once it has passed. */
export function untilText(at: number, now: number): string | undefined {
	const left = at - now;
	if (left <= 0) return undefined;
	if (left >= 2 * DAY) return `in ${Math.floor(left / DAY)} days`;
	if (left >= HOUR) return `in ${Math.floor(left / HOUR)}h`;
	return `in ${Math.max(1, Math.floor(left / MINUTE))}m`;
}
