// The Runners page (compute console, experimental): GitHub Actions jobs on the account's hosts. With no GitHub connected
// it offers to: GitHub makes the App from Kantel's form and sends the browser back, so no key or secret is copied. With
// one, it shows whether it works (its last webhook, and what GitHub says is wrong), each kind of runner with its queue
// and why that waits, and the jobs. Every call goes through the `RunnersSource` the host binds.

import { useEffect, useRef, useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { gotNoAnswer, useLoad } from "../../primitives/load.ts";
import { CommandBlock, OneTimeSecret } from "../../primitives/one-time-secret.tsx";
import { Skeleton } from "../../primitives/spinner.tsx";
import { EmptyState, Notice } from "../../primitives/surface.tsx";
import type { ComputeAccount } from "../compute-model.ts";
import { followRunners, type RunnersReads } from "../live-runners.ts";
import { computePage, messageOf, tableFrame } from "../parts.tsx";
import { SettingsPageHeader } from "../settings-nav.tsx";
import { Connection } from "./runner-connection.tsx";
import { ConnectDialog } from "./runner-dialogs.tsx";
import type { GithubReturn, RunnerJob, RunnersConnection, RunnersSource } from "./runners.ts";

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
						reload();
					}}
				/>
			)}
		</div>
	);
}
