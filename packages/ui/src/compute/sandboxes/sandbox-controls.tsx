// What a sandbox's page can do with it: open its screen, Recover, Resume and Stop, and its ⋯.

import type { ReactNode } from "react";
import { Button, buttonClass, buttonLabelClass } from "../../primitives/button.tsx";
import { GlobeIcon, StopIcon } from "../../primitives/icons.tsx";
import { DesktopIcon, EllipsisIcon, PlayIcon, ReconnectIcon } from "../../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../../primitives/menu.tsx";
import { Tooltip } from "../../primitives/tooltip.tsx";
import {
	type Sandbox,
	type SandboxScreenView,
	type SandboxView,
	sandboxActions,
	sandboxScreen,
	sandboxStep,
} from "../compute-model.ts";
import { STOP_ENDS } from "../parts.tsx";
import type { Acting } from "./sandbox-acting.ts";
import { hasWaysIn } from "./sandbox-view.ts";

export function SandboxControls({
	sandbox,
	acting: { place, busy, act },
	href,
	menuEntries,
	menuOpen,
	narrow,
}: {
	sandbox: Sandbox;
	acting: Acting;
	/** The address of each view of the sandbox. */
	href: (view: SandboxView) => string;
	menuEntries: readonly MenuEntry[];
	menuOpen: boolean;
	narrow: boolean;
}) {
	const can = sandboxActions(sandbox.state, sandbox.unresponsive !== undefined, sandbox.hostUnreachable === true);
	const step = sandboxStep(sandbox);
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
					busy={busy === "recover"}
					onClick={() => void act("recover")}
				>
					Recover
				</Button>
			) : null}
			{step.first === "resume" ? (
				<Button
					size={narrow ? "md" : "sm"}
					variant="primary"
					icon={<PlayIcon size="sm" />}
					busy={busy === "resume"}
					disabled={busy === "recover"}
					onClick={() => void act("resume")}
				>
					Resume
				</Button>
			) : null}
			{can.stop && !narrow ? (
				<Tooltip content={STOP_ENDS}>
					<Button
						size="sm"
						icon={<StopIcon size="sm" />}
						busy={busy === "stop"}
						disabled={busy === "pause"}
						onClick={() => void act("stop")}
					>
						Stop
					</Button>
				</Tooltip>
			) : null}
			{/* ⋯ is always there, so it takes focus from a button that goes with the state it was for. */}
			<span ref={place} className="inline-flex flex-none">
				<Menu
					label={`Actions for ${sandbox.name}`}
					icon={<EllipsisIcon />}
					entries={menuEntries}
					align="end"
					size={narrow ? "sm" : "xs"}
					defaultOpen={menuOpen}
				/>
			</span>
		</>
	);
}
