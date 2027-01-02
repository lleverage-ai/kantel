// What went wrong with a sandbox, under its row in the list.

import type { ReactNode } from "react";
import { Button } from "../../primitives/button.tsx";
import { ForkIcon, PlusIcon } from "../../primitives/icons.tsx";
import { PlayIcon, ReconnectIcon } from "../../primitives/lucide.tsx";
import type { Sandbox } from "../compute-model.ts";
import { type ForkCalls, forkIsLeft, forkSandbox, useForking } from "./sandbox-fork.ts";

/** What lost a sandbox, and what it cost. */
export const lostText = (sandbox: Pick<Sandbox, "error">): string =>
	`${sandbox.error ?? "Its host was lost."} Its files went with it.`;

/** What went wrong with a sandbox, to say under its row: its error, what lost it, or why its guest agent doesn't answer. */
export function failureOf(
	sandbox: Pick<Sandbox, "state" | "error" | "unresponsive" | "hostUnreachable">,
): string | undefined {
	if (sandbox.state === "error") return sandbox.error ?? "It stopped working.";
	if (sandbox.state === "lost") return lostText(sandbox);
	// A host that's away is the reason, and its state says so.
	return sandbox.state === "running" && sandbox.hostUnreachable !== true ? sandbox.unresponsive : undefined;
}

/** Forks a sandbox its host no longer has from its newest snapshot (`forkIsLeft`), which starts without it. */
export function ForkFromSnapshot({
	sandbox,
	calls,
	icon,
}: {
	sandbox: Sandbox;
	calls: ForkCalls;
	/** Beside its label in a row; none in a notice, which lines its button up by the label. */
	icon?: ReactNode;
}) {
	const forking = useForking(sandbox.id);
	return (
		<Button
			size="xs"
			busy={forking}
			icon={icon}
			aria-label={`Fork ${sandbox.name} from its snapshot`}
			onClick={() => forkSandbox(calls, sandbox)}
		>
			Fork from snapshot
		</Button>
	);
}

/**
 * What went wrong, whole, with what to do about it beside it: Resume or Recover (`sandboxStep`), a fork of its snapshot, or
 * New like this.
 */
export function Failure({
	sandbox,
	text,
	step,
	act,
	calls,
	busy,
	className = "",
}: {
	sandbox: Sandbox;
	text: string;
	/** Absent, nothing gets it running now. */
	step: "resume" | "recover" | undefined;
	act: (step: "resume" | "recover") => void;
	/** Its fork's, and New sandbox set as this one was: offered for one lost, which nothing gets running again. */
	calls: ForkCalls & { readonly onLike?: ((sandbox: Sandbox) => void) | undefined };
	/** The call on its way, if any. */
	busy: string | undefined;
	className?: string;
}) {
	const { onLike } = calls;
	const label = step === "resume" ? "Resume" : "Recover";
	return (
		<div className={`flex min-w-0 items-center gap-x-3 gap-y-2 text-sm text-status-error ${className}`}>
			<span className="min-w-0 wrap-anywhere">{text}</span>
			{step === undefined ? null : (
				<Button
					size="xs"
					busy={busy === step}
					icon={step === "resume" ? <PlayIcon size="sm" /> : <ReconnectIcon size="sm" />}
					aria-label={`${label} ${sandbox.name}`}
					onClick={() => act(step)}
				>
					{label}
				</Button>
			)}
			{forkIsLeft(sandbox) ? <ForkFromSnapshot sandbox={sandbox} calls={calls} icon={<ForkIcon size="sm" />} /> : null}
			{sandbox.state !== "lost" || onLike === undefined ? null : (
				<Button
					size="xs"
					icon={<PlusIcon size="sm" />}
					aria-label={`New like this: ${sandbox.name}`}
					onClick={() => onLike(sandbox)}
				>
					New like this
				</Button>
			)}
		</div>
	);
}
