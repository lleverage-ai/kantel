// What went wrong with a sandbox, under its row in the list.

import { Button } from "../../primitives/button.tsx";
import { PlusIcon } from "../../primitives/icons.tsx";
import { PlayIcon, ReconnectIcon } from "../../primitives/lucide.tsx";
import type { Sandbox } from "../compute-model.ts";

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

/** What went wrong, whole, with what to do about it beside it: Resume or Recover (`sandboxStep`), or New like this. */
export function Failure({
	sandbox,
	text,
	step,
	act,
	onLike,
	busy,
	className = "",
}: {
	sandbox: Sandbox;
	text: string;
	/** Absent, nothing gets it running now. */
	step: "resume" | "recover" | undefined;
	act: (step: "resume" | "recover") => void;
	/** Opens New sandbox set as this one was: offered for one lost, which nothing gets running again. */
	onLike: ((sandbox: Sandbox) => void) | undefined;
	/** The call on its way, if any. */
	busy: string | undefined;
	className?: string;
}) {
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
