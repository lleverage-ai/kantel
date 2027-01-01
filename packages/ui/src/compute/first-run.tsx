// The first run (compute console): what Sandboxes shows until the account has a sandbox. Someone who adds the hosts
// their sandboxes run on has two steps, each ticked once it's done: adding one, whose join command is made as the page
// opens, then making a sandbox, here or with the CLI. For anyone else there is only the second, and no numbers.

import { type ReactNode, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { CheckIcon, PlusIcon } from "../primitives/icons.tsx";
import { CliSetup } from "./cli-setup.tsx";
import type { HostsSource } from "./compute-model.ts";
import { HostJoinCommand, JoinWaiting } from "./host-join.tsx";

export interface FirstRunProps {
	/** Adding a host, where that is this person's to do; absent, there is no such step. */
	readonly addHost?:
		| {
				readonly source: HostsSource;
				/** There is one. */
				readonly done: boolean;
				/** One joined. */
				readonly onJoined: () => void;
		  }
		| undefined;
	/** Opens New sandbox; absent while there is no host to run one. */
	readonly onNew?: (() => void) | undefined;
	/** Where someone who can use the deployment's hosts may add one of their own. */
	readonly ownHostHref?: string | undefined;
	/** The command that signs the CLI in to this Kantel (`SandboxesSource.cliLogin`). */
	readonly cliLogin?: string | undefined;
	/** A fixed time, for stories. */
	readonly now?: number | undefined;
}

type StepState = "done" | "current" | "next";

/**
 * A step's number, filled while it's the one to do and a tick once it's done. Its title sits beside the number; what the
 * step holds goes under the title, lined up with it, at every width.
 */
function Step({ n, state, title, children }: { n: number; state: StepState; title: ReactNode; children?: ReactNode }) {
	const current = state === "current";
	return (
		<li
			className="kt-first-run-step grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-3 max-sm:gap-x-2.5 border-t border-border py-4"
			aria-current={current ? "step" : undefined}
		>
			<span
				className={`grid size-control-xs place-items-center rounded-sm text-sm font-medium tabular-nums ${current ? "bg-primary text-primary-fg" : "bg-active text-muted"}`}
				aria-hidden="true"
			>
				{state === "done" ? <CheckIcon size="sm" /> : n}
			</span>
			<h3
				className={`m-0 min-w-0 text-sm leading-tight ${current ? "font-medium text-fg" : "font-regular text-muted"}`}
			>
				<span className="kt-sr-only">{state === "done" ? `Step ${n}, done: ` : `Step ${n}: `}</span>
				{title}
			</h3>
			{children === undefined ? null : <div className="col-start-2 flex min-w-0 flex-col gap-3">{children}</div>}
		</li>
	);
}

const Command = ({ children }: { children: string }) => (
	<code className="font-mono text-code whitespace-nowrap">{children}</code>
);

/** Making a sandbox, from here or with the CLI; without `onNew`, what of the CLI can be done until it can be made. */
function MakeOne({ onNew, login }: { onNew: (() => void) | undefined; login: string | undefined }) {
	return (
		<>
			{onNew === undefined ? null : (
				<>
					<Button className="self-start" icon={<PlusIcon size="sm" />} onClick={onNew}>
						New sandbox
					</Button>
					<p className="m-0 text-sm text-muted">Or with the CLI:</p>
				</>
			)}
			<CliSetup login={login} next={onNew === undefined ? undefined : "kantel new"} />
			<p className="m-0 text-sm text-muted">
				<Command>kantel init</Command> teaches a project's coding agents to use Kantel.
			</p>
		</>
	);
}

export function FirstRun({ addHost, onNew, ownHostHref, cliLogin, now }: FirstRunProps) {
	// Unknown until the address is read.
	const [blocked, setBlocked] = useState<boolean>();
	return (
		<section
			className="kt-first-run flex w-full max-w-(--kt-content-width) min-w-0 flex-col gap-6 pt-4"
			aria-labelledby="kt-first-run-title"
		>
			<div className="flex min-w-0 flex-col gap-2">
				<h2 id="kt-first-run-title" className="m-0 text-lg font-strong leading-tight text-fg">
					Create a sandbox
				</h2>
				<p className="m-0 text-muted">
					A Linux machine for an agent: an isolate that starts in milliseconds, or a microVM with root, Docker and its
					own kernel.
				</p>
			</div>
			{addHost === undefined ? (
				<div className="flex min-w-0 flex-col gap-3">
					<MakeOne onNew={onNew} login={cliLogin} />
					{ownHostHref === undefined ? null : (
						<a className="self-start text-sm text-accent-text" href={ownHostHref}>
							Add a host of your own
						</a>
					)}
				</div>
			) : (
				<>
					<ol className="m-0 flex list-none flex-col p-0">
						{addHost.done ? (
							<Step n={1} state="done" title="Add a host" />
						) : (
							// Named for what there is to do: the address first, while hosts can't reach the console.
							<Step n={1} state="current" title={blocked ? "Give hosts an address" : "Add a host"}>
								{blocked ? null : (
									<p className="m-0 text-sm text-muted">
										Run this on the host. It dials out, so it needs no open ports.
									</p>
								)}
								<HostJoinCommand
									onBlocked={setBlocked}
									source={addHost.source}
									{...(now === undefined ? {} : { now })}
									onJoined={addHost.onJoined}
									after={<JoinWaiting />}
								/>
							</Step>
						)}
						<Step n={2} state={addHost.done ? "current" : "next"} title="Create one">
							{/* What unlocks the step, so a quiet step reads as next rather than unavailable. */}
							{addHost.done ? null : (
								<p className="m-0 -mt-2 text-sm text-faint">Once the host connects, here or with the CLI.</p>
							)}
							{/* No address to sign in at while the one to use is still to be given. */}
							<MakeOne
								onNew={addHost.done ? onNew : undefined}
								login={addHost.done || blocked === false ? cliLogin : undefined}
							/>
						</Step>
					</ol>
					{/* Said as it happens: the wait that was announced has gone with its step. */}
					<span className="kt-sr-only" role="status">
						{addHost.done ? "The host connected." : null}
					</span>
				</>
			)}
		</section>
	);
}
