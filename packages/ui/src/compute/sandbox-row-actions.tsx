// What a row of the sandboxes list can do, on either width: its buttons' calls, its links and its ⋯ menu.

import { type MouseEvent, useEffect, useRef, useState } from "react";
import { focusLost } from "../primitives/focus.ts";
import { PencilIcon, PlusIcon, StopIcon } from "../primitives/icons.tsx";
import { EllipsisIcon, PauseIcon } from "../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../primitives/menu.tsx";
import { type Sandbox, sandboxActions } from "./compute-model.ts";
import { isPlaceholder } from "./live-sandboxes.ts";
import { ACTING_STATES, messageOf } from "./parts.tsx";
import { noteRunAsked } from "./run-requests.ts";
import { type SandboxMenuCalls, useSandboxMenu } from "./sandbox-actions.tsx";

/** A view of one sandbox's page that a row links to. */
export type SandboxRowView = "overview" | "desktop" | "browser";

/** A row's calls: its menu's, and those of its links, its chart and New like this. */
export interface RowCalls extends SandboxMenuCalls {
	/** What to pass `onChange` with a call's answer, read as the call is made, so a later change to it wins. */
	readonly asked: (id: string) => number;
	readonly sandboxHref?: ((sandboxId: string, view?: SandboxRowView) => string) | undefined;
	readonly navigate?: ((path: string) => void) | undefined;
	/** Opens a sandbox's metrics dialog. */
	readonly onMetrics?: ((id: string) => void) | undefined;
	/** Opens New sandbox set as this one is. */
	readonly onLike?: ((box: Sandbox) => void) | undefined;
}

/** The click on an anchor, as much of it as `follow` reads. */
export type LinkClick = Pick<
	MouseEvent<HTMLAnchorElement>,
	"button" | "metaKey" | "ctrlKey" | "shiftKey" | "preventDefault"
> & {
	readonly currentTarget: Pick<HTMLAnchorElement, "getAttribute">;
};

/** Follows a link in the app without reloading, unless it's a modified click (a new tab). */
const follow = (navigate: ((path: string) => void) | undefined) => (event: LinkClick) => {
	if (navigate === undefined || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
	event.preventDefault();
	navigate(event.currentTarget.getAttribute("href") ?? "");
};

/** What a row can do: its buttons, and what its state says while one is on its way. */
export function useRowActions(sandbox: Sandbox, calls: RowCalls) {
	const { source, onChange, asked, onNotice } = calls;
	const row = useRef<HTMLElement | null>(null);
	const [busy, setBusy] = useState<keyof typeof ACTING_STATES>();
	const pending = isPlaceholder(sandbox.id);
	const can = sandboxActions(sandbox.state, sandbox.unresponsive !== undefined, sandbox.hostUnreachable === true);

	// A button that goes once it has worked (Recover, Resume) leaves focus on nothing: the row's menu, or its link, has it.
	const regain = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a change of state is what takes the button away.
	useEffect(() => {
		if (!regain.current || !focusLost()) return;
		row.current?.querySelector<HTMLElement>(".kt-menu-trigger, a[href]:not([tabindex='-1'])")?.focus();
		regain.current = false;
	}, [sandbox.state, sandbox.unresponsive]);

	const act = async (what: keyof typeof ACTING_STATES) => {
		if (busy !== undefined) return;
		setBusy(what);
		onNotice(undefined);
		regain.current = true;
		try {
			// As the menu's: an answer overtaken by a later change to it (a Delete) is dropped.
			const since = asked(sandbox.id);
			noteRunAsked(sandbox.id);
			const box = await source[what](sandbox.id);
			onChange(box, box.id, since);
		} catch (caught) {
			regain.current = false;
			onNotice({ level: "error", text: messageOf(caught, `Kantel couldn't ${what} ${sandbox.name}. Try again.`) });
		} finally {
			setBusy(undefined);
		}
	};
	const { sandboxHref } = calls;
	const href =
		pending || sandboxHref === undefined ? undefined : (view?: SandboxRowView) => sandboxHref(sandbox.id, view);
	const onLink = follow(calls.navigate);
	// While one of these is on its way its state says what it does, as the sandbox's page does.
	const shown = busy === undefined ? sandbox : { state: ACTING_STATES[busy] };
	return { row, shown, busy, pending, can, act, href, onLink };
}

export type RowActions = ReturnType<typeof useRowActions>;

/** A row's ⋯: Stop, Pause, New like this, Rename and the sandbox menu's own, with their dialogs. */
export function RowMenu({
	sandbox,
	calls,
	actions: { can, busy, act },
	onRename,
}: {
	sandbox: Sandbox;
	calls: RowCalls;
	actions: RowActions;
	onRename?: () => void;
}) {
	const { source, onLike } = calls;
	const menu = useSandboxMenu(sandbox, calls);
	const lost = sandbox.state === "lost";
	const entries: MenuEntry[] = [
		...(lost
			? []
			: [
					{
						kind: "item" as const,
						id: "stop",
						label: "Stop",
						icon: <StopIcon size="sm" />,
						// Stop and Pause wait for one of the row's calls on its way.
						disabled: !can.stop || busy !== undefined,
						onSelect: () => void act("stop"),
					},
					...(sandbox.pausable === true
						? [
								{
									kind: "item" as const,
									id: "pause",
									label: "Pause",
									icon: <PauseIcon size="sm" />,
									disabled: !can.pause || busy !== undefined,
									onSelect: () => void act("pause"),
								},
							]
						: []),
					{ kind: "separator" as const, id: "sep-stop" },
				]),
		...(onLike === undefined
			? []
			: [
					{
						kind: "item" as const,
						id: "like",
						label: "New like this",
						icon: <PlusIcon size="sm" />,
						onSelect: () => onLike(sandbox),
					},
				]),
		...(onRename === undefined || source.rename === undefined || lost
			? []
			: [
					{
						kind: "item" as const,
						id: "rename",
						label: "Rename",
						icon: <PencilIcon size="sm" />,
						onSelect: onRename,
					},
				]),
		...menu.entries,
	];
	return (
		<>
			<Menu label={`Actions for ${sandbox.name}`} icon={<EllipsisIcon />} entries={entries} align="end" />
			{menu.dialogs}
		</>
	);
}
