/**
 * Evacuations' routes: one begun, for the deployment's hosts or an account's own, and where each of its sandboxes has
 * got, as its caller may know it. Carrying it on is `hosts/evacuations.ts`'s.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { Principal } from "../auth.ts";
import type { SandboxBackend } from "../backend.ts";
import { movesOf } from "../capabilities.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import { LISTED_STATES } from "../sandbox-records.ts";
import type { ComputeStore, StoredEvacuation, StoredHost } from "../store.ts";
import { randomId } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import { evacuationProgress, evacuationSandboxOf } from "./evacuation-outcomes.ts";
import type { EvacuationRecords } from "./evacuation-records.ts";
import type { HostRegistry } from "./host-registry.ts";

type MemberRole = computeSchema.MemberRole;

type EvacuationRoutes =
	| "startHostEvacuation"
	| "getHostEvacuation"
	| "startAccountHostEvacuation"
	| "getAccountHostEvacuation";

export type EvacuationHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, EvacuationRoutes>;

export interface EvacuationRoutesOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly hosts: Pick<HostRegistry, "accountHostFor" | "connectedHosts" | "hostFor">;
	readonly access: Pick<SandboxAccess, "canSee">;
	/** Drains the host, as `updateHost` does. */
	readonly changeHost: (host: StoredHost, body: { readonly draining: boolean }) => Promise<unknown>;
	readonly records: Pick<EvacuationRecords, "settleEndedEvacuation">;
	readonly carryOnEvacuation: (hostId: string) => Promise<void>;
}

export function createEvacuationHandlers(options: EvacuationRoutesOptions): EvacuationHandlers {
	const { store, backend, now, changeHost, carryOnEvacuation } = options;
	const { keepGoing } = options.work;
	const { accountHostFor, connectedHosts, hostFor } = options.hosts;
	const { canSee } = options.access;
	const { settleEndedEvacuation } = options.records;

	/**
	 * An evacuation as the API answers it. Each sandbox is named only to a caller who may see it now: the deployment's
	 * super-admin (`everyName`), else one who may see its record as it is (`canSee`, in the account where they have
	 * `role`); one gone is judged as it was when taken. One moving says where its move has got, read from its record.
	 */
	async function evacuationView(
		principal: Principal,
		evacuation: StoredEvacuation,
		everyName: boolean,
		role?: MemberRole,
	): Promise<computeSchema.HostEvacuation> {
		const neededIds = evacuation.sandboxes
			.filter((item) => item.state === "moving" || !everyName)
			.map((item) => item.sandboxId);
		const records = new Map(
			neededIds.length === 0
				? []
				: (await store.sandboxes.list(undefined, { id: neededIds })).map((sandbox) => [sandbox.id, sandbox]),
		);
		const sandboxes = await Promise.all(
			evacuation.sandboxes.map(async (item): Promise<computeSchema.HostEvacuationSandbox> => {
				const record = item.state === "moving" || !everyName ? records.get(item.sandboxId) : undefined;
				const phase = item.state === "moving" ? record?.moving?.phase : undefined;
				// Its record as it is now, deleted or not; only one gone altogether is judged as it was, and never to a key
				// held to some sandboxes.
				const named =
					everyName ||
					(record !== undefined
						? role !== undefined && (await canSee(principal, record, role))
						: !(principal.kind === "key" && principal.limits.sandboxIds !== undefined) &&
							(item.visibility !== "private" || item.ownerUserId === principal.userId));
				return {
					sandboxId: item.sandboxId,
					...(named && item.name !== undefined ? { name: item.name } : {}),
					type: item.type,
					state: item.state,
					...(phase === undefined ? {} : { phase }),
					...(item.hostId === undefined ? {} : { hostId: item.hostId }),
					...(item.keptMemory === undefined ? {} : { keptMemory: item.keptMemory }),
					...(item.reason === undefined ? {} : { reason: item.reason }),
				};
			}),
		);
		return { hostId: evacuation.id, ...evacuationProgress(evacuation), sandboxes };
	}

	/** A host's last evacuation, `not_found` when it has had none. */
	async function evacuationOf(
		principal: Principal,
		hostId: string,
		everyName: boolean,
		role?: MemberRole,
	): Promise<computeSchema.HostEvacuation> {
		const read = await store.evacuations.get(hostId);
		if (read === undefined) throw new KantelError("not_found", "The host has had no evacuation");
		const evacuation = (await settleEndedEvacuation(read)) ?? read;
		return evacuationView(principal, evacuation, everyName, role);
	}

	/**
	 * `POST /hosts/{hostId}/evacuation`: drains the host, where it isn't draining, and begins moving every sandbox off
	 * it, carried on in the background (`carryOnEvacuation`) by this gateway, and should it go, by the sweep's. The one
	 * running already is answered as it is; one that has ended is begun again, with what is on the host now.
	 */
	async function startEvacuation(
		principal: Principal,
		host: StoredHost,
		everyName: boolean,
		role?: MemberRole,
	): Promise<computeSchema.HostEvacuation> {
		if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
		movesOf(backend);
		const running = await store.evacuations.get(host.id);
		if (running?.state === "running") return evacuationView(principal, running, everyName, role);
		if (!(await connectedHosts()).has(host.id)) {
			throw new KantelError("unavailable", "The host isn't connected: move its sandboxes off once it is back");
		}
		// Drained first, so no new sandbox lands on it as its sandboxes go.
		if (host.state !== "draining") await changeHost(host, { draining: true });
		// Its sandboxes listed as it begins, so the answer has them: written with the record, before any gateway holds it.
		const sandboxes = (await store.sandboxes.list({ hostId: host.id }, { state: LISTED_STATES })).flatMap((sandbox) => {
			const item = evacuationSandboxOf(host.id, undefined, sandbox, false);
			return item === undefined ? [] : [item];
		});
		const fresh: StoredEvacuation = {
			id: host.id,
			run: randomId("evac"),
			state: "running",
			startedAt: now(),
			by: {
				userId: principal.userId,
				superAdmin: everyName,
				...(principal.kind === "key"
					? { scopes: [...principal.scopes] }
					: principal.token?.scopes === undefined
						? {}
						: { scopes: [...principal.token.scopes] }),
			},
			sandboxes,
		};
		// One at a time: of two calls at once, one begins it and the other answers it.
		const begun =
			((await store.evacuations.insert(fresh))
				? fresh
				: await store.evacuations.update(host.id, (current) => (current.state === "running" ? undefined : fresh))) ??
			(await store.evacuations.get(host.id));
		if (begun === undefined) throw new KantelError("conflict", "The host's evacuation changed as it began; try again");
		keepGoing(carryOnEvacuation(host.id), "evacuation");
		return evacuationView(principal, begun, everyName, role);
	}

	return {
		startHostEvacuation: async (principal, { params }) =>
			startEvacuation(principal, await hostFor(principal, params.hostId), true),

		getHostEvacuation: async (principal, { params }) =>
			evacuationOf(principal, (await hostFor(principal, params.hostId)).id, true),

		startAccountHostEvacuation: async (principal, { params }) => {
			const { host, acting } = await accountHostFor(principal, params.hostId, "account:admin");
			return startEvacuation(principal, host, false, acting.role);
		},

		getAccountHostEvacuation: async (principal, { params }) => {
			const { host, acting } = await accountHostFor(principal, params.hostId, "account:read");
			return evacuationOf(principal, host.id, false, acting.role);
		},
	};
}
