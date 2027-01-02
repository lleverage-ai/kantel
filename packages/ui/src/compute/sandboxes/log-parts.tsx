// What a row of a sandbox's Logs is made of, in the table and on a phone alike: a command that opens its output, how it
// went, how long it took, and its Stop; or what happened to the sandbox.

import { type ReactNode, useLayoutEffect, useRef } from "react";
import { Button } from "../../primitives/button.tsx";
import { useNow } from "../../primitives/clock.ts";
import { duration } from "../../primitives/format.ts";
import { AlertIcon, ChevronDownIcon, ChevronRightIcon } from "../../primitives/icons.tsx";
import { EventIcon } from "../../primitives/lucide.tsx";
import { Badge, StatusLabel } from "../../primitives/status.tsx";
import type { SandboxCommand } from "../compute-model.ts";
import type { LogEntry } from "./logs-timeline.ts";

/** The rows of Logs, however they are laid out. */
export interface LogRowsProps {
	readonly entries: readonly LogEntry[];
	readonly now: number;
	/** The IDs of the commands that are open. */
	readonly open: ReadonlySet<string>;
	readonly onToggle: (id: string) => void;
	/** The `id` attribute of an open command's output, which its button names as what it controls. */
	readonly detailId: (id: string) => string;
	/** Stop, for a command that can be stopped. */
	readonly stopOf: (command: SandboxCommand) => ReactNode;
	/** What an open command shows under its row. */
	readonly detailOf: (command: SandboxCommand) => ReactNode;
}

/** Who or what an entry is by. */
export const byOf = (entry: LogEntry): string => (entry.kind === "command" ? entry.command.by : entry.by);

/** "14:02:11" today, "2 Nov 14:02" before. */
export function timeText(at: number, now: number): string {
	const when = new Date(at);
	const today = new Date(now).toDateString() === when.toDateString();
	return today
		? when.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
		: `${when.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${when.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}

/** How long a running command has run, ticking on from the page's own time. */
function RunningFor({ since, now }: { since: number; now: number }) {
	const tick = useNow(1000);
	const first = useRef({ now, tick });
	return <>{duration(first.current.now - since + (tick - first.current.tick))}</>;
}

/** How long a command took, or has run for so far; nothing where Kantel doesn't know. */
export const took = (command: SandboxCommand, now: number) =>
	command.state === "running" ? (
		<RunningFor since={command.startedAt} now={now} />
	) : command.durationMs === undefined ? null : (
		duration(command.durationMs)
	);

/** Stops one command: its row says how it ended, and takes the focus this had. */
export function StopCommand({ command, busy, onStop }: { command: SandboxCommand; busy: boolean; onStop: () => void }) {
	const box = useRef<HTMLSpanElement>(null);
	// However it ends, by this or by itself, there is nothing left here to press.
	useLayoutEffect(() => {
		const button = box.current?.querySelector("button") ?? null;
		const row = box.current?.closest("[data-log]");
		return () => {
			if (button !== null && document.activeElement === button) {
				row?.querySelector<HTMLElement>("button[aria-expanded]")?.focus();
			}
		};
	}, []);
	return (
		// No height of its own: a row that lost some as its command ended would move the rows someone is reading.
		<span ref={box} className="flex h-0 flex-none items-center">
			<Button size="xs" aria-label={`Stop ${command.command}`} busy={busy} onClick={onStop}>
				Stop
			</Button>
		</span>
	);
}

/** How a command stands: Running, or how it ended. `named`: a phone's, with no column to say what the number is. */
export function Outcome({ command, named = false }: { command: SandboxCommand; named?: boolean }) {
	if (command.state === "running") return <StatusLabel status="working">Running</StatusLabel>;
	if (command.state === "timed_out") return <Badge tone="error">Timed out</Badge>;
	if (command.state === "killed") return <span className="text-muted">Killed</span>;
	if (command.exitCode === undefined) return null;
	if (command.exitCode !== 0) return <Badge tone="error">{`${named ? "Exit " : ""}${command.exitCode}`}</Badge>;
	return named ? null : <span className="text-faint">0</span>;
}

/** What happened, whole: its reason is what says what to do. */
export function EventText({ entry }: { entry: Extract<LogEntry, { kind: "event" }> }) {
	const Icon = entry.bad === true ? AlertIcon : EventIcon;
	return (
		<span className="flex min-w-0 flex-1 items-start gap-2 text-md text-muted">
			<Icon size="sm" className={`mt-0.5 flex-none ${entry.bad === true ? "text-status-error" : ""}`} />
			<span className="min-w-0 wrap-anywhere">{entry.text}</span>
		</span>
	);
}

/** A command, as the button that opens its output. */
export function CommandButton({
	command,
	open,
	detailId,
	onToggle,
}: {
	command: SandboxCommand;
	open: boolean;
	detailId: string;
	onToggle: () => void;
}) {
	const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
	return (
		<button
			type="button"
			className="kt-focusable flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-xs text-left font-mono text-code text-fg"
			aria-expanded={open}
			aria-controls={open ? detailId : undefined}
			title={command.command}
			onClick={onToggle}
		>
			<Chevron size="sm" className="flex-none text-faint" />
			<span className="truncate">{command.command}</span>
		</button>
	);
}
