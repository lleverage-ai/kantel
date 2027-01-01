/**
 * A snapshot's ref: what its bytes are called on its hosts. A host backend's names the host, `<hostId>/<id>`; a saved
 * snapshot's names none, as several hosts may hold it (`snapshot-copies.ts`), and its record says which took it.
 */
import { KantelError } from "@kantel/contracts";
import type { StoredSnapshot } from "../store.ts";

/**
 * The host a snapshot's ref names, `<hostId>/<id>` as a host backend's are; undefined for one that names none (a saved
 * snapshot's ID alone, or another backend's).
 */
export function refHost(ref: string): string | undefined {
	const slash = ref.indexOf("/");
	return slash > 0 ? ref.slice(0, slash) : undefined;
}

/** A snapshot's ID on its hosts (a disk store object's, kind `snapshot`): a ref's second half, or one naming no host whole. */
export function refId(ref: string): string {
	const slash = ref.indexOf("/");
	return slash > 0 ? ref.slice(slash + 1) : ref;
}

/**
 * A snapshot's ref naming its host, for a call to that host (its files, a keep, a fork or upgrade from it, its delete):
 * its ref, or for one naming none, its copy on the host it was taken on (`StoredSnapshot.hostId`), `<hostId>/<ref>`.
 */
export function hostRef(snapshot: Pick<StoredSnapshot, "ref" | "hostId">): string | undefined {
	const { ref, hostId } = snapshot;
	if (ref === undefined || hostId === undefined || refHost(ref) !== undefined) return ref;
	return `${hostId}/${ref}`;
}

/** A ready snapshot's ref naming its host (`hostRef`), for a call to that host. */
export const readyRef = (snapshot: StoredSnapshot): string => {
	const ref = hostRef(snapshot);
	if (snapshot.state !== "ready" || ref === undefined) {
		throw new KantelError("conflict", "The snapshot isn't ready");
	}
	return ref;
};

/**
 * The host a snapshot's bytes are on, as its record says: the one its ref names, else the one it was taken on. Never its
 * sandbox's where either is there, as that may have moved since.
 */
export const recordedHost = ({ ref, hostId }: Pick<StoredSnapshot, "ref" | "hostId">): string | undefined =>
	(ref === undefined ? undefined : refHost(ref)) ?? hostId;

/** Whether a ref `hostId` reports its snapshots by is one of its own: `<hostId>/<id>`, or one naming no host. */
export const reportsOwn = (hostId: string, ref: string): boolean =>
	ref.startsWith(`${hostId}/`) || refHost(ref) === undefined;

/**
 * Whether a record's bytes are those `hostId` took, which it reports by their ref: a ref naming that host, or one naming
 * none whose record says it was taken there (a copy elsewhere is reported by the same ref).
 */
export const takenHere = (
	hostId: string,
	snapshot: StoredSnapshot,
): snapshot is StoredSnapshot & { readonly ref: string } =>
	snapshot.ref !== undefined && recordedHost(snapshot) === hostId;
