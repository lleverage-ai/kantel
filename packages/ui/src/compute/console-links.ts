import { type FocusEvent, type MouseEvent, type PointerEvent, type TouchEvent, useMemo } from "react";
import { plainClick } from "../primitives/plain-click.ts";
import type { Navigate } from "./compute-paths.ts";
import { preloadComputePath } from "./page-chunks.ts";

/** Where the link `target` is in goes, when it is one of the console's own that opens in this tab. */
function consoleHref(target: EventTarget, base: string): string | undefined {
	const anchor = (target as Element | null)?.closest?.("a");
	const href = anchor?.getAttribute("href");
	if (anchor == null || href == null || anchor.target === "_blank" || anchor.hasAttribute("download")) return undefined;
	return href === base || href.startsWith(`${base}/`) || href.startsWith(`${base}?`) ? href : undefined;
}

/**
 * What the console's root element hears of the links inside it. Each link is focusable, and its Enter is a click, so
 * the keyboard takes the same path as the pointer.
 */
export function useConsoleLinks(base: string, navigate: Navigate) {
	return useMemo(() => {
		// Preload a page's chunk as soon as the pointer hovers, keyboard focuses or a finger touches any link under `base`.
		const preloadLink = (
			event: PointerEvent<HTMLDivElement> | FocusEvent<HTMLDivElement> | TouchEvent<HTMLDivElement>,
		) => {
			const href = consoleHref(event.target, base);
			if (href !== undefined) preloadComputePath(href.split(/[?#]/, 1)[0] ?? href, base);
		};
		return {
			// Links under the console move without reloading the page; others, and modified clicks, are left alone.
			onClick: (event: MouseEvent<HTMLDivElement>) => {
				if (event.defaultPrevented || !plainClick(event)) return;
				const href = consoleHref(event.target, base);
				if (href === undefined) return;
				event.preventDefault();
				navigate(href);
			},
			onPointerOver: preloadLink,
			onFocus: preloadLink,
			onTouchStart: preloadLink,
		};
	}, [base, navigate]);
}
