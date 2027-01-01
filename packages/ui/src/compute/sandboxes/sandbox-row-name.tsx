// A sandbox's name in its row of the table: a link to its page, or a field to rename it in.

import { IconButton } from "../../primitives/button.tsx";
import { CopyButton } from "../../primitives/controls.tsx";
import { PencilIcon } from "../../primitives/icons.tsx";
import { Tooltip } from "../../primitives/tooltip.tsx";
import type { Sandbox } from "../compute-model.ts";
import { isPlaceholder } from "../live-sandboxes.ts";
import { NameField } from "./sandbox-rename.tsx";
import type { LinkClick, RowActions, RowCalls } from "./sandbox-row-actions.tsx";
import { IdButton, SandboxFacts } from "./sandbox-row-cells.tsx";

/** The longest name, in characters, with room for its ID beside it: a longer one has the ID's room too. */
const NAME_BESIDE_ID = 22;

/**
 * Shown under the pointer or keyboard focus on the row, and taking its room only then: beside a name, which has it the
 * rest of the time, and always on a touch screen, where ⋯ has Rename and the sandbox's page its ID.
 */
const inHover = "hidden pointer-fine:group-hover/row:flex pointer-fine:group-focus-within/row:flex";

/**
 * The name, a link to its page, truncated, with what the row leaves out in its tooltip, and its ID where there's room.
 * A pencil shows beside it under the pointer or in focus and turns it into a field: Enter or leaving it renames, Escape
 * doesn't. Where the ID has no room, a button to copy it shows with the pencil.
 */
export function NameCell({
	sandbox,
	creator,
	now,
	href,
	onLink,
	ready,
	calls,
	actions: { renaming, rename, renamed },
}: {
	sandbox: Sandbox;
	creator: string | undefined;
	now: number;
	/** It has its buttons, for a pointer over the row or focus in it. */
	ready: boolean;
	href: string | undefined;
	onLink: (event: LinkClick) => void;
	calls: RowCalls;
	actions: Pick<RowActions, "renaming" | "rename" | "renamed">;
}) {
	if (renaming) {
		return (
			<span className="relative z-1 block min-w-0 flex-1">
				<NameField sandbox={sandbox} calls={calls} onEnd={renamed} className="h-control-xs py-0" />
			</span>
		);
	}
	const pending = isPlaceholder(sandbox.id);
	const idShown = sandbox.name.length <= NAME_BESIDE_ID;
	const name =
		href === undefined ? (
			<span className="block truncate font-medium text-fg">{sandbox.name}</span>
		) : (
			<a
				className="kt-focusable relative z-1 block truncate font-medium text-fg no-underline hover:underline"
				href={href}
				onClick={onLink}
			>
				{sandbox.name}
			</a>
		);
	return (
		<span className="flex min-w-0 flex-1 items-center gap-2">
			<span className="flex min-w-0">
				<Tooltip content={<SandboxFacts sandbox={sandbox} creator={creator} now={now} />}>{name}</Tooltip>
			</span>
			{pending || !ready ? null : (
				<span className={`relative z-1 flex-none gap-0.5 ${inHover}`}>
					{calls.source.rename === undefined || sandbox.state === "lost" ? null : (
						<IconButton
							size="xs"
							variant="ghost"
							label={`Rename ${sandbox.name}`}
							icon={<PencilIcon size="sm" />}
							onClick={rename}
						/>
					)}
					<span {...(idShown ? { "data-below": "wide" } : {})}>
						<CopyButton text={sandbox.id} label={`Copy ${sandbox.name}'s ID`} iconOnly size="xs" variant="ghost" />
					</span>
				</span>
			)}
			{pending || !idShown ? null : (
				<span className="relative z-1 ml-auto flex-none" data-from="wide">
					<IdButton sandbox={sandbox} />
				</span>
			)}
		</span>
	);
}
