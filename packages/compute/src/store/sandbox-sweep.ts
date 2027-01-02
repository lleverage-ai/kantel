/**
 * What the control plane's sweep reads of every sandbox it may have to act on (`SandboxSweepStore`), in memory here
 * and in SQL in `sandbox-sweep-sql.ts`.
 */
import type { computeSchema } from "@kantel/api";
import type { MemoryTable } from "./memory.ts";
import type { StoredSandbox } from "./sandboxes.ts";

/** The sandbox states the control-plane sweep inspects (`ComputeService.sweep`, `listSandboxesForSweep`). */
export const SWEEP_SANDBOX_STATES = [
	"starting",
	"stopping",
	"error",
	"deleting",
	"running",
] as const satisfies readonly computeSchema.SandboxState[];

/**
 * The small fields of a sandbox the sweep inspects before deciding whether to act on it: SQL stores project these from
 * a covering partial index without reading or parsing the full record (which carries a day of metric samples).
 */
export interface SweepSandboxSummary {
	readonly id: string;
	readonly state: computeSchema.SandboxState;
	readonly type: computeSchema.SandboxType;
	readonly hostId?: string;
	readonly latestSnapshotId?: string;
	readonly stopsAt?: number;
	readonly stopFor?: string;
	readonly stopClaimedAt?: number;
	readonly idleStopMinutes?: number | null;
	readonly lastActiveAt?: number;
	readonly startedAt?: number;
	readonly egressRevision?: number;
	readonly egressApplied?: number;
	readonly signingFloor?: number;
	readonly signingApplied?: number;
	readonly signingAppliedState?: string;
	readonly environmentId?: string;
	readonly environmentIds?: string[];
	readonly memoryDroppedAt?: number;
	readonly movingHeartbeatAt?: number;
	readonly upgradingHeartbeatAt?: number;
	readonly bootingHeartbeatAt?: number;
	readonly recreatingHeartbeatAt?: number;
	readonly deleteOwedAt?: number;
	readonly deleteOwedClaimedAt?: number;
	readonly hasLosing?: boolean;
	readonly hasLostEvent?: boolean;
}

/** Projects a full `StoredSandbox` down to its `SweepSandboxSummary`. */
export function sweepSummaryOf(sandbox: StoredSandbox): SweepSandboxSummary {
	return {
		id: sandbox.id,
		state: sandbox.state,
		type: sandbox.type,
		...(sandbox.hostId === undefined ? {} : { hostId: sandbox.hostId }),
		...(sandbox.latestSnapshotId === undefined ? {} : { latestSnapshotId: sandbox.latestSnapshotId }),
		...(sandbox.stopsAt === undefined ? {} : { stopsAt: sandbox.stopsAt }),
		...(sandbox.stopFor === undefined ? {} : { stopFor: sandbox.stopFor }),
		...(sandbox.stopClaimedAt === undefined ? {} : { stopClaimedAt: sandbox.stopClaimedAt }),
		...(sandbox.idleStopMinutes === undefined || sandbox.idleStopMinutes === null
			? {}
			: { idleStopMinutes: sandbox.idleStopMinutes }),
		...(sandbox.lastActiveAt === undefined ? {} : { lastActiveAt: sandbox.lastActiveAt }),
		...(sandbox.startedAt === undefined ? {} : { startedAt: sandbox.startedAt }),
		...(sandbox.egressRevision === undefined ? {} : { egressRevision: sandbox.egressRevision }),
		...(sandbox.egressApplied === undefined ? {} : { egressApplied: sandbox.egressApplied }),
		...(sandbox.signingFloor === undefined ? {} : { signingFloor: sandbox.signingFloor }),
		...(sandbox.signingApplied === undefined ? {} : { signingApplied: sandbox.signingApplied }),
		...(sandbox.signingAppliedState === undefined ? {} : { signingAppliedState: sandbox.signingAppliedState }),
		...(sandbox.environmentId === undefined ? {} : { environmentId: sandbox.environmentId }),
		...(sandbox.environmentIds === undefined ? {} : { environmentIds: sandbox.environmentIds }),
		...(sandbox.memoryDropped?.at === undefined ? {} : { memoryDroppedAt: sandbox.memoryDropped.at }),
		...(sandbox.moving === undefined ? {} : { movingHeartbeatAt: sandbox.moving.heartbeatAt }),
		...(sandbox.upgrading === undefined ? {} : { upgradingHeartbeatAt: sandbox.upgrading.heartbeatAt }),
		...(sandbox.booting === undefined ? {} : { bootingHeartbeatAt: sandbox.booting.heartbeatAt }),
		...(sandbox.recreating === undefined ? {} : { recreatingHeartbeatAt: sandbox.recreating.heartbeatAt }),
		...(sandbox.deleteOwed === undefined ? {} : { deleteOwedAt: sandbox.deleteOwed.at }),
		...(sandbox.deleteOwed?.claimedAt === undefined ? {} : { deleteOwedClaimedAt: sandbox.deleteOwed.claimedAt }),
		...(sandbox.losing === undefined ? {} : { hasLosing: true }),
		...(sandbox.lostEvent === undefined ? {} : { hasLostEvent: true }),
	};
}

/** The sweep's read of the sandboxes. */
export interface SandboxSweepStore {
	/**
	 * Projects the fields the sweep inspects for every sandbox in `SWEEP_SANDBOX_STATES`, oldest first (`seq` ascending),
	 * in one indexed read without parsing full records or their metric samples.
	 */
	listSandboxesForSweep(): Promise<SweepSandboxSummary[]>;
}

/** `SandboxSweepStore` over a memory table. */
export function memorySandboxSweep(sandboxes: MemoryTable<StoredSandbox>): SandboxSweepStore {
	return {
		async listSandboxesForSweep() {
			const wanted = new Set<string>(SWEEP_SANDBOX_STATES);
			return sandboxes
				.entries()
				.filter(({ record }) => wanted.has(record.state))
				.map(({ record }) => sweepSummaryOf(structuredClone(record)));
		},
	};
}
