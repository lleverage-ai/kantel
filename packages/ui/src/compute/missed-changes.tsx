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

/** The session changes are made in now, with those on their way, by what each is. */
let session = { underWay: new Set<string>() };

/**
 * Begins a change, `what` saying which it is; undefined while the same one is on its way, wherever it was made: a dialog
 * can be closed and opened again before a change ends, and of two at once the earlier may land last. `end` lets the
 * next be made, and `say` says why this one wasn't (`sayMissed`), unless the session it was made in is over.
 */
export function beginChange(
	what: string,
): { readonly end: () => void; readonly say: (text: string) => void } | undefined {
	const mine = session;
	if (mine.underWay.has(what)) return undefined;
	mine.underWay.add(what);
	return {
		end: () => void mine.underWay.delete(what),
		say: (text) => {
			if (session === mine) sayMissed(text);
		},
	};
}

/**
 * Once `signedIn`, whose changes they were, is over, forgets all that was said, and what becomes of those still on their
 * way: none of it is for whoever signs in next.
 */
export function useMissedFor(signedIn: unknown): void {
	useEffect(() => {
		if (signedIn === undefined) return;
		return () => {
			session = { underWay: new Set() };
			set([]);
		};
	}, [signedIn]);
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
