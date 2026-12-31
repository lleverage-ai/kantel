// A sandbox's name in its row of the table: a link to its page, or a field to rename it in.

import { type ChangeEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import { IconButton } from "../primitives/button.tsx";
import { CopyButton, inputClass } from "../primitives/controls.tsx";
import { focusLost } from "../primitives/focus.ts";
import { PencilIcon } from "../primitives/icons.tsx";
import { Tooltip } from "../primitives/tooltip.tsx";
import type { Sandbox } from "./compute-model.ts";
import { isPlaceholder } from "./live-sandboxes.ts";
import { typedName } from "./new-sandbox-form.ts";
import { messageOf } from "./parts.tsx";
import type { LinkClick, RowCalls } from "./sandbox-row-actions.tsx";
import { IdButton, SandboxFacts } from "./sandbox-row-cells.tsx";

/** The longest name, in characters, with room for its ID beside it: a longer one has the ID's room too. */
const NAME_BESIDE_ID = 22;

/**
 * Shown under the pointer or keyboard focus on the row, and taking its room only then: beside a name, which has it the
 * rest of the time, and always on a touch screen, where ⋯ has Rename and the sandbox's page its ID.
 */
const inHover = "hidden pointer-fine:group-hover/row:flex pointer-fine:group-focus-within/row:flex";

/** Renaming it in place while `editing`: its draft, saved by Enter or leaving the field. */
function useRename(sandbox: Sandbox, calls: RowCalls, editing: boolean, setEditing: (editing: boolean) => void) {
	const [draft, setDraft] = useState(sandbox.name);
	const [busy, setBusy] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	const link = useRef<HTMLSpanElement>(null);
	const { rename } = calls.source;
	const edited = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only opening the field starts it from the name; a read while someone types doesn't.
	useEffect(() => {
		if (editing) {
			setDraft(sandbox.name);
			// After the menu that asked for it has given its button focus back.
			requestAnimationFrame(() => input.current?.select());
		}
		// The field had focus and is gone: its name takes it.
		else if (edited.current && focusLost()) link.current?.querySelector("a")?.focus();
		edited.current = editing;
	}, [editing]);
	const save = async () => {
		const name = draft.trim();
		if (rename === undefined || busy) return;
		if (name === "" || name === sandbox.name) {
			setEditing(false);
			return;
		}
		setBusy(true);
		calls.onNotice(undefined);
		try {
			const since = calls.asked(sandbox.id);
			calls.onChange(await rename(sandbox.id, name), sandbox.id, since);
			setEditing(false);
		} catch (caught) {
			calls.onNotice({ level: "error", text: messageOf(caught, `Kantel couldn't rename ${sandbox.name}. Try again.`) });
			input.current?.focus();
		} finally {
			setBusy(false);
		}
	};
	/** What the field has while it's open. */
	const field = {
		ref: input,
		value: draft,
		// Not disabled, which would take its focus.
		readOnly: busy,
		onChange: (event: ChangeEvent<HTMLInputElement>) => setDraft(typedName(event.currentTarget.value)),
		onKeyDown: (event: KeyboardEvent) => {
			if (event.key === "Enter") {
				event.preventDefault();
				void save();
			} else if (event.key === "Escape") {
				event.preventDefault();
				setDraft(sandbox.name);
				setEditing(false);
			}
		},
		onBlur: () => void save(),
	};
	return { link, field };
}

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
	editing,
	setEditing,
	ready,
	calls,
}: {
	sandbox: Sandbox;
	creator: string | undefined;
	now: number;
	/** It has its buttons, for a pointer over the row or focus in it. */
	ready: boolean;
	/** Its name is a field, from the pencil or the row's Rename. */
	editing: boolean;
	setEditing: (editing: boolean) => void;
	href: string | undefined;
	onLink: (event: LinkClick) => void;
	calls: RowCalls;
}) {
	const { link, field } = useRename(sandbox, calls, editing, setEditing);
	if (editing) {
		return (
			<span className="relative z-1 block min-w-0 flex-1">
				<input
					{...field}
					className={`${inputClass} h-control-xs py-0 font-medium`}
					aria-label={`New name for ${sandbox.name}`}
					spellCheck={false}
					autoCapitalize="off"
					title="Enter renames it, and its address stays. Escape leaves it."
				/>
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
			<span ref={link} className="flex min-w-0">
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
							onClick={() => setEditing(true)}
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
