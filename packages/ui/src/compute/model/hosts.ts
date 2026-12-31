// Hosts and their pools: the deployment's, for a super-admin, and an account's own.

import type { Status } from "../../tokens/tokens.ts";
import type { SandboxKind } from "./sandbox.ts";
import type { UsageRead } from "./sandboxes.ts";

export type HostState = "online" | "draining" | "offline" | "joining";

export interface Host {
	readonly id: string;
	readonly name: string;
	readonly state: HostState;
	readonly arch: "x86_64" | "aarch64";
	readonly os: string;
	/** The host agent's version. */
	readonly version: string;
	/** The version it should be on, when it runs an older one: it's out of date. */
	readonly updateAvailable?: string;
	/** An update asked for that it hasn't come back on yet: the version, and when it was asked for. */
	readonly updating?: { readonly version: string; readonly since: number };
	/** How its last update failed: the version it was to move to, why, and when. */
	readonly updateFailed?: { readonly version: string; readonly reason: string; readonly at: number };
	readonly vcpus: number;
	readonly memoryGb: number;
	readonly diskGb: number;
	/** What's in use now. */
	readonly used: { readonly vcpus: number; readonly memoryGb: number; readonly diskGb: number };
	/** How many sandboxes it has. Kantel doesn't count them by type. */
	readonly sandboxes: number;
	/** Can run microVMs: /dev/kvm is there. */
	readonly kvm: boolean;
	/** MicroVMs on it get /dev/kvm of their own. */
	readonly nestedVirtualisation: boolean;
	/** Each VM's process runs as a user of its own. Absent when it runs no VMs or hasn't said; only false is shown. */
	readonly vmsConfined?: boolean;
	/** The deployment puts no new microVM on it: it's shared, and hasn't said its VMs are confined. */
	readonly refusesNewMicrovms?: boolean;
	readonly labels: Readonly<Record<string, string>>;
	readonly lastSeenAt: number;
	readonly joinedAt: number;
	/** The join token it joined with (`HostJoin.id`). Absent from one that joined before the control plane kept it. */
	readonly joinTokenId?: string;
	/** What takes the space on its disk, as it last measured it. Absent until it has. */
	readonly disk?: HostDisk;
	/** Its memory, as it last reported it. Absent from an older host agent, or one not connected. */
	readonly memory?: HostMemory;
	/** The most bytes of saved snapshots each account may keep on it. Absent: no limit. */
	readonly savedSnapshotLimitBytes?: number;
	/** The pool it is in (`Pool`). Absent from a host the control plane hasn't put in one yet: its owner's default. */
	readonly poolId?: string;
	/**
	 * The account whose own host it is, which runs only that account's sandboxes and is in that account's pools. Absent
	 * from a deployment's shared host.
	 */
	readonly accountId?: string;
	/**
	 * How it reaches the other hosts of its pool over the pool's mesh, as it last reported it. Absent when it has no mesh
	 * (its pool's sync is off, or an older host agent) or isn't connected.
	 */
	readonly mesh?: HostMesh;
	/** How far its last move of every sandbox off it has got (`HostEvacuation`). Absent: it has had none. */
	readonly evacuation?: HostEvacuationProgress;
}

/**
 * `running`: its sandboxes are being moved off, two at a time. `done`: each moved, or was skipped with its reason.
 * `failed`: it ended with a move that failed, or couldn't carry on. `stopped`: the host was undrained.
 */
export type HostEvacuationState = "running" | "done" | "failed" | "stopped";

/** A host's evacuation in counts: how many sandboxes moved, are still to go, were skipped and failed. */
export interface HostEvacuationProgress {
	readonly state: HostEvacuationState;
	/** Why it failed or stopped, where that wasn't one sandbox's move. */
	readonly reason?: string;
	readonly startedAt: number;
	readonly endedAt?: number;
	readonly moved: number;
	/** Still to move, or moving now. */
	readonly remaining: number;
	readonly skipped: number;
	readonly failed: number;
}

/**
 * One sandbox of an evacuation. `waiting`: its turn hasn't come. `moving`: its move is under way (`phase`). `moved`: on
 * `hostId` now. `skipped`: it can't move (`reason`). `failed`: its move failed (`reason`), and it's where it was.
 */
export interface HostEvacuationSandbox {
	readonly id: string;
	/** Absent where the viewer may not see the sandbox. */
	readonly name?: string;
	readonly kind: SandboxKind;
	readonly state: "waiting" | "moving" | "moved" | "skipped" | "failed";
	/** Where its move has got (`movePhaseText`), while it moves. */
	readonly phase?: string;
	/** The host it moved to. */
	readonly hostId?: string;
	/** Moved with its memory, so its programs carried on; false, it restarted there. */
	readonly keptMemory?: boolean;
	/** Why it was skipped, why its move failed, or why it restarted. */
	readonly reason?: string;
}

/**
 * Moving every sandbox off a draining host, so it can be updated, resized or retired without anyone losing one: each to
 * another host in its pool, two at a time, as a move does by default.
 */
export interface HostEvacuation extends HostEvacuationProgress {
	readonly sandboxes: readonly HostEvacuationSandbox[];
}

/**
 * A set of an account's hosts (or of the deployment's shared hosts), each host in exactly one. Every account starts
 * with one named `default`. New hosts join the default pool unless their join names another.
 */
export interface Pool {
	readonly id: string;
	/** Lower-case letters, digits and dashes, unique among its owner's pools. */
	readonly name: string;
	/** Its owner's default pool: where a host joins, and a sandbox goes, naming no pool. */
	readonly default: boolean;
	/** How many hosts are in it. */
	readonly hosts: number;
	readonly createdAt: number;
}

/** A pool's name as the API takes it: lower-case letters, digits and dashes, starting and ending with a letter or digit. */
export const POOL_NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Reads and changes the pools hosts are in. */
export interface PoolsSource {
	/** Every pool, the default among them. */
	list(): Promise<readonly Pool[]>;
	/** An empty pool; refused when the name is taken. */
	create(name: string): Promise<Pool>;
	rename(id: string, name: string): Promise<Pool>;
	/** Makes it the default, in place of the one that was. */
	makeDefault(id: string): Promise<Pool>;
	/** Only an empty pool that isn't the default: refused otherwise, with the reason. */
	remove(id: string): Promise<void>;
}

/** A host's place on its pool's mesh: its own address there, and each peer as it reaches it. */
export interface HostMesh {
	readonly address: string;
	readonly peers: readonly HostMeshPeer[];
}

/**
 * One mesh peer as a host reaches it. `path`: `direct` (a handshake in the last 3 minutes) or `none` (none since); a newer
 * host may say another. `endpoint`: the address and port it uses now. `lastHandshake`: when it last completed one, absent
 * before the first. `rttMs`: the round trip of its last probe, absent when that got no answer.
 */
export interface HostMeshPeer {
	readonly hostId: string;
	readonly path: string;
	readonly endpoint?: string;
	readonly lastHandshake?: number;
	readonly rttMs?: number;
}

/**
 * How old a peer's last handshake may be before the peer counts as unreachable whatever its path says: the host's own
 * 3 minutes, plus a heartbeat or two for the report to reach the page.
 */
export const MESH_HANDSHAKE_STALE_MS = 5 * 60_000;

/**
 * Whether a host reaches a peer, as far as its last report says: a path other than `none`, and a handshake no older than
 * `MESH_HANDSHAKE_STALE_MS`. A peer it never shook hands with isn't reached.
 */
export function meshPeerReachable(peer: HostMeshPeer, now: number): boolean {
	return (
		peer.path !== "none" && peer.lastHandshake !== undefined && now - peer.lastHandshake <= MESH_HANDSHAKE_STALE_MS
	);
}

/**
 * A host's memory, in MiB. `reserved`: what its sandboxes were given; `committed`: what its microVMs count for when it
 * admits by use (each its recent peak plus headroom); `guestUsed`: what their guests use; `resident`: what they hold of
 * the machine, page cache included. `mode` says which it admits by, `state` how short of memory it is.
 */
export interface HostMemory {
	readonly mode: "reserved" | "used";
	readonly state: "ok" | "tight" | "refusing" | "critical";
	readonly totalMiB: number;
	readonly reserveMiB: number;
	readonly capacityMiB: number;
	readonly reservedMiB: number;
	readonly committedMiB: number;
	readonly guestUsedMiB: number;
	readonly residentMiB: number;
	readonly availableMiB: number;
	readonly swapUsedMiB: number;
	readonly pressureSome: number;
	readonly pressureFull: number;
	readonly maxRatio: number;
}

/**
 * What takes the space on a host's disk, in bytes, each file counted once: memory a stop's snapshot shares with its
 * sandbox counts for the sandbox. `other` is the rest of what's used: the operating system, logs, other programs.
 */
export interface HostDisk {
	readonly totalBytes: number;
	readonly usedBytes: number;
	readonly savedSnapshots: number;
	readonly automaticSnapshots: number;
	readonly sandboxes: number;
	readonly images: number;
	readonly templates: number;
	readonly bundles: number;
	readonly other: number;
	readonly measuredAt: number;
}

/** What a machine needs to be a host, wherever the console offers to add one: the installer refuses one without KVM. */
export const HOST_NEEDS = "A Linux machine with KVM and outbound HTTPS. It dials out, so it needs no open ports.";

/** A one-time join token, with the command that uses it. */
export interface HostJoin {
	/** The token's ID, which the host that joins with it has too (`Host.joinTokenId`). */
	readonly id: string;
	readonly token: string;
	readonly expiresAt: number;
	/** The one-line command to run on the new host. */
	readonly command: string;
}

/** Where hosts reach the control plane: the address in every join command. */
export interface PublicUrl {
	readonly publicUrl: string;
	/** A super-admin set it in the console, ahead of the deployment's own. */
	readonly setHere: boolean;
	/** The deployment's own, which clearing the console's goes back to. */
	readonly deploymentUrl: string;
	/** Only a host on the same machine can reach it: `127.0.0.1`, `localhost`. */
	readonly loopback: boolean;
}

/** Reads and sets where hosts reach the control plane: a super-admin's. */
export interface PublicUrlSource {
	get(): Promise<PublicUrl>;
	/** An http(s) origin, or null for the deployment's own. */
	set(url: string | null): Promise<PublicUrl>;
}

export interface HostsSource {
	list(): Promise<readonly Host[]>;
	/** A host's CPU, memory and disk every few seconds, for the live graphs. Absent: a row shows what's allocated. */
	readonly usage?: UsageRead;
	/** Where hosts reach the control plane, when this person may change it: the deployment's hosts, a super-admin's. */
	readonly publicUrl?: PublicUrlSource;
	/** A join token for a new host, and the command with it in. */
	join(input: {
		readonly name?: string;
		readonly labels?: Readonly<Record<string, string>>;
		/** The pool's ID. Absent: the default pool. */
		readonly pool?: string;
	}): Promise<HostJoin>;
	/** Stops new sandboxes landing on it; running ones keep running. */
	drain(id: string): Promise<Host>;
	undrain(id: string): Promise<Host>;
	/** Revokes its credential: it's cut off at once, and its sandboxes can't be reached until it joins again. */
	remove(id: string): Promise<void>;
	/**
	 * Updates its host agent to `updateAvailable`: it fetches the release, checks it and restarts, its sandboxes running
	 * on. Answers the host with `updating` set. Absent: hosts aren't updated from the console.
	 */
	update?(id: string): Promise<Host>;
	/**
	 * Reads Kantel's latest kantel-host release again now, rather than within the hour, so hosts behind a release just
	 * published show Update at once: the deployment's hosts, a super-admin's. Answers the latest version it knows.
	 * Absent: no Check for updates.
	 */
	checkForUpdates?(): Promise<{ readonly checked: boolean; readonly latestVersion?: string }>;
	/**
	 * Sets the most bytes of saved snapshots each account may keep on the host, or `null` for no limit: a save past it is
	 * refused. Absent: the limit isn't set from the console.
	 */
	setSnapshotLimit?(id: string, bytes: number | null): Promise<Host>;
	/** The pools the hosts are in. Absent: the page lists the hosts without them. */
	readonly pools?: PoolsSource;
	/**
	 * Moves a host to another pool. Only a draining host with no sandboxes moves; any other is refused with the reason.
	 * It stays draining: undrain it once it should take sandboxes. Absent: hosts aren't moved from the console.
	 */
	move?(id: string, poolId: string): Promise<Host>;
	/**
	 * Drains the host, where it isn't draining, and moves every sandbox off it (`HostEvacuation`); one under way is
	 * answered as it is. Absent: sandboxes aren't moved off hosts from the console.
	 */
	evacuate?(id: string): Promise<HostEvacuation>;
	/** The host's last evacuation, or undefined when it has had none. */
	evacuation?(id: string): Promise<HostEvacuation | undefined>;
}

export const HOST_STATE_STATUS: Readonly<Record<HostState, Status>> = {
	online: "done",
	draining: "waiting",
	offline: "error",
	joining: "working",
};

export const HOST_STATE_LABELS: Readonly<Record<HostState, string>> = {
	online: "Online",
	draining: "Draining",
	offline: "Offline",
	joining: "Joining",
};

/** The part of a capacity in use, 0 to 1. */
export const usedShare = (used: number, total: number): number => (total <= 0 ? 0 : Math.min(1, used / total));
