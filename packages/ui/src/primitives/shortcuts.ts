import { useEffect, useRef, useSyncExternalStore } from "react";

/** Where a browser remembers that its person turned the one-key shortcuts off. */
export const SHORTCUTS_OFF_KEY = "kantel.shortcuts-off";

/**
 * Whether the one-key shortcuts act, as this browser's person has it: on until they turn them off (Profile). Someone
 * who speaks to their computer, or brushes keys, would set them off without meaning to (WCAG 2.1.4).
 */
export function createShortcutSwitch(storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">) {
	const listeners = new Set<() => void>();
	let on = true;
	try {
		on = storage().getItem(SHORTCUTS_OFF_KEY) === null;
	} catch {
		// No storage here: on, and a change lasts as long as the page.
	}
	return {
		on: () => on,
		set: (next: boolean) => {
			on = next;
			try {
				if (on) storage().removeItem(SHORTCUTS_OFF_KEY);
				else storage().setItem(SHORTCUTS_OFF_KEY, "1");
			} catch {}
			for (const listener of listeners) listener();
		},
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
	};
}

/** This page's. */
export const shortcuts = createShortcutSwitch(() => localStorage);

/** Whether they act, to show their keys only then. */
export const useShortcutsOn = (): boolean => useSyncExternalStore(shortcuts.subscribe, shortcuts.on, shortcuts.on);

/** Somewhere a key is typed rather than pressed: a field, or anything editable. */
const typing = (target: EventTarget | null): boolean =>
	target instanceof HTMLElement &&
	(target.isContentEditable ||
		target.matches("textarea, select, input:not([type=checkbox], [type=radio], [type=range], [type=button])"));

/**
 * One-key shortcuts for a page while it is mounted: `/` for its search, `n` for a new one. None acts while someone is
 * typing, with a modifier held, while a dialog or a menu is open, or once the person has turned them off, which it
 * answers. While they are on, show each where its action is (a `Kbd` in the
 * action's tooltip, `aria-keyshortcuts` on it), and give every one a control that does the same.
 */
export function useShortcuts(keys: Readonly<Record<string, () => void>>): boolean {
	const on = useShortcutsOn();
	const latest = useRef(keys);
	latest.current = keys;
	useEffect(() => {
		if (!on) return;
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
	}, [on]);
	return on;
}
