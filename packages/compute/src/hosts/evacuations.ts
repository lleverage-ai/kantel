/**
 * Evacuations: a host's sandboxes moved off it, a few at a time, by whichever gateway holds the evacuation's lease, and
 * where each got to (docs/design/disk-store.md, "Draining a host"). Carrying one on is here, and which this gateway is at
 * is kept here; its record, its moves and its routes are each a file's beside it.
 */
import type { computeSchema } from "@kantel/api";
import type { Principal } from "../auth.ts";
import type { SandboxBackend } from "../backend.ts";
import { keepRenewed, leaseLapsed } from "../claims.ts";
import { delay } from "../not-running.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import type { ComputeStore, StoredEvacuation, StoredHost, StoredSandbox } from "../store.ts";
import { randomSlug } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import { createEvacuationMoves, type HeldEvacuation } from "./evacuation-moves.ts";
import { evacuationDone } from "./evacuation-outcomes.ts";
import { createEvacuationRecords } from "./evacuation-records.ts";
import { createEvacuationHandlers, type EvacuationHandlers } from "./evacuation-routes.ts";
import type { HostRegistry } from "./host-registry.ts";

type MemberRole = computeSchema.MemberRole;

/** How long an evacuation's gateway holds it without saying so before another (the sweep) takes it on. */
export const EVACUATION_LEASE_MS = 60_000;
/** How often an evacuation's gateway says it still holds it. */
const EVACUATION_HEARTBEAT_MS = 15_000;
/** How long an evacuation's gateway waits before it looks at the host again, when no move of its has ended. */
const EVACUATION_TICK_MS = 2_000;

export interface EvacuationsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing">;
	readonly hosts: Pick<HostRegistry, "accountHostFor" | "connectedHosts" | "ensureHosts" | "hostFor">;
	readonly access: Pick<SandboxAccess, "canSee">;
	/** Drains the host, as `updateHost` does. */
	readonly changeHost: (host: StoredHost, body: { readonly draining: boolean }) => Promise<unknown>;
	readonly moveToHost: (
		principal: Principal,
		role: MemberRole,
		sandboxId: string,
		body: computeSchema.MoveSandboxBody,
		from?: string,
	) => Promise<StoredSandbox>;
	/** Asks the deployment to wake at a time, for a gateway to carry it on should this one go. */
	readonly wake: (at: number) => Promise<void>;
}

export interface Evacuations {
	readonly handlers: EvacuationHandlers;
	/** The evacuations this gateway is carrying on now. */
	readonly evacuating: { has(hostId: string): boolean };
	carryOnEvacuation(hostId: string): Promise<void>;
	settleEndedEvacuation(evacuation: StoredEvacuation): Promise<StoredEvacuation | undefined>;
}

export function createEvacuations(options: EvacuationsOptions): Evacuations {
	const { store, now, wake } = options;
	const { closed } = options.work;
	const { connectedHosts, ensureHosts } = options.hosts;
	const records = createEvacuationRecords(options);
	const { endEvacuation, lookAtEvacuation, settleEndedEvacuation } = records;
	const { beginMoves, evacuatorOf } = createEvacuationMoves({ ...options, records });

	/** The hosts whose evacuation this gateway is carrying on. */
	const evacuating = new Set<string>();

	/**
	 * Carries on a host's evacuation, holding it (`lease`, said every `EVACUATION_HEARTBEAT_MS`) so one gateway at a
	 * time does. Each look at the host (`lookAtEvacuation`) takes in what changed, then a few moves (`beginMoves`)
	 * are under way at once, counting those it finds moving that it didn't begin (a gateway gone, settled by the sweep).
	 * It ends once each sandbox has moved, been skipped or failed, or as the host is undrained (`stopped`, once every move
	 * under way has ended, those taken on included) or revoked (`failed`, once its own have; the rest are settled after,
	 * `settleEndedEvacuation`). While the host isn't connected, it waits. A gateway that dies leaves it held until its lease runs out, and the
	 * sweep then carries it on.
	 */
	async function carryOnEvacuation(hostId: string): Promise<void> {
		if (evacuating.has(hostId)) return;
		const token = randomSlug(12);
		const claimed = await store.evacuations.update(hostId, (current) =>
			current.state !== "running" || !leaseLapsed(current.lease, now())
				? undefined
				: { ...current, lease: { token, until: now() + EVACUATION_LEASE_MS } },
		);
		if (claimed === undefined) return;
		evacuating.add(hostId);
		// Should this gateway go, another takes it on once this lease runs out.
		wake(claimed.lease?.until ?? now() + EVACUATION_LEASE_MS).catch((error: unknown) =>
			console.error("kantel: could not schedule evacuation wake", error),
		);
		const { run } = claimed;
		const lease = keepRenewed(
			async () => {
				const renewed = await store.evacuations.update(hostId, (current) =>
					current.lease?.token === token && current.state === "running"
						? { ...current, lease: { token, until: now() + EVACUATION_LEASE_MS } }
						: undefined,
				);
				return renewed !== undefined;
			},
			EVACUATION_HEARTBEAT_MS,
			{ what: "renewing an evacuation lease", about: hostId, now },
		);
		const moves = new Map<string, Promise<void>>();
		try {
			const evacuator = await evacuatorOf(claimed);
			const held: HeldEvacuation = { hostId, run, token, lease, evacuator, moves };
			// Why it is ending (undrained, revoked): no move begins after, and it ends once those under way have.
			let stopping: { readonly state: "stopped" | "failed"; readonly reason: string } | undefined;
			while (!closed.aborted && !lease.lost()) {
				const host = (await ensureHosts()).find((known) => known.id === hostId);
				if (host === undefined || host.state === "revoked") {
					stopping = { state: "failed", reason: "The host was revoked" };
				} else if (host.state !== "draining") {
					stopping ??= { state: "stopped", reason: "The host was undrained" };
				}
				const looked = await lookAtEvacuation(hostId, run, token, new Set(moves.keys()));
				if (looked === undefined || looked.lease?.token !== token) return;
				// Under way: those its record has moving (this gateway's, and any it took on from one gone), and this one's.
				const underWay = new Set([
					...looked.sandboxes.filter((item) => item.state === "moving").map((item) => item.sandboxId),
					...moves.keys(),
				]);
				if (stopping !== undefined) {
					// A revoked host's moves may never settle: they are settled after it ends (`settleEndedEvacuation`).
					if (moves.size === 0 && (underWay.size === 0 || stopping.state === "failed")) {
						await endEvacuation(hostId, run, token, stopping.state, stopping.reason);
						return;
					}
				} else if (underWay.size === 0 && looked.sandboxes.every(evacuationDone)) {
					await endEvacuation(
						hostId,
						run,
						token,
						looked.sandboxes.some((item) => item.state === "failed") ? "failed" : "done",
					);
					return;
				} else if ((await connectedHosts()).has(hostId)) {
					await beginMoves(held, looked, underWay.size);
				}
				const tick = delay(EVACUATION_TICK_MS);
				await Promise.race([tick.done, ...moves.values()]);
				tick.cancel();
			}
		} finally {
			lease.end();
			evacuating.delete(hostId);
			// Let go, so another gateway may take it on at once (a move of this one's still under way is waited for there).
			await store.evacuations
				.update(hostId, (current) => {
					if (current.lease?.token !== token) return undefined;
					const { lease: _lease, ...rest } = current;
					return rest;
				})
				.catch(() => undefined);
		}
	}

	const handlers = createEvacuationHandlers({ ...options, records, carryOnEvacuation });

	return { handlers, evacuating, carryOnEvacuation, settleEndedEvacuation };
}
