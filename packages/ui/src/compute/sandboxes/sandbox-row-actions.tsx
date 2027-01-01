// What a row of the sandboxes list can do, on either width: its buttons' calls, its links and its ⋯ menu.

import { EllipsisIcon } from "../../primitives/lucide.tsx";
import { Menu } from "../../primitives/menu.tsx";
import { type Click, plainClick } from "../../primitives/plain-click.ts";
import { type Sandbox, sandboxActions, sandboxStep } from "../compute-model.ts";
import { isPlaceholder } from "../live-sandboxes.ts";
import { ACTING_STATES } from "../parts.tsx";
import { useActing } from "./sandbox-acting.ts";
import { type SandboxMenuCalls, useSandboxMenu } from "./sandbox-actions.tsx";

/** A view of one sandbox's page that a row links to. */
export type SandboxRowView = "overview" | "desktop" | "browser";

/** A row's calls: its menu's, and those of its links and its chart. */
export interface RowCalls extends SandboxMenuCalls {
	readonly sandboxHref: (sandboxId: string, view?: SandboxRowView) => string;
	readonly navigate?: ((path: string) => void) | undefined;
	/** Opens a sandbox's metrics dialog. */
	readonly onMetrics?: ((id: string) => void) | undefined;
}

/** The click on an anchor, as much of it as `follow` reads. */
export type LinkClick = Click & {
	readonly preventDefault: () => void;
	readonly currentTarget: Pick<HTMLAnchorElement, "getAttribute">;
};

/** Follows a link in the app without reloading, unless it's a modified click (a new tab). */
const follow = (navigate: ((path: string) => void) | undefined) => (event: LinkClick) => {
	if (navigate === undefined || !plainClick(event)) return;
	event.preventDefault();
	navigate(event.currentTarget.getAttribute("href") ?? "");
};

/** What a row can do: its buttons, and what its state says while one is on its way. */
export function useRowActions(sandbox: Sandbox, calls: RowCalls) {
	const acting = useActing(sandbox, calls);
	const { busy } = acting;
	const pending = isPlaceholder(sandbox.id);
	return {
		...acting,
		// While one of these is on its way its state says what it does, as the sandbox's page does.
		shown: busy === undefined ? sandbox : { state: ACTING_STATES[busy] },
		pending,
		can: sandboxActions(sandbox.state, sandbox.unresponsive !== undefined, sandbox.hostUnreachable === true),
		step: sandboxStep(sandbox),
		href: pending ? undefined : (view?: SandboxRowView) => calls.sandboxHref(sandbox.id, view),
		onLink: follow(calls.navigate),
	};
}

export type RowActions = ReturnType<typeof useRowActions>;

/** A row's ⋯, with its dialogs. */
export function RowMenu({ sandbox, calls, actions }: { sandbox: Sandbox; calls: RowCalls; actions: RowActions }) {
	const { entries, dialogs } = useSandboxMenu(sandbox, calls, actions, "always");
	return (
		<>
			<Menu label={`Actions for ${sandbox.name}`} icon={<EllipsisIcon />} entries={entries} align="end" />
			{dialogs}
		</>
	);
}
