/**
 * The sweep: every sandbox past its time stopped, and whatever a gateway left part way (a boot, a stop, a delete, a move,
 * an upgrade, an evacuation, an egress change) carried on, by any gateway and over one host as it comes back. What each
 * is owed is `wakes.ts`'s to say; doing it is its own part's. It needs those parts, and keeps only what this gateway is
 * at: the scan under way, the settlements it began, and when it last counted snapshots' copies.
 */
import type { Activity } from "./activity.ts";
import type { SandboxBackend } from "./backend.ts";
import type { Boots } from "./boots.ts";
import { DROPPED_SWEEP_MS } from "./command-kills.ts";
import type { Commands } from "./commands.ts";
import { evacuationDue, NEVER, SWEEP_AGAIN_MS, soonestWake } from "./due.ts";
import type { Egress } from "./egress.ts";
import { environmentIdsOf, signingVersionOf } from "./environment-resolution.ts";
import type { Evacuations } from "./evacuations.ts";
import type { Expiry } from "./expiry.ts";
import type { HostRegistry } from "./host-registry.ts";
import type { LostHosts } from "./lost-hosts.ts";
import type { Moves } from "./moves.ts";
import type { PolicyChanges } from "./policy-changes.ts";
import type { Recreations } from "./recreations.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { ComputeService } from "./service-types.ts";
import type { SnapshotBytes } from "./snapshot-bytes.ts";
import type { StickyDisks } from "./sticky-disks.ts";
import type { Stops } from "./stops.ts";
import {
	type ComputeStore,
	type StoredEnvironment,
	type StoredSandbox,
	type SWEEP_SANDBOX_STATES,
	type SweepSandboxSummary,
	sweepSummaryOf,
} from "./store.ts";
import type { TemplateService } from "./templates.ts";
import type { Upgrades } from "./upgrades.ts";
import type { Usage } from "./usage.ts";
import type { Wakes } from "./wakes.ts";
import type { GatewayWork } from "./work.ts";

/** How often the sweep counts every saved snapshot's copies, and asks for those missing (`keepEverySnapshotsCopies`). */
export const SNAPSHOT_COPIES_EVERY_MS = 5 * 60_000;
/** The `reason` of a stop for a sandbox's idle stop (`idleStopMinutes`), kept apart from its auto-stop's `auto-stop`. */
export const IDLE_STOP_REASON = "idle-stop";
/** The `reason` of a stop for a sandbox's auto-stop time. */
export const AUTO_STOP_REASON = "auto-stop";
/** Why a sandbox someone stopped was stopped, where the gateway they asked went first and another made the stop again. */
const ASKED_STOP_REASON = "A stop was asked for";

export interface SweepOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing" | "pending">;
	readonly records: Pick<SandboxRecords, "patchSandbox" | "transition">;
	readonly activity: Pick<Activity, "flushActivity">;
	readonly wakes: Pick<Wakes, "dueOf">;
	readonly hosts: Pick<HostRegistry, "connectedHosts">;
	readonly egress: Pick<
		Egress,
		| "delivering"
		| "deliveringSigning"
		| "hasPendingSigning"
		| "markSigningApplied"
		| "pushEgress"
		| "pushSigning"
		| "signingStateToken"
		| "sweepDeletedEgress"
	>;
	readonly policy: Pick<PolicyChanges, "carryOutLeft">;
	readonly commands: Pick<Commands, "killDroppedOf">;
	readonly boots: Pick<Boots, "leaseStart" | "settleStuckStart">;
	readonly stops: Pick<Stops, "beginStop" | "finishOwedDelete">;
	readonly moves: Pick<Moves, "settleStuckMove">;
	readonly upgrades: Pick<Upgrades, "settleStuckUpgrade">;
	readonly recreations: Pick<Recreations, "retryStaleRecreate" | "settleLostCreate">;
	readonly lostHosts: Pick<LostHosts, "markLostHosts">;
	readonly evacuations: Pick<Evacuations, "carryOnEvacuation" | "evacuating" | "settleEndedEvacuation">;
	readonly snapshotBytes: Pick<SnapshotBytes, "expireSnapshots" | "keepEverySnapshotsCopies">;
	readonly stickyDisks: Pick<StickyDisks, "sweepStickyDisks">;
	readonly templates: Pick<TemplateService, "reconcileAll">;
	readonly usage: Pick<Usage, "sweepUsageClaims">;
	readonly expiry: Expiry;
}

export interface Sweep extends Pick<ComputeService, "sweep" | "sweepHost"> {
	/** Resolves once the scan under way, if one is, has ended. */
	settled(): Promise<void>;
}

export function createSweep(options: SweepOptions): Sweep {
	const { store, backend, now, templates } = options;
	const { closed, keepGoing, pending } = options.work;
	const { patchSandbox, transition } = options.records;
	const { flushActivity } = options.activity;
	const { dueOf } = options.wakes;
	const { connectedHosts } = options.hosts;
	const { delivering, deliveringSigning, hasPendingSigning, markSigningApplied, pushEgress, pushSigning } =
		options.egress;
	const { signingStateToken, sweepDeletedEgress } = options.egress;
	const { carryOutLeft } = options.policy;
	const { killDroppedOf } = options.commands;
	const { leaseStart, settleStuckStart } = options.boots;
	const { beginStop, finishOwedDelete } = options.stops;
	const { settleStuckMove } = options.moves;
	const { settleStuckUpgrade } = options.upgrades;
	const { retryStaleRecreate, settleLostCreate } = options.recreations;
	const { markLostHosts } = options.lostHosts;
	const { carryOnEvacuation, evacuating, settleEndedEvacuation } = options.evacuations;
	const { expireSnapshots, keepEverySnapshotsCopies } = options.snapshotBytes;
	const { sweepStickyDisks } = options.stickyDisks;
	const { sweepUsageClaims } = options.usage;
	const { sweepExpired } = options.expiry;

	/** When `keepEverySnapshotsCopies` last began a pass. */
	let copiesKeptAt = Number.NEGATIVE_INFINITY;
	/** The sweep scan currently running on this service, so overlapping ticks coalesce rather than piling up. */
	let sweeping: Promise<number> | undefined;
	/** Sandboxes whose stuck move or upgrade settlement is currently in flight on this service. */
	const settling = new Set<string>();
	/** The evacuations a sweep looks at: running, or ended with sandboxes perhaps still moving. */
	const EVACUATIONS_SWEPT = { state: ["running", "stopped", "failed"] } as const;

	/** Reads every sandbox the sweep checks in one indexed query, projecting only the sweep's fields. */
	const listSweepSandboxes = (): Promise<SweepSandboxSummary[]> => store.listSandboxesForSweep();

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
		const began = await beginStop(sandbox, keepMemory, reason, undefined, due, true).catch(() => undefined);
		if (began !== undefined) keepGoing(began.work, "auto-stop");
		return began;
	}

	/**
	 * Whether a sandbox's egress is behind on its host, with none on its way from here: an update that didn't get through
	 * (its host away, a call that failed), to be sent again as it is now where its machine may be running (`pushEgress`).
	 */
	const egressBehind = (sandbox: SweepSandboxSummary | StoredSandbox): boolean =>
		backend.updateEgress !== undefined &&
		sandbox.egressRevision !== undefined &&
		(sandbox.egressApplied ?? Number.NEGATIVE_INFINITY) < sandbox.egressRevision &&
		!delivering.has(sandbox.id);

	/** `ComputeService.sweepHost`. The rules are `sweep`'s own, which still does all of this for any host left out. */
	async function sweepHost(hostId: string): Promise<void> {
		if ((await backend.hostConnected?.(hostId).catch(() => undefined)) === false) return;
		await flushActivity();
		const at = now();
		const environments = new Map<string, Promise<StoredEnvironment | undefined>>();
		const environmentOf = (id: string) => {
			const read = environments.get(id) ?? store.environments.get(id);
			environments.set(id, read);
			return read;
		};
		for (const sandbox of await store.sandboxes.list(
			{ hostId },
			{ state: ["starting", "running", "stopping", "error"] },
		)) {
			if (pending.has(sandbox.id)) continue;
			if (sandbox.state === "starting") {
				if (dueOf(sweepSummaryOf(sandbox)).settleStart <= at) {
					keepGoing(
						settleStuckStart(sandbox).catch(() => undefined),
						"settle-start",
					);
				}
				continue;
			}
			if (backend.updateSigning !== undefined && sandbox.type === "microvm" && !deliveringSigning.has(sandbox.id)) {
				const read = await Promise.all(environmentIdsOf(sandbox).map(environmentOf));
				const found = read.filter((environment): environment is StoredEnvironment => environment !== undefined);
				if (hasPendingSigning(sandbox, found)) pushSigning([sandbox]);
			}
			if (egressBehind(sandbox)) pushEgress([sandbox]);
			if (sandbox.state === "running") await stopIfDue(sandbox, at);
		}
	}

	return {
		async sweep({ scanOnly = false } = {}) {
			if (closed.aborted) return NEVER;
			const settlements: Promise<unknown>[] = [];
			const startSettlement = (id: string, work: () => Promise<void>) => {
				if (settling.has(id)) return;
				settling.add(id);
				const running = work().finally(() => {
					settling.delete(id);
				});
				keepGoing(running, "settle");
				settlements.push(running.catch(() => undefined));
			};
			const run = async (): Promise<number> => {
				const at = now();
				keepGoing(sweepStickyDisks(), "sticky-disks");
				// Hosts away past the deadline: their sandboxes fenced and lost, in the background (one pass at a time).
				if (!scanOnly) keepGoing(markLostHosts(at), "lost-hosts");
				if (at - copiesKeptAt >= SNAPSHOT_COPIES_EVERY_MS) {
					copiesKeptAt = at;
					keepGoing(keepEverySnapshotsCopies(), "snapshot-copies");
				}
				// Evacuations no gateway holds (or ended with sandboxes still moving): read in one pass.
				const evacuations = await store.evacuations.list(undefined, EVACUATIONS_SWEPT);
				for (const evacuation of evacuations) {
					if (evacuationDue(evacuation) > at || evacuating.has(evacuation.id)) continue;
					keepGoing(
						evacuation.state === "running" ? carryOnEvacuation(evacuation.id) : settleEndedEvacuation(evacuation),
						"evacuation",
					);
				}
				// Changes to policies whose gateway went before their sandboxes were marked with them (`policy-changes.ts`).
				const policyDue = await carryOutLeft(at);
				// The use this gateway held back goes in first, so the single sandbox read below sees it and never stops a
				// sandbox that was just used.
				await flushActivity();
				// One indexed read of every live sandbox state, projecting only the small fields the sweep checks; a full
				// record (with its day of metric samples) is loaded only for a sandbox that actually needs action.
				const byState: Record<(typeof SWEEP_SANDBOX_STATES)[number], SweepSandboxSummary[]> = {
					starting: [],
					stopping: [],
					error: [],
					deleting: [],
					running: [],
				};
				const latestSummaries = new Map<string, SweepSandboxSummary>();
				for (const summary of await listSweepSandboxes()) {
					latestSummaries.set(summary.id, summary);
					if (summary.state in byState) byState[summary.state as (typeof SWEEP_SANDBOX_STATES)[number]].push(summary);
				}
				const loaded = new Map<string, Promise<StoredSandbox | undefined>>();
				const loadSandbox = (id: string): Promise<StoredSandbox | undefined> => {
					let read = loaded.get(id);
					if (read === undefined) {
						read = store.sandboxes.get(id);
						loaded.set(id, read);
					}
					return read;
				};
				// The sweep alone stops a sandbox past its time, and only where its host is connected: one on a host that is
				// away (or whose stop didn't get through, `beginStop`) stays running, and a later sweep, as on its host's
				// reconnection, stops it.
				let connected: Set<string> | undefined;
				const envCache = new Map<string, Promise<StoredEnvironment | undefined>>();
				const cachedEnvironmentsOf = async (
					sandbox: Pick<StoredSandbox, "environmentId" | "environmentIds">,
				): Promise<StoredEnvironment[]> => {
					const ids = environmentIdsOf(sandbox);
					if (ids.length === 0) return [];
					const found = await Promise.all(
						ids.map((id) => {
							let read = envCache.get(id);
							if (read === undefined) {
								read = store.environments.get(id);
								envCache.set(id, read);
							}
							return read;
						}),
					);
					return found.filter((environment): environment is StoredEnvironment => environment !== undefined);
				};
				const sendEgressIfBehind = async (summary: SweepSandboxSummary) => {
					if (!egressBehind(summary) || summary.hostId === undefined) return;
					connected ??= await connectedHosts();
					if (!connected.has(summary.hostId)) return;
					const full = await loadSandbox(summary.id);
					if (full !== undefined) pushEgress([full]);
				};
				// Reconciles pending Git signing updates or revocations across every state where a microVM may still be live
				// on its host (`running`, `stopping`, `error`), including changes committed to an environment before the
				// gateway could write `sandbox.signingFloor`.
				const reconcileSigningIfDue = async (summary: SweepSandboxSummary) => {
					if (backend.updateSigning === undefined || summary.type !== "microvm" || deliveringSigning.has(summary.id)) {
						return;
					}
					if (
						summary.signingFloor === undefined &&
						summary.signingAppliedState === undefined &&
						environmentIdsOf(summary).length === 0
					) {
						return;
					}
					const environments = await cachedEnvironmentsOf(summary);
					if (!hasPendingSigning(summary, environments)) return;
					const hostId = summary.hostId ?? (await backend.placedOn?.(summary.id).catch(() => undefined));
					if (hostId === undefined) {
						if (summary.state === "error") {
							const state = signingStateToken(environments, summary.signingFloor);
							const version = signingVersionOf(environments, summary.signingFloor) ?? summary.signingApplied ?? now();
							await markSigningApplied(summary.id, version, state);
						}
						return;
					}
					connected ??= await connectedHosts();
					if (connected.has(hostId)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) pushSigning([full]);
					}
				};
				// A stop that a gateway went before carrying out: decided by a boot that went before taking it on (`starting`,
				// since `stopsAt`), or taken on and never finished (`stopping`, since `stopClaimedAt`). Running again, where its
				// machine may be, and owed the stop it was (`stopFor`), for the pass below to make. One this gateway is still
				// working on is left to it, as is one within its lease (its gateway may be at it).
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
								).catch(() => undefined);
								if (leased !== undefined) latestSummaries.set(summary.id, sweepSummaryOf(leased));
							}
							await reconcileSigningIfDue(summary);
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
						).catch(() => undefined);
						if (handedBack !== undefined && "moved" in handedBack) {
							if (state === "starting") handedBackStarting.add(summary.id);
							const movedSummary = sweepSummaryOf(handedBack.moved);
							latestSummaries.set(summary.id, movedSummary);
							byState.running.push(movedSummary);
							loaded.set(summary.id, Promise.resolve(handedBack.moved));
						} else if (state === "stopping") {
							await reconcileSigningIfDue(summary);
						}
					}
				}
				// Upgrades whose gateway has gone quiet (gone mid-upgrade), or whose outcome wasn't known: settled with their
				// backend, one under way on this gateway left to it. Creates whose answer was lost likewise, in the background, as
				// each may ask its host.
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
						const full = await loadSandbox(summary.id);
						if (full !== undefined) {
							const leased = await leaseStart(full, at).catch(() => undefined);
							if (leased !== undefined) latestSummaries.set(summary.id, sweepSummaryOf(leased));
						}
					}
					if (due.settleStart <= at) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) keepGoing(settleStuckStart(full), "settle-start");
					}
					// Moves likewise: started outside the single-flight scan so a slow host RPC never stalls later ticks.
					if (due.settleMove <= at && !settling.has(summary.id)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) startSettlement(summary.id, () => settleStuckMove(full));
					}
					if (due.settleUpgrade <= at && !settling.has(summary.id)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) startSettlement(summary.id, () => settleStuckUpgrade(full));
					}
				}
				// A running sandbox's move whose sandbox exited meanwhile (`error`, its move left on it) and whose gateway has gone
				// quiet: settled as one starting is, its record left as the exit left it.
				for (const summary of byState.error) {
					const due = dueOf(summary);
					if (due.settleMove <= at && !pending.has(summary.id) && !settling.has(summary.id)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) startSettlement(summary.id, () => settleStuckMove(full));
					}
					// A delete whose host was away is retried once the host is connected again (#967).
					if (due.delete <= at && !pending.has(summary.id)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) keepGoing(finishOwedDelete(full), "owed-delete");
					}
					// A boot that failed after its backend let go of its memory, lately: as for a running one below, in case the
					// failure's own kill didn't finish.
					if (summary.memoryDroppedAt !== undefined && at - summary.memoryDroppedAt < DROPPED_SWEEP_MS) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) keepGoing(killDroppedOf(full), "dropped-commands");
					}
					await sendEgressIfBehind(summary);
					await reconcileSigningIfDue(summary);
				}
				// Deletes whose gateway went while at them (`deleting` past their claim) are taken over too (#967). One begun by a
				// gateway from before a first try was claimed, which may be at it still, is given a claim to run out first.
				for (const summary of byState.deleting) {
					const due = dueOf(summary);
					if (pending.has(summary.id)) continue;
					if (due.lease <= at) {
						await patchSandbox(summary.id, (current) =>
							current.state === "deleting" && current.deleteOwed === undefined
								? { ...current, deleteOwed: { at, previousState: "deleting", claimedAt: at } }
								: undefined,
						).catch(() => undefined);
					}
					if (due.delete > at) continue;
					const full = await loadSandbox(summary.id);
					if (full !== undefined) keepGoing(finishOwedDelete(full), "owed-delete");
				}
				const startedStops: { readonly id: string; readonly work: Promise<void> }[] = [];
				for (const summary of byState.running) {
					const due = dueOf(summary);
					// A running sandbox's move whose gateway has gone quiet, as for one starting above.
					if (due.settleMove <= at && !pending.has(summary.id) && !settling.has(summary.id)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) startSettlement(summary.id, () => settleStuckMove(full));
						continue;
					}
					// A boot let go of its memory lately: any of its commands still running from before are killed, saying why, in
					// case the boot's own kill failed (a read of one does the same). Only lately, as each pass lists its commands.
					if (summary.memoryDroppedAt !== undefined && at - summary.memoryDroppedAt < DROPPED_SWEEP_MS) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) keepGoing(killDroppedOf(full), "dropped-commands");
					}
					await sendEgressIfBehind(summary);
					await reconcileSigningIfDue(summary);
					// Due: past its time, owed a stop (`stopFor`) whatever its time says, or gone its idle stop's time unused. A use
					// recorded before the stop moves it (`lastActiveAt`), or seen here and not yet stored, keeps it running:
					// `stopIfDue` asks again as it moves it.
					if (due.stop > at || pending.has(summary.id)) continue;
					connected ??= await connectedHosts();
					if (summary.hostId === undefined || !connected.has(summary.hostId)) continue;
					const full = await loadSandbox(summary.id);
					if (full?.state === "running") {
						const began = await stopIfDue(full, at);
						if (began !== undefined) {
							latestSummaries.set(summary.id, sweepSummaryOf(began.stopping));
							startedStops.push({ id: summary.id, work: began.work });
						}
					}
				}
				// Each template's cache, against the hosts' runtimes as they are now, in the background (one pass at a time).
				keepGoing(templates.reconcileAll(), "templates");
				expireSnapshots();
				sweepDeletedEgress();
				sweepExpired();
				sweepUsageClaims();
				// If this sweep started any stops, let quick completions or immediate refusals settle (one macrotask turn,
				// never blocking on a slow host) so the returned deadline reflects whether the stop completed or was handed
				// back overdue.
				if (startedStops.length > 0) {
					await Promise.race([
						Promise.all(startedStops.map((entry) => entry.work.catch(() => undefined))),
						new Promise<void>((resolve) => setTimeout(resolve, 0)),
					]);
					for (const entry of startedStops) {
						const current = await store.sandboxes.get(entry.id);
						if (current !== undefined && current.state in byState) {
							latestSummaries.set(entry.id, sweepSummaryOf(current));
						} else {
							latestSummaries.delete(entry.id);
						}
					}
				}
				const owed = [...latestSummaries.values()].flatMap((summary) => Object.values(dueOf(summary)));
				return soonestWake([...owed, ...evacuations.map(evacuationDue), policyDue], SWEEP_AGAIN_MS, now());
			};
			if (sweeping !== undefined) return sweeping;
			const pass = run().finally(() => {
				if (sweeping === pass) sweeping = undefined;
			});
			sweeping = pass;
			const next = await pass;
			if (!scanOnly) await Promise.all(settlements);
			return next;
		},

		sweepHost,

		async settled() {
			await sweeping?.catch(() => undefined);
		},
	};
}
