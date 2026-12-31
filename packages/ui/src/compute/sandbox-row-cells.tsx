// What a row of the sandboxes list says in its columns, each with the rest of it in a tooltip.

import { useEffect, useState } from "react";
import { useNow } from "../primitives/clock.ts";
import { compactAge, HOUR, MINUTE } from "../primitives/format.ts";
import { useOnScreen } from "../primitives/on-screen.ts";
import { Tooltip } from "../primitives/tooltip.tsx";
import {
	environmentNamesText,
	memoryText,
	SANDBOX_KIND_LABELS,
	type Sandbox,
	sandboxSpec,
	showsCpu,
	sizeText,
	stopsInText,
} from "./compute-model.ts";
import { isPlaceholder } from "./live-sandboxes.ts";
import { seriesOf, useLiveUsage } from "./live-usage.ts";
import { preloadMetrics } from "./metrics-dialog.tsx";
import type { RowCalls } from "./sandbox-row-actions.tsx";
import { ROW_USAGE_SPAN_MS, UsageSparkline } from "./usage-sparkline.tsx";

/** Its size, and for an isolate that it is one: a microVM is the usual, so only an isolate says what it is. */
export function machineText(sandbox: Sandbox): string {
	const spec = sandboxSpec(sandbox);
	return sandbox.kind === "isolate" && spec !== undefined
		? `${SANDBOX_KIND_LABELS.isolate}, ${memoryText(Math.round(spec.memoryGb * 1024))}`
		: sizeText(spec);
}

/**
 * The time left before auto-stop stops it: "4:07" under 10 minutes, ticking each second, "52m" or "6h 10m" above,
 * "Always on", "Now", or a dash when it isn't running.
 */
export function countdownText(box: Pick<Sandbox, "state" | "stopsAt">, now: number): string {
	const text = stopsInText(box, now);
	if (box.stopsAt === undefined || !/^\d/.test(text)) return text;
	const left = box.stopsAt - now;
	if (left >= 10 * MINUTE) return text;
	const seconds = Math.ceil(left / 1000);
	return `${Math.floor(seconds / 60)}:${(seconds % 60).toString().padStart(2, "0")}`;
}

/**
 * The time left to its auto-stop, ticking each second in its last 10 minutes and each 30 seconds before. Its tooltip
 * has the time it stops at.
 */
export function Countdown({ sandbox, now: listNow, live }: { sandbox: Sandbox; now: number; live: boolean }) {
	const left = sandbox.stopsAt === undefined ? undefined : sandbox.stopsAt - Date.now();
	const running = sandbox.state === "running" || sandbox.state === "starting";
	useNow(
		left !== undefined && left < 10 * MINUTE ? 1000 : 30_000,
		live && running && left !== undefined && left > -1000,
	);
	const now = live ? Date.now() : listNow;
	const text = countdownText(sandbox, now);
	const soon = sandbox.stopsAt !== undefined && running && sandbox.stopsAt - now < 10 * MINUTE;
	const tone =
		text === "–" ? "text-faint" : soon ? "text-status-waiting" : text === "Always on" ? "text-fg" : "text-muted";
	const shown = <span className={`tabular-nums ${tone}`}>{text}</span>;
	if (sandbox.stopsAt === undefined || !running) return shown;
	return (
		<Tooltip content={<StopsAt at={sandbox.stopsAt} now={now} />}>
			<span className="relative z-1">{shown}</span>
		</Tooltip>
	);
}

// What a tooltip says of a time is a component, written only once the tooltip shows: a browser takes a while to word a
// date, and a long list has three in every row.

/** "Stops at 14:05", with the day when it's over 12 hours away. */
function StopsAt({ at, now }: { at: number; now: number }) {
	const date = new Date(at);
	const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
	const day = date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
	return `Stops at ${time}${at - now > 12 * HOUR ? `, ${day}` : ""}`;
}

/** A date and time in full: "28 Dec 2026, 09:12". */
const Moment = ({ at }: { at: number }) =>
	new Date(at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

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
	const age = (at: number) => (compactAge(at, now) === "now" ? "just now" : `${compactAge(at, now)} ago`);
	const facts: readonly (readonly [string, string | undefined, boolean?])[] = [
		["ID", sandbox.id, true],
		["Created", `${age(sandbox.createdAt)}${byText(creator)}`],
		["Snapshot", snapshot === undefined ? "None" : snapshot.takenAt === undefined ? "Saved" : age(snapshot.takenAt)],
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
