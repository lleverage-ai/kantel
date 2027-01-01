/**
 * What a gateway gone quiet left part way, each settled by its own part: boots, creates, moves, upgrades and deletes. It
 * keeps the moves and upgrades this gateway is settling now, so that a later scan leaves them to it.
 */

import { loggedAs } from "@kantel/contracts/failure-log";
import type { Moves } from "../moves.ts";
import type { Recreations } from "../recreations.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { Stops } from "../stops.ts";
import { type StoredSandbox, sweepSummaryOf } from "../store.ts";
import type { StuckStarts } from "../stuck-starts.ts";
import type { Upgrades } from "../upgrades.ts";
import type { Wakes } from "../wakes.ts";
import type { GatewayWork } from "../work.ts";
import type { Scan } from "./scan.ts";

export interface SettlingOptions {
	readonly work: Pick<GatewayWork, "keepGoing" | "pending">;
	readonly records: Pick<SandboxRecords, "patchSandbox">;
	readonly wakes: Pick<Wakes, "dueOf">;
	readonly stuckStarts: StuckStarts;
	readonly stops: Pick<Stops, "finishOwedDelete">;
	readonly moves: Pick<Moves, "settleStuckMove">;
	readonly upgrades: Pick<Upgrades, "settleStuckUpgrade">;
	readonly recreations: Pick<Recreations, "retryStaleRecreate" | "settleLostCreate">;
}

export interface Settling {
	/** Sandboxes whose stuck move or upgrade this gateway is settling now. */
	readonly settling: { has(sandboxId: string): boolean };
	settleMove(scan: Scan, id: string): Promise<void>;
	settleStarting(scan: Scan, handedBackStarting: ReadonlySet<string>): Promise<void>;
	takeOverDeletes(scan: Scan): Promise<void>;
}

export function createSettling(options: SettlingOptions): Settling {
	const { keepGoing, pending } = options.work;
	const { patchSandbox } = options.records;
	const { dueOf } = options.wakes;
	const { leaseStart, settleStuckStart } = options.stuckStarts;
	const { finishOwedDelete } = options.stops;
	const { settleStuckMove } = options.moves;
	const { settleStuckUpgrade } = options.upgrades;
	const { retryStaleRecreate, settleLostCreate } = options.recreations;

	/** Sandboxes whose stuck move or upgrade settlement is currently in flight on this service. */
	const settling = new Set<string>();

	/** Settles a sandbox's stuck move or upgrade in the background, started outside the scan so a slow host never stalls it. */
	async function settle(scan: Scan, id: string, settleStuck: (sandbox: StoredSandbox) => Promise<void>): Promise<void> {
		const full = await scan.load(id);
		if (full === undefined || settling.has(id)) return;
		settling.add(id);
		const running = settleStuck(full).finally(() => {
			settling.delete(id);
		});
		keepGoing(running, "settle");
		scan.settlements.push(running.catch(() => undefined));
	}

	const settleMove = (scan: Scan, id: string): Promise<void> => settle(scan, id, settleStuckMove);

	/**
	 * Settles what a gateway gone quiet left `starting`, but those just handed back. Upgrades whose gateway went mid-upgrade,
	 * or whose outcome wasn't known: settled with their backend, one under way on this gateway left to it. Creates whose
	 * answer was lost likewise, in the background, as each may ask its host.
	 */
	async function settleStarting(scan: Scan, handedBackStarting: ReadonlySet<string>): Promise<void> {
		const { at, byState, latestSummaries, load } = scan;
		for (const summary of byState.starting) {
			if (handedBackStarting.has(summary.id)) continue;
			if (pending.has(summary.id)) continue;
			const due = dueOf(summary);
			// One being made again on another host whose gateway went quiet (`recreating.heartbeatAt`) is settled as a create
			// is, then, where that settles nothing, tried again (`retryStaleRecreate`).
			if (due.recreate <= at) keepGoing(retryStaleRecreate(summary.id), "recreate");
			else if (due.settleCreate <= at) keepGoing(settleLostCreate(summary.id), "settle-create");
			// Ordinary boots (starts, resumes, recoveries) whose gateway has gone quiet: settled from what their host has,
			// in the background, as each may wait on its host. A boot with no lease (begun before they were kept) gets one.
			if (due.lease <= at) {
				const full = await load(summary.id);
				if (full !== undefined) {
					const leased = await leaseStart(full, at).catch(loggedAs("leasing a start", full.id));
					if (leased !== undefined) latestSummaries.set(summary.id, sweepSummaryOf(leased));
				}
			}
			if (due.settleStart <= at) {
				const full = await load(summary.id);
				if (full !== undefined) keepGoing(settleStuckStart(full), "settle-start");
			}
			// Moves likewise: started outside the single-flight scan so a slow host RPC never stalls later ticks.
			if (due.settleMove <= at && !settling.has(summary.id)) {
				await settleMove(scan, summary.id);
			}
			if (due.settleUpgrade <= at && !settling.has(summary.id)) {
				await settle(scan, summary.id, settleStuckUpgrade);
			}
		}
	}

	/**
	 * Deletes whose gateway went while at them (`deleting` past their claim) are taken over too (#967). One begun by a
	 * gateway from before a first try was claimed, which may be at it still, is given a claim to run out first.
	 */
	async function takeOverDeletes(scan: Scan): Promise<void> {
		const { at, byState, load } = scan;
		for (const summary of byState.deleting) {
			const due = dueOf(summary);
			if (pending.has(summary.id)) continue;
			if (due.lease <= at) {
				await patchSandbox(summary.id, (current) =>
					current.state === "deleting" && current.deleteOwed === undefined
						? { ...current, deleteOwed: { at, previousState: "deleting", claimedAt: at } }
						: undefined,
				).catch(loggedAs("leasing a delete", summary.id));
			}
			if (due.delete > at) continue;
			const full = await load(summary.id);
			if (full !== undefined) keepGoing(finishOwedDelete(full), "owed-delete");
		}
	}

	return { settling, settleMove, settleStarting, takeOverDeletes };
}
