/**
 * Which hosts a caller may use, be told of or name: the deployment's shared ones, and an account's own. A host they may
 * not know of is `not_found`, as one that doesn't exist is.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { type Acting, accountById, type Principal, requireScope } from "../auth.ts";
import type { ComputeServiceOptions } from "../service-types.ts";
import type { ComputeStore, ListedSandbox, StoredHost } from "../store.ts";
import { notFound } from "../util.ts";
import type { HostRefresh } from "./host-refresh.ts";

type Sandbox = computeSchema.Sandbox;

export interface HostAccessOptions {
	readonly store: ComputeStore;
	/** Whether someone may use the deployment's shared hosts (`ComputeServiceOptions.sharedHosts`); absent, everyone may. */
	readonly sharedHosts?: ComputeServiceOptions["sharedHosts"];
	/** `KANTEL_ACCOUNT_HOSTS`. Off, a call for an account's own hosts is `not_supported`. */
	readonly accountHosts?: boolean;
	readonly ensureHosts: HostRefresh["ensureHosts"];
}

export interface HostAccess {
	mayShare(principal: Principal, options?: { readonly fresh?: boolean }): Promise<boolean>;
	requireAccountHosts(): void;
	/** A host, for a super-admin. */
	hostFor(principal: Principal, hostId: string): Promise<StoredHost>;
	accountHostFor(
		principal: Principal,
		hostId: string,
		scope: "account:read" | "account:admin",
	): Promise<{ host: StoredHost; acting: Acting }>;
	mayKnowHost(principal: Principal, host: StoredHost, accountId: string): boolean;
	pinnableHost(
		principal: Principal,
		accountId: string,
		hosts: readonly StoredHost[],
		ref: string,
		how?: { readonly revoked?: boolean },
	): StoredHost;
	hostOfView(
		sandbox: ListedSandbox,
		principal: Principal,
		hosts?: Map<string, Promise<StoredHost | undefined>>,
	): Promise<Pick<Sandbox, "hostId" | "hostName">>;
}

export function createHostAccess(options: HostAccessOptions): HostAccess {
	const { store, ensureHosts } = options;

	/**
	 * Whether `principal` may use the deployment's shared hosts (`ComputeServiceOptions.sharedHosts`). A super-admin
	 * always may.
	 */
	async function mayShare(principal: Principal, asked?: { readonly fresh?: boolean }): Promise<boolean> {
		if (options.sharedHosts === undefined || principal.superAdmin) return true;
		return options.sharedHosts(principal.userId, asked);
	}

	/**
	 * Whether `principal` may be told that `host` exists, and which of an account's sandboxes run on it: a super-admin any
	 * host, anyone else only a host of the account the sandbox is in (account hosts).
	 */
	const mayKnowHost = (principal: Principal, host: StoredHost, accountId: string): boolean =>
		principal.superAdmin || (host.accountId !== undefined && host.accountId === accountId);

	/**
	 * The host `ref` (an ID or a name) names, for a sandbox of `accountId` to be pinned to (or, with `revoked`, for its
	 * sandboxes to be listed by): one of the account's own hosts, or for a super-admin a shared one. Another account's
	 * host, and for anyone else a shared host, is `not_found`, as `accountHostFor` answers, so a host's existence isn't
	 * given away.
	 */
	function pinnableHost(
		principal: Principal,
		accountId: string,
		hosts: readonly StoredHost[],
		ref: string,
		{ revoked = false }: { readonly revoked?: boolean } = {},
	): StoredHost {
		const known = hosts.filter(
			(host) =>
				(revoked || host.state !== "revoked") &&
				(host.accountId === undefined ? principal.superAdmin : host.accountId === accountId),
		);
		const byId = known.find((host) => host.id === ref);
		if (byId !== undefined) return byId;
		const named = known.filter((host) => host.name === ref);
		if (named.length > 1) throw new KantelError("invalid", `${named.length} hosts are named ${ref}: give its ID`);
		const [host] = named;
		if (host === undefined) throw notFound("host");
		return host;
	}

	/**
	 * The host a sandbox is on, as `principal` may be told it (`mayKnowHost`): its ID and name, or nothing. `hosts` keeps
	 * the host records read for one answer, so a page of sandboxes on a few hosts reads each once.
	 */
	async function hostOfView(
		sandbox: ListedSandbox,
		principal: Principal,
		hosts: Map<string, Promise<StoredHost | undefined>> = new Map(),
	): Promise<Pick<Sandbox, "hostId" | "hostName">> {
		const id = sandbox.hostId;
		if (id === undefined) return {};
		let read = hosts.get(id);
		if (read === undefined) {
			read = store.hosts.get(id);
			hosts.set(id, read);
		}
		const host = await read;
		// A super-admin is shown the ID of a host it has no record of, as before hosts were recorded.
		if (host === undefined) return principal.superAdmin ? { hostId: id } : {};
		return mayKnowHost(principal, host, sandbox.accountId) ? { hostId: id, hostName: host.name } : {};
	}

	async function hostFor(principal: Principal, hostId: string): Promise<StoredHost> {
		requireScope(principal, "hosts:admin");
		const host = (await ensureHosts()).find((known) => known.id === hostId);
		if (host === undefined) throw notFound("host");
		return host;
	}

	const requireAccountHosts = () => {
		if (options.accountHosts !== true) {
			throw new KantelError("not_supported", "Account hosts are off on this deployment (KANTEL_ACCOUNT_HOSTS)");
		}
	};

	/**
	 * One of an account's own hosts, for a caller in that account with `scope`. A host of an account the caller isn't
	 * in, and a shared host, are `not_found`, so a host's existence isn't given away.
	 */
	async function accountHostFor(
		principal: Principal,
		hostId: string,
		scope: "account:read" | "account:admin",
	): Promise<{ host: StoredHost; acting: Acting }> {
		requireAccountHosts();
		const host = (await ensureHosts()).find((known) => known.id === hostId);
		if (host?.accountId === undefined) throw notFound("host");
		const acting = await accountById(store, principal, host.accountId).catch(() => {
			throw notFound("host");
		});
		requireScope(principal, scope, acting.role);
		return { host, acting };
	}

	return { mayShare, requireAccountHosts, hostFor, accountHostFor, mayKnowHost, pinnableHost, hostOfView };
}
