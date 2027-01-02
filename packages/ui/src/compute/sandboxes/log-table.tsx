// A sandbox's Logs on a wide screen: a table of its commands and events, each open command's output in a row under it.

import { Fragment } from "react";
import { SideScroll } from "../../primitives/side-scroll.tsx";
import { table, tableFrame } from "../parts.tsx";
import { byOf, CommandButton, EventText, type LogRowsProps, Outcome, timeText, took } from "./log-parts.tsx";

const head = "h-control-md border-b border-border px-2 py-0 label-caps whitespace-nowrap text-muted";
const cell = "border-b border-border px-2 py-2 align-middle";

export function LogTable({ entries, now, open, onToggle, detailId, stopOf, detailOf }: LogRowsProps) {
	return (
		<SideScroll className={tableFrame}>
			<table className={table}>
				<thead>
					<tr>
						<th className={`${head} w-24`} scope="col">
							Time
						</th>
						<th className={head} scope="col">
							Command
						</th>
						<th className={head} scope="col">
							By
						</th>
						<th className={`${head} text-right`} scope="col">
							Exit
						</th>
						<th className={`${head} text-right`} scope="col">
							Took
						</th>
					</tr>
				</thead>
				<tbody>
					{entries.map((entry) => {
						const isOpen = entry.kind === "command" && open.has(entry.id);
						return (
							<Fragment key={entry.id}>
								{/* A command is one target: a click anywhere on its row opens it, as its button does from the keyboard. */}
								<tr
									className={`${isOpen ? "bg-hover" : "hover:bg-hover"} ${entry.kind === "command" ? "cursor-pointer" : ""}`}
									data-log={entry.id}
									onClick={
										entry.kind === "event"
											? undefined
											: (event) => {
													if (!(event.target as HTMLElement).closest("button, a")) onToggle(entry.id);
												}
									}
								>
									<td className={`${cell} font-mono text-code whitespace-nowrap text-faint tabular-nums`}>
										{timeText(entry.at, now)}
									</td>
									<td className={`${cell} max-w-0 w-full`}>
										{entry.kind === "event" ? (
											<EventText entry={entry} />
										) : (
											<CommandButton
												command={entry.command}
												open={isOpen}
												detailId={detailId(entry.id)}
												onToggle={() => onToggle(entry.id)}
											/>
										)}
									</td>
									<td className={`${cell} whitespace-nowrap text-muted`}>{byOf(entry)}</td>
									<td className={`${cell} text-right whitespace-nowrap tabular-nums`}>
										{entry.kind === "command" ? (
											<span className="flex items-center justify-end gap-2">
												<Outcome command={entry.command} />
												{stopOf(entry.command)}
											</span>
										) : null}
									</td>
									<td className={`${cell} text-right whitespace-nowrap text-faint tabular-nums`}>
										{entry.kind === "command" ? took(entry.command, now) : null}
									</td>
								</tr>
								{isOpen ? (
									<tr id={detailId(entry.id)}>
										<td className="border-b border-border" />
										<td className="border-b border-border px-2 pt-2 pb-3" colSpan={4}>
											{detailOf(entry.command)}
										</td>
									</tr>
								) : null}
							</Fragment>
						);
					})}
				</tbody>
			</table>
		</SideScroll>
	);
}
