/**
 * A sandbox made a microVM, or moved to another host, by the hosts service: what each is asked with, and its placement
 * once done. It needs that service, how settings and placements are said, and the ports a move keeps, and keeps nothing.
 */
import {
	type BackendScheduler,
	type MoveStopping,
	type Placement,
	type SandboxBackend,
	type UpgradedPlacement,
	upgradeOutcomeUnknown,
} from "@kantel/compute";
import { isKantelError, KantelError } from "@kantel/contracts";
import { type BackendCalls, mayUse } from "./backend-calls.ts";
import type { BackendPlacements } from "./backend-placements.ts";
import { type BackendSettings, mountsOf } from "./backend-settings.ts";
import { onHostRef } from "./backend-snapshots.ts";
import { unanswered } from "./host-errors.ts";
import { mountHandoff } from "./mount-handoff.ts";
import type { PortRouter } from "./ports.ts";
import type { HostsService } from "./service.ts";

export interface BackendMovesOptions {
	readonly hosts: Pick<HostsService, "sandboxes">;
	readonly ports?: PortRouter;
	readonly calls: Pick<BackendCalls, "tierOf">;
	readonly settings: Pick<BackendSettings, "egressOf">;
	readonly placements: Pick<BackendPlacements, "placed">;
}

export type BackendMoves = Pick<Required<SandboxBackend>, "moves" | "settleUpgrade" | "upgrade"> & {
	readonly placedOn: BackendScheduler["placedOn"];
};

export function createBackendMoves(options: BackendMovesOptions): BackendMoves {
	const { hosts } = options;
	const { tierOf } = options.calls;
	const { egressOf } = options.settings;
	const { placed } = options.placements;

	/** The placement of an upgrade or move that is done: where it can't be read now, its settling reads it again. */
	const placedOnce: BackendPlacements["placed"] = (...answered) =>
		placed(...answered).catch((error: unknown) => {
			throw isKantelError(error) && unanswered(error) ? upgradeOutcomeUnknown(error.message) : error;
		});

	return {
		// On its own host where it can (the files never leave it), else on another the files are moved to.
		async upgrade(sandboxId, spec, operationId): Promise<UpgradedPlacement> {
			const { tier } = await tierOf(sandboxId);
			if (tier !== "isolate") throw new KantelError("conflict", "The sandbox is a microVM already");
			// From a snapshot, on its host only, as a create from it.
			const from = spec.intoSnapshot === undefined ? undefined : onHostRef(spec.intoSnapshot);
			if (from !== undefined) mayUse(from.hostId, spec.eligibleHosts);
			const { sandbox, hostId, path, files, bytes, ...known } = await hosts.sandboxes.upgrade(sandboxId, {
				...(spec.size !== undefined && spec.shape === undefined ? { size: spec.size } : {}),
				...(spec.shape === undefined
					? {}
					: {
							shape: {
								vcpus: spec.shape.vcpus,
								memoryMiB: spec.shape.memoryMb,
								...(spec.shape.diskGb === undefined ? {} : { diskGiB: spec.shape.diskGb }),
							},
						}),
				owner: spec.accountId,
				env: spec.env,
				hostIds: from === undefined ? spec.eligibleHosts : [from.hostId],
				...(from === undefined ? {} : { from: from.snapshotId }),
				...(spec.poolId === undefined ? {} : { poolId: spec.poolId }),
				...egressOf(spec.egress),
				...(spec.egressRevision === undefined ? {} : { revision: spec.egressRevision }),
				...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
				...(spec.signingVersion === undefined ? {} : { signingVersion: spec.signingVersion }),
				operationId,
			});
			return { ...(await placedOnce(sandboxId, sandbox, hostId, known)), path, files, bytes };
		},
		async settleUpgrade(sandboxId, operationId) {
			const outcome = await hosts.sandboxes.settleUpgrade(sandboxId, operationId);
			if (outcome.state === "failed") return outcome;
			const { sandbox, hostId, path, files, bytes, ...known } = outcome.upgraded;
			return { state: "done", placement: { ...(await placed(sandboxId, sandbox, hostId, known)), path, files, bytes } };
		},
		moves: {
			// Started on its new host as a boot starts it there: its egress, its revision, the mounts that host takes.
			async move(sandboxId, spec, operationId): Promise<Placement> {
				const { tier } = await tierOf(sandboxId);
				if (tier !== "microvm") throw new KantelError("conflict", "Only a microVM moves to another host");
				// Those it still lists are served as they were, wherever it boots, and any other ends, as at every boot: a running
				// one's once it is to be stopped, as it serves them until then.
				if (spec.running !== true) await options.ports?.forget(sandboxId, spec.ports);
				const wanted = mountsOf(spec.mounts);
				// What it boots with there: a running one's as its stop said, whatever changed as its first copy was made.
				let boot: Omit<MoveStopping, "onStopped"> = spec;
				const { sandbox, hostId, ...known } = await hosts.sandboxes.move(sandboxId, {
					operationId,
					owner: spec.accountId,
					hostIds: spec.eligibleHosts,
					...(spec.to === undefined ? {} : { to: spec.to }),
					...(spec.poolId === undefined ? {} : { poolId: spec.poolId }),
					...(spec.onStarting === undefined ? {} : { onStarting: spec.onStarting }),
					...(spec.running === true
						? {
								running: true,
								onStopping: async (target: string) => {
									const stopping = await spec.onStopping?.(target);
									boot = stopping ?? boot;
									await options.ports?.forget(sandboxId, boot.ports);
									return stopping?.onStopped;
								},
							}
						: {}),
					...(spec.keepMemory === true ? { keepMemory: true } : {}),
					...(spec.onPlanned === undefined ? {} : { onPlanned: spec.onPlanned }),
					...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
					start: (features) => {
						const mounts = mountHandoff(wanted === undefined ? undefined : features, wanted);
						const { egress, env, gitSigning, clearGitSigning, signingVersion } = boot;
						const revision = boot.egressRevision ?? egress?.revision;
						return {
							params: {
								...egressOf(egress),
								env,
								...(gitSigning === undefined ? {} : { gitSigning: { ...gitSigning } }),
								...(clearGitSigning === true ? { clearGitSigning: true } : {}),
								...(signingVersion === undefined ? {} : { signingVersion }),
								...(revision === undefined ? {} : { revision }),
								...(mounts.send.length === 0 ? {} : { mounts: mounts.send }),
							},
							mounts: (started) => mounts.status(started),
						};
					},
				});
				return placedOnce(sandboxId, sandbox, hostId, known);
			},
			async plan(sandboxId, spec) {
				const { tier } = await tierOf(sandboxId);
				if (tier !== "microvm") throw new KantelError("conflict", "Only a microVM moves to another host");
				return hosts.sandboxes.planMove(sandboxId, {
					owner: spec.accountId,
					hostIds: spec.eligibleHosts,
					...(spec.poolId === undefined ? {} : { poolId: spec.poolId }),
					...(spec.running === true ? { running: true } : {}),
					...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
				});
			},
			async settle(sandboxId, operationId) {
				const outcome = await hosts.sandboxes.settleMove(sandboxId, operationId);
				if (outcome.state === "failed") return outcome;
				const { sandbox, hostId, ...known } = outcome.moved;
				return { state: "done", placement: await placed(sandboxId, sandbox, hostId, known) };
			},
		},
		async placedOn(sandboxId) {
			const placement = await hosts.sandboxes.placement(sandboxId);
			// A lost one is an earlier attempt its host said it doesn't have: not where it is placed now. Nor is one a lost
			// host's fence holds, whatever its state says.
			if (placement === undefined || placement.fenced !== undefined) return undefined;
			if (placement.state === "deleted" || placement.state === "lost") return undefined;
			// A move starting it on its target (its files there, its rollback not begun): it boots there, so that host
			// fetches its mounts' sources, though it is placed on its source until it runs.
			const move = placement.move;
			if (move?.phase === "start" && move.rollingBack !== true && move.settling === undefined) return move.target;
			return placement.hostId;
		},
	};
}
