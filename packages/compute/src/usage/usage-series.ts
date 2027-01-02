/**
 * Usage series: what hosts report every tick (`HostUsageReport` in @kantel/hosts, 5 seconds apart), kept per sandbox
 * and per host in memory, for live graphs, the sparklines and the metrics export.
 *
 * Each series keeps its points as they came for `RAW_WINDOW_MS` (an hour: 720 at 5 seconds, at most `MAX_RAW_POINTS`),
 * and folds them into 5-minute means (`ROLLUP_MS`), the last `ROLLUP_POINTS` (a day) of which it keeps too. A closed
 * 5-minute mean is handed back to the caller, which keeps a sandbox's in its record (`StoredSandbox.samples`), so its
 * sparkline outlasts a restart and is the same on every gateway; a host's stay here.
 *
 * Nothing is written per point: a host's tick costs memory, not a database write.
 */

/** How far apart a current host's readings are. */
export const USAGE_INTERVAL_MS = 5_000;
/** How long a series keeps its points as they came. */
export const RAW_WINDOW_MS = 3_600_000;
/** The most points a series keeps as they came, whatever their interval: an hour at 5 seconds. */
export const MAX_RAW_POINTS = 720;
/** The span of one rolled-up mean, as `recentCpu`'s steps. */
export const ROLLUP_MS = 300_000;
/** The rolled-up means a series keeps: a day. */
export const ROLLUP_POINTS = 288;
/** The sparklines' length. */
export const SPARKLINE_POINTS = 24;

/** A host's usage tick as the compute plane takes it: checked and clamped (`parseHostUsage` in @kantel/hosts). */
export interface ReportedUsage {
	/**
	 * From a host with acknowledged ticks (`usage-acks`): the tick's place in its sampler's `run`. A tick whose `seq` the
	 * series have taken already (one sent again after a reconnect) isn't taken again.
	 */
	readonly seq?: number;
	readonly run?: string;
	readonly at: number;
	readonly intervalMs: number;
	readonly host: {
		readonly cpu: number;
		readonly memUsedBytes: number;
		readonly memTotalBytes: number;
		readonly diskUsedBytes: number;
		readonly diskTotalBytes: number;
	};
	readonly sandboxes: readonly {
		readonly id: string;
		readonly kind: "microvm" | "isolate";
		readonly cpu: number;
		readonly memUsedBytes: number;
		readonly memLimitBytes: number;
		/** A microVM's own disk, from its guest's agent: both or neither (`HostSandboxUsage` in @kantel/hosts). */
		readonly diskUsedBytes?: number;
		readonly diskTotalBytes?: number;
		/** A microVM's guest's IO pressure over the interval, 0 to 1, when its kernel has the figures. */
		readonly ioPressure?: number;
		/** A microVM's guest kernel's OOM kills since it booted, when its agent says. */
		readonly oomKills?: number;
		/** A microVM's guest memory pressure, its kernel's ten-second averages (`some`, `full`), 0 to 1. */
		readonly memPressureSome?: number;
		readonly memPressureFull?: number;
	}[];
}

/** A backend's own tick, for a backend with no host to send it (the stub): a report and the host it is for. */
export interface BackendUsageReport extends ReportedUsage {
	readonly hostId: string;
}

/** What a numbered usage tick needs to claim itself in `store.usageClaims` when exported (`sampleUsage`). */
export interface UsageTickClaim {
	readonly id: string;
	readonly hostId: string;
	readonly keepUntil: number;
}

export interface UsagePoint {
	readonly at: number;
	/** 0 to 1. */
	readonly cpu: number;
	readonly memUsedBytes: number;
	/** A host's; a sandbox's own disk, from its guest. 0 with `noDisk`. */
	readonly diskUsedBytes: number;
	/** A sandbox reading without a disk figure (an isolate's; a host's or guest agent's that predates them). */
	readonly noDisk?: boolean;
	/** A sandbox's IO pressure over the interval, 0 to 1; absent where its guest has none. */
	readonly ioPressure?: number;
	/**
	 * A sandbox's guest kernel's OOM kills since it booted, and its memory pressure (ten-second averages, 0 to 1), as
	 * read at `at`; absent where its guest has none. Not in the 5-minute means.
	 */
	readonly oomKills?: number;
	readonly memPressureSome?: number;
	readonly memPressureFull?: number;
	/** Passed on by the gateway replica holding the host, which exports it; not taken here. */
	readonly shared?: boolean;
	/** Claim metadata for a numbered tick, used at export time (`sampleUsage`) so 5 s ticks need not write claims. */
	readonly claim?: UsageTickClaim;
}

/** What a series knows besides its points: the newest report's limits. */
export interface UsageMeta {
	readonly intervalMs: number;
	readonly memLimitBytes?: number;
	readonly memTotalBytes?: number;
	readonly diskTotalBytes?: number;
}

/**
 * A 5-minute mean, each point counting for as long as it covers: `at` is its start. `readings`: how many points it has.
 * `local`: whether any was taken here rather than passed on (`UsagePoint.shared`), so this replica may keep it. Disk
 * and IO pressure are the means of the points that had them: `noDisk` when none did, no `ioPressure` when none did.
 * `diskReadings` and `ioReadings`: how many points had each, so a longer mean can weight them by those alone. `cpuMax`
 * and `memMaxBytes`: the highest of its points, so a peak outlasts the hour its points are kept for; `memMaxAt` when
 * the memory one was taken.
 */
export type Rollup = Omit<UsagePoint, "shared"> & {
	readonly cpuMax: number;
	readonly memMaxBytes: number;
	readonly memMaxAt: number;
	readonly readings: number;
	readonly local: boolean;
	readonly diskReadings: number;
	readonly ioReadings: number;
};

export interface UsageSeries {
	/**
	 * Adds a point, unless it isn't newer than the newest (a repeat). Answers the 5-minute mean it closed, if it started
	 * another.
	 */
	add(key: string, point: UsagePoint, meta: UsageMeta): Rollup | undefined;
	/** The points as they came after `since` (all the window has, without), oldest first, and the series' meta. */
	read(key: string, since?: number): { readonly meta: UsageMeta | undefined; readonly points: UsagePoint[] };
	latest(key: string): UsagePoint | undefined;
	meta(key: string): UsageMeta | undefined;
	/** The 5-minute mean under way, if any point has come in it. */
	partial(key: string): Rollup | undefined;
	/** The kept 5-minute means and the one under way, the newest `count` (default `SPARKLINE_POINTS`). */
	rollups(key: string, count?: number): Rollup[];
	/**
	 * Closes the 5-minute means whose span ended `graceMs` or more before `now` (a sandbox that stopped reporting), and
	 * forgets series with no point for `RAW_WINDOW_MS` and no mean for a day. Answers the means it closed, by key.
	 */
	settle(now: number, graceMs?: number): { readonly key: string; readonly rollup: Rollup }[];
	drop(key: string): void;
	keys(): string[];
}

interface Bucket {
	from: number;
	count: number;
	/** How long its points cover, which its sums are weighted by: an idle host's are a minute apart, a busy one's 5 s. */
	ms: number;
	/** Of `count`, the points taken here. */
	local: number;
	cpu: number;
	mem: number;
	cpuMax: number;
	memMax: number;
	memMaxAt: number;
	disk: number;
	/** Of `count` and `ms`, the points with a disk figure, and those with IO pressure (and its sum). */
	disks: number;
	diskMs: number;
	ios: number;
	ioMs: number;
	io: number;
}

interface Track {
	meta: UsageMeta;
	/** The points as they came, oldest first, from `start`. Compacted once `start` passes `MAX_RAW_POINTS`. */
	points: UsagePoint[];
	start: number;
	bucket: Bucket | undefined;
	rollups: Rollup[];
}

const clamp01 = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);
const bytes = (value: number) => (Number.isFinite(value) && value > 0 ? Math.round(value) : 0);

const mean = (bucket: Bucket): Rollup => ({
	at: bucket.from,
	cpu: clamp01(bucket.cpu / bucket.ms),
	memUsedBytes: bytes(bucket.mem / bucket.ms),
	cpuMax: clamp01(bucket.cpuMax),
	memMaxBytes: bytes(bucket.memMax),
	memMaxAt: bucket.memMaxAt,
	diskUsedBytes: bucket.disks === 0 ? 0 : bytes(bucket.disk / bucket.diskMs),
	...(bucket.disks === 0 ? { noDisk: true } : {}),
	...(bucket.ios === 0 ? {} : { ioPressure: clamp01(bucket.io / bucket.ioMs) }),
	readings: bucket.count,
	diskReadings: bucket.disks,
	ioReadings: bucket.ios,
	local: bucket.local > 0,
});

/** An in-memory usage series, keyed by sandbox or host ID. */
export function createUsageSeries(): UsageSeries {
	const tracks = new Map<string, Track>();

	const live = (track: Track) => track.points.slice(track.start);
	const newest = (track: Track): UsagePoint | undefined =>
		track.points.length > track.start ? track.points[track.points.length - 1] : undefined;

	const close = (track: Track): Rollup | undefined => {
		if (track.bucket === undefined) return undefined;
		const rollup = mean(track.bucket);
		track.bucket = undefined;
		track.rollups.push(rollup);
		if (track.rollups.length > ROLLUP_POINTS) track.rollups.splice(0, track.rollups.length - ROLLUP_POINTS);
		return rollup;
	};

	/** Drops the points older than the window, or past the most kept. */
	const trim = (track: Track, now: number) => {
		const end = track.points.length;
		while (
			track.start < end &&
			((track.points[track.start]?.at ?? now) < now - RAW_WINDOW_MS || end - track.start > MAX_RAW_POINTS)
		) {
			track.start += 1;
		}
		if (track.start >= MAX_RAW_POINTS || (track.start > 0 && track.start === end)) {
			track.points = track.points.slice(track.start);
			track.start = 0;
		}
	};

	return {
		add(key, point, meta) {
			let track = tracks.get(key);
			if (track === undefined) {
				track = { meta, points: [], start: 0, bucket: undefined, rollups: [] };
				tracks.set(key, track);
			}
			const last = newest(track);
			if (!Number.isFinite(point.at) || (last !== undefined && point.at <= last.at)) return undefined;
			const clean: UsagePoint = {
				at: Math.round(point.at),
				cpu: clamp01(point.cpu),
				memUsedBytes: bytes(point.memUsedBytes),
				diskUsedBytes: point.noDisk === true ? 0 : bytes(point.diskUsedBytes),
				...(point.noDisk === true ? { noDisk: true } : {}),
				...(point.ioPressure === undefined || !Number.isFinite(point.ioPressure)
					? {}
					: { ioPressure: clamp01(point.ioPressure) }),
				...(point.oomKills === undefined || !Number.isSafeInteger(point.oomKills) || point.oomKills < 0
					? {}
					: { oomKills: point.oomKills }),
				...(point.memPressureSome === undefined || !Number.isFinite(point.memPressureSome)
					? {}
					: { memPressureSome: clamp01(point.memPressureSome) }),
				...(point.memPressureFull === undefined || !Number.isFinite(point.memPressureFull)
					? {}
					: { memPressureFull: clamp01(point.memPressureFull) }),
				...(point.shared === true ? { shared: true } : {}),
				...(point.claim === undefined ? {} : { claim: point.claim }),
			};
			track.meta = meta;
			track.points.push(clean);
			trim(track, clean.at);
			const from = Math.floor(clean.at / ROLLUP_MS) * ROLLUP_MS;
			let closed: Rollup | undefined;
			if (track.bucket !== undefined && track.bucket.from !== from) closed = close(track);
			// A point late for 5 minutes already closed (`settle`) is kept as it came, but the mean stays as it was closed:
			// one mean per 5 minutes.
			const lastRollup = track.rollups[track.rollups.length - 1];
			if (track.bucket === undefined && lastRollup !== undefined && lastRollup.at >= from) return closed;
			track.bucket ??= {
				from,
				count: 0,
				ms: 0,
				local: 0,
				cpu: 0,
				mem: 0,
				cpuMax: 0,
				memMax: 0,
				memMaxAt: clean.at,
				disk: 0,
				disks: 0,
				diskMs: 0,
				ios: 0,
				ioMs: 0,
				io: 0,
			};
			const ms = meta.intervalMs > 0 ? Math.min(meta.intervalMs, ROLLUP_MS) : USAGE_INTERVAL_MS;
			track.bucket.count += 1;
			track.bucket.ms += ms;
			if (clean.shared !== true) track.bucket.local += 1;
			track.bucket.cpu += clean.cpu * ms;
			track.bucket.mem += clean.memUsedBytes * ms;
			track.bucket.cpuMax = Math.max(track.bucket.cpuMax, clean.cpu);
			if (clean.memUsedBytes > track.bucket.memMax) {
				track.bucket.memMax = clean.memUsedBytes;
				track.bucket.memMaxAt = clean.at;
			}
			if (clean.noDisk !== true) {
				track.bucket.disk += clean.diskUsedBytes * ms;
				track.bucket.disks += 1;
				track.bucket.diskMs += ms;
			}
			if (clean.ioPressure !== undefined) {
				track.bucket.io += clean.ioPressure * ms;
				track.bucket.ios += 1;
				track.bucket.ioMs += ms;
			}
			return closed;
		},
		read(key, since) {
			const track = tracks.get(key);
			if (track === undefined) return { meta: undefined, points: [] };
			const { points, start } = track;
			if (since === undefined) return { meta: track.meta, points: live(track) };
			// Points are in order: find the first after `since` from the end, as a poll asks for the newest few.
			let first = points.length;
			while (first > start && (points[first - 1]?.at ?? 0) > since) first -= 1;
			return { meta: track.meta, points: points.slice(first) };
		},
		latest(key) {
			const track = tracks.get(key);
			return track === undefined ? undefined : newest(track);
		},
		meta(key) {
			return tracks.get(key)?.meta;
		},
		partial(key) {
			const bucket = tracks.get(key)?.bucket;
			return bucket === undefined ? undefined : mean(bucket);
		},
		rollups(key, count = SPARKLINE_POINTS) {
			const track = tracks.get(key);
			if (track === undefined) return [];
			const all = track.bucket === undefined ? track.rollups : [...track.rollups, mean(track.bucket)];
			return all.slice(-count);
		},
		settle(now, graceMs = 2 * USAGE_INTERVAL_MS) {
			const closed: { key: string; rollup: Rollup }[] = [];
			for (const [key, track] of tracks) {
				if (track.bucket !== undefined && track.bucket.from + ROLLUP_MS + graceMs <= now) {
					const rollup = close(track);
					if (rollup !== undefined) closed.push({ key, rollup });
				}
				trim(track, now);
				const lastRollup = track.rollups[track.rollups.length - 1];
				if (
					newest(track) === undefined &&
					track.bucket === undefined &&
					(lastRollup === undefined || lastRollup.at < now - ROLLUP_POINTS * ROLLUP_MS)
				) {
					tracks.delete(key);
				}
			}
			return closed;
		},
		drop(key) {
			tracks.delete(key);
		},
		keys() {
			return [...tracks.keys()];
		},
	};
}
