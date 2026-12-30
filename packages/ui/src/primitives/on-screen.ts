import { type RefObject, useEffect, useRef, useState } from "react";

/** Whether the element the ref is on can be seen, for work only a visible one needs. True where the browser can't say. */
export function useOnScreen<T extends Element>(): readonly [RefObject<T | null>, boolean] {
	const ref = useRef<T>(null);
	const [shown, setShown] = useState(() => typeof IntersectionObserver === "undefined");
	useEffect(() => {
		if (ref.current === null || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver((entries) => setShown(entries.at(-1)?.isIntersecting === true));
		observer.observe(ref.current);
		return () => observer.disconnect();
	}, []);
	return [ref, shown];
}
