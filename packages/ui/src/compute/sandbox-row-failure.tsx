// What went wrong with a sandbox, under its row in the list.

import { Button } from "../primitives/button.tsx";
import { ReconnectIcon } from "../primitives/lucide.tsx";
import type { Sandbox } from "./compute-model.ts";

/** What went wrong with a sandbox, to say under its row: its error, what lost it, or why its guest agent doesn't answer. */
export function failureOf(
	sandbox: Pick<Sandbox, "state" | "error" | "unresponsive" | "hostUnreachable">,
): string | undefined {
	if (sandbox.state === "error") return sandbox.error ?? "It stopped working.";
	if (sandbox.state === "lost") return sandbox.error ?? "Its host was lost, and it went with it.";
	// A host that's away is the reason, and its state says so.
	return sandbox.state === "running" && sandbox.hostUnreachable !== true ? sandbox.unresponsive : undefined;
}

/** What went wrong, whole, with Recover beside it. */
export function Failure({
	sandbox,
	text,
	recover,
	busy,
	className = "",
}: {
	sandbox: Sandbox;
	text: string;
	/** Absent, it can't be recovered now. */
	recover: (() => void) | undefined;
	busy: boolean;
	className?: string;
}) {
	return (
		<div className={`flex min-w-0 items-center gap-x-3 gap-y-2 text-sm text-status-error ${className}`}>
			<span className="min-w-0 wrap-anywhere">{text}</span>
			{recover === undefined ? null : (
				<Button
					size="xs"
					busy={busy}
					icon={<ReconnectIcon size="sm" />}
					aria-label={`Recover ${sandbox.name}`}
					onClick={recover}
				>
					Recover
				</Button>
			)}
		</div>
	);
}
