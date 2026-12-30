import type { ReactNode } from "react";
import { type Status, statusLabel } from "../tokens/tokens.ts";
import "./status.css";

// Styled with Tailwind utilities (src/tokens/tailwind.css, docs/tailwind.md). The `kt-status-<status>` classes stay
// in status.css: they set --kt-status-current and --kt-status-current-soft, which these utilities read.

/**
 * The mark: the status colour in a small square, whose shape says something without the colour. Settled or working is
 * the plain square, waiting on a person is stood on its corner, failed is a triangle and nothing happening is hollow.
 */
const statusDot = "inline-block flex-none size-dot rounded-mark";
const statusShape: Readonly<Record<Status, string>> = {
	working: "bg-(--kt-status-current)",
	done: "bg-(--kt-status-current)",
	waiting: "rotate-45 bg-(--kt-status-current)",
	approval: "rotate-45 bg-(--kt-status-current)",
	error: "scale-125 bg-(--kt-status-current) [clip-path:polygon(50%_4%,100%_96%,0_96%)]",
	idle: "border border-(--kt-status-current)",
};

/** Working breathes (kt-pulse is in base.css), opacity only. */
const statusDotWorking = "animate-[kt-pulse_var(--kt-duration-pulse)_var(--kt-ease-breathe)_infinite]";

/**
 * The status as a small mark in its colour and shape. Pulses only while working, the one status where something is happening. Give it a
 * label when nothing beside it says the status in words.
 */
export function StatusDot({ status, label }: { status: Status; label?: string }) {
	return (
		<span
			className={`kt-status-dot kt-status-${status} ${statusDot} ${statusShape[status]}${status === "working" ? ` ${statusDotWorking}` : ""}`}
			{...(label === undefined ? { "aria-hidden": true } : { role: "img", "aria-label": label })}
		/>
	);
}

/** The words with their dot. The dot sits on the words' baseline, then moves up onto the middle of their capitals. */
const statusLabelClass =
	"inline-flex min-w-0 items-baseline gap-1.5 text-sm leading-tight whitespace-nowrap text-(--kt-status-current) [&>.kt-status-dot]:translate-y-(--kt-on-cap)";

/**
 * A status in words with its dot: "Working", "Needs approval". The words default to the status's own label; pass
 * children to say something more specific ("Working for 3m").
 */
export function StatusLabel({
	status,
	children,
	quiet = false,
}: {
	status: Status;
	children?: ReactNode;
	/**
	 * The dot alone in the status's colour and the words in muted text: for a list where most rows are settled, so the
	 * colour of the many doesn't drown the one that needs attention.
	 */
	quiet?: boolean;
}) {
	return (
		<span className={`kt-status-label kt-status-${status} ${statusLabelClass}${quiet ? " text-muted!" : ""}`}>
			<StatusDot status={status} />
			<span>{children ?? statusLabel[status]}</span>
		</span>
	);
}

export type BadgeTone = "neutral" | "accent" | Status;

/** The pill. Its words are trimmed to their capitals and centred in it, so they look centred in any font. */
const badgeBase =
	"inline-flex h-[calc(var(--kt-control-xs)_-_var(--kt-step-1_5))] flex-none items-center rounded-sm px-2 text-xs font-medium leading-none whitespace-nowrap";

/** Each tone's tint and text colour; a status tone reads its status's colours from the kt-status class. */
const badgeTones = {
	neutral: "kt-badge-neutral bg-active text-muted",
	accent: "kt-badge-accent bg-accent-soft text-accent-text",
	status: "bg-(--kt-status-current-soft) text-(--kt-status-current)",
} as const;

/**
 * A short tag on a value or a row: "Proposed", "Approved", "Read only". Sentence case, one or two words. Not a
 * status indicator for a whole session (use StatusLabel) and never a button.
 */
export function Badge({ tone = "neutral", children }: { tone?: BadgeTone; children: ReactNode }) {
	const toneClass =
		tone === "neutral" || tone === "accent" ? badgeTones[tone] : `kt-status-${tone} ${badgeTones.status}`;
	return (
		<span className={`kt-badge ${badgeBase} ${toneClass}`}>
			<span className="kt-badge-text [text-box:trim-both_cap_alphabetic]">{children}</span>
		</span>
	);
}
