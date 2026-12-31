// A sandbox's row in the table, on a wide screen.

import { memo, type RefObject, useState } from "react";
import { buttonClass, IconButton } from "../primitives/button.tsx";
import { CopyButton } from "../primitives/controls.tsx";
import { GlobeIcon, TerminalIcon } from "../primitives/icons.tsx";
import { DesktopIcon, PlayIcon } from "../primitives/lucide.tsx";
import { Tooltip } from "../primitives/tooltip.tsx";
import { BaseOutdatedBadge } from "./base-outdated.tsx";
import {
	cliSshCommand,
	costText,
	environmentNamesText,
	type HostingMode,
	type Sandbox,
	sandboxMachineText,
	sandboxScreen,
	stoppedByText,
} from "./compute-model.ts";
import { SandboxStateLabel } from "./parts.tsx";
import { cell, column, type Widths } from "./sandbox-columns.ts";
import { type RowActions, type RowCalls, RowMenu, useRowActions } from "./sandbox-row-actions.tsx";
import { Countdown, Created, machineText, SnapshotCell, Usage } from "./sandbox-row-cells.tsx";
import { Failure, failureOf } from "./sandbox-row-failure.tsx";
import { NameCell } from "./sandbox-row-name.tsx";
import { TickBox } from "./tick-box.tsx";

/** Shown under the pointer or keyboard focus on the row, and always on a touch screen; its room is kept. */
const onHover =
	"opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100 transition-opacity";

/** A line under every row but the list's last, which has the frame's. */
const hairline = "border-b border-border group-last/rows:last:border-b-0";

/** Icons under the pointer or in focus; ⋯ is always there. */
function RowButtons({
	sandbox,
	calls,
	actions,
	onRename,
}: {
	sandbox: Sandbox;
	calls: RowCalls;
	actions: RowActions;
	onRename: () => void;
}) {
	const { can, step, href, busy, act } = actions;
	const windows = can.connect && sandbox.kind === "microvm";
	// Its one screen: the desktop, where it has one (the browser runs on it), or else its browser.
	const screen = sandboxScreen(sandbox);
	return (
		<span className="relative z-1 flex items-center justify-end gap-0.5">
			{windows ? (
				<CopyButton
					text={cliSshCommand(sandbox.id)}
					label={`Copy ${sandbox.name}'s SSH command`}
					copyIcon={<TerminalIcon size="sm" />}
					iconOnly
					size="xs"
					variant="ghost"
					className={onHover}
				/>
			) : null}
			{windows && screen !== undefined && href !== undefined ? (
				<Tooltip content={`Open its ${screen} in a new tab`}>
					<a
						className={`${buttonClass("ghost", "xs", true)} no-underline ${onHover}`}
						href={href(screen)}
						target="_blank"
						rel="noopener"
						aria-label={`${screen === "desktop" ? "Desktop" : "Browser"} of ${sandbox.name}`}
					>
						{screen === "desktop" ? <DesktopIcon size="sm" /> : <GlobeIcon size="sm" />}
					</a>
				</Tooltip>
			) : null}
			{/* One that failed has its button beside what went wrong. */}
			{step.first === "resume" && sandbox.state !== "error" ? (
				<IconButton
					size="xs"
					variant="ghost"
					label={`Resume ${sandbox.name}`}
					icon={<PlayIcon size="sm" />}
					busy={busy === "resume"}
					className={busy === "resume" ? "" : onHover}
					onClick={() => void act("resume")}
				/>
			) : null}
			<RowMenu sandbox={sandbox} calls={calls} actions={actions} onRename={onRename} />
		</span>
	);
}

export const SandboxRow = memo(function SandboxRow({
	sandbox,
	creator,
	hosting,
	now,
	fixedNow,
	ready,
	ticking,
	state: stateWidth,
	created: createdWidth,
	calls,
	ticked,
	onTick,
}: Widths & {
	sandbox: Sandbox;
	/** Who made it, said under when it was made; undefined, the row doesn't say. */
	creator: string | undefined;
	hosting: HostingMode;
	now: number;
	fixedNow: boolean;
	/** It has its chart, menu and buttons: it is near the window. */
	ready: boolean;
	/** Its countdown moves. */
	ticking: boolean;
	calls: RowCalls;
	ticked: boolean;
	onTick: (id: string, on: boolean) => void;
}) {
	const [editing, setEditing] = useState(false);
	const actions = useRowActions(sandbox, calls);
	const { row, shown, busy, pending, step, act, href, onLink } = actions;
	// What went wrong gets a line of its own under the row, across the columns, rather than being cut short in one.
	const failure = failureOf(sandbox);
	const tone = ticked ? "bg-selected" : "hover:bg-hover";
	const envNames = environmentNamesText(sandbox.environments);
	const stoppedBy = stoppedByText(sandbox);
	const state = (
		<span className="relative z-1 inline-flex items-center gap-2">
			<SandboxStateLabel sandbox={shown} />
			<BaseOutdatedBadge base={sandbox.base} now={now} compact />
		</span>
	);
	const line = (
		// A link under the whole row opens the sandbox; the tick box, the name, the ID, the chart and the buttons sit above
		// it, and so do the bits with tooltips.
		<tr
			ref={row as RefObject<HTMLTableRowElement | null>}
			className={`kt-sandbox-row group/row relative flex h-10 ${tone} ${failure === undefined ? hairline : ""}`}
			data-sandbox={sandbox.id}
		>
			<td className={`${cell} ${column.tick}`}>
				{href === undefined ? null : (
					// biome-ignore lint/a11y/useAnchorContent: a pointer's way in only; the name is the link a keyboard and a screen reader use.
					<a className="absolute inset-0" href={href()} tabIndex={-1} aria-hidden="true" onClick={onLink} />
				)}
				<TickBox
					label={`Select ${sandbox.name}`}
					checked={ticked}
					disabled={pending}
					onChange={(on) => onTick(sandbox.id, on)}
				/>
			</td>
			{/* The name takes the room the other columns leave, and truncates, so the row's actions never go off the edge. */}
			<td className={`${cell} ${column.name}`}>
				<NameCell
					sandbox={sandbox}
					creator={creator}
					now={now}
					href={href?.()}
					onLink={onLink}
					editing={editing}
					setEditing={setEditing}
					ready={ready}
					calls={calls}
				/>
			</td>
			<td className={`${cell} ${stateWidth} flex-none`}>
				{stoppedBy === undefined ? state : <Tooltip content={stoppedBy}>{state}</Tooltip>}
			</td>
			<td className={`${cell} ${column.machine}`} data-from="half">
				<Tooltip content={`${sandboxMachineText(sandbox)}${envNames === undefined ? "" : `, using ${envNames}`}`}>
					<span className="relative z-1 tabular-nums">{machineText(sandbox)}</span>
				</Tooltip>
			</td>
			<td className={`${cell} ${createdWidth} flex-none`} data-from="page">
				<Created sandbox={sandbox} creator={creator} now={now} />
			</td>
			<td className={`${cell} ${column.stops}`} data-from="half">
				<Countdown sandbox={sandbox} now={now} live={!fixedNow && ticking} />
			</td>
			<td className={`${cell} ${column.snapshot}`} data-from="wide">
				<SnapshotCell sandbox={sandbox} now={now} />
			</td>
			{hosting === "hosted" ? (
				<td className={`${cell} ${column.cost} tabular-nums`} data-from="page">
					{costText(sandbox.costCents ?? 0)}
				</td>
			) : null}
			<td className={`${cell} ${column.usage}`}>{ready ? <Usage sandbox={sandbox} calls={calls} /> : null}</td>
			<td className={`${cell} ${column.actions}`}>
				{!ready || pending ? null : (
					<RowButtons sandbox={sandbox} calls={calls} actions={actions} onRename={() => setEditing(true)} />
				)}
			</td>
		</tr>
	);
	if (failure === undefined) return line;
	return (
		<>
			{line}
			<tr className={`kt-sandbox-row-failure flex ${hairline} ${ticked ? "bg-selected" : ""}`}>
				<td className={column.tick} />
				<td className="min-w-0 flex-1 px-2.5 pb-2.5" colSpan={hosting === "hosted" ? 9 : 8}>
					<Failure
						sandbox={sandbox}
						text={failure}
						step={step.first}
						act={(what) => void act(what)}
						onLike={calls.onLike}
						busy={busy}
					/>
				</td>
			</tr>
		</>
	);
});
