// One GitHub App on the Runners page: whether it works, each kind of runner with its queue and why that waits, and its
// jobs, with what can be done to each.

import { type ReactNode, useState } from "react";
import { Button, buttonClass, buttonLabelClass } from "../primitives/button.tsx";
import { agoText } from "../primitives/format.ts";
import { PencilIcon, PlusIcon } from "../primitives/icons.tsx";
import { useLoad } from "../primitives/load.ts";
import { EllipsisIcon, TrashIcon } from "../primitives/lucide.tsx";
import { Menu } from "../primitives/menu.tsx";
import { Badge, StatusLabel } from "../primitives/status.tsx";
import { EmptyState, Field, FieldList, Notice } from "../primitives/surface.tsx";
import { memoryText, type Pool } from "./compute-model.ts";
import { ConfirmDialog } from "./confirm-dialog.tsx";
import { creates } from "./one-change.ts";
import { cellSub, messageOf, None, TableFrame, table, td, tdName, th } from "./parts.tsx";
import { GroupDialog, KindDialog } from "./runner-dialogs.tsx";
import {
	jobHref,
	jobState,
	kindChange,
	oldestWait,
	type RunnerJob,
	type RunnerKind,
	type RunnersConnection,
	type RunnersSource,
	recentError,
	runnersText,
	shownJobs,
	waitText,
} from "./runners.ts";

/** Why something waits, under its state: it wraps, so the columns after it stay in view. */
const reason = "wrap-anywhere whitespace-normal sm:w-64";
/** Its cell on a phone (table.css): a line of its own, with the reason on the next. */
const reasonLine = { "data-phone": "line" } as const;

/** A section's name with its actions. */
function Heading({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
	return (
		<div className="flex min-h-control-md min-w-0 items-center justify-between gap-3">
			<h3 className="m-0 flex min-w-0 items-center gap-2 text-md font-strong text-fg">{children}</h3>
			{actions === undefined ? null : <div className="flex flex-none items-center gap-2">{actions}</div>}
		</div>
	);
}

/** One GitHub App: whether it works, its kinds of runner and its jobs. */
export function Connection({
	connection,
	jobs,
	pools,
	source,
	sandboxHref,
	templatesHref,
	now,
	onChanged,
	onSecret,
	initialDialog,
}: {
	connection: RunnersConnection;
	jobs: readonly RunnerJob[];
	pools: readonly Pool[];
	source: RunnersSource;
	sandboxHref: (id: string) => string;
	templatesHref: string;
	now: number;
	onChanged: () => void;
	/** Shows a new webhook secret, once. */
	onSecret: (secret: string) => void;
	initialDialog?: "kind" | "edit" | "secret";
}) {
	const { id, owner, kinds } = connection;
	// Asked of GitHub when the page opens and when something it depends on changes, not with every poll.
	const check = useLoad(() => source.check(id), [source, id, connection.runnerGroupId]);
	const checked = check.state.status === "ready" ? check.state.value : undefined;
	const [editing, setEditing] = useState<RunnerKind | "new" | undefined>(
		initialDialog === "kind" ? "new" : initialDialog === "edit" ? kinds[0] : undefined,
	);
	const [asking, setAsking] = useState<"disconnect" | "group" | "secret" | RunnerKind | undefined>(
		initialDialog === "secret" ? "secret" : undefined,
	);
	const [failure, setFailure] = useState<string>();
	const problems = checked?.problems ?? [];
	const wait = oldestWait(kinds, now);
	const failed = recentError(connection, now);
	const listed = shownJobs(jobs);
	const removing = typeof asking === "object" ? asking : undefined;
	const enable = (enabled: boolean) => {
		setFailure(undefined);
		source.update(id, { enabled }).then(onChanged, (caught: unknown) => {
			setFailure(messageOf(caught, "Kantel couldn't change it. Try again."));
		});
	};
	const add = (
		<Button variant="primary" icon={<PlusIcon size="sm" />} onClick={() => setEditing("new")}>
			Add runner
		</Button>
	);

	return (
		<section className="flex min-w-0 flex-col gap-4" aria-label={owner}>
			<Heading
				actions={
					<>
						{kinds.length === 0 ? null : add}
						<Menu
							label={`Actions for ${owner}`}
							icon={<EllipsisIcon />}
							align="end"
							entries={[
								{
									kind: "item",
									id: "enabled",
									label: connection.enabled ? "Pause" : "Resume",
									onSelect: () => enable(!connection.enabled),
								},
								...(connection.runnerGroupId === undefined
									? []
									: [
											{
												kind: "item" as const,
												id: "group",
												label: "Runner group",
												onSelect: () => setAsking("group"),
											},
										]),
								{ kind: "item", id: "secret", label: "New webhook secret", onSelect: () => setAsking("secret") },
								{ kind: "separator", id: "sep" },
								{
									kind: "item",
									id: "disconnect",
									label: "Disconnect",
									icon: <TrashIcon />,
									danger: true,
									onSelect: () => setAsking("disconnect"),
								},
							]}
						/>
					</>
				}
			>
				<span className="truncate">{owner}</span>
				{connection.enabled ? null : (
					<>
						<Badge>Paused</Badge>
						<Button size="xs" onClick={() => enable(true)}>
							Resume
						</Button>
					</>
				)}
			</Heading>
			{failure === undefined ? null : <Notice level="error">{failure}</Notice>}
			{problems.map((problem) => (
				<Notice
					key={problem}
					level="warning"
					announce={false}
					{...(problem === checked?.secretProblem
						? {
								action: (
									<Button size="xs" onClick={() => setAsking("secret")}>
										New webhook secret
									</Button>
								),
							}
						: {})}
				>
					{problem}
				</Notice>
			))}
			{checked?.installUrl === undefined ? null : (
				<Notice
					level="warning"
					announce={false}
					action={
						<a className={`${buttonClass("primary", "xs")} no-underline`} href={checked.installUrl}>
							<span className={buttonLabelClass}>Install</span>
						</a>
					}
				>
					The App isn't installed on {owner}.
				</Notice>
			)}
			<FieldList>
				<Field label="GitHub">
					{check.state.status === "loading" ? (
						<span className="text-muted">Checking</span>
					) : (
						<span className="flex flex-wrap items-center gap-x-2">
							{check.state.status === "error"
								? messageOf(check.state.error, "Kantel couldn't ask GitHub.")
								: problems.length === 0 && checked?.installUrl === undefined
									? "Connected"
									: "Needs attention"}
							<Button size="xs" busy={check.pending} onClick={check.reload}>
								Check again
							</Button>
						</span>
					)}
				</Field>
				<Field label="Last webhook">
					{connection.lastWebhookAt !== undefined ? (
						agoText(connection.lastWebhookAt, now)
					) : (
						<span className="text-muted">None yet. GitHub sends one when the App is installed and for each job.</span>
					)}
				</Field>
				{failed === undefined ? null : (
					<Field label="Last failure">
						{failed.message} <span className="text-muted">({agoText(failed.at, now)})</span>
					</Field>
				)}
				<Field label="Longest wait">
					{wait === undefined ? (
						<span className="text-muted">No jobs waiting</span>
					) : (
						<StatusLabel status={wait.stuck ? "approval" : "waiting"}>{wait.text}</StatusLabel>
					)}
				</Field>
			</FieldList>
			{kinds.length === 0 ? (
				<EmptyState title="No runners yet" action={add}>
					Add one, then name its label in a job's runs-on.
				</EmptyState>
			) : (
				<TableFrame>
					<table className={table}>
						<thead>
							<tr>
								{["runs-on", "Pool", "Jobs waiting", "Runners"].map((head) => (
									<th key={head} className={th} scope="col">
										{head}
									</th>
								))}
								<th className={th} scope="col">
									<span className="kt-sr-only">Actions</span>
								</th>
							</tr>
						</thead>
						<tbody>
							{kinds.map((kind) => (
								<tr key={kind.label} data-runner={kind.label}>
									<td className={tdName}>
										<span className="block font-mono text-code font-medium wrap-anywhere whitespace-normal text-fg">
											{kind.label}
										</span>
										<span className={`${cellSub} wrap-anywhere whitespace-normal`}>
											{kind.vcpus} vCPU, {memoryText(kind.memoryMb)}, from {kind.template}
										</span>
									</td>
									<td className={td}>
										{pools.find((pool) => pool.id === kind.poolId)?.name ?? <None className="text-faint" />}
									</td>
									<td className={td} {...(kind.waitingFor === undefined ? {} : reasonLine)}>
										{kind.waitingSince === undefined ? (
											<span className="text-muted">None</span>
										) : (
											<span className="tabular-nums">
												{kind.queued}, for {waitText(kind.waitingSince, now)}
											</span>
										)}
										{kind.waitingFor === undefined ? null : (
											<span className={`${cellSub} ${reason}`}>{kind.waitingFor}</span>
										)}
									</td>
									<td className={td}>
										<span className="tabular-nums">{runnersText(kind)}</span>
										<span className={cellSub}>At most {kind.maxRunners}</span>
									</td>
									<td className={`${td} w-0 text-right`}>
										<Menu
											label={`Actions for ${kind.label}`}
											icon={<EllipsisIcon />}
											align="end"
											entries={[
												{
													kind: "item",
													id: "edit",
													label: "Edit",
													icon: <PencilIcon size="sm" />,
													onSelect: () => setEditing(kind),
												},
												{
													kind: "item",
													id: "remove",
													label: "Remove",
													icon: <TrashIcon />,
													danger: true,
													onSelect: () => setAsking(kind),
												},
											]}
										/>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</TableFrame>
			)}
			{listed.length === 0 ? null : (
				<>
					<Heading>Jobs</Heading>
					<Jobs jobs={listed} kinds={kinds} sandboxHref={sandboxHref} now={now} />
				</>
			)}
			{editing === undefined ? null : (
				<KindDialog
					connectionId={id}
					kind={editing === "new" ? undefined : editing}
					taken={kinds.map((kind) => kind.label)}
					pools={pools}
					templates={() => source.templates(connection.accountId)}
					shapes={() => source.shapes(connection.accountId)}
					templatesHref={templatesHref}
					onClose={() => setEditing(undefined)}
					onSave={(label, kind, tried) => {
						if (editing === "new") return source.addKind(id, label, kind).then(onChanged);
						const change = kindChange(editing, kind, tried);
						for (const setting of Object.keys(change)) tried.add(setting);
						return source.changeKind(id, label, change).then(onChanged);
					}}
				/>
			)}
			{asking === "group" ? (
				<GroupDialog
					connection={connection}
					check={checked}
					onClose={() => setAsking(undefined)}
					onSave={(runnerGroupId) => source.update(id, { runnerGroupId }).then(onChanged)}
				/>
			) : null}
			{removing === undefined ? null : (
				<ConfirmDialog
					title="Remove this runner?"
					action="Remove"
					what={`remove the runner ${removing.label}`}
					of={`${id} ${removing.label}`}
					onClose={() => setAsking(undefined)}
					onConfirm={() => source.removeKind(id, removing.label).then(onChanged)}
				>
					<p>
						Jobs that ask for <strong className="wrap-anywhere">{removing.label}</strong> get no more runners. Those
						running finish.
					</p>
				</ConfirmDialog>
			)}
			{asking === "secret" ? (
				<ConfirmDialog
					title="New webhook secret?"
					action="Replace"
					what={`replace the webhook secret of ${owner}`}
					of={id}
					onClose={() => setAsking(undefined)}
					onConfirm={() =>
						creates
							.run(`webhook secret ${id}`, () => source.newSecret(id))
							.then((made) => {
								onSecret(made);
								check.reload();
								onChanged();
							})
					}
				>
					<p>
						Kantel refuses GitHub's webhooks from now until you give the App the new secret on GitHub. Runners carry on
						with the jobs they have.
					</p>
				</ConfirmDialog>
			) : null}
			{asking === "disconnect" ? (
				<ConfirmDialog
					title={`Disconnect ${owner}?`}
					action="Disconnect"
					what={`disconnect ${owner}`}
					of={id}
					onClose={() => setAsking(undefined)}
					onConfirm={() => source.disconnect(id).then(onChanged)}
				>
					<p>
						Its runners are deleted now, with the jobs they are running. The App stays on GitHub until you delete it
						there.
					</p>
				</ConfirmDialog>
			) : null}
		</section>
	);
}

function Jobs({
	jobs,
	kinds,
	sandboxHref,
	now,
}: {
	jobs: readonly RunnerJob[];
	kinds: readonly RunnerKind[];
	sandboxHref: (id: string) => string;
	now: number;
}) {
	return (
		<TableFrame>
			<table className={table}>
				<thead>
					<tr>
						{["Job", "State", "Time", "Sandbox"].map((head) => (
							<th key={head} className={th} scope="col">
								{head}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{jobs.map((job) => {
						const state = jobState(job, kinds, now);
						return (
							<tr key={job.id} data-job={job.id}>
								<td className={tdName}>
									<a
										className="kt-focusable block w-fit wrap-anywhere whitespace-normal text-fg no-underline hover:underline"
										href={jobHref(job)}
										target="_blank"
										rel="noreferrer"
									>
										{job.name}
									</a>
									<span className={`${cellSub} wrap-anywhere whitespace-normal`}>
										{job.repository}, on {job.kind ?? job.labels.join(", ")}
									</span>
								</td>
								<td className={td} {...(state.why === undefined ? {} : reasonLine)}>
									<StatusLabel status={state.status}>{state.text}</StatusLabel>
									{state.why === undefined ? null : <span className={`${cellSub} ${reason}`}>{state.why}</span>}
								</td>
								<td className={`${td} text-muted tabular-nums`}>{state.when}</td>
								<td className={td}>
									{job.sandboxId === undefined ? (
										<None className="text-faint" />
									) : job.state === "completed" ? (
										// Deleted with the job's end, so there is no page to open.
										<span className="font-mono text-code text-muted">{job.sandboxId}</span>
									) : (
										<a className="kt-focusable font-mono text-code text-fg" href={sandboxHref(job.sandboxId)}>
											{job.sandboxId}
										</a>
									)}
								</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</TableFrame>
	);
}
