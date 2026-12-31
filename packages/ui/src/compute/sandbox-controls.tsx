// What a sandbox's page can do with it: open its screen, Recover, Resume, Pause and Stop, and its ⋯.

import { type ReactNode, useState } from "react";
import { Button, buttonClass, buttonLabelClass } from "../primitives/button.tsx";
import { keepingFocus } from "../primitives/focus.ts";
import { GlobeIcon, PlusIcon, StopIcon } from "../primitives/icons.tsx";
import { DesktopIcon, EllipsisIcon, PauseIcon, PlayIcon, ReconnectIcon } from "../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../primitives/menu.tsx";
import { Tooltip } from "../primitives/tooltip.tsx";
import {
	type Sandbox,
	type SandboxesSource,
	type SandboxScreenView,
	type SandboxView,
	sandboxActions,
	sandboxScreen,
	sandboxStep,
} from "./compute-model.ts";
import { type ACTING_STATES, messageOf, STOP_ENDS } from "./parts.tsx";
import { noteRunAsked } from "./run-requests.ts";
import type { SandboxNotice } from "./sandbox-actions.tsx";
import { recoverEntry } from "./sandbox-row-actions.tsx";
import { hasWaysIn } from "./sandbox-view.ts";

/** Asks a sandbox to stop, pause, resume or recover, one at a time. It shows what it is then, and is read again. */
export function useActing(
	{
		sandbox,
		changed,
		reload,
	}: { sandbox: Sandbox | undefined; changed: (sandbox: Sandbox) => void; reload: () => void },
	onNotice: (notice: SandboxNotice | undefined) => void,
) {
	// The one of these on its way. While it is, the state says what it does, and none can be pressed again.
	const [acting, setActing] = useState<keyof typeof ACTING_STATES>();
	const act = (what: keyof typeof ACTING_STATES, call: () => Promise<Sandbox>) => {
		if (sandbox === undefined || acting !== undefined) return;
		setActing(what);
		onNotice(undefined);
		noteRunAsked(sandbox.id);
		call().then(
			(box) => {
				// The button that was pressed goes with the state it was for.
				keepingFocus(() => {
					setActing(undefined);
					changed(box);
				});
				reload();
			},
			(caught: unknown) => {
				setActing(undefined);
				onNotice({ level: "error", text: messageOf(caught, `Kantel couldn't ${what} ${sandbox.name}. Try again.`) });
			},
		);
	};
	return { acting, act };
}

export function SandboxControls({
	source,
	sandbox,
	acting,
	act,
	href,
	newLike,
	menuEntries,
	menuOpen,
	narrow,
}: ReturnType<typeof useActing> & {
	source: SandboxesSource;
	sandbox: Sandbox;
	/** The address of each view of the sandbox. */
	href: (view: SandboxView) => string;
	/** Opens New sandbox, set as this one is. */
	newLike: (() => void) | undefined;
	/** The rest of its ⋯, as its row in the list has it. */
	menuEntries: readonly MenuEntry[];
	menuOpen: boolean;
	narrow: boolean;
}) {
	const can = sandboxActions(sandbox.state, sandbox.unresponsive !== undefined, sandbox.hostUnreachable === true);
	const step = sandboxStep(sandbox);
	const stop = () => act("stop", () => source.stop(sandbox.id));
	const halts: readonly MenuEntry[] = [
		...(narrow && can.stop
			? [
					{
						kind: "item" as const,
						id: "stop",
						label: "Stop",
						icon: <StopIcon size="sm" />,
						disabled: acting !== undefined,
						onSelect: stop,
					},
				]
			: []),
		...(sandbox.pausable === true
			? [
					{
						kind: "item" as const,
						id: "pause",
						label: "Pause",
						icon: <PauseIcon size="sm" />,
						disabled: !can.pause || acting !== undefined,
						onSelect: () => act("pause", () => source.pause(sandbox.id)),
					},
				]
			: []),
	];
	const lifecycle: readonly MenuEntry[] = [
		...halts,
		...(step.recover
			? [recoverEntry(acting !== undefined, () => act("recover", () => source.recover(sandbox.id)))]
			: []),
	];
	const entries: readonly MenuEntry[] = [
		...lifecycle,
		...(lifecycle.length === 0 ? [] : [{ kind: "separator" as const, id: "sep-stop" }]),
		...(newLike === undefined
			? []
			: [
					{
						kind: "item" as const,
						id: "like",
						label: "New like this",
						icon: <PlusIcon size="sm" />,
						onSelect: newLike,
					},
				]),
		...menuEntries,
	];
	// A page of its own in a new tab, its address to share.
	const screenLink = (to: SandboxScreenView, label: string, icon: ReactNode) => (
		<a
			className={`${buttonClass("secondary", narrow ? "md" : "sm")} no-underline ${narrow ? "min-w-0 flex-1" : ""}`}
			href={href(to)}
			target="_blank"
			rel="noopener"
		>
			{icon}
			<span className={buttonLabelClass}>{label}</span>
		</a>
	);
	// One screen: the browser runs on the desktop, so where there's a desktop, Browser would show the same picture.
	const offered = sandboxScreen(sandbox);
	return (
		<>
			{!hasWaysIn(sandbox) || offered === undefined
				? null
				: offered === "desktop"
					? screenLink("desktop", "Desktop", <DesktopIcon size="sm" />)
					: screenLink("browser", "Browser", <GlobeIcon size="sm" />)}
			{step.first === "recover" ? (
				<Button
					size={narrow ? "md" : "sm"}
					icon={<ReconnectIcon size="sm" />}
					busy={acting === "recover"}
					onClick={() => act("recover", () => source.recover(sandbox.id))}
				>
					Recover
				</Button>
			) : null}
			{step.first === "resume" ? (
				<Button
					size={narrow ? "md" : "sm"}
					variant="primary"
					icon={<PlayIcon size="sm" />}
					busy={acting === "resume"}
					disabled={acting === "recover"}
					onClick={() => act("resume", () => source.resume(sandbox.id))}
				>
					Resume
				</Button>
			) : null}
			{can.stop && !narrow ? (
				<Tooltip content={STOP_ENDS}>
					<Button
						size="sm"
						icon={<StopIcon size="sm" />}
						busy={acting === "stop"}
						disabled={acting === "pause"}
						onClick={stop}
					>
						Stop
					</Button>
				</Tooltip>
			) : null}
			<Menu
				label={`Actions for ${sandbox.name}`}
				icon={<EllipsisIcon />}
				entries={entries}
				align="end"
				size={narrow ? "sm" : "xs"}
				defaultOpen={menuOpen}
			/>
		</>
	);
}
