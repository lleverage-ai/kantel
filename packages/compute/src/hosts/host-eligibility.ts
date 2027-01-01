/**
 * Which hosts a sandbox may go on, of those `ensureHosts` answered: by its account, pool, type and labels, the host it is
 * pinned to or whose disk it has, and whether a host takes new microVMs; and the refusal that says why none may.
 */
import type { computeSchema } from "@kantel/api";
import { type PlacementReason, placementError } from "@kantel/contracts";
import { type Principal, requireScope } from "../auth.ts";
import type { StoredHost } from "../store.ts";
import type { HostAccess } from "./host-access.ts";
import type { HostRefresh } from "./host-refresh.ts";
import type { PlacementPools } from "./placement-pools.ts";
import { type PoolChoice, pooled } from "./pools.ts";

type SandboxType = computeSchema.SandboxType;

/** Who asks for a new sandbox, for a refusal to say what they can do about it: with their role in its account. */
export interface HostsAsker {
	readonly principal: Principal;
	readonly role: computeSchema.MemberRole;
}

/** Whether `requireScope` lets them. */
function may({ principal, role }: HostsAsker, scope: computeSchema.ApiKeyScope): boolean {
	try {
		requireScope(principal, scope, role);
		return true;
	} catch {
		return false;
	}
}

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
	/** `KANTEL_ACCOUNT_HOSTS`: an account may have hosts of its own. */
	readonly accountHosts?: boolean;
	readonly ensureHosts: HostRefresh["ensureHosts"];
	readonly pinnableHost: HostAccess["pinnableHost"];
	readonly placementPool: PlacementPools["placementPool"];
}

/** What a sandbox asks of the hosts it may go on. */
export interface HostsWanted {
	readonly accountId: string;
	readonly type: SandboxType;
	/** The labels each host must carry. */
	readonly labels: { readonly [key: string]: string };
	/**
	 * For a machine or snapshot that already has a disk somewhere (start, resume, recover, fork, a create from a snapshot),
	 * every qualifying host the account may use, its own and shared alike, draining ones too (a drain stops new sandboxes,
	 * not what a host already holds). The backend boots it where its disk is, only if that host is in the list; preferring
	 * the account's hosts there would leave a disk on a shared host with nowhere eligible to boot. Where it may also go on
	 * a host that would first be sent a copy (a move, a create from a saved snapshot), the hosts that have it: any other is
	 * new to it, so must be one that takes new VMs (`refusesNewVms`).
	 */
	readonly affine: boolean | readonly string[];
	/**
	 * Whether the caller may use the shared hosts at all (`ComputeServiceOptions.sharedHosts`); without, only the
	 * account's own.
	 */
	readonly shared: boolean;
	/** The pools it may go in (`PoolChoice`), before its labels choose among their hosts; absent, any. */
	readonly pool?: PoolChoice;
	/** What a refusal calls it, where nobody asked for its type: "a sandbox". Absent, by its type. */
	readonly called?: string;
	/** Who asks for a new one. Absent, a refusal says only what the account could do. */
	readonly asker?: HostsAsker;
}

export interface HostEligibility {
	refusesNewVms(host: StoredHost): boolean;
	requireHosts(
		hosts: readonly StoredHost[],
		wanted: HostsWanted & {
			/**
			 * The one host it was asked to go on (`CreateSandboxBody.host`), whether or not the account has hosts of its own;
			 * `host_unavailable` when that host can't take it now.
			 */
			readonly pin?: string;
		},
	): string[];
	requireHostsOrNone(hosts: readonly StoredHost[], wanted: HostsWanted): string[];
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
	 */
	function requireHosts(
		hosts: readonly StoredHost[],
		{ pin, ...wanted }: HostsWanted & { readonly pin?: string },
	): string[] {
		const { type, affine, shared, pool, called } = wanted;
		const what = called ?? `${article(type)} ${type} sandbox`;
		if (pin !== undefined) {
			const pinned = hosts.find((host) => host.id === pin);
			const eligible = pinned === undefined ? [] : requireHostsOrNone([pinned], wanted);
			if (eligible.length === 0) {
				if (type === "microvm" && affine !== true && pinned?.state === "online" && refusesNewVms(pinned)) {
					throw placementError("unavailable", "host_unavailable", `The host ${pinned.name} ${UNCONFINED}`);
				}
				throw placementError(
					"unavailable",
					"host_unavailable",
					`The host ${pinned?.name ?? pin} can't run ${what} now: it is offline, draining, doesn't run ${called === undefined ? `${type} sandboxes` : "its type"} or lacks the host labels asked for`,
				);
			}
			return eligible;
		}
		const { inReach, up, typed, qualifying, eligible } = narrowed(hosts, wanted);
		if (eligible.length > 0) return eligible;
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
		const where =
			pool?.name !== undefined ? `No host in pool ${pool.name}` : shared ? "No host" : "No host of this account's own";
		const labelled = reason === "no_host_with_labels" ? " with those host labels" : "";
		// Another host is no help to one bound to where its disk is.
		const step = affine === false ? stepFor(wanted, reason === "no_host" ? inReach : []) : "";
		throw placementError("unavailable", reason, `${where} can run ${what}${labelled} now${step}`);
	}

	/**
	 * What whoever asks can do for there to be a host: add one to the deployment, for its admin, or to the account, for
	 * someone who runs it, or else ask one of them to. `away`: hosts that would be looked at were they up, which are named
	 * as something to bring back only to someone who may know of them (`mayKnowHost`).
	 */
	function stepFor({ accountId, shared, pool, asker }: HostsWanted, away: readonly StoredHost[]): string {
		// A pool it named is the account's or the deployment's. Naming none, a host of either would do.
		const own = options.accountHosts === true && (pool?.name === undefined || pool.own !== undefined);
		const common = shared && (pool?.name === undefined || pool.shared !== undefined);
		if (asker === undefined)
			return shared ? "" : ". An admin of the account can add one with kantel hosts add, or under Hosts in the console";
		if (!own && !common) return "";
		const operator = common && may(asker, "hosts:admin");
		const back = away.some((host) => host.state !== "revoked" && (operator || host.accountId === accountId));
		if (!operator && !(own && may(asker, "account:admin"))) {
			const whom = own ? "the account" : "this deployment";
			return `. Ask an admin of ${whom} to ${back ? "bring one back online, or add one" : "add one"}`;
		}
		const into = pool?.name === undefined ? "" : ` --pool ${pool.name}`;
		const command = `${operator ? "kantel-admin host add" : "kantel hosts add"}${into}`;
		return `. ${back ? "Bring one back online, or add one" : "Add one"} with ${command}, or under Hosts in the console`;
	}

	/** `requireHosts` without a pin or a refusal: the eligible hosts, if any. */
	const requireHostsOrNone = (hosts: readonly StoredHost[], wanted: HostsWanted): string[] =>
		narrowed(hosts, wanted).eligible;

	/** The hosts it may use, narrowed a check at a time, so a refusal says which check left none: its pool first. */
	function narrowed(hosts: readonly StoredHost[], { accountId, type, labels, affine, shared, pool }: HostsWanted) {
		const inReach = hosts
			.filter((host) => host.accountId === accountId || (shared && host.accountId === undefined))
			.filter(
				(host) =>
					pool === undefined || (host.accountId === undefined ? host.poolId === pool.shared : host.poolId === pool.own),
			);
		const up = inReach.filter((host) => host.state === "online" || (affine !== false && host.state === "draining"));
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
		return { inReach, up, typed, qualifying, eligible };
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
		return (type) =>
			requireHostsOrNone(among, { accountId, type, labels: asked.hostLabels ?? {}, affine: false, shared, pool });
	}

	async function buildHosts(
		accountId: string,
		userId: string,
	): Promise<readonly { readonly id: string; readonly poolId?: string }[]> {
		const shared = options.sharedHosts === undefined || (await options.sharedHosts(userId));
		const known = await ensureHosts();
		try {
			return requireHosts(known, { accountId, type: "microvm", labels: {}, affine: false, shared }).map((id) => ({
				id,
				...pooled(known.find((host) => host.id === id)?.poolId),
			}));
		} catch {
			return [];
		}
	}

	return { refusesNewVms, requireHosts, requireHostsOrNone, hostsAskedFor, buildHosts };
}
