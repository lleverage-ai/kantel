/**
 * The pool a snapshot is in, and the one a sandbox made from it goes in: what the records say of both, for
 * `snapshots/snapshot-outcomes.ts` to decide from.
 */
import { placementError } from "@kantel/contracts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import type { ComputeStore, StoredHost, StoredSandbox, StoredSnapshot } from "../store.ts";
import type { SnapshotBytes } from "./snapshot-bytes.ts";
import { poolToMakeIn } from "./snapshot-outcomes.ts";
import { refHost } from "./snapshot-refs.ts";

export interface SnapshotPoolsOptions {
	readonly store: ComputeStore;
	readonly hosts: Pick<HostRegistry, "livePool" | "poolName">;
	readonly snapshotBytes: Pick<SnapshotBytes, "hostOfSnapshot">;
}

export interface SnapshotPools {
	poolOfSnapshot(
		snapshot: StoredSnapshot,
		hosts: readonly StoredHost[],
		kept?: { readonly id: string; readonly name: string; readonly instead: string },
	): Promise<string | undefined>;
	poolOfTaken(sandbox: StoredSandbox, ref: string | undefined): Promise<string | undefined>;
}

export function createSnapshotPools(options: SnapshotPoolsOptions): SnapshotPools {
	const { store } = options;
	const { livePool, poolName } = options.hosts;
	const { hostOfSnapshot } = options.snapshotBytes;

	/**
	 * The pool a sandbox made or forked from `snapshot` goes in (`poolToMakeIn`), the host holding it found among `hosts`.
	 * Refused, `host_unavailable`, where nothing is made from it there. `kept`: the pool it must go in, where there is one
	 * (the pool a create named, or the one an upgrading isolate is in): `name`, as the caller knows it, and `instead`, what
	 * to do where the snapshot's can't be told.
	 */
	async function poolOfSnapshot(
		snapshot: StoredSnapshot,
		hosts: readonly StoredHost[],
		kept?: { readonly id: string; readonly name: string; readonly instead: string },
	): Promise<string | undefined> {
		const holderId = await hostOfSnapshot(snapshot);
		const made = poolToMakeIn(
			{
				recorded: await livePool(snapshot.poolId),
				holderPool: holderId === undefined ? undefined : hosts.find((host) => host.id === holderId)?.poolId,
				namesHost: snapshot.ref !== undefined && refHost(snapshot.ref) !== undefined,
			},
			kept?.id,
		);
		if (!("refused" in made)) return made.pool;
		const unavailable = (message: string) => placementError("unavailable", "host_unavailable", message);
		if (made.refused === "its host moved") {
			throw unavailable(
				`The snapshot is in pool ${await poolName(made.pool)}, and the host holding it is in pool ${await poolName(made.holderPool)} now: nothing is made from it outside its pool`,
			);
		}
		throw unavailable(
			made.refused === "pool unknown"
				? `The snapshot's pool can't be told, so it can't be made in ${kept?.name}: ${kept?.instead}`
				: `The snapshot is in pool ${await poolName(made.pool)}, not ${kept?.name}: a sandbox made from it runs only in its pool`,
		);
	}

	/**
	 * The pool a snapshot of `sandbox` at `ref` belongs to (`StoredSnapshot.poolId`): its host's, the host the ref names
	 * (else, a backend's opaque ref, the sandbox's host), where Kantel knows it; else the sandbox's pool. Absent only for a
	 * sandbox from before pools on a host with none.
	 */
	async function poolOfTaken(sandbox: StoredSandbox, ref: string | undefined): Promise<string | undefined> {
		const hostId = (ref === undefined ? undefined : refHost(ref)) ?? sandbox.hostId;
		const host = hostId === undefined ? undefined : await store.hosts.get(hostId);
		return host?.poolId ?? sandbox.poolId;
	}

	return { poolOfSnapshot, poolOfTaken };
}
