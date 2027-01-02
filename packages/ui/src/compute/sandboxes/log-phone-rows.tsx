// A sandbox's Logs on a phone: a list of its commands and events, each open command's output inside its row.

import { byOf, CommandButton, EventText, type LogRowsProps, Outcome, timeText, took } from "./log-parts.tsx";

export function LogPhoneRows({ entries, now, open, onToggle, detailId, stopOf, detailOf }: LogRowsProps) {
	return (
		<ul className="m-0 flex list-none flex-col p-0">
			{entries.map((entry) => (
				<li key={entry.id} className="flex min-w-0 flex-col gap-1 border-b border-border py-3" data-log={entry.id}>
					<span className="flex min-w-0 items-center gap-2">
						{entry.kind === "command" ? (
							<CommandButton
								command={entry.command}
								open={open.has(entry.id)}
								detailId={detailId(entry.id)}
								onToggle={() => onToggle(entry.id)}
							/>
						) : (
							<EventText entry={entry} />
						)}
						{entry.kind === "command" ? (
							<span className="flex flex-none items-center gap-2 empty:hidden">
								<Outcome command={entry.command} named />
								{stopOf(entry.command)}
							</span>
						) : null}
					</span>
					<span className="flex min-w-0 flex-wrap gap-x-3 text-sm text-muted">
						<span className="tabular-nums">{timeText(entry.at, now)}</span>
						{byOf(entry) === "" ? null : <span>{byOf(entry)}</span>}
						{entry.kind === "command" ? (
							<span className="tabular-nums empty:hidden">{took(entry.command, now)}</span>
						) : null}
					</span>
					{entry.kind === "command" && open.has(entry.id) ? (
						<div id={detailId(entry.id)} className="min-w-0 pt-1">
							{detailOf(entry.command)}
						</div>
					) : null}
				</li>
			))}
		</ul>
	);
}
