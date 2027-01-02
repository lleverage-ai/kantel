/**
 * Snapshots on hosts: their refs, what a host says of one it took, and taking, keeping, measuring, reading and deleting
 * them. It needs the hosts service and calls to the sandbox's host, and keeps nothing.
 */
import { type SandboxBackend, type SnapshotMadeOn, snapshotNotHeld, type TakenSnapshot } from "@kantel/compute";
import { isKantelError, KantelError } from "@kantel/contracts";
import { type BackendCalls, fromBase64 } from "./backend-calls.ts";
import { fileList, type HostFileList } from "./backend-files.ts";
import { DISK_COPY_TIMEOUT_MS } from "./checked-calls.ts";
import { cpuFingerprint } from "./facts.ts";
import { HostCallError } from "./host-call-error.ts";
import { kantelErrorFromHost } from "./host-errors.ts";
import {
	HOST_FEATURES,
	HostMethods,
	type HostSnapshotKeep,
	type HostSnapshotRead,
	type HostSnapshotReadParams,
} from "./protocol.ts";
import type { HostsService } from "./service.ts";
import { parseSnapshotRef, savedSnapshotId, snapshotRef } from "./snapshot-refs.ts";

export interface HostSnapshot {
	readonly id: string;
	readonly sizeBytes: number;
	/** Whether it holds the sandbox's memory: a live save does, as does a save of a paused sandbox. */
	readonly memory?: boolean;
	/** On a stop's answer: the sandbox keeps its memory, though this snapshot couldn't hold it too. */
	readonly memoryKept?: boolean;
	/** The host images version its root file system is (image patching); absent when unknown. */
	readonly base?: string;
	/** What of `sizeBytes` is its own, and the files it shares, by holder (`HOST_FEATURES.snapshotSizes`, a keep). */
	readonly uniqueBytes?: number;
	readonly shared?: readonly { readonly snapshots: readonly string[]; readonly bytes: number }[] | null;
	/** What it was made on (`HostSnapshot.cpu` and `runtime` in protocol.ts), checked before it is kept (`madeOn`). */
	readonly cpu?: unknown;
	readonly runtime?: unknown;
}

/** The longest runtime fingerprint kept from a host's answer. */
const MAX_RUNTIME_FINGERPRINT = 512;

/** What a host says a snapshot or template snapshot was made on, where it says it as kantel-host does. */
export const madeOn = (made: { readonly cpu?: unknown; readonly runtime?: unknown }): SnapshotMadeOn => {
	const cpu = cpuFingerprint(made.cpu);
	const runtime = made.runtime;
	return {
		...(cpu === undefined ? {} : { cpu }),
		...(typeof runtime === "string" && runtime !== "" && runtime.length <= MAX_RUNTIME_FINGERPRINT ? { runtime } : {}),
	};
};

/** A snapshot as the compute service keeps it: its ref on its host, its size and its base when the host said. */
export const takenOn = (hostId: string, snap: HostSnapshot): TakenSnapshot => ({
	ref: snapshotRef(hostId, snap.id),
	hostId,
	sizeBytes: snap.sizeBytes,
	...(snap.base === undefined || snap.base === "" ? {} : { base: snap.base }),
	...madeOn(snap),
	...(snap.memory === true ? { memory: true } : {}),
	...(typeof snap.uniqueBytes === "number"
		? {
				uniqueBytes: snap.uniqueBytes,
				shared: (snap.shared ?? []).map((group) => ({
					refs: group.snapshots.map((id) => snapshotRef(hostId, id)),
					bytes: group.bytes,
				})),
			}
		: {}),
});

/**
 * Refuses a host's answer that names another snapshot than the one it was asked to make, whose size, base and memory would
 * be recorded as the new one's. `unavailable`, as what became of the one asked for isn't known: its reserved record stays,
 * for the sweep to delete what the host made of it.
 */
function requireAsked(snap: HostSnapshot, id: string): void {
	if (snap.id === id) return;
	throw new KantelError(
		"unavailable",
		"The snapshot's host answered with another snapshot than the one it was asked for",
	);
}

export const snapshotId = () =>
	`snap_${[...crypto.getRandomValues(new Uint8Array(8))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;

/**
 * A saved snapshot's ID on a host with `features`: one that syncs snapshots (`HOST_FEATURES.snapshotSync`) names it so
 * that its ref is the ID alone (`savedSnapshotId`), its holders the catalogue's; any other, as before, by its host.
 */
const savedIdOn = (features: readonly string[]): string =>
	features.includes(HOST_FEATURES.snapshotSync) ? savedSnapshotId() : snapshotId();

/** A ref's parts (`parseSnapshotRef`): its host absent for a saved snapshot's ID alone. `not_found` for any other. */
export function parseRef(ref: string): { readonly hostId?: string; readonly snapshotId: string } {
	const parsed = parseSnapshotRef(ref);
	if (parsed === undefined) throw new KantelError("not_found", "No such snapshot");
	return parsed;
}

/**
 * A ref naming its host, for a call to that host (its files, its delete, a fork or upgrade from it): the compute plane
 * names a copy on a host so. `not_found` for a saved snapshot's ID alone.
 */
export function onHostRef(ref: string): { readonly hostId: string; readonly snapshotId: string } {
	const { hostId, snapshotId } = parseRef(ref);
	if (hostId === undefined) throw new KantelError("not_found", "No such snapshot on a host");
	return { hostId, snapshotId };
}

export interface BackendSnapshotsOptions {
	readonly hosts: Pick<HostsService, "hub">;
	readonly calls: Pick<BackendCalls, "call" | "featuresOf" | "tierOf">;
	readonly warn: (message: string) => void;
}

export type BackendSnapshots = Pick<
	SandboxBackend,
	"deleteSnapshot" | "keepSnapshot" | "listSnapshotFiles" | "readSnapshotFile" | "snapshotSizes" | "takeSnapshot"
>;

/**
 * Whether a host's refusal is that it hasn't the snapshot, or has lost its files, and not that a path isn't in it: both are
 * `not_found`. A host from before `HostError.noSnapshot`, or a replica from before it that relays the answer, tells them
 * apart by the whole of the message alone.
 */
const lacksSnapshot = (error: unknown, id: string): boolean =>
	error instanceof HostCallError &&
	error.code === "not_found" &&
	(error.noSnapshot ||
		error.message === `no snapshot ${id} on this host` ||
		error.message === `snapshot ${id} has no files on this host`);

/** How a host from before `maxBytes` refuses a microVM's file over its own 16 MiB. */
const OVER_A_HOSTS_LIMIT = / is (\d+) bytes; read it from a running sandbox$/;

export function createBackendSnapshots({ hosts, calls, warn }: BackendSnapshotsOptions): BackendSnapshots {
	const { call, featuresOf, tierOf } = calls;

	/** A call of a snapshot's host, whose refusal is the caller's answer: a path that isn't there, or is no file. */
	const ask = <T>(
		hostId: string,
		method: string,
		params: { readonly snapshotId: string; readonly path: string },
	): Promise<T> =>
		hosts.hub.call<T>(hostId, method, params).catch((error: unknown) => {
			const refused = kantelErrorFromHost(error);
			throw isKantelError(refused) && lacksSnapshot(error, params.snapshotId) ? snapshotNotHeld(refused) : refused;
		});

	return {
		async takeSnapshot(sandboxId, options): Promise<TakenSnapshot> {
			const { hostId, placed } = await tierOf(sandboxId);
			const id = savedIdOn(await featuresOf(hostId));
			await options?.reserve?.({ ref: snapshotRef(hostId, id), hostId });
			// As long as a fork: a live save writes the machine's memory and copies its whole disk. Given up on sooner, it
			// went on and saved a snapshot no one knew the ID of. The disk only unless memory is asked for: a host from before
			// `memory` keeps memory either way, and says so.
			const snap = await call<HostSnapshot>(
				sandboxId,
				"snapshot.save",
				{ snapshotId: id, ...(options?.memory === true ? { memory: true } : {}) },
				{ timeoutMs: DISK_COPY_TIMEOUT_MS, hostId, placed, waited: true },
			);
			requireAsked(snap, id);
			return takenOn(hostId, snap);
		},
		// A saved snapshot of a stopped sandbox, or of a history entry: the host links the automatic snapshot's files into
		// one of its own, which its pruning and the sandbox's delete leave. Asked of a host that says it keeps them; one from
		// before it could (hosts are updated apart from the control plane) is answered `undefined`, so the save shares the
		// automatic snapshot's ref as it did before, and the host may still prune it.
		async keepSnapshot(ref, options): Promise<TakenSnapshot | undefined> {
			const { hostId, snapshotId: from } = onHostRef(ref);
			const features = await featuresOf(hostId);
			if (!features.includes(HOST_FEATURES.snapshotKeep)) {
				warn(
					`hosts: ${hostId} can't keep snapshot ${from} as a copy of its own (no ${HOST_FEATURES.snapshotKeep}): the saved snapshot shares it, and goes when the host prunes it; update kantel-host`,
				);
				return undefined;
			}
			const params: HostSnapshotKeep = { snapshotId: savedIdOn(features), from };
			await options?.reserve?.({ ref: snapshotRef(hostId, params.snapshotId), hostId });
			// The host's errors as Kantel's (a pruned source is `not_found`, a host away `unavailable`), an unanswered call
			// still marked as one: the host may have made the snapshot.
			const snap = await hosts.hub
				.call<HostSnapshot>(hostId, HostMethods.snapshotKeep, params)
				.catch((error: unknown) => {
					throw kantelErrorFromHost(error);
				});
			requireAsked(snap, params.snapshotId);
			// The host's own word on memory: an older automatic snapshot may have lost its own to pruning.
			return { ...takenOn(hostId, snap), memory: snap.memory === true };
		},
		// Each snapshot's full size on the host now, as the refresh reads it; a host that doesn't measure them, none.
		async snapshotSizes(hostId) {
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.snapshotSizes)) return undefined;
			const listed = await hosts.hub
				.call<{ snapshots?: readonly { id?: unknown; sizeBytes?: unknown }[] | null }>(
					hostId,
					HostMethods.snapshotList,
					{ sandboxId: "" },
				)
				.catch((error: unknown) => {
					throw kantelErrorFromHost(error);
				});
			const sizes = new Map<string, number>();
			for (const snap of listed.snapshots ?? []) {
				const { id, sizeBytes } = snap;
				if (typeof id !== "string" || typeof sizeBytes !== "number") continue;
				if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) continue;
				sizes.set(snapshotRef(hostId, id), sizeBytes);
			}
			return sizes;
		},
		async listSnapshotFiles(ref, path, page) {
			const { hostId, snapshotId: id } = onHostRef(ref);
			return fileList(await ask<HostFileList>(hostId, "snapshot.tree", { snapshotId: id, path, ...page }));
		},
		async readSnapshotFile(ref, path, maxBytes) {
			const { hostId, snapshotId: id } = onHostRef(ref);
			const params: HostSnapshotReadParams = { snapshotId: id, path, maxBytes };
			const { data, size } = await ask<HostSnapshotRead>(hostId, "snapshot.read", params).catch((error: unknown) => {
				const over = isKantelError(error, "invalid") ? OVER_A_HOSTS_LIMIT.exec(error.message) : null;
				if (over === null) throw error;
				return { data: "", size: Number(over[1]) };
			});
			// A host from before `maxBytes` sends the whole of a larger one.
			return { bytes: size > maxBytes ? new Uint8Array() : fromBase64(data), size };
		},
		async deleteSnapshot(ref) {
			const { hostId, snapshotId: id } = onHostRef(ref);
			await hosts.hub.call(hostId, "snapshot.delete", { snapshotId: id });
		},
	};
}
