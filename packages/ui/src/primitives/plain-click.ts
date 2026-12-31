/** A click, as much of it as `plainClick` reads. */
export type Click = Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey">;

/** Whether the app follows a click on a link itself: the main button alone. Any other is the browser's (a new tab). */
export const plainClick = (event: Click): boolean =>
	event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey;
