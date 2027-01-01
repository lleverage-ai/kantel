/**
 * What the metrics export takes of sandboxes' readings: each once, from the gateway that took it from its host. A
 * numbered tick is claimed in the store first, so of several gateways only one exports it. It keeps how far each
 * sandbox's series has been exported.
 */
import type { ComputeStore, StoredUsageClaim } from "../store.ts";
import type { TelemetryUsageSample } from "../telemetry.ts";
import { HOUR_MS } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import { runningMs } from "./usage-arithmetic.ts";
import type { UsageFallback } from "./usage-fallback.ts";
import type { UsageSeries } from "./usage-series.ts";
import type { UsageTicks } from "./usage-ticks.ts";

/** Expired usage claims removed at once, and the pause between batches (`sweepUsageClaims`). */
const CLAIM_SWEEP_BATCH = 50;
const CLAIM_SWEEP_PAUSE_MS = 50;
/** How far back the metrics export reaches for a sandbox it hasn't exported before. */
const EXPORT_LOOKBACK_MS = 5 * 60_000;
/** Legacy-host fallback reads run at once per host during one metrics export pass. */
const FALLBACK_CONCURRENCY_PER_HOST = 4;
/** Maximum wall time one export pass spends waiting on legacy-host fallback reads. */
export const FALLBACK_EXPORT_DEADLINE_MS = 10_000;

export interface UsageExportOptions {
	readonly store: Pick<
		ComputeStore,
		"claimUsageTicks" | "listUsageExportSandboxes" | "pruneUsageClaims" | "sandboxesRead"
	>;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing">;
	readonly sandboxSeries: UsageSeries;
	readonly ticks: Pick<UsageTicks, "catchUpUsage" | "retryHeldUsage" | "settleUsage">;
	readonly fallback: UsageFallback;
	/** Cap on wall time spent on legacy fallback reads per `sampleUsage` call (default `FALLBACK_EXPORT_DEADLINE_MS`). */
	readonly fallbackDeadlineMs?: number;
}

export interface UsageExport {
	/** The readings not exported yet (`ComputeService.sampleUsage`). */
	sampleUsage(accountIds?: ReadonlySet<string>): Promise<TelemetryUsageSample[]>;
	sweepUsageClaims(): void;
}

export function createUsageExport(options: UsageExportOptions): UsageExport {
	const { store, now, sandboxSeries, fallbackDeadlineMs = FALLBACK_EXPORT_DEADLINE_MS } = options;
	const { closed, keepGoing } = options.work;
	const { catchUpUsage, retryHeldUsage, settleUsage } = options.ticks;
	const { forgetReads, hostsOnce, readAt, readUsage } = options.fallback;

	/** The newest point of each sandbox's series the metrics export has looked at (taking those not passed on). */
	const exportedUntil = new Map<string, number>();
	/** Cached `accountId` for sandboxes in `sandboxSeries`, so `sampleUsage` skips other accounts without reading them. */
	const sandboxAccount = new Map<string, string>();
	/** This process, as the owner of the usage ticks it claims to export (`StoredUsageClaim.owner`). */
	const usageOwner = crypto.randomUUID();
	let claimsSweptAt = Number.NEGATIVE_INFINITY;

	/**
	 * Removes the claims to ticks no host can send again, at most once an hour (`settleTaken`): in the background, so no
	 * tick and no export waits for it, a batch at a time, and stopped by `close`.
	 */
	function sweepUsageClaims(): void {
		if (now() - claimsSweptAt < HOUR_MS) return;
		claimsSweptAt = now();
		keepGoing(
			(async () => {
				while (!closed.aborted) {
					const removed = await store.pruneUsageClaims(now(), CLAIM_SWEEP_BATCH).catch(() => 0);
					if (removed < CLAIM_SWEEP_BATCH) break;
					await new Promise((resolve) => setTimeout(resolve, CLAIM_SWEEP_PAUSE_MS));
				}
			})(),
			"usage-claims",
		);
	}

	return {
		sweepUsageClaims,

		async sampleUsage(accountIds) {
			await catchUpUsage();
			// Ticks held while the store failed go in first, so they are in this export, not left for a tick that may not come.
			await retryHeldUsage();
			if (accountIds !== undefined && accountIds.size === 0) {
				// Nobody is exporting metrics: still settle closed 5-minute means and advance cursors in memory without reading
				// sandboxes from the store.
				for (const id of sandboxSeries.keys()) {
					const last = sandboxSeries.latest(id);
					if (last !== undefined) exportedUntil.set(id, last.at);
				}
				await settleUsage();
				const kept = new Set(sandboxSeries.keys());
				for (const id of exportedUntil.keys()) if (!kept.has(id)) exportedUntil.delete(id);
				for (const id of sandboxAccount.keys()) if (!kept.has(id)) sandboxAccount.delete(id);
				return [];
			}
			const samples: TelemetryUsageSample[] = [];
			// How far this takes each, kept only once the samples are handed over: cut short by the store failing, the next
			// export takes them all again, and the claims made to them are still this process's.
			const until = new Map<string, number>();
			const running = await store.listUsageExportSandboxes(
				accountIds === undefined ? { state: "running" } : { state: "running", accountIds: [...accountIds] },
			);
			// The export's own timer is the fallback's pace: one read per flush for a host that doesn't send its own,
			// bounded per host and capped by a pass deadline so a slow legacy host doesn't stall modern exports.
			const hosts = hostsOnce();
			const byHost = new Map<string, (typeof running)[number][]>();
			for (const sandbox of running) {
				sandboxAccount.set(sandbox.id, sandbox.accountId);
				const key = sandbox.hostId ?? "";
				let group = byHost.get(key);
				if (group === undefined) {
					group = [];
					byHost.set(key, group);
				}
				group.push(sandbox);
			}
			if (byHost.size > 0) {
				const controller = new AbortController();
				const onClose = () => controller.abort();
				if (closed.aborted) controller.abort();
				else closed.addEventListener("abort", onClose, { once: true });
				const timer = setTimeout(() => controller.abort(), fallbackDeadlineMs);
				try {
					await Promise.all(
						[...byHost.values()].map(async (group) => {
							// Those left longest first, so what one pass had no time for is what the next begins with.
							group.sort((a, b) => (readAt(a.id) ?? 0) - (readAt(b.id) ?? 0));
							let next = 0;
							const workers = Math.min(FALLBACK_CONCURRENCY_PER_HOST, group.length);
							await Promise.all(
								Array.from({ length: workers }, async () => {
									while (next < group.length && !controller.signal.aborted) {
										const sandbox = group[next++];
										if (sandbox === undefined) break;
										await readUsage(sandbox, 0, hosts, controller.signal);
									}
								}),
							);
						}),
					);
				} finally {
					clearTimeout(timer);
					closed.removeEventListener("abort", onClose);
				}
			}
			const byId = new Map(running.map((sandbox) => [sandbox.id, sandbox]));
			const pending: {
				readonly id: string;
				readonly lastAt: number;
				readonly taken: ReturnType<UsageSeries["read"]>["points"];
			}[] = [];
			// Every reading not yet taken, whatever the sandbox's state now: one that stopped since still sends what it had.
			for (const id of sandboxSeries.keys()) {
				// A sandbox the export hasn't taken from yet (this process just began exporting): its last few minutes, not
				// the hour kept.
				const from = exportedUntil.get(id) ?? now() - EXPORT_LOOKBACK_MS;
				const { points } = sandboxSeries.read(id, from);
				const last = points[points.length - 1];
				if (last === undefined) continue;
				// What another replica passed on, the one holding the host exports. A host that moved between replicas leaves
				// each its own points to send, and a newer passed-on point doesn't skip an older one taken here.
				const taken = points.filter((point) => point.shared !== true);
				if (taken.length === 0) {
					until.set(id, last.at);
					continue;
				}
				const cachedAccount = byId.get(id)?.accountId ?? sandboxAccount.get(id);
				if (accountIds !== undefined && cachedAccount !== undefined && !accountIds.has(cachedAccount)) {
					until.set(id, last.at);
					continue;
				}
				pending.push({ id, lastAt: last.at, taken });
			}
			// Look up uncached sandboxes' accounts in one batched projection so non-exporting accounts' sandboxes are never
			// loaded whole one at a time.
			if (accountIds !== undefined) {
				const unknownIds = pending.filter(({ id }) => !byId.has(id) && !sandboxAccount.has(id)).map(({ id }) => id);
				if (unknownIds.length > 0) {
					for (const sandbox of await store.sandboxesRead(unknownIds)) {
						sandboxAccount.set(sandbox.id, sandbox.accountId);
					}
				}
			}
			// Load any remaining exporting sandboxes (such as ones stopped since their tick) in one batched primary-key read.
			const missingIds: string[] = [];
			for (const { id } of pending) {
				if (byId.has(id)) continue;
				if (accountIds !== undefined) {
					const accountId = sandboxAccount.get(id);
					if (accountId === undefined || !accountIds.has(accountId)) continue;
				}
				missingIds.push(id);
			}
			const missingById = new Map(
				(missingIds.length === 0 ? [] : await store.listUsageExportSandboxes({ ids: missingIds })).map((sandbox) => [
					sandbox.id,
					sandbox,
				]),
			);
			const ready: {
				readonly sandbox: (typeof running)[number];
				readonly lastAt: number;
				readonly taken: ReturnType<UsageSeries["read"]>["points"];
			}[] = [];
			const claimsToMake = new Map<string, StoredUsageClaim>();
			for (const { id, lastAt, taken } of pending) {
				if (accountIds !== undefined && !byId.has(id)) {
					const accountId = sandboxAccount.get(id);
					if (accountId === undefined || !accountIds.has(accountId)) {
						until.set(id, lastAt);
						continue;
					}
				}
				const sandbox = byId.get(id) ?? missingById.get(id);
				if (sandbox === undefined) {
					until.set(id, lastAt);
					continue;
				}
				sandboxAccount.set(id, sandbox.accountId);
				if (accountIds !== undefined && !accountIds.has(sandbox.accountId)) {
					until.set(id, lastAt);
					continue;
				}
				ready.push({ sandbox, lastAt, taken });
				for (const point of taken) {
					if (point.claim !== undefined && !claimsToMake.has(point.claim.id)) {
						claimsToMake.set(point.claim.id, {
							id: point.claim.id,
							hostId: point.claim.hostId,
							owner: usageOwner,
							keepUntil: point.claim.keepUntil,
						});
					}
				}
			}
			// Claim every numbered tick for this export pass in one batched write rather than one insert per tick.
			const ownedClaims =
				claimsToMake.size === 0
					? new Set<string>()
					: await store.claimUsageTicks([...claimsToMake.values()]).catch(() => undefined);
			for (const { sandbox, lastAt, taken } of ready) {
				let upTo = lastAt;
				for (const point of taken) {
					if (point.claim !== undefined) {
						// Not known whose it is, as the store failed: it and what follows are left for the next export.
						if (ownedClaims === undefined) {
							upTo = point.at - 1;
							break;
						}
						if (!ownedClaims.has(point.claim.id)) continue;
					}
					samples.push({
						accountId: sandbox.accountId,
						sandboxId: sandbox.id,
						sandboxType: sandbox.type,
						cpu: point.cpu,
						memoryBytes: point.memUsedBytes,
						runningSeconds: runningMs(sandbox.runs, 0, point.at) / 1000,
						at: point.at,
						startedAt: sandbox.startedAt,
					});
				}
				until.set(sandbox.id, upTo);
			}
			await settleUsage();
			if (ownedClaims !== undefined && claimsToMake.size > 0) sweepUsageClaims();
			for (const [id, at] of until) exportedUntil.set(id, at);
			// A cursor lasts as long as its series' points, so a sandbox resumed within the hour doesn't send them again.
			const kept = new Set(sandboxSeries.keys());
			for (const id of exportedUntil.keys()) if (!kept.has(id)) exportedUntil.delete(id);
			for (const id of sandboxAccount.keys()) if (!kept.has(id)) sandboxAccount.delete(id);
			forgetReads(byId);
			return samples;
		},
	};
}
