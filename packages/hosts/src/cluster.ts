/**
 * Several gateway replicas behind one load balancer. A host holds one WebSocket, to whichever replica the balancer gave
 * it; a call for that host (a sandbox's command, a port stream for a desktop, SSH or an exposed port) may arrive at any
 * replica. So each replica records, in the shared database, the hosts whose connection it holds, and a call for a
 * host held elsewhere goes to the replica that holds it, over HTTP and WebSocket between replicas.
 *
 * - `compute_gateway_replicas`: each live replica's address and its Ed25519 public key, refreshed every
 *   `heartbeatMs`. A replica not seen for `staleMs` is gone: what it held is not routed to.
 * - `compute_host_owners`: which replica holds each host's connection, with an epoch that grows with each claim. A
 *   replica releases only the claim it made, so a late close of an old connection never erases a newer one; a replica
 *   that finds its host claimed by another live replica closes its own (stale) connection, and the host reconnects.
 *
 * Replicas sign what they send each other with the private key only they hold (never stored); the receiver checks it
 * against the public key the sender registered, that it was the replica the request was signed for, the time, and a
 * nonce it has not seen. No shared secret is kept
 * anywhere. A replica serves a peer's call only for a host connected to it, so calls never bounce between replicas.
 *
 * Nothing here is Node-only: the transport between replicas is the gateway's (`PeerTransport`).
 */
import { base64urlToBytes, bytesToBase64url } from "@kantel/contracts";
import type { SqlDriver } from "@kantel/sql";
import { sqlNumber } from "@kantel/sql";
import { HostCallError } from "./host-call-error.ts";
import type { HostHub } from "./hub.ts";
import { beforeSend, type CallOptions } from "./hub-calls.ts";
import type { OpenOptions, PortSink, PortStream } from "./hub-streams.ts";
import { HOST_CLOSE_REVOKED, type HostWelcome } from "./protocol.ts";
import { hostIsntSql } from "./store.ts";

export { refusedWith, type SaidRefusal, saidRefusal, sentForIn } from "./send-rules.ts";

export interface ReplicaRecord {
	readonly id: string;
	/** Where other replicas reach it, such as `http://10.0.3.7:8080`. */
	readonly url: string;
	/** Its Ed25519 public key, raw, base64url. */
	readonly publicKey: string;
	readonly startedAt: number;
	readonly heartbeatAt: number;
}

export interface HostOwner {
	readonly hostId: string;
	readonly replicaId: string;
	readonly epoch: number;
	readonly claimedAt: number;
}

/** Every replica there is a record of, seen lately or not, and every host held. */
export interface ClusterState {
	readonly replicas: readonly ReplicaRecord[];
	/** `revoked`: one the replica that asks holds, whose record says it is revoked. */
	readonly owners: readonly (HostOwner & { readonly revoked?: true })[];
}

export interface ClusterStore {
	/** Inserts or refreshes a replica, and answers the cluster as it is with it: one statement in Postgres. */
	putReplica(replica: ReplicaRecord): Promise<ClusterState>;
	getReplica(id: string): Promise<ReplicaRecord | undefined>;
	/** Forgets a replica, and ends its claims (`releaseHost`). */
	removeReplica(id: string): Promise<void>;
	/** Forgets replicas not seen since `before`, and ends their claims. */
	sweepReplicas(before: number): Promise<void>;
	/** Records that `replicaId` holds the host now; resolves the claim's epoch, above every one the host has had. */
	claimHost(hostId: string, replicaId: string, now: number): Promise<number>;
	/** Ends the claim, if it is still this one: nobody holds the host, whose epoch is kept. */
	releaseHost(hostId: string, replicaId: string, epoch: number): Promise<void>;
	/** The epoch of a host's last claim, ended or not. */
	lastEpoch(hostId: string): Promise<number | undefined>;
	/** Who holds a host, with their record while there is one. */
	getOwner(hostId: string): Promise<(HostOwner & { readonly replica?: ReplicaRecord }) | undefined>;
}

/** What a host nobody holds has for its replica: its epoch is kept, so a later claim is never taken for an earlier one. */
const NOBODY = "";

export function createMemoryClusterStore(): ClusterStore {
	const replicas = new Map<string, ReplicaRecord>();
	const owners = new Map<string, HostOwner>();
	const forgetHostsOf = (replicaId: string) => {
		for (const [hostId, owner] of owners) {
			if (owner.replicaId === replicaId) owners.set(hostId, { ...owner, replicaId: NOBODY });
		}
	};
	return {
		async putReplica(replica) {
			replicas.set(replica.id, { ...replica });
			return structuredClone({
				replicas: [...replicas.values()],
				owners: [...owners.values()].filter((owner) => owner.replicaId !== NOBODY),
			});
		},
		async getReplica(id) {
			const replica = replicas.get(id);
			return replica === undefined ? undefined : { ...replica };
		},
		async removeReplica(id) {
			replicas.delete(id);
			forgetHostsOf(id);
		},
		async sweepReplicas(before) {
			for (const [id, replica] of replicas) {
				if (replica.heartbeatAt < before) {
					replicas.delete(id);
					forgetHostsOf(id);
				}
			}
		},
		async claimHost(hostId, replicaId, now) {
			const epoch = (owners.get(hostId)?.epoch ?? 0) + 1;
			owners.set(hostId, { hostId, replicaId, epoch, claimedAt: now });
			return epoch;
		},
		async releaseHost(hostId, replicaId, epoch) {
			const owner = owners.get(hostId);
			if (owner?.replicaId === replicaId && owner.epoch === epoch) {
				owners.set(hostId, { ...owner, replicaId: NOBODY });
			}
		},
		async lastEpoch(hostId) {
			return owners.get(hostId)?.epoch;
		},
		async getOwner(hostId) {
			const owner = owners.get(hostId);
			if (owner === undefined || owner.replicaId === NOBODY) return undefined;
			const replica = replicas.get(owner.replicaId);
			return { ...owner, ...(replica === undefined ? {} : { replica: { ...replica } }) };
		},
	};
}

/** The cluster's tables, for SQLite and Postgres alike. */
export function clusterSchema(dialect: SqlDriver["dialect"]): string[] {
	const real = dialect === "postgres" ? "DOUBLE PRECISION" : "REAL";
	return [
		`CREATE TABLE IF NOT EXISTS compute_gateway_replicas (
			id TEXT PRIMARY KEY,
			url TEXT NOT NULL,
			public_key TEXT NOT NULL,
			started_at ${real} NOT NULL,
			heartbeat_at ${real} NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS compute_host_owners (
			host_id TEXT PRIMARY KEY,
			replica_id TEXT NOT NULL,
			epoch INTEGER NOT NULL,
			claimed_at ${real} NOT NULL
		)`,
		"CREATE INDEX IF NOT EXISTS compute_host_owners_replica ON compute_host_owners (replica_id)",
	];
}

const replicaOf = (row: Record<string, unknown>): ReplicaRecord => ({
	id: String(row.id),
	url: String(row.url),
	publicKey: String(row.public_key),
	startedAt: sqlNumber(row.started_at),
	heartbeatAt: sqlNumber(row.heartbeat_at),
});

const ownerOf = (row: Record<string, unknown>): HostOwner => ({
	hostId: String(row.host_id),
	replicaId: String(row.replica_id),
	epoch: sqlNumber(row.epoch),
	claimedAt: sqlNumber(row.claimed_at),
});

/** The cluster's state in SQL. Run `migrateRelay` (which makes these tables too) and `migrateHosts` first. */
export function createSqlClusterStore(driver: SqlDriver): ClusterStore {
	const put = `INSERT INTO compute_gateway_replicas (id, url, public_key, started_at, heartbeat_at) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (id) DO UPDATE SET url = excluded.url, public_key = excluded.public_key,
			heartbeat_at = excluded.heartbeat_at`;
	// The text first: a record is parsed only where it says so somewhere, perhaps in a label.
	const revoked = `host.data LIKE '%"revoked":true%' AND NOT (${hostIsntSql(driver.dialect, "host", "revoked")})`;
	const state = `SELECT id, url, public_key, started_at, heartbeat_at,
			NULL AS host_id, NULL AS replica_id, NULL AS epoch, NULL AS claimed_at, NULL AS revoked
			FROM compute_gateway_replicas
		UNION ALL SELECT NULL, NULL, NULL, NULL, NULL, host_id, replica_id, epoch, claimed_at,
			CASE WHEN replica_id = ?
				THEN (SELECT CASE WHEN ${revoked} THEN 1 END FROM compute_hosts host WHERE host.id = host_id) END
			FROM compute_host_owners WHERE replica_id <> ?`;
	return {
		async putReplica(replica) {
			const written = [replica.id, replica.url, replica.publicKey, replica.startedAt, replica.heartbeatAt];
			let rows: Record<string, unknown>[];
			if (driver.dialect === "postgres") {
				rows = await driver.query(`WITH put AS (${put}) ${state}`, [...written, replica.id, NOBODY]);
			} else {
				// SQLite writes nothing in a WITH.
				await driver.query(put, written);
				rows = await driver.query(state, [replica.id, NOBODY]);
			}
			// Postgres's read is of what was there before its own write.
			const others = rows.filter((row) => row.id !== null && row.id !== replica.id).map(replicaOf);
			const owners = rows
				.filter((row) => row.host_id !== null)
				.map((row) => ({ ...ownerOf(row), ...(sqlNumber(row.revoked ?? 0) === 1 ? { revoked: true as const } : {}) }));
			return { replicas: [replica, ...others], owners };
		},
		async getReplica(id) {
			const [row] = await driver.query("SELECT * FROM compute_gateway_replicas WHERE id = ?", [id]);
			return row === undefined ? undefined : replicaOf(row);
		},
		async removeReplica(id) {
			await driver.batch([
				{ sql: "UPDATE compute_host_owners SET replica_id = ? WHERE replica_id = ?", params: [NOBODY, id] },
				{ sql: "DELETE FROM compute_gateway_replicas WHERE id = ?", params: [id] },
			]);
		},
		async sweepReplicas(before) {
			await driver.batch([
				{
					sql: "UPDATE compute_host_owners SET replica_id = ? WHERE replica_id IN (SELECT id FROM compute_gateway_replicas WHERE heartbeat_at < ?)",
					params: [NOBODY, before],
				},
				{ sql: "DELETE FROM compute_gateway_replicas WHERE heartbeat_at < ?", params: [before] },
			]);
		},
		async claimHost(hostId, replicaId, now) {
			const [row] = await driver.query(
				`INSERT INTO compute_host_owners (host_id, replica_id, epoch, claimed_at) VALUES (?, ?, 1, ?)
				ON CONFLICT (host_id) DO UPDATE SET replica_id = excluded.replica_id,
					epoch = compute_host_owners.epoch + 1, claimed_at = excluded.claimed_at
				RETURNING epoch`,
				[hostId, replicaId, now],
			);
			return sqlNumber(row?.epoch);
		},
		async releaseHost(hostId, replicaId, epoch) {
			await driver.query(
				"UPDATE compute_host_owners SET replica_id = ? WHERE host_id = ? AND replica_id = ? AND epoch = ?",
				[NOBODY, hostId, replicaId, epoch],
			);
		},
		async lastEpoch(hostId) {
			const [row] = await driver.query("SELECT epoch FROM compute_host_owners WHERE host_id = ?", [hostId]);
			return row === undefined ? undefined : sqlNumber(row.epoch);
		},
		async getOwner(hostId) {
			const [row] = await driver.query(
				`SELECT held.*, replica.* FROM compute_host_owners held
				LEFT JOIN compute_gateway_replicas replica ON replica.id = held.replica_id
				WHERE held.host_id = ? AND held.replica_id <> ?`,
				[hostId, NOBODY],
			);
			if (row === undefined) return undefined;
			return { ...ownerOf(row), ...(row.id === null ? {} : { replica: replicaOf(row) }) };
		},
	};
}

/** How a replica reaches another: the gateway's HTTP and WebSocket client, signing what it sends. */
export interface PeerTransport {
	/**
	 * Carries `options.sentFor` to the peer, throws the `KantelError` it refused by that with, and tells `onRecorded` where
	 * the peer says that it recorded the answer. A peer from before this does none of it.
	 */
	call(peer: ReplicaRecord, hostId: string, method: string, params: unknown, options: CallOptions): Promise<unknown>;
	/** Carries `opening.sentFor`, as `call` does. Neither `sink` failing nor its host may throw out of a socket. */
	openPort(
		peer: ReplicaRecord,
		hostId: string,
		sandboxId: string,
		port: number,
		sink: PortSink,
		opening?: OpenOptions,
	): Promise<PortStream>;
	rewelcome(peer: ReplicaRecord, hostId: string, welcome: HostWelcome): Promise<void>;
	/**
	 * Has the peer send a host connected there its mesh peers (`HostHub.remesh`), which it reads itself. Absent (a
	 * transport from before the mesh), a host connected to another replica gets them in its next welcome.
	 */
	remesh?(peer: ReplicaRecord, hostId: string): Promise<void>;
	disconnect(peer: ReplicaRecord, hostId: string, code: number, reason: string): Promise<void>;
	/** Passes a usage tick from a host connected here on to a peer, which keeps it too (`HostCluster.shareUsage`). */
	usage?(peer: ReplicaRecord, hostId: string, usage: unknown): Promise<void>;
	/** Tells a peer to refresh now (a replica joined, or claimed one of its hosts); absent, it notices on its next tick. */
	wake?(peer: ReplicaRecord): Promise<void>;
}

/** This replica's signing key: the private half never leaves the process. */
export interface ReplicaKey {
	readonly publicKey: string;
	sign(message: Uint8Array): Promise<Uint8Array>;
}

const base64url = bytesToBase64url;
const fromBase64url = base64urlToBytes;

/** A copy over an ArrayBuffer of its own, as WebCrypto takes. */
const own = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);

/** A new Ed25519 key for this replica, made when it starts. */
export async function createReplicaKey(): Promise<ReplicaKey> {
	type Key = Parameters<typeof crypto.subtle.sign>[1];
	const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as unknown as {
		readonly publicKey: Key;
		readonly privateKey: Key;
	};
	// A raw export is bytes (Workers' types allow a JWK for any format).
	const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
	return {
		publicKey: base64url(raw),
		async sign(message) {
			return new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, own(message)));
		},
	};
}

const importReplicaKey = (publicKey: string) =>
	crypto.subtle.importKey("raw", fromBase64url(publicKey), { name: "Ed25519" }, false, ["verify"]);

/**
 * What a replica signs for a request to another: the replica it is for (so no other replica takes it, where its nonce
 * is unknown), the operation, the time, a nonce and the body's SHA-256.
 */
export async function peerMessage(
	to: string,
	operation: string,
	at: number,
	nonce: string,
	body: string | Uint8Array,
): Promise<Uint8Array> {
	const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", own(bytes)));
	return new TextEncoder().encode(`kantel-peer/2\n${to}\n${operation}\n${at}\n${nonce}\n${base64url(digest)}`);
}

/** How long a signed request between replicas stays good. */
export const PEER_SKEW_MS = 30_000;

/** The most replicas' keys kept: more than a cluster has. */
const MAX_PEER_KEYS = 64;

/**
 * Checks requests from other replicas: the signer is a live replica, its signature holds over this replica's ID and the
 * operation, the time is within `PEER_SKEW_MS` and the nonce is new (a captured request can't be played again, here or
 * on another replica). One that speaks for a host (`hostId`) is "elsewhere" when it is good but its signer doesn't hold
 * the host.
 *
 * The signer's record is read for every request, so one that stopped, or whose key changed, is refused from the next on;
 * only its key, imported, is kept, for as long as its record has that key.
 */
export function createPeerVerifier(options: {
	/** This replica: only requests signed for it pass. */
	readonly replicaId: string;
	readonly store: ClusterStore;
	readonly staleMs: number;
	readonly now?: () => number;
}) {
	const now = options.now ?? Date.now;
	const seen = new Map<string, number>();
	const keys = new Map<string, { readonly publicKey: string; readonly key: ReturnType<typeof importReplicaKey> }>();
	const signedBy = async (replica: ReplicaRecord, message: Uint8Array, signature: string): Promise<boolean> => {
		let kept = keys.get(replica.id);
		if (kept?.publicKey !== replica.publicKey) {
			kept = { publicKey: replica.publicKey, key: importReplicaKey(replica.publicKey) };
			keys.set(replica.id, kept);
			// A replica's ID is its process's: those of the ones gone since are let go, most recent kept.
			for (const id of keys.keys()) if (keys.size > MAX_PEER_KEYS) keys.delete(id);
		}
		try {
			return await crypto.subtle.verify("Ed25519", await kept.key, fromBase64url(signature), own(message));
		} catch {
			return false;
		}
	};
	return async (request: {
		readonly replicaId: string;
		readonly operation: string;
		readonly at: number;
		readonly nonce: string;
		readonly body: string | Uint8Array;
		readonly signature: string;
		readonly hostId?: string;
	}): Promise<boolean | "elsewhere"> => {
		const at = now();
		for (const [nonce, expires] of seen) if (expires < at) seen.delete(nonce);
		if (!Number.isFinite(request.at) || Math.abs(at - request.at) > PEER_SKEW_MS) return false;
		if (!/^[A-Za-z0-9_-]{16,64}$/.test(request.nonce) || seen.has(request.nonce)) return false;
		const owner = request.hostId === undefined ? undefined : await options.store.getOwner(request.hostId);
		const holds = owner?.replicaId === request.replicaId;
		const replica = (holds ? owner.replica : undefined) ?? (await options.store.getReplica(request.replicaId));
		if (replica === undefined || replica.heartbeatAt < at - options.staleMs) {
			keys.delete(request.replicaId);
			return false;
		}
		const message = await peerMessage(options.replicaId, request.operation, request.at, request.nonce, request.body);
		if (!(await signedBy(replica, message, request.signature))) return false;
		seen.set(request.nonce, at + 2 * PEER_SKEW_MS);
		return request.hostId === undefined || holds ? true : "elsewhere";
	};
}

/** Signs a request from replica `from` to replica `to`: the headers (or query fields) the receiver checks. */
export async function signPeerRequest(
	key: ReplicaKey,
	peers: { readonly from: string; readonly to: string },
	operation: string,
	body: string | Uint8Array,
	at: number = Date.now(),
): Promise<{ replica: string; at: string; nonce: string; signature: string }> {
	const nonce = base64url(crypto.getRandomValues(new Uint8Array(18)));
	const signature = base64url(await key.sign(await peerMessage(peers.to, operation, at, nonce, body)));
	return { replica: peers.from, at: String(at), nonce, signature };
}

export interface HostClusterOptions {
	readonly store: ClusterStore;
	readonly transport: PeerTransport;
	readonly replicaId: string;
	/** Where other replicas reach this one. */
	readonly url: string;
	readonly key: ReplicaKey;
	/** Default 2 s. */
	readonly heartbeatMs?: number;
	/** A replica not seen for this long is gone. Default 10 s. */
	readonly staleMs?: number;
	readonly now?: () => number;
	readonly log?: (message: string) => void;
}

export interface HostCluster {
	readonly replicaId: string;
	/** This replica's hub, made to reach hosts held by other replicas too. `forPeers`: the hub their requests run on. */
	route(local: HostHub, forPeers?: HostHub): HostHub;
	/** What a peer's request runs on: this replica's own hub, which reaches no host held by another (`peer-calls.ts`). */
	local(): HostHub;
	/** A host connected here: it is this replica's from then on, whichever held it. Resolves the claim, for `holds`. */
	claim(hostId: string): Promise<number>;
	/** This replica's claim of a host now, for `holds`: undefined where it has none. */
	claimOf(hostId: string): number | undefined;
	/**
	 * Whether the claim `claimOf` answered is still a host's last, as the store has it: nobody has held it since, whether or
	 * not the connection it was made for has ended.
	 */
	holds(hostId: string, claim: number | undefined): Promise<boolean>;
	/** A host's connection here ended: lets go of `claim`, the one made for it, and never of a later connection's. */
	release(hostId: string, claim: number | undefined): void;
	/** Registers this replica and keeps it fresh. */
	start(): Promise<void>;
	/** Forgets this replica and the hosts it held, so the others stop routing here. */
	stop(): Promise<void>;
	/** Refreshes now: the heartbeat, the hosts' owners, and stale or revoked hosts' connections closed. */
	tick(): Promise<void>;
	/** Whether another live replica was seen on the latest tick. */
	hasPeers(): boolean;
	/**
	 * Passes a usage tick from a host connected here on to every other live replica, without waiting: usage series are
	 * kept in each replica's memory, and a poll may land on any of them.
	 */
	shareUsage(hostId: string, usage: unknown): void;
	/**
	 * Tells `listener` of each host whose connection another replica gained or lost (it connected there, it went, or the
	 * replica holding it went), as this replica's refresh sees it: what its hub answers of the host changed then, not when
	 * the replica holding the connection said so, which another replica may have read before this one's refresh.
	 */
	onRemoteChange(listener: (hostId: string) => void | Promise<void>): void;
}

/** The usage ticks waiting for one peer at most: a minute of 12 hosts' 5-second ticks. */
export const MAX_USAGE_QUEUE = 144;

const NOT_CONNECTED = (hostId: string) =>
	new HostCallError({ code: "unavailable", message: `Host ${hostId} is not connected` }, { disconnected: true });

export function createHostCluster(options: HostClusterOptions): HostCluster {
	const { store, transport, replicaId } = options;
	const now = options.now ?? Date.now;
	const heartbeatMs = options.heartbeatMs ?? 2000;
	const staleMs = options.staleMs ?? 10_000;
	// While no other replica is live, refresh at half `staleMs` so a newly starting replica still sees us as live,
	// without polling every 2 s; a starting peer wakes us immediately (`transport.wake`), returning us to `heartbeatMs`.
	const aloneMs = Math.max(heartbeatMs, Math.floor(staleMs / 2));
	const log = options.log ?? ((message: string) => console.error(message));
	const startedAt = now();
	let localHub: HostHub | undefined;
	let peersHub: HostHub | undefined;
	/** Claims made here, by host: released with their epoch. */
	const claims = new Map<string, number>();
	/** Hosts held by other live replicas, as last read. */
	let remote = new Map<string, ReplicaRecord>();
	/** Whether `remote` has been read once: changes are said only after. */
	let read = false;
	/** Told of each host another replica gained or lost the connection of (`onRemoteChange`). */
	const remoteChanged = new Set<(hostId: string) => void | Promise<void>>();
	/** The other live replicas, as last read. */
	let peers: ReplicaRecord[] = [];
	let timer: ReturnType<typeof setTimeout> | undefined;
	let started = false;
	let stopped = false;
	let ticking: Promise<void> | undefined;
	let tickAgain = false;

	const schedule = () => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
		if (!started || stopped) return;
		timer = setTimeout(() => safely("heartbeat", tick()), peers.length > 0 ? heartbeatMs : aloneMs);
		(timer as { unref?: () => void }).unref?.();
	};

	const hub = (): HostHub => {
		if (peersHub === undefined) throw new Error("The cluster has no hub yet");
		return peersHub;
	};

	/** The live replica other than this one holding the host, read now. */
	const ownerOf = async (hostId: string): Promise<ReplicaRecord | undefined> => {
		const owner = await store.getOwner(hostId);
		if (owner?.replica === undefined || owner.replicaId === replicaId) return undefined;
		return owner.replica.heartbeatAt < now() - staleMs ? undefined : owner.replica;
	};

	const runTick = async () => {
		if (stopped) return;
		const at = now();
		const { replicas, owners } = await store.putReplica({
			id: replicaId,
			url: options.url,
			publicKey: options.key.publicKey,
			startedAt,
			heartbeatAt: at,
		});
		const live = new Map(
			replicas.filter((replica) => replica.heartbeatAt >= at - staleMs).map((replica) => [replica.id, replica]),
		);
		const previousPeers = new Set(peers.map((replica) => replica.id));
		peers = [...live.values()].filter((replica) => replica.id !== replicaId);
		if (transport.wake !== undefined) {
			for (const peer of peers) {
				if (!previousPeers.has(peer.id)) safely(`waking replica ${peer.id}`, transport.wake(peer));
			}
		}
		const local = localHub;
		const next = new Map<string, ReplicaRecord>();
		const owned = new Map(owners.map((owner) => [owner.hostId, owner]));
		for (const owner of owners) {
			const replica = live.get(owner.replicaId);
			if (owner.replicaId !== replicaId && replica !== undefined) next.set(owner.hostId, replica);
		}
		const was = remote;
		remote = next;
		// What this replica answers of a host's connection changed: said once its first read is in (before, nothing was).
		if (read) {
			for (const hostId of new Set([...was.keys(), ...next.keys()])) {
				if (was.get(hostId)?.id === next.get(hostId)?.id) continue;
				for (const listener of remoteChanged)
					safely(
						"remote change",
						Promise.resolve().then(() => listener(hostId)),
					);
			}
		}
		read = true;
		if (local === undefined) return;
		for (const owner of owners) {
			// A claim of this replica's whose connection is gone (its release was lost): let it go.
			if (owner.replicaId === replicaId && !local.connected(owner.hostId) && owner.claimedAt < at - staleMs) {
				claims.delete(owner.hostId);
				await store.releaseHost(owner.hostId, replicaId, owner.epoch);
			}
		}
		for (const hostId of local.connectedHosts()) {
			const owner = owned.get(hostId);
			if (owner === undefined || !live.has(owner.replicaId)) {
				// Its claim was lost (this replica was thought gone, or a stale close released it): claim it again.
				await claimHere(hostId);
			} else if (owner.replicaId !== replicaId) {
				// The host connected to another replica since: this connection is the stale one.
				claims.delete(hostId);
				log(`[cluster] host ${hostId} is held by replica ${owner.replicaId} now; closing its connection here`);
				local.disconnect(hostId, 4008, "A newer connection for the host took over");
			} else if (owner.revoked === true) {
				// Revoked on a replica whose word of it never came (`disconnect`).
				log(`[cluster] host ${hostId} is revoked; closing its connection here`);
				local.disconnect(hostId, HOST_CLOSE_REVOKED, "The host's credential was revoked");
			}
		}
		// Replicas gone without saying so.
		const gone = at - 3 * staleMs;
		if (at - startedAt > staleMs && replicas.some((replica) => replica.heartbeatAt < gone)) {
			await store.sweepReplicas(gone);
		}
	};

	const tick = async (): Promise<void> => {
		if (stopped) return;
		if (ticking !== undefined) {
			tickAgain = true;
			return ticking;
		}
		const run = (async () => {
			do {
				tickAgain = false;
				await runTick();
			} while (tickAgain && !stopped);
		})().finally(() => {
			if (ticking === run) ticking = undefined;
			schedule();
		});
		ticking = run;
		return run;
	};

	const claimHere = async (hostId: string) => {
		const previous = remote.get(hostId);
		const epoch = await store.claimHost(hostId, replicaId, now());
		claims.set(hostId, epoch);
		remote.delete(hostId);
		if (previous !== undefined && transport.wake !== undefined) {
			safely(`waking replica ${previous.id}`, transport.wake(previous));
		}
		return epoch;
	};

	const safely = (what: string, work: Promise<unknown>) => {
		void work.catch((error) => log(`[cluster] ${what}: ${error instanceof Error ? error.message : String(error)}`));
	};

	/**
	 * Usage ticks waiting to go to each peer, oldest first. One goes at a time, so a peer takes a host's ticks in the order
	 * they came (a series keeps only newer points); past `MAX_USAGE_QUEUE` the oldest is dropped.
	 */
	const usageQueues = new Map<string, { hostId: string; usage: unknown }[]>();
	const drainUsage = async (peer: ReplicaRecord, queue: { hostId: string; usage: unknown }[]) => {
		const send = transport.usage;
		try {
			for (let next = queue.shift(); next !== undefined && send !== undefined; next = queue.shift()) {
				await send(peer, next.hostId, next.usage).catch((error) =>
					log(
						`[cluster] sharing host ${next?.hostId}'s usage: ${error instanceof Error ? error.message : String(error)}`,
					),
				);
			}
		} finally {
			if (usageQueues.get(peer.id) === queue) usageQueues.delete(peer.id);
		}
	};

	return {
		replicaId,
		route(local, forPeers = local) {
			localHub = local;
			peersHub = forPeers;
			return {
				accept: (hostId, socket) => local.accept(hostId, socket),
				connected: (hostId) => local.connected(hostId) || remote.has(hostId),
				features: (hostId) => local.features(hostId),
				connectedHosts: () => [...new Set([...local.connectedHosts(), ...remote.keys()])],
				async call<T>(hostId: string, method: string, params: unknown, callOptions: CallOptions = {}) {
					if (local.connected(hostId)) return local.call<T>(hostId, method, params, callOptions);
					const peer = await beforeSend(ownerOf(hostId), callOptions.signal);
					if (peer === undefined) throw NOT_CONNECTED(hostId);
					return (await transport.call(peer, hostId, method, params, callOptions)) as T;
				},
				async openPort(hostId, sandboxId, port, sink, opening) {
					if (local.connected(hostId)) return local.openPort(hostId, sandboxId, port, sink, opening);
					const peer = await beforeSend(ownerOf(hostId), opening?.signal);
					if (peer === undefined) throw NOT_CONNECTED(hostId);
					return transport.openPort(peer, hostId, sandboxId, port, sink, opening);
				},
				// A file stream isn't relayed between replicas: its host must be connected to this one. A read goes on in parts,
				// which are calls (`readInParts`).
				async openFile(hostId, params, sink, opening) {
					if (local.connected(hostId)) return local.openFile(hostId, params, sink, opening);
					if ((await beforeSend(ownerOf(hostId), opening?.signal)) === undefined) throw NOT_CONNECTED(hostId);
					throw new HostCallError({
						code: "unsupported",
						message: `File streams need host ${hostId} connected to this gateway`,
					});
				},
				rewelcome(hostId, welcome) {
					// Here it is sent, or held for after the welcome of a hello still being answered (which `ownerOf`, naming
					// another replica only, wouldn't reach); elsewhere, its owner sends it.
					local.rewelcome(hostId, welcome);
					if (local.connected(hostId)) return;
					safely(
						`welcoming host ${hostId} again`,
						ownerOf(hostId).then((peer) => peer && transport.rewelcome(peer, hostId, welcome)),
					);
				},
				remesh(hostId) {
					// As a rewelcome: here, or held for after the welcome of a hello still being answered; elsewhere, its owner
					// reads and sends them.
					local.remesh(hostId);
					if (local.connected(hostId) || transport.remesh === undefined) return;
					safely(
						`sending host ${hostId} its mesh peers`,
						ownerOf(hostId).then((peer) => peer && transport.remesh?.(peer, hostId)),
					);
				},
				disconnect(hostId, code, reason) {
					local.disconnect(hostId, code, reason);
					safely(
						`disconnecting host ${hostId}`,
						ownerOf(hostId).then((peer) => peer && transport.disconnect(peer, hostId, code, reason)),
					);
				},
				closeAll: (code, reason) => local.closeAll(code, reason),
			};
		},
		local: hub,
		claim: claimHere,
		claimOf: (hostId) => claims.get(hostId),
		async holds(hostId, claim) {
			return claim !== undefined && (await store.lastEpoch(hostId)) === claim;
		},
		release(hostId, epoch) {
			if (epoch === undefined) return;
			if (claims.get(hostId) === epoch) claims.delete(hostId);
			safely(`releasing host ${hostId}`, store.releaseHost(hostId, replicaId, epoch));
		},
		async start() {
			stopped = false;
			started = true;
			await tick();
		},
		onRemoteChange(listener) {
			remoteChanged.add(listener);
		},
		shareUsage(hostId, usage) {
			const send = transport.usage;
			if (send === undefined || stopped) return;
			for (const peer of peers) {
				const queue = usageQueues.get(peer.id);
				if (queue !== undefined) {
					queue.push({ hostId, usage });
					if (queue.length > MAX_USAGE_QUEUE) queue.shift();
					continue;
				}
				const fresh = [{ hostId, usage }];
				usageQueues.set(peer.id, fresh);
				void drainUsage(peer, fresh);
			}
		},
		async stop() {
			stopped = true;
			started = false;
			peers = [];
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
			claims.clear();
			await store.removeReplica(replicaId);
		},
		tick,
		hasPeers: () => peers.length > 0,
	};
}
