/**
 * Stops that are due, begun by a sweep: those past their time or idle, and those a gateway went before making, handed back
 * to be made again. Making one is `stops.ts`'s; nothing is kept here.
 */
import { loggedAs } from "@kantel/contracts/failure-log";
import { NEVER } from "../due.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { Stops } from "../stops.ts";
import { type ComputeStore, type StoredSandbox, type SweepSandboxSummary, sweepSummaryOf } from "../store.ts";
import type { Wakes } from "../wakes.ts";
import type { GatewayWork } from "../work.ts";
import type { OwedEgress } from "./owed-egress.ts";
import type { Scan } from "./scan.ts";

/** The `reason` of a stop for a sandbox's idle stop (`idleStopMinutes`), kept apart from its auto-stop's `auto-stop`. */
export const IDLE_STOP_REASON = "idle-stop";
/** The `reason` of a stop for a sandbox's auto-stop time. */
export const AUTO_STOP_REASON = "auto-stop";
/** Why a sandbox someone stopped was stopped, where the gateway they asked went first and another made the stop again. */
const ASKED_STOP_REASON = "A stop was asked for";

/** A stop a scan began, and its work. */
export interface StartedStop {
	readonly id: string;
	readonly work: Promise<void>;
}

export interface DueStopsOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "aheadOf" | "keepGoing" | "pending" | "settledOn">;
	readonly records: Pick<SandboxRecords, "patchSandbox" | "transition">;
	readonly wakes: Pick<Wakes, "dueOf" | "wakeLater">;
	readonly stops: Pick<Stops, "beginStop">;
	readonly owedEgress: Pick<OwedEgress, "reconcileSigningIfDue">;
}

export interface DueStops {
	stopIfDue(
		sandbox: StoredSandbox,
		at: number,
	): Promise<{ readonly stopping: StoredSandbox; readonly work: Promise<void> } | undefined>;
	handBackStops(scan: Scan): Promise<ReadonlySet<string>>;
	beginDueStop(scan: Scan, summary: SweepSandboxSummary): Promise<StartedStop[]>;
	noteQuickStops(scan: Scan, stops: readonly StartedStop[]): Promise<void>;
}

export function createDueStops(options: DueStopsOptions): DueStops {
	const { store, now } = options;
	const { aheadOf, keepGoing, pending, settledOn } = options.work;
	const { patchSandbox, transition } = options.records;
	const { dueOf, wakeLater } = options.wakes;
	const { beginStop } = options.stops;
	const { reconcileSigningIfDue } = options.owedEgress;

	/** Stops a sandbox whose stop is due (`sandboxDue`), only while it still is: every gateway sweeps, and one stops it. */
	async function stopIfDue(
		sandbox: StoredSandbox,
		at: number,
	): Promise<{ readonly stopping: StoredSandbox; readonly work: Promise<void> } | undefined> {
		const due = (current: StoredSandbox) => dueOf(sweepSummaryOf(current)).stop <= at;
		if (!due(sandbox)) return undefined;
		// Its auto-stop's reason where both are due: a later resume for idleness alone may not undo it.
		const timeUp = sandbox.stopsAt !== undefined && sandbox.stopsAt <= at;
		const reason = sandbox.stopFor ?? (timeUp ? AUTO_STOP_REASON : IDLE_STOP_REASON);
		const keepMemory = sandbox.stopAsked?.keepMemory === true;
		const began = await beginStop(sandbox, { keepMemory, reason, still: due, handBack: true }).catch(
			loggedAs("a due stop", sandbox.id),
		);
		if (began !== undefined) keepGoing(began.work, "auto-stop");
		return began;
	}

	/**
	 * A stop that a gateway went before carrying out: decided by a boot that went before taking it on (`starting`, since
	 * `stopsAt`), or taken on and never finished (`stopping`, since `stopClaimedAt`). Running again, where its machine may
	 * be, and owed the stop it was (`stopFor`), for `sweepRunning` to make. One this gateway is still working on is left to
	 * it, as is one within its lease (its gateway may be at it). Answers those handed back from `starting`.
	 */
	async function handBackStops(scan: Scan): Promise<ReadonlySet<string>> {
		const { at, byState, latestSummaries } = scan;
		const handedBackStarting = new Set<string>();
		for (const state of ["starting", "stopping"] as const) {
			for (const summary of byState[state]) {
				const due = dueOf(summary);
				const since = state === "stopping" ? summary.stopClaimedAt : summary.stopsAt;
				if (due.remakeStop > at || pending.has(summary.id)) {
					if (state === "starting") continue;
					if (due.lease <= at && !pending.has(summary.id)) {
						const leased = await patchSandbox(summary.id, (current) =>
							current.state === "stopping" && current.stopClaimedAt === undefined
								? { ...current, stopClaimedAt: at }
								: undefined,
						).catch(loggedAs("leasing a stop", summary.id));
						if (leased !== undefined) latestSummaries.set(summary.id, sweepSummaryOf(leased));
					}
					await reconcileSigningIfDue(scan, summary);
					continue;
				}
				const marker = (current: StoredSandbox) =>
					// One whose host was revoked under its boot (`strandOn`) isn't handed back as running.
					(current.strandedOn ?? []).length === 0 &&
					current.stopFor === summary.stopFor &&
					(state === "stopping" ? current.stopClaimedAt : current.stopsAt) === since;
				const handedBack = await transition(
					summary.id,
					state,
					(current) => ({
						...current,
						state: "running",
						stopsAt: at,
						stopFor: current.stopFor ?? current.stopAsked?.reason ?? ASKED_STOP_REASON,
						stopClaimedAt: undefined,
						// Its boot is over: running, its lease gone with it.
						booting: undefined,
						// The same machine: its guest agent's health (and why) as the stop found it.
						reason: current.health === "unresponsive" ? current.reason : undefined,
					}),
					marker,
				).catch(loggedAs("handing back a stop", summary.id));
				if (handedBack !== undefined && "moved" in handedBack) {
					if (state === "starting") handedBackStarting.add(summary.id);
					const movedSummary = sweepSummaryOf(handedBack.moved);
					latestSummaries.set(summary.id, movedSummary);
					byState.running.push(movedSummary);
					scan.loaded.set(summary.id, Promise.resolve(handedBack.moved));
				} else if (state === "stopping") {
					await reconcileSigningIfDue(scan, summary);
				}
			}
		}
		return handedBackStarting;
	}

	/**
	 * Begins a sandbox's stop, where it is due and its host is connected. One in `error` on a revoked host is owed none
	 * from here on: that host never connects again, and it would be looked at for ever.
	 */
	async function beginDueStop(scan: Scan, summary: SweepSandboxSummary): Promise<StartedStop[]> {
		const { at, latestSummaries } = scan;
		const { id, state, hostId } = summary;
		if (dueOf(summary).stop > at || hostId === undefined) return [];
		if (pending.has(id)) {
			// What is queued on it ends first, but for a clone, which its time being up cuts off: it is stopped once they have.
			// Not its idle time: one being set up isn't idle, and might never be set up if each run ended so.
			const over = summary.stopFor !== undefined || (summary.stopsAt ?? NEVER) <= at;
			if (state === "running" && over && (await scan.connected()).has(hostId)) {
				keepGoing(
					aheadOf(id, () => settledOn(id)).then(() => wakeLater(now())),
					"due-stop",
				);
			}
			return [];
		}
		if (!(await scan.connected()).has(hostId)) {
			if (state !== "error" || (await store.hosts.get(hostId))?.state !== "revoked") return [];
			const settled = await patchSandbox(id, (current) =>
				current.state === "error" && current.hostId === hostId ? { ...current, stopFor: undefined } : undefined,
			);
			if (settled !== undefined) latestSummaries.set(id, sweepSummaryOf(settled));
			return [];
		}
		const full = await scan.load(id);
		const began = full?.state === state ? await stopIfDue(full, at) : undefined;
		if (began === undefined) return [];
		latestSummaries.set(id, sweepSummaryOf(began.stopping));
		return [{ id, work: began.work }];
	}

	/**
	 * Lets the stops a scan began that complete quickly or are refused at once settle (one macrotask turn, never blocking on
	 * a slow host), so the deadline it answers reflects whether each completed or was handed back overdue.
	 */
	async function noteQuickStops({ byState, latestSummaries }: Scan, stops: readonly StartedStop[]): Promise<void> {
		if (stops.length === 0) return;
		await Promise.race([
			Promise.all(stops.map((entry) => entry.work.catch(() => undefined))),
			new Promise<void>((resolve) => setTimeout(resolve, 0)),
		]);
		const byId = new Map(
			(await store.sandboxes.list(undefined, { id: stops.map((entry) => entry.id) })).map((sandbox) => [
				sandbox.id,
				sandbox,
			]),
		);
		for (const entry of stops) {
			const current = byId.get(entry.id);
			if (current !== undefined && current.state in byState) {
				latestSummaries.set(entry.id, sweepSummaryOf(current));
			} else {
				latestSummaries.delete(entry.id);
			}
		}
	}

	return { stopIfDue, handBackStops, beginDueStop, noteQuickStops };
}
