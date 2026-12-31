/** What an operator changes of a host: its name, labels, drain and pool, and its revocation. */
import { type Clock, KantelError } from "@kantel/contracts";
import type { ReliableHub } from "./host-calls.ts";
import type { HostViews } from "./host-views.ts";
import { labelsOf } from "./joining.ts";
import { runsMesh } from "./mesh.ts";
import type { PlacementRecords } from "./placement-records.ts";
import { HOST_CLOSE_REVOKED } from "./protocol.ts";
import type { HostsService } from "./service.ts";
import type { HostStore } from "./store.ts";
import type { Welcomes } from "./welcomes.ts";

export function createHostChanges({
	store,
	hub,
	hostOf,
	view,
	welcomes: { withMeshAddress, rewelcome, remeshPool, tellMesh },
	clock,
}: {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "disconnect">;
	readonly hostOf: PlacementRecords["hostOf"];
	readonly view: HostViews["view"];
	readonly welcomes: Pick<Welcomes, "withMeshAddress" | "rewelcome" | "remeshPool" | "tellMesh">;
	readonly clock: Clock;
}): Pick<HostsService, "update" | "revoke"> {
	return {
		async update(hostId, change) {
			const host = await hostOf(hostId);
			if (host.revoked) throw new KantelError("conflict", "The host is revoked");
			if (
				change.name !== undefined &&
				(typeof change.name !== "string" || change.name.length < 1 || change.name.length > 100)
			) {
				throw new KantelError("invalid", "A host's name is 1 to 100 characters");
			}
			if (change.poolId !== undefined && (typeof change.poolId !== "string" || change.poolId.length === 0)) {
				throw new KantelError("invalid", "A pool's ID is a non-empty string");
			}
			const labels = change.labels === undefined ? undefined : labelsOf(change.labels);
			// On the host as stored now, so a report that lands meanwhile neither undoes this nor is undone by it.
			const next = await store.updateHost(hostId, (latest) => {
				// A drain or undrain ordered before the latest one taken is passed over (its other changes stand).
				const ordered =
					change.draining !== undefined &&
					(change.drainEpoch === undefined || change.drainEpoch > (latest.drainEpoch ?? 0));
				const { drainedAt: keptDrainedAt, ...rest } = latest;
				const nextDraining = ordered ? change.draining === true : latest.draining;
				const nextDrainedAt = nextDraining ? (ordered && !latest.draining ? clock.now() : keptDrainedAt) : undefined;
				return {
					...rest,
					...(change.name === undefined ? {} : { name: change.name }),
					...(labels === undefined ? {} : { labels }),
					...(ordered ? { draining: change.draining === true } : {}),
					...(nextDrainedAt === undefined ? {} : { drainedAt: nextDrainedAt }),
					...(ordered && change.drainEpoch !== undefined ? { drainEpoch: change.drainEpoch } : {}),
					...(change.poolId === undefined ? {} : { poolId: change.poolId }),
				};
			});
			if (next === undefined) throw new KantelError("not_found", "No such host");
			if (next.revoked) throw new KantelError("conflict", "The host is revoked");
			const redrained = next.draining !== host.draining;
			// Moved to another pool: it leaves the old pool's mesh at once and joins the new one's, with an address there
			// given before the new pool's hosts are told of it, and its own welcome says where it is now.
			const moved = next.poolId !== host.poolId;
			const settled = moved ? await withMeshAddress(next) : next;
			if (redrained || (moved && runsMesh(settled))) rewelcome(settled);
			if (moved && runsMesh(host)) {
				await tellMesh(remeshPool(host.poolId, hostId));
				await tellMesh(remeshPool(settled.poolId, hostId));
			}
			return view(settled);
		},
		async revoke(hostId) {
			const host = await hostOf(hostId);
			const next = { ...host, revoked: true };
			await store.putHost(next);
			hub.disconnect(hostId, HOST_CLOSE_REVOKED, "The host's credential was revoked");
			// Out of its pool's mesh at once: its peers are sent their list without it.
			if (runsMesh(host)) await tellMesh(remeshPool(host.poolId, hostId));
			return view(next);
		},
	};
}
