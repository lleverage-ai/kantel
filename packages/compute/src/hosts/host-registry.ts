/**
 * The hosts as the service knows them: their records kept in step with what the backend says of them (`ensureHosts`),
 * which of them and of their pools a sandbox may go on, which a caller may use or be told of, and which can be reached.
 *
 * Put together here from its parts: their records and what the backend last said (`host-refresh.ts`, by the rules in
 * `host-records.ts`), hosts moved between pools (`host-pool-moves.ts`), which a caller may use or know of
 * (`host-access.ts`), which can be reached (`host-reach.ts`), and which pools and hosts a sandbox may go on
 * (`placement-pools.ts`, `host-eligibility.ts`).
 */

import type { ComputeStore } from "../store.ts";
import { createHostAccess, type HostAccess, type HostAccessOptions } from "./host-access.ts";
import { createHostEligibility, type HostEligibility, type HostEligibilityOptions } from "./host-eligibility.ts";
import { createHostPoolMoves, type HostPoolMoves, type HostPoolMovesOptions } from "./host-pool-moves.ts";
import { createHostReach, type HostReach } from "./host-reach.ts";
import { createHostRefresh, type HostRefresh, type HostRefreshOptions } from "./host-refresh.ts";
import { createPlacementPools, type PlacementPools, type PlacementPoolsOptions } from "./placement-pools.ts";

/** What its parts need besides each other. */
export type HostRegistryOptions = { readonly store: ComputeStore } & HostRefreshOptions &
	HostPoolMovesOptions &
	Omit<HostAccessOptions, "ensureHost"> &
	Omit<PlacementPoolsOptions, "poolsRead"> &
	Omit<HostEligibilityOptions, "ensureHosts" | "pinnableHost" | "placementPool">;

export interface HostRegistry
	extends Omit<HostRefresh, "poolsRead">,
		HostPoolMoves,
		HostAccess,
		HostReach,
		PlacementPools,
		HostEligibility {}

export function createHostRegistry(options: HostRegistryOptions): HostRegistry {
	const { poolsRead, ...refresh } = createHostRefresh(options);
	const { ensureHost, ensureHosts } = refresh;
	const access = createHostAccess({ ...options, ensureHost });
	const { pinnableHost } = access;
	const placementPools = createPlacementPools({ ...options, poolsRead });
	const { placementPool } = placementPools;
	return {
		...refresh,
		...createHostPoolMoves(options),
		...access,
		...createHostReach(options),
		...placementPools,
		...createHostEligibility({ ...options, ensureHosts, pinnableHost, placementPool }),
	};
}
