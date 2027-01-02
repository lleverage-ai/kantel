// What a row of the sandboxes list says in its columns, each with the rest of it in a tooltip.

import { useEffect, useState } from "react";
import { agoText, compactAge, duration, HOUR, longTime, MINUTE } from "../../primitives/format.ts";
import { useOnScreen } from "../../primitives/on-screen.ts";
import { Tooltip } from "../../primitives/tooltip.tsx";
import {
	environmentNamesText,
	idleLimitText,
	memoryText,
	SANDBOX_KIND_LABELS,
	type Sandbox,
	sandboxSpec,
	showsCpu,
	sizeText,
	stopsInText,
} from "../compute-model.ts";
import { isPlaceholder } from "../live-sandboxes.ts";
import { seriesOf, useLiveUsage } from "../live-usage.ts";
import { preloadMetrics } from "../metrics-dialog.tsx";
import { useStopClock } from "../stop-clock.ts";
import { ROW_USAGE_SPAN_MS, UsageSparkline } from "../usage-sparkline.tsx";
import type { RowCalls } from "./sandbox-row-actions.tsx";

/** Its size, and for an isolate that it is one: a microVM is the usual, so only an isolate says what it is. */
export function machineText(sandbox: Sandbox): string {
	const spec = sandboxSpec(sandbox);
	return sandbox.kind === "isolate" && spec !== undefined
		? `${SANDBOX_KIND_LABELS.isolate}, ${memoryText(Math.round(spec.memoryGb * 1024))}`
		: sizeText(spec);
}

/** When it stops by itself (`stopsInText`), coloured in its last 10 minutes. Its tooltip has the time, and its idle stop. */
export function Countdown({ sandbox, now: listNow, live }: { sandbox: Sandbox; now: number; live: boolean }) {
	const now = useStopClock(sandbox, listNow, live);
	const text = stopsInText(sandbox, now);
	const running = sandbox.state === "running" || sandbox.state === "starting";
	const soon = sandbox.stopsAt !== undefined && running && sandbox.stopsAt - now < 10 * MINUTE;
	const tone =
		text === "–" ? "text-faint" : soon ? "text-status-waiting" : text === "Always on" ? "text-fg" : "text-muted";
	const shown = <span className={`tabular-nums ${tone}`}>{text}</span>;
	if (text === "–" || text === "Always on") return shown;
	return (
		<Tooltip content={<StopsBy sandbox={sandbox} now={now} />}>
			<span className="relative z-1">{shown}</span>
		</Tooltip>
	);
}

// What a tooltip says of a time is a component, written only once the tooltip shows: a browser takes a while to word a
// date, and a long list has three in every row.

/** All that stops it by itself: "Stops at 14:05", "Stops 1h after it starts", and "if unused for 30m" with an idle stop. */
function StopsBy({ sandbox, now }: { sandbox: Sandbox; now: number }) {
	const { stopsAt, autoStopMinutes, idleStopMinutes } = sandbox;
	const unused = idleStopMinutes === undefined ? undefined : `if unused for ${duration(idleStopMinutes * MINUTE)}`;
	const auto =
		stopsAt !== undefined
			? `Stops at ${clockText(stopsAt, now)}`
			: typeof autoStopMinutes === "number"
				? `Stops ${duration(autoStopMinutes * MINUTE)} after it starts`
				: undefined;
	return auto === undefined ? `Stops ${unused}` : unused === undefined ? auto : `${auto}, or sooner ${unused}`;
}

/** "14:05", with the day when it's over 12 hours away. */
function clockText(at: number, now: number): string {
	const date = new Date(at);
	const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
	const day = date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
	return `${time}${at - now > 12 * HOUR ? `, ${day}` : ""}`;
}

const Moment = ({ at }: { at: number }) => longTime(at);

/** " by Alex Kemp", after when it was made; nothing where who made it isn't said. */
const byText = (creator: string | undefined): string =>
	creator === undefined || creator === "" ? "" : ` by ${creator === "You" ? "you" : creator}`;

/** When it was made, and who made it: "3h Alex Kemp"; the date and the whole name in a tooltip. */
export function Created({ sandbox, creator, now }: { sandbox: Sandbox; creator: string | undefined; now: number }) {
	return (
		<Tooltip
			content={
				<>
					<Moment at={sandbox.createdAt} />
					{byText(creator)}
				</>
			}
		>
			<span className="relative z-1 inline-flex items-baseline gap-2">
				<span className="min-w-8 text-muted tabular-nums">{compactAge(sandbox.createdAt, now)}</span>
				{creator === undefined ? null : (
					<span className={`max-w-32 truncate text-sm ${creator === "You" ? "text-fg" : "text-muted"}`}>{creator}</span>
				)}
			</span>
		</Tooltip>
	);
}

/** "sbx_9f2k…7d1q": an ID's start and end, which tell them apart; the whole of it in a tooltip. */
export function shortId(id: string): string {
	const [prefix, rest] = id.includes("_")
		? [id.slice(0, id.indexOf("_") + 1), id.slice(id.indexOf("_") + 1)]
		: ["", id];
	return rest.length <= 10 ? id : `${prefix}${rest.slice(0, 4)}…${rest.slice(-4)}`;
}

/** Its ID, shortened: a click copies the whole of it, and says so in its place. */
export function IdButton({ sandbox }: { sandbox: Sandbox }) {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);
	return (
		<Tooltip content="Copy ID">
			<button
				type="button"
				className="kt-focusable grid cursor-pointer rounded-sm border-0 bg-transparent p-0 text-left font-mono text-code text-muted hover:text-fg"
				aria-label={`Copy ${sandbox.name}'s ID, ${sandbox.id}`}
				onClick={() => void navigator.clipboard?.writeText(sandbox.id).then(() => setCopied(true))}
			>
				{/* Both in one place, so the row doesn't move as the words change. */}
				<span className={`col-start-1 row-start-1 ${copied ? "invisible" : ""}`}>{shortId(sandbox.id)}</span>
				<span className={`col-start-1 row-start-1 ${copied ? "" : "invisible"}`} aria-live="polite">
					{copied ? "Copied" : ""}
				</span>
			</button>
		</Tooltip>
	);
}

/** Its latest snapshot's age, or None; its tooltip has when. */
export function SnapshotCell({ sandbox, now }: { sandbox: Sandbox; now: number }) {
	const { snapshot } = sandbox;
	if (snapshot === undefined) return <span className="text-faint">None</span>;
	if (snapshot.takenAt === undefined) return <span className="text-muted">Saved</span>;
	return (
		<Tooltip content={<Moment at={snapshot.takenAt} />}>
			<span className="relative z-1 text-muted tabular-nums">{compactAge(snapshot.takenAt, now)}</span>
		</Tooltip>
	);
}

/** What a row leaves out, in its name's tooltip: the whole name, its address, ID, making, snapshot and where it runs. */
export function SandboxFacts({
	sandbox,
	creator,
	now,
}: {
	sandbox: Sandbox;
	creator: string | undefined;
	now: number;
}) {
	const { snapshot } = sandbox;
	const facts: readonly (readonly [string, string | undefined, boolean?])[] = [
		["ID", sandbox.id, true],
		["Created", `${agoText(sandbox.createdAt, now)}${byText(creator)}`],
		[
			"Snapshot",
			snapshot === undefined ? "None" : snapshot.takenAt === undefined ? "Saved" : agoText(snapshot.takenAt, now),
		],
		["Environments", environmentNamesText(sandbox.environments)],
		["Host", sandbox.hostName],
	];
	return (
		<span className="flex flex-col gap-1.5">
			<span className="flex flex-col">
				<span className="font-medium">{sandbox.name}</span>
				{sandbox.hostname === "" ? null : <span className="text-muted">{sandbox.hostname}</span>}
			</span>
			<span className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-0.5">
				{facts.map(([name, value, mono]) =>
					value === undefined ? null : (
						<span key={name} className="contents">
							<span className="text-muted">{name}</span>
							<span className={mono === true ? "font-mono text-code" : ""}>{value}</span>
						</span>
					),
				)}
			</span>
		</span>
	);
}

/**
 * Its CPU, RAM, disk and IO over the last 10 minutes as one small chart, read again every few seconds while it runs
 * and the row is in view; a click opens its metrics. Without a live source it's its recent CPU as listed, which doesn't move. One that isn't
 * running, or a row in error, is a faint flat line, still a way into its history.
 */
export function Usage({ sandbox, calls }: { sandbox: Sandbox; calls: RowCalls }) {
	const running = showsCpu(sandbox) && sandbox.state !== "error";
	const [ref, shown] = useOnScreen<HTMLSpanElement>();
	const live = useLiveUsage(running ? calls.source.usageSeries : undefined, sandbox.id, {
		keepMs: ROW_USAGE_SPAN_MS,
		shown,
		accountId: sandbox.accountId,
	});
	if (isPlaceholder(sandbox.id)) return null;
	const { onMetrics } = calls;
	return (
		<span ref={ref} className="inline-flex">
			<UsageSparkline
				name={sandbox.name}
				series={seriesOf(live)}
				fallback={live.status === "off" ? sandbox.usage : []}
				loading={live.status === "loading"}
				running={running}
				{...(onMetrics === undefined ? {} : { onOpen: () => onMetrics(sandbox.id), onIntent: preloadMetrics })}
			/>
		</span>
	);
}
