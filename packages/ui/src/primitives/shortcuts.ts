import { useEffect, useRef } from "react";

/** Somewhere a key is typed rather than pressed: a field, or anything editable. */
const typing = (target: EventTarget | null): boolean =>
	target instanceof HTMLElement &&
	(target.isContentEditable ||
		target.matches("textarea, select, input:not([type=checkbox], [type=radio], [type=range], [type=button])"));

/**
 * One-key shortcuts for a page while it is mounted: `/` for its search, `n` for a new one. None acts while someone is
 * typing, with a modifier held, or while a dialog or a menu is open. Show each where its action is (a `Kbd` in the
 * action's tooltip, `aria-keyshortcuts` on it), and give every one a control that does the same.
 */
export function useShortcuts(keys: Readonly<Record<string, () => void>>): void {
	const latest = useRef(keys);
	latest.current = keys;
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
			const action = latest.current[event.key];
			if (action === undefined || typing(event.target)) return;
			if (document.querySelector("dialog[open], [role=menu]") !== null) return;
			event.preventDefault();
			action();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, []);
}
