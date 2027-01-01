/**
 * What a host's record takes from what the backend says of the host, and when a change in it matters: when it is written
 * again, when templates are reconciled for it, and while an update asked of it is under way. Only reads what it is given.
 */
import type { BackendHost } from "../backend.ts";
import type { StoredHost } from "../store.ts";

/**
 * How stale what a host record has of its heartbeats (`lastSeenAt`, `capacity`, whose disk is what is free, and
 * `diskUsage`) may get before it is written again: they move all the time, and `ensureHosts` answers them fresh from the
 * backend anyway.
 */
export const HOST_SEEN_PRECISION_MS = 60_000;

/** How long an update asked for is shown as under way before it's taken not to have happened: 10 minutes. */
const HOST_UPDATE_WINDOW_MS = 10 * 60 * 1000;

/**
 * Whether the update asked of a host is still under way: the host isn't on it yet, hasn't said since that one failed,
 * and has had less than `HOST_UPDATE_WINDOW_MS`.
 */
export function isUpdating(
	{ version, updating, updateFailed }: Pick<StoredHost, "version" | "updating" | "updateFailed">,
	at: number,
): boolean {
	return (
		updating !== undefined &&
		updating.version !== version &&
		(updateFailed === undefined || updateFailed.at < updating.requestedAt) &&
		at - updating.requestedAt < HOST_UPDATE_WINDOW_MS
	);
}

/** The version a host should run, as its backend says, whether it's behind it, and how its last update failed. */
export function hostVersions(
	host: BackendHost,
): Pick<StoredHost, "latestVersion" | "updateAvailable" | "updateFailed"> {
	return {
		...(host.updateFailed === undefined ? {} : { updateFailed: { ...host.updateFailed } }),
		...(host.latestVersion === undefined ? {} : { latestVersion: host.latestVersion }),
		...(host.updateAvailable === true ? { updateAvailable: true } : {}),
	};
}

/** What a host says of its CPU, runtimes and VMs now, for its record: nothing where it says nothing. */
export function saidOf(host: BackendHost): Pick<StoredHost, "cpuFingerprint" | "runtimeFingerprints" | "vmsConfined"> {
	return {
		...(host.cpuFingerprint === undefined ? {} : { cpuFingerprint: host.cpuFingerprint }),
		...(host.runtimeFingerprints === undefined ? {} : { runtimeFingerprints: [...host.runtimeFingerprints] }),
		...(host.vmsConfined === undefined ? {} : { vmsConfined: host.vmsConfined }),
	};
}

/** Serialises top-level fields in key order so reordering properties across `insert` and `refresh` triggers no write. */
function canonicalFields(record: Record<string, unknown>): string {
	return JSON.stringify(
		Object.keys(record)
			.filter((key) => record[key] !== undefined)
			.sort()
			.map((key) => [key, record[key]]),
	);
}

/** Whether a host record needs writing: it changed but for its heartbeats', or they are `HOST_SEEN_PRECISION_MS` stale. */
export function hostChanged(known: StoredHost, next: StoredHost): boolean {
	const { lastSeenAt: knownSeen, capacity: _knownCapacity, diskUsage: _knownDisk, ...knownRest } = known;
	const { lastSeenAt: nextSeen, capacity: _nextCapacity, diskUsage: _nextDisk, ...nextRest } = next;
	if (canonicalFields(knownRest) !== canonicalFields(nextRest)) return true;
	if (nextSeen === undefined || knownSeen === nextSeen) return false;
	return knownSeen === undefined || Math.abs(nextSeen - knownSeen) >= HOST_SEEN_PRECISION_MS;
}

/** Whether fields that template reconciliation depends on changed (ignoring `lastSeenAt`, `capacity`, `diskUsage`). */
export function hostTemplateChanged(known: StoredHost, next: StoredHost): boolean {
	return (
		known.state !== next.state ||
		known.poolId !== next.poolId ||
		known.accountId !== next.accountId ||
		known.os !== next.os ||
		known.arch !== next.arch ||
		known.kvm !== next.kvm ||
		known.version !== next.version ||
		known.vmsConfined !== next.vmsConfined ||
		JSON.stringify(known.tiers) !== JSON.stringify(next.tiers) ||
		JSON.stringify(known.cpuFingerprint) !== JSON.stringify(next.cpuFingerprint) ||
		JSON.stringify(known.runtimeFingerprints) !== JSON.stringify(next.runtimeFingerprints)
	);
}
