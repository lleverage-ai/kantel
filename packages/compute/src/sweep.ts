/**
 * The sweep: every sandbox past its time stopped, and whatever a gateway left part way (a boot, a stop, a delete, a move,
 * an upgrade, an evacuation, an egress change) carried on, by any gateway and over one host as it comes back. What each
 * is owed is `wakes.ts`'s to say; doing it is its own part's. It needs those parts, and keeps only what this gateway is
 * at: the scan under way, the settlements it began, and when it last counted snapshots' copies.
 */
import type { Activity } from "./activity.ts";
import type { SandboxBackend } from "./backend.ts";
import type { Boots } from "./boots.ts";
import { DROPPED_SWEEP_MS } from "./commands/command-kills.ts";
import type { Commands } from "./commands/commands.ts";
import type { StickyDisks } from "./disks/sticky-disks.ts";
import { evacuationDue, NEVER, SWEEP_AGAIN_MS, soonestWake } from "./due.ts";
import type { Egress } from "./egress/egress.ts";
import { egressBehind } from "./egress/egress-delivery.ts";
import { signingIn } from "./egress/egress-resolution.ts";
import type { PolicyChanges } from "./egress/policy-changes.ts";
import { environmentIdsOf, signingVersionOf } from "./environments/environment-resolution.ts";
import type { EnvironmentSetup } from "./environments/environment-setup.ts";
import { takenUpDue } from "./environments/waiting-clones.ts";
import type { Expiry } from "./expiry.ts";
import type { Evacuations } from "./hosts/evacuations.ts";
import type { HostAdmin } from "./hosts/host-admin.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import type { LostHosts } from "./hosts/lost-hosts.ts";
import type { Moves } from "./moves.ts";
import type { Recreations } from "./recreations.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { ComputeService } from "./service-types.ts";
import type { SnapshotBytes } from "./snapshots/snapshot-bytes.ts";
import type { Stops } from "./stops.ts";
import {
	type ComputeStore,
	type EnvironmentSigning,
	type StoredEvacuation,
	type StoredSandbox,
	type SWEEP_SANDBOX_STATES,
	type SweepSandboxSummary,
	sweepSummaryOf,
} from "./store.ts";
import type { TemplateService } from "./templates/templates.ts";
import type { Upgrades } from "./upgrades.ts";
import type { Usage } from "./usage/usage.ts";
import type { Wakes } from "./wakes.ts";
import type { GatewayWork } from "./work.ts";

/** How often one gateway's sweep counts every saved snapshot's copies, and asks for those missing (`keepEverySnapshotsCopies`). */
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
	readonly work: Pick<GatewayWork, "aheadOf" | "closed" | "keepGoing" | "pending" | "settledOn">;
	readonly records: Pick<SandboxRecords, "patchSandbox" | "transition">;
	readonly activity: Pick<Activity, "flushActivity">;
	readonly wakes: Pick<Wakes, "dueOf" | "wakeLater">;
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
	readonly environmentSetup: Pick<EnvironmentSetup, "setUpDue" | "setUpWaiting">;
	readonly policy: Pick<PolicyChanges, "carryOutLeft">;
	readonly commands: Pick<Commands, "killDroppedOf">;
	readonly boots: Pick<Boots, "leaseStart" | "settleStuckStart">;
	readonly stops: Pick<Stops, "beginStop" | "finishOwedDelete">;
	readonly moves: Pick<Moves, "settleStuckMove">;
	readonly upgrades: Pick<Upgrades, "settleStuckUpgrade">;
	readonly recreations: Pick<Recreations, "retryStaleRecreate" | "settleLostCreate">;
	readonly lostHosts: Pick<LostHosts, "markLostHosts">;
	readonly hostAdmin: Pick<HostAdmin, "finishRevocations">;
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

/** One scan of the sweep: what it read, for each of its passes, and what they leave. */
interface Scan {
	readonly at: number;
	readonly byState: Record<(typeof SWEEP_SANDBOX_STATES)[number], SweepSandboxSummary[]>;
	/** Every sandbox read, as the scan last wrote it: when the next sweep is due comes from these. */
	readonly latestSummaries: Map<string, SweepSandboxSummary>;
	/** The full records read so far, each once (`load`). */
	readonly loaded: Map<string, Promise<StoredSandbox | undefined>>;
	readonly load: (id: string) => Promise<StoredSandbox | undefined>;
	/** The hosts connected now, asked once, where a pass first needs them. */
	readonly connected: () => Promise<Set<string>>;
	/** A sandbox's environments' signing versions; undefined where they couldn't be read, for a later sweep to. */
	readonly signingOf: (
		sandbox: Pick<StoredSandbox, "environmentId" | "environmentIds">,
	) => Promise<EnvironmentSigning[] | undefined>;
	/** The settlements it started, which a sweep that isn't `scanOnly` waits for. */
	readonly settlements: Promise<unknown>[];
}

/** A stop a scan began, and its work. */
interface StartedStop {
	readonly id: string;
	readonly work: Promise<void>;
}

export function createSweep(options: SweepOptions): Sweep {
	const { store, backend, now, templates } = options;
	const { aheadOf, closed, keepGoing, pending, settledOn } = options.work;
	const { patchSandbox, transition } = options.records;
	const { flushActivity } = options.activity;
	const { dueOf, wakeLater } = options.wakes;
	const { connectedHosts } = options.hosts;
	const { delivering, deliveringSigning, hasPendingSigning, markSigningApplied, pushEgress, pushSigning } =
		options.egress;
	const { signingStateToken, sweepDeletedEgress } = options.egress;
	const { setUpDue, setUpWaiting } = options.environmentSetup;
	const { carryOutLeft } = options.policy;
	const { killDroppedOf } = options.commands;
	const { leaseStart, settleStuckStart } = options.boots;
	const { beginStop, finishOwedDelete } = options.stops;
	const { settleStuckMove } = options.moves;
	const { settleStuckUpgrade } = options.upgrades;
	const { retryStaleRecreate, settleLostCreate } = options.recreations;
	const { markLostHosts } = options.lostHosts;
	const { finishRevocations } = options.hostAdmin;
	const { carryOnEvacuation, evacuating, settleEndedEvacuation } = options.evacuations;
	const { expireSnapshots, keepEverySnapshotsCopies } = options.snapshotBytes;
	const { sweepStickyDisks } = options.stickyDisks;
	const { sweepUsageClaims } = options.usage;
	const { sweepExpired } = options.expiry;

	/** When `keepEverySnapshotsCopies` last began a pass. */
	let copiesKeptAt = Number.NEGATIVE_INFINITY;
	/** The sweep scan currently running on this service, so overlapping ticks coalesce rather than piling up. */
	let sweeping: Promise<number> | undefined;
	/** The rules (`egressRevision`) each running sandbox last had no set-up to take up with (`sweepSetUp`). */
	let setUpBy: ReadonlyMap<string, number> = new Map();
	/** Sandboxes whose stuck move or upgrade settlement is currently in flight on this service. */
	const settling = new Set<string>();
	/** The evacuations a sweep looks at: running, or ended with sandboxes perhaps still moving. */
	const EVACUATIONS_SWEPT = { state: ["running", "stopped", "failed"] } as const;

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
		const began = await beginStop(sandbox, { keepMemory, reason, still: due, handBack: true }).catch(() => undefined);
		if (began !== undefined) keepGoing(began.work, "auto-stop");
		return began;
	}

	/**
	 * Whether a sandbox's egress is behind on its host, with none on its way from here: an update that didn't get through
	 * (its host away, a call that failed), to be sent again as it is now where its machine may be running (`pushEgress`).
	 */
	const egressOwed = (sandbox: SweepSandboxSummary | StoredSandbox): boolean =>
		backend.policyUpdates !== undefined && egressBehind(sandbox) && !delivering.has(sandbox.id);

	/** `ComputeService.sweepHost`. The rules are `sweep`'s own, which still does all of this for any host left out. */
	async function sweepHost(hostId: string): Promise<void> {
		if ((await backend.hostConnected(hostId).catch(() => undefined)) === false) return;
		await flushActivity();
		const at = now();
		const sandboxes = await store.sandboxes.list({ hostId }, { state: ["starting", "running", "stopping", "error"] });
		const signs = (sandbox: StoredSandbox) =>
			backend.policyUpdates !== undefined && sandbox.type === "microvm" && !deliveringSigning.has(sandbox.id);
		const signing = await signingById(
			sandboxes.filter((sandbox) => !pending.has(sandbox.id) && sandbox.state !== "starting" && signs(sandbox)),
		);
		for (const sandbox of sandboxes) {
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
			if (signing !== undefined && signs(sandbox) && hasPendingSigning(sandbox, signingIn(signing, sandbox))) {
				pushSigning([sandbox]);
			}
			if (egressOwed(sandbox)) pushEgress([sandbox]);
			if (setUpDue(sandbox) <= at) setUpWaiting(sandbox);
			await stopIfDue(sandbox, at);
		}
	}

	/** Carries on each evacuation no gateway holds, or ended with sandboxes still moving. Answers all of them, read in one pass. */
	async function carryOnEvacuations(at: number): Promise<readonly StoredEvacuation[]> {
		const evacuations = await store.evacuations.list(undefined, EVACUATIONS_SWEPT);
		for (const evacuation of evacuations) {
			if (evacuationDue(evacuation) > at || evacuating.has(evacuation.id)) continue;
			keepGoing(
				evacuation.state === "running" ? carryOnEvacuation(evacuation.id) : settleEndedEvacuation(evacuation),
				"evacuation",
			);
		}
		return evacuations;
	}

	/**
	 * The signing versions of these sandboxes' environments, by ID. Nothing else a sweep does waits on them, so a failure
	 * to read them is logged and answered as undefined, and a sweep is asked for to read them again.
	 */
	async function signingById(
		sandboxes: readonly Pick<StoredSandbox, "environmentId" | "environmentIds">[],
	): Promise<ReadonlyMap<string, EnvironmentSigning> | undefined> {
		const reading = store.environmentSigning([...new Set(sandboxes.flatMap(environmentIdsOf))]);
		keepGoing(reading, "signing-versions");
		return reading.catch(() => {
			wakeLater(now() + SWEEP_AGAIN_MS);
			return undefined;
		});
	}

	/**
	 * Reads what a scan works on: one indexed read of every live sandbox state, projecting only the small fields the sweep
	 * checks; a full record (with its day of metric samples) is loaded only for a sandbox that actually needs action.
	 */
	async function readScan(at: number, settlements: Promise<unknown>[]): Promise<Scan> {
		const byState: Scan["byState"] = { starting: [], stopping: [], error: [], deleting: [], running: [] };
		const latestSummaries = new Map<string, SweepSandboxSummary>();
		for (const summary of await store.listSandboxesForSweep()) {
			latestSummaries.set(summary.id, summary);
			if (summary.state in byState) byState[summary.state as (typeof SWEEP_SANDBOX_STATES)[number]].push(summary);
		}
		const loaded: Scan["loaded"] = new Map();
		const load = (id: string): Promise<StoredSandbox | undefined> => {
			let read = loaded.get(id);
			if (read === undefined) {
				read = store.sandboxes.get(id);
				loaded.set(id, read);
			}
			return read;
		};
		let hosts: Promise<Set<string>> | undefined;
		const connected = () => (hosts ??= connectedHosts());
		// Every live microVM's, read at once as the first is asked for: what a signing key is looked for in.
		let signing: ReturnType<typeof signingById> | undefined;
		const signingOf: Scan["signingOf"] = async (sandbox) => {
			if (environmentIdsOf(sandbox).length === 0) return [];
			signing ??= signingById(
				[byState.starting, byState.stopping, byState.error, byState.running]
					.flat()
					.filter(({ type }) => type === "microvm"),
			);
			const read = await signing;
			return read && signingIn(read, sandbox);
		};
		return { at, byState, latestSummaries, loaded, load, connected, signingOf, settlements };
	}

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

	async function sendEgressIfBehind(scan: Scan, summary: SweepSandboxSummary): Promise<void> {
		if (!egressOwed(summary) || summary.hostId === undefined) return;
		if (!(await scan.connected()).has(summary.hostId)) return;
		const full = await scan.load(summary.id);
		// Asked again of the record as it is now: a delivery may have finished since the summary was read.
		if (full !== undefined && egressOwed(full)) pushEgress([full]);
	}

	/**
	 * Reconciles pending Git signing updates or revocations across every state where a microVM may still be live on its host
	 * (`running`, `stopping`, `error`), including changes committed to an environment before the gateway could write
	 * `sandbox.signingFloor`.
	 */
	async function reconcileSigningIfDue(scan: Scan, summary: SweepSandboxSummary): Promise<void> {
		if (backend.policyUpdates === undefined || summary.type !== "microvm" || deliveringSigning.has(summary.id)) {
			return;
		}
		if (
			summary.signingFloor === undefined &&
			summary.signingAppliedState === undefined &&
			environmentIdsOf(summary).length === 0
		) {
			return;
		}
		const environments = await scan.signingOf(summary);
		if (environments === undefined || !hasPendingSigning(summary, environments)) return;
		const hostId = summary.hostId ?? (await backend.scheduler?.placedOn(summary.id).catch(() => undefined));
		if (hostId === undefined) {
			if (summary.state === "error") {
				const state = signingStateToken(environments, summary.signingFloor);
				const version = signingVersionOf(environments, summary.signingFloor) ?? summary.signingApplied ?? now();
				await markSigningApplied(summary.id, version, state);
			}
			return;
		}
		if ((await scan.connected()).has(hostId)) {
			const full = await scan.load(summary.id);
			if (full !== undefined) pushSigning([full]);
		}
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
						).catch(() => undefined);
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
				).catch(() => undefined);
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
					const leased = await leaseStart(full, at).catch(() => undefined);
					if (leased !== undefined) latestSummaries.set(summary.id, sweepSummaryOf(leased));
				}
			}
			if (due.settleStart <= at) {
				const full = await load(summary.id);
				if (full !== undefined) keepGoing(settleStuckStart(full), "settle-start");
			}
			// Moves likewise: started outside the single-flight scan so a slow host RPC never stalls later ticks.
			if (due.settleMove <= at && !settling.has(summary.id)) {
				await settle(scan, summary.id, settleStuckMove);
			}
			if (due.settleUpgrade <= at && !settling.has(summary.id)) {
				await settle(scan, summary.id, settleStuckUpgrade);
			}
		}
	}

	/**
	 * What a sandbox in `error` is owed, a stop last. A running one's move whose sandbox exited meanwhile (its move left on
	 * it) and whose gateway has gone quiet is settled as one starting is, its record left as the exit left it. Answers the
	 * stops it began.
	 */
	async function sweepErrored(scan: Scan): Promise<readonly StartedStop[]> {
		const { at, byState, load } = scan;
		const startedStops: StartedStop[] = [];
		for (const summary of byState.error) {
			const due = dueOf(summary);
			if (due.settleMove <= at && !pending.has(summary.id) && !settling.has(summary.id)) {
				await settle(scan, summary.id, settleStuckMove);
			}
			// A delete whose host was away is retried once the host is connected again (#967).
			if (due.delete <= at && !pending.has(summary.id)) {
				const full = await load(summary.id);
				if (full !== undefined) keepGoing(finishOwedDelete(full), "owed-delete");
			}
			// A boot that failed after its backend let go of its memory, lately: as for a running one below, in case the
			// failure's own kill didn't finish.
			if (summary.memoryDroppedAt !== undefined && at - summary.memoryDroppedAt < DROPPED_SWEEP_MS) {
				const full = await load(summary.id);
				if (full !== undefined) keepGoing(killDroppedOf(full), "dropped-commands");
			}
			await sendEgressIfBehind(scan, summary);
			await reconcileSigningIfDue(scan, summary);
			startedStops.push(...(await beginDueStop(scan, summary)));
		}
		return startedStops;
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
				).catch(() => undefined);
			}
			if (due.delete > at) continue;
			const full = await load(summary.id);
			if (full !== undefined) keepGoing(finishOwedDelete(full), "owed-delete");
		}
	}

	/**
	 * What a running sandbox is owed, its stop last. The sweep alone stops a sandbox past its time, and only where its host
	 * is connected: one on a host that is away (or whose stop didn't get through, `beginStop`) stays running, and a later
	 * sweep, as on its host's reconnection, stops it. Answers the stops it began.
	 */
	async function sweepRunning(scan: Scan): Promise<readonly StartedStop[]> {
		const { at, byState, load } = scan;
		const startedStops: StartedStop[] = [];
		for (const summary of byState.running) {
			const due = dueOf(summary);
			// A running sandbox's move whose gateway has gone quiet, as for one starting above.
			if (due.settleMove <= at && !pending.has(summary.id) && !settling.has(summary.id)) {
				await settle(scan, summary.id, settleStuckMove);
				continue;
			}
			// A boot let go of its memory lately: any of its commands still running from before are killed, saying why, in
			// case the boot's own kill failed (a read of one does the same). Only lately, as each pass lists its commands.
			if (summary.memoryDroppedAt !== undefined && at - summary.memoryDroppedAt < DROPPED_SWEEP_MS) {
				const full = await load(summary.id);
				if (full !== undefined) keepGoing(killDroppedOf(full), "dropped-commands");
			}
			await sendEgressIfBehind(scan, summary);
			await reconcileSigningIfDue(scan, summary);
			// Due: past its time, owed a stop (`stopFor`) whatever its time says, or gone its idle stop's time unused. A use
			// recorded before the stop moves it (`lastActiveAt`), or seen here and not yet stored, keeps it running:
			// `stopIfDue` asks again as it moves it.
			startedStops.push(...(await beginDueStop(scan, summary)));
		}
		return startedStops;
	}

	/**
	 * Takes up running sandboxes' set-up whose gateway went, clones and files (`takenUpDue`), and answers when what a
	 * gateway is at may be. What a scan reads doesn't say which have any, so it reads those that may, in one query: with
	 * environments, whose rules changed since they started, as giving one changes them. One with none is read again only
	 * once its rules have changed since (`setUpBy`), and one with some at each sweep.
	 */
	async function sweepSetUp({ at, latestSummaries }: Scan): Promise<readonly number[]> {
		const without = new Map<string, number>();
		const may: string[] = [];
		for (const { id, state, egressRevision = 0, startedAt = 0, ...sandbox } of latestSummaries.values()) {
			if (state !== "running" || egressRevision <= startedAt || environmentIdsOf(sandbox).length === 0) continue;
			if (setUpBy.get(id) === egressRevision) without.set(id, egressRevision);
			else if (!pending.has(id)) may.push(id);
		}
		const read = may.length === 0 ? [] : await store.sandboxes.list(undefined, { id: may });
		for (const sandbox of read) {
			if (setUpDue(sandbox) <= at) setUpWaiting(sandbox);
			// Only one that runs still says it has none: a stop or an upgrade begun since may be undone, and its run go on.
			else if (sandbox.state === "running" && takenUpDue(sandbox) === NEVER) {
				without.set(sandbox.id, sandbox.egressRevision ?? 0);
			}
		}
		setUpBy = without;
		return read.map(setUpDue);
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

	return {
		async sweep({ scanOnly = false } = {}) {
			if (closed.aborted) return NEVER;
			const settlements: Promise<unknown>[] = [];
			const run = async (): Promise<number> => {
				const at = now();
				keepGoing(sweepStickyDisks(), "sticky-disks");
				// Hosts away past the deadline: their sandboxes fenced and lost, in the background (one pass at a time).
				if (!scanOnly) keepGoing(markLostHosts(at), "lost-hosts");
				// As the duties have it in a turn of its own.
				if (!scanOnly) keepGoing(finishRevocations(), "revocations");
				if (at - copiesKeptAt >= SNAPSHOT_COPIES_EVERY_MS) {
					copiesKeptAt = at;
					keepGoing(keepEverySnapshotsCopies(SNAPSHOT_COPIES_EVERY_MS), "snapshot-copies");
				}
				const evacuations = await carryOnEvacuations(at);
				// Changes to policies whose gateway went before their sandboxes were marked with them
				// (`egress/policy-changes.ts`).
				const policyDue = await carryOutLeft(at);
				// The use this gateway held back goes in first, so the single sandbox read below sees it and never stops a
				// sandbox that was just used.
				await flushActivity();
				const scan = await readScan(at, settlements);
				const handedBackStarting = await handBackStops(scan);
				await settleStarting(scan, handedBackStarting);
				const erroredStops = await sweepErrored(scan);
				await takeOverDeletes(scan);
				const stops = [...erroredStops, ...(await sweepRunning(scan))];
				// Each template's cache, against the hosts' runtimes as they are now, in the background (one pass at a time).
				keepGoing(templates.reconcileAll(), "templates");
				expireSnapshots();
				sweepDeletedEgress();
				sweepExpired();
				sweepUsageClaims();
				await noteQuickStops(scan, stops);
				const setUpsDue = await sweepSetUp(scan);
				const owed = [...scan.latestSummaries.values()].flatMap((summary) => Object.values(dueOf(summary)));
				owed.push(...setUpsDue);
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
