/**
 * The fallback for a host that doesn't send usage ticks: a sandbox's reading taken by running a command in it, into the
 * same series. It needs the backend, and keeps when each sandbox was last read.
 */
import type { BackendHost, SandboxBackend } from "../backend.ts";
import type { StoredSandbox } from "../store.ts";
import { FALLBACK_INTERVAL_MS, MIB } from "./usage-arithmetic.ts";
import type { UsageRollups } from "./usage-rollups.ts";
import type { UsageSeries } from "./usage-series.ts";
import type { UsageTicks } from "./usage-ticks.ts";

/** The fields of a sandbox `readUsage` needs for the command-based fallback. */
type FallbackSandbox = Pick<StoredSandbox, "id" | "state" | "hostId" | "resources">;

/** How often a read may run that command at most, per sandbox. */
export const FALLBACK_READ_GAP_MS = 15_000;
/** What a host reports when it sends its own usage ticks (`HOST_FEATURES.usage` in @kantel/hosts). */
const USAGE_FEATURE = "usage";

export interface UsageFallbackOptions {
	readonly backend: Pick<SandboxBackend, "capabilities" | "usage">;
	readonly now: () => number;
	readonly sandboxSeries: UsageSeries;
	readonly rollups: Pick<UsageRollups, "queueRollups">;
	readonly ticks: Pick<UsageTicks, "hostReports">;
}

/** Resolves with `promise`, or `undefined` once `signal` aborts, suppressing any late rejection after abort. */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
	if (signal === undefined) return promise;
	if (signal.aborted) {
		promise.catch(() => undefined);
		return Promise.resolve(undefined);
	}
	return new Promise<T | undefined>((resolve, reject) => {
		const onAbort = () => resolve(undefined);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				if (signal.aborted) resolve(undefined);
				else reject(error);
			},
		);
	});
}

export interface UsageFallback {
	/** The hosts the backend names, read once however many sandboxes ask. */
	hostsOnce(): () => Promise<readonly BackendHost[] | undefined>;
	/** Reads a sandbox whose host doesn't send its readings; answers whether that closed a 5-minute mean. */
	readUsage(
		sandbox: FallbackSandbox,
		minGapMs: number,
		hosts?: () => Promise<readonly BackendHost[] | undefined>,
		signal?: AbortSignal,
	): Promise<boolean>;
	/** When `readUsage` last set about reading a sandbox, answered or not. */
	readAt(sandboxId: string): number | undefined;
	/** Forgets when each sandbox not in `byId` was read. */
	forgetReads(byId: ReadonlyMap<string, unknown>): void;
}

export function createUsageFallback(options: UsageFallbackOptions): UsageFallback {
	const { backend, now, sandboxSeries } = options;
	const { queueRollups } = options.rollups;
	const { hostReports } = options.ticks;

	/** When each sandbox was last read by running a command in it (the fallback, `readUsage`). */
	const fallbackReadAt = new Map<string, number>();

	/**
	 * The hosts the backend names, read once however many sandboxes ask (`readUsage`); `undefined` when they can't be read.
	 */
	function hostsOnce(): () => Promise<readonly BackendHost[] | undefined> {
		let hosts: Promise<readonly BackendHost[] | undefined> | undefined;
		return () => {
			hosts ??= backend.capabilities().then(
				(capabilities) => capabilities.hosts,
				() => undefined,
			);
			return hosts;
		};
	}

	/**
	 * The fallback for a host that doesn't send its readings (an older kantel-host): one reading by running a command in
	 * the sandbox, at most once per `minGapMs`, added to its series as a host's tick would be. Never for a host that says
	 * it sends them (`usage`), even while its ticks are late: they wait on the host while it can't reach the control plane
	 * and come when it can, and a reading here, stamped later than they are, would keep them out of the series (it takes
	 * only newer points). Nor when the hosts can't be read: the host may well be one that sends them. Answers whether it
	 * closed a 5-minute mean, which is written in the sandbox's record.
	 */
	async function readUsage(
		sandbox: FallbackSandbox,
		minGapMs: number,
		hosts: () => Promise<readonly BackendHost[] | undefined> = hostsOnce(),
		signal?: AbortSignal,
	): Promise<boolean> {
		const aborted = () => signal?.aborted === true;
		if (aborted() || sandbox.state !== "running" || hostReports(sandbox.hostId)) return false;
		const at = now();
		if (at - (fallbackReadAt.get(sandbox.id) ?? Number.NEGATIVE_INFINITY) < minGapMs) return false;
		fallbackReadAt.set(sandbox.id, at);
		const known = await raceAbort(hosts(), signal);
		if (known === undefined || aborted()) return false;
		const host = known.find((each) => each.id === sandbox.hostId);
		if (host?.features?.includes(USAGE_FEATURE) === true) return false;
		const reading = await raceAbort(backend.usage(sandbox.id, signal), signal).catch(() => undefined);
		if (reading === undefined || aborted()) return false;
		const limit = sandbox.resources?.memoryMb === undefined ? {} : { memLimitBytes: sandbox.resources.memoryMb * MIB };
		const closed = sandboxSeries.add(
			sandbox.id,
			{ at, cpu: reading.cpu, memUsedBytes: reading.memoryBytes, diskUsedBytes: 0, noDisk: true },
			{ intervalMs: FALLBACK_INTERVAL_MS, ...limit },
		);
		if (closed !== undefined) await queueRollups([{ key: sandbox.id, rollup: closed }]);
		return closed !== undefined;
	}

	return {
		hostsOnce,
		readUsage,
		readAt: (sandboxId) => fallbackReadAt.get(sandboxId),
		forgetReads(byId) {
			for (const id of fallbackReadAt.keys()) if (!byId.has(id)) fallbackReadAt.delete(id);
		},
	};
}
