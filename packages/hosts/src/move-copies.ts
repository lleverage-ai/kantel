/**
 * A move's copies, from its source to its target: the calls that make them, sent again while they get anywhere, and
 * where the target fetches them from.
 */
import { KantelError } from "@kantel/contracts";
import { DISK_COPY_TIMEOUT_MS } from "./checked-calls.ts";
import { hostWasAway } from "./host-errors.ts";
import { type MoveId, moveLiveVersion, requireMoving } from "./move-records.ts";
import type { MovesOptions } from "./moves.ts";
import {
	HOST_FEATURES,
	type HostDiskLocateParams,
	type HostDiskLocateResult,
	type HostFetchProgress,
	HostMethods,
	type HostSandboxExportParams,
	type HostSandboxExportResult,
	SANDBOX_MEMORY_KIND,
} from "./protocol.ts";
import type { HostRecord, PlacementRecord } from "./store.ts";

/**
 * How long a move's call whose host's connection went as it waited waits for the host to connect again, to be sent
 * again (`HostsServiceOptions.moveReconnectWaitMs`). A host's connection to the control plane drops now and then (a
 * gateway's link reset, an update), and the copy it was making carries on past it.
 */
export const MOVE_RECONNECT_WAIT_MS = 2 * 60_000;

/** How long a move waiting for its host to connect again waits between looks. */
const MOVE_RECONNECT_POLL_MS = 1_000;

/**
 * How long a move's copy to a host that reports its fetches' bytes (`HOST_FEATURES.fetchBytes`) may go without its
 * fetch moving before it is given up, once `DISK_COPY_TIMEOUT_MS` from its first send have passed: a copy over a slow
 * link goes on for as long as its bytes keep arriving. The host gives up a request to a holder after 2 minutes
 * without a byte, and tries each holder again.
 */
export const MOVE_COPY_STALL_MS = 10 * 60_000;

/** The most a move's copy to a host that reports its fetches' bytes is waited for, however it moves. */
export const MOVE_COPY_CEILING_MS = 24 * 60 * 60_000;

/** How often a move's copy's progress is looked at: as often as its target reports it, on its heartbeat. */
const MOVE_COPY_POLL_MS = 15_000;

/** How far each fetch had got at a move's last look at its target's (`copyMoved`): its bytes and blocks in place. */
type FetchesSeen = ReadonlyMap<string, { readonly bytes: number; readonly inPlace: number }>;

/**
 * Whether a move's copy of `sandboxId` moved since `seen`, by its target's fetches as it last reported them
 * (`HostCapacity.fetches`), and how far they have got now. A fetch of the sandbox's (its disk's, or its memory's) moved
 * when its bytes or blocks in place went up. With none of its own under way, any of the host's moving is: its own
 * waits its turn behind them, or for the root image its disk is over.
 */
function copyMoved(
	fetches: readonly HostFetchProgress[],
	sandboxId: string,
	seen: FetchesSeen,
): { readonly moved: boolean; readonly seen: FetchesSeen } {
	const running = fetches.filter((fetch) => fetch.state === "running");
	const own = running.filter(
		(fetch) => fetch.objectId === sandboxId && (fetch.kind === "sandbox" || fetch.kind === SANDBOX_MEMORY_KIND),
	);
	const now = new Map<string, { bytes: number; inPlace: number }>();
	let moved = false;
	for (const fetch of own.length > 0 ? own : running) {
		const key = `${fetch.kind}/${fetch.objectId}/${fetch.version}`;
		const at = { bytes: fetch.bytes ?? 0, inPlace: fetch.inPlace };
		const before = seen.get(key) ?? { bytes: 0, inPlace: 0 };
		if (at.bytes > before.bytes || at.inPlace > before.inPlace) moved = true;
		now.set(key, at);
	}
	return { moved, seen: now };
}

export function createMoveCopies(
	options: Pick<
		MovesOptions,
		| "store"
		| "hub"
		| "onHost"
		| "records"
		| "compute"
		| "moveReconnectWaitMs"
		| "closing"
		| "pauseUnlessClosed"
		| "clock"
		| "log"
	>,
) {
	const { store, hub, onHost, compute, closing, pauseUnlessClosed, clock, log } = options;
	const { sendsBy, moment } = options.records;
	const moveReconnectWaitMs = options.moveReconnectWaitMs ?? MOVE_RECONNECT_WAIT_MS;

	/**
	 * `disk.locate` for a move's export (kind `sandbox`): only to the move's target, while the move is under way with
	 * that version and its source has made it (its map digest kept), from the source, at its mesh address, with a grant
	 * naming the sandbox's account. `not_found` otherwise: a fetch of it is no use.
	 */
	const locateMove = async (hostId: string, params: HostDiskLocateParams): Promise<HostDiskLocateResult> => {
		const missing = () => new KantelError("not_found", "No such move under way to this host");
		const placement = await store.getPlacement(params.objectId);
		const move = placement?.move;
		if (placement === undefined || move === undefined || move.target !== hostId) throw missing();
		// Its export, its memory, or a running sandbox's first copy.
		const digest =
			params.kind === SANDBOX_MEMORY_KIND
				? params.version === move.operationId
					? move.memoryDigest
					: undefined
				: params.version === move.operationId
					? move.mapDigest
					: move.live === true && params.version === moveLiveVersion(move.operationId)
						? move.liveDigest
						: undefined;
		if (digest === undefined) throw missing();
		return grantMove(placement, move.target, digest, params.version, params.kind === SANDBOX_MEMORY_KIND);
	};

	/**
	 * Where a version of a move's export (its own, or a running sandbox's first copy) is for its target: its source, at
	 * its mesh address, with a grant naming the target.
	 */
	const grantMove = async (
		placement: PlacementRecord,
		target: string,
		mapDigest: string,
		version: string,
		memory = false,
	): Promise<HostDiskLocateResult & { readonly grant: string }> => {
		const source = await store.getHost(placement.hostId);
		const address = source?.mesh?.address;
		if (address === undefined) {
			throw new KantelError("unavailable", "The sandbox's host has no address in its pool's mesh");
		}
		if (compute.link?.grantFetch === undefined) {
			throw new KantelError("not_supported", "The compute plane signs no fetch grants here");
		}
		if (placement.owner === undefined) throw new KantelError("invalid", "The sandbox has no account");
		const grant = await compute.link.grantFetch({
			kind: memory ? SANDBOX_MEMORY_KIND : "sandbox",
			objectId: placement.sandboxId,
			version,
			accountId: placement.owner,
			from: [placement.hostId],
			to: target,
		});
		return { mapDigest, holders: [{ hostId: placement.hostId, address }], grant };
	};

	/**
	 * Watches a move's copy to `hostId`, sent first at `first`, by the fetches its host reports
	 * (`HOST_FEATURES.fetchBytes`), every `MOVE_COPY_POLL_MS`: its `signal` aborts once the copy hasn't moved
	 * (`copyMoved`) for `MOVE_COPY_STALL_MS`, and not before `DISK_COPY_TIMEOUT_MS` from `first`. Through the
	 * call's every send, so a copy sent again keeps when it last moved. A read of the host that fails is tried at
	 * the next look.
	 */
	const watchCopy = (sandboxId: string, hostId: string, first: number) => {
		const controller = new AbortController();
		let seen: FetchesSeen = new Map();
		let movedAt = first;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const look = async () => {
			try {
				const host = await store.getHost(hostId);
				const now = clock.now();
				const looked = copyMoved(host?.capacity?.fetches ?? [], sandboxId, seen);
				seen = looked.seen;
				if (looked.moved) movedAt = now;
				if (now >= Math.max(first + DISK_COPY_TIMEOUT_MS, movedAt + MOVE_COPY_STALL_MS)) {
					controller.abort();
					return;
				}
			} catch {
				// Looked at again next time.
			}
			if (!stopped) timer = setTimeout(() => void look(), MOVE_COPY_POLL_MS);
		};
		timer = setTimeout(() => void look(), MOVE_COPY_POLL_MS);
		return {
			signal: controller.signal,
			/** How long the copy had gone without moving. */
			stalledMs: () => clock.now() - movedAt,
			stop: () => {
				stopped = true;
				if (timer !== undefined) clearTimeout(timer);
			},
		};
	};

	/**
	 * One of the move's copies, or its source's stop, on `host`: sent again, with its params made afresh (a grant
	 * renewed), when its host's connection goes as it waits (`hostWasAway`). The host carries the copy on past its
	 * connection, and the same call again answers it: an export the version it made, an import its fetch under way
	 * or done, a stop fenced on the first copy the sandbox stopped. Only while the host is back within
	 * `moveReconnectWaitMs`, within the call's own time from its first send, and never once the service closes; any other
	 * failure is the call's own. Each send is refused once the move isn't under way (`requireMoving`).
	 * The call's time is `DISK_COPY_TIMEOUT_MS`, but an import on a host that reports its fetches' bytes
	 * (`HOST_FEATURES.fetchBytes`), which goes on while its fetch moves (`watchCopy`), within
	 * `MOVE_COPY_CEILING_MS`.
	 */
	const copyCall = async <T>(
		{ sandboxId, operationId }: MoveId,
		hostId: string,
		method: string,
		params: () => Promise<object>,
		known?: HostRecord,
	): Promise<T> => {
		const first = clock.now();
		// Its caller has just written how far the move is, or waited (to stop it, for its host) since: this copy's own sends may
		// be far apart.
		const since = moment();
		const stands = (latest: PlacementRecord | undefined) => requireMoving(latest, operationId);
		// An import on a host that reports its fetches' bytes is waited for while its fetch moves.
		const watched =
			method === HostMethods.sandboxImport && known?.facts?.features?.includes(HOST_FEATURES.fetchBytes) === true;
		const until = first + (watched ? MOVE_COPY_CEILING_MS : DISK_COPY_TIMEOUT_MS);
		const stall = watched ? watchCopy(sandboxId, hostId, first) : undefined;
		/** Whether the copy was given up as stalled (a function: its signal aborts as the call waits). */
		const stalled = () => stall?.signal.aborted === true;
		try {
			for (;;) {
				try {
					return await onHost<T>(
						hostId,
						method,
						await params(),
						{
							timeoutMs: Math.max(1, until - clock.now()),
							onSend: sendsBy({ sandboxId, hostId, since, waited: true }, stands),
							...(stall === undefined ? {} : { signal: stall.signal }),
						},
						known,
					);
				} catch (error) {
					if (stall !== undefined && stalled()) {
						throw new KantelError(
							"unavailable",
							`The sandbox's copy to its new host made no progress for ${Math.round(stall.stalledMs() / 60_000)} minutes`,
						);
					}
					if (!hostWasAway(error)) throw error;
					const back = Math.min(until, clock.now() + moveReconnectWaitMs);
					do {
						if (clock.now() >= back || closing.signal.aborted || stalled()) throw error;
						await pauseUnlessClosed(MOVE_RECONNECT_POLL_MS);
					} while (!hub.connected(hostId));
					log(`[hosts] the move of ${sandboxId}'s ${method} on host ${hostId} lost its answer; sent again`);
				}
			}
		} finally {
			stall?.stop();
		}
	};

	/** A version of the sandbox exported on its source, and its map digests (its memory's too, with `memory`). */
	const exportOf = async (
		move: MoveId,
		sourceHostId: string,
		params: Omit<HostSandboxExportParams, "sandboxId">,
	): Promise<HostSandboxExportResult> => {
		const exported = await copyCall<HostSandboxExportResult>(
			move,
			sourceHostId,
			HostMethods.sandboxExport,
			async () => ({ sandboxId: move.sandboxId, ...params }),
		);
		const digest = (value: unknown) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
		if (!digest(exported.mapDigest)) {
			throw new KantelError("unavailable", "The sandbox's host answered its export without a map digest");
		}
		if (params.memory === true && !digest(exported.memoryMapDigest)) {
			throw new KantelError("unavailable", "The sandbox's host answered its export without its memory's map digest");
		}
		return exported;
	};

	return { locateMove, grantMove, copyCall, exportOf };
}
