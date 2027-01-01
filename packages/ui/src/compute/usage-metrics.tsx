// What fills a sandbox's metrics dialog (metrics-dialog.tsx), which a click on the small chart in its row opens: the
// last hour, day or week, the four metrics as they are now, the four on one chart with a legend and a reading under the
// pointer or picked with the arrow keys, and its busiest processes. After boat.dev's sandboxes list
// (Tom, 5 Nov 2026). A metric the sandbox's host doesn't measure yet is never drawn as a zero: the row leaves its line
// out and the dialog says it isn't measured.

import {
	type CSSProperties,
	type KeyboardEvent,
	type MouseEvent,
	type ReactNode,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Button, IconButton } from "../primitives/button.tsx";
import { DAY, HOUR, MINUTE } from "../primitives/format.ts";
import { ReconnectIcon } from "../primitives/lucide.tsx";
import { afterOnScreen } from "../primitives/page-shown.ts";
import { Notice } from "../primitives/surface.tsx";
import { Tooltip } from "../primitives/tooltip.tsx";
import type { Sandbox, SandboxesSource, SandboxProcess, UsagePoint, UsageRange, UsageSeries } from "./compute-model.ts";
import { mergeSeries, untilNextRead, usageText } from "./live-usage.ts";
import {
	ChartShape,
	chartPart,
	listsProcesses,
	metricsBody,
	PROCESSES_SHOWN,
	ProcessesHeading,
	ProcessesShape,
	processesPart,
	processesRoom,
	processRow,
	Stat,
	StatsShape,
	statsGrid,
} from "./metrics-dialog.tsx";
import { messageOf } from "./parts.tsx";
import {
	detailOf,
	latestOf,
	METRICS,
	type Metric,
	type MetricKey,
	measuredIn,
	peakMemoryOf,
	peakOf,
	percentText,
	pointsText,
	Readings,
	ROW_USAGE_SPAN_MS,
	shareAt,
	UsageSparkline,
} from "./usage-sparkline.tsx";

export {
	latestOf,
	METRICS,
	type Metric,
	type MetricKey,
	measuredIn,
	peakMemoryOf,
	peakOf,
	percentText,
	ROW_USAGE_SPAN_MS,
	shareAt,
	UsageSparkline,
};

// ---------------------------------------------------------------------------------------------------------------------
// The dialog's chart

/** Each range's span, and the gap between ticks on its time axis. */
export const RANGES: Readonly<
	Record<UsageRange, { readonly spanMs: number; readonly tickMs: number; readonly words: string }>
> = {
	"1h": { spanMs: HOUR, tickMs: 10 * MINUTE, words: "the last hour" },
	"24h": { spanMs: DAY, tickMs: 3 * HOUR, words: "the last 24 hours" },
	"1w": { spanMs: 7 * DAY, tickMs: DAY, words: "the last week" },
};

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric" });
const dayClock = new Intl.DateTimeFormat("en-GB", {
	weekday: "short",
	day: "numeric",
	month: "short",
	hour: "2-digit",
	minute: "2-digit",
});

/**
 * The times a range's axis marks, oldest first, on the local clock: every 10 minutes over an hour, every 3 hours over
 * a day, each midnight over a week.
 */
export function ticksOf(range: UsageRange, from: number, to: number): readonly number[] {
	const { tickMs } = RANGES[range];
	const start = new Date(from);
	if (range === "1w") start.setHours(0, 0, 0, 0);
	else if (range === "24h") start.setHours(Math.floor(start.getHours() / 3) * 3, 0, 0, 0);
	else start.setMinutes(Math.floor(start.getMinutes() / 10) * 10, 0, 0);
	const ticks: number[] = [];
	for (let at = start.getTime(); at <= to; ) {
		if (at >= from) ticks.push(at);
		const next = new Date(at);
		// By the clock, not by adding milliseconds, so a clock change doesn't move the marks off the hour.
		if (range === "1w") next.setDate(next.getDate() + 1);
		else if (range === "24h") next.setHours(next.getHours() + 3);
		else next.setTime(at + tickMs);
		at = next.getTime();
	}
	return ticks;
}

/** A tick's words: "14:30", or "Tue 4" over a week. */
export const tickText = (range: UsageRange, at: number): string =>
	range === "1w" ? weekday.format(at) : clock.format(at);

const CHART_WIDTH = 1000;
const CHART_HEIGHT = 200;
const GRID = [0, 0.25, 0.5, 0.75, 1] as const;

/**
 * One metric's line between `from` and `to`, in the chart's box: a piece for each run of readings, broken where three
 * intervals pass without one, so missing readings show as missing.
 */
export function chartSegments(
	series: UsageSeries,
	key: MetricKey,
	from: number,
	to: number,
): readonly (readonly [number, number])[][] {
	const span = Math.max(1, to - from);
	const gapMs = 3 * Math.max(series.intervalMs, 5_000);
	const segments: [number, number][][] = [];
	let previous: number | undefined;
	for (const point of series.points) {
		if (point.at < from || point.at > to) continue;
		const share = shareAt(key, point, series);
		if (share === undefined) {
			previous = undefined;
			continue;
		}
		const xy: [number, number] = [((point.at - from) / span) * CHART_WIDTH, (1 - share) * CHART_HEIGHT];
		const last = segments.at(-1);
		if (last === undefined || previous === undefined || point.at - previous > gapMs) segments.push([xy]);
		else last.push(xy);
		previous = point.at;
	}
	return segments.map((segment) => {
		const only = segment[0];
		return segment.length === 1 && only !== undefined ? [[Math.max(0, only[0] - 2), only[1]], only] : segment;
	});
}

/** The point nearest a time, among those in the range. */
function nearest(series: UsageSeries | undefined, at: number, from: number, to: number): UsagePoint | undefined {
	let best: UsagePoint | undefined;
	for (const point of series?.points ?? []) {
		if (point.at < from || point.at > to) continue;
		if (best === undefined || Math.abs(point.at - at) < Math.abs(best.at - at)) best = point;
	}
	return best;
}

/** A reading in words, for a screen reader: "14:30, CPU 54%, Memory 25% (4.1 of 16 GB)". */
function readingText(point: UsagePoint, series: UsageSeries, shown: readonly Metric[], when: string): string {
	const metrics = shown.flatMap(({ key, label }) => {
		const share = shareAt(key, point, series);
		const detail = detailOf(key, point, series);
		return share === undefined ? [] : [`${label} ${percentText(share)}${detail === undefined ? "" : ` (${detail})`}`];
	});
	return [when, ...metrics].join(", ");
}

/**
 * The four on one chart, 0 to 100% up its side and the range's times along its foot, a gridline at each quarter. The
 * pointer over it, a tap, or the arrow keys mark a reading with its time and figures.
 *
 * To a keyboard and a screen reader it is a slider along its readings: one Tab stop whose value is the reading picked.
 * The reading is kept as it was when picked, so the chart's own updates don't change it, and it isn't said again.
 */
export function MetricsChart({
	series,
	range,
	to,
	hidden,
	label,
}: {
	series: UsageSeries | undefined;
	range: UsageRange;
	/** The right-hand edge: now. */
	to: number;
	hidden: ReadonlySet<MetricKey>;
	label: string;
}) {
	const from = to - RANGES[range].spanMs;
	const plot = useRef<HTMLDivElement>(null);
	const [picked, setPicked] = useState<UsagePoint>();
	const measured = measuredIn(series);
	const shown = METRICS.filter(({ key }) => measured.has(key) && !hidden.has(key));
	// Drawn last first, so CPU is on top. Kept while the pointer moves along them, which changes only the reading picked.
	const lines = useMemo(() => {
		if (series === undefined) return null;
		const measured = measuredIn(series);
		return METRICS.filter(({ key }) => measured.has(key) && !hidden.has(key))
			.reverse()
			.map(({ key, line }) => (
				<g key={key} className={line}>
					{chartSegments(series, key, from, to).map((points) => (
						<polyline
							key={points[0]?.[0] ?? 0}
							points={pointsText(points)}
							fill="none"
							stroke="currentColor"
							strokeWidth="1.5"
							strokeLinejoin="round"
							vectorEffect="non-scaling-stroke"
						/>
					))}
				</g>
			));
	}, [series, hidden, from, to]);
	const ticks = ticksOf(range, from, to);
	const xOf = (at: number) => ((at - from) / (to - from)) * 100;
	const pickAt = (event: MouseEvent<HTMLDivElement>) => {
		const box = plot.current?.getBoundingClientRect();
		if (box === undefined || box.width === 0) return;
		const at = from + ((event.clientX - box.left) / box.width) * (to - from);
		setPicked(nearest(series, at, from, to));
	};
	const points = (series?.points ?? []).filter((point) => point.at >= from && point.at <= to);
	// One picked so long ago that it has left the chart is let go.
	const reading = picked !== undefined && picked.at >= from ? picked : undefined;
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		if (event.key === "Escape" && reading !== undefined) {
			// Lets go of the reading; the next Escape closes the dialog.
			event.preventDefault();
			setPicked(undefined);
			return;
		}
		const last = points.length - 1;
		const before = reading === undefined ? points.length : points.filter((point) => point.at < reading.at).length;
		// Page Up and Down cross the chart in ten presses: an hour has hundreds of readings.
		const page = Math.max(1, Math.round(points.length / 10));
		const next = {
			ArrowLeft: before - 1,
			ArrowRight: before + 1,
			PageUp: before + page,
			PageDown: before - page,
			Home: 0,
			End: last,
		}[event.key];
		if (next === undefined) return;
		event.preventDefault();
		setPicked(points[Math.min(last, Math.max(0, next))]);
	};
	const readingX = reading === undefined ? undefined : xOf(reading.at);
	const when = (range === "1w" ? dayClock : clock).format;
	return (
		<div className="kt-metrics-chart grid min-w-0 grid-cols-[auto_1fr] gap-x-2 gap-y-1.5">
			<div className="relative w-9 text-right text-xs text-faint tabular-nums" aria-hidden="true">
				{GRID.map((share) => (
					<span key={share} className="absolute right-0 -translate-y-1/2" style={{ top: `${(1 - share) * 100}%` }}>
						{share * 100}%
					</span>
				))}
			</div>
			<div
				ref={plot}
				className="kt-focusable relative h-52 min-w-0"
				aria-label={label}
				role="slider"
				tabIndex={points.length === 0 ? -1 : 0}
				aria-valuemin={0}
				aria-valuemax={to}
				aria-valuenow={reading?.at ?? 0}
				aria-valuetext={
					reading !== undefined && series !== undefined
						? readingText(reading, series, shown, when(reading.at))
						: points.length === 0
							? "No readings"
							: "No reading picked. Left and Right move between readings."
				}
				onKeyDown={onKeyDown}
				onBlur={() => setPicked(undefined)}
				onPointerMove={(event) => {
					if (event.pointerType !== "touch") pickAt(event);
				}}
				onPointerLeave={() => setPicked(undefined)}
				// A tap's click comes after its finger has left, so the reading it picks stays.
				onClick={pickAt}
			>
				<svg
					className="absolute inset-0 block size-full overflow-visible"
					viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
					preserveAspectRatio="none"
					aria-hidden="true"
				>
					{GRID.map((share) => (
						<line
							key={share}
							className={share === 0 ? "text-border-strong" : "text-border"}
							x1="0"
							x2={CHART_WIDTH}
							y1={(1 - share) * CHART_HEIGHT}
							y2={(1 - share) * CHART_HEIGHT}
							stroke="currentColor"
							{...(share === 0 ? {} : { strokeDasharray: "3 4" })}
							vectorEffect="non-scaling-stroke"
						/>
					))}
					{lines}
				</svg>
				{reading === undefined || readingX === undefined || series === undefined ? null : (
					<>
						<span
							className="pointer-events-none absolute inset-y-0 w-px bg-border-strong"
							style={{ left: `${readingX}%` }}
							aria-hidden="true"
						/>
						{shown.map(({ key, dot }) => {
							const share = shareAt(key, reading, series);
							return share === undefined ? null : (
								<span
									key={key}
									className={`pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-mark border border-raised ${dot}`}
									style={{ left: `${readingX}%`, top: `${(1 - share) * 100}%` }}
									aria-hidden="true"
								/>
							);
						})}
						{/* Beside the reading, on the side with room; a phone has room on neither, so it slides along over it. */}
						<span
							className={`kt-metrics-reading pointer-events-none absolute top-2 flex w-max flex-col gap-1 rounded-control border border-border-strong bg-raised px-2.5 py-1.5 text-xs shadow-float ${readingX > 60 ? "-translate-x-full -ml-2" : "ml-2"} max-sm:mx-0 max-sm:translate-x-(--reading-shift)`}
							style={{ left: `${readingX}%`, "--reading-shift": `${-readingX}%` } as CSSProperties}
						>
							<span className="text-muted tabular-nums">{when(reading.at)}</span>
							<Readings
								series={series}
								point={reading}
								hidden={new Set(METRICS.map(({ key }) => key).filter((key) => !shown.some((m) => m.key === key)))}
							/>
						</span>
					</>
				)}
			</div>
			<span />
			<div className="relative h-4 text-xs text-faint tabular-nums" aria-hidden="true">
				{ticks.map((at) => (
					<span key={at} className="absolute top-0 -translate-x-1/2 whitespace-nowrap" style={{ left: `${xOf(at)}%` }}>
						{tickText(range, at)}
					</span>
				))}
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------------------------------------------------
// The dialog

/** How often the open dialog reads again: every 10 seconds over an hour, every minute over longer. */
const historyPollMs = (range: UsageRange): number => (range === "1h" ? 10_000 : 60_000);
/** How often it reads the processes again. */
const PROCESSES_POLL_MS = 10_000;

type Read<T> =
	| { readonly status: "loading" }
	| { readonly status: "error"; readonly error: unknown; readonly value?: T }
	| { readonly status: "ready"; readonly value: T };

/**
 * `load` now and every `pollMs` while mounted and the tab is shown (undefined: not again), given the last answer, which a
 * failed read keeps. One that `isLast` is the last asked for.
 */
export function usePolled<T>(
	load: ((last: T | undefined) => Promise<T>) | undefined,
	key: string,
	pollMs: number | undefined,
	isLast: (value: T) => boolean = () => false,
): Read<T> & { reload: () => void } {
	const [state, setState] = useState<Read<T>>({ status: "loading" });
	const [generation, setGeneration] = useState(0);
	const latest = useRef(load);
	latest.current = load;
	const kept = useRef<{ readonly key: string; readonly value: T }>(undefined);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `key` is what's read, `generation` a read again.
	useEffect(() => {
		setState({ status: "loading" });
	}, [key]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `key` is what's read, `generation` a read again.
	useEffect(() => {
		const read = latest.current;
		if (read === undefined) return;
		let live = true;
		let cancel: (() => void) | undefined;
		const again = () => {
			// At the same moments as the page's graphs, so that one request answers them all.
			if (pollMs !== undefined) cancel = afterOnScreen(Date.now() + untilNextRead(pollMs), tick);
		};
		const tick = () => {
			read(kept.current?.key === key ? kept.current.value : undefined).then(
				(value) => {
					if (!live) return;
					kept.current = { key, value };
					setState({ status: "ready", value });
					if (!isLast(value)) again();
				},
				(error: unknown) => {
					if (!live) return;
					setState((current) =>
						current.status === "loading"
							? { status: "error", error }
							: { status: "error", error, value: current.value },
					);
					again();
				},
			);
		};
		cancel = afterOnScreen(0, tick);
		return () => {
			live = false;
			cancel?.();
		};
	}, [key, pollMs, generation]);
	return { ...state, reload: () => setGeneration((value) => value + 1) };
}

/**
 * A sandbox's history over a range, from its source: its own history read, else what the live read has. An hour's points
 * are the live read's own, so once it has been read only what is newer is.
 */
export const historyRead = (source: SandboxesSource, { id, accountId }: Sandbox, range: UsageRange) => {
	const { usageHistory: history, usageSeries: live } = source;
	const { spanMs } = RANGES[range];
	const whole =
		history !== undefined
			? () => history(id, range)
			: live !== undefined
				? () => live(id, Date.now() - spanMs, accountId)
				: undefined;
	if (whole === undefined) return undefined;
	return async (last?: UsageSeries): Promise<UsageSeries> => {
		const newest = range === "1h" ? last?.points.at(-1)?.at : undefined;
		if (live === undefined || newest === undefined) return whole();
		const merged = mergeSeries(last, await live(id, newest, accountId), spanMs);
		// The hour goes on where no reading has come since (its host is away): what has left it goes.
		const from = Date.now() - spanMs;
		return { ...merged, points: merged.points.filter((point) => point.at > from) };
	};
};

/** What the four say now, from the newest readings. */
function Stats({
	series,
	running,
	kind,
}: {
	series: UsageSeries | undefined;
	running: boolean;
	kind: Sandbox["kind"];
}) {
	const latest = latestOf(series);
	const missing = (key: MetricKey) =>
		latest[key] !== undefined
			? undefined
			: series === undefined || series.points.length === 0
				? "No readings yet"
				: // An isolate shares its account's runtime, which can't tell its disk and IO from the others'.
					kind === "isolate" && (key === "disk" || key === "io")
					? "Not measured for an isolate"
					: "Not measured yet";
	const cpu = latest.cpu;
	const memory = latest.memory;
	const disk = latest.disk;
	const io = latest.io;
	const peak = peakOf("cpu", series);
	const memoryPeak = peakMemoryOf(series);
	const memoryDetail =
		memory === undefined || series === undefined
			? undefined
			: [
					detailOf("memory", memory.point, series),
					memoryPeak === undefined ? undefined : `peak ${usageText(memoryPeak, series.memLimitBytes)}`,
				]
					.filter((part) => part !== undefined)
					.join(", ");
	const when = running ? "" : ", when it last ran";
	const [cpuMetric, memoryMetric, diskMetric, ioMetric] = METRICS as unknown as [Metric, Metric, Metric, Metric];
	return (
		<div className={statsGrid}>
			<Stat
				metric={cpuMetric}
				{...(cpu === undefined ? {} : { value: percentText(cpu.share) })}
				detail={peak === undefined ? `utilisation${when}` : `utilisation, peak ${percentText(peak)}`}
				{...(missing("cpu") === undefined ? {} : { missing: missing("cpu") })}
			/>
			<Stat
				metric={memoryMetric}
				{...(memory === undefined ? {} : { value: percentText(memory.share) })}
				{...(memoryDetail === undefined ? {} : { detail: memoryDetail })}
				{...(missing("memory") === undefined ? {} : { missing: missing("memory") })}
			/>
			<Stat
				metric={diskMetric}
				{...(disk === undefined ? {} : { value: percentText(disk.share) })}
				{...(disk === undefined || series === undefined ? {} : { detail: detailOf("disk", disk.point, series) })}
				{...(missing("disk") === undefined ? {} : { missing: missing("disk") })}
			/>
			<Stat
				metric={ioMetric}
				{...(io === undefined ? {} : { value: percentText(io.share) })}
				detail="of time stalled on IO"
				{...(missing("io") === undefined ? {} : { missing: missing("io") })}
			/>
		</div>
	);
}

/** The legend over the chart: a toggle for each metric it has, and a muted name for each it doesn't. */
function Legend({
	measured,
	hidden,
	onToggle,
}: {
	measured: ReadonlySet<MetricKey>;
	hidden: ReadonlySet<MetricKey>;
	onToggle: (key: MetricKey) => void;
}) {
	return (
		<span className="flex flex-wrap items-center gap-x-1 gap-y-1">
			{METRICS.map(({ key, label, dot }) => {
				if (!measured.has(key))
					return (
						<Tooltip key={key} content={`${label} isn't measured on this sandbox's host yet.`}>
							<span className="inline-flex items-center gap-1.5 px-1.5 text-sm text-disabled">
								<span className="inline-block size-dot rounded-mark bg-status-idle" aria-hidden="true" />
								{label}
							</span>
						</Tooltip>
					);
				const on = !hidden.has(key);
				return (
					<button
						key={key}
						type="button"
						aria-pressed={on}
						className={`kt-focusable inline-flex h-control-xs cursor-pointer items-center gap-1.5 rounded-control border-0 bg-transparent px-1.5 text-sm hover:bg-hover ${on ? "text-fg" : "text-faint line-through"}`}
						onClick={() => onToggle(key)}
					>
						<span className={`inline-block size-dot rounded-mark ${on ? dot : "bg-status-idle"}`} aria-hidden="true" />
						{label}
					</button>
				);
			})}
		</span>
	);
}

/** "1.2", "340": memory in MB, whole above 10. */
const mbText = (bytes: number): string => {
	const mb = bytes / 1024 ** 2;
	return mb < 10 ? (Math.round(mb * 10) / 10).toString() : Math.round(mb).toLocaleString("en-GB");
};

/** A command line, cut short to its column: in full in its tooltip, and a press shows it in full in its place. */
function Command({ process }: { process: SandboxProcess }) {
	const [whole, setWhole] = useState(false);
	return (
		<Tooltip
			className="w-full"
			content={
				<span className="flex flex-col gap-1">
					<span className="font-mono text-code break-all">{process.command}</span>
					<span className="text-muted">PID {process.pid}</span>
				</span>
			}
		>
			<button
				type="button"
				className={`kt-focusable w-full cursor-pointer border-0 bg-transparent p-0 text-left font-mono text-code text-fg ${whole ? "py-2 whitespace-normal break-all" : "truncate"}`}
				aria-expanded={whole}
				onClick={() => setWhole(!whole)}
			>
				{process.command}
			</button>
		</Tooltip>
	);
}

/** The busiest processes: the command line, its CPU and its memory. */
export function ProcessTable({ processes }: { processes: readonly SandboxProcess[] }) {
	const head = "h-control-sm border-b border-border px-0 py-0 label-caps whitespace-nowrap text-muted";
	return (
		<table className="kt-processes w-full table-fixed border-collapse text-left text-sm">
			<thead>
				<tr>
					<th className={head} scope="col">
						Process
					</th>
					<th className={`${head} w-20 text-right`} scope="col">
						CPU %
					</th>
					<th className={`${head} w-24 text-right`} scope="col">
						Memory (MB)
					</th>
				</tr>
			</thead>
			<tbody>
				{processes.slice(0, PROCESSES_SHOWN).map((process) => (
					<tr key={process.pid}>
						<td className={`${processRow} min-w-0 pr-4`}>
							<Command process={process} />
						</td>
						<td className={`${processRow} text-right tabular-nums`}>{process.cpuPercent.toFixed(1)}</td>
						<td className={`${processRow} text-right tabular-nums`}>{mbText(process.memoryBytes)}</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

/** Top processes, as far as the source and the sandbox let it read them. */
function Processes({ sandbox, source }: { sandbox: Sandbox; source: SandboxesSource }) {
	const running = sandbox.state === "running";
	// An isolate shares its account's runtime, whose processes are the other isolates' too: none are asked for.
	const list = sandbox.kind === "isolate" ? undefined : source.processes;
	// `null`: its host or guest agent can't list them (undefined is no answer yet).
	const read = usePolled(
		running && list !== undefined ? async () => (await list(sandbox.id)) ?? null : undefined,
		`${sandbox.id}/${running}`,
		PROCESSES_POLL_MS,
		(value) => value === null,
	);
	return <ProcessesSection sandbox={sandbox} listed={list !== undefined} read={read} />;
}

/**
 * A read of a sandbox's processes: `null` once its host or guest agent has said it can't list them, `undefined` (in an
 * error) when none has been read yet.
 */
export type ProcessesRead = Read<readonly SandboxProcess[] | null> & { readonly reload: () => void };

/**
 * Top processes as read so far: not running; an isolate's, which aren't listed; a host or guest agent that can't list
 * them (`listed` false: the source has no read); loading; an error; none; or the table.
 */
export function ProcessesSection({
	sandbox,
	listed,
	read,
}: {
	sandbox: Sandbox;
	listed: boolean;
	read: ProcessesRead;
}) {
	const running = sandbox.state === "running";
	const isolate = sandbox.kind === "isolate";
	const lists = listsProcesses(sandbox);
	const unlisted = !listed || (read.status !== "loading" && read.value === null);
	let body: ReactNode;
	if (!running) body = <p className="m-0 text-sm text-muted">It isn't running, so it has no processes.</p>;
	else if (isolate)
		body = (
			<p className="m-0 text-sm text-muted">
				Not listed for an isolate: it shares its runtime with the account's other isolates.
			</p>
		);
	else if (unlisted) body = <p className="m-0 text-sm text-muted">This sandbox's host can't list its processes yet.</p>;
	else if (read.status === "loading") body = <ProcessesShape />;
	else if (read.status === "error" && read.value === undefined)
		body = (
			<Notice
				level="error"
				action={
					<Button size="sm" onClick={read.reload}>
						Try again
					</Button>
				}
			>
				{messageOf(read.error, "Kantel couldn't list its processes.")}
			</Notice>
		);
	else if (read.value !== undefined && read.value !== null && read.value.length === 0)
		body = <p className="m-0 text-sm text-muted">No processes are using any CPU.</p>;
	else body = read.value === undefined || read.value === null ? null : <ProcessTable processes={read.value} />;
	return (
		<section className="flex min-w-0 flex-col gap-2" aria-labelledby={`${sandbox.id}-processes`}>
			<ProcessesHeading
				id={`${sandbox.id}-processes`}
				action={
					running && !unlisted && read.status !== "loading" ? (
						<IconButton
							size="xs"
							variant="ghost"
							label="Read the processes again"
							icon={<ReconnectIcon size="sm" />}
							onClick={read.reload}
						/>
					) : undefined
				}
			/>
			{lists && !unlisted ? <div className={processesRoom}>{body}</div> : body}
		</section>
	);
}

/** What fills the dialog: the four figures, the chart with its legend, and the processes. Mounted only while it's open. */
export function MetricsBody({
	sandbox,
	source,
	range,
}: {
	sandbox: Sandbox;
	source: SandboxesSource;
	range: UsageRange;
}) {
	const load = historyRead(source, sandbox, range);
	// One that isn't running has no more to come.
	const read = usePolled(
		load,
		`${sandbox.id}/${range}`,
		sandbox.state === "running" ? historyPollMs(range) : undefined,
	);
	const [hidden, setHidden] = useState<ReadonlySet<MetricKey>>(new Set());
	const series = read.status === "loading" ? undefined : read.value;
	const to = Math.max(Date.now(), series?.points.at(-1)?.at ?? 0);
	const measured = measuredIn(series);
	const running = sandbox.state === "running";
	const loading = read.status === "loading" && load !== undefined;
	const toggle = (key: MetricKey) =>
		setHidden((current) => {
			const next = new Set(current);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	const empty = series === undefined || series.points.every((point) => point.at < to - RANGES[range].spanMs);
	return (
		<div className={metricsBody}>
			{load === undefined ? (
				<Notice level="info">Kantel doesn't read this sandbox's metrics here.</Notice>
			) : read.status === "error" && read.value === undefined ? (
				<Notice
					level="error"
					action={
						<Button size="sm" onClick={read.reload}>
							Try again
						</Button>
					}
				>
					{messageOf(read.error, "Kantel couldn't read its metrics.")}
				</Notice>
			) : null}
			{loading ? <StatsShape /> : <Stats series={series} running={running} kind={sandbox.kind} />}
			<div className={chartPart}>
				{loading ? (
					<ChartShape />
				) : (
					<>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<Legend measured={measured} hidden={hidden} onToggle={toggle} />
							<span className="text-sm text-muted">% used over {range}</span>
						</div>
						<div className="relative">
							<MetricsChart
								// A reading picked over one range isn't one of the next's.
								key={range}
								series={series}
								range={range}
								to={to}
								hidden={hidden}
								label={`${sandbox.name}'s CPU, memory, disk and IO over ${RANGES[range].words}`}
							/>
							{empty && load !== undefined ? (
								<span className="pointer-events-none absolute inset-0 flex items-center justify-center pb-6 pl-11 text-sm text-muted">
									No readings in {RANGES[range].words}.
								</span>
							) : null}
						</div>
					</>
				)}
			</div>
			<div className={processesPart}>
				<Processes sandbox={sandbox} source={source} />
			</div>
		</div>
	);
}
