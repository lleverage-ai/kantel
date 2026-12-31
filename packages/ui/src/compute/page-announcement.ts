// Saying which page is on screen: the window's title, and focus on the page for a screen reader.

import { useCallback, useEffect, useRef, useState } from "react";
import { type ComputeRoute, routeTitle, subjectOf } from "./compute-paths.ts";

/**
 * The window's title is the page on screen, by name where it is about one thing, which that page says once it has
 * read it (`onName`). The console is gone at sign-out, and its last page's title with it. No route is no page.
 */
export function usePageTitle(route: ComputeRoute | undefined) {
	const [named, setNamed] = useState<{ readonly id: string; readonly name: string }>();
	const onName = useCallback((id: string, name: string) => setNamed({ id, name }), []);
	const title =
		route === undefined
			? "Page not found"
			: routeTitle(route, named?.id === subjectOf(route) ? named?.name : undefined);
	useEffect(() => {
		const was = document.title;
		document.title = `${title} – Kantel`;
		return () => {
			document.title = was;
		};
	}, [title]);
	return { title, onName };
}

/**
 * Following a link in the app loads no page, so nothing tells a screen reader that this one changed: focus goes to
 * the page, which says its name. Not to the first page, nor between one sandbox's tabs, whose link keeps it.
 */
export function usePageFocus(route: ComputeRoute | undefined) {
	const mainRef = useRef<HTMLElement>(null);
	const focusPage = useCallback(() => mainRef.current?.focus({ preventScroll: true }), []);
	const shownPlace = route === undefined ? "" : `${route.page}/${subjectOf(route) ?? ""}`;
	const focusedPlace = useRef(shownPlace);
	useEffect(() => {
		if (focusedPlace.current === shownPlace) return;
		focusedPlace.current = shownPlace;
		focusPage();
	}, [shownPlace, focusPage]);
	return { mainRef, focusPage };
}
