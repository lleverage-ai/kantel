// The first run (compute console): Sandboxes while there is no host to use, for a super-admin the deployment's first, and
// for someone kept off its shared hosts their account's own. Nothing can run a sandbox until a host joins, so the page
// leads with adding one: the join command, made as the page opens, and a wait for the host, then the two steps after
// it. Once a host joins, `onJoined` lets the console show Sandboxes as usual.

import { type ReactNode, useState } from "react";
import { CliSetup } from "./cli-setup.tsx";
import { HOST_NEEDS, type Host, type HostsSource } from "./compute-model.ts";
import { HostJoinCommand, JoinWaiting } from "./host-join.tsx";

export interface FirstRunProps {
	readonly source: HostsSource;
	/** The command that signs the CLI in to this Kantel (`SandboxesSource.cliLogin`). */
	readonly cliLogin?: string | undefined;
	/** A fixed time, for stories. */
	readonly now?: number;
	/** A host joined. */
	readonly onJoined: (host: Host) => void;
	/** Stops the wait reading the hosts, for a story. */
	readonly poll?: boolean;
}

/**
 * A step's number: filled while it's the one to do, quiet after it. Its title sits beside the number; what the step
 * holds goes under the title, lined up with it, at every width.
 */
function Step({ n, current, title, children }: { n: number; current: boolean; title: string; children?: ReactNode }) {
	return (
		<li className="kt-first-run-step grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-3 max-sm:gap-x-2.5 border-t border-border py-4">
			<span
				className={`grid size-control-xs place-items-center rounded-sm text-sm font-medium tabular-nums ${current ? "bg-primary text-primary-fg" : "bg-active text-muted"}`}
				aria-hidden="true"
			>
				{n}
			</span>
			<h3
				className={`m-0 flex min-h-control-xs items-center text-sm leading-tight ${current ? "font-medium text-fg" : "font-regular text-muted"}`}
			>
				<span className="kt-sr-only">{`Step ${n}: `}</span>
				{title}
			</h3>
			{children === undefined ? null : <div className="col-start-2 flex min-w-0 flex-col gap-3">{children}</div>}
		</li>
	);
}

export function FirstRun({ source, cliLogin, now, onJoined, poll = true }: FirstRunProps) {
	const [blocked, setBlocked] = useState(false);
	return (
		<section
			className="kt-first-run flex w-full max-w-(--kt-content-width) min-w-0 flex-col gap-6 pt-4"
			aria-labelledby="kt-first-run-title"
		>
			<div className="flex min-w-0 flex-col gap-2">
				<h2 id="kt-first-run-title" className="m-0 text-lg font-strong leading-tight text-fg">
					Add a host to run sandboxes on
				</h2>
				<p className="m-0 text-muted">{HOST_NEEDS}</p>
			</div>
			<ol className="m-0 flex list-none flex-col p-0">
				{/* Named for what there is to do: the address first, while hosts can't reach the console. */}
				<Step n={1} current title={blocked ? "Give hosts an address" : "Run this on the host"}>
					<HostJoinCommand
						onBlocked={setBlocked}
						source={source}
						{...(now === undefined ? {} : { now })}
						onJoined={onJoined}
						poll={poll}
						after={poll ? <JoinWaiting /> : undefined}
					/>
				</Step>
				{/* What unlocks the step, so a quiet step reads as next rather than unavailable. */}
				<Step n={2} current={false} title="Create a sandbox">
					<span className="-mt-2 text-sm text-faint">Once the host connects.</span>
				</Step>
				<Step n={3} current={false} title="Use it from your code">
					<span className="-mt-2 text-sm text-faint">Install the CLI and sign in, or use an API key.</span>
					<CliSetup login={cliLogin} />
				</Step>
			</ol>
		</section>
	);
}
