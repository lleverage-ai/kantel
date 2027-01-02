/**
 * Hosts as their administrators have them, the deployment's or an account's own: the routes that list, join, show,
 * change, update and revoke them, and those of the public URL and grant keys hosts join by.
 *
 * It puts its parts together: a host as the API answers it (`host-views.ts`), the public URL and join tokens
 * (`host-joining.ts`), and what a revocation does to the sandboxes on a host (`host-revocation.ts`).
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { AccountFence } from "../accounts/account-fence.ts";
import { actingAccount, type Principal, requireScope } from "../auth.ts";
import type { SandboxBackend } from "../backend.ts";
import { offered } from "../capabilities.ts";
import { GRANT_KEY_UNAVAILABLE, type GrantKeyring } from "../disks/disk-grant-keys.ts";
import type { DiskHolders } from "../disks/disk-holders.ts";
import type { Events } from "../events.ts";
import type { Idempotency } from "../idempotency.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { SnapshotBytes } from "../snapshots/snapshot-bytes.ts";
import type { ComputeStore, StoredHost } from "../store.ts";
import type { TemplateService } from "../templates/templates.ts";
import type { Usage } from "../usage/usage.ts";
import type { GatewayWork } from "../work.ts";
import { createHostJoining, type HostJoining, publicOrigin } from "./host-joining.ts";
import type { HostRegistry } from "./host-registry.ts";
import { createHostRevocation, type HostRevocation } from "./host-revocation.ts";
import { createHostViews } from "./host-views.ts";
import { type PoolRecords, poolOwnerOf } from "./pools.ts";

export { isLoopbackUrl, publicOrigin } from "./host-joining.ts";

type HostAdminRoutes =
	| "listHosts"
	| "createHostJoinToken"
	| "getPublicUrl"
	| "setPublicUrl"
	| "getGrantKeys"
	| "rotateGrantKey"
	| "getHost"
	| "updateHost"
	| "updateHostAgent"
	| "checkHostUpdates"
	| "revokeHost"
	| "createAccountJoinToken"
	| "listAccountHosts"
	| "getAccountHost"
	| "updateAccountHost"
	| "updateAccountHostAgent"
	| "removeAccountHost";

export type HostAdminHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, HostAdminRoutes>;

export interface HostAdminOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** The control plane's public URL, where the deployment sets it, else the request's origin. */
	readonly publicUrl?: string;
	/** The join command shown with a join token (`ComputeServiceOptions.hostJoinCommand`). */
	readonly hostJoinCommand?: string;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "withState">;
	readonly hosts: HostRegistry;
	readonly pools: Pick<PoolRecords, "poolIn">;
	readonly templates: Pick<TemplateService, "markDirty">;
	readonly diskHolders: DiskHolders;
	readonly snapshotBytes: Pick<SnapshotBytes, "keepEverySnapshotsCopies">;
	readonly usage: Pick<Usage, "catchUpUsage" | "hostSparklines">;
	readonly once: Idempotency["once"];
	readonly fence: Pick<AccountFence, "boundTo">;
	readonly saying: Events["saying"];
	/** Asks the deployment to wake at a time, for a revocation to be finished. */
	readonly wake: (at: number) => Promise<void>;
	/** Tells the GitHub runner broker a host takes sandboxes again. */
	readonly tellRunnersOfHost: (hostId: string) => Promise<void>;
}

export interface HostAdmin
	extends Pick<HostJoining, "publicUrlView">,
		Pick<HostRevocation, "finishRevocations" | "revokeStoredHost"> {
	readonly handlers: HostAdminHandlers;
	/** Changes a host as `updateHost` does, for a caller already allowed to. */
	changeHost(
		host: StoredHost,
		body: {
			readonly name?: string;
			readonly labels?: { readonly [key: string]: string };
			readonly draining?: boolean;
			readonly pool?: string;
			readonly savedSnapshotBytesLimit?: number | null;
		},
	): Promise<computeSchema.Host>;
}

export function createHostAdmin(options: HostAdminOptions): HostAdmin {
	const { boundTo } = options.fence;
	const { store, backend, now, pools, templates, diskHolders, once, tellRunnersOfHost } = options;
	const { accountHostFor, ensureHosts, hostFor, moveHost, requireAccountHosts } = options.hosts;
	const { hostViews, hostView, changedView } = createHostViews(options);
	const { publicUrlView, mintJoinToken } = createHostJoining(options);
	const { revokeStoredHost, finishRevocations } = createHostRevocation({ ...options, changedView });

	/** The grant keys as the API answers them. */
	function grantKeysView(keys: GrantKeyring): computeSchema.GrantKeys {
		return {
			current: { id: keys.current.id, publicKey: keys.current.publicKey, since: keys.since },
			...(keys.next === undefined
				? {}
				: { next: { id: keys.next.id, publicKey: keys.next.publicKey, from: keys.next.from } }),
			retired: keys.retired.map((key) => ({ id: key.id, publicKey: key.publicKey, until: key.until })),
		};
	}

	async function changeHost(
		host: StoredHost,
		body: {
			readonly name?: string;
			readonly labels?: { readonly [key: string]: string };
			readonly draining?: boolean;
			readonly pool?: string;
			readonly savedSnapshotBytesLimit?: number | null;
		},
	): Promise<computeSchema.Host> {
		if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
		// A move to another pool of its owner's (`moveHost`), made on its own.
		if (body.pool !== undefined) {
			if (
				body.name !== undefined ||
				body.labels !== undefined ||
				body.draining !== undefined ||
				body.savedSnapshotBytesLimit !== undefined
			) {
				throw new KantelError("invalid", "Move a host to another pool on its own, with no other change");
			}
			return changedView(host, await moveHost(host, await pools.poolIn(poolOwnerOf(host), body.pool)));
		}
		// A drain or undrain takes the next place in order here first (an undrain ending the drain here with it, so a move
		// checked under the drain won't land), then is told the registry with it, which takes it only over an older one.
		let epoch: number | undefined;
		if (body.draining !== undefined) {
			const draining = body.draining;
			const ordered = await store.hosts.update(host.id, (current) => {
				if (current.state === "revoked") return undefined;
				const next = (current.drainEpoch ?? 0) + 1;
				if (draining === false && current.state === "draining") {
					const { drainedAt: _drainedAt, ...rest } = current;
					return { ...rest, drainEpoch: next, state: "online" as const };
				}
				return {
					...current,
					drainEpoch: next,
				};
			});
			if (ordered === undefined) throw new KantelError("conflict", "The host is revoked");
			epoch = ordered.drainEpoch;
		}
		await backend.joinedHosts?.update(host.id, {
			...(body.name === undefined ? {} : { name: body.name }),
			...(body.labels === undefined ? {} : { labels: { ...body.labels } }),
			...(body.draining === undefined ? {} : { draining: body.draining, drainEpoch: epoch }),
		});
		// On the record as it is now: a revocation that landed meanwhile stays (and the change is refused).
		let revoked = false;
		const updated = await store.hosts.update(host.id, (current) => {
			revoked = current.state === "revoked";
			if (revoked) return undefined;
			let state = current.state;
			const { savedSnapshotBytesLimit: kept, drainedAt: keptDrainedAt, ...rest } = current;
			let drainedAt = keptDrainedAt;
			// A drain only while it is still the latest: a later undrain stands.
			if (body.draining === true && current.drainEpoch === epoch) {
				if (current.state !== "draining") drainedAt = now();
				state = "draining";
			}
			if (state !== "draining") drainedAt = undefined;
			const limit = body.savedSnapshotBytesLimit === undefined ? kept : (body.savedSnapshotBytesLimit ?? undefined);
			return {
				...rest,
				name: body.name ?? current.name,
				labels: body.labels === undefined ? current.labels : { ...body.labels },
				state,
				...(drainedAt === undefined ? {} : { drainedAt }),
				...(limit === undefined ? {} : { savedSnapshotBytesLimit: limit }),
			};
		});
		if (revoked) throw new KantelError("conflict", "The host is revoked");
		if (updated === undefined) throw new KantelError("not_found", "No such host");
		templates.markDirty();
		if (body.draining === false || body.labels !== undefined) await tellRunnersOfHost(host.id);
		return changedView(host, updated);
	}

	/**
	 * Asks the backend to move a host to the version it should run, and records that it's on its way (`updating`) until
	 * the host connects on it.
	 */
	async function updateHostAgentOf(host: StoredHost): Promise<computeSchema.Host> {
		if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
		const joined = offered(backend.joinedHosts, "This deployment's hosts aren't updated from the control plane");
		// From before it is asked, so a failure the host says after is this one's, however long the answer took.
		const requestedAt = now();
		const { version } = await joined.updateAgent(host.id);
		const updating = { version, requestedAt };
		const updated = await store.hosts.update(host.id, (current) => ({ ...current, updating }));
		return changedView(host, updated ?? { ...host, updating });
	}

	const handlers: HostAdminHandlers = {
		// Hosts.

		listHosts: async (principal) => {
			requireScope(principal, "hosts:admin");
			return { items: await hostViews(await ensureHosts(), "all") };
		},

		createHostJoinToken: async (principal, { body, idempotencyKey }, request) => {
			requireScope(principal, "hosts:admin");
			return once(principal, "createHostJoinToken", { body, idempotencyKey }, () => mintJoinToken(body, request), {
				secret: true,
			});
		},

		getPublicUrl: async (principal, _input, request) => {
			requireScope(principal, "hosts:admin");
			return publicUrlView(request);
		},

		setPublicUrl: async (principal, { body }, request) => {
			requireScope(principal, "hosts:admin");
			if (body.publicUrl === null) await store.settings.delete("publicUrl");
			else {
				await store.settings.put({
					id: "publicUrl",
					value: publicOrigin(body.publicUrl),
					updatedAt: now(),
					updatedBy: principal.userId,
				});
			}
			return publicUrlView(request);
		},

		getGrantKeys: async (principal) => {
			requireScope(principal, "hosts:admin");
			const keys = await diskHolders.keys();
			if (keys === undefined) throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
			return grantKeysView(keys);
		},

		rotateGrantKey: async (principal) => {
			requireScope(principal, "hosts:admin");
			return grantKeysView(await diskHolders.rotate(principal.userId));
		},

		getHost: async (principal, { params }) => hostView(await hostFor(principal, params.hostId)),

		updateHost: async (principal, { params, body }) => changeHost(await hostFor(principal, params.hostId), body),

		updateHostAgent: async (principal, { params }) => updateHostAgentOf(await hostFor(principal, params.hostId)),

		checkHostUpdates: async (principal) => {
			requireScope(principal, "hosts:admin");
			const joined = offered(backend.joinedHosts, "This deployment doesn't read Kantel's latest kantel-host release");
			const found = await joined.checkUpdates();
			return {
				checked: found.checked,
				...(found.latestVersion === undefined ? {} : { latestVersion: found.latestVersion }),
			};
		},

		revokeHost: async (principal, { params }) => revokeStoredHost(await hostFor(principal, params.hostId)),

		// An account's own hosts.

		createAccountJoinToken: async (principal, { body, idempotencyKey }, request) => {
			requireAccountHosts();
			const acting = await actingAccount(store, principal, body.account);
			const { account, role } = acting;
			requireScope(principal, "account:admin", role);
			return once(
				principal,
				"createAccountJoinToken",
				{ body, idempotencyKey },
				async () => {
					const made = await mintJoinToken(body, request, {
						accountId: account.id,
						createdBy: principal.userId,
						...boundTo(acting),
					});
					return { ...made, accountId: account.id };
				},
				{ secret: true },
			);
		},

		listAccountHosts: async (principal, { query }) => {
			requireAccountHosts();
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			const owned = (await ensureHosts()).filter((host) => host.accountId === account.id);
			return { items: await hostViews(owned, "subset") };
		},

		getAccountHost: async (principal, { params }) =>
			hostView((await accountHostFor(principal, params.hostId, "account:read")).host),

		updateAccountHost: async (principal, { params, body }) =>
			changeHost((await accountHostFor(principal, params.hostId, "account:admin")).host, body),

		updateAccountHostAgent: async (principal, { params }) =>
			updateHostAgentOf((await accountHostFor(principal, params.hostId, "account:admin")).host),

		removeAccountHost: async (principal, { params }) =>
			revokeStoredHost((await accountHostFor(principal, params.hostId, "account:admin")).host),
	};

	return { handlers, changeHost, revokeStoredHost, finishRevocations, publicUrlView };
}
