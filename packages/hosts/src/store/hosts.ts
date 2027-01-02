/** The hosts that have joined, in memory here and in SQL in `hosts-sql.ts`. */
import type { HostCapacity, HostFacts } from "../protocol.ts";
import { copy } from "./memory.ts";

export interface HostRecord {
	readonly id: string;
	readonly name: string;
	readonly labels: { readonly [key: string]: string };
	/** The credential's SHA-256, hex. */
	readonly credentialHash: string;
	readonly revoked: boolean;
	readonly draining: boolean;
	/** When the host entered draining state; absent when not draining. */
	readonly drainedAt?: number;
	readonly joinedAt: number;
	readonly lastSeenAt?: number;
	/** As it last said in its hello. */
	readonly facts?: HostFacts;
	/** As it last said in a hello or heartbeat. */
	readonly capacity?: HostCapacity;
	/** When Kantel received `capacity`. Absent from a record kept before it was written. */
	readonly capacityAt?: number;
	/**
	 * The account whose own host it is: only that account's sandboxes go on it. Absent for a host
	 * the operator joined, which every account shares.
	 */
	readonly accountId?: string;
	/**
	 * The pool it is in, as the compute plane keeps pools: from the join token it spent, or a move. Absent for a host
	 * joined before pools, or with the registry's own join token, until the compute plane says.
	 */
	readonly poolId?: string;
	/**
	 * Its address in its pool's mesh (`HOST_FEATURES.mesh`), and the pool it was given in: one /128 in the pool's /48
	 * (`mesh.ts`), kept so it stays the same across reconnects, and given again once the host is in another pool. Its
	 * public key and endpoints are its facts' (`HostFacts.mesh`), as its last hello said. Absent until a host with the
	 * feature is in a pool.
	 */
	readonly mesh?: { readonly poolId: string; readonly address: string };
	/**
	 * The latest drain or undrain the compute plane ordered (`StoredHost.drainEpoch`): one older than it isn't taken, so
	 * one held up can't undo a later one. Absent until one is ordered.
	 */
	readonly drainEpoch?: number;
	/**
	 * The connection it last said hello on, by a name of its own, written with what the hello says of it: what it said on
	 * one before changes no placement from then on (`SaidOn`). Absent until it says hello to a gateway that writes it.
	 */
	readonly connection?: string;
}

/**
 * The connection a host said something on, as its record had it then (`HostRecord.connection`). A placement write given
 * it is made only while that is still the host's last, judged in the same write. As a hello names its own before it reads
 * the host's placements, an earlier connection's word is either there for it to read, or never written.
 */
export interface SaidOn {
	readonly hostId: string;
	readonly connection: string | undefined;
}

/**
 * Whether `host` admits a new placement (a create, a snapshot's restore, a fork) or an upgrade's microVM: there, neither
 * draining nor revoked, and, kept to `poolId`, in that pool where its pool is known here (a host the compute plane hasn't
 * told its pool yet admits). The one rule for every admission: `placeOnTakingHost` writes under it in one statement
 * (the SQL stores as its own predicate, kept the same), and an upgrade checks its target by it once its intent is written.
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
	/** Every host, revoked ones too, oldest first. */
	listHosts(): Promise<HostRecord[]>;
	putHost(host: HostRecord): Promise<void>;
	/**
	 * Changes a host as it is now, atomically: `change` is given the stored record and answers the next (undefined
	 * leaves it). A write that raced another is redone on the newer record, so a report never undoes an operator's
	 * change (its name, labels, drain) or a revocation. Resolves what was written, or undefined.
	 */
	updateHost(id: string, change: (host: HostRecord) => HostRecord | undefined): Promise<HostRecord | undefined>;
}

/** `HostRecordsStore` over a `Map`, which `memoryPlacements` reads too. */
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
			// Revocation sticks: a write that read the host before it was revoked doesn't bring its credential back.
			const revoked = hosts.get(host.id)?.revoked === true;
			hosts.set(host.id, copy(revoked ? { ...host, revoked: true } : host));
		},
		async updateHost(id, change) {
			// Read, change and write with no await between them: nothing else runs in between.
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
