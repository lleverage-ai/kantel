import { type FormEvent, type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef } from "react";
import { IconButton } from "./button.tsx";
import { firstIn, placeOf, restoreFocus } from "./focus.ts";
import { CloseIcon } from "./lucide.tsx";

// Styled with Tailwind utilities (src/tokens/tailwind.css, docs/tailwind.md).

/**
 * A modal dialog: the browser's top layer, the page faded behind it (its ::backdrop), a card in a firm line no wider than a short
 * sentence needs.
 *
 * The top layer draws it above the page, but it still inherits text styles from wherever it sits in the DOM, often a
 * table's actions cell (right-aligned, no wrapping). So it resets what it can inherit: alignment, wrapping, weight,
 * line height, case and spacing.
 */
const dialogFrame =
	"kt-dialog m-auto max-h-none max-w-none overflow-visible border-0 p-0 rounded-panel bg-raised shadow-float font-sans text-md font-regular leading-normal text-fg text-start whitespace-normal wrap-break-word normal-case [letter-spacing:normal] backdrop:bg-scrim";

/** Its width: a short sentence's, or a chart's and a table's (`wide`), never wider than the window. */
const dialogWidth = {
	card: "w-[min(var(--kt-card-width),calc(100vw_-_var(--kt-step-6)))]",
	wide: "w-[min(var(--kt-dialog-wide-width),calc(100vw_-_var(--kt-step-6)))]",
} as const;

/**
 * The heading, the words and the buttons, down the card. Never taller than the window: what doesn't fit scrolls in the
 * body, between the heading (and its close button) and the buttons, which stay in view.
 */
const dialogContent = "kt-dialog-content flex max-h-[calc(100dvh_-_var(--kt-step-6))] flex-col gap-3 p-5";

/**
 * The body, as wide as the card so its scrollbar is at the card's edge and a field's focus line isn't cut off. A line
 * shows at whichever end has more past it (`useScrollEdges`).
 */
const dialogScroll =
	"-mx-5 -my-1 min-h-0 overflow-y-auto overscroll-contain border-y border-transparent px-5 py-1 data-above:border-t-border data-below:border-b-border";

/**
 * The words under the heading, muted with any name in them in the text colour. A `kt-dialog-error` paragraph in them
 * (session/session-menu.tsx's) is in the error colour.
 */
const dialogBody =
	"kt-dialog-body text-muted leading-normal [&>p]:m-0 [&>p+p]:mt-2 [&_strong]:font-medium [&_strong]:text-fg [&>.kt-dialog-error]:text-status-error";

/** Marks a scroller with `data-above` and `data-below` while it has more past that end, and lets keys scroll it if nothing in it takes focus. */
function useScrollEdges(ref: RefObject<HTMLDivElement | null>, open: boolean): void {
	useLayoutEffect(() => {
		const box = ref.current;
		if (!open || box === null) return;
		const measure = () => {
			const left = box.scrollHeight - box.clientHeight - box.scrollTop;
			box.toggleAttribute("data-above", box.scrollTop > 1);
			box.toggleAttribute("data-below", left > 1);
			const scrolls = box.scrollHeight > box.clientHeight + 1;
			if (scrolls && box.querySelector("a[href], button, input, select, textarea, [tabindex]") === null)
				box.tabIndex = 0;
			else box.removeAttribute("tabindex");
		};
		measure();
		const sizes = new ResizeObserver(measure);
		sizes.observe(box);
		for (const child of box.children) sizes.observe(child);
		// What it holds comes and goes (a disclosure, an error).
		const contents = new MutationObserver(measure);
		contents.observe(box, { childList: true, subtree: true });
		box.addEventListener("scroll", measure, { passive: true });
		return () => {
			sizes.disconnect();
			contents.disconnect();
			box.removeEventListener("scroll", measure);
		};
	}, [ref, open]);
}

/**
 * While a dialog opens with its body still loading, the browser gives focus to a button at its foot, where Enter closes
 * it. The heading holds focus instead until the body has loaded, then its first control takes it (the button, where it
 * has none), unless the person has moved it. Returns what stops the wait.
 */
function holdFocusWhileLoading(heading: HTMLElement | null, body: HTMLElement | null): (() => void) | undefined {
	if (heading === null || body === null) return undefined;
	const given = document.activeElement;
	const loading = () => body.querySelector('[aria-busy="true"]') !== null;
	if (!loading()) return undefined;
	if (!(given instanceof HTMLElement) || given.closest(".kt-dialog-actions") === null) return undefined;
	// Only now: with it from the start, the browser would give the heading focus in every dialog.
	heading.tabIndex = -1;
	heading.focus();
	const loaded = new MutationObserver(() => {
		if (loading()) return;
		loaded.disconnect();
		if (document.activeElement === heading) (firstIn(body) ?? given).focus();
	});
	loaded.observe(body, { childList: true, subtree: true, attributeFilter: ["aria-busy"] });
	return () => loaded.disconnect();
}

export type DialogProps = {
	open: boolean;
	/** The dialog's heading, and its accessible name. */
	title: string;
	/** What it's about, under the heading. */
	children?: ReactNode;
	/** The buttons at its foot, the main one last. A submit button submits `onSubmit`. Absent: a close button in the
	 * heading's corner instead, for a dialog that only shows something. */
	actions?: ReactNode;
	/** A card's width (default), or `wide` for a dialog that shows a chart or a table. */
	width?: "card" | "wide";
	/** A 16px icon before the heading. */
	icon?: ReactNode;
	/** Controls at the heading's end, before its close button: a range to show. */
	toolbar?: ReactNode;
	/** Escape, the scrim or a Cancel button closed it. */
	onClose: () => void;
	/** Makes the dialog a form: Enter in a field, or a submit button, calls it. */
	onSubmit?: () => void;
};

/**
 * A modal dialog for a decision that can't wait in the page: confirming a delete, naming something. The browser's own
 * modal `<dialog>`, so it sits above everything, keeps focus inside, and Escape closes it. A click on the scrim
 * closes it too. Keep it short: a heading, a sentence or a field, and two buttons. One that is longer than the window
 * scrolls between its heading and its buttons. Closing it gives focus back to what opened it, or, where that has gone
 * (the row it deleted), to what is nearest to where it was.
 */
export function Dialog({
	open,
	title,
	children,
	actions,
	width = "card",
	icon,
	toolbar,
	onClose,
	onSubmit,
}: DialogProps) {
	const ref = useRef<HTMLDialogElement>(null);
	const titleId = useId();
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	const headingRef = useRef<HTMLHeadingElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	useScrollEdges(bodyRef, open);

	useEffect(() => {
		const dialog = ref.current;
		if (dialog === null || !open) return;
		const from = placeOf(document.activeElement);
		if (!dialog.open) dialog.showModal();
		const letGo = holdFocusWhileLoading(headingRef.current, bodyRef.current);
		// Run when it closes, and when it goes from the page still open, as a row's own dialog does with the row.
		return () => {
			letGo?.();
			if (dialog.open) dialog.close();
			restoreFocus(from);
		};
	}, [open]);

	useEffect(() => {
		const dialog = ref.current;
		if (dialog === null) return;
		// Escape closes the browser's dialog itself; the owner's state follows.
		const onCancel = (event: Event) => {
			event.preventDefault();
			onCloseRef.current();
		};
		dialog.addEventListener("cancel", onCancel);
		return () => dialog.removeEventListener("cancel", onCancel);
	}, []);

	const submit = (event: FormEvent) => {
		event.preventDefault();
		onSubmit?.();
	};

	const heading = (
		<h2
			ref={headingRef}
			id={titleId}
			className="kt-dialog-title m-0 min-w-0 flex-none truncate text-lg font-strong leading-tight outline-none"
		>
			{title}
		</h2>
	);
	const body = (
		<>
			{icon === undefined && toolbar === undefined && actions !== undefined ? (
				heading
			) : (
				// On a narrow screen the controls go under the heading rather than cutting it short.
				<div className="kt-dialog-head flex min-w-0 flex-none flex-wrap items-center gap-2">
					<span className="flex min-w-48 flex-1 items-center gap-2">
						{icon === undefined ? null : <span className="flex flex-none text-muted">{icon}</span>}
						{/* It gives way to the controls beside it, where alone it keeps its height. */}
						<span className="min-w-0">{heading}</span>
					</span>
					<span className="ml-auto flex flex-none items-center gap-2">
						{toolbar}
						{actions === undefined ? (
							<IconButton size="sm" variant="ghost" label="Close" icon={<CloseIcon />} onClick={onClose} />
						) : null}
					</span>
				</div>
			)}
			{children === undefined ? null : (
				<div ref={bodyRef} className={`${dialogBody} ${dialogScroll}`}>
					{children}
				</div>
			)}
			{actions === undefined ? null : (
				<div className="kt-dialog-actions mt-1 flex flex-none justify-end gap-2">{actions}</div>
			)}
		</>
	);

	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it already; the click is only for the scrim.
		<dialog
			ref={ref}
			className={`${dialogFrame} ${dialogWidth[width]}`}
			aria-labelledby={titleId}
			onClick={(event) => {
				// A click on the dialog element itself, not its content, is on the scrim.
				if (event.target === event.currentTarget) onClose();
			}}
		>
			{open ? (
				onSubmit === undefined ? (
					<div className={dialogContent}>{body}</div>
				) : (
					<form className={dialogContent} onSubmit={submit}>
						{body}
					</form>
				)
			) : null}
		</dialog>
	);
}
