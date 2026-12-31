/**
 * A microVM moved to another host in its pool: its copy exported and fetched, the placement switched once it runs
 * there. The move is kept on the placement from before anything is sent until then, so any gateway can settle one that
 * was cut short: switched, it is done; not switched, it is rolled back.
 */
import { upgradeOutcomeUnknown } from "@kantel/compute";
import { type Clock, isKantelError, KantelError, placementError } from "@kantel/contracts";
import { DISK_COPY_TIMEOUT_MS, type OnHost } from "./checked-calls.ts";
import type { LinkedCompute } from "./compute-link.ts";
import type { ReliableHub } from "./host-calls.ts";
import { hostWasAway } from "./host-errors.ts";
import type { HostRoom } from "./host-room.ts";
import { shortId } from "./ids.ts";
import type { LeftCopies } from "./left-copies.ts";
import { type MoveMemoryWay, moveLinkRate, moveMemoryWay, movePauseMs } from "./move-memory.ts";
import { asReported, type PlacementRecords } from "./placement-records.ts";
import type { SandboxPlacement } from "./placing.ts";
import {
	HOST_FEATURES,
	type HostDiskLocateParams,
	type HostDiskLocateResult,
	type HostFetchProgress,
	type HostGitSigning,
	HostMethods,
	type HostMountStatus,
	type HostSandbox,
	type HostSandboxExportParams,
	type HostSandboxExportResult,
	type HostSandboxMemory,
	SANDBOX_MEMORY_KIND,
} from "./protocol.ts";
import { sane, supportsGitSigning } from "./reported-host.ts";
import { type Candidate, isRefusal, place } from "./scheduler.ts";
import { admits, type HostRecord, type HostStore, isLeftover, type PlacementRecord } from "./store.ts";

/**
 * A microVM's move to another host in its pool (`sandboxes.move`, docs/design/disk-store.md, "Moving a sandbox to
 * another host"): Kantel's ID for it, which its source exports as the version of the sandbox's object and its target
 * fetches; the hosts it may go to, or the one asked for; whether it runs; and how it starts there.
 */
export interface MoveSandboxInput {
	readonly operationId: string;
	/** Its account: an account's own host takes only that account's sandboxes. */
	readonly owner?: string;
	/** Only these hosts may take it (the control plane's eligible hosts); its own is never one. */
	readonly hostIds?: readonly string[];
	/** The one host asked for, among `hostIds`. */
	readonly to?: string;
	/** The pool it is kept to: the target must be in it as it admits the move, as its own host is. */
	readonly poolId?: string;
	/** Present when the moved sandbox uses host-side Git signing (restricts targets to signing-capable hosts). */
	readonly gitSigning?: HostGitSigning;
	/**
	 * The start's params on the target, for the features it reports, as a boot sends them (its egress, revision and the
	 * mounts that host takes), and how to read the mounts' statuses from its answer.
	 */
	readonly start: (features: readonly string[]) => {
		readonly params: object;
		readonly mounts?: (sandbox: HostSandbox) => readonly HostMountStatus[] | undefined;
	};
	/** Told, with the target, once the sandbox's files are there and it starts there. */
	readonly onStarting?: (hostId: string) => void;
	/**
	 * It runs (`HOST_FEATURES.sandboxMoveRunning` on both hosts): copied as it runs, then stopped without its memory,
	 * copied again over the first copy (only the blocks written since), and started on the target.
	 */
	readonly running?: boolean;
	/**
	 * Awaited, with the target, before a running sandbox is stopped for its final copy: rejects when it may not be
	 * stopped (it changed meanwhile), and the move is rolled back with the sandbox running where it was.
	 */
	readonly onStopping?: (hostId: string) => Promise<void>;
	/** Told, with the target, once a running sandbox is stopped and its final copy is being made. */
	readonly onFinalCopy?: (hostId: string) => void;
	/**
	 * Keep its memory (`HOST_FEATURES.sandboxMoveMemory` on both hosts), where the target's CPU and runtime match: a
	 * running sandbox is stopped keeping it, and a paused one's goes, so it carries on there. A target where it can be
	 * kept is chosen first. Elsewhere it restarts, as without.
	 */
	readonly keepMemory?: boolean;
	/**
	 * Awaited once the target is chosen and the move kept on the placement, before anything is sent: the target, and
	 * whether its memory goes too (and why not; the reason names no host). A rejection gives the move up, its intent
	 * cleared, or, where that can't be done (or the move was sent before), rejects `upgradeOutcomeUnknown`, for
	 * `settleMove`.
	 */
	readonly onPlanned?: (hostId: string, memory: MoveMemoryWay) => Promise<void>;
}

/** A move's dry run (`sandboxes.planMove`): its account, the hosts it may go to, its pool, and whether it runs. */
export interface MovePlanInput {
	readonly owner?: string;
	readonly hostIds?: readonly string[];
	readonly poolId?: string;
	readonly running?: boolean;
	readonly gitSigning?: HostGitSigning;
}

/**
 * One host a move may take a sandbox to, as a dry run answers it: whether a move there keeps its memory (and why not),
 * and for one that does, the pause it is expected to take (`pauseMs`: `memoryBytes` over the link's rate, as the hosts
 * measured it or, with neither measured, assumed).
 */
export interface MovePlanHost {
	readonly hostId: string;
	readonly memory: MoveMemoryWay;
	readonly memoryBytes?: number;
	readonly pauseMs?: number;
	readonly bytesPerSecond?: number;
	readonly rateMeasured?: boolean;
}

/** The version a running sandbox's first copy is exported as, made as it runs: its move's, marked. */
export const moveLiveVersion = (operationId: string): string => `${operationId}-live`;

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

export interface MovesOptions {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "connected" | "reached">;
	readonly onHost: OnHost;
	readonly records: Pick<PlacementRecords, "hostOf" | "placementOf">;
	readonly room: Pick<HostRoom, "reservedOn" | "reserve">;
	readonly copies: Pick<LeftCopies, "cleanUpSource" | "oweCleanup">;
	readonly compute: LinkedCompute;
	/** How long a gateway's claim on rolling one back lasts. */
	readonly settleLeaseMs: number;
	readonly moveReconnectWaitMs?: number;
	/** Aborted as the service closes. */
	readonly closing: Pick<AbortController, "signal">;
	/** Resolves after `ms`, or at once when the service closes. */
	readonly pauseUnlessClosed: (ms: number) => Promise<void>;
	readonly clock: Clock;
	readonly log: (message: string) => void;
}

export interface Moves {
	/**
	 * Moves a stopped microVM to another host in its pool (`HOST_FEATURES.sandboxMove` on both), with its ID: its disk
	 * and sticky drives exported on its host and fetched by the target from it over the pool's mesh, then started there.
	 * The move is kept on the placement before anything is sent, the target reserved, and the placement switched only
	 * once the sandbox runs there; its source's copy is then deleted, owed until that host confirms it. A failure before
	 * the switch rolls it back: the target's copy cancelled, the source's export deleted, the sandbox stopped where it
	 * was. `upgradeOutcomeUnknown` when that can't be done yet (`settleMove` says). Sent again with the same
	 * `operationId`, it goes on with the first.
	 */
	move(sandboxId: string, input: MoveSandboxInput): Promise<SandboxPlacement>;
	/**
	 * A move's dry run: each host a move of the sandbox may take it to now (as `move` would choose among them, room
	 * and all), with what it does with its memory and the pause it would take. Nothing is kept or sent but the
	 * sandbox's host's `sandbox.memory`. Refused as `move` refuses one that can't move.
	 */
	planMove(sandboxId: string, input: MovePlanInput): Promise<readonly MovePlanHost[]>;
	/**
	 * Move `operationId`'s outcome, for one whose answer or gateway was lost: done (switched, the sandbox running on its
	 * new host), or failed and rolled back. Rejects while a host its rollback needs can't be reached.
	 */
	settleMove(
		sandboxId: string,
		operationId: string,
	): Promise<
		| { readonly state: "done"; readonly moved: SandboxPlacement }
		| { readonly state: "failed"; readonly reason?: string }
	>;
	/** `disk.locate` for a move's export, or its memory's, asked by the host it moves to. */
	locateMove(hostId: string, params: HostDiskLocateParams): Promise<HostDiskLocateResult>;
}

export function createMoves(options: MovesOptions): Moves {
	const { store, hub, onHost, compute, settleLeaseMs, closing, pauseUnlessClosed, clock, log } = options;
	const { hostOf, placementOf } = options.records;
	const { reservedOn, reserve } = options.room;
	const { cleanUpSource, oweCleanup } = options.copies;
	const moveReconnectWaitMs = options.moveReconnectWaitMs ?? MOVE_RECONNECT_WAIT_MS;

	/** Whether a placement is still the move `operationId` is under way on: the sandbox on its source, not switched. */
	const movingBy = (placement: PlacementRecord | undefined, operationId: string): placement is PlacementRecord =>
		placement?.tier === "microvm" && placement.move?.operationId === operationId;

	/**
	 * Clears move `operationId` off its placement (`settling` by `token`, where given), as the placement is now: its
	 * host's reports since are kept, and a placement another gateway settled, or a later move's, is left as it is.
	 * Whether it did.
	 */
	const clearMove = async (sandboxId: string, operationId: string, token?: string): Promise<boolean> =>
		(await store.updatePlacement(sandboxId, (latest) => {
			if (!movingBy(latest, operationId)) return undefined;
			if (token !== undefined && latest.move?.settling?.by !== token) return undefined;
			const { move: _done, ...placed } = latest;
			return { ...placed, updatedAt: clock.now() };
		})) !== undefined;

	/**
	 * Rolls back a move that hasn't switched: the target's copy cancelled (`sandbox.import.cancel`: whatever it fetched,
	 * and a sandbox it made or started there, deleted, and never made after by an import still under way), the source's
	 * export deleted (a running sandbox's first copy too), the move cleared off the placement, which never left the
	 * source. A sandbox the move stopped there is left stopped: the compute plane starts it again. Claimed first, as an upgrade's
	 * rollback is (`move.settling`, for `settleLeaseMs`), so only one gateway sends the compensating calls at a time, and
	 * each only while its claim and the move still stand. `done` once rolled back; `unreachable` when a host couldn't be
	 * reached (the claim let go, the move left on the placement to be settled later); `busy` while another gateway has
	 * it; `superseded` when it is no longer this rollback's.
	 */
	const rollBackMove = async (
		sandboxId: string,
		operationId: string,
	): Promise<"done" | "unreachable" | "busy" | "superseded"> => {
		const token = shortId("rbm");
		const claimed = await store.updatePlacement(sandboxId, (latest) => {
			if (!movingBy(latest, operationId) || latest.move === undefined) return undefined;
			const held = latest.move.settling;
			if (held !== undefined && held.until > clock.now()) return undefined;
			return {
				...latest,
				move: {
					...latest.move,
					settling: { by: token, until: clock.now() + settleLeaseMs },
					rollingBack: true,
				},
			};
		});
		if (claimed?.move === undefined) {
			return movingBy(await store.getPlacement(sandboxId), operationId) ? "busy" : "superseded";
		}
		const stillOurs = async () => {
			const read = await store.getPlacement(sandboxId);
			return movingBy(read, operationId) && read.move?.settling?.by === token;
		};
		const letGo = () =>
			store
				.updatePlacement(sandboxId, (latest) => {
					if (!movingBy(latest, operationId) || latest.move?.settling?.by !== token) return undefined;
					const { settling: _gone, ...move } = latest.move;
					return { ...latest, move };
				})
				.catch(() => undefined);
		// A running sandbox's move made a first copy too, as a version of its own.
		const versions = claimed.move.live === true ? [operationId, moveLiveVersion(operationId)] : [operationId];
		for (const [hostId, method] of [
			[claimed.move.target, HostMethods.sandboxImportCancel],
			[claimed.hostId, HostMethods.sandboxExportDelete],
		] as const) {
			if (!(await stillOurs())) return "superseded";
			// A host an operator revoked never connects again: nothing of the move is left there to undo.
			const host = await store.getHost(hostId);
			if (host === undefined || host.revoked) continue;
			for (const version of versions) {
				try {
					await onHost(hostId, method, { sandboxId, version });
				} catch (error) {
					if (!(isKantelError(error) && error.code === "not_found")) {
						await letGo();
						return "unreachable";
					}
				}
			}
		}
		return (await clearMove(sandboxId, operationId, token)) ? "done" : "superseded";
	};

	/** Whether move `operationId` switched the placement (`moved`, kept until another move), its copy deleted or not. */
	const switchedBy = (placement: PlacementRecord | undefined, operationId: string): boolean =>
		placement?.moved !== undefined &&
		placement.moved.operationId === operationId &&
		placement.hostId !== placement.moved.from;

	/**
	 * A switched move's sandbox, as its new host has it, or as its placement does where that host can't say: the switch is
	 * what settles the move, so a host gone since (away, lost or revoked) never holds it up.
	 */
	const movedTo = async (placement: PlacementRecord): Promise<SandboxPlacement> => {
		const { sandboxId, tier, size, createdAt } = placement;
		const sandbox = await onHost<HostSandbox>(placement.hostId, HostMethods.get, { sandboxId }).catch(
			(error: unknown): HostSandbox => {
				if (!isKantelError(error)) throw error;
				return { id: sandboxId, tier, size, state: placement.state as HostSandbox["state"], createdAt };
			},
		);
		const host = await store.getHost(placement.hostId);
		return {
			sandbox,
			hostId: placement.hostId,
			placement,
			nestedVirtualisation: host?.facts?.nested ?? false,
			...(host?.poolId === undefined ? {} : { poolId: host.poolId }),
		};
	};

	/**
	 * A move's outcome, settled: one switched (`moved`) is done; one not switched is rolled back, however far it got.
	 * Rejects while a host its rollback needs can't be reached, or another gateway is settling it.
	 */
	const settleMoveWith = async (
		sandboxId: string,
		operationId: string,
	): Promise<
		| { readonly state: "done"; readonly moved: SandboxPlacement }
		| { readonly state: "failed"; readonly reason?: string }
	> => {
		const placement = await store.getPlacement(sandboxId);
		if (placement === undefined) return { state: "failed", reason: "The sandbox is gone" };
		if (switchedBy(placement, operationId)) return { state: "done", moved: await movedTo(placement) };
		if (!movingBy(placement, operationId)) return { state: "failed", reason: "The move never began, or was undone" };
		const rolled = await rollBackMove(sandboxId, operationId);
		if (rolled === "unreachable") {
			throw new KantelError("unavailable", "A host the move used can't be reached to roll it back yet");
		}
		if (rolled === "busy") throw new KantelError("unavailable", "The move is being settled by another gateway");
		if (rolled === "superseded") {
			// Not this rollback's to finish: switched meanwhile, or another gateway's. Read again.
			const now = await store.getPlacement(sandboxId);
			if (now !== undefined && switchedBy(now, operationId)) return { state: "done", moved: await movedTo(now) };
			if (movingBy(now, operationId)) {
				throw new KantelError("unavailable", "The move is being settled by another gateway");
			}
		}
		return { state: "failed", reason: "The move didn't finish, and was rolled back" };
	};

	/**
	 * The hosts a microVM placed as `source` may move to, as a move chooses among them: its host (which must move
	 * sandboxes, a running one's too with `live`, be in its pool's mesh with sync on, and be connected), the other hosts
	 * of its pool it may use (`listed`), those of them that can take it (`able`: they move sandboxes, are in the mesh and
	 * of the same architecture), and the request and candidates the scheduler places it with.
	 */
	const moveCandidates = async (
		source: PlacementRecord,
		input: {
			readonly owner?: string;
			readonly hostIds?: readonly string[];
			readonly to?: string;
			readonly gitSigning?: HostGitSigning;
		},
		live: boolean,
	) => {
		const sourceHost = sane(await hostOf(source.hostId));
		const meshed = (host: HostRecord) =>
			host.mesh !== undefined && host.poolId !== undefined && host.mesh.poolId === host.poolId;
		const moves = (host: HostRecord) =>
			host.facts?.features?.includes(HOST_FEATURES.sandboxMove) === true &&
			(!live || host.facts.features.includes(HOST_FEATURES.sandboxMoveRunning));
		if (!moves(sourceHost)) {
			throw new KantelError(
				"not_supported",
				live
					? `The sandbox's host ${sourceHost.name} can't move a running sandbox; stop it first, or upgrade its kantel-host`
					: `The sandbox's host ${sourceHost.name} can't move sandboxes; upgrade its kantel-host`,
			);
		}
		if (!meshed(sourceHost) || !(await (compute.link?.poolSync?.(sourceHost.poolId ?? "") ?? false))) {
			throw new KantelError(
				"not_supported",
				"The sandbox's host isn't in its pool's mesh: turn the pool's sync on to move sandboxes between its hosts",
			);
		}
		if (!(await hub.reached(sourceHost.id))) {
			throw new KantelError("unavailable", `The sandbox's host ${sourceHost.name} isn't connected`);
		}
		const only = input.hostIds === undefined ? undefined : new Set(input.hostIds);
		// Never off its pool (its host's, which it is in), nor onto a host it may not use.
		const listed = (await store.listHosts())
			.map(sane)
			.filter((host) => host.id !== sourceHost.id && (only === undefined || only.has(host.id)))
			.filter((host) => input.to === undefined || host.id === input.to)
			.filter((host) => host.accountId === undefined || host.accountId === input.owner)
			.filter((host) => host.poolId !== undefined && host.poolId === sourceHost.poolId);
		if (input.to !== undefined && listed.length === 0) {
			throw placementError(
				"unavailable",
				"host_unavailable",
				"The host asked for isn't one this sandbox may move to: another host in its pool that it may use",
			);
		}
		// A host that fetches it (`sandboxMove`, in the mesh) and boots its disk: its root image is the same
		// architecture's, and the host gets the image itself (`sandbox.import` refuses one it can't have).
		const able = listed.filter(
			(host) =>
				moves(host) &&
				meshed(host) &&
				host.facts?.arch === sourceHost.facts?.arch &&
				(input.gitSigning === undefined || supportsGitSigning(host)),
		);
		const shape = /^custom-/.test(source.size)
			? { vcpus: source.vcpus, memoryMiB: source.memoryMiB, diskGiB: source.diskGiB }
			: undefined;
		const request = {
			tier: "microvm" as const,
			...(shape === undefined ? { size: source.size } : { shape }),
			...(input.owner === undefined ? {} : { owner: input.owner }),
		};
		const candidateOf = (host: HostRecord): Candidate => {
			const held = reservedOn(host);
			return {
				host,
				connected: hub.connected(host.id),
				reservedMemoryMiB: held.memoryMiB,
				reservedDiskGiB: held.diskGiB,
				heldMemory: held.memory,
				owners: new Set(),
			};
		};
		return { sourceHost, listed, able, request, candidateOf, custom: shape !== undefined };
	};

	/**
	 * What a move of a sandbox with its memory would carry, as its host says (`sandbox.memory`): undefined from a host
	 * that doesn't move memory, which keeps none.
	 */
	const memoryOf = async (sourceHost: HostRecord, sandboxId: string): Promise<HostSandboxMemory | undefined> => {
		if (sourceHost.facts?.features?.includes(HOST_FEATURES.sandboxMoveMemory) !== true) return undefined;
		const told = await onHost<HostSandboxMemory>(sourceHost.id, HostMethods.sandboxMemory, { sandboxId });
		if (typeof told?.memory !== "boolean" || typeof told.bytes !== "number" || !Number.isFinite(told.bytes)) {
			throw new KantelError("unavailable", "The sandbox's host answered what its memory is in a shape it doesn't take");
		}
		return {
			memory: told.memory,
			bytes: Math.max(0, told.bytes),
			...(typeof told.runtime === "string" && told.runtime !== "" ? { runtime: told.runtime } : {}),
			...(typeof told.refused === "string" && told.refused !== "" ? { refused: told.refused } : {}),
		};
	};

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

	return {
		locateMove,
		async move(sandboxId, input) {
			const { operationId } = input;
			let source = await placementOf(sandboxId);
			// Sent again once it has switched: done, as it is; once its rollback has begun, that is finished instead.
			if (switchedBy(source, operationId)) return movedTo(source);
			if (source.move?.operationId === operationId && source.move.rollingBack === true) {
				const outcome = await settleMoveWith(sandboxId, operationId);
				if (outcome.state === "done") return outcome.moved;
				throw new KantelError("unavailable", `The move didn't happen: ${outcome.reason ?? "it was rolled back"}`);
			}
			if (source.tier !== "microvm" || isLeftover(source)) {
				throw new KantelError("conflict", "Only a microVM moves to another host");
			}
			if (source.upgrade !== undefined) throw new KantelError("conflict", "The sandbox is being upgraded");
			if (source.move !== undefined && source.move.operationId !== operationId) {
				throw new KantelError("conflict", "Another move of the sandbox is under way");
			}
			// What an earlier move or upgrade left on another host is deleted first: the switch below owes its source the
			// same, and one placement owes one host at a time.
			if (source.cleanup !== undefined && source.cleanup.hostId !== source.hostId) {
				const owed = source.cleanup.hostId;
				source = (await cleanUpSource(owed, sandboxId)) ?? source;
				if (source.cleanup !== undefined) {
					throw new KantelError(
						"unavailable",
						`What the sandbox's last move left on host ${owed} isn't deleted yet; try again once that host is back`,
					);
				}
			}
			// A running sandbox's (its intent says, once written): copied as it runs, stopped, copied again over that.
			const live = source.move === undefined ? input.running === true : source.move.live === true;
			// Running as its host last said, or stopped (it exited meanwhile): its stop below is then done already.
			const movable = (state: string) => state === "stopped" || (live && state === "running");
			if (source.move === undefined && !movable(source.state)) {
				throw new KantelError(
					"conflict",
					`The sandbox is ${source.state} on its host: only a ${live ? "running or stopped" : "stopped"} sandbox moves`,
				);
			}
			const { sourceHost, listed, able, request, candidateOf, custom } = await moveCandidates(source, input, live);
			// What its memory is, where it is asked to keep it: told by its host (a host that can't say keeps none).
			const keepAsked = source.move === undefined && input.keepMemory === true;
			const memory = keepAsked ? await memoryOf(sourceHost, sandboxId) : undefined;
			const wayTo = (host: HostRecord): MoveMemoryWay =>
				source.move !== undefined
					? { kept: source.move.memory === true }
					: moveMemoryWay(sourceHost, host, memory, keepAsked);
			// A retry of the same move goes on to the target its intent names.
			const retried = source.move === undefined ? undefined : listed.find((host) => host.id === source.move?.target);
			// Asked to keep its memory: a host it can be kept on is chosen first, else any (which restarts it).
			const keepers = keepAsked ? able.filter((host) => wayTo(host).kept) : [];
			const preferred = keepers.length === 0 ? undefined : place(request, keepers.map(candidateOf));
			const chosen =
				retried !== undefined && source.move !== undefined
					? { host: retried, size: source.move.size, custom, fullness: 0 }
					: preferred !== undefined && !isRefusal(preferred)
						? preferred
						: place(request, able.map(candidateOf));
			if (isRefusal(chosen)) {
				throw placementError(
					"exhausted",
					chosen.code,
					able.length === 0
						? listed.length === 0
							? "No other host in the sandbox's pool may take it"
							: `No other host in the sandbox's pool can take a moved sandbox: each needs a kantel-host that moves ${live ? "running " : ""}sandboxes, in the pool's mesh, of the same architecture`
						: chosen.reason,
				);
			}
			const target = chosen.host;
			const way = wayTo(target);
			const size = {
				name: source.size,
				vcpus: chosen.size.vcpus,
				memoryMiB: chosen.size.memoryMiB,
				diskGiB: chosen.size.diskGiB,
			};
			// The move, kept on the placement before anything is sent: where its copy may be, so one whose gateway or
			// answer is lost is settled (`settleMove`) rather than guessed. Only on the stopped microVM it was read as,
			// with no other move or upgrade on it, and never on one a lost host's fence holds (`sandboxes.fence`).
			const intended = await store.updatePlacement(sandboxId, (latest) =>
				latest.hostId === source.hostId &&
				latest.tier === "microvm" &&
				latest.upgrade === undefined &&
				latest.fenced === undefined &&
				(latest.move === undefined
					? movable(latest.state) && latest.cleanup === undefined
					: latest.move.operationId === operationId && latest.move.target === target.id)
					? {
							...latest,
							move: latest.move ?? {
								operationId,
								target: target.id,
								phase: "copy",
								size,
								...(live ? { live: true as const } : {}),
								...(way.kept ? { memory: true as const } : {}),
							},
							updatedAt: clock.now(),
						}
					: undefined,
			);
			if (intended?.move === undefined) {
				throw new KantelError("conflict", "The sandbox changed, or another move of it began; try again");
			}
			// Read again once the intent is written, as an upgrade's target is: a drain or a pool move written before this
			// read refuses it (its intent goes, nothing sent yet), and one written after finds the intent (`holds`).
			const taking = source.move === undefined ? await store.getHost(target.id) : target;
			if (!admits(taking, input.poolId ?? sourceHost.poolId)) {
				await clearMove(sandboxId, operationId);
				throw placementError(
					"unavailable",
					"host_unavailable",
					`The host ${target.name} is draining, or was moved to another pool`,
				);
			}
			// Said before anything is sent: where it goes, and whether its memory goes too (or why it restarts). One the
			// caller can't record gives the move up, its intent cleared.
			try {
				await input.onPlanned?.(target.id, way);
			} catch (error) {
				// Given up only once its intent is gone; a move sent again may have sent things already, and one whose
				// intent couldn't be cleared is still on the placement: either is settled (`settleMove`), never forgotten.
				const cleared = source.move === undefined && (await clearMove(sandboxId, operationId).catch(() => false));
				if (cleared) throw error;
				throw upgradeOutcomeUnknown(
					`The move couldn't be recorded as it began (${error instanceof Error ? error.message : String(error)}), and is settled instead`,
				);
			}
			reserve(target.id, size.memoryMiB, size.diskGiB);
			/** Rolls the move back: only before the placement is switched, with the sandbox still on its source. */
			const rollBack = async (error: unknown): Promise<never> => {
				const rolled = await rollBackMove(sandboxId, operationId).catch(() => "unreachable" as const);
				if (rolled === "done") throw error;
				throw upgradeOutcomeUnknown(
					rolled === "unreachable"
						? `The move failed (${error instanceof Error ? error.message : String(error)}) and couldn't be rolled back yet: a host didn't answer`
						: `The move failed (${error instanceof Error ? error.message : String(error)}), and another gateway is settling it`,
				);
			};
			let started: HostSandbox;
			let mounts: readonly HostMountStatus[] | undefined;
			/**
			 * Changes the move on the placement, only while it is this one's and no rollback has begun (one that has may be
			 * cancelling the target's copies as this runs).
			 */
			const moveOn = async (
				change: (move: NonNullable<PlacementRecord["move"]>) => NonNullable<PlacementRecord["move"]>,
			) => {
				const written = await store.updatePlacement(sandboxId, (latest) =>
					movingBy(latest, operationId) &&
					latest.move !== undefined &&
					latest.move.rollingBack !== true &&
					latest.move.settling === undefined
						? { ...latest, move: change(latest.move) }
						: undefined,
				);
				if (written === undefined) throw new KantelError("conflict", "The move was undone meanwhile");
				return written;
			};
			/**
			 * Watches a move's copy to `hostId`, sent first at `first`, by the fetches its host reports
			 * (`HOST_FEATURES.fetchBytes`), every `MOVE_COPY_POLL_MS`: its `signal` aborts once the copy hasn't moved
			 * (`copyMoved`) for `MOVE_COPY_STALL_MS`, and not before `DISK_COPY_TIMEOUT_MS` from `first`. Through the
			 * call's every send, so a copy sent again keeps when it last moved. A read of the host that fails is tried at
			 * the next look.
			 */
			const watchCopy = (hostId: string, first: number) => {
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
			 * `moveReconnectWaitMs`, within the call's own time from its first send, and the move is still this one with no
			 * rollback begun (`moveOn`'s test), and never once the service closes; any other failure is the call's own.
			 * The call's time is `DISK_COPY_TIMEOUT_MS`, but an import on a host that reports its fetches' bytes
			 * (`HOST_FEATURES.fetchBytes`), which goes on while its fetch moves (`watchCopy`), within
			 * `MOVE_COPY_CEILING_MS`.
			 */
			const copyCall = async <T>(
				hostId: string,
				method: string,
				params: () => Promise<object>,
				known?: HostRecord,
			): Promise<T> => {
				const first = clock.now();
				// An import on a host that reports its fetches' bytes is waited for while its fetch moves.
				const watched =
					method === HostMethods.sandboxImport && known?.facts?.features?.includes(HOST_FEATURES.fetchBytes) === true;
				const until = first + (watched ? MOVE_COPY_CEILING_MS : DISK_COPY_TIMEOUT_MS);
				const stall = watched ? watchCopy(hostId, first) : undefined;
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
							const latest = await store.getPlacement(sandboxId);
							if (
								!movingBy(latest, operationId) ||
								latest?.move?.rollingBack === true ||
								latest?.move?.settling !== undefined
							) {
								throw new KantelError("conflict", "The move was undone meanwhile");
							}
							log(`[hosts] the move of ${sandboxId}'s ${method} on host ${hostId} lost its answer; sent again`);
						}
					}
				} finally {
					stall?.stop();
				}
			};
			/** A version of the sandbox exported on its source, and its map digests (its memory's too, with `memory`). */
			const exportOf = async (params: HostSandboxExportParams): Promise<HostSandboxExportResult> => {
				const exported = await copyCall<HostSandboxExportResult>(
					sourceHost.id,
					HostMethods.sandboxExport,
					async () => params,
				);
				const digest = (value: unknown) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
				if (!digest(exported.mapDigest)) {
					throw new KantelError("unavailable", "The sandbox's host answered its export without a map digest");
				}
				if (params.memory === true && !digest(exported.memoryMapDigest)) {
					throw new KantelError(
						"unavailable",
						"The sandbox's host answered its export without its memory's map digest",
					);
				}
				return exported;
			};
			const liveVersion = moveLiveVersion(operationId);
			// How far a move sent again got: a running sandbox's first copy and stop aren't made again once done (its
			// target's staged first copy goes once its final copy is the sandbox there).
			const reached = intended.move.phase;
			try {
				if (live && reached === "copy") {
					// Its first copy, made as it runs (a crash-consistent copy, made at once), fetched by the target and kept
					// staged there; its map digest kept for the target's own `disk.locate`.
					const { mapDigest: first } = await exportOf({ sandboxId, version: liveVersion, live: true });
					const copying = await moveOn((move) => ({ ...move, liveDigest: first }));
					await copyCall(
						target.id,
						HostMethods.sandboxImport,
						async () => ({
							sandboxId,
							version: liveVersion,
							...(await grantMove(copying, target.id, first, liveVersion)),
							stage: true,
						}),
						target,
					);
					// Then stopped, its memory let go or kept: recorded first, so a rollback from here knows it may have stopped it.
					await moveOn((move) => ({ ...move, phase: "stop" }));
				}
				if (live && (reached === "copy" || reached === "stop")) {
					await input.onStopping?.(target.id);
					// Fenced on the source by its first copy there: once a rollback has deleted that, a stop sent late (this
					// gateway stalled as another settled the move and started it again) is refused, never stopping it.
					// Kept, its memory is what its final export copies; a rollback resumes it from that where it was.
					const stop = { sandboxId, memory: intended.move.memory === true, export: liveVersion };
					await copyCall(sourceHost.id, HostMethods.stop, async () => stop);
					await moveOn((move) => ({ ...move, phase: "final-copy" }));
					input.onFinalCopy?.(target.id);
				}
				// Its export (a running sandbox's over its first copy, which maps only the blocks written since), whose map
				// digest is kept for the target's own `disk.locate` (a grant renewed, a fetch asked again).
				// Its memory too where it is kept, as the same version of its memory's object.
				const keeps = intended.move.memory === true;
				const { mapDigest, memoryMapDigest: memoryDigest } = await exportOf({
					sandboxId,
					version: operationId,
					...(live ? { base: liveVersion } : {}),
					...(keeps ? { memory: true } : {}),
				});
				const recorded = await moveOn((move) => ({
					...move,
					mapDigest,
					...(keeps && memoryDigest !== undefined ? { memoryDigest } : {}),
				}));
				await copyCall(
					target.id,
					HostMethods.sandboxImport,
					async () => {
						const location = await grantMove(recorded, target.id, mapDigest, operationId);
						const memoryAt =
							keeps && memoryDigest !== undefined
								? await grantMove(recorded, target.id, memoryDigest, operationId, true)
								: undefined;
						return {
							sandboxId,
							version: operationId,
							...location,
							...(live ? { base: liveVersion } : {}),
							...(memoryAt === undefined
								? {}
								: {
										memory: {
											mapDigest: memoryAt.mapDigest ?? memoryDigest,
											holders: memoryAt.holders,
											grant: memoryAt.grant,
										},
									}),
						};
					},
					target,
				);
				await moveOn((move) => ({ ...move, phase: "start" }));
				input.onStarting?.(target.id);
				const boot = input.start(target.facts?.features ?? []);
				// With its memory, resumed from it (a start boots on the disk, its memory dropped).
				started = await onHost<HostSandbox>(
					target.id,
					intended.move.memory === true ? HostMethods.resume : HostMethods.start,
					{ sandboxId, ...boot.params },
					undefined,
					target,
				);
				mounts = boot.mounts?.(started);
			} catch (error) {
				return rollBack(error);
			}
			// The sandbox runs on its target: the placement switches there in one conditional write, owing its source its
			// copy's removal. A write that fails may still have landed: read back, the placement says which, and only one
			// that never switched is rolled back.
			const switched = (latest: PlacementRecord): PlacementRecord | undefined => {
				if (!movingBy(latest, operationId) || latest.hostId !== source.hostId) return undefined;
				// Never once a rollback has begun (claimed now, or once, and let go when a host didn't answer): it may be
				// cancelling the target's copy as this runs, or have done so.
				if (latest.move?.settling !== undefined || latest.move?.rollingBack === true) return undefined;
				const { move: _done, ...rest } = latest;
				return {
					...asReported(
						{
							...rest,
							hostId: target.id,
							size: size.name,
							vcpus: size.vcpus,
							memoryMiB: size.memoryMiB,
							diskGiB: size.diskGiB,
						},
						started,
						target,
						clock.now(),
					),
					cleanup: { hostId: source.hostId, operationId, tier: "microvm" },
					moved: { operationId, from: source.hostId },
					updatedAt: clock.now(),
				};
			};
			let placement: PlacementRecord;
			try {
				const written = await store.updatePlacement(sandboxId, switched);
				if (written === undefined) {
					const read = await store.getPlacement(sandboxId);
					if (read?.hostId === target.id && read.moved?.operationId === operationId) placement = read;
					// Undone meanwhile (a delete, or another gateway's rollback): what was started on the target goes too.
					else return rollBack(new KantelError("conflict", "The sandbox changed while it moved"));
				} else placement = written;
			} catch (error) {
				const read = await store.getPlacement(sandboxId).catch(() => undefined);
				if (read?.hostId === target.id && read.moved?.operationId === operationId) placement = read;
				else if (movingBy(read, operationId)) return rollBack(error);
				else {
					throw upgradeOutcomeUnknown(
						`The moved sandbox's placement couldn't be recorded (${error instanceof Error ? error.message : String(error)}), nor read back yet`,
					);
				}
			}
			// From here its source's copy (and the export) may be deleted: nothing rolls back. A removal not done, or not
			// recorded, stays owed (`cleanup`), done once its host is back.
			const cleaned = await cleanUpSource(source.hostId, sandboxId).catch((error: unknown) => {
				const why = error instanceof Error ? error.message : String(error);
				log(
					`[hosts] the moved sandbox ${sandboxId}'s removal from ${source.hostId} wasn't recorded (${why}); again once it's back`,
				);
				oweCleanup(source.hostId, sandboxId);
				return undefined;
			});
			return {
				sandbox: started,
				hostId: target.id,
				placement: cleaned ?? placement,
				nestedVirtualisation: target.facts?.nested ?? false,
				...(mounts === undefined ? {} : { mounts }),
				...(taking?.poolId === undefined ? {} : { poolId: taking.poolId }),
			};
		},
		async planMove(sandboxId, input) {
			const source = await placementOf(sandboxId);
			if (source.tier !== "microvm" || isLeftover(source)) {
				throw new KantelError("conflict", "Only a microVM moves to another host");
			}
			const live = input.running === true;
			const { sourceHost, able, request, candidateOf } = await moveCandidates(source, input, live);
			const memory = await memoryOf(sourceHost, sandboxId);
			const plan: MovePlanHost[] = [];
			for (const host of able) {
				// Only where a move would go now, room and all.
				if (isRefusal(place(request, [candidateOf(host)]))) continue;
				const way = moveMemoryWay(sourceHost, host, memory, true);
				if (!way.kept || memory === undefined) {
					plan.push({ hostId: host.id, memory: way });
					continue;
				}
				const rate = moveLinkRate(sourceHost, host);
				plan.push({
					hostId: host.id,
					memory: way,
					memoryBytes: memory.bytes,
					pauseMs: movePauseMs(memory.bytes, rate),
					bytesPerSecond: rate.bytesPerSecond,
					rateMeasured: rate.measured,
				});
			}
			return plan;
		},
		async settleMove(sandboxId, operationId) {
			return settleMoveWith(sandboxId, operationId);
		},
	};
}
