import {
	type KeyboardEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { IconButton } from "./button.tsx";
import { MenuCheckIcon, MenuChevronIcon } from "./lucide.tsx";
import "./menu.css";

// Styled with Tailwind utilities (src/tokens/tailwind.css, docs/tailwind.md).

/*
 * A menu behind an icon button, after Claude.ai's sidebar menus: a raised panel floating over the page, rows with a
 * Lucide icon, the label and a one-key shortcut at the end, lines between groups, and settings whose options open to
 * the side. It is on the page's body, so it is placed with fixed coordinates the component measures.
 */

/** The layer on the page's body that the menu and its submenu are placed in. */
const layerClass = "kt-menu-layer kt-theme fixed top-0 left-0 z-(--kt-z-overlay) size-0";

/**
 * A menu panel, and a submenu's. Its widths are the content's, its padding outside them (`box-content`), as it has
 * always been: it is on the body, outside `kt-app`, where nothing was border-box before preflight.
 */
const panelClass =
	"fixed box-content flex max-w-[calc(100vw_-_var(--kt-step-4))] min-w-menu flex-col rounded-panel bg-raised p-1 font-sans text-md leading-tight text-fg shadow-float";

/*
 * A row. A line and its padding make it a control's height; a min-height would leave the baseline-aligned row high.
 * The row under the pointer or the keys is lit: the pointer moves focus, so one row is lit at a time. Its icons sit
 * on the label's baseline, then move up onto the middle of its capitals (--kt-on-cap), as a list row's do: centred on
 * the line box they'd sit low.
 */
const itemClass =
	"flex cursor-pointer items-baseline gap-2.5 rounded-sm border-0 bg-transparent px-2 py-1.5 text-left [font-family:inherit] [font-feature-settings:inherit] [font-size:inherit] [font-weight:inherit] leading-normal whitespace-nowrap outline-none focus:bg-hover disabled:cursor-default disabled:text-disabled aria-expanded:bg-hover [&>.kt-icon]:-mt-icon-md [&>.kt-icon]:translate-y-(--kt-on-cap)";

/** An icon slot before the label, or the tick slot after it: one line of the label's type, the icon pulled onto it. */
const onLabelLine = "inline-flex items-baseline [&>.kt-icon]:-mt-icon-md [&>.kt-icon]:translate-y-(--kt-on-cap)";

const labelClass = "kt-menu-item-label min-w-0 flex-1 overflow-hidden text-ellipsis";

/** The shortcut or the chosen value, at the row's end. */
const endClass = "ml-auto flex-none pl-3 text-sm text-faint";

/** The chosen option's tick, in an icon-wide slot at the row's end. */
const checkClass = `kt-menu-item-check ml-auto w-icon-md justify-center text-fg ${onLabelLine}`;

/** A line between groups. */
const separatorClass = "kt-menu-separator mx-2 my-1 h-(--kt-hairline) border-0 bg-border";

/** One of a `choices` entry's options. */
export type MenuChoice = {
	readonly value: string;
	readonly label: string;
	/** A few muted words at its end, before the tick: how many it would leave. */
	readonly detail?: string;
};

/**
 * What a menu holds: actions, lines between groups of them, and settings whose options open to the side (Claude's
 * "Status: Active", "Sort by: Last activity").
 */
export type MenuEntry =
	| {
			readonly kind: "item";
			readonly id: string;
			readonly label: string;
			/** A 16px icon before the label: a Lucide icon from `lucide.tsx`. */
			readonly icon?: ReactNode;
			/** One key that chooses the item while the menu is open, shown at the row's end: "P" for Pin. */
			readonly shortcut?: string;
			/** The action destroys something: red, and last. */
			readonly danger?: boolean;
			readonly disabled?: boolean;
			/** A few muted words at the row's end, before any tick: an account's role. */
			readonly detail?: string;
			/** Makes the row one of a set where one is current: a tick at its end when true, the slot kept when false. */
			readonly checked?: boolean;
			readonly onSelect: () => void;
	  }
	| { readonly kind: "separator"; readonly id: string }
	/** Words that aren't a choice, at the top of a menu: who is signed in, over their own menu. */
	| { readonly kind: "label"; readonly id: string; readonly label: string; readonly detail?: string }
	| {
			readonly kind: "choices";
			readonly id: string;
			readonly label: string;
			readonly choices: readonly MenuChoice[];
			/** The chosen option's value, shown muted on the row and ticked in its submenu. */
			readonly value: string;
			readonly onChoose: (value: string) => void;
	  };

export type MenuProps = {
	/** What the trigger does, for its accessible name and tooltip: "Session actions", "Filter sessions". */
	label: string;
	entries: readonly MenuEntry[];
	size?: "xs" | "sm";
	/** Which edge of the trigger the menu lines up with. */
	align?: "start" | "end";
	/** Told when the menu opens and closes. */
	onOpenChange?: (open: boolean) => void;
	/** Open on mount, for a story or a test. */
	defaultOpen?: boolean;
} & (
	| {
			/** The trigger's icon. */
			icon: ReactNode;
			trigger?: undefined;
			triggerClassName?: undefined;
	  }
	| {
			icon?: undefined;
			/**
			 * What the trigger shows in place of the icon button, such as the current account: the trigger is then a plain
			 * button holding this, styled by `triggerClassName`, and named by what it holds (`label` still names the menu).
			 */
			trigger: ReactNode;
			triggerClassName?: string;
	  }
);

/** Room kept between the menu and the window's edges, and between the menu and what opened it. */
const EDGE = 8;
const GAP = 4;

type Place = { readonly top: number; readonly left: number };

/** Where a panel of `size` goes beside `anchor`: below it (or above when there's no room), or to its side. */
function placeBelow(anchor: DOMRect, size: DOMRect, align: "start" | "end"): Place {
	const left = align === "end" ? anchor.right - size.width : anchor.left;
	let top = anchor.bottom + GAP;
	if (top + size.height > window.innerHeight - EDGE) top = Math.max(EDGE, anchor.top - GAP - size.height);
	return { top, left: Math.min(Math.max(EDGE, left), window.innerWidth - size.width - EDGE) };
}

function placeBeside(row: DOMRect, panel: DOMRect, size: DOMRect): Place {
	let left = panel.right + GAP;
	if (left + size.width > window.innerWidth - EDGE) left = Math.max(EDGE, panel.left - GAP - size.width);
	const top = Math.min(Math.max(EDGE, row.top - GAP), window.innerHeight - size.height - EDGE);
	return { top, left };
}

const itemsIn = (panel: HTMLElement | null) => [
	...(panel?.querySelectorAll<HTMLButtonElement>("[role^=menuitem]:not(:disabled)") ?? []),
];

/**
 * A menu behind an icon button, after Claude.ai's sidebar menus: a "…" on a session row, the filter by Recents. Its
 * rows are actions with a Lucide icon and a one-key shortcut shown at the end (pressing the key while the menu is open
 * chooses it), lines between groups, and settings whose options open in a submenu to the side. It floats above
 * everything (a portal on the page's body), so a scrolling or clipped list never cuts it off.
 *
 * Keys: Up and Down move, Right or Enter opens a submenu and Left or Escape closes it, Enter or Space chooses, Escape
 * closes and gives focus back to the trigger, Tab closes. A pointer down outside, a scroll or a resize closes it.
 */
export function Menu({
	label,
	icon,
	trigger: triggerContent,
	triggerClassName,
	entries,
	size = "xs",
	align = "start",
	onOpenChange,
	defaultOpen = false,
}: MenuProps) {
	const [open, setOpenState] = useState(defaultOpen);
	const [sub, setSub] = useState<string>();
	const [place, setPlace] = useState<Place>();
	const [subPlace, setSubPlace] = useState<Place>();
	const trigger = useRef<HTMLButtonElement>(null);
	const layer = useRef<HTMLDivElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	const subPanel = useRef<HTMLDivElement>(null);
	const menuId = useId();

	const onOpenChangeRef = useRef(onOpenChange);
	onOpenChangeRef.current = onOpenChange;
	const setOpen = useCallback((next: boolean) => {
		setOpenState(next);
		if (!next) {
			setSub(undefined);
			setPlace(undefined);
			setSubPlace(undefined);
		}
		onOpenChangeRef.current?.(next);
	}, []);

	useEffect(() => {
		if (defaultOpen) onOpenChangeRef.current?.(true);
	}, [defaultOpen]);

	// Placed once it has a size, beside the trigger.
	useLayoutEffect(() => {
		if (!open || trigger.current === null || panel.current === null) return;
		setPlace(placeBelow(trigger.current.getBoundingClientRect(), panel.current.getBoundingClientRect(), align));
	}, [open, align]);

	// Then focused on its first row, once it is shown: a hidden panel's rows can't take focus.
	const placed = place !== undefined;
	useLayoutEffect(() => {
		if (placed) itemsIn(panel.current)[0]?.focus({ preventScroll: true });
	}, [placed]);

	// A submenu goes beside its row, focused on the chosen option.
	useLayoutEffect(() => {
		if (sub === undefined || panel.current === null || subPanel.current === null) return;
		const row = panel.current.querySelector<HTMLElement>(`[data-entry="${CSS.escape(sub)}"]`);
		if (row === null) return;
		setSubPlace(
			placeBeside(
				row.getBoundingClientRect(),
				panel.current.getBoundingClientRect(),
				subPanel.current.getBoundingClientRect(),
			),
		);
	}, [sub]);

	// A pointer down outside, a scroll of anything else or a resize closes it: it would float away from its trigger.
	useEffect(() => {
		if (!open) return;
		const inside = (target: EventTarget | null) =>
			target instanceof Node && (trigger.current?.contains(target) || layer.current?.contains(target));
		const onPointer = (event: PointerEvent) => {
			if (!inside(event.target)) setOpen(false);
		};
		const onScroll = (event: Event) => {
			if (!inside(event.target)) setOpen(false);
		};
		const onResize = () => setOpen(false);
		document.addEventListener("pointerdown", onPointer);
		document.addEventListener("scroll", onScroll, true);
		window.addEventListener("resize", onResize);
		return () => {
			document.removeEventListener("pointerdown", onPointer);
			document.removeEventListener("scroll", onScroll, true);
			window.removeEventListener("resize", onResize);
		};
	}, [open, setOpen]);

	const close = () => {
		setOpen(false);
		trigger.current?.focus({ preventScroll: true });
	};

	const select = (entry: Extract<MenuEntry, { kind: "item" }>) => {
		if (entry.disabled) return;
		close();
		entry.onSelect();
	};

	const openSub = (id: string, focus: boolean) => {
		setSub(id);
		if (!focus) return;
		// Focus moves in once the submenu has rendered: the chosen option, else the first.
		requestAnimationFrame(() => {
			const options = itemsIn(subPanel.current);
			(options.find((option) => option.getAttribute("aria-checked") === "true") ?? options[0])?.focus({
				preventScroll: true,
			});
		});
	};

	const closeSub = () => {
		const id = sub;
		setSub(undefined);
		setSubPlace(undefined);
		panel.current?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(id ?? "")}"]`)?.focus({ preventScroll: true });
	};

	const onKey = (event: KeyboardEvent<HTMLDivElement>, level: "menu" | "sub") => {
		const items = itemsIn(level === "menu" ? panel.current : subPanel.current);
		const index = items.indexOf(document.activeElement as HTMLButtonElement);
		const focusAt = (next: number) => items[(next + items.length) % items.length]?.focus({ preventScroll: true });
		switch (event.key) {
			case "ArrowDown":
				event.preventDefault();
				focusAt(index + 1);
				return;
			case "ArrowUp":
				event.preventDefault();
				focusAt(index - 1);
				return;
			case "Home":
				event.preventDefault();
				focusAt(0);
				return;
			case "End":
				event.preventDefault();
				focusAt(items.length - 1);
				return;
			case "ArrowRight": {
				const id = (document.activeElement as HTMLElement | null)?.dataset.choices;
				if (level === "menu" && id !== undefined) {
					event.preventDefault();
					openSub(id, true);
				}
				return;
			}
			case "ArrowLeft":
				if (level === "sub") {
					event.preventDefault();
					closeSub();
				}
				return;
			case "Escape":
				event.preventDefault();
				event.stopPropagation();
				if (level === "sub") closeSub();
				else close();
				return;
			case "Tab":
				event.preventDefault();
				setOpen(false);
				trigger.current?.focus({ preventScroll: true });
				return;
		}
		// A row's one-key shortcut, without modifiers, whichever level has focus.
		if (event.key.length !== 1 || event.metaKey || event.ctrlKey || event.altKey) return;
		const key = event.key.toLowerCase();
		const entry = entries.find(
			(candidate): candidate is Extract<MenuEntry, { kind: "item" }> =>
				candidate.kind === "item" && candidate.shortcut?.toLowerCase() === key,
		);
		if (entry === undefined) return;
		event.preventDefault();
		event.stopPropagation();
		select(entry);
	};

	const onTriggerKey = (event: KeyboardEvent<HTMLButtonElement>) => {
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			setOpen(true);
		}
	};

	const subEntry = entries.find(
		(entry): entry is Extract<MenuEntry, { kind: "choices" }> => entry.kind === "choices" && entry.id === sub,
	);

	const menu = (
		<div ref={layer} className={layerClass}>
			<div
				ref={panel}
				id={menuId}
				role="menu"
				aria-label={label}
				className={`kt-menu ${panelClass}`}
				style={place === undefined ? { visibility: "hidden" } : { top: place.top, left: place.left }}
				onKeyDown={(event) => onKey(event, "menu")}
			>
				{entries.map((entry) => {
					if (entry.kind === "separator") return <hr key={entry.id} className={separatorClass} />;
					if (entry.kind === "label") {
						return (
							<div key={entry.id} className="kt-menu-label flex min-w-0 flex-col gap-0.5 px-2 pt-1.5 pb-1">
								<span className="truncate font-strong">{entry.label}</span>
								{entry.detail === undefined ? null : (
									<span className="truncate text-sm text-faint">{entry.detail}</span>
								)}
							</div>
						);
					}
					if (entry.kind === "choices") {
						const chosen = entry.choices.find((choice) => choice.value === entry.value);
						return (
							<button
								key={entry.id}
								type="button"
								role="menuitem"
								tabIndex={-1}
								aria-haspopup="menu"
								aria-expanded={sub === entry.id}
								data-entry={entry.id}
								data-choices={entry.id}
								className={`kt-menu-item kt-menu-item-choices ${itemClass} text-inherit`}
								onClick={() => openSub(entry.id, true)}
								onPointerMove={(event) => {
									event.currentTarget.focus({ preventScroll: true });
									if (sub !== entry.id) openSub(entry.id, false);
								}}
							>
								<span className={labelClass}>{entry.label}</span>
								<span className={`kt-menu-item-value ${endClass}`}>{chosen?.label}</span>
								<MenuChevronIcon className="kt-menu-item-chevron text-faint" />
							</button>
						);
					}
					return (
						<button
							key={entry.id}
							type="button"
							role={entry.checked === undefined ? "menuitem" : "menuitemradio"}
							{...(entry.checked === undefined ? {} : { "aria-checked": entry.checked })}
							tabIndex={-1}
							disabled={entry.disabled}
							data-entry={entry.id}
							{...(entry.shortcut === undefined ? {} : { "aria-keyshortcuts": entry.shortcut.toUpperCase() })}
							className={`kt-menu-item${entry.danger ? " kt-menu-item-danger text-status-error" : " text-inherit"} ${itemClass}`}
							onClick={() => select(entry)}
							onPointerMove={(event) => {
								event.currentTarget.focus({ preventScroll: true });
								if (sub !== undefined) setSub(undefined);
							}}
						>
							{entry.icon === undefined ? null : (
								<span
									className={`kt-menu-item-icon flex-none ${onLabelLine} ${entry.danger ? "text-status-error" : "text-muted"}`}
								>
									{entry.icon}
								</span>
							)}
							<span className={labelClass}>{entry.label}</span>
							{entry.detail === undefined ? null : (
								<span className={`kt-menu-item-detail ${endClass}`}>{entry.detail}</span>
							)}
							{entry.shortcut === undefined ? null : (
								<span className={`kt-menu-item-shortcut ${endClass}`} aria-hidden="true">
									{entry.shortcut.toUpperCase()}
								</span>
							)}
							{entry.checked === undefined ? null : (
								<span className={checkClass}>{entry.checked ? <MenuCheckIcon /> : null}</span>
							)}
						</button>
					);
				})}
			</div>
			{subEntry === undefined ? null : (
				<div
					ref={subPanel}
					role="menu"
					aria-label={subEntry.label}
					className={`kt-menu kt-menu-sub ${panelClass}`}
					style={subPlace === undefined ? { visibility: "hidden" } : { top: subPlace.top, left: subPlace.left }}
					onKeyDown={(event) => onKey(event, "sub")}
				>
					{subEntry.choices.map((choice) => (
						<button
							key={choice.value}
							type="button"
							role="menuitemradio"
							tabIndex={-1}
							aria-checked={choice.value === subEntry.value}
							className={`kt-menu-item ${itemClass} text-inherit`}
							onClick={() => {
								subEntry.onChoose(choice.value);
								closeSub();
							}}
							onPointerMove={(event) => event.currentTarget.focus({ preventScroll: true })}
						>
							<span className={labelClass}>{choice.label}</span>
							{choice.detail === undefined ? null : (
								<span className={`kt-menu-item-detail ${endClass}`}>{choice.detail}</span>
							)}
							<span className={checkClass}>{choice.value === subEntry.value ? <MenuCheckIcon /> : null}</span>
						</button>
					))}
				</div>
			)}
		</div>
	);

	const triggerProps = {
		ref: trigger,
		"aria-haspopup": "menu" as const,
		"aria-expanded": open,
		...(open ? { "aria-controls": menuId } : {}),
		onClick: () => setOpen(!open),
		onKeyDown: onTriggerKey,
	};

	return (
		<>
			{triggerContent === undefined ? (
				<IconButton
					{...triggerProps}
					variant="ghost"
					size={size}
					label={label}
					icon={icon}
					className="kt-menu-trigger"
				/>
			) : (
				<button
					{...triggerProps}
					type="button"
					className={`kt-menu-trigger kt-focusable${triggerClassName ? ` ${triggerClassName}` : ""}`}
				>
					{triggerContent}
				</button>
			)}
			{open && typeof document !== "undefined" ? createPortal(menu, document.body) : null}
		</>
	);
}
