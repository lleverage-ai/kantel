/**
 * What the metrics export takes of sandboxes' readings: each once, from the gateway that took it from its host. A
 * numbered tick is claimed in the store first, so of several gateways only one exports it. It keeps how far each
 * sandbox's series has been exported.
 */
import type { ComputeStore, StoredUsageClaim } from "./store.ts";
import type { TelemetryUsageSample } from "./telemetry.ts";
import { runningMs } from "./usage-arithmetic.ts";
import type { UsageFallback } from "./usage-fallback.ts";
import type { UsageSeries } from "./usage-series.ts";
import type { UsageTicks } from "./usage-ticks.ts";
import { HOUR_MS } from "./util.ts";
import type { GatewayWork } from "./work.ts";

/** Expired usage claims removed at once, and the pause between batches (`sweepUsageClaims`). */
const CLAIM_SWEEP_BATCH = 50;
const CLAIM_SWEEP_PAUSE_MS = 50;
/** How far back the metrics export reaches for a sandbox it hasn't exported before. */
const EXPORT_LOOKBACK_MS = 5 * 60_000;

export interface UsageExportOptions {
	readonly store: Pick<ComputeStore, "pruneUsageClaims" | "sandboxes" | "sandboxesRead" | "usageClaims">;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing">;
	readonly sandboxSeries: UsageSeries;
	readonly ticks: Pick<UsageTicks, "catchUpUsage" | "retryHeldUsage" | "settleUsage">;
	readonly fallback: UsageFallback;
}

export interface UsageExport {
	/** The readings not exported yet (`ComputeService.sampleUsage`). */
	sampleUsage(accountIds?: ReadonlySet<string>): Promise<TelemetryUsageSample[]>;
	sweepUsageClaims(): void;
}

export function createUsageExport(options: UsageExportOptions): UsageExport {
	const { store, now, sandboxSeries } = options;
	const { closed, keepGoing } = options.work;
	const { catchUpUsage, retryHeldUsage, settleUsage } = options.ticks;
	const { forgetReads, hostsOnce, readUsage } = options.fallback;

	/** The newest point of each sandbox's series the metrics export has looked at (taking those not passed on). */
	const exportedUntil = new Map<string, number>();
	/** Cached `accountId` for sandboxes in `sandboxSeries`, so `sampleUsage` skips other accounts without reading them. */
	const sandboxAccount = new Map<string, string>();
	/** This process, as the owner of the usage ticks it claims to export (`StoredUsageClaim.owner`). */
	const usageOwner = crypto.randomUUID();
	let claimsSweptAt = Number.NEGATIVE_INFINITY;

	/**
	 * Claims a numbered tick from its host for this process to export (`StoredUsageClaim`), and answers whether the claim
	 * is its own: made now, or by this process before (a claim written whose answer was lost, tried again). A claim of
	 * another's means that replica took the tick and exports it.
	 */
	async function claimUsageTick(tick: {
		readonly id: string;
		readonly hostId: string;
		readonly keepUntil: number;
	}): Promise<boolean> {
		const claim: StoredUsageClaim = { id: tick.id, hostId: tick.hostId, owner: usageOwner, keepUntil: tick.keepUntil };
		for (let attempt = 0; attempt < 2; attempt += 1) {
			if (await store.usageClaims.insert(claim)) return true;
			const current = await store.usageClaims.get(tick.id);
			// None any more (removed between the two, long past): claim it afresh.
			if (current !== undefined) return current.owner === usageOwner;
		}
		return false;
	}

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
			const running =
				accountIds === undefined
					? await store.sandboxes.list({ state: "running" })
					: await store.sandboxes.list({ state: "running" }, { accountId: [...accountIds] });
			// The export's own timer is the fallback's pace: one read per flush for a host that doesn't send its own.
			const hosts = hostsOnce();
			for (const sandbox of running) {
				sandboxAccount.set(sandbox.id, sandbox.accountId);
				await readUsage(sandbox, 0, hosts);
			}
			const byId = new Map(running.map((sandbox) => [sandbox.id, sandbox]));
			// Cache tick claim outcomes across sandboxes sharing the same host tick in this export pass.
			const claimedInPass = new Map<string, boolean>();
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
			for (const { id, lastAt, taken } of pending) {
				if (accountIds !== undefined && !byId.has(id)) {
					const accountId = sandboxAccount.get(id);
					if (accountId === undefined || !accountIds.has(accountId)) {
						until.set(id, lastAt);
						continue;
					}
				}
				const sandbox = byId.get(id) ?? (await store.sandboxes.get(id));
				if (sandbox === undefined) {
					until.set(id, lastAt);
					continue;
				}
				sandboxAccount.set(id, sandbox.accountId);
				if (accountIds !== undefined && !accountIds.has(sandbox.accountId)) {
					until.set(id, lastAt);
					continue;
				}
				let upTo = lastAt;
				for (const point of taken) {
					if (point.claim !== undefined) {
						// Not known whose it is, as the store failed: it and what follows are left for the next export.
						const mine =
							claimedInPass.get(point.claim.id) ?? (await claimUsageTick(point.claim).catch(() => undefined));
						if (mine === undefined) {
							upTo = point.at - 1;
							break;
						}
						claimedInPass.set(point.claim.id, mine);
						if (!mine) continue;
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
				until.set(id, upTo);
			}
			await settleUsage();
			if (claimedInPass.size > 0) sweepUsageClaims();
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
