// A sandbox's row sparkline and the shared metric calculations it uses with the full metrics dialog (usage-metrics.tsx).
// Kept apart from the dialog so the Sandboxes list doesn't load the full chart and processes view until someone opens one.

import { useMemo } from "react";
import { MINUTE } from "../primitives/format.ts";
import { Tooltip } from "../primitives/tooltip.tsx";
import type { UsagePoint, UsageSeries } from "./compute-model.ts";
import { gbText, lineOf } from "./live-usage.ts";
import { lineSegments } from "./parts.tsx";

// ---------------------------------------------------------------------------------------------------------------------
// The four metrics

export type MetricKey = "cpu" | "memory" | "disk" | "io";

export interface Metric {
	readonly key: MetricKey;
	/** Its name in a legend and a heading: "CPU", "Memory". */
	readonly label: string;
	/** Its line's colour (`currentColor`), and its legend dot's. */
	readonly line: string;
	readonly dot: string;
}

/** In the order a legend lists them; the row draws CPU last, on top. */
export const METRICS: readonly Metric[] = [
	{ key: "cpu", label: "CPU", line: "text-chart-cpu", dot: "bg-chart-cpu" },
	{ key: "memory", label: "Memory", line: "text-chart-memory", dot: "bg-chart-memory" },
	{ key: "disk", label: "Disk", line: "text-chart-disk", dot: "bg-chart-disk" },
	{ key: "io", label: "IO", line: "text-chart-io", dot: "bg-chart-io" },
];

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

/**
 * A metric at one point as a share, 0 to 1: CPU of its vCPUs, memory of its limit, disk of its size, and the time its
 * work waited on IO. Undefined where it isn't measured (no limit or size to measure against, or no reading).
 */
export function shareAt(
	key: MetricKey,
	point: UsagePoint,
	series: Pick<UsageSeries, "memLimitBytes" | "diskTotalBytes">,
) {
	switch (key) {
		case "cpu":
			return clamp01(point.cpu);
		case "memory":
			return series.memLimitBytes === undefined || series.memLimitBytes <= 0
				? undefined
				: clamp01(point.memUsedBytes / series.memLimitBytes);
		case "disk":
			return point.diskUsedBytes === undefined || series.diskTotalBytes === undefined || series.diskTotalBytes <= 0
				? undefined
				: clamp01(point.diskUsedBytes / series.diskTotalBytes);
		case "io":
			return point.ioPressure === undefined ? undefined : clamp01(point.ioPressure);
	}
}

/** The metrics a series has a reading of, at any of its points. */
export function measuredIn(series: UsageSeries | undefined): ReadonlySet<MetricKey> {
	const found = new Set<MetricKey>();
	for (const point of series?.points ?? [])
		for (const { key } of METRICS)
			if (!found.has(key) && shareAt(key, point, series ?? {}) !== undefined) found.add(key);
	return found;
}

/** Each metric's newest reading in a series, and the point it's from. */
export function latestOf(
	series: UsageSeries | undefined,
): Partial<Record<MetricKey, { share: number; point: UsagePoint }>> {
	const latest: Partial<Record<MetricKey, { share: number; point: UsagePoint }>> = {};
	const points = series?.points ?? [];
	for (const { key } of METRICS) {
		for (let at = points.length - 1; at >= 0; at -= 1) {
			const point = points[at];
			const share = point === undefined || series === undefined ? undefined : shareAt(key, point, series);
			if (point !== undefined && share !== undefined) {
				latest[key] = { share, point };
				break;
			}
		}
	}
	return latest;
}

/** A share as a whole percentage: "12%", "<1%" for a little above none, "0%". */
export function percentText(share: number): string {
	if (share > 0 && share < 0.005) return "<1%";
	return `${Math.round(share * 100)}%`;
}

/** A point at its highest CPU and memory: a mean's, where it says them. */
const highestOf = (point: UsagePoint): UsagePoint => ({
	...point,
	cpu: point.cpuMax ?? point.cpu,
	memUsedBytes: point.memMaxBytes ?? point.memUsedBytes,
});

/** The highest reading of a metric in a series, as a share: of a mean, its interval's highest where it says it. */
export function peakOf(key: MetricKey, series: UsageSeries | undefined): number | undefined {
	let peak: number | undefined;
	for (const point of series?.points ?? []) {
		const share = series === undefined ? undefined : shareAt(key, highestOf(point), series);
		if (share !== undefined && (peak === undefined || share > peak)) peak = share;
	}
	return peak;
}

/** "2.0 of 7.8 GB": memory or disk in use of what there is; in MB where there's under a GB (an isolate's memory). */
export const ofGb = (used: number, total: number): string =>
	total < 1024 ** 3
		? `${Math.round(used / 1024 ** 2)} of ${Math.round(total / 1024 ** 2)} MB`
		: `${gbText(used)} of ${gbText(total)} GB`;

/** The most memory in use in a series, in bytes: of a mean, its interval's highest where it says it. */
export function peakMemoryOf(series: UsageSeries | undefined): number | undefined {
	let peak: number | undefined;
	for (const point of series?.points ?? []) {
		const used = point.memMaxBytes ?? point.memUsedBytes;
		if (peak === undefined || used > peak) peak = used;
	}
	return peak;
}

/** What a metric's reading says beside its share: how much of how much, where that's known. */
export function detailOf(key: MetricKey, point: UsagePoint, series: UsageSeries): string | undefined {
	if (key === "memory" && series.memLimitBytes !== undefined) return ofGb(point.memUsedBytes, series.memLimitBytes);
	if (key === "disk" && point.diskUsedBytes !== undefined && series.diskTotalBytes !== undefined)
		return ofGb(point.diskUsedBytes, series.diskTotalBytes);
	return undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// The row's chart

/** How much a row's chart draws: the last 10 minutes. */
export const ROW_USAGE_SPAN_MS = 10 * MINUTE;

const ROW_WIDTH = 96;
const ROW_HEIGHT = 24;

export const pointsText = (points: readonly (readonly [number, number])[]): string =>
	points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");

/** The four in a tooltip or a reading: a dot, the name, the share and how much of how much. */
export function Readings({
	series,
	point,
	hidden,
}: {
	series: UsageSeries | undefined;
	/** One point's readings; without, each metric's newest. */
	point?: UsagePoint;
	hidden?: ReadonlySet<MetricKey>;
}) {
	const latest = point === undefined ? latestOf(series) : undefined;
	return (
		<span className="grid grid-cols-[auto_auto_1fr] items-baseline gap-x-2 gap-y-0.5 tabular-nums">
			{METRICS.filter(({ key }) => hidden?.has(key) !== true).map(({ key, label, dot }) => {
				const at = point ?? latest?.[key]?.point;
				const share = at === undefined || series === undefined ? undefined : shareAt(key, at, series);
				const detail =
					at === undefined || series === undefined || share === undefined ? undefined : detailOf(key, at, series);
				return (
					<span key={key} className="contents">
						<span className={`inline-block size-dot -translate-y-px rounded-mark ${dot}`} aria-hidden="true" />
						<span className="text-muted">{label}</span>
						<span className={share === undefined ? "text-faint" : "text-fg"}>
							{share === undefined ? "Not measured" : percentText(share)}
							{detail === undefined ? null : <span className="text-muted"> ({detail})</span>}
						</span>
					</span>
				);
			})}
		</span>
	);
}

/**
 * A sandbox's CPU, memory, disk and IO over the last 10 minutes as one small chart, a line each, 0 to 100% from the
 * bottom up, CPU on top; its tooltip has the latest of each, and a click opens its metrics dialog. A metric that isn't
 * measured has no line. Without live readings it's the sandbox's recent CPU as listed (`fallback`), which doesn't move;
 * a sandbox that isn't running is a faint flat line, still a way into its metrics.
 */
export function UsageSparkline({
	name,
	series,
	fallback = [],
	loading = false,
	running = true,
	onOpen,
	onIntent,
}: {
	/** The sandbox's name, for its accessible name. */
	name: string;
	series: UsageSeries | undefined;
	/** Its recent CPU, 0 to 1, untimed: what's drawn where there's no live series. */
	fallback?: readonly number[];
	loading?: boolean;
	running?: boolean;
	/** Opens its metrics dialog. Without, the chart is only a picture. */
	onOpen?: () => void;
	/** Called on pointer hover or focus so the dialog's code can preload before click. */
	onIntent?: () => void;
}) {
	const lines = useMemo(() => {
		if (!running) return [];
		if (series === undefined) {
			const cpu = METRICS[0];
			return fallback.length < 2 || cpu === undefined
				? []
				: [{ metric: cpu, segments: lineSegments(fallback, { width: ROW_WIDTH, height: ROW_HEIGHT }) }];
		}
		return METRICS.map((metric) => {
			const line = lineOf(series, (point) => shareAt(metric.key, point, series), ROW_USAGE_SPAN_MS);
			return {
				metric,
				segments:
					line.values.length < 2
						? []
						: lineSegments(line.values, {
								width: ROW_WIDTH,
								height: ROW_HEIGHT,
								timed: { ...line.timed, spanMs: ROW_USAGE_SPAN_MS },
							}),
			};
		})
			.filter((line) => line.segments.length > 0)
			.reverse();
	}, [series, fallback, running]);
	const latest = latestOf(series);
	const summary = METRICS.flatMap(({ key, label }) => {
		const reading = latest[key];
		return reading === undefined ? [] : [`${label} ${percentText(reading.share)}`];
	});
	const label = !running
		? `Metrics of ${name}: not running`
		: loading
			? `Reading ${name}'s metrics`
			: summary.length === 0
				? `Metrics of ${name}: no readings yet`
				: `Metrics of ${name}: ${summary.join(", ")}`;
	const chart = (
		<svg
			className={`block h-6 w-24 flex-none overflow-visible ${loading ? breathe : ""}`}
			viewBox={`0 0 ${ROW_WIDTH} ${ROW_HEIGHT}`}
			preserveAspectRatio="none"
			aria-hidden="true"
		>
			{lines.length === 0 ? (
				<line
					className="text-faint"
					x1="0"
					x2={ROW_WIDTH}
					y1={ROW_HEIGHT - 1}
					y2={ROW_HEIGHT - 1}
					stroke="currentColor"
					strokeWidth="1.25"
					vectorEffect="non-scaling-stroke"
					{...(loading ? { strokeDasharray: "2 3" } : {})}
				/>
			) : (
				lines.map(({ metric, segments }) => (
					<g key={metric.key} className={metric.line}>
						{segments.map((points) => (
							<polyline
								key={points[0]?.[0] ?? 0}
								points={pointsText(points)}
								fill="none"
								stroke="currentColor"
								strokeWidth="1.25"
								strokeLinejoin="round"
								vectorEffect="non-scaling-stroke"
							/>
						))}
					</g>
				))
			)}
		</svg>
	);
	const tip = (
		<span className="flex flex-col gap-1.5">
			<span className="text-fg">CPU, memory, disk and IO {running ? "over the last 10 minutes" : ""}</span>
			{running ? <Readings series={series} /> : <span className="text-muted">Not running now.</span>}
			{onOpen === undefined ? null : <span className="text-muted">Click for details.</span>}
		</span>
	);
	if (onOpen === undefined)
		return (
			<span role="img" aria-label={label} className="inline-flex">
				{chart}
			</span>
		);
	return (
		<Tooltip content={tip}>
			<button
				type="button"
				className="kt-usage-sparkline kt-focusable relative z-1 -m-1 inline-flex cursor-pointer rounded-control border border-transparent bg-transparent p-1 hover:border-border-strong hover:bg-sunken"
				aria-label={label}
				aria-haspopup="dialog"
				{...(loading ? { "aria-busy": true } : {})}
				onPointerEnter={onIntent}
				onFocus={onIntent}
				onClick={onOpen}
			>
				{chart}
			</button>
		</Tooltip>
	);
}

/** A loading line's breathing: opacity only, as the status dots do. */
export const breathe = "animate-[kt-pulse_var(--kt-duration-pulse)_var(--kt-ease-breathe)_infinite]";
