// A followed list that takes new rows at its top, without moving what someone reads further down. Browsers' own scroll
// anchoring doesn't hold a page that is at its top, and Safari has long had none, so the list turns it off
// (`overflow-anchor`) and this does it all.

import { type RefObject, useLayoutEffect, useRef } from "react";

/** What scrolls `element` up and down. */
function scrollerOf(element: Element): Element {
	for (let node = element.parentElement; node !== null; node = node.parentElement) {
		if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
	}
	return element.ownerDocument.scrollingElement ?? element.ownerDocument.documentElement;
}

/**
 * Scrolls by the height of the rows (`[data-log]`) that came above what is being read: the row at the top of the view
 * once the list is scrolled into, or one of `opened` on screen. At the top of the list with none open, new rows push the
 * others down. `ids`: the rows shown. `of`: which list it is; another one starts afresh.
 */
export function useKeepPlace(
	list: RefObject<HTMLElement | null>,
	{ ids, of, opened }: { readonly ids: string; readonly of: string; readonly opened: ReadonlySet<string> | undefined },
): void {
	const last = useRef<{ readonly of: string; readonly rows: ReadonlySet<string> }>(undefined);
	const latest = useRef(opened);
	latest.current = opened;
	/** What the last scroll was rounded by: carried, or many rows would add up to a move. */
	const rounded = useRef(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `ids` is that there are other rows.
	useLayoutEffect(() => {
		const root = list.current;
		if (root === null) return;
		const rows = [...root.querySelectorAll<HTMLElement>("[data-log]")];
		const before = last.current?.of === of ? last.current.rows : undefined;
		last.current = { of, rows: new Set(rows.map((row) => row.dataset.log ?? "")) };
		if (before === undefined) return;
		const scroller = scrollerOf(root);
		const whole = scroller === root.ownerDocument.scrollingElement;
		const from = whole ? 0 : scroller.getBoundingClientRect().top;
		const to = from + scroller.clientHeight;
		let added = 0;
		// What of it is above the row being read, or above the last row where that one's output fills the view.
		let above = 0;
		let into: boolean | undefined;
		const read = rows.some((row) => {
			const { top, bottom, height } = row.getBoundingClientRect();
			const id = row.dataset.log ?? "";
			if (!before.has(id)) {
				added += height;
				return false;
			}
			above = added;
			into ??= top - added < from;
			return bottom - added > from && (into || (latest.current?.has(id) === true && top - added < to));
		});
		if (!(read || into === true) || above === 0) return;
		const place = scroller.scrollTop + above + rounded.current;
		// A page too short to scroll that far gets the room to: as much as could be needed, less what isn't.
		// At once: reduced motion gives every change a transition of an instant, and a read in it has the old value.
		root.style.transitionProperty = "none";
		const room = scroller.clientHeight;
		root.style.paddingBottom = `${room}px`;
		const over = scroller.scrollHeight - scroller.clientHeight - Math.ceil(place);
		root.style.paddingBottom = over < room ? `${room - over}px` : "";
		scroller.scrollTop = place;
		rounded.current = place - scroller.scrollTop;
	}, [list, ids, of]);
}
