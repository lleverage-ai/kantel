/**
 * The connection between Kantel and a host: what is sent on it, how it opens (`hello`, `welcome`) and closes, its errors
 * and events, and the binary frames of its streams.
 */
import type { HostCapacity } from "./capacity.ts";
import type { HostEgressRecord, HostSigningRecord } from "./egress.ts";
import type { HostFacts, HostImageChannel } from "./hosts.ts";
import type { HostSandbox } from "./lifecycle.ts";
import type { HostMeshPeer, HostWelcomeMesh } from "./mesh.ts";
import type { HostMountStatus } from "./mounts.ts";
import type { HostUsageReport } from "./usage.ts";

/** Bumped on any incompatible change; Kantel refuses a host whose version it doesn't speak. */
export const HOST_PROTOCOL_VERSION = 1;

/** The host's credential was revoked or is unknown: the host stops, and doesn't reconnect. */
export const HOST_CLOSE_REVOKED = 4003;
/** A newer connection for the same host took over. */
export const HOST_CLOSE_REPLACED = 4008;
/** The host spoke out of turn, or a version Kantel doesn't speak. */
export const HOST_CLOSE_PROTOCOL = 4002;
/**
 * Nothing came from the host for longer than the heartbeat deadline (`HostHubOptions.heartbeatDeadlineMs`): the link is
 * taken as lost. The host reconnects, as after any close but a revocation.
 */
export const HOST_CLOSE_SILENT = 4009;

export const HOST_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/** The largest message a host reads from Kantel (`ws.SetReadLimit` in the host's `conn.go`): it drops the link past it. */
export const HOST_MESSAGE_LIMIT_BYTES = 64 * 1024 * 1024;

/**
 * How long after a gateway was last at a call to a host that call may still be under way there: a host carries one on
 * for ten minutes with no connection asking for it (`operationGrace`, apps/host/internal/agent/operations.go), from when
 * it finds the connection gone.
 */
export const HOST_UNASKED_MS = 12 * 60_000;

export interface HostMessage {
	readonly type:
		| "hello"
		| "welcome"
		| "heartbeat"
		| "usage"
		| "usage.ack"
		| "signing.ack"
		| "call"
		| "result"
		| "event"
		| "stream.close"
		| "stream.ack"
		| "mesh.peers"
		| string;
	readonly hello?: HostHello;
	readonly welcome?: HostWelcome;
	readonly heartbeat?: { readonly capacity: HostCapacity };
	/** For `usage`: one tick of the host's readings. */
	readonly usage?: HostUsageReport;
	readonly id?: string;
	readonly method?: string;
	readonly params?: unknown;
	/** On a call of Kantel's that changes something, its name for it (`HOST_FEATURES.operations`): carried out once. */
	readonly operationId?: string;
	/** On an operation asked again: the run of the host (`HostHello.run`) it was first sent to. */
	readonly run?: string;
	readonly result?: unknown;
	readonly error?: HostError;
	readonly event?: HostEvent;
	/** On an event: the call it is progress of. */
	readonly call?: string;
	readonly stream?: number;
	readonly reason?: string;
	/**
	 * For `stream.ack`: the bytes of a file or port stream its receiver has taken so far, the sandbox's of a write or of
	 * what a port is sent (host → Kantel), Kantel's reader's of a read or of what a port sends (Kantel → host). For
	 * `usage.ack` (Kantel → host): the `seq` of the newest usage tick taken, which covers every earlier one of the run.
	 * For `signing.ack` (Kantel → host): the `signingBatch` of the one batch whose decisions are all stored.
	 */
	readonly acked?: number;
	/**
	 * For `mesh.peers` (Kantel to host, `HOST_FEATURES.mesh`): the whole list of the host's mesh peers, sent whenever a
	 * member of its pool joins, leaves, is revoked or reports a new key or endpoints. The host makes its peers match it;
	 * an empty list is no peers.
	 */
	readonly peers?: readonly HostMeshPeer[];
}

export type HostErrorCode =
	| "not_found"
	| "invalid"
	| "conflict"
	/** A write that was only to be made where nothing is (`HOST_FEATURES.fileIfAbsent`): a file or a link is there. */
	| "exists"
	| "capacity"
	| "unavailable"
	| "internal"
	| "unsupported"
	| "timeout"
	/**
	 * A command with an ID whose call broke as its sandbox was stopped keeping its memory (a pause, or a move to another
	 * host that keeps it): the command carries on in that memory, and is followed by its ID (`sandbox.exec.get`)
	 * wherever the sandbox runs next. A host from before answers such a call with the error its guest connection broke
	 * with.
	 */
	| "suspended"
	/**
	 * An operation asked again (`HostMessage.operationId`) that this run of the host can't speak for: an earlier run was
	 * sent it, or its answer is no longer kept. Whether it was carried out isn't known.
	 */
	| "unknown_operation";

export interface HostError {
	readonly code: HostErrorCode | string;
	readonly message: string;
	/**
	 * Kantel's own mark, never the host's: the call was sent and no answer came (its link dropped, it timed out or was
	 * aborted, the replica holding the host lost it), so whether the host carried it out is unknown. Absent, the host
	 * answered, or the call never left.
	 */
	readonly unanswered?: boolean;
	/**
	 * A `sandbox.start` or `sandbox.resume` that failed after its host let go of the memory the sandbox was stopped with
	 * (`HOST_FEATURES.startMemoryDropped`): a rebase clears it before it relinks the root filesystem and boots, and a
	 * machine that wrote on its disks before it failed has left it behind. Absent, the memory is where it was.
	 */
	readonly memoryDropped?: boolean;
	/**
	 * A `sandbox.stop` that failed with the sandbox's machine down all the same, such as one whose snapshot couldn't be
	 * saved: `stopped`, or `paused` with its memory kept to resume. Absent, its machine may run, or its host is from before
	 * it said.
	 */
	readonly left?: "stopped" | "paused";
	/**
	 * Of a `not_found`: the host hasn't the snapshot asked for, or has lost its files, and not that a path isn't in it, so
	 * another host's copy may have it. Absent, it is the path, or the host is from before it said, and says so in its
	 * message alone.
	 */
	readonly noSnapshot?: boolean;
}

export interface HostHello {
	readonly hostId: string;
	readonly facts: HostFacts;
	readonly sandboxes: readonly HostSandbox[];
	readonly capacity: HostCapacity;
	/** Names this run of kantel-host (`HOST_FEATURES.operations`): what a call asked again was first sent to. */
	readonly run?: string;
}

export interface HostWelcome {
	readonly hostId: string;
	readonly heartbeatSeconds: number;
	/**
	 * The pool the host is in (`HostRecord.poolId`): it stamps the templates' root filesystems it makes or fetches with it
	 * (`HostObjectVersionHolding.pool`). Absent for a host in no pool yet.
	 */
	readonly poolId?: string;
	readonly desiredVersion?: string;
	/** With `{version}`, `{os}` and `{arch}` for the host to fill in. */
	readonly updateUrl?: string;
	/**
	 * Always empty: hosts keep no warm pools. Sent so a host from before they were removed ends any it still keeps
	 * (it reads `pools` as the warm machines wanted); a current host ignores it.
	 */
	readonly pools?: { readonly [pool: string]: never };
	readonly draining?: boolean;
	/**
	 * The host images Kantel wants hosts on (image patching): a host with automatic image updates on fetches them, checks
	 * their signature, and starts new sandboxes on them. Running and stopped sandboxes stay on theirs until a
	 * `sandbox.start` with `rebase`.
	 */
	readonly images?: HostImageChannel;
	/**
	 * This Kantel acknowledges usage ticks (`HOST_FEATURES.usageAcks`): once the gateway holding the host's connection
	 * has taken a tick into its series it answers `{ "type": "usage.ack", "acked": seq }`, covering that tick and every
	 * earlier one. A connection's first welcome decides it for the connection.
	 */
	readonly usageAcks?: boolean;
	/**
	 * This Kantel acknowledges Git signing decisions: once a batch (`HostEvent.signingBatch`) is stored it answers
	 * `{ "type": "signing.ack", "acked": signingBatch }`, until which the host keeps it, sending it again on its next
	 * connection, or after a while on this one. A connection's first welcome decides it for the connection. Without it (an
	 * older Kantel) a host is done with a batch once written.
	 */
	readonly signingAcks?: boolean;
	/**
	 * This Kantel carries forward omitted `stickyDisks`, `holdings` and `fetches` on heartbeats from the host's last
	 * report on this connection, so a host may omit unchanged holdings between periodic resyncs.
	 */
	readonly holdingsDelta?: boolean;
	/**
	 * This Kantel answers `secrets.fetch` with upstreams' credentials (`HOST_FEATURES.upstreamFetch`), so the host takes
	 * those an earlier one sent it off its disk.
	 */
	readonly upstreamFetch?: boolean;
	/**
	 * The host's place in its pool's mesh (`HOST_FEATURES.mesh`), sent only to a host with the feature in a pool with sync
	 * on, in every welcome: a welcome without it takes the host's mesh device down.
	 */
	readonly mesh?: HostWelcomeMesh;
	/**
	 * The control plane's Ed25519 public key for fetch grants (docs/design/disk-store.md, 2c), its 32 raw bytes in
	 * base64url: a host serves a peer's fetch only with a grant this key signed (`HostDiskLocateResult.grant`). Absent
	 * while the control plane has no grant key (sticky disks off, or no secrets key to keep one). The key that signs now,
	 * the first of `grantKeys`, for hosts from before rotation.
	 */
	readonly grantKey?: string;
	/**
	 * Every grant key a host accepts grants from now: the one that signs first, then one a rotation published (signing
	 * from its `from`), then those rotated out, each until its `until`. A host that reads it serves a grant signed by any
	 * of them (by the key its `kid` names) and keeps the list until a welcome brings another; one from before rotation
	 * reads only `grantKey`. Absent with `grantKey`.
	 */
	readonly grantKeys?: readonly HostGrantKey[];
}

/** A grant key a host accepts fetch grants from (`HostWelcome.grantKeys`). */
export interface HostGrantKey {
	/** Its ID, which a grant names as its `kid`. */
	readonly id: string;
	/** Its 32 raw bytes, in base64url. */
	readonly publicKey: string;
	/** For a key rotated out, when it stops being accepted, in milliseconds since the epoch. */
	readonly until?: number;
	/**
	 * For a key a rotation published, when it begins signing, in milliseconds since the epoch: a host accepts it already,
	 * and is sent its welcome again then, with it first.
	 */
	readonly from?: number;
}

export interface HostEvent {
	readonly kind: string;
	readonly sandbox?: HostSandbox;
	/** Base64, for `exec.output`. */
	readonly stdout?: string;
	readonly stderr?: string;
	/** For `HOST_EVENT_EXEC_MORE`: how much of each stream there is to read now; absent, none. */
	readonly stdoutBytes?: number;
	readonly stderrBytes?: number;
	readonly at: number;
	/** For `egress`: a batch, at most 100 records or 2 seconds' worth. */
	readonly egress?: readonly HostEgressRecord[];
	/** For `signing`: a batch of host-side Git signing audit records. */
	readonly signing?: readonly HostSigningRecord[];
	/** For `signing`: the batch's number on a connection with `signingAcks`, which asks for a `signing.ack` of it. */
	readonly signingBatch?: number;
	/** For `signing`: how many decisions the host let go of since it last said, for want of room. */
	readonly signingDropped?: number;
	/** For `sandbox.mounts` (`HOST_EVENT_MOUNTS`): the sandbox, and its mounts' statuses now. */
	readonly sandboxId?: string;
	readonly mounts?: readonly HostMountStatus[];
}

/**
 * The event of a `sandbox.egress`, `.env` or `.signing` call whose host has the change, an egress's rules in force: its
 * answer waits only for the sandbox's guest. The host sees to that from then on, though the call fails or the host
 * restarts. One from before it says nothing until its answer.
 */
export const HOST_EVENT_TAKEN = "change.taken";

/** A binary frame: the stream ID, then the payload. */
export function encodeStreamFrame(stream: number, payload: Uint8Array): Uint8Array {
	const frame = new Uint8Array(4 + payload.byteLength);
	new DataView(frame.buffer).setUint32(0, stream >>> 0, false);
	frame.set(payload, 4);
	return frame;
}

export function decodeStreamFrame(
	frame: Uint8Array,
): { readonly stream: number; readonly payload: Uint8Array } | undefined {
	if (frame.byteLength < 4) return undefined;
	const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	return { stream: view.getUint32(0, false), payload: frame.subarray(4) };
}

/** Whether a value read off the socket is a message at all; the fields are the sender's to get right. */
export function parseHostMessage(text: string): HostMessage | undefined {
	try {
		const value: unknown = JSON.parse(text);
		if (typeof value !== "object" || value === null || typeof (value as { type?: unknown }).type !== "string") {
			return undefined;
		}
		return value as HostMessage;
	} catch {
		return undefined;
	}
}
