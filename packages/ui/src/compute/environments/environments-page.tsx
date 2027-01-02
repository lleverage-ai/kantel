// The Environments pages (compute console): what a sandbox gets from each environment it uses, several in order. The
// list shows an account's environments; opening one shows its variables, secret files, repositories and egress rules,
// each with its own add and remove. A variable can be protected: it's bound to the hosts it may be sent to, every sandbox gets its own
// `kph_` placeholder for it, and the host's egress proxy swaps the placeholder for the value only on a request to one
// of those hosts, so the value never enters a sandbox. Every call goes through the `EnvironmentsSource` the host binds.

import { useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { PageHeader } from "../../primitives/form-layout.tsx";
import { agoText, fullTime, numberText } from "../../primitives/format.ts";
import { PlusIcon } from "../../primitives/icons.tsx";
import { useLoad } from "../../primitives/load.ts";
import { EmptyState, Notice } from "../../primitives/surface.tsx";
import type { ComputeAccount, Environment, EnvironmentsSource } from "../compute-model.ts";
import { cellSub, computePage, ReadFailed, TableFrame, TableSkeleton, table, td, tdName, th } from "../parts.tsx";
import { DetailsDialog } from "./environment-dialogs.tsx";
import { NO_PROTECTED_VALUES_TEXT } from "./environment-variables.tsx";

export { EnvironmentPage } from "./environment-page.tsx";

export interface EnvironmentsPageProps {
	readonly source: EnvironmentsSource;
	readonly account: ComputeAccount;
	/** An environment's own page. */
	readonly environmentHref: (environmentId: string) => string;
	/** Goes to a path without reloading: where New environment lands. */
	readonly navigate?: (path: string) => void;
	/** A fixed time, for stories. */
	readonly now?: number;
	/** Open New environment when the page opens, for a story. */
	readonly creating?: boolean;
}

export function EnvironmentsPage({
	source,
	account,
	environmentHref,
	navigate,
	now: fixedNow,
	creating = false,
}: EnvironmentsPageProps) {
	const { state, reload } = useLoad(() => source.list(account.id), [source, account.id]);
	const [newOpen, setNewOpen] = useState(creating);
	const canProtect = source.protectedValues !== false;
	const now = fixedNow ?? Date.now();
	const addButton = (
		<Button variant="primary" icon={<PlusIcon size="sm" />} onClick={() => setNewOpen(true)}>
			New environment
		</Button>
	);
	return (
		<div className={computePage}>
			<PageHeader
				title="Environments"
				lede={
					canProtect
						? "The variables, files and repositories a sandbox starts with."
						: "The variables and repositories a sandbox starts with."
				}
				actions={addButton}
			/>
			{canProtect ? null : <Notice announce={false}>{NO_PROTECTED_VALUES_TEXT}</Notice>}
			{state.status === "error" ? (
				<ReadFailed error={state.error} otherwise="Kantel couldn't read the environments." onRetry={reload} />
			) : state.status === "loading" ? (
				<TableSkeleton rows={2} lines={2} />
			) : state.value.length === 0 ? (
				<EmptyState title="No environments yet" action={addButton}>
					Give sandboxes a GitHub token they can use but never read, a config file or a repository.
				</EmptyState>
			) : (
				<EnvironmentsTable environments={state.value} environmentHref={environmentHref} now={now} />
			)}
			{newOpen ? (
				<DetailsDialog
					title="New environment"
					submitLabel="Create"
					onClose={() => setNewOpen(false)}
					onSave={async (input) => {
						const made = await source.create({ accountId: account.id, ...input });
						if (navigate !== undefined) navigate(environmentHref(made.id));
						else reload();
					}}
				/>
			) : null}
		</div>
	);
}

function EnvironmentsTable({
	environments,
	environmentHref,
	now,
}: {
	environments: readonly Environment[];
	environmentHref: (environmentId: string) => string;
	now: number;
}) {
	return (
		<TableFrame fill>
			<table className={table}>
				<thead>
					<tr>
						<th className={th} scope="col">
							Name
						</th>
						<th className={`${th} text-right`} scope="col">
							Variables
						</th>
						<th className={`${th} text-right`} scope="col" data-from="half">
							Files
						</th>
						<th className={`${th} text-right`} scope="col" data-from="half">
							Repositories
						</th>
						<th className={`${th} text-right`} scope="col" data-from="half">
							Egress rules
						</th>
						<th className={`${th} text-right`} scope="col">
							Sandboxes
						</th>
						<th className={th} scope="col">
							Updated
						</th>
					</tr>
				</thead>
				<tbody>
					{environments.map((env) => {
						const protectedCount = env.variables.filter((variable) => variable.protected).length;
						return (
							<tr key={env.id} data-environment={env.id} className="hover:bg-hover">
								<td className={tdName}>
									<a
										className="block max-w-(--kt-card-width) truncate font-medium text-fg underline decoration-border-strong underline-offset-2"
										href={environmentHref(env.id)}
									>
										{env.name}
									</a>
									{env.description === undefined ? null : (
										<span className={`${cellSub} max-w-(--kt-card-width) truncate`}>{env.description}</span>
									)}
								</td>
								<td className={`${td} text-right`}>
									<span className="tabular-nums">{numberText(env.variables.length)}</span>
									{protectedCount === 0 ? null : (
										<span className={cellSub}>{numberText(protectedCount)} protected</span>
									)}
								</td>
								<td className={`${td} text-right tabular-nums`} data-from="half">
									{numberText(env.files.length)}
								</td>
								<td className={`${td} text-right tabular-nums`} data-from="half">
									{numberText(env.repos.length)}
								</td>
								<td className={`${td} text-right tabular-nums`} data-from="half">
									{numberText(env.grants.length)}
								</td>
								<td className={`${td} text-right tabular-nums`}>{numberText(env.sandboxCount)}</td>
								<td className={td}>
									<span className="text-muted" title={fullTime(env.updatedAt)}>
										{agoText(env.updatedAt, now)}
									</span>
								</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</TableFrame>
	);
}
