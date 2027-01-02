/** The hosts that have joined, in memory here and in SQL in `hosts-sql.ts`. */
import type { HostCapacity, HostFacts } from "../protocol.ts";
import { copy } from "./memory.ts";

/** A host that has joined, as the registry keeps it. */
export interface HostRecord {
	readonly id: string;
	readonly name: string;
	readonly labels: { readonly [key: string]: string };
	/** The credential's SHA-256, hex. */
	readonly credentialHash: string;
	readonly revoked: boolean;
	readonly draining: boolean;
	/** When the host began to drain. Absent from one that isn't draining. */
	readonly drainedAt?: number;
	readonly joinedAt: number;
	readonly lastSeenAt?: number;
	/** What the host said of itself in its last hello. */
	readonly facts?: HostFacts;
	/** The capacity the host last reported, in a hello or a heartbeat. */
	readonly capacity?: HostCapacity;
	/** When Kantel received `capacity`. Absent from a record written before Kantel kept the time. */
	readonly capacityAt?: number;
	/**
	 * The account that owns the host: only that account's sandboxes go on it. Absent for a host the operator joined,
	 * which every account shares.
	 */
	readonly accountId?: string;
	/**
	 * The pool the host is in. The compute plane keeps the pools, and a host's comes from the join token it spent or
	 * from a later move. For a host that joined before there were pools, or with one of the registry's own join tokens,
	 * it is absent until the compute plane says.
	 */
	readonly poolId?: string;
	/**
	 * The host's address in its pool's mesh (`HOST_FEATURES.mesh`): one /128 in the pool's /48 (`mesh.ts`). It is kept
	 * so that the address stays the same when the host reconnects. `poolId` is the pool it was given in, as a host that
	 * has moved to another pool needs a new one. The host's public key and endpoints are in `facts.mesh`. Absent until
	 * a host with the feature is in a pool.
	 */
	readonly mesh?: { readonly poolId: string; readonly address: string };
	/**
	 * The number of the latest drain or undrain the compute plane ordered (`StoredHost.drainEpoch`). Only an order with
	 * a higher number is taken, or one held up on its way could undo a later one. Absent until one is ordered.
	 */
	readonly drainEpoch?: number;
	/**
	 * A name for the connection the host last said hello on, written together with what that hello says. From then on,
	 * what the host said on an earlier connection changes no placement (`SaidOn`). Absent until the host says hello to
	 * a gateway that writes it.
	 */
	readonly connection?: string;
}

/**
 * The connection a host said something on, by the name its record had then (`HostRecord.connection`). A placement write
 * that is given one is made only while that is still the host's last connection, which the write itself checks. Without
 * it, something said on an old connection and written late would undo what the host has said since.
 *
 * A hello writes the name of its own connection before it reads the host's placements. So a write for an earlier
 * connection either lands before that read, which then sees it, or never lands.
 */
export interface SaidOn {
	readonly hostId: string;
	readonly connection: string | undefined;
}

/**
 * Whether `host` may take a new placement (a create, a snapshot's restore, a fork) or an upgrade's microVM. The host
 * must have a record, and be neither draining nor revoked. With `poolId` it must be in that pool too, though a host
 * whose pool isn't known here yet passes.
 *
 * Every admission goes by this one rule, so that nothing lands on a host once it is draining. `placeOnTakingHost`
 * checks it in the same write as the placement, for which the SQL store has the rule as a predicate of its own: a
 * change here must be made there too. An upgrade checks its target by it once its intent is written.
 */
export function admits(host: HostRecord | undefined, poolId: string | undefined): host is HostRecord {
	if (host === undefined || host.draining === true || host.revoked === true) return false;
	return poolId === undefined || host.poolId === undefined || host.poolId === poolId;
}

/** Hosts' records. */
export interface HostRecordsStore {
	insertHost(host: HostRecord): Promise<void>;
	getHost(id: string): Promise<HostRecord | undefined>;
	hostByCredential(hash: string): Promise<HostRecord | undefined>;
	/** Every host, oldest first, the revoked ones included. */
	listHosts(): Promise<HostRecord[]>;
	/** Writes a host's whole record over whatever is there, except that a revoked host stays revoked. */
	putHost(host: HostRecord): Promise<void>;
	/**
	 * Changes a host's record as it is now. `change` is given the stored record and answers the next one, or undefined
	 * to leave it. Where another write lands first, `change` is run again on the newer record, so that a host's report
	 * never undoes an operator's change (of its name, labels or drain) or a revocation. Resolves to what was written,
	 * or undefined where nothing was.
	 */
	updateHost(id: string, change: (host: HostRecord) => HostRecord | undefined): Promise<HostRecord | undefined>;
}

/**
 * `HostRecordsStore` in memory. `memoryPlacements` is given the same `hosts`, for its writes that depend on a host's
 * record.
 */
export function memoryHosts(hosts: Map<string, HostRecord>): HostRecordsStore {
	return {
		async insertHost(host) {
			hosts.set(host.id, copy(host));
		},
		async getHost(id) {
			const host = hosts.get(id);
			return host === undefined ? undefined : copy(host);
		},
		async hostByCredential(hash) {
			const host = [...hosts.values()].find((candidate) => candidate.credentialHash === hash);
			return host === undefined ? undefined : copy(host);
		},
		async listHosts() {
			return [...hosts.values()].sort((a, b) => a.joinedAt - b.joinedAt).map(copy);
		},
		async putHost(host) {
			// A revoked host stays revoked: whoever read it before then must not bring its credential back with this
			// write.
			const revoked = hosts.get(host.id)?.revoked === true;
			hosts.set(host.id, copy(revoked ? { ...host, revoked: true } : host));
		},
		async updateHost(id, change) {
			// Nothing is awaited between the read and the write, so no other write lands between them.
			const current = hosts.get(id);
			if (current === undefined) return undefined;
			const next = change(copy(current));
			if (next === undefined) return undefined;
			const written = current.revoked ? { ...next, revoked: true } : next;
			hosts.set(id, copy(written));
			return copy(written);
		},
	};
}
