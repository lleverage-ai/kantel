// A sandbox's metrics dialog, as far as it shows at once: its heading, its range and the shapes of what it holds. What
// fills them (usage-metrics.tsx) loads when someone opens one, so the Sandboxes list doesn't carry it. The shapes stand
// in while that code loads and while its readings do, each the size of what takes its place, so nothing moves.

import { type ReactNode, useEffect, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { SegmentedControl } from "../primitives/controls.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import { TelemetryIcon } from "../primitives/lucide.tsx";
import { skeletonClass } from "../primitives/spinner.tsx";
import { isChunkLoadError, reloadForNewBuild, trackSpeculativeLoad } from "../primitives/stale-build.ts";
import { Notice } from "../primitives/surface.tsx";
import type { Sandbox, SandboxesSource, UsageRange } from "./compute-model.ts";
import { messageOf } from "./parts.tsx";
import { breathe, METRICS, type Metric } from "./usage-sparkline.tsx";

// ---------------------------------------------------------------------------------------------------------------------
// Its parts, and their shapes

/** The four figures' grid, and the rule over each part under it. */
export const statsGrid = "grid grid-cols-4 gap-y-4 max-sm:grid-cols-2";
export const chartPart = "flex min-w-0 flex-col gap-3 border-t border-border pt-5";
export const processesPart = "border-t border-border pt-5";

/** One of the four figures over the chart: its name, its share now and what that is of, with room for two lines of it. */
export function Stat({
	metric,
	value,
	detail,
	missing,
}: {
	metric: Metric;
	value?: ReactNode;
	detail?: ReactNode;
	/** Why there's no figure: "Not measured on this host yet". */
	missing?: string;
}) {
	return (
		<div className="kt-metrics-stat flex min-w-0 flex-col gap-1 border-border pr-4 not-first:border-l not-first:pl-4 last:pr-0 max-sm:nth-3:border-l-0 max-sm:nth-3:pl-0">
			<span className="flex items-center gap-1.5 text-sm text-muted">
				<span
					className={`inline-block size-dot rounded-mark ${missing === undefined ? metric.dot : "bg-status-idle"}`}
					aria-hidden="true"
				/>
				{metric.label}
			</span>
			<span
				className={`text-heading font-strong leading-tight tabular-nums ${missing === undefined ? "text-fg" : "text-faint"}`}
			>
				{value ?? "–"}
			</span>
			<span className="line-clamp-2 min-h-10 text-sm text-muted">{missing ?? detail}</span>
		</div>
	);
}

/** A line of text to come: as tall as the text it's in. */
const line = (width: string) => <span className={`${skeletonClass} ${width}`}>&nbsp;</span>;

export function StatsShape() {
	return (
		<div className={statsGrid} aria-busy="true">
			{METRICS.map((metric) => (
				<Stat key={metric.key} metric={metric} value={line("w-12")} detail={line("w-3/4")} />
			))}
		</div>
	);
}

/** The chart with its legend over it and its times under it. */
export function ChartShape() {
	return (
		<div className="flex flex-col gap-3" aria-busy="true">
			<span className="h-control-xs" />
			<div className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1.5">
				<span className="w-9" />
				<span className={`h-52 rounded-xs bg-sunken ${breathe}`} />
				<span className="col-span-2 h-4" />
			</div>
		</div>
	);
}

/** How many processes the dialog lists; the room for them is kept, so a shorter list doesn't move the dialog. */
export const PROCESSES_SHOWN = 8;
export const processesRoom = "min-h-81";
export const processRow = "h-9 border-b border-border py-0 align-middle whitespace-nowrap";

export function ProcessesShape() {
	return (
		<div className={`${processesRoom} flex flex-col pt-8 text-sm`} aria-busy="true">
			{Array.from({ length: PROCESSES_SHOWN }, (_, row) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: identical placeholder rows.
				<span key={row} className="flex h-9 flex-none items-center border-b border-border">
					{line("w-1/2")}
				</span>
			))}
		</div>
	);
}

/** Top processes' heading, and what reads them again. */
export function ProcessesHeading({ id, action }: { id?: string; action?: ReactNode }) {
	return (
		<div className="flex min-h-control-xs items-center justify-between gap-2">
			<h3 id={id} className="m-0 text-md font-strong text-fg">
				Top processes (by CPU)
			</h3>
			{action}
		</div>
	);
}

/** Whether its processes may be listed: it runs, and shares no runtime with others' (an isolate does). */
export const listsProcesses = (sandbox: Sandbox): boolean => sandbox.state === "running" && sandbox.kind !== "isolate";

export const metricsBody = "flex min-w-0 flex-col gap-6 pt-2 text-fg";

function MetricsShape({ sandbox }: { sandbox: Sandbox }) {
	return (
		<div className={metricsBody}>
			<StatsShape />
			<div className={chartPart}>
				<ChartShape />
			</div>
			<div className={`${processesPart} flex flex-col gap-2`}>
				<ProcessesHeading />
				{listsProcesses(sandbox) ? <ProcessesShape /> : <span className="text-sm">&nbsp;</span>}
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------------------------------------------------
// What fills it

type MetricsBody = typeof import("./usage-metrics.tsx").MetricsBody;
let loaded: MetricsBody | undefined;

const loadBody = async (): Promise<MetricsBody> => {
	loaded = (await import("./usage-metrics.tsx")).MetricsBody;
	return loaded;
};

/** Loads what fills the dialog ahead of a press: on a chart's hover or focus. */
export const preloadMetrics = (): void => {
	if (loaded === undefined) void trackSpeculativeLoad(loadBody()).catch(() => undefined);
};

/**
 * "Metrics of api-server": a sandbox's CPU, memory, disk and IO over the last hour, day or week, as four figures and a
 * chart, and its busiest processes, read again every few seconds while it's open. The range is a choice in its heading.
 */
export function SandboxMetricsDialog({
	sandbox,
	source,
	onClose,
}: {
	sandbox: Sandbox;
	source: SandboxesSource;
	onClose: () => void;
}) {
	const [range, setRange] = useState<UsageRange>("1h");
	const [Body, setBody] = useState<MetricsBody | undefined>(() => loaded);
	const [error, setError] = useState<unknown>();
	const load = () => {
		setError(undefined);
		loadBody().then(
			(body) => setBody(() => body),
			(caught: unknown) => {
				if (isChunkLoadError(caught)) reloadForNewBuild();
				setError(caught);
			},
		);
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: once, as it opens; Try again loads it again.
	useEffect(() => {
		if (Body === undefined) load();
	}, []);
	return (
		<Dialog
			open
			width="wide"
			title={`Metrics of ${sandbox.name}`}
			icon={<TelemetryIcon />}
			toolbar={
				<SegmentedControl
					label="Range"
					options={[
						{ value: "1h", label: "1h" },
						{ value: "24h", label: "24h" },
						{ value: "1w", label: "1w" },
					]}
					value={range}
					onChange={setRange}
				/>
			}
			onClose={onClose}
		>
			{Body !== undefined ? (
				<Body sandbox={sandbox} source={source} range={range} />
			) : error === undefined ? (
				<MetricsShape sandbox={sandbox} />
			) : (
				<Notice
					level="error"
					action={
						<Button size="sm" onClick={load}>
							Try again
						</Button>
					}
				>
					{messageOf(error, "Couldn't open metrics. Try again in a moment.")}
				</Notice>
			)}
		</Dialog>
	);
}
