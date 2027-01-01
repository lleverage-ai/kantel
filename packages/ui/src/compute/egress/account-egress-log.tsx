import { useMemo } from "react";
import { Button } from "../../primitives/button.tsx";
import { useNow } from "../../primitives/clock.ts";
import { Notice } from "../../primitives/surface.tsx";
import type { EgressSource, Sandbox } from "../compute-model.ts";
import { messageOf } from "../parts.tsx";
import { useEgressLog } from "../use-egress-log.ts";
import type { EgressLogFilters } from "./egress-filters.ts";
import { EgressLog } from "./egress-log.tsx";
import type { LoggedEntry, ProtectedVariableRow } from "./egress-overview.ts";

/**
 * The Log tab: read when it is shown, and again each time someone comes back to it. A sandbox's own Egress page has it
 * too, over that sandbox's log: `filters` name it, and there's no sandbox column.
 */
export function AccountLog({
	source,
	accountId,
	sandboxes,
	sandboxColumn = true,
	variables,
	filters,
	onFilters,
	follow,
	onFollow,
	now: fixedNow,
	narrow,
	environmentHref,
	onAllow,
}: {
	source: Pick<EgressSource, "log">;
	accountId: string;
	sandboxes: readonly Pick<Sandbox, "id" | "name" | "environments">[] | undefined;
	sandboxColumn?: boolean;
	variables: readonly ProtectedVariableRow[];
	filters: EgressLogFilters;
	onFilters: (filters: EgressLogFilters) => void;
	follow: boolean;
	/** Absent: nothing new comes to follow. */
	onFollow: ((follow: boolean) => void) | undefined;
	now: number | undefined;
	narrow: boolean;
	environmentHref: ((environmentId: string) => string) | undefined;
	onAllow: ((entry: LoggedEntry) => void) | undefined;
}) {
	const log = useEgressLog(source, accountId, filters, follow);
	// How long ago each was moves on while they come in.
	useNow(10_000, follow && fixedNow === undefined);
	const { entries } = log;
	const logged = useMemo(() => {
		const has = new Map(sandboxes?.map((box) => [box.id, box.environments ?? []]));
		return entries?.map((entry): LoggedEntry => ({ ...entry, environments: has.get(entry.sandboxId) ?? [] }));
	}, [entries, sandboxes]);
	if (log.error !== undefined) {
		return (
			<Notice
				level="error"
				action={
					<Button size="sm" onClick={log.reload}>
						Try again
					</Button>
				}
			>
				{messageOf(log.error, "Kantel couldn't read the log.")}
			</Notice>
		);
	}
	return (
		<div className="kt-fill flex min-w-0 flex-col gap-3" aria-busy={log.pending || undefined}>
			{log.unread.length === 0 ? null : (
				<Notice
					level="warning"
					action={
						<Button size="sm" disabled={log.pending} onClick={log.reload}>
							Try again
						</Button>
					}
				>
					Kantel couldn't read the log of {log.unread.join(", ")}.
				</Notice>
			)}
			<EgressLog
				entries={logged ?? []}
				part={!log.whole}
				reading={log.reading}
				failed={log.failed}
				pending={log.pending}
				{...(log.more === undefined ? {} : { more: log.more })}
				{...(log.followed && onFollow !== undefined ? { follow, onFollow } : {})}
				{...(sandboxes === undefined ? {} : { sandboxes })}
				sandboxColumn={sandboxColumn}
				variables={variables}
				now={fixedNow ?? Date.now()}
				narrow={narrow}
				filters={filters}
				onFilters={onFilters}
				emptyText={
					!sandboxColumn
						? "Nothing has left this sandbox yet."
						: sandboxes?.length === 0
							? "No sandboxes yet: their requests will show here."
							: "Nothing has left a sandbox yet."
				}
				{...(onAllow === undefined ? {} : { onAllow })}
				{...(environmentHref === undefined ? {} : { environmentHref })}
			/>
		</div>
	);
}
