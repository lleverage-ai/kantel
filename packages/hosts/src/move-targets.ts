/** Where a move may take a sandbox: the hosts that can take it, the one chosen, and a dry run over them all. */
import { KantelError, placementError } from "@kantel/contracts";
import { type MoveMemoryWay, moveLinkRate, moveMemoryWay, movePauseMs } from "./move-memory.ts";
import type { MoveSandboxInput, MovesOptions } from "./moves.ts";
import { HOST_FEATURES, type HostGitSigning, HostMethods, type HostSandboxMemory } from "./protocol.ts";
import { sane, supportsGitSigning } from "./reported-host.ts";
import { type Candidate, isRefusal, place } from "./scheduler.ts";
import { type HostRecord, isLeftover, type PlacementRecord } from "./store.ts";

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

/** The host a move goes to, and what it takes there. */
export interface MoveTarget {
	readonly sourceHost: HostRecord;
	readonly target: HostRecord;
	/** Whether its memory goes too (and why not). */
	readonly way: MoveMemoryWay;
	/** The size it has there. */
	readonly size: {
		readonly name: string;
		readonly vcpus: number;
		readonly memoryMiB: number;
		readonly diskGiB: number;
	};
}

export function createMoveTargets(
	options: Pick<MovesOptions, "store" | "hub" | "onHost" | "records" | "room" | "compute">,
) {
	const { store, hub, onHost, compute } = options;
	const { hostOf, placementOf } = options.records;
	const { reservedOn } = options.room;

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

	/** The host the move of a sandbox placed as `source` goes to; `live`: it is copied as it runs. */
	async function chooseTarget(source: PlacementRecord, input: MoveSandboxInput, live: boolean): Promise<MoveTarget> {
		const { sourceHost, listed, able, request, candidateOf, custom } = await moveCandidates(source, input, live);
		// What its memory is, where it is asked to keep it: told by its host (a host that can't say keeps none).
		const keepAsked = source.move === undefined && input.keepMemory === true;
		const memory = keepAsked ? await memoryOf(sourceHost, source.sandboxId) : undefined;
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
		const size = {
			name: source.size,
			vcpus: chosen.size.vcpus,
			memoryMiB: chosen.size.memoryMiB,
			diskGiB: chosen.size.diskGiB,
		};
		return { sourceHost, target, way: wayTo(target), size };
	}

	async function planMove(sandboxId: string, input: MovePlanInput): Promise<readonly MovePlanHost[]> {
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
	}

	return { chooseTarget, planMove };
}
