// The Hosts page's list: the figures over it, then the hosts in a table, or a row each on a phone, under a heading for
// each pool where the source has pools.

import type { ReactNode } from "react";
import { numberText } from "../../primitives/format.ts";
import { SideScroll } from "../../primitives/side-scroll.tsx";
import { Skeleton } from "../../primitives/spinner.tsx";
import type { Host } from "../compute-model.ts";
import { table, tableFrame } from "../parts.tsx";
import {
	AccountHostsHeading,
	EmptyPool,
	hostsConnected,
	type PoolActions,
	type PoolGroup,
	PoolHeading,
} from "./host-pools.tsx";
import { COLUMNS, cell, HostPhoneRow, HostRow, type HostRowProps } from "./host-row.tsx";

const head = "h-control-md border-b border-border px-2 py-0 label-caps whitespace-nowrap text-muted";

export function HostsSkeleton() {
	return (
		<div className="flex flex-col gap-3 py-2" aria-busy="true">
			{[0, 1, 2].map((row) => (
				<Skeleton key={row} lines={2} />
			))}
		</div>
	);
}

/** Hosts connected and, where some of those are draining, how many take new sandboxes; vCPU in use of the total, sandboxes running, and any out of date, in a line over the table. */
function HostsSummary({ hosts }: { hosts: readonly Host[] }) {
	const { connected, taking } = hostsConnected(hosts);
	const behind = hosts.filter((host) => host.updateAvailable !== undefined && host.updating === undefined).length;
	const vcpus = hosts.reduce((sum, host) => sum + host.vcpus, 0);
	const used = hosts.reduce((sum, host) => sum + host.used.vcpus, 0);
	const sandboxes = hosts.reduce((sum, host) => sum + host.sandboxes, 0);
	const stats = [
		{ value: `${numberText(connected)} of ${numberText(hosts.length)}`, label: "connected" },
		...(taking === connected ? [] : [{ value: numberText(taking), label: "taking new sandboxes" }]),
		{ value: `${numberText(used)} of ${numberText(vcpus)}`, label: "vCPU in use" },
		{ value: numberText(sandboxes), label: sandboxes === 1 ? "sandbox running" : "sandboxes running" },
		...(behind === 0 ? [] : [{ value: numberText(behind), label: "out of date" }]),
	];
	return (
		<dl className="kt-host-summary m-0 flex min-w-0 flex-wrap gap-x-5 gap-y-1 text-sm">
			{stats.map((stat) => (
				<div key={stat.label} className="flex min-w-0 flex-row-reverse items-baseline gap-1.5 whitespace-nowrap">
					<dt className="text-muted">{stat.label}</dt>
					<dd className="m-0 font-medium text-fg tabular-nums">{stat.value}</dd>
				</div>
			))}
		</dl>
	);
}

/** The table of a wide screen: its headings, over a `<tbody>` of hosts or one for each pool. */
function HostsTable({ usage, children }: { usage: boolean; children: ReactNode }) {
	return (
		<div className="kt-table-fit min-w-0">
			<SideScroll className={tableFrame}>
				<table className={table}>
					<thead>
						<tr>
							<th className={head} scope="col">
								Name
							</th>
							<th className={head} scope="col">
								State
							</th>
							<th className={head} scope="col" data-from="page">
								Machine
							</th>
							<th className={head} scope="col">
								{usage ? "CPU" : "CPU (vCPU)"}
							</th>
							<th className={head} scope="col">
								Memory (GB)
							</th>
							<th className={head} scope="col" data-from="page">
								Disk (GB)
							</th>
							<th className={`${head} text-right`} scope="col">
								Sandboxes
							</th>
							<th className={head} scope="col" data-from="wide">
								Agent
							</th>
							<th className={head} scope="col">
								<span className="kt-sr-only">Actions</span>
							</th>
						</tr>
					</thead>
					{children}
				</table>
			</SideScroll>
		</div>
	);
}

const PhoneRows = ({ children }: { children: ReactNode }) => (
	<ul className="kt-host-rows m-0 flex list-none flex-col p-0">{children}</ul>
);

/** Hosts under a heading of their own: a pool's, or accounts' own beside the deployment's pools. */
interface HostSection {
	readonly id: string;
	readonly label: string;
	readonly heading: ReactNode;
	readonly hosts: readonly Host[];
	/** What a section with no hosts says. */
	readonly empty?: ReactNode;
}

/** The hosts, by pool once the pools are read, each pool shown even with no hosts, so it can be renamed. */
export function HostsList({
	hosts,
	pools,
	accountHosts,
	poolActions,
	usage,
	narrow,
	row,
}: {
	hosts: readonly Host[];
	/** Absent: the hosts aren't grouped. */
	pools: readonly PoolGroup[] | undefined;
	/** Accounts' own hosts, listed after the pools. */
	accountHosts: readonly Host[];
	poolActions: (group: PoolGroup) => PoolActions;
	/** The source has live figures. */
	usage: boolean;
	narrow: boolean;
	row: (host: Host) => HostRowProps;
}) {
	const rows = (hosts: readonly Host[]) =>
		hosts.map((host) =>
			narrow ? <HostPhoneRow key={host.id} {...row(host)} /> : <HostRow key={host.id} {...row(host)} />,
		);
	const summary = hosts.length === 0 ? null : <HostsSummary hosts={hosts} />;
	if (pools === undefined)
		return (
			<>
				{summary}
				{narrow ? (
					<PhoneRows>{rows(hosts)}</PhoneRows>
				) : (
					<HostsTable usage={usage}>
						<tbody>{rows(hosts)}</tbody>
					</HostsTable>
				)}
			</>
		);
	const sections: HostSection[] = pools.map((group) => ({
		id: group.pool.id,
		label: `Pool ${group.pool.name}`,
		heading: <PoolHeading group={group} actions={poolActions(group)} />,
		hosts: group.hosts,
		empty: <EmptyPool onAdd={poolActions(group).onAdd} />,
	}));
	if (accountHosts.length > 0)
		sections.push({
			id: "accounts",
			label: "Accounts' own hosts",
			heading: <AccountHostsHeading hosts={accountHosts} />,
			hosts: accountHosts,
		});
	return (
		<>
			{summary}
			{narrow ? (
				<div className="flex min-w-0 flex-col gap-6">
					{sections.map((section) => (
						<section key={section.id} className="kt-pool flex min-w-0 flex-col" aria-label={section.label}>
							<div className="border-b border-border pb-2">{section.heading}</div>
							{section.hosts.length === 0 ? (
								<div className="py-3">{section.empty}</div>
							) : (
								<PhoneRows>{rows(section.hosts)}</PhoneRows>
							)}
						</section>
					))}
				</div>
			) : (
				<HostsTable usage={usage}>
					{sections.map((section, index) => (
						<tbody key={section.id} className="kt-pool">
							<tr>
								{/* A hairline over every pool but the first: the frame drops the line under each tbody's last row. */}
								<th
									className={`${cell} bg-panel text-left font-regular ${index === 0 ? "" : "border-t"}`}
									colSpan={COLUMNS}
									scope="rowgroup"
								>
									{section.heading}
								</th>
							</tr>
							{section.hosts.length === 0 ? (
								<tr>
									<td className={`${cell} pl-8`} colSpan={COLUMNS}>
										{section.empty}
									</td>
								</tr>
							) : (
								rows(section.hosts)
							)}
						</tbody>
					))}
				</HostsTable>
			)}
		</>
	);
}
