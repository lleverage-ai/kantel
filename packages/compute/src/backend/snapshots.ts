/**
 * Snapshots: taken and kept, where one can start, and what its memory was made on.
 */
import type { KantelError } from "@kantel/contracts";

/** What reads of a snapshot its host doesn't have were refused with (`snapshotNotHeld`). */
const notHeld = new WeakSet<object>();

/**
 * A read of a snapshot's files refused because its host has no such snapshot, rather than no such path in it: another
 * host's copy may still have them. Marks `error` and answers it.
 */
export function snapshotNotHeld(error: KantelError): KantelError {
	notHeld.add(error);
	return error;
}

/** Whether `error` is `snapshotNotHeld`'s. */
export function isSnapshotNotHeld(error: unknown): boolean {
	return typeof error === "object" && error !== null && notHeld.has(error);
}

export interface TakeSnapshotOptions extends KeepSnapshotOptions {
	/** Keep the sandbox's memory as well as its disk. Absent: the disk only. */
	readonly memory?: boolean;
}

export interface KeepSnapshotOptions {
	/**
	 * Told what the new snapshot's bytes will be called, and on which host, before that host is asked for them: where it
	 * rejects, the host isn't asked. So whoever asks for them has them on record whatever becomes of the answer.
	 */
	readonly reserve?: (bytes: Pick<TakenSnapshot, "ref" | "hostId">) => Promise<void>;
}

/** A snapshot the backend took: its opaque reference and how large it is. */
export interface TakenSnapshot extends SnapshotMadeOn {
	readonly ref: string;
	/**
	 * The host it was taken on, which holds it first: where `ref` names no host (a saved snapshot's ID alone), the
	 * compute plane names that host's copy by it. Absent where the backend has no hosts (the stub).
	 */
	readonly hostId?: string;
	readonly sizeBytes: number;
	/** The base image version its root file system is, as `Placement.base`; absent where the backend doesn't know. */
	readonly base?: string;
	/** Whether it holds the sandbox's memory, which restores only into the machine it was taken of. Absent: no. */
	readonly memory?: boolean;
	/** Of a stop's: the sandbox keeps its memory, to resume, though this snapshot couldn't hold it too. */
	readonly memoryKept?: boolean;
	/**
	 * Where the backend says how its files are shared (a host with `snapshot-sizes`): what of `sizeBytes` is its own, and
	 * the files it shares with other snapshots, by the refs that hold them. The compute plane counts the shared files once
	 * (`attributeSnapshotBytes`), as it does on a refresh.
	 */
	readonly uniqueBytes?: number;
	readonly shared?: readonly SharedSnapshotBytes[];
}

/** The bytes of the files a set of snapshots (`refs`) all hold and no other does. */
export interface SharedSnapshotBytes {
	readonly refs: readonly string[];
	readonly bytes: number;
}

/**
 * Where a create from a snapshot can start (`SandboxSpec.snapshotCopies`, docs/design/disk-store.md, "Phase 3 notes"):
 * the hosts holding it, the one it was taken on first, then those with a copy (the catalogue's `snapshot` holders),
 * each one of the spec's eligible hosts. A backend places it on a holder with room, those whose copy restores its
 * memory there first; with none, and `fetch`, on another eligible host with room, which fetches it first.
 */
export interface SnapshotCopies {
	/** Each host holding it, and whether its copy there restores the snapshot's memory (its own, or a copy's memory). */
	readonly holders: readonly { readonly hostId: string; readonly memory: boolean }[];
	/** Whether the snapshot holds memory: a create elsewhere, or on a holder without it, boots on its disk. */
	readonly memory: boolean;
	/** Whether a host may fetch it from a holder first: snapshots are synced here, and a holder has reported it. */
	readonly fetch: boolean;
	/**
	 * Without `fetch`, for one just saved: its host is still to report it, which is expected by `until`, and `read` says
	 * where it can start as things are then. A backend that can place it only on a host that fetches it waits for that.
	 */
	readonly due?: { readonly until: number; readonly read: () => Promise<SnapshotCopies> };
	/**
	 * With `fetch`: the architectures of the holders that serve it, of which a host fetching it must be one (a holder
	 * serves only hosts of its own). Absent: none said, any.
	 */
	readonly architectures?: readonly ("x86_64" | "aarch64")[];
	/**
	 * With `fetch`: counts the copy a host is to fetch and keep against the account's allowance there
	 * (`Host.savedSnapshotBytesLimit`), before the host is asked. `exhausted` where there is no room for it: another host
	 * is to fetch it. Absent: nothing limits them.
	 */
	readonly claim?: (hostId: string) => Promise<SnapshotCopyClaim>;
}

/** A copy counted on a host that is to be asked for it (`SnapshotCopies.claim`). */
export interface SnapshotCopyClaim {
	/** Counts it there no more: its host refused it. Never rejects. One that may be fetching it stays counted. */
	withdraw(): Promise<void>;
}

/** What a CPU is to a guest: its vendor, family, model and a hash of its CPUID features (`HostCpuFingerprint`). */
export interface CpuFingerprint {
	readonly vendor: string;
	readonly family: number;
	readonly model: number;
	readonly featuresHash: string;
}

/**
 * What a microVM snapshot was made on, as its host said: its host's CPU and its runtime fingerprint (one of a host's
 * `runtimeFingerprints`). Its memory restores only onto a host with the same CPU and its runtime among the host's.
 * Absent from a backend or host that doesn't say.
 */
export interface SnapshotMadeOn {
	readonly cpu?: CpuFingerprint;
	readonly runtime?: string;
}

/** A CPU fingerprint as a host's details show it (`Host.cpuFingerprint`): `AuthenticAMD family 25 model 97, features sha256:0123456789abcdef`. */
export const cpuFingerprintText = (cpu: CpuFingerprint): string =>
	`${cpu.vendor} family ${cpu.family} model ${cpu.model}, features ${cpu.featuresHash}`;

/**
 * Whether a snapshot's memory, made on `made`, restores on a host as its details say it is (`Host.cpuFingerprint` and
 * `runtimeFingerprints`): the same CPU, its features known, and the snapshot's runtime among the host's. A snapshot or
 * host that doesn't say either matches nothing.
 */
export function memoryRestoresOn(
	host: { readonly cpuFingerprint?: string; readonly runtimeFingerprints?: readonly string[] } | undefined,
	made: SnapshotMadeOn,
): boolean {
	if (host?.cpuFingerprint === undefined || made.cpu === undefined || made.cpu.featuresHash === "") return false;
	if (made.runtime === undefined || made.runtime === "") return false;
	return (
		cpuFingerprintText(made.cpu) === host.cpuFingerprint && (host.runtimeFingerprints ?? []).includes(made.runtime)
	);
}
