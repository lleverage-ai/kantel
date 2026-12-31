// Changes that failed once the dialog they were made in had closed. Whoever closed it takes the change to be under way,
// so the console says it wasn't made, over whichever page is open by then.

import { useEffect, useSyncExternalStore } from "react";
import { Button } from "../primitives/button.tsx";
import { Notice } from "../primitives/surface.tsx";

let missed: readonly string[] = [];
const listeners = new Set<() => void>();
const set = (next: readonly string[]) => {
	missed = next;
	for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => void listeners.delete(listener);
};
const read = () => missed;

/** A failure whose words already name what it's about: they are said as they are. */
export class NamedFailure extends Error {}

/** Says why a change wasn't made, and what it was about, until someone dismisses it. */
export const sayMissed = (text: string): void => set([...missed.filter((other) => other !== text), text]);

/** Takes what was said away: someone has read it. */
export const forgetMissed = (text: string): void => set(missed.filter((other) => other !== text));

/** Forgets all of it once `session`, whose changes they were, is over: they aren't for whoever signs in next. */
export function useMissedFor(session: unknown): void {
	useEffect(() => {
		if (session !== undefined) return () => set([]);
	}, [session]);
}

/** What has been said of them, the oldest first. For the one place an app shows it. */
export function MissedChanges({ className }: { className?: string }) {
	const said = useSyncExternalStore(subscribe, read, read);
	if (said.length === 0) return null;
	return (
		<div className={`flex flex-col gap-2 ${className ?? ""}`}>
			{said.map((text) => (
				<Notice
					key={text}
					level="error"
					action={
						<Button size="xs" variant="ghost" onClick={() => forgetMissed(text)}>
							Dismiss
						</Button>
					}
				>
					{text}
				</Notice>
			))}
		</div>
	);
}
