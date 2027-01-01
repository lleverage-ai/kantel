// A sandbox's egress page (compute console): what left it through its host's egress proxy, newest first, with what
// was allowed, denied and swapped; the protected variables it has, as the placeholders it sees; and its own egress
// grants on top of its environments'. A placeholder sent to a host it isn't bound to shows as a denied request with
// the reason. Values never appear here: the log names a protected variable, never what it holds.

import { useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { SegmentedControl } from "../../primitives/controls.tsx";
import { PageHeader } from "../../primitives/form-layout.tsx";
import { fullTime } from "../../primitives/format.ts";
import { useLoad } from "../../primitives/load.ts";
import { BackIcon } from "../../primitives/lucide.tsx";
import { Skeleton } from "../../primitives/spinner.tsx";
import { Badge } from "../../primitives/status.tsx";
import { Notice } from "../../primitives/surface.tsx";
import { Switch } from "../../primitives/switch.tsx";
import { bytesText, type EgressEntry, type EgressSource, type SandboxEgress } from "../compute-model.ts";
import { useReadAgain } from "../follow.ts";
import { GrantsSection } from "../grants-section.tsx";
import {
	cellMono,
	cellSub,
	computePage,
	messageOf,
	None,
	SectionHeading,
	TableFrame,
	table,
	td,
	th,
} from "../parts.tsx";
import { joinedLog, useNewerEgress } from "../use-egress-log.ts";
import { bindingText } from "./egress-rules.ts";

type LogFilter = "all" | "denied" | "swapped";

const FILTERS: readonly { value: LogFilter; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "denied", label: "Denied" },
	{ value: "swapped", label: "Swapped" },
];

const shown = (entry: EgressEntry, filter: LogFilter): boolean =>
	filter === "all" || (filter === "denied" ? entry.decision === "denied" : entry.swapped.length > 0);

const timeText = (at: number): string =>
	new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

import { type OpenAccount, OtherAccount } from "../other-account.tsx";
export interface EgressPageProps {
	readonly source: EgressSource;
	readonly sandboxId: string;
	/**
	 * The account the console has selected. A sandbox of another account (a link, or Back after switching) is opened
	 * there (`openAccount`).
	 */
	readonly accountId?: string;
	/** Opens another of the viewer's accounts, for a link to something in one. */
	readonly openAccount?: OpenAccount;
	/** The Sandboxes page, for the way back. */
	readonly sandboxesHref: string;
	/** An environment's page, from each of the sandbox's environments. */
	readonly environmentHref?: (environmentId: string) => string;
	readonly navigate?: (path: string) => void;
	/** Show this filter first, for a story. */
	readonly initialFilter?: LogFilter;
	/** Whether it runs: one that doesn't logs nothing new to follow. */
	readonly running?: boolean;
	/** Under the sandbox page's Egress tab: no way back and no heading, which the page has. */
	readonly embedded?: boolean;
}

export function EgressPage({
	source,
	sandboxId,
	accountId,
	openAccount,
	sandboxesHref,
	environmentHref,
	navigate,
	initialFilter = "all",
	running = true,
	embedded = false,
}: EgressPageProps) {
	const [follow, setFollow] = useState(false);
	const [saved, setSaved] = useState<SandboxEgress>();
	const { state, reload, pending } = useLoad(async () => {
		const read = await source.get(sandboxId);
		// Newer than what was saved before it was asked for; anything saved since stands.
		setSaved((now) => (now === saved ? undefined : now));
		return read;
	}, [source, sandboxId]);
	const [filter, setFilter] = useState<LogFilter>(initialFilter);
	const egress = saved ?? (state.status === "ready" ? state.value : undefined);
	const settled = !pending && (state.status !== "ready" || state.stale === undefined);
	useReadAgain(egress?.pending === true, { state, pending, reload });
	const newer = useNewerEgress(egress, follow && running && settled, reload);
	const back = embedded ? null : (
		<a
			className="inline-flex items-center gap-1 text-sm text-muted no-underline hover:text-fg"
			href={sandboxesHref}
			onClick={(event) => {
				if (navigate === undefined) return;
				event.preventDefault();
				navigate(sandboxesHref);
			}}
		>
			<BackIcon />
			Sandboxes
		</a>
	);
	if (egress === undefined) {
		return (
			<div className={computePage}>
				{back}
				{state.status === "error" ? (
					<Notice
						level="error"
						action={
							<Button size="sm" onClick={reload}>
								Try again
							</Button>
						}
					>
						{messageOf(state.error, "Kantel couldn't read the sandbox's egress.")}
					</Notice>
				) : (
					<Skeleton lines={4} />
				)}
			</div>
		);
	}
	if (accountId !== undefined && egress.accountId !== accountId) {
		return (
			<div className={computePage}>
				{back}
				<OtherAccount thing="sandbox" accountId={egress.accountId} openAccount={openAccount} />
			</div>
		);
	}
	const logged: readonly EgressEntry[] = joinedLog<EgressEntry>(newer, egress.entries);
	const entries = logged.filter((entry) => shown(entry, filter));
	const counts: Record<LogFilter, number> = {
		all: logged.length,
		denied: logged.filter((entry) => shown(entry, "denied")).length,
		swapped: logged.filter((entry) => shown(entry, "swapped")).length,
	};
	const envs = egress.environments;
	const envName = (id: string | undefined) => envs.find((env) => env.id === id)?.name;
	// Where the grants it has from its environments come from, for their rows.
	const inheritedFrom = envs.length > 1 ? "its environments" : envs[0]?.name;
	return (
		<div className={computePage}>
			{back}
			{embedded ? null : (
				<PageHeader
					title={`Egress from ${egress.sandboxName}`}
					lede="What it connected to and what was decided. Secret values never appear."
					actions={
						envs.length === 0 ? null : (
							<span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-sm text-muted">
								{envs.length === 1 ? "Environment" : "Environments"}
								{envs.map((env) =>
									environmentHref === undefined ? (
										<Badge key={env.id}>{env.name}</Badge>
									) : (
										<a
											key={env.id}
											className="text-fg underline decoration-border-strong underline-offset-2"
											href={environmentHref(env.id)}
										>
											{env.name}
										</a>
									),
								)}
							</span>
						)
					}
				/>
			)}

			<section className="flex min-w-0 flex-col gap-2" aria-labelledby="egress-log-title">
				<SectionHeading
					id="egress-log-title"
					title="Log"
					actions={
						<>
							<SegmentedControl
								label="Show"
								options={FILTERS.map((option) => ({ ...option, count: counts[option.value] }))}
								value={filter}
								onChange={setFilter}
							/>
							{egress.newer === undefined ? null : (
								<Switch label="Follow" checked={follow} onChange={setFollow} disabled={!running} />
							)}
						</>
					}
				/>
				{entries.length === 0 ? (
					<p className="m-0 text-sm text-muted">
						{logged.length === 0 ? "Nothing has left this sandbox yet." : "Nothing matches."}
					</p>
				) : (
					// Nothing in it takes focus, so the frame does: in a narrow window it scrolls sideways, and the keyboard must
					// reach it.
					<TableFrame className="kt-focusable" role="region" tabIndex={0} aria-label="Egress log table">
						<table className={table}>
							<thead>
								<tr>
									<th className={th} scope="col">
										Time
									</th>
									<th className={th} scope="col">
										Request
									</th>
									<th className={th} scope="col">
										Decision
									</th>
									<th className={th} scope="col">
										Swapped
									</th>
									<th className={`${th} text-right`} scope="col">
										Sent
									</th>
									<th className={`${th} text-right`} scope="col">
										Received
									</th>
								</tr>
							</thead>
							<tbody>
								{entries.map((entry) => (
									<tr key={entry.id} data-egress={entry.id} data-decision={entry.decision}>
										<td className={td}>
											<span className="text-muted tabular-nums" title={fullTime(entry.at)}>
												{timeText(entry.at)}
											</span>
										</td>
										{/* The request takes what the other columns leave, cut short with its whole in the tooltip, so the log
										    is never wider than the page and its last column is never clipped. */}
										<td className={`${td} w-full max-w-0`}>
											<span
												className={`${cellMono} block truncate`}
												title={`${entry.method} ${entry.host}${entry.port === 443 ? "" : `:${entry.port}`}${entry.path ?? ""}`}
											>
												<span className="text-muted">{entry.method} </span>
												<span className="text-fg">
													{entry.host}
													{entry.port === 443 ? "" : `:${entry.port}`}
												</span>
												{entry.path ?? ""}
											</span>
											<span className={cellSub}>
												{entry.method === "CONNECT"
													? "Tunnelled: the proxy didn't look inside"
													: entry.inspected
														? "Inspected HTTPS"
														: "Plain HTTP"}
											</span>
										</td>
										<td className={td}>
											<span className="flex items-center gap-2">
												{entry.decision === "allowed" ? (
													<Badge tone="done">Allowed</Badge>
												) : (
													<Badge tone="error">Denied</Badge>
												)}
												{entry.status === undefined ? null : (
													<span className="text-sm text-muted tabular-nums">{entry.status}</span>
												)}
											</span>
											{entry.reason === undefined ? null : (
												<span className={`${cellSub} max-w-popover whitespace-normal`}>{entry.reason}</span>
											)}
											{entry.rule === undefined ? null : <span className={`${cellSub} font-mono`}>{entry.rule}</span>}
										</td>
										<td className={td}>
											{entry.swapped.length === 0 ? (
												<span className="text-faint">None</span>
											) : (
												<span className="flex flex-wrap gap-1">
													{entry.swapped.map((name) => (
														<Badge key={name} tone="accent">
															{name}
														</Badge>
													))}
												</span>
											)}
										</td>
										<td className={`${td} text-right tabular-nums text-muted`}>
											{entry.bytesUp === 0 ? <None /> : bytesText(entry.bytesUp)}
										</td>
										<td className={`${td} text-right tabular-nums text-muted`}>
											{entry.bytesDown === 0 ? <None /> : bytesText(entry.bytesDown)}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</TableFrame>
				)}
			</section>

			<section className="flex min-w-0 flex-col gap-2" aria-labelledby="egress-protected-title">
				<SectionHeading id="egress-protected-title" title="Protected variables" />
				{egress.protectedVariables.length === 0 ? (
					<p className="m-0 text-sm text-muted">
						{envs.length === 0
							? "This sandbox has no environments."
							: envs.length === 1
								? `${envs[0]?.name} has no protected variables.`
								: "Its environments have no protected variables."}
					</p>
				) : (
					<>
						<p className="m-0 text-sm text-muted">
							What this sandbox sees instead of each value. It works nowhere else.
						</p>
						<TableFrame className="kt-focusable" role="region" tabIndex={0} aria-label="Protected variables table">
							<table className={table}>
								<thead>
									<tr>
										<th className={th} scope="col">
											Variable
										</th>
										<th className={th} scope="col">
											Placeholder
										</th>
										<th className={th} scope="col">
											Swapped in only for
										</th>
									</tr>
								</thead>
								<tbody>
									{egress.protectedVariables.map((variable) => (
										<tr key={variable.name}>
											<td className={td}>
												<span className="font-mono text-code text-fg">{variable.name}</span>
												{/* Of several, the one whose value it takes: the last that has it. */}
												{envs.length > 1 && envName(variable.environmentId) !== undefined ? (
													<span className={cellSub}>From {envName(variable.environmentId)}</span>
												) : null}
											</td>
											<td className={td}>
												<span className={cellMono}>{variable.placeholderPrefix}…</span>
											</td>
											<td className={td}>
												<span className="flex flex-col gap-0.5">
													{variable.bindings.map((binding) => (
														<span key={bindingText(binding)} className={cellMono}>
															{bindingText(binding)}
														</span>
													))}
												</span>
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</TableFrame>
					</>
				)}
			</section>

			<GrantsSection
				id="egress-grants-title"
				title="Grants"
				description="On top of its environments' rules and the account's. Deny wins."
				pending={egress.pending === true}
				grants={egress.grants}
				inherited={egress.environmentGrants}
				{...(inheritedFrom === undefined ? {} : { inheritedFrom })}
				onSave={async (grants) => setSaved(await source.setGrants(egress.sandboxId, grants))}
			/>
		</div>
	);
}
