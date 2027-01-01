// Which of a sandbox's views its page shows for the one asked for, and opening the screen when that is one.

import { useEffect, useState } from "react";
import {
	imageLacks,
	isScreen,
	type Sandbox,
	type SandboxesSource,
	type SandboxScreen,
	type SandboxScreenView,
	type SandboxTab,
	type SandboxView,
} from "../compute-model.ts";
import type { FilesAt } from "../snapshots/snapshot-files.tsx";

/**
 * The view the page shows for the one asked for. A screen goes to Overview where it has nothing to show (a known
 * sandbox without one: stopped, or an isolate), as does a tab it hasn't.
 */
export function sandboxViewShown(
	asked: SandboxView,
	{ windows, known, tabs }: { windows: boolean; known: boolean; tabs: readonly SandboxTab[] },
): SandboxView {
	if (isScreen(asked)) return !windows && known ? "overview" : asked;
	return tabs.includes(asked) ? asked : "overview";
}

/** Whether a command can be run in it: not in one whose guest agent doesn't answer, or whose host isn't connected. */
export const isReachable = (sandbox: Sandbox | undefined): boolean =>
	sandbox?.state === "running" && sandbox.hostUnreachable !== true && sandbox.unresponsive === undefined;

/** Whether its SSH, screens and ports can be used: a microVM's, while it's reachable. */
export const hasWaysIn = (sandbox: Sandbox | undefined): boolean => isReachable(sandbox) && sandbox?.kind === "microvm";

/** The tabs it has. A lost one's files went with its host; what Kantel kept of it, its commands, egress and snapshots, is still here. */
export const sandboxTabs = (sandbox: Sandbox | undefined, egress: boolean): readonly SandboxTab[] => [
	"overview",
	"logs",
	...(egress ? ["egress" as const] : []),
	"snapshots",
	...(sandbox?.state === "lost" ? [] : ["files" as const]),
];

/** The view shown for `asked`. A screen its image lacks (no desktop in it, say) is never opened: its address shows Overview, which says so. */
function viewOf(asked: SandboxView, sandbox: Sandbox | undefined, tabs: readonly SandboxTab[]): SandboxView {
	const lacked =
		sandbox !== undefined &&
		isScreen(asked) &&
		imageLacks(sandbox, asked === "browser" ? "browser" : "desktop") !== undefined;
	if (lacked) return "overview";
	return sandboxViewShown(asked, { windows: hasWaysIn(sandbox), known: sandbox !== undefined, tabs });
}

/** Where the page is, as its address says or, without one, as it keeps: the view shown and the Files tab's folder and file. */
export function useSandboxPlace(
	{
		view: controlled,
		initialView = "overview",
		href,
		navigate,
		filesAt,
		filesHref,
	}: {
		readonly view?: SandboxView;
		readonly initialView?: SandboxView;
		readonly href: (view: SandboxView) => string;
		readonly navigate?: (path: string) => void;
		readonly filesAt?: FilesAt;
		readonly filesHref?: (at: FilesAt) => string;
	},
	sandbox: Sandbox | undefined,
	tabs: readonly SandboxTab[],
) {
	const [own, setOwn] = useState<SandboxView>(initialView);
	const [ownFiles, setOwnFiles] = useState<FilesAt>(filesAt ?? {});
	const routed = navigate !== undefined && filesHref !== undefined;
	const files = routed ? (filesAt ?? {}) : ownFiles;
	const goFiles = (at: FilesAt) => {
		if (routed) navigate(filesHref(at));
		else setOwnFiles(at);
	};
	const asked = controlled ?? own;
	const view = viewOf(asked, sandbox, tabs);
	const go = (next: SandboxView) => {
		if (navigate === undefined) setOwn(next);
		else navigate(href(next));
	};
	// A screen's page for a sandbox that can't show one (stopped, an isolate, an image without it) goes to its Overview,
	// in the console, rather than a bare page with nothing on it.
	const fellBack = isScreen(asked) && !isScreen(view);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only falling back moves the address.
	useEffect(() => {
		if (fellBack) navigate?.(href(view));
	}, [fellBack]);
	return { asked, view, go, files, goFiles };
}

/** A screen opened longer ago than this is opened again for a new connection: its token lasts ten minutes. */
const SCREEN_FRESH_MS = 5 * 60_000;

/**
 * Opens a sandbox's screen while its page shows one (`view`), and again on asking. One already opened is never shown for
 * another view or a new attempt: its token may be spent.
 */
export function useScreen(source: SandboxesSource, sandboxId: string, view: SandboxScreenView | undefined) {
	const [attempt, setAttempt] = useState(0);
	const [held, setHeld] = useState<{ key: string; value: SandboxScreen | Error; at: number }>();
	const key = `${sandboxId} ${view} ${attempt}`;
	useEffect(() => {
		if (view === undefined) return;
		let live = true;
		const hold = (value: SandboxScreen | Error) => {
			if (live) setHeld({ key, value, at: Date.now() });
		};
		source.screen(sandboxId, view).then(hold, (caught: unknown) => {
			hold(caught instanceof Error ? caught : new Error(String(caught)));
		});
		return () => {
			live = false;
		};
	}, [source, sandboxId, view, key]);
	const current = held?.key === key ? held : undefined;
	const reopen = () => setAttempt((count) => count + 1);
	return {
		screen: current?.value ?? ("loading" as const),
		reopen,
		/** The page is shown again after its stream was let go: an old screen is opened again. */
		wake: () => {
			if (current !== undefined && Date.now() - current.at > SCREEN_FRESH_MS) reopen();
		},
	};
}
