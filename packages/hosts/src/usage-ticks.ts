/** Hosts' usage ticks: checked, taken by the compute plane, and passed on to the other replicas. */
import { type Clock, KantelError } from "@kantel/contracts";
import type { HostCluster } from "./cluster.ts";
import type { LinkedCompute } from "./compute-link.ts";
import { parseHostUsage } from "./facts.ts";

export function createUsageTicks({
	compute,
	cluster,
	clock,
	log,
	report,
}: {
	readonly compute: LinkedCompute;
	readonly cluster?: HostCluster;
	readonly clock: Clock;
	readonly log: (message: string) => void;
	readonly report: (work: Promise<unknown>) => void;
}) {
	/** When each host's last invalid usage tick was logged. */
	const badUsageLogged = new Map<string, number>();

	return {
		onUsage(hostId: string, reported: unknown): Promise<unknown> | undefined {
			if (compute.link?.recordUsage === undefined && cluster === undefined) return undefined;
			const parsed = parseHostUsage(reported);
			if (!parsed.ok) {
				// A tick comes every few seconds: say so once an hour per host, not every time.
				const at = clock.now();
				if (at - (badUsageLogged.get(hostId) ?? Number.NEGATIVE_INFINITY) >= 3_600_000) {
					badUsageLogged.set(hostId, at);
					log(`[hosts] host ${hostId} sent a usage tick that isn't valid (${parsed.reason}); ignored`);
				}
				return undefined;
			}
			// Taken here, by the replica holding the host's connection, which exports it: what the hub acknowledges once
			// it resolves. Passing it on to the other replicas is for their graphs, and isn't waited for; it goes once the
			// tick is taken here (in the order taken), so a replica that has a tick passed on has it from one that took it. It
			// goes with only the host's own sandboxes, as they were checked to take it, saying so (`checked`), so no other
			// replica looks them up again; one from before that is looked up by each, as is one here from before it.
			const taken = compute.link?.recordUsage?.(hostId, parsed.value);
			if (taken === undefined) {
				cluster?.shareUsage(hostId, parsed.value);
				return undefined;
			}
			report(taken);
			if (cluster !== undefined) {
				taken.then(
					(own) =>
						cluster.shareUsage(
							hostId,
							own === undefined
								? parsed.value
								: {
										...parsed.value,
										sandboxes: parsed.value.sandboxes.filter((sandbox) => own.has(sandbox.id)),
										checked: true,
									},
						),
					() => undefined,
				);
			}
			return taken;
		},

		async recordSharedUsage(hostId: string, usage: unknown): Promise<void> {
			if (compute.link?.recordUsage === undefined) return;
			const parsed = parseHostUsage(usage);
			if (!parsed.ok) throw new KantelError("invalid", `The usage tick isn't valid: ${parsed.reason}`);
			const { checked } = usage as { readonly checked?: unknown };
			await compute.link.recordUsage(hostId, parsed.value, {
				shared: true,
				...(checked === true ? { checked } : {}),
			});
		},
	};
}
