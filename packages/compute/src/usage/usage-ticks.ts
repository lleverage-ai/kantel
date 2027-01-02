/**
 * Hosts' usage ticks, taken into the series once each and in order: a numbered one sent again isn't taken twice, one
 * that can't be taken is held with those after it, and the 5-minute means they close go to be written
 * (`usage-rollups.ts`). The stub's own ticks come in here too. It keeps which ticks are taken, held and under way, and
 * when each host last sent one.
 */
import type { SandboxBackend } from "../backend.ts";
import { type ComputeStore, type HostSandboxUsageInfo, usageClaimId } from "../store.ts";
import { HOUR_MS } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import type { OOMKills } from "./usage-oom.ts";
import type { ClosedRollup, UsageRollups } from "./usage-rollups.ts";
import {
	type BackendUsageReport,
	RAW_WINDOW_MS,
	type ReportedUsage,
	USAGE_INTERVAL_MS,
	type UsageSeries,
} from "./usage-series.ts";

/** How often a host's tick also closes the 5-minute means of sandboxes that stopped reporting. */
const SETTLE_EVERY_MS = 60_000;
/** How far ahead of the control plane's a host's clock may be before its ticks are stamped on arrival instead. */
const MAX_CLOCK_SKEW_MS = 30_000;
/** The most numbered ticks held for a host while they can't be taken: its own backlog's bound (kantel-host's). */
export const MAX_HELD_USAGE = 120;
/** The runs of a host's sampler whose taken ticks are kept (`takenSeq`): a restart or two, and a late tick of the last. */
const MAX_RUNS_KEPT = 4;
/** A host is reporting while its last tick came within this, or 3 of its intervals if longer. */
const REPORTING_WITHIN_MS = 15_000;

/** A tick from a host with acknowledged ticks (`usage-acks`): its `seq` and `run` both there. */
type NumberedUsage = ReportedUsage & { readonly seq: number; readonly run: string };

/**
 * Where a tick came from. `shared`: another replica passed it on; `checked`: with only its host's own sandboxes, as that
 * replica looked them up to take it, so they aren't here.
 */
interface TickFrom {
	readonly shared?: boolean;
	readonly checked?: boolean;
}

/** A numbered tick on its way in. */
interface HeldUsage {
	readonly report: NumberedUsage;
	readonly from: TickFrom;
}

export interface UsageTicksOptions {
	readonly store: Pick<ComputeStore, "listHostSandboxesForUsage">;
	readonly backend: Pick<SandboxBackend, "usageReports">;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly sandboxSeries: UsageSeries;
	readonly hostSeries: UsageSeries;
	readonly rollups: Pick<UsageRollups, "queueRollups">;
	readonly oomKills: OOMKills;
}

export interface UsageTicks {
	/** Takes a host's usage tick (`ComputeService.recordUsage`): answers whose of it, or undefined for one taken already. */
	recordUsage(hostId: string, report: ReportedUsage, from?: TickFrom): Promise<ReadonlySet<string> | undefined>;
	/** Takes the backend's own ticks since the last call (the stub's). */
	catchUpUsage(): Promise<boolean>;
	/** Tries every host's held ticks again (before an export). */
	retryHeldUsage(): Promise<void>;
	/** Keeps the 5-minute means that ended with no point to close them. */
	settleUsage(): Promise<void>;
	/** Whether a sandbox's host sends its readings. */
	hostReports(hostId: string | undefined): boolean;
}

export function createUsageTicks(options: UsageTicksOptions): UsageTicks {
	const { store, backend, now, sandboxSeries, hostSeries } = options;
	const { keepGoing } = options.work;
	const { queueRollups } = options.rollups;
	const { takeOOMKills } = options.oomKills;

	/** When each host's last tick arrived, by this process's clock: whether it is reporting. */
	const tickArrivedAt = new Map<string, number>();
	/**
	 * The newest tick taken from each host that numbers them (`ReportedUsage.seq`, `usage-acks`), in each of its
	 * sampler's recent runs (`MAX_RUNS_KEPT`, newest last): one sent again after a reconnect, at or before it, is
	 * acknowledged without being taken twice. By run, so a late tick of a host's old run (passed on from another replica)
	 * never moves its new run's back. A run's ticks are taken in order (`ingestInTurn`), so every one at or before it is in.
	 */
	const takenSeq = new Map<string, Map<string, number>>();
	/**
	 * Each host's numbered ticks that couldn't be taken (the store failing), oldest first, with every numbered tick after
	 * them: taken in order before anything newer (`ingestInTurn`).
	 */
	const heldUsage = new Map<string, HeldUsage[]>();
	/** Up to when the backend's own ticks (the stub's) are in. */
	let pulledUntil = Number.NEGATIVE_INFINITY;
	/** The stub's past ticks being taken (`catchUpUsage`), if they are. */
	let replaying: Promise<void> | undefined;
	let settledAt = Number.NEGATIVE_INFINITY;

	/**
	 * Keeps the 5-minute means that ended with no point to close them (a sandbox that stopped), once every tick that
	 * could be in them is: the stub's are taken in first (`catchUpUsage`), and nothing is settled past the time they are
	 * in to (`settleTaken`), so a 5 minutes is never closed with its later ticks still to come. The one way to settle, but
	 * for the replay's own once its ticks are in (`replay`).
	 */
	async function settleUsage(): Promise<void> {
		await catchUpUsage();
		// A replay begun meanwhile settles when it ends.
		if (replaying !== undefined) return;
		await settleTaken();
	}

	/**
	 * Settles what the series hold, as of the time the backend's own ticks are in to (`pulledUntil`, for a backend that
	 * makes them; else now), however long taking them in took: a 5 minutes ending after that may have ticks still to
	 * fetch. Only after the stub's ticks are in (`settleUsage`, `replay`).
	 */
	async function settleTaken(): Promise<void> {
		settledAt = now();
		const asOf = backend.usageReports === undefined ? now() : Math.min(now(), pulledUntil);
		hostSeries.settle(asOf);
		const closed = sandboxSeries.settle(asOf);
		await queueRollups(closed);
		for (const [hostId, at] of tickArrivedAt) if (at < now() - RAW_WINDOW_MS) tickArrivedAt.delete(hostId);
		// A host's backlog is minutes long: an hour without a tick, none of what it would send again is still to come.
		for (const hostId of takenSeq.keys()) if (!tickArrivedAt.has(hostId)) takenSeq.delete(hostId);
		for (const hostId of heldUsage.keys()) if (!tickArrivedAt.has(hostId)) heldUsage.delete(hostId);
	}

	/**
	 * Takes a tick from `hostId`: its own readings, and those of its sandboxes it holds. Every reading goes into its
	 * series before anything is written, so a slow write can't let the next tick in ahead of this one; `recordUsage`
	 * takes a host's ticks one at a time. `settle`: close what stopped reporting, now and then (not while replaying the
	 * stub's past ticks, whose later ones would find their 5 minutes already closed). `shared`: it came from the replica
	 * holding the host, which exports it, so this one doesn't (`UsagePoint.shared`). `exports`, instead: asked whether this
	 * replica exports it (`claimUsage`), once nothing else can stop the tick going in. It throws only before any reading
	 * is in (the lookup of the host's sandboxes, or `exports`), so a tick that failed can be taken again whole. Answers
	 * which sandboxes' readings were the host's to send.
	 */
	async function ingest(
		hostId: string,
		report: ReportedUsage,
		how: {
			readonly known?: ReadonlySet<string>;
			readonly settle?: boolean;
			readonly shared?: boolean;
		} = {},
	): Promise<ReadonlySet<string>> {
		const meta = { intervalMs: report.intervalMs };
		// The host's own time, unless its clock runs ahead: a reading stamped in the future would hold back every one after
		// it (a series takes only newer points).
		const received = now();
		const at = report.at - received > MAX_CLOCK_SKEW_MS ? received : report.at;
		// Whether the host is reporting goes by when its ticks arrive, not by its clock.
		tickArrivedAt.set(hostId, received);
		// A host reports only its own sandboxes: one covering-index read for `(id, oomKills)`, never full sandbox JSON.
		// Read before any reading goes in, so a tick it fails for has none in.
		const records =
			report.sandboxes.length === 0 || how.known !== undefined
				? undefined
				: await sandboxRecordsOn(
						hostId,
						report.sandboxes.map((sandbox) => sandbox.id),
					);
		const held: ReadonlySet<string> =
			report.sandboxes.length === 0 ? new Set() : (how.known ?? new Set(records?.keys()));
		const shared = how.shared === true;
		// Numbered ticks from this host carry claim metadata for export-time deduplication (`sampleUsage`), avoiding a
		// `usageClaims` write on every 5 s tick while staying exact across two gateways, crashes and rolling upgrades.
		const tickClaim =
			!shared && report.seq !== undefined && report.run !== undefined
				? {
						id: usageClaimId(hostId, report.run, report.seq),
						hostId,
						keepUntil: received + Math.max(HOUR_MS, 2 * MAX_HELD_USAGE * report.intervalMs),
					}
				: undefined;
		hostSeries.add(
			hostId,
			{
				at,
				cpu: report.host.cpu,
				memUsedBytes: report.host.memUsedBytes,
				diskUsedBytes: report.host.diskUsedBytes,
			},
			{ ...meta, memTotalBytes: report.host.memTotalBytes, diskTotalBytes: report.host.diskTotalBytes },
		);
		if (report.sandboxes.length > 0) {
			const closed: ClosedRollup[] = [];
			const oomCounts: { readonly id: string; readonly count: number; readonly limit: number }[] = [];
			for (const reading of report.sandboxes) {
				if (!held.has(reading.id)) continue;
				// The last disk size a reading had: one without (a guest that didn't answer in time) keeps it.
				const diskTotal = reading.diskTotalBytes ?? sandboxSeries.meta(reading.id)?.diskTotalBytes;
				// Whether the series takes it (only a point newer than its newest): an older one leaves the OOM count be.
				const before = sandboxSeries.latest(reading.id);
				const inOrder = Number.isFinite(at) && (before === undefined || Math.round(at) > before.at);
				const rollup = sandboxSeries.add(
					reading.id,
					{
						at,
						cpu: reading.cpu,
						memUsedBytes: reading.memUsedBytes,
						...(reading.diskUsedBytes === undefined
							? { diskUsedBytes: 0, noDisk: true }
							: { diskUsedBytes: reading.diskUsedBytes }),
						...(reading.ioPressure === undefined ? {} : { ioPressure: reading.ioPressure }),
						...guestMemoryOf(reading),
						...(shared ? { shared: true } : {}),
						...(tickClaim === undefined ? {} : { claim: tickClaim }),
					},
					{
						...meta,
						memLimitBytes: reading.memLimitBytes,
						...(diskTotal === undefined ? {} : { diskTotalBytes: diskTotal }),
					},
				);
				if (rollup !== undefined) closed.push({ key: reading.id, rollup });
				// Another replica's tick is that replica's to count. A count its record keeps already, as read for this tick,
				// needs nothing, unless an event for it is still to be stored.
				const count = reading.oomKills;
				const kept = records?.get(reading.id)?.oomKills;
				const due =
					records === undefined ||
					kept === undefined ||
					kept.pending !== undefined ||
					(kept.unreported ?? 0) > 0 ||
					(count !== kept.count && Math.round(at) > kept.at);
				if (inOrder && !shared && count !== undefined && due) {
					oomCounts.push({ id: reading.id, count, limit: reading.memLimitBytes });
				}
			}
			// Closed 5-minute chart history is made from already-acknowledged ticks and never fails a tick, so persist it
			// after the host's acknowledgement rather than stalling `usage.ack` and subsequent ticks behind it.
			if (closed.length > 0) keepGoing(queueRollups(closed), "usage.rollups");
			for (const each of oomCounts) {
				// Not taken: its record is as it was, so the next reading tries again.
				await takeOOMKills(each.id, each.count, Math.round(at), each.limit).catch(() => undefined);
			}
		}
		// The tick is in: settling runs in the background so it never holds up the host's acknowledgement.
		if (how.settle !== false && now() - settledAt >= SETTLE_EVERY_MS) {
			settledAt = now();
			keepGoing(settleUsage(), "usage.settle");
		}
		return held;
	}

	/** A reading's guest memory figures, those it has, for its series. */
	const guestMemoryOf = (reading: ReportedUsage["sandboxes"][number]) => ({
		...(reading.oomKills === undefined ? {} : { oomKills: reading.oomKills }),
		...(reading.memPressureSome === undefined ? {} : { memPressureSome: reading.memPressureSome }),
		...(reading.memPressureFull === undefined ? {} : { memPressureFull: reading.memPressureFull }),
	});

	/** Each host's tick being taken, so the next waits for it (`recordUsage`). */
	const ingesting = new Map<string, Promise<void>>();

	/**
	 * Whether a numbered tick is one already taken: its run's, at or before the newest taken. A series takes only newer
	 * points too, but a tick stamped with this process's clock (its host's ran ahead, `MAX_CLOCK_SKEW_MS`) would get a
	 * new time each time it came, and this doesn't depend on it.
	 */
	const takenAlready = (hostId: string, report: ReportedUsage): boolean => {
		if (report.seq === undefined || report.run === undefined) return false;
		const taken = takenSeq.get(hostId)?.get(report.run);
		return taken !== undefined && report.seq <= taken;
	};

	/** Notes a numbered tick as taken (`takenSeq`), its run as the host's newest. */
	const noteTaken = (hostId: string, report: NumberedUsage): void => {
		const runs = takenSeq.get(hostId) ?? new Map<string, number>();
		const taken = runs.get(report.run);
		if (taken !== undefined && taken >= report.seq) return;
		runs.delete(report.run);
		runs.set(report.run, report.seq);
		for (const run of runs.keys()) if (runs.size > MAX_RUNS_KEPT) runs.delete(run);
		takenSeq.set(hostId, runs);
	};

	/** How a tick is taken by where it came from: one checked by the replica that passed it on is all its host's. */
	const howTaken = ({ sandboxes }: ReportedUsage, { shared = false, checked = false }: TickFrom) => ({
		shared,
		...(shared && checked ? { known: new Set(sandboxes.map((sandbox) => sandbox.id)) } : {}),
	});

	/**
	 * Takes a numbered tick unless it is taken already: exported here only if this process claims it (`claimUsage`),
	 * which it does once nothing else can stop the tick going in, so a claim made is a tick in.
	 */
	async function takeNumbered(hostId: string, entry: HeldUsage): Promise<ReadonlySet<string> | undefined> {
		if (takenAlready(hostId, entry.report)) return undefined;
		const own = await ingest(hostId, entry.report, howTaken(entry.report, entry.from));
		noteTaken(hostId, entry.report);
		return own;
	}

	/** Takes the host's held ticks, oldest first; one that fails again stays, with every one after it. */
	async function takeHeld(hostId: string): Promise<void> {
		const held = heldUsage.get(hostId);
		while (held !== undefined && held.length > 0) {
			const [next] = held;
			if (next !== undefined) await takeNumbered(hostId, next);
			held.shift();
		}
		heldUsage.delete(hostId);
	}

	/** Holds a numbered tick that couldn't be taken, behind those held already, at most MAX_HELD_USAGE of them. */
	function hold(hostId: string, entry: HeldUsage): void {
		const held = heldUsage.get(hostId) ?? [];
		const { run, seq } = entry.report;
		if (held.some((each) => each.report.run === run && each.report.seq === seq)) return;
		held.push(entry);
		if (held.length > MAX_HELD_USAGE) held.splice(0, held.length - MAX_HELD_USAGE);
		heldUsage.set(hostId, held);
	}

	/**
	 * Takes a host's tick after the one before it from the same host. A numbered tick taken already isn't taken again,
	 * and one that can't be taken (the store failing) is held, with every numbered tick after it, until they can be, in
	 * order: so a tick's promise resolves only once it and every numbered tick before it from the host are in, which is
	 * what makes the hub's cumulative `usage.ack` true, and no later point gets into a series ahead of a held one (which
	 * the series would then refuse as older). The held ones are tried again before each tick and each export.
	 */
	function ingestInTurn(
		hostId: string,
		report: ReportedUsage,
		from: TickFrom,
	): Promise<ReadonlySet<string> | undefined> {
		return inTurn(hostId, async () => {
			if (report.seq === undefined || report.run === undefined) {
				return ingest(hostId, report, howTaken(report, from));
			}
			const entry: HeldUsage = { report: { ...report, seq: report.seq, run: report.run }, from };
			try {
				await takeHeld(hostId);
				return await takeNumbered(hostId, entry);
			} catch (error) {
				hold(hostId, entry);
				throw error;
			}
		});
	}

	/** Tries every host's held ticks again, each in its host's turn (before an export). */
	async function retryHeldUsage(): Promise<void> {
		await Promise.all(
			[...heldUsage.keys()].map((hostId) => inTurn(hostId, () => takeHeld(hostId)).catch(() => undefined)),
		);
	}

	/** Runs `work` after the host's tick before it, and before its next. */
	function inTurn<T>(hostId: string, work: () => Promise<T>): Promise<T> {
		const before = ingesting.get(hostId) ?? Promise.resolve();
		const turn = before.then(work);
		const settled = turn.then(
			() => undefined,
			() => undefined,
		);
		ingesting.set(hostId, settled);
		void settled.then(() => {
			if (ingesting.get(hostId) === settled) ingesting.delete(hostId);
		});
		return turn;
	}

	/**
	 * Brings in the ticks a backend makes itself (the stub's), since the last time: at most once per tick's interval,
	 * on reads, so its graphs move with no timer running.
	 */
	async function catchUpUsage(): Promise<boolean> {
		const reportsOf = backend.usageReports;
		if (reportsOf === undefined) return false;
		// One at a time: a caller while one is under way waits for it, so none reads (or settles) half a replay.
		if (replaying !== undefined) {
			await replaying;
			return true;
		}
		const until = now();
		if (until - pulledUntil < USAGE_INTERVAL_MS) return false;
		const since = pulledUntil;
		pulledUntil = until;
		const run = replay(() => reportsOf(since, until)).finally(() => {
			if (replaying === run) replaying = undefined;
		});
		replaying = run;
		await run;
		return true;
	}

	/** Takes the stub's past ticks in order, then settles what they left closed. */
	async function replay(reportsOf: () => Promise<readonly BackendUsageReport[]>): Promise<void> {
		const reports = await reportsOf().catch(() => []);
		const idsByHost = new Map<string, Set<string>>();
		for (const report of reports) {
			if (report.sandboxes.length === 0) continue;
			let ids = idsByHost.get(report.hostId);
			if (ids === undefined) {
				ids = new Set();
				idsByHost.set(report.hostId, ids);
			}
			for (const sandbox of report.sandboxes) ids.add(sandbox.id);
		}
		const held = new Map<string, ReadonlySet<string>>();
		for (const report of reports) {
			let known: ReadonlySet<string> | undefined;
			if (report.sandboxes.length > 0) {
				known = held.get(report.hostId);
				if (known === undefined) {
					const ids = [...(idsByHost.get(report.hostId) ?? [])];
					known = await sandboxesOn(report.hostId, ids).catch(() => new Set<string>());
					held.set(report.hostId, known);
				}
			}
			await ingest(report.hostId, report, { ...(known === undefined ? {} : { known }), settle: false }).catch(
				() => undefined,
			);
		}
		// Once every past tick is in: only now can a 5 minutes be closed for want of more.
		if (reports.length > 0 && now() - settledAt >= SETTLE_EVERY_MS) await settleTaken();
	}

	/**
	 * The reported sandboxes placed on a host and not deleted, by ID: projected `(id, oomKills)` via primary key on
	 * Postgres and covering index on SQLite, never loading full sandbox JSON or unrelated stopped history.
	 */
	async function sandboxRecordsOn(
		hostId: string,
		sandboxIds: readonly string[],
	): Promise<ReadonlyMap<string, HostSandboxUsageInfo>> {
		return new Map((await store.listHostSandboxesForUsage(hostId, sandboxIds)).map((sandbox) => [sandbox.id, sandbox]));
	}

	/** The reported sandboxes placed on a host and not deleted, read as `sandboxRecordsOn` reads them. */
	async function sandboxesOn(hostId: string, sandboxIds: readonly string[]): Promise<ReadonlySet<string>> {
		return new Set((await store.listHostSandboxesForUsage(hostId, sandboxIds)).map((sandbox) => sandbox.id));
	}

	/** Whether a sandbox's host sends its readings: then none is read by running a command in the sandbox. */
	const hostReports = (hostId: string | undefined) => {
		const arrived = hostId === undefined ? undefined : tickArrivedAt.get(hostId);
		if (hostId === undefined || arrived === undefined) return false;
		const intervalMs = hostSeries.meta(hostId)?.intervalMs ?? USAGE_INTERVAL_MS;
		return now() - arrived <= Math.max(3 * intervalMs, REPORTING_WITHIN_MS);
	};

	return {
		catchUpUsage,
		retryHeldUsage,
		settleUsage,
		hostReports,

		recordUsage(hostId, report, from = {}) {
			return ingestInTurn(hostId, report, from);
		},
	};
}
