// The Runners page (compute console, experimental): GitHub Actions jobs on the account's hosts. With no GitHub connected
// it offers to: GitHub makes the App from Kantel's form and sends the browser back, so no key or secret is copied. With
// one, it shows whether it works (its last webhook, and what GitHub says is wrong), each kind of runner with its queue
// and why that waits, and the jobs. Every call goes through the `RunnersSource` the host binds.

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Button, buttonClass, buttonLabelClass } from "../primitives/button.tsx";
import { FileField, SegmentedControl, SelectField, TextField } from "../primitives/controls.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import { FormGrid } from "../primitives/form-layout.tsx";
import { compactAge } from "../primitives/format.ts";
import { PencilIcon, PlusIcon } from "../primitives/icons.tsx";
import { gotNoAnswer, useLoad } from "../primitives/load.ts";
import { EllipsisIcon, TrashIcon } from "../primitives/lucide.tsx";
import { Menu } from "../primitives/menu.tsx";
import { CommandBlock, OneTimeSecret } from "../primitives/one-time-secret.tsx";
import { Skeleton } from "../primitives/spinner.tsx";
import { Badge, StatusLabel } from "../primitives/status.tsx";
import { EmptyState, Field, FieldList, Notice } from "../primitives/surface.tsx";
import {
	type ComputeAccount,
	DEFAULT_SANDBOX_SHAPES,
	memoryText,
	type Pool,
	type SandboxShapes,
} from "./compute-model.ts";
import { followRunners, type RunnersReads } from "./live-runners.ts";
import { cellSub, computePage, messageOf, None, TableFrame, table, tableFrame, td, tdName, th } from "./parts.tsx";
import {
	type GithubReturn,
	jobState,
	kindChange,
	kindMemoryError,
	kindTemplate,
	oldestWait,
	RUNNER_LABEL_PATTERN,
	type RunnerJob,
	type RunnerKind,
	type RunnerKindInput,
	type RunnersCheck,
	type RunnersConnection,
	type RunnersSource,
	recentError,
	runnersText,
	shownJobs,
	waitText,
} from "./runners.ts";
import { SettingsPageHeader } from "./settings-nav.tsx";
import { DOCS_HREF } from "./user-menu.tsx";

export interface RunnersPageProps {
	readonly source: RunnersSource;
	readonly account: ComputeAccount;
	readonly sandboxHref: (id: string) => string;
	readonly templatesHref: string;
	/** What GitHub sent the browser back with, once it had made the App: the page connects it. */
	readonly back?: GithubReturn;
	/** The App is connected, in the account it was begun in, or couldn't be: the host forgets `back`. */
	readonly onBackDone?: (accountId?: string) => void;
	/** A phone, inside Settings. */
	readonly narrow?: boolean;
	/** A fixed time, for stories, which also stops the page reading again by itself. */
	readonly now?: number;
	/** The dialog open when the page opens, for stories. */
	readonly initialDialog?: "connect" | "by-hand" | "kind" | "edit" | "secret";
}

const isStarting = ({ kinds }: RunnersConnection) => kinds.some((kind) => kind.starting > 0);

/** What the page reads together, so a queue and its jobs agree. */
interface Read {
	readonly connections: readonly RunnersConnection[];
	readonly jobs: ReadonlyMap<string, readonly RunnerJob[]>;
}

/**
 * The page's read, and again as `followRunners` has it while it can be seen. A failed one keeps what the last had, beside
 * its error.
 */
function useRunners(source: RunnersSource, accountId: string, live: boolean) {
	const { state, reload, pending } = useLoad(async (): Promise<Read> => {
		const connections = await source.list(accountId);
		const jobs = await Promise.all(
			connections.map(
				async (connection) => [connection.id, connection.jobs ?? (await source.jobs(connection.id))] as const,
			),
		);
		return { connections, jobs: new Map(jobs) };
	}, [source, accountId]);
	const last = useRef<Read>(undefined);
	if (state.status === "ready") last.current = state.value;
	const reads = useRef<RunnersReads>(undefined);
	useEffect(() => {
		if (!live) return;
		const following = followRunners(source, accountId, () => {
			if (!document.hidden) reload();
		});
		reads.current = following;
		// Hidden when the time came: as soon as it is looked at again.
		document.addEventListener("visibilitychange", following.seen);
		return () => {
			following.stop();
			document.removeEventListener("visibilitychange", following.seen);
		};
	}, [live, source, accountId, reload]);
	useEffect(() => {
		if (pending) reads.current?.began();
		else reads.current?.ended(last.current?.connections.some(isStarting) === true);
	}, [pending]);
	return { read: last.current, error: state.status === "error" ? state.error : undefined, reload };
}

export function RunnersPage({
	source,
	account,
	sandboxHref,
	templatesHref,
	back,
	onBackDone,
	narrow = false,
	now: fixedNow,
	initialDialog,
}: RunnersPageProps) {
	const { read, error, reload } = useRunners(source, account.id, fixedNow === undefined);
	const pools = useLoad(() => source.pools(account.id), [source, account.id]).state;
	const now = fixedNow ?? Date.now();
	const [connecting, setConnecting] = useState<"connect" | "by-hand" | undefined>(
		initialDialog === "connect" || initialDialog === "by-hand" ? initialDialog : undefined,
	);
	const [secret, setSecret] = useState<{ readonly secret: string; readonly webhookUrl: string }>();
	const [failure, setFailure] = useState<string>();

	// GitHub's code works once, so it is traded once, whatever renders the page again.
	const traded = useRef<GithubReturn>(undefined);
	const trade = (back: GithubReturn) => {
		traded.current = back;
		setFailure(undefined);
		source.finishApp(back).then(
			(made) => {
				onBackDone?.(made.accountId);
				reload();
			},
			(caught: unknown) => {
				const said = messageOf(caught, "Kantel couldn't connect the GitHub App.");
				// It may be connected, or yet to be: the same code finds out.
				if (gotNoAnswer(caught)) return setFailure(`Kantel didn't say whether the GitHub App is connected: ${said}`);
				onBackDone?.();
				setFailure(said);
			},
		);
	};
	useEffect(() => {
		if (back !== undefined && traded.current !== back) trade(back);
	});

	const connect = (variant: "primary" | "secondary") => (
		<Button variant={variant} onClick={() => setConnecting("connect")}>
			Connect GitHub
		</Button>
	);

	return (
		<div className={computePage}>
			<SettingsPageHeader
				title="Runners"
				narrow={narrow}
				{...(read === undefined || read.connections.length === 0 ? {} : { actions: connect("secondary") })}
			/>
			{secret === undefined ? null : (
				<OneTimeSecret
					title="Give the App these on GitHub, under Webhook"
					secret={secret.secret}
					secretLabel="Webhook secret"
					copyLabel="Copy secret"
					warning="Kantel shows the secret only once. If it's lost, make another with New webhook secret in the connection's menu."
					acknowledgeLabel="Done"
					onAcknowledge={() => setSecret(undefined)}
				>
					<CommandBlock label="Webhook URL" command={secret.webhookUrl} copyLabel="Copy URL" />
				</OneTimeSecret>
			)}
			{failure === undefined ? null : (
				<Notice
					level="error"
					action={
						back === undefined ? (
							<Button size="xs" variant="ghost" onClick={() => setFailure(undefined)}>
								Dismiss
							</Button>
						) : (
							<Button size="sm" onClick={() => trade(back)}>
								Try again
							</Button>
						)
					}
				>
					{failure}
				</Notice>
			)}
			{error === undefined ? null : (
				<Notice
					level="error"
					action={
						<Button size="sm" onClick={reload}>
							Try again
						</Button>
					}
				>
					{messageOf(error, "Kantel couldn't read the runners.")}
				</Notice>
			)}
			{back !== undefined && failure === undefined ? (
				<Notice>Connecting the App GitHub made.</Notice>
			) : read === undefined ? (
				error === undefined ? (
					<div className={tableFrame} aria-busy="true">
						<div className="p-4">
							<Skeleton lines={4} />
						</div>
					</div>
				) : null
			) : read.connections.length === 0 ? (
				<EmptyState title="Run GitHub Actions on your hosts" action={connect("primary")}>
					Each job gets a clean microVM of its own, deleted when the job ends.
				</EmptyState>
			) : (
				read.connections.map((connection, index) => (
					<Connection
						key={connection.id}
						connection={connection}
						jobs={read.jobs.get(connection.id) ?? []}
						pools={pools.status === "ready" ? pools.value : []}
						source={source}
						sandboxHref={sandboxHref}
						templatesHref={templatesHref}
						now={now}
						onChanged={reload}
						onSecret={(made) => setSecret({ secret: made, webhookUrl: connection.webhookUrl })}
						{...(index === 0 && (initialDialog === "kind" || initialDialog === "edit" || initialDialog === "secret")
							? { initialDialog }
							: {})}
					/>
				))
			)}
			{connecting === undefined ? null : (
				<ConnectDialog
					byHand={connecting === "by-hand"}
					onByHand={(byHand) => setConnecting(byHand ? "by-hand" : "connect")}
					onClose={() => setConnecting(undefined)}
					onMake={(owner) => source.makeApp({ accountId: account.id, ...(owner === undefined ? {} : { owner }) })}
					onConnect={async (app) => {
						const made = await source.connect({ accountId: account.id, ...app });
						setSecret({ secret: made.webhookSecret, webhookUrl: made.connection.webhookUrl });
						setConnecting(undefined);
						reload();
					}}
				/>
			)}
		</div>
	);
}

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
function Connection({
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
	const changed = useCallback(() => {
		setEditing(undefined);
		setAsking(undefined);
		onChanged();
	}, [onChanged]);
	const problems = checked?.problems ?? [];
	const wait = oldestWait(kinds, now);
	const failed = recentError(connection, now);
	const listed = shownJobs(jobs);
	const removing = typeof asking === "object" ? asking : undefined;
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
									onSelect: () => {
										setFailure(undefined);
										source.update(id, { enabled: !connection.enabled }).then(changed, (caught: unknown) => {
											setFailure(messageOf(caught, "Kantel couldn't change it. Try again."));
										});
									},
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
				{connection.enabled ? null : <Badge>Paused</Badge>}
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
					kind={editing === "new" ? undefined : editing}
					taken={kinds.map((kind) => kind.label)}
					pools={pools}
					templates={() => source.templates(connection.accountId)}
					shapes={() => source.shapes(connection.accountId)}
					templatesHref={templatesHref}
					onClose={() => setEditing(undefined)}
					onSave={(label, kind, tried) => {
						if (editing === "new") return source.addKind(id, label, kind).then(changed);
						const change = kindChange(editing, kind, tried);
						for (const setting of Object.keys(change)) tried.add(setting);
						return source.changeKind(id, label, change).then(changed);
					}}
				/>
			)}
			{asking === "group" ? (
				<GroupDialog
					connection={connection}
					check={checked}
					onClose={() => setAsking(undefined)}
					onSave={(runnerGroupId) => source.update(id, { runnerGroupId }).then(changed)}
				/>
			) : null}
			{removing === undefined ? null : (
				<AskDialog
					title="Remove this runner?"
					action="Remove"
					onClose={() => setAsking(undefined)}
					onDo={() => source.removeKind(id, removing.label).then(changed)}
				>
					Jobs that ask for <strong className="wrap-anywhere">{removing.label}</strong> get no more runners. Those
					running finish.
				</AskDialog>
			)}
			{asking === "secret" ? (
				<AskDialog
					title="New webhook secret?"
					action="Replace"
					onClose={() => setAsking(undefined)}
					onDo={() =>
						source.newSecret(id).then((made) => {
							onSecret(made);
							check.reload();
							changed();
						})
					}
				>
					Kantel refuses GitHub's webhooks from now until you give the App the new secret on GitHub. Runners carry on
					with the jobs they have.
				</AskDialog>
			) : null}
			{asking === "disconnect" ? (
				<AskDialog
					title={`Disconnect ${owner}?`}
					action="Disconnect"
					onClose={() => setAsking(undefined)}
					onDo={() => source.disconnect(id).then(changed)}
				>
					Its runners are deleted now, with the jobs they are running. The App stays on GitHub until you delete it
					there.
				</AskDialog>
			) : null}
		</section>
	);
}

/** "2m ago", "just now". */
function agoText(at: number, now: number): string {
	const age = compactAge(at, now);
	return age === "now" ? "Just now" : `${age} ago`;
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
									<span className="block wrap-anywhere whitespace-normal text-fg">{job.name}</span>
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

/** Runs a dialog's action: busy while it does, and its refusal in words. */
function useAction(fallback: string) {
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const run = (work: () => Promise<unknown>) => {
		if (busy) return;
		setBusy(true);
		setFailure(undefined);
		work().then(
			() => setBusy(false),
			(caught: unknown) => {
				setBusy(false);
				setFailure(messageOf(caught, fallback));
			},
		);
	};
	return { busy, run, error: failure === undefined ? null : <p className="kt-dialog-error">{failure}</p> };
}

const fields = "flex w-(--kt-card-width) max-w-full flex-col gap-4 pt-2";

/** Connect GitHub: whose App, then GitHub makes it; or one made by hand. */
function ConnectDialog({
	byHand,
	onByHand,
	onClose,
	onMake,
	onConnect,
}: {
	byHand: boolean;
	onByHand: (byHand: boolean) => void;
	onClose: () => void;
	onMake: (owner: string | undefined) => Promise<void>;
	onConnect: (app: { owner: string; appId: number; privateKey: Blob; runnerGroupId?: number }) => Promise<void>;
}) {
	const { busy, run, error } = useAction("Kantel couldn't connect GitHub. Try again.");
	const [where, setWhere] = useState<"organisation" | "person">("organisation");
	const [owner, setOwner] = useState("");
	const [appId, setAppId] = useState("");
	const [key, setKey] = useState<File>();
	const organisation = where === "organisation";
	const named = owner.trim();
	const appNumber = Number(appId);
	const valid = byHand
		? named !== "" && Number.isInteger(appNumber) && appNumber > 0 && key !== undefined
		: !organisation || named !== "";
	const submit = () => {
		if (!valid) return;
		run(() =>
			byHand && key !== undefined
				? onConnect({
						owner: named,
						appId: appNumber,
						privateKey: key,
						// GitHub's Default group: Runner group, in the menu, has the rest once Kantel can ask for them.
						...(organisation ? { runnerGroupId: 1 } : {}),
					})
				: onMake(organisation ? named : undefined),
		);
	};
	return (
		<Dialog
			open
			title={byHand ? "Connect a GitHub App" : "Connect GitHub"}
			onClose={onClose}
			onSubmit={submit}
			actions={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={!valid}>
						{byHand ? "Connect" : "Continue on GitHub"}
					</Button>
				</>
			}
		>
			<div className={fields}>
				<SegmentedControl
					label="Runners for"
					value={where}
					onChange={setWhere}
					options={[
						{ value: "organisation", label: "An organisation" },
						{ value: "person", label: "Your own account" },
					]}
				/>
				{organisation || byHand ? (
					<TextField
						label={organisation ? "GitHub organisation" : "GitHub username"}
						value={owner}
						onChange={(event) => setOwner(event.currentTarget.value)}
						placeholder="octo-org"
						mono
						spellCheck={false}
						autoCapitalize="off"
						required
					/>
				) : null}
				{byHand ? (
					<>
						<p className="m-0 text-sm text-muted">
							The App needs {organisation ? "Organization, Self-hosted runners" : "Repository, Administration"}: read
							and write; Repository, Actions: read; and the Workflow job event.
						</p>
						<TextField
							label="App ID"
							value={appId}
							onChange={(event) => setAppId(event.currentTarget.value)}
							inputMode="numeric"
							width="short"
							required
						/>
						<FileField
							label="Private key"
							hint="The .pem file GitHub gave you. Kantel keeps it sealed and never shows it."
							accept=".pem"
							onChange={(event) => setKey(event.currentTarget.files?.[0])}
							required
						/>
					</>
				) : (
					<p className="m-0 text-sm text-muted">
						GitHub opens with an App filled in. Press Create there, and it sends you back here to install it.
					</p>
				)}
				<div className="-ml-2">
					<Button size="xs" variant="ghost" onClick={() => onByHand(!byHand)}>
						{byHand ? "Have GitHub make an App" : "Use an App you made"}
					</Button>
				</div>
			</div>
			{error}
		</Dialog>
	);
}

const GB = 1024;
const wholeError = (text: string, least: number, most: number): string | undefined => {
	const value = Number(text);
	if (text.trim() === "") return undefined;
	return Number.isInteger(value) && value >= least && value <= most ? undefined : `From ${least} to ${most}.`;
};

/** What a runner's template must be, to how to make one. */
const templateDocs = (
	<a
		className="text-fg"
		href={`${DOCS_HREF}sandboxes/github-runners/#the-runner-template`}
		target="_blank"
		rel="noreferrer"
	>
		a template with GitHub's runner in it
	</a>
);

/** Add runner and Edit: its label, template, size, pool and limit. */
function KindDialog({
	kind,
	taken,
	pools,
	templates: loadTemplates,
	shapes: loadShapes,
	templatesHref,
	onClose,
	onSave,
}: {
	kind: RunnerKind | undefined;
	taken: readonly string[];
	pools: readonly Pool[];
	templates: () => ReturnType<RunnersSource["templates"]>;
	shapes: () => Promise<SandboxShapes>;
	templatesHref: string;
	onClose: () => void;
	onSave: (label: string, kind: RunnerKindInput, tried: Set<string>) => Promise<void>;
}) {
	const { busy, run, error } = useAction("Kantel couldn't save the runner. Try again.");
	/** The settings a save from here has sent (`kindChange`): the dialog closes with the first that succeeds. */
	const tried = useRef(new Set<string>()).current;
	const { state } = useLoad(loadTemplates, []);
	const templates = state.status === "ready" ? state.value : undefined;
	const offered = useLoad(loadShapes, []).state;
	const shapes = offered.status === "ready" ? offered.value : DEFAULT_SANDBOX_SHAPES;
	const [label, setLabel] = useState(kind?.label ?? "");
	const [picked, setPicked] = useState<string>();
	const [vcpus, setVcpus] = useState(String(kind?.vcpus ?? 4));
	const [memory, setMemory] = useState(String((kind?.memoryMb ?? 16 * GB) / GB));
	const [disk, setDisk] = useState(kind === undefined ? "50" : String(kind.diskGb ?? ""));
	const [most, setMost] = useState(String(kind?.maxRunners ?? 20));
	const [pickedPool, setPool] = useState(kind?.poolId);
	const pool = pickedPool ?? pools.find((each) => each.default)?.id;
	const poolId = kind === undefined ? pool : pickedPool;
	const template = kindTemplate(kind, templates, picked);
	const templateName = templates?.find((each) => each.id === template)?.name ?? template;
	const labelError =
		label === "" || kind !== undefined
			? undefined
			: !RUNNER_LABEL_PATTERN.test(label)
				? "Lower-case letters, digits, dots, dashes and underscores."
				: taken.includes(label)
					? "There is a runner with this label."
					: undefined;
	const vcpusError = wholeError(vcpus, 1, 32);
	const size = { vcpus: Number(vcpus), memoryMb: Math.round(Number(memory) * GB) };
	const kept = size.vcpus === kind?.vcpus && size.memoryMb === kind.memoryMb;
	const errors = {
		vcpus: vcpusError,
		// Its range follows the vCPUs, so it waits for those to be right.
		memory:
			memory.trim() === "" || vcpus.trim() === "" || vcpusError !== undefined || kept
				? undefined
				: kindMemoryError(shapes, size),
		disk: wholeError(disk, 1, 4096),
		most: wholeError(most, 1, 500),
	};
	const errorOf = (name: keyof typeof errors) => (errors[name] === undefined ? {} : { error: errors[name] });
	const valid =
		label !== "" &&
		labelError === undefined &&
		template !== undefined &&
		vcpus.trim() !== "" &&
		memory.trim() !== "" &&
		most.trim() !== "" &&
		Object.values(errors).every((each) => each === undefined);
	const submit = () => {
		if (!valid) return;
		run(() =>
			onSave(
				label,
				{
					template,
					...size,
					...(disk.trim() === "" ? {} : { diskGb: Number(disk) }),
					...(poolId === undefined ? {} : { poolId }),
					maxRunners: Number(most),
				},
				tried,
			),
		);
	};
	return (
		<Dialog
			open
			title={kind === undefined ? "Add runner" : `Edit ${kind.label}`}
			onClose={onClose}
			onSubmit={submit}
			actions={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={!valid}>
						{kind === undefined ? "Add" : "Save"}
					</Button>
				</>
			}
		>
			<div className={fields}>
				{kind === undefined ? (
					<TextField
						label="Label"
						hint="What a job's runs-on names."
						value={label}
						onChange={(event) => setLabel(event.currentTarget.value)}
						placeholder="kantel-4vcpu"
						mono
						spellCheck={false}
						autoCapitalize="off"
						maxLength={63}
						required
						{...(labelError === undefined ? {} : { error: labelError })}
					/>
				) : null}
				{state.status === "error" ? (
					<Notice level="error">{messageOf(state.error, "Kantel couldn't read the templates.")}</Notice>
				) : templates?.length === 0 ? (
					<Notice
						level="warning"
						action={
							<a className={`${buttonClass("secondary", "xs")} no-underline`} href={templatesHref}>
								Templates
							</a>
						}
					>
						A runner is made from {templateDocs}. Make one first.
					</Notice>
				) : (
					<SelectField
						label="Template"
						hint={<>Must be {templateDocs}.</>}
						value={templateName ?? ""}
						disabled={templates === undefined}
						onChange={(event) => setPicked(event.currentTarget.value)}
						options={[
							...(templateName === undefined ? [{ value: "", label: "Choose a template" }] : []),
							...(templates ?? (templateName === undefined ? [] : [{ name: templateName }])).map(({ name }) => ({
								value: name,
								label: name,
							})),
						]}
						{...(kind !== undefined && template === undefined
							? { error: `${kind.template} is gone. Choose another.` }
							: {})}
					/>
				)}
				<FormGrid columns={3}>
					<TextField
						label="vCPUs"
						value={vcpus}
						onChange={(event) => setVcpus(event.currentTarget.value)}
						inputMode="numeric"
						required
						{...errorOf("vcpus")}
					/>
					<TextField
						label="Memory (GB)"
						value={memory}
						onChange={(event) => setMemory(event.currentTarget.value)}
						inputMode="decimal"
						required
						{...errorOf("memory")}
					/>
					<TextField
						label="Disk (GB)"
						value={disk}
						onChange={(event) => setDisk(event.currentTarget.value)}
						inputMode="numeric"
						{...errorOf("disk")}
					/>
				</FormGrid>
				{pools.length < 2 ? null : (
					<SelectField
						label="Pool"
						hint="Whose hosts it runs on."
						value={pool ?? ""}
						onChange={(event) => setPool(event.currentTarget.value)}
						options={pools.map((each) => ({ value: each.id, label: each.name }))}
					/>
				)}
				<TextField
					label="At most"
					hint="Runners at once. More jobs wait."
					value={most}
					onChange={(event) => setMost(event.currentTarget.value)}
					inputMode="numeric"
					width="short"
					required
					{...errorOf("most")}
				/>
			</div>
			{error}
		</Dialog>
	);
}

/** The organisation's runner group its runners join, from GitHub's list where Kantel could read it. */
function GroupDialog({
	connection,
	check,
	onClose,
	onSave,
}: {
	connection: RunnersConnection;
	check: RunnersCheck | undefined;
	onClose: () => void;
	onSave: (runnerGroupId: number) => Promise<void>;
}) {
	const { busy, run, error } = useAction("Kantel couldn't change the runner group. Try again.");
	const [group, setGroup] = useState(String(connection.runnerGroupId ?? ""));
	const groups = check?.runnerGroups ?? [];
	const valid = groups.some((each) => String(each.id) === group);
	return (
		<Dialog
			open
			title="Runner group"
			onClose={onClose}
			onSubmit={() => {
				if (valid) run(() => onSave(Number(group)));
			}}
			actions={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={!valid}>
						Save
					</Button>
				</>
			}
		>
			<div className={fields}>
				{groups.length === 0 ? (
					<p className="m-0">GitHub lists its groups once the App is installed.</p>
				) : (
					<SelectField
						label="Group"
						hint={`GitHub decides which of ${connection.owner}'s repositories may use a group's runners.`}
						value={group}
						onChange={(event) => setGroup(event.currentTarget.value)}
						options={[
							...(valid ? [] : [{ value: group, label: "Choose a group" }]),
							...groups.map((each) => ({
								value: String(each.id),
								label: each.publicRepositories ? `${each.name} (public repositories too)` : each.name,
							})),
						]}
					/>
				)}
			</div>
			{error}
		</Dialog>
	);
}

/** Asks before something that can't be undone. */
function AskDialog({
	title,
	action,
	children,
	onClose,
	onDo,
}: {
	title: string;
	action: string;
	children: ReactNode;
	onClose: () => void;
	onDo: () => Promise<void>;
}) {
	const { busy, run, error } = useAction(`Kantel couldn't ${action.toLowerCase()} it. Try again.`);
	return (
		<Dialog
			open
			title={title}
			onClose={onClose}
			actions={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button variant="danger" busy={busy} onClick={() => run(onDo)}>
						{action}
					</Button>
				</>
			}
		>
			<p>{children}</p>
			{error}
		</Dialog>
	);
}
