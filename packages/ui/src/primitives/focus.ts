// Where focus goes when what had it leaves the page: a row's Delete takes the row, and the button that was pressed,
// with it. The browser then leaves focus on nothing, and a keyboard starts again from the top of the page.

const FOCUSABLE =
	'a[href]:not([tabindex="-1"]), button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** An element, the rows beside the one it's in (the next first), and everything it's inside, nearest first. */
export interface Place {
	readonly element: Element | null;
	readonly beside: readonly Element[];
	readonly inside: readonly Element[];
}

/** Where an element is, read while it is still on the page. */
export function placeOf(element: Element | null): Place {
	const row = element?.closest("tr, li") ?? null;
	const beside: Element[] = [];
	for (let at = row?.nextElementSibling ?? null; at !== null; at = at.nextElementSibling) beside.push(at);
	for (let at = row?.previousElementSibling ?? null; at !== null; at = at.previousElementSibling) beside.push(at);
	const inside: Element[] = [];
	for (let at = element?.parentElement ?? null; at !== null && at !== document.body; at = at.parentElement)
		inside.push(at);
	return { element, beside, inside };
}

const takesFocus = (element: Element): element is HTMLElement =>
	element instanceof HTMLElement &&
	element.getClientRects().length > 0 &&
	getComputedStyle(element).visibility !== "hidden";

/** The first control in it that takes focus. */
export const firstIn = (element: Element): HTMLElement | undefined =>
	[...element.querySelectorAll(FOCUSABLE)].find(takesFocus);

/** Whether nothing on the page has focus, as when what had it was taken away. */
export const focusLost = (): boolean => document.activeElement === null || document.activeElement === document.body;

/**
 * If focus is lost, gives it back to where it was: the element itself, else the first control of the row after (or
 * before) its own, else of whatever is nearest around it that is still there.
 */
export function restoreFocus(place: Place): void {
	const { element, beside, inside } = place;
	// Nothing had it before either (a dialog opened with a shortcut): nothing to give back.
	if (!focusLost() || element === null || element === document.body) return;
	if (element.isConnected && takesFocus(element)) {
		element.focus({ preventScroll: true });
		if (!focusLost()) return;
	}
	for (const near of [...beside, ...inside]) {
		const control = near.isConnected ? firstIn(near) : undefined;
		if (control === undefined) continue;
		control.focus({ preventScroll: true });
		return;
	}
}

/** Does something that may take the focused control off the page (Clear, a filter's remove), then gives focus back. */
export function keepingFocus(action: () => void): void {
	const place = placeOf(document.activeElement);
	action();
	requestAnimationFrame(() => restoreFocus(place));
}
