// A sandbox's or a saved snapshot's base image when a newer one is out: a small badge, amber, or red when the newer
// one has security fixes, with the versions and how far behind it is in its tooltip. The Sandboxes list, a sandbox's
// page and the Snapshots page show the same one. Kantel never patches a running sandbox; it moves to the latest base
// when it restarts on it, and a snapshot only by saving a new one.

import { agoText, plural } from "../primitives/format.ts";
import { AlertIcon } from "../primitives/icons.tsx";
import { Badge } from "../primitives/status.tsx";
import { TipMark } from "../primitives/tooltip.tsx";
import type { SandboxBase } from "./compute-model.ts";

/** "6 days, 3 versions behind", "1 version behind", "under a day behind". */
export function behindText(behind: { readonly days: number; readonly versions: number }): string {
	const parts = [
		...(behind.days > 0 ? [plural(behind.days, "day")] : []),
		...(behind.versions > 0 ? [plural(behind.versions, "version")] : []),
	];
	return parts.length === 0 ? "under a day behind" : `${parts.join(", ")} behind`;
}

/** What it says for itself, and to a screen reader: what its colour does. */
export const baseOutdatedLabel = (base: SandboxBase): string =>
	base.security === true ? "Base outdated, with security fixes waiting" : "Base outdated";

/**
 * The badge's tooltip: "Base outdated. On 2026.10.29.809; the latest is 2026.11.04.812, built 3h ago (6 days, 3 versions behind).
 * Restart on latest to move it." For a snapshot, what that means for sandboxes started from it.
 */
export function baseOutdatedTitle(
	base: SandboxBase,
	subject: "sandbox" | "snapshot" = "sandbox",
	now?: number,
): string {
	const on = `On ${base.version ?? `an older ${base.image}`}`;
	const latest =
		base.latest === undefined
			? "a newer version is out"
			: `the latest is ${base.latest.version}${now === undefined ? "" : `, built ${agoText(base.latest.builtAt, now)}`}`;
	const behind = base.behind === undefined ? "" : ` (${behindText(base.behind)})`;
	const next =
		subject === "sandbox"
			? "Restart on latest to move it."
			: "Sandboxes started from it start on the old base. Save a new snapshot from a sandbox restarted on latest to refresh it.";
	return `${baseOutdatedLabel(base)}. ${on}; ${latest}${behind}. ${next}`;
}

/**
 * "Base outdated", amber, or red when the newer base has security fixes, as its name says too, with the versions in its
 * tooltip. Nothing for a base that's current, or none. Not inside a link (`TipMark`).
 */
export function BaseOutdatedBadge({
	base,
	now,
	subject = "sandbox",
	compact = false,
}: {
	base: SandboxBase | undefined;
	/** The time, for how long ago the latest was built. */
	now?: number;
	/** What is on the base: a snapshot's tooltip says what happens to sandboxes started from it. */
	subject?: "sandbox" | "snapshot";
	/** A mark alone, for a list's row. */
	compact?: boolean;
}) {
	if (base?.outdated !== true) return null;
	const security = base.security === true;
	return (
		<TipMark
			label={baseOutdatedLabel(base)}
			content={baseOutdatedTitle(base, subject, now)}
			className={`kt-base-outdated ${compact ? (security ? "text-status-error" : "text-status-approval") : ""}`}
		>
			{compact ? <AlertIcon size="sm" /> : <Badge tone={security ? "error" : "approval"}>Base outdated</Badge>}
		</TipMark>
	);
}
