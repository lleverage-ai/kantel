/**
 * Which hosts a sandbox may go on, of those `ensureHosts` answered: by its account, pool, type and labels, the host it is
 * pinned to or whose disk it has, and whether a host takes new microVMs; and the refusal that says why none may.
 */
import type { computeSchema } from "@kantel/api";
import { type PlacementReason, placementError } from "@kantel/contracts";
import type { Principal } from "./auth.ts";
import type { HostAccess } from "./host-access.ts";
import type { HostRefresh } from "./host-refresh.ts";
import type { PlacementPools } from "./placement-pools.ts";
import { type PoolChoice, pooled } from "./pools.ts";
import type { StoredHost } from "./store.ts";

type SandboxType = computeSchema.SandboxType;

/** Why a host that `refusesNewVms` takes no microVM, after what names it. */
const UNCONFINED =
	"is shared and hasn't said that it confines each VM's process, which this deployment asks of a shared host before " +
	"it takes a new microVM. Its operator can update kantel-host there, or see why with kantel-host doctor";

/** "a" or "an" before a sandbox type: an isolate, a microvm. */
function article(type: string): string {
	return /^[aeiou]/i.test(type) ? "an" : "a";
}

export interface HostEligibilityOptions {
	/** Whether someone may use the deployment's shared hosts (`ComputeServiceOptions.sharedHosts`); absent, everyone may. */
	readonly sharedHosts?: (userId: string) => Promise<boolean>;
	/** `KANTEL_REQUIRE_CONFINED_VMS` (`ComputeServiceOptions.requireConfinedVms`): see `refusesNewVms`. */
	readonly requireConfinedVms?: boolean;
	readonly ensureHosts: HostRefresh["ensureHosts"];
	readonly pinnableHost: HostAccess["pinnableHost"];
	readonly placementPool: PlacementPools["placementPool"];
}

export interface HostEligibility {
	refusesNewVms(host: StoredHost): boolean;
	requireHosts(
		hosts: readonly StoredHost[],
		accountId: string,
		type: SandboxType,
		labels: { readonly [key: string]: string },
		affine: boolean | readonly string[],
		shared: boolean,
		pin?: string,
		pool?: PoolChoice,
	): string[];
	requireHostsOrNone(
		hosts: readonly StoredHost[],
		accountId: string,
		type: SandboxType,
		labels: { readonly [key: string]: string },
		affine: boolean | readonly string[],
		shared: boolean,
		refuse?: boolean,
		pool?: PoolChoice,
	): string[];
	hostsAskedFor(
		principal: Principal,
		accountId: string,
		asked: Pick<computeSchema.CreateSandboxBody, "host" | "pool" | "hostLabels">,
		hosts: readonly StoredHost[],
		shared: boolean,
	): Promise<(type: SandboxType) => string[]>;
	/** The hosts an account's template may be built on (`TemplateServiceOptions.buildHosts`). */
	buildHosts(accountId: string, userId: string): Promise<readonly { readonly id: string; readonly poolId?: string }[]>;
}

export function createHostEligibility(options: HostEligibilityOptions): HostEligibility {
	const { ensureHosts, pinnableHost, placementPool } = options;

	/**
	 * Whether the deployment puts no new microVM on `host`: with `requireConfinedVms`, a host several accounts share that
	 * doesn't say its VMs are confined, one that says nothing (from before it could) included. What has its disk there
	 * still starts, resumes and forks there, so turning it on strands nothing. An account's own host is its own to trust.
	 */
	const refusesNewVms = (host: StoredHost): boolean =>
		options.requireConfinedVms === true &&
		host.accountId === undefined &&
		host.vmsConfined !== true &&
		host.tiers.includes("microvm");

	/**
	 * The hosts of `hosts` (`ensureHosts`'s answer) an account's sandbox of `type` may go on: online, running the type
	 * and carrying every label; `unavailable` when none does. An account with hosts of its own (account hosts) that
	 * qualify uses only those; otherwise the deployment's shared hosts. Another account's hosts never qualify.
	 *
	 * `affine`: for a machine or snapshot that already has a disk somewhere (start, resume, recover, fork, a create from
	 * a snapshot), every qualifying host the account may use, its own and shared alike, draining ones too (a drain stops
	 * new sandboxes, not what a host already holds). The backend boots it where its disk is, only if that host is in the
	 * list; preferring the account's hosts there would leave a disk on a shared host with nowhere eligible to boot.
	 * Where it may also go on a host that would first be sent a copy (a move, a create from a saved snapshot), the hosts
	 * that have it: any other is new to it, so must be one that takes new VMs (`refusesNewVms`).
	 *
	 * `shared`: whether the caller may use the shared hosts at all (`ComputeServiceOptions.sharedHosts`); without, only
	 * the account's own.
	 *
	 * `pin`: the one host it was asked to go on (`CreateSandboxBody.host`), whether or not the account has hosts of its
	 * own; `host_unavailable` when that host can't take it now.
	 *
	 * `pool`: the pools it may go in (`PoolChoice`), before its labels choose among their hosts; absent, any.
	 */
	function requireHosts(
		hosts: readonly StoredHost[],
		accountId: string,
		type: SandboxType,
		labels: { readonly [key: string]: string },
		affine: boolean | readonly string[],
		shared: boolean,
		pin?: string,
		pool?: PoolChoice,
	): string[] {
		if (pin !== undefined) {
			const pinned = hosts.find((host) => host.id === pin);
			const eligible =
				pinned === undefined ? [] : requireHostsOrNone([pinned], accountId, type, labels, affine, shared, false, pool);
			if (eligible.length === 0) {
				if (type === "microvm" && affine !== true && pinned?.state === "online" && refusesNewVms(pinned)) {
					throw placementError("unavailable", "host_unavailable", `The host ${pinned.name} ${UNCONFINED}`);
				}
				throw placementError(
					"unavailable",
					"host_unavailable",
					`The host ${pinned?.name ?? pin} can't run ${article(type)} ${type} sandbox now: it is offline, draining, doesn't run ${type} sandboxes or lacks the host labels asked for`,
				);
			}
			return eligible;
		}
		return requireHostsOrNone(hosts, accountId, type, labels, affine, shared, true, pool);
	}

	/** `requireHosts` without a pin: the eligible hosts, or with `refuse` an `unavailable` error when there are none. */
	function requireHostsOrNone(
		hosts: readonly StoredHost[],
		accountId: string,
		type: SandboxType,
		labels: { readonly [key: string]: string },
		affine: boolean | readonly string[],
		shared: boolean,
		refuse = false,
		pool?: PoolChoice,
	): string[] {
		// The hosts it may use, narrowed a check at a time, so a refusal says which check left none: its pool first.
		const up = hosts
			.filter((host) => host.accountId === accountId || (shared && host.accountId === undefined))
			.filter(
				(host) =>
					pool === undefined || (host.accountId === undefined ? host.poolId === pool.shared : host.poolId === pool.own),
			)
			.filter((host) => host.state === "online" || (affine !== false && host.state === "draining"));
		const typed = up.filter((host) => host.tiers.includes(type));
		const qualifying = typed.filter((host) =>
			Object.entries(labels).every(([key, value]) => host.labels[key] === value),
		);
		const own = qualifying.filter((host) => host.accountId === accountId);
		const holds = (host: StoredHost) => (typeof affine === "boolean" ? affine : affine.includes(host.id));
		const common = qualifying.filter(
			(host) => host.accountId === undefined && (type !== "microvm" || holds(host) || !refusesNewVms(host)),
		);
		const eligible = (affine !== false ? [...own, ...common] : own.length > 0 ? own : common).map((host) => host.id);
		if (eligible.length === 0 && refuse) {
			if (qualifying.length > 0) {
				throw placementError(
					"unavailable",
					affine === false ? "no_host_for_type" : "host_unavailable",
					`Every host that could run it ${UNCONFINED}`,
				);
			}
			// Bound to its disk or snapshot, it can go only on that one host, whatever else the fleet has: that host is the
			// reason, as it is when the boot finds it gone with other hosts up.
			const reason: PlacementReason =
				affine !== false
					? "host_unavailable"
					: up.length === 0
						? "no_host"
						: typed.length === 0
							? "no_host_for_type"
							: "no_host_with_labels";
			const what = `${article(type)} ${type} sandbox${reason === "no_host_with_labels" ? " with those host labels" : ""}`;
			throw placementError(
				"unavailable",
				reason,
				pool?.name !== undefined
					? `No host in pool ${pool.name} can run ${what} now`
					: shared
						? `No host can run ${what} now`
						: `No host of this account's own can run ${what} now. Add one with kantel hosts add, or under Hosts in the console`,
			);
		}
		return eligible;
	}

	/**
	 * The hosts a new sandbox naming a host, pool or labels may go on, for each type: what `getSandboxShapes` says may be
	 * asked of them, and what one of type `auto` is made by. Pinned to a host and naming no pool, it goes wherever that is.
	 */
	async function hostsAskedFor(
		principal: Principal,
		accountId: string,
		asked: Pick<computeSchema.CreateSandboxBody, "host" | "pool" | "hostLabels">,
		hosts: readonly StoredHost[],
		shared: boolean,
	): Promise<(type: SandboxType) => string[]> {
		const pinned = asked.host === undefined ? undefined : pinnableHost(principal, accountId, hosts, asked.host);
		const pool =
			pinned !== undefined && asked.pool === undefined
				? undefined
				: await placementPool(accountId, asked.pool, hosts, shared);
		const among = pinned === undefined ? hosts : [pinned];
		return (type) => requireHostsOrNone(among, accountId, type, asked.hostLabels ?? {}, false, shared, false, pool);
	}

	async function buildHosts(
		accountId: string,
		userId: string,
	): Promise<readonly { readonly id: string; readonly poolId?: string }[]> {
		const shared = options.sharedHosts === undefined || (await options.sharedHosts(userId));
		const known = await ensureHosts();
		try {
			return requireHosts(known, accountId, "microvm", {}, false, shared).map((id) => ({
				id,
				...pooled(known.find((host) => host.id === id)?.poolId),
			}));
		} catch {
			return [];
		}
	}

	return { refusesNewVms, requireHosts, requireHostsOrNone, hostsAskedFor, buildHosts };
}
