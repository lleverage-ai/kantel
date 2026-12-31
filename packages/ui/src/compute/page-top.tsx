// What goes over a page: the way back to its list, and what it last did, said until someone dismisses it.

import { useState } from "react";
import { Button } from "../primitives/button.tsx";
import { BackIcon } from "../primitives/lucide.tsx";
import { Notice } from "../primitives/surface.tsx";
import { messageOf } from "./compute-model.ts";

/** The way back from a page about one thing to its list, over the page. */
export function BackLink({
	href,
	navigate,
	children,
}: {
	href: string;
	/** Goes there without reloading; without it the link is followed. */
	navigate: ((path: string) => void) | undefined;
	/** The list's name. */
	children: string;
}) {
	return (
		<a
			className="inline-flex items-center gap-1 text-sm text-muted no-underline hover:text-fg"
			href={href}
			onClick={(event) => {
				if (navigate === undefined) return;
				event.preventDefault();
				navigate(href);
			}}
		>
			<BackIcon />
			{children}
		</a>
	);
}

/** What the page last did, over the list, and saying it: a change made, or why one couldn't be. */
export function useSaid() {
	const [notice, setNotice] = useState<{ readonly level: "info" | "error"; readonly text: string }>();
	return {
		notice,
		dismiss: () => setNotice(undefined),
		say: (text: string) => setNotice({ level: "info", text }),
		sayFailed: (caught: unknown, otherwise: string) =>
			setNotice({ level: "error", text: messageOf(caught, otherwise) }),
	};
}

export type Said = ReturnType<typeof useSaid>;

export function SaidNotice({ of: { notice, dismiss } }: { of: Said }) {
	if (notice === undefined) return null;
	return (
		<Notice
			level={notice.level}
			action={
				<Button size="xs" variant="ghost" onClick={dismiss}>
					Dismiss
				</Button>
			}
		>
			{notice.text}
		</Notice>
	);
}
