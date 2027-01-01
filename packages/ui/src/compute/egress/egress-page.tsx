// A sandbox's egress page (compute console): what left it through its host's egress proxy, in the log the account's
// Egress page shows (egress-log.tsx), read for this sandbox alone; the protected variables it has, as the placeholders
// it sees; and its own egress grants on top of its environments'. A denied request opens to say why: a host no rule
// allows is offered as a grant here. Values never appear: the log names a protected variable, never what it holds.

import { useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { PageHeader } from "../../primitives/form-layout.tsx";
import { useLoad } from "../../primitives/load.ts";
import { BackIcon } from "../../primitives/lucide.tsx";
import { Skeleton } from "../../primitives/spinner.tsx";
import { Badge } from "../../primitives/status.tsx";
import { Notice } from "../../primitives/surface.tsx";
import type { EgressSource, SandboxEgress } from "../compute-model.ts";
import { useReadAgain } from "../follow.ts";
import { GrantsSection } from "../grants-section.tsx";
import { type OpenAccount, OtherAccount } from "../other-account.tsx";
import { cellMono, cellSub, computePage, messageOf, SectionHeading, TableFrame, table, td, th } from "../parts.tsx";
import { AccountLog } from "./account-egress-log.tsx";
import { ALL_EGRESS, type EgressLogFilter } from "./egress-filters.ts";
import type { ProtectedVariableRow } from "./egress-overview.ts";
import { bindingText } from "./egress-rules.ts";
import { changeGrants } from "./grants-write.ts";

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
	/** An environment's page, from each of the sandbox's environments and where a denial is fixed there. */
	readonly environmentHref?: (environmentId: string) => string;
	readonly navigate?: (path: string) => void;
	/** Show this filter first, for a story. */
	readonly initialFilter?: EgressLogFilter;
	/** Whether it runs: one that doesn't logs nothing new to follow. */
	readonly running?: boolean;
	/**
	 * Under the sandbox page's Egress tab: no way back and no heading, which the page has. `accountId` is then the
	 * sandbox's, so its log is read at once.
	 */
	readonly embedded?: boolean;
	/** A phone: the log as two-line rows. */
	readonly narrow?: boolean;
	/** A fixed time, for stories. */
	readonly now?: number;
}

/** Its protected variables with the environment each takes its value from, which is where one is bound to more hosts. */
const variablesOf = ({ environments, protectedVariables }: SandboxEgress): ProtectedVariableRow[] =>
	protectedVariables.flatMap(({ name, bindings, environmentId }) => {
		// An older Kantel doesn't say which: of one, there's no doubt.
		const environment =
			environmentId === undefined && environments.length === 1
				? environments[0]
				: environments.find((env) => env.id === environmentId);
		return environment === undefined ? [] : [{ name, bindings, environment }];
	});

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
	narrow = false,
	now,
}: EgressPageProps) {
	const [follow, setFollow] = useState(false);
	const [saved, setSaved] = useState<SandboxEgress>();
	const { state, reload, pending } = useLoad(async () => {
		const read = await source.get(sandboxId);
		// Newer than what was saved before it was asked for; anything saved since stands.
		setSaved((now) => (now === saved ? undefined : now));
		return read;
	}, [source, sandboxId]);
	const [filters, setFilters] = useState({ ...ALL_EGRESS, show: initialFilter });
	/** The host of a denied request that Add grant is open to allow. */
	const [allowing, setAllowing] = useState<string>();
	const egress = saved ?? (state.status === "ready" ? state.value : undefined);
	useReadAgain(egress?.pending === true, { state, pending, reload });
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
	if (accountId !== undefined && egress !== undefined && egress.accountId !== accountId) {
		return (
			<div className={computePage}>
				{back}
				<OtherAccount thing="sandbox" accountId={egress.accountId} openAccount={openAccount} />
			</div>
		);
	}
	const log = (ofAccount: string) => (
		// Keyed, as it is on the page before the rest is read: it is the same log, with what was opened in it, after.
		<section key={sandboxId} className="flex min-w-0 flex-col gap-2" aria-labelledby="egress-log-title">
			<SectionHeading id="egress-log-title" title="Log" />
			<AccountLog
				source={source}
				accountId={ofAccount}
				sandboxes={
					egress === undefined
						? undefined
						: [{ id: egress.sandboxId, name: egress.sandboxName, environments: egress.environments }]
				}
				sandboxColumn={false}
				variables={egress === undefined ? [] : variablesOf(egress)}
				filters={{ ...filters, sandbox: sandboxId }}
				onFilters={setFilters}
				follow={follow && running}
				onFollow={running ? setFollow : undefined}
				now={now}
				narrow={narrow}
				environmentHref={environmentHref}
				// It is added to the sandbox's own grants, once those are here.
				onAllow={egress === undefined ? undefined : (entry) => setAllowing(entry.host)}
			/>
		</section>
	);
	if (egress === undefined) {
		return (
			<div className={computePage}>
				{back}
				{embedded && accountId !== undefined ? log(accountId) : null}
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

			{log(egress.accountId)}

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
				{...(allowing === undefined ? {} : { allowing })}
				onAllowed={() => setAllowing(undefined)}
				onSave={async (next) =>
					setSaved(
						await changeGrants(
							egress.grants,
							next,
							async () => {
								const newest = await source.get(egress.sandboxId);
								setSaved(newest);
								return newest;
							},
							(grants, expected) => source.setGrants(egress.sandboxId, grants, expected),
						),
					)
				}
			/>
		</div>
	);
}
