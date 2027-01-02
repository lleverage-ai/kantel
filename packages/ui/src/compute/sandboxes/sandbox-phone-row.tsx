// A sandbox's row in the list on a phone.

import { memo, type RefObject } from "react";
import { ChevronRightIcon, ClockIcon } from "../../primitives/icons.tsx";
import { idleLimitText, type Sandbox, stopsInText } from "../compute-model.ts";
import { SandboxStateLabel } from "../parts.tsx";
import { useStopClock } from "../stop-clock.ts";
import { BaseOutdatedBadge } from "../templates/base-outdated.tsx";
import { TickBox } from "../tick-box.tsx";
import { type RowCalls, useRowActions } from "./sandbox-row-actions.tsx";
import { machineText, Usage } from "./sandbox-row-cells.tsx";
import { Failure, failureOf } from "./sandbox-row-failure.tsx";

/**
 * A phone's row, a link to the sandbox's page: the name with its state beside it, the machine, who made it and when it
 * stops on a line under it, then its usage chart and a chevron. A failed one says why instead, whole, with Resume or Recover. The
 * page has the other actions. The tick box and the usage chart (a button that opens its metrics) are beside the link,
 * not in it.
 */
export const SandboxPhoneRow = memo(function SandboxPhoneRow({
	sandbox,
	creator,
	now,
	ready,
	ticking,
	calls,
	ticked,
	onTick,
}: {
	sandbox: Sandbox;
	/** Who made it, said with the machine; undefined, the row doesn't say. */
	creator: string | undefined;
	now: number;
	/** It has its chart: it is near the window. */
	ready: boolean;
	/** Its countdown moves. */
	ticking: boolean;
	calls: RowCalls;
	ticked: boolean;
	onTick: (id: string, on: boolean) => void;
}) {
	const { place, shown, busy, pending, href, onLink, step, act } = useRowActions(sandbox, calls);
	const stops = stopsInText(sandbox, useStopClock(sandbox, now, ticking));
	const idle = idleLimitText(sandbox);
	const failure = failureOf(sandbox);
	const made = creator === "" ? undefined : creator;
	const name = "min-w-0 wrap-anywhere text-md font-medium text-fg";
	const body = (
		<div className="flex min-w-0 flex-1 flex-col gap-0.5 py-3">
			{/* A phone has no tooltip, so the name is whole: a long one takes a line, or two, with the state under it. */}
			<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
				{href === undefined ? (
					<span className={name}>{sandbox.name}</span>
				) : (
					// The link covers the whole line, chevron and all, so a tap anywhere on it opens the sandbox; what has a tap of
					// its own sits above it.
					<a
						className={`kt-focusable no-underline after:absolute after:inset-0 ${name}`}
						href={href()}
						onClick={onLink}
					>
						{sandbox.name}
					</a>
				)}
				<SandboxStateLabel sandbox={shown} />
				<BaseOutdatedBadge base={sandbox.base} now={now} compact />
			</div>
			<span className="flex min-w-0 flex-wrap gap-x-3 text-sm text-muted">
				<span className="flex-none">{machineText(sandbox)}</span>
				{stops === "–" ? null : (
					<span className="inline-flex flex-none items-center gap-1 tabular-nums">
						<ClockIcon size="sm" />
						<span className="kt-sr-only">
							{!/^\d/.test(stops) ? "" : sandbox.stopsAt === undefined ? "Stops after " : "Stops in "}
						</span>
						{/* A phone has no tooltip to name its idle stop in beside its auto-stop. */}
						{idle === undefined || stops === idle ? stops : `${stops} or ${idle}`}
					</span>
				)}
				{/* On a line of its own where there's no room beside the rest, and whole either way. */}
				{made === undefined ? null : <span className="min-w-0 wrap-anywhere">{made}</span>}
			</span>
		</div>
	);
	return (
		<li
			ref={place as RefObject<HTMLLIElement | null>}
			className={`kt-sandbox-row flex min-w-0 flex-wrap items-center gap-x-3 border-b border-border ${ticked ? "bg-selected" : ""}`}
			data-sandbox={sandbox.id}
		>
			<TickBox
				touch
				label={`Select ${sandbox.name}`}
				checked={ticked}
				disabled={pending}
				onChange={(on) => onTick(sandbox.id, on)}
			/>
			<div className="relative flex min-w-0 flex-1 items-center gap-3">
				{body}
				{ready ? (
					<span className="relative inline-flex flex-none">
						<Usage sandbox={sandbox} calls={calls} />
					</span>
				) : null}
				{href === undefined ? null : <ChevronRightIcon size="sm" className="flex-none text-faint" />}
			</div>
			{failure === undefined ? null : (
				<Failure
					sandbox={sandbox}
					text={failure}
					step={step.first}
					act={(what) => void act(what)}
					calls={calls}
					busy={busy}
					className="basis-full flex-wrap pb-3 pl-6.5"
				/>
			)}
		</li>
	);
});
