// A host on the Hosts page: its row in the table or on a phone, its ⋯, and what opening it shows.

import { useEffect, useState } from "react";
import { compactAge } from "../primitives/format.ts";
import { AlertIcon, ChevronDownIcon, ChevronRightIcon } from "../primitives/icons.tsx";
import {
	DownloadIcon,
	EllipsisIcon,
	MoveHostIcon,
	MoveIcon,
	PauseIcon,
	PlayIcon,
	SettingsIcon,
	TrashIcon,
} from "../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../primitives/menu.tsx";
import { Spinner } from "../primitives/spinner.tsx";
import { StatusLabel } from "../primitives/status.tsx";
import { Notice } from "../primitives/surface.tsx";
import { Tooltip } from "../primitives/tooltip.tsx";
import { HOST_STATE_LABELS, HOST_STATE_STATUS, type Host, type HostsSource, usedShare } from "./compute-model.ts";
import { HostDiskUsage } from "./host-disk.tsx";
import { evacuationRowText, HostEvacuationSection } from "./host-evacuation.tsx";
import { HostMemoryUsage } from "./host-memory.tsx";
import { HostPeers } from "./host-peers.tsx";
import { HostCpu, HostGraphs, HostMemory, useHostUsage } from "./host-usage.tsx";
import { lineOf, ROW_SPAN_MS, seriesOf } from "./live-usage.ts";
import { Sparkline } from "./parts.tsx";

const count = (value: number, one: string, many: string): string =>
	`${value.toLocaleString("en-GB")} ${value === 1 ? one : many}`;

export const number = (value: number): string => value.toLocaleString("en-GB");

/** "112 isolates, 14 microVMs", "1 isolate", "None". */
export function sandboxesText(sandboxes: Host["sandboxes"]): string {
	const parts = [
		...(sandboxes.isolates > 0 ? [count(sandboxes.isolates, "isolate", "isolates")] : []),
		...(sandboxes.microvms > 0 ? [count(sandboxes.microvms, "microVM", "microVMs")] : []),
	];
	return parts.length === 0 ? "None" : parts.join(", ");
}

export const running = (host: Host): number => host.sandboxes.isolates + host.sandboxes.microvms;

export const cell = "border-b border-border px-2 py-2.5 align-middle whitespace-nowrap";
/** An opened row's cell: its graphs under it carry the hairline. */
const cellOpen = "px-2 py-2.5 align-middle whitespace-nowrap";

/** A host's state, how long since an offline one was last seen, and its sandboxes moving off, while they are. */
function HostState({ host, now }: { host: Host; now: number }) {
	const label = (
		<StatusLabel status={HOST_STATE_STATUS[host.state]}>
			{HOST_STATE_LABELS[host.state]}
			{host.state === "offline" ? (
				<span className="text-muted" title={new Date(host.lastSeenAt).toLocaleString("en-GB")}>
					{" "}
					{compactAge(host.lastSeenAt, now)}
				</span>
			) : null}
		</StatusLabel>
	);
	if (host.evacuation?.state !== "running") return label;
	return (
		<span className="flex flex-col items-start gap-1">
			{label}
			<span className="text-sm text-muted">{evacuationRowText(host.evacuation)}</span>
		</span>
	);
}

/** What a host's ⋯ can do with it. */
export interface HostActions {
	readonly onDrain: (on: boolean) => void;
	readonly onRemove: () => void;
	/** Absent: hosts aren't updated from here. */
	readonly onUpdate?: () => void;
	/** Absent: the saved snapshot limit isn't set from here. */
	readonly onLimit?: () => void;
	/** Absent: hosts aren't moved between pools from here. */
	readonly onMove?: () => void;
	/** Absent: sandboxes aren't moved off hosts from here. */
	readonly onEvacuate?: () => void;
}

/** Update when it's out of date, drain or undrain, Move sandboxes off, then Remove: a host's ⋯. */
function HostMenu({
	host,
	actions: { onDrain, onRemove, onUpdate, onLimit, onMove, onEvacuate },
}: {
	host: Host;
	actions: HostActions;
}) {
	const update: MenuEntry[] =
		onUpdate === undefined || host.updateAvailable === undefined || host.updating !== undefined
			? []
			: [
					{
						kind: "item",
						id: "update",
						label: `Update to ${host.updateAvailable}`,
						icon: <DownloadIcon />,
						// It updates over its connection: an offline host is updated once it's back.
						disabled: host.state === "offline" || host.state === "joining",
						onSelect: onUpdate,
					},
				];
	const entries: MenuEntry[] = [
		...update,
		host.state === "draining"
			? { kind: "item", id: "undrain", label: "Undrain", icon: <PlayIcon />, onSelect: () => onDrain(false) }
			: {
					kind: "item",
					id: "drain",
					label: "Drain",
					icon: <PauseIcon />,
					disabled: host.state !== "online",
					onSelect: () => onDrain(true),
				},
		...(onEvacuate === undefined
			? []
			: [
					{
						kind: "item" as const,
						id: "evacuate",
						label: "Move sandboxes off",
						icon: <MoveHostIcon />,
						// Over its connection: a host away moves them once it's back; one moving them already shows it in its row.
						disabled: host.state === "offline" || host.state === "joining" || host.evacuation?.state === "running",
						onSelect: onEvacuate,
					},
				]),
		...(onMove === undefined
			? []
			: [{ kind: "item" as const, id: "move", label: "Move to pool", icon: <MoveIcon />, onSelect: onMove }]),
		...(onLimit === undefined
			? []
			: [
					{
						kind: "item" as const,
						id: "snapshot-limit",
						label: "Saved snapshot limit",
						icon: <SettingsIcon />,
						onSelect: onLimit,
					},
				]),
		{ kind: "separator", id: "sep-remove" },
		{ kind: "item", id: "remove", label: "Remove", icon: <TrashIcon />, danger: true, onSelect: onRemove },
	];
	return <Menu label={`Actions for ${host.name}`} icon={<EllipsisIcon />} entries={entries} align="end" />;
}

/** Used of total, the used figure in the text colour, with a bar under it. */
function Capacity({ used, total, unit }: { used: number; total: number; unit?: string }) {
	const share = usedShare(used, total);
	const tone = share >= 0.9 ? "bg-status-error" : share >= 0.75 ? "bg-status-approval" : "bg-muted";
	return (
		<span className="kt-capacity flex w-24 min-w-0 flex-col gap-1">
			<span className="text-muted tabular-nums">
				<span className="text-fg">{number(used)}</span> of {number(total)}
				{unit === undefined ? null : ` ${unit}`}
			</span>
			<span className="block h-1 w-full overflow-hidden rounded-mark bg-active" aria-hidden="true">
				<span className={`block h-full rounded-mark ${tone}`} style={{ width: `${Math.round(share * 100)}%` }} />
			</span>
		</span>
	);
}

/** Beside a host's state, a mark while its agent updates, couldn't, or is out of date: the versions are in its tooltip. */
function AgentMark({ host }: { host: Host }) {
	if (host.updating !== undefined)
		return (
			<Tooltip content={`Updating its agent from ${host.version} to ${host.updating.version}`}>
				<span className="flex-none text-muted">
					<Spinner size="sm" />
					<span className="kt-sr-only">Updating</span>
				</span>
			</Tooltip>
		);
	if (host.updateFailed !== undefined)
		return (
			<Tooltip content={`Updating its agent to ${host.updateFailed.version} failed. Open the host to see why.`}>
				<span className="flex-none text-status-error">
					<AlertIcon size="sm" />
					<span className="kt-sr-only">Update failed</span>
				</span>
			</Tooltip>
		);
	if (host.updateAvailable === undefined) return null;
	return (
		<Tooltip
			content={`Agent out of date: on ${host.version}, and should run ${host.updateAvailable}. Update it from ⋯.`}
		>
			<span className="flex-none text-status-approval">
				<AlertIcon size="sm" />
				<span className="kt-sr-only">Agent out of date</span>
			</span>
		</Tooltip>
	);
}

/** In an opened host, why its agent's last update failed. */
function UpdateFailure({ host, now }: { host: Host; now: number }) {
	if (host.updateFailed === undefined) return null;
	const { version, reason, at } = host.updateFailed;
	const age = compactAge(at, now);
	return (
		<Notice level="error" announce={false}>
			Updating to {version} failed {age === "now" ? "just now" : `${age} ago`}, so it's still on {host.version}. The
			host said: {reason}
		</Notice>
	);
}

/** In an opened host, that its VMs aren't confined or it hasn't said, what that keeps off it, and where to see why. */
function UnconfinedVms({ host }: { host: Host }) {
	if (host.vmsConfined !== false && host.refusesNewMicrovms !== true) return null;
	return (
		<Notice level="warning" announce={false}>
			{host.vmsConfined === false
				? "VMs on this host aren't confined: their processes share the host agent's own user."
				: "This host hasn't said whether its VMs are confined. Update its host agent so that it does."}
			{host.refusesNewMicrovms === true
				? " New microVMs go only on shared hosts that confine them, so none are placed here. Those already here carry on."
				: null}
			{host.vmsConfined === false ? " Run sudo kantel-host doctor on the machine to see why." : null}
		</Notice>
	);
}

/** In a host's row, what `UnconfinedVms` says once it's opened: that it takes no new microVMs, or that VMs aren't confined. */
function vmsNote(host: Host): string | undefined {
	if (host.refusesNewMicrovms === true) return "No new microVMs";
	return host.vmsConfined === false ? "VMs not confined" : undefined;
}

/** "Ubuntu 24.04 x86_64", when it has no /dev/kvm, that it runs isolates only, and what there is to say of its VMs (`vmsNote`). */
function Machine({ host }: { host: Host }) {
	const note = vmsNote(host);
	return (
		<span className="flex flex-col">
			<span className="text-fg">
				{host.os}{" "}
				<span className="text-muted" data-from="wide">
					{host.arch}
				</span>
			</span>
			{host.kvm ? null : <span className="text-sm text-muted">No KVM, isolates only</span>}
			{note === undefined ? null : <span className="text-sm text-status-approval">{note}</span>}
		</span>
	);
}

/** The columns a host's row has, for its opened graphs' one cell. */
export const COLUMNS = 9;

/** A row's chevron: right when it's closed, down when it's open. */
const Chevron = ({ open }: { open: boolean }) => (
	<span className="flex-none text-faint" aria-hidden="true">
		{open ? <ChevronDownIcon size="sm" /> : <ChevronRightIcon size="sm" />}
	</span>
);

export type HostRowProps = {
	host: Host;
	source: HostsSource;
	now: number;
	/** Each host's name by its ID, to name its mesh peers. */
	names: ReadonlyMap<string, string>;
	actions: HostActions;
	/** Its graphs show at first. */
	opened: boolean;
	/** Moves on each time it should open (Move sandboxes off began on it). */
	openings: number;
	/** Reads its sandboxes' moves off again while they run; off for stories. */
	poll: boolean;
};

/** Whether a host's row is open, and its live figures, which the row has a line of and its graphs the rest. */
function useHostRow({ host, source, opened, openings }: HostRowProps) {
	const [open, setOpen] = useState(opened);
	useEffect(() => {
		if (openings > 0) setOpen(true);
	}, [openings]);
	const live = useHostUsage(source, host);
	return {
		open,
		toggle: () => setOpen(!open),
		live,
		shows: source.usage !== undefined && live.status !== "off",
		graphsId: `host-graphs-${host.id}`,
	};
}

/** What opening a host's row shows: what is wrong with it, its sandboxes moving off, its graphs and what uses it. */
function OpenedHost({
	host,
	source,
	names,
	now,
	actions,
	poll,
	live,
	narrow = false,
}: HostRowProps & { live: ReturnType<typeof useHostUsage>; narrow?: boolean }) {
	return (
		<>
			<UpdateFailure host={host} now={now} />
			<UnconfinedVms host={host} />
			<HostEvacuationSection
				host={host}
				source={source}
				names={names}
				narrow={narrow}
				poll={poll}
				{...(actions.onEvacuate === undefined ? {} : { onStart: actions.onEvacuate })}
			/>
			<HostGraphs host={host} live={live} narrow={narrow} />
			<HostMemoryUsage host={host} narrow={narrow} />
			<HostDiskUsage host={host} now={now} narrow={narrow} />
			<HostPeers host={host} names={names} now={now} narrow={narrow} />
		</>
	);
}

export function HostRow(props: HostRowProps) {
	const { host, source, now, actions } = props;
	const { open, toggle, live, shows, graphsId } = useHostRow(props);
	return (
		<>
			<tr className={`kt-host-row hover:bg-hover ${open ? "bg-hover" : ""}`} data-host={host.id}>
				<td className={`${open ? cellOpen : cell} w-full min-w-44 max-w-0`}>
					<button
						type="button"
						className="kt-focusable -ml-1 flex min-w-0 max-w-full items-start gap-1 rounded-control px-1 text-left"
						aria-expanded={open}
						aria-controls={graphsId}
						onClick={toggle}
					>
						<span className="flex h-5 items-center">
							<Chevron open={open} />
						</span>
						<span className="flex min-w-0 flex-col">
							<span className="block truncate font-medium text-fg">{host.name}</span>
							<HostLabels host={host} />
						</span>
					</button>
				</td>
				<td className={open ? cellOpen : cell}>
					<span className="flex items-center gap-2">
						<HostState host={host} now={now} />
						<AgentMark host={host} />
					</span>
				</td>
				<td className={open ? cellOpen : cell} data-from="page">
					<Machine host={host} />
				</td>
				<td className={open ? cellOpen : cell}>
					{shows ? (
						<HostCpu host={host} live={live} />
					) : (
						// The heading has the unit where every host shows this; among live percentages this one says its own.
						<Capacity
							used={host.used.vcpus}
							total={host.vcpus}
							{...(source.usage === undefined ? {} : { unit: "vCPU" })}
						/>
					)}
				</td>
				<td className={open ? cellOpen : cell}>
					{shows ? (
						<HostMemory host={host} live={live} />
					) : (
						<Capacity used={host.used.memoryGb} total={host.memoryGb} />
					)}
				</td>
				<td className={open ? cellOpen : cell} data-from="page">
					<Capacity used={host.used.diskGb} total={host.diskGb} />
				</td>
				<td className={`${open ? cellOpen : cell} text-right tabular-nums`} title={sandboxesText(host.sandboxes)}>
					{number(running(host))}
				</td>
				<td className={open ? cellOpen : cell} data-from="wide">
					<span className="font-mono text-code text-muted">{host.version}</span>
				</td>
				<td className={`${open ? cellOpen : cell} w-0 text-right`}>
					<HostMenu host={host} actions={actions} />
				</td>
			</tr>
			{open ? (
				<tr className="kt-host-graphs bg-hover" id={graphsId}>
					<td className={`${cell} max-w-0 pt-1 pb-4 pl-8 whitespace-normal!`} colSpan={COLUMNS}>
						<div className="flex min-w-0 flex-col gap-6">
							<OpenedHost {...props} live={live} />
						</div>
					</td>
				</tr>
			) : null}
		</>
	);
}

/** A host's labels, as `key=value`, in order; nothing where it has none. */
function HostLabels({ host }: { host: Host }) {
	const labels = Object.entries(host.labels).sort(([a], [b]) => a.localeCompare(b));
	if (labels.length === 0) return null;
	return (
		<span className="block font-mono text-code wrap-anywhere whitespace-normal text-muted">
			{labels.map(([key, value]) => `${key}=${value}`).join(" ")}
		</span>
	);
}

/**
 * A phone's row: the name with its CPU line and state beside it, then the machine, its vCPU and sandboxes, its labels,
 * and ⋯. Tapping it opens its graphs under it, as its chevron says.
 */
export function HostPhoneRow(props: HostRowProps) {
	const { host, now, actions } = props;
	const { open, toggle, live, shows, graphsId } = useHostRow(props);
	return (
		<li className="kt-host-row flex min-w-0 flex-col gap-3 border-b border-border py-3" data-host={host.id}>
			<div className="flex min-w-0 items-center gap-2">
				<button
					type="button"
					className="kt-focusable flex min-w-0 flex-1 items-start gap-1 rounded-control text-left"
					aria-expanded={open}
					aria-controls={graphsId}
					onClick={toggle}
				>
					<span className="flex h-6 items-center">
						<Chevron open={open} />
					</span>
					<span className="flex min-w-0 flex-1 flex-col gap-1">
						<span className="flex min-w-0 items-center gap-3">
							<span className="min-w-0 flex-1 truncate text-md font-medium text-fg">{host.name}</span>
							{shows ? (
								<Sparkline
									{...lineOf(seriesOf(live), (point) => point.cpu, ROW_SPAN_MS)}
									tone="cpu"
									loading={live.status === "loading"}
									label={`${host.name}'s CPU over the last 2 minutes`}
								/>
							) : null}
							<HostState host={host} now={now} />
						</span>
						<span className="flex min-w-0 flex-wrap gap-x-3 text-sm text-muted">
							<span>
								{host.os}, {host.arch}
							</span>
							<span>
								{number(host.used.vcpus)} of {number(host.vcpus)} vCPU
							</span>
							<span>{count(running(host), "sandbox", "sandboxes")}</span>
							{host.updating !== undefined ? (
								<span>Updating to {host.updating.version}</span>
							) : host.updateFailed !== undefined ? (
								<span className="text-status-error">Update failed</span>
							) : host.updateAvailable === undefined ? null : (
								<span className="text-status-approval">Out of date</span>
							)}
							{vmsNote(host) === undefined ? null : <span className="text-status-approval">{vmsNote(host)}</span>}
						</span>
						<HostLabels host={host} />
					</span>
				</button>
				<HostMenu host={host} actions={actions} />
			</div>
			{open ? (
				<div id={graphsId} className="flex min-w-0 flex-col gap-6">
					<OpenedHost {...props} live={live} narrow />
				</div>
			) : null}
		</li>
	);
}
