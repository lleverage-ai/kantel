// What an action on a sandbox came to, over its page or the list. An action takes the last one's away as it starts, so
// a retry that works leaves no failure over it. A failure stays until then, or until it's dismissed; good news goes by
// itself, unless there's something in it to press.

import { useEffect, useRef, useState } from "react";
import { Button, buttonClass, buttonLabelClass } from "../primitives/button.tsx";
import { keepingFocus } from "../primitives/focus.ts";
import { usePageShown } from "../primitives/page-shown.ts";
import { Notice } from "../primitives/surface.tsx";
import type { SandboxNotice } from "./sandboxes/sandbox-actions.tsx";

/** How long good news stays, from when it's last looked at: time to read a long one, or to have it read out. */
export const NOTICE_STAYS_MS = 10_000;

/** Whether a notice goes by itself: good news about something that's done, with nothing in it to press. */
export const noticePasses = (notice: SandboxNotice): boolean =>
	notice.level === "info" && notice.link === undefined && notice.busy !== true;

export function ActionNotice({ notice, onDismiss }: { notice: SandboxNotice; onDismiss: () => void }) {
	// Under the pointer or with focus in it, or on a page that's out of sight, its time doesn't run.
	const [pointed, setPointed] = useState(false);
	const [focused, setFocused] = useState(false);
	const shown = usePageShown();
	const dismiss = useRef(onDismiss);
	dismiss.current = onDismiss;
	const running = noticePasses(notice) && !pointed && !focused && shown;
	// biome-ignore lint/correctness/useExhaustiveDependencies: another notice in its place has its own time.
	useEffect(() => {
		if (!running) return;
		const timer = setTimeout(() => dismiss.current(), NOTICE_STAYS_MS);
		return () => clearTimeout(timer);
	}, [running, notice]);
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: nothing to press: it only waits while someone is on it.
		<div
			onPointerEnter={() => setPointed(true)}
			onPointerLeave={() => setPointed(false)}
			onFocus={() => setFocused(true)}
			onBlur={() => setFocused(false)}
		>
			<Notice
				level={notice.level}
				action={
					<span className="flex gap-1">
						{notice.link === undefined ? null : (
							<a
								className={`${buttonClass("ghost", "xs")} no-underline`}
								href={notice.link.href}
								aria-label={`Open ${notice.link.name}`}
							>
								<span className={buttonLabelClass}>Open</span>
							</a>
						)}
						<Button size="xs" variant="ghost" onClick={() => keepingFocus(onDismiss)}>
							Dismiss
						</Button>
					</span>
				}
			>
				{notice.text}
			</Notice>
		</div>
	);
}
