/**
 * The sweep: every sandbox past its time stopped, and whatever a gateway left part way (a boot, a stop, a delete, a move,
 * an upgrade, an evacuation, an egress change) carried on, by any gateway and over one host as it comes back. What each
 * is owed is `wakes.ts`'s to say; doing it is its own part's. What one scan does is here, in its order, and each of its
 * passes in `sweep/`. It keeps only the scan under way, and when it last counted snapshots' copies.
 */
import type { Activity } from "./activity.ts";
import type { SandboxBackend } from "./backend.ts";
import type { Commands } from "./commands/commands.ts";
import type { StickyDisks } from "./disks/sticky-disks.ts";
import { evacuationDue, NEVER, SWEEP_AGAIN_MS, soonestWake } from "./due.ts";
import type { Egress } from "./egress/egress.ts";
import { signingIn } from "./egress/egress-resolution.ts";
import type { PolicyChanges } from "./egress/policy-changes.ts";
import type { EnvironmentSetup } from "./environments/environment-setup.ts";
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
import { type ComputeStore, type StoredEvacuation, type StoredSandbox, sweepSummaryOf } from "./store.ts";
import type { StuckStarts } from "./stuck-starts.ts";
import { createDueStops } from "./sweep/due-stops.ts";
import { createLiveSandboxes } from "./sweep/live-sandboxes.ts";
import { createOwedEgress } from "./sweep/owed-egress.ts";
import { createScans } from "./sweep/scan.ts";
import { createSetUps } from "./sweep/set-ups.ts";
import { createSettling } from "./sweep/settling.ts";
import type { TemplateService } from "./templates/templates.ts";
import type { Upgrades } from "./upgrades.ts";
import type { Usage } from "./usage/usage.ts";
import type { Wakes } from "./wakes.ts";
import type { GatewayWork } from "./work.ts";

/** How often one gateway's sweep counts every saved snapshot's copies, and asks for those missing (`keepEverySnapshotsCopies`). */
export const SNAPSHOT_COPIES_EVERY_MS = 5 * 60_000;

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
	readonly stuckStarts: StuckStarts;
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

export function createSweep(options: SweepOptions): Sweep {
	const { store, backend, now, templates } = options;
	const { closed, keepGoing, pending } = options.work;
	const { flushActivity } = options.activity;
	const { dueOf } = options.wakes;
	const { deliveringSigning, hasPendingSigning, pushEgress, pushSigning, sweepDeletedEgress } = options.egress;
	const { setUpDue, setUpWaiting } = options.environmentSetup;
	const { carryOutLeft } = options.policy;
	const { settleStuckStart } = options.stuckStarts;
	const { markLostHosts } = options.lostHosts;
	const { finishRevocations } = options.hostAdmin;
	const { carryOnEvacuation, evacuating, settleEndedEvacuation } = options.evacuations;
	const { expireSnapshots, keepEverySnapshotsCopies } = options.snapshotBytes;
	const { sweepStickyDisks } = options.stickyDisks;
	const { sweepUsageClaims } = options.usage;
	const { sweepExpired } = options.expiry;

	const { readScan, signingById } = createScans(options);
	const owedEgress = createOwedEgress(options);
	const { egressOwed } = owedEgress;
	const settling = createSettling(options);
	const { settleStarting, takeOverDeletes } = settling;
	const dueStops = createDueStops({ ...options, owedEgress });
	const { handBackStops, noteQuickStops, stopIfDue } = dueStops;
	const { sweepErrored, sweepRunning } = createLiveSandboxes({ ...options, settling, owedEgress, dueStops });
	const { sweepSetUp } = createSetUps(options);

	/** When `keepEverySnapshotsCopies` last began a pass. */
	let copiesKeptAt = Number.NEGATIVE_INFINITY;
	/** The sweep scan currently running on this service, so overlapping ticks coalesce rather than piling up. */
	let sweeping: Promise<number> | undefined;
	/** The evacuations a sweep looks at: running, or ended with sandboxes perhaps still moving. */
	const EVACUATIONS_SWEPT = { state: ["running", "stopped", "failed"] } as const;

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
