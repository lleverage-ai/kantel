import { type RefObject, useEffect, useRef, useState } from "react";

const watched = new Map<Element, (shown: boolean) => void>();
let observer: IntersectionObserver | undefined;

/** Tells `told` as `element` comes into view and leaves it, all from one observer: a long list has hundreds to watch. */
function watch(element: Element, told: (shown: boolean) => void): () => void {
	observer ??= new IntersectionObserver((entries) => {
		// In the order they happened, so an element's last is how it is now.
		for (const { target, isIntersecting } of entries) watched.get(target)?.(isIntersecting);
	});
	watched.set(element, told);
	observer.observe(element);
	return () => {
		watched.delete(element);
		observer?.unobserve(element);
	};
}

/** Whether the element the ref is on can be seen, for work only a visible one needs. True where the browser can't say. */
export function useOnScreen<T extends Element>(): readonly [RefObject<T | null>, boolean] {
	const ref = useRef<T>(null);
	const [shown, setShown] = useState(() => typeof IntersectionObserver === "undefined");
	useEffect(() => {
		if (ref.current === null || typeof IntersectionObserver === "undefined") return;
		return watch(ref.current, setShown);
	}, []);
	return [ref, shown];
}
