// Forking a sandbox, from its menu (as it is now, or its newest snapshot) or from one of the snapshots in its history:
// when it can be, and what it says as it goes.

import { useSyncExternalStore } from "react";
import {
	HOST_UNREACHABLE_LABEL,
	messageOf,
	SANDBOX_STATE_LABELS,
	type Sandbox,
	type SandboxesSource,
	sandboxActions,
	UNRESPONSIVE_LABEL,
} from "../compute-model.ts";
import { forks } from "../one-change.ts";
import type { SandboxNotice } from "./sandbox-actions.tsx";

export const NO_SNAPSHOT = "No snapshot yet";

/** An item's `disabled`, with why at the row's end. */
export const unless = (why: string | undefined) => (why === undefined ? {} : { disabled: true, detail: why });

/** What a fork is made with, and where what it comes to is said. */
export interface ForkCalls {
	readonly source: Pick<SandboxesSource, "fork">;
	readonly onNotice: (notice: SandboxNotice | undefined) => void;
	/** The fork, where the page shows the account's sandboxes. */
	readonly onChange?: (fork: Sandbox, id: string) => void;
	/** A sandbox's page, to link the fork's from the notice. */
	readonly sandboxHref?: ((sandboxId: string) => string) | undefined;
}

/**
 * Why a sandbox can't be forked now, in the menu's few words; undefined where it can. A running one is copied as it is
 * now, microVM or isolate, and any other from its newest snapshot. One between states waits: which of the two it would
 * be depends on when it's asked.
 */
export function whyNoFork(
	sandbox: Pick<Sandbox, "state" | "unresponsive" | "snapshot" | "hostUnreachable">,
): string | undefined {
	if (sandbox.hostUnreachable === true) return HOST_UNREACHABLE_LABEL;
	const unresponsive = sandbox.state === "running" && sandbox.unresponsive !== undefined;
	if (unresponsive) return UNRESPONSIVE_LABEL;
	if (!sandboxActions(sandbox.state).fork) return SANDBOX_STATE_LABELS[sandbox.state];
	return sandbox.state === "running" || sandbox.snapshot !== undefined ? undefined : NO_SNAPSHOT;
}

/** Why it can't be forked from a snapshot in its history, undefined where it can: whatever its state, on its host. */
export const whyNoForkFrom = (sandbox: Pick<Sandbox, "state" | "hostUnreachable">): string | undefined =>
	sandbox.hostUnreachable === true
		? HOST_UNREACHABLE_LABEL
		: sandbox.state === "lost"
			? SANDBOX_STATE_LABELS.lost
			: undefined;

/** Whether a fork is what there is to do about one that failed: its host no longer has it, and its newest snapshot is left. */
export const forkIsLeft = (
	sandbox: Pick<Sandbox, "state" | "nextStep" | "unresponsive" | "snapshot" | "hostUnreachable">,
): boolean => sandbox.state === "error" && sandbox.nextStep === "wait" && whyNoFork(sandbox) === undefined;

/** Whether a fork of a sandbox is on its way, asked for from any of its menus. */
export const useForking = (sandboxId: string): boolean =>
	useSyncExternalStore(forks.subscribe, forks.changing, forks.changing).has(sandboxId);

/** Forks a sandbox, from one of its snapshots where given, saying so as it starts and what it came to. */
export function forkSandbox(
	{ source, onChange, onNotice, sandboxHref }: ForkCalls,
	sandbox: Pick<Sandbox, "id" | "name">,
	snapshotId?: string,
): void {
	onNotice({ level: "info", text: `Forking ${sandbox.name}…`, busy: true });
	forks
		.run(sandbox.id, () => source.fork(sandbox.id, snapshotId))
		.then(
			(fork) => {
				onChange?.(fork, fork.id);
				onNotice({
					level: "info",
					text: `Forked ${sandbox.name} as ${fork.name}.`,
					...(sandboxHref === undefined ? {} : { link: { name: fork.name, href: sandboxHref(fork.id) } }),
				});
			},
			(caught: unknown) =>
				onNotice({ level: "error", text: messageOf(caught, `Kantel couldn't fork ${sandbox.name}. Try again.`) }),
		);
}
