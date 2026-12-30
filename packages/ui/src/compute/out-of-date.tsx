import { Button } from "../primitives/button.tsx";
import { useStaleReads } from "../primitives/load.ts";
import { Notice } from "../primitives/surface.tsx";

/** Why a refresh got no answer: what Kantel said, where it was Kantel that said it (GitHub may be what is away). */
export function whyOutOfDate(error: unknown): string {
	const { status, message } = (error ?? {}) as { status?: unknown; message?: unknown };
	if (typeof status !== "number" || typeof message !== "string" || message === "") return "Kantel isn't answering.";
	return /[.!?]$/.test(message) ? message : `${message}.`;
}

/** Over a page whose last refresh got no answer: what it shows is from before. It goes once a refresh succeeds. */
export function OutOfDateNotice({ error, onRetry }: { error?: unknown; onRetry: () => void }) {
	return (
		<Notice
			level="warning"
			action={
				<Button size="sm" onClick={onRetry}>
					Refresh now
				</Button>
			}
		>
			{whyOutOfDate(error)} This page may be out of date until it refreshes by itself.
		</Notice>
	);
}

/** `OutOfDateNotice` while anything on screen is out of date (`useStaleReads`). */
export function OutOfDate({ narrow = false }: { narrow?: boolean }) {
	const stale = useStaleReads();
	if (stale === undefined) return null;
	return (
		<div className={narrow ? "px-gutter-narrow pt-gutter-narrow" : "px-gutter pt-gutter"}>
			<OutOfDateNotice error={stale.error} onRetry={stale.refresh} />
		</div>
	);
}
