import { Button } from "../primitives/button.tsx";
import { useStaleReads } from "../primitives/load.ts";
import { Notice } from "../primitives/surface.tsx";

/** Over a page whose last refresh got no answer: what it shows is from before. It goes once a refresh succeeds. */
export function OutOfDateNotice({ onRetry }: { onRetry: () => void }) {
	return (
		<Notice
			level="warning"
			action={
				<Button size="sm" onClick={onRetry}>
					Refresh now
				</Button>
			}
		>
			Kantel isn't answering, so this may be out of date. It refreshes by itself once Kantel answers.
		</Notice>
	);
}

/** `OutOfDateNotice` while anything on screen is out of date (`useStaleReads`). */
export function OutOfDate({ narrow = false }: { narrow?: boolean }) {
	const refresh = useStaleReads();
	if (refresh === undefined) return null;
	return (
		<div className={narrow ? "px-gutter-narrow pt-gutter-narrow" : "px-gutter pt-gutter"}>
			<OutOfDateNotice onRetry={refresh} />
		</div>
	);
}
