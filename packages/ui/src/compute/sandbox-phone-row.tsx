// A sandbox's row in the list on a phone.

import { memo, type RefObject } from "react";
import { ChevronRightIcon, ClockIcon } from "../primitives/icons.tsx";
import { BaseOutdatedBadge } from "./base-outdated.tsx";
import { type Sandbox, stopsInText } from "./compute-model.ts";
import { SandboxStateLabel } from "./parts.tsx";
import { type RowCalls, RowMenu, useRowActions } from "./sandbox-row-actions.tsx";
import { machineText, Usage } from "./sandbox-row-cells.tsx";
import { Failure, failureOf } from "./sandbox-row-failure.tsx";
import { TickBox } from "./tick-box.tsx";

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
	calls: RowCalls;
	ticked: boolean;
	onTick: (id: string, on: boolean) => void;
}) {
	const actions = useRowActions(sandbox, calls);
	const { row, shown, busy, pending, href, onLink, step, act } = actions;
	const stops = stopsInText(sandbox, now);
	const failure = failureOf(sandbox);
	const made = creator === "" ? undefined : creator;
	const body = (
		<div className="flex min-w-0 flex-1 flex-col gap-0.5">
			{/* A phone has no tooltip, so the name is whole: a long one takes a line, or two, with the state under it. */}
			<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
				<span className="min-w-0 wrap-anywhere text-md font-medium text-fg">{sandbox.name}</span>
				<SandboxStateLabel sandbox={shown} />
				<BaseOutdatedBadge base={sandbox.base} now={now} compact />
			</div>
			<span className="flex min-w-0 flex-wrap gap-x-3 text-sm text-muted">
				<span className="flex-none">{machineText(sandbox)}</span>
				{stops === "–" ? null : (
					<span className="inline-flex flex-none items-center gap-1 tabular-nums">
						<ClockIcon size="sm" />
						<span className="kt-sr-only">{/^\d/.test(stops) ? "Stops in " : ""}</span>
						{stops}
					</span>
				)}
				{/* On a line of its own where there's no room beside the rest, and whole either way. */}
				{made === undefined ? null : <span className="min-w-0 wrap-anywhere">{made}</span>}
			</span>
		</div>
	);
	const usage = ready ? <Usage sandbox={sandbox} calls={calls} /> : null;
	return (
		<li
			ref={row as RefObject<HTMLLIElement | null>}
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
			{href === undefined ? (
				<div className="flex min-w-0 flex-1 items-center gap-2 py-3">
					{body}
					{usage}
					{pending || !ready ? null : <RowMenu sandbox={sandbox} calls={calls} actions={actions} />}
				</div>
			) : (
				<div className="relative flex min-w-0 flex-1 items-center gap-3">
					{/* The link is the whole line under the chart, so a tap on the chevron opens it too. */}
					<a
						className="kt-focusable flex min-w-0 flex-1 items-center gap-2 py-3 text-inherit no-underline after:absolute after:inset-0"
						href={href()}
						onClick={onLink}
					>
						{body}
					</a>
					{usage === null ? null : <span className="relative inline-flex flex-none">{usage}</span>}
					<ChevronRightIcon size="sm" className="flex-none text-faint" />
				</div>
			)}
			{failure === undefined ? null : (
				<Failure
					sandbox={sandbox}
					text={failure}
					step={step.first}
					act={(what) => void act(what)}
					onLike={calls.onLike}
					busy={busy}
					className="basis-full flex-wrap pb-3 pl-6.5"
				/>
			)}
		</li>
	);
});
