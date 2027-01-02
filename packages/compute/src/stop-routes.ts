/**
 * The calls that stop, pause and delete a sandbox. Each checks who asks and what the sandbox is at, and settles a move or
 * a loss in its way first; the stop or the delete itself is `stops.ts`'s. It needs those parts and keeps nothing.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { Principal } from "./auth.ts";
import type { SandboxClaims } from "./claims.ts";
import type { LostHosts } from "./hosts/lost-hosts.ts";
import type { Idempotency } from "./idempotency.ts";
import type { Makers } from "./makers.ts";
import type { Moves } from "./moves.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import { madeAt, NOT_DELETED, type SandboxRecords } from "./sandbox-records.ts";
import type { SandboxViews } from "./sandbox-view.ts";
import type { Stops } from "./stops.ts";
import type { StoredSandbox } from "./store.ts";
import type { GatewayWork } from "./work.ts";

type Sandbox = computeSchema.Sandbox;

export interface StopRoutesOptions {
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "aheadOf" | "keepGoing">;
	readonly records: Pick<SandboxRecords, "mustGetSandbox" | "transition" | "withState">;
	readonly claims: Pick<SandboxClaims, "stale">;
	readonly access: Pick<SandboxAccess, "sandboxFor" | "settledFor">;
	readonly makers: Pick<Makers, "actorOf">;
	readonly moves: Pick<Moves, "settleStuckMove">;
	readonly lostHosts: Pick<LostHosts, "settleLoss">;
	readonly stops: Pick<Stops, "beginStop" | "completeDelete">;
	readonly once: Idempotency["once"];
	readonly sandboxView: SandboxViews["sandboxView"];
}

export interface StopRoutes {
	readonly handlers: Pick<RouteHandlers<SignedInComputeRoutes, Principal>, "deleteSandbox" | "stopSandbox">;
	deleteSandbox(principal: Principal, sandboxId: string, idempotencyKey?: string): Promise<Sandbox>;
}

export function createStopRoutes(options: StopRoutesOptions): StopRoutes {
	const { now, claims, once, sandboxView } = options;
	const { aheadOf, keepGoing } = options.work;
	const { mustGetSandbox, transition, withState } = options.records;
	const { sandboxFor, settledFor } = options.access;
	const { actorOf } = options.makers;
	const { settleStuckMove } = options.moves;
	const { settleLoss } = options.lostHosts;
	const { beginStop, completeDelete } = options.stops;

	/**
	 * `DELETE /sandboxes/{id}`. Without a key, a delete once it is done is `not_found`, as a deleted sandbox is. With one, a
	 * retry answers the first call's answer: the check is inside, as a deleted sandbox isn't found, and the key is the
	 * caller's own.
	 */
	async function deleteSandbox(principal: Principal, sandboxId: string, idempotencyKey?: string): Promise<Sandbox> {
		return once(principal, "deleteSandbox", { params: { sandboxId }, idempotencyKey }, async () => {
			const { sandbox } = await sandboxFor(principal, sandboxId, "sandboxes:delete");
			let current = await aheadOf(sandbox.id, () => settledFor(principal, sandbox.id, "sandboxes:delete"));
			if (current.state === "deleted") return sandboxView(current, principal);
			// A move under way is settled first, so a delete never leaves one unsettled (its copy on another host unknown):
			// one another gateway is at is waited for by the caller; one gone quiet is settled here, and one that can't be
			// settled yet (a host it used away) is refused as it is, still moving. That is in any state: a running sandbox's
			// move leaves it running until it is stopped, and a stop or exit meanwhile leaves its move to be settled.
			if (current.moving !== undefined) {
				if (!claims.stale("moving", current)) {
					throw new KantelError("conflict", "The sandbox is moving to another host; delete it once the move ends");
				}
				await settleStuckMove(current).catch(() => undefined);
				current = await mustGetSandbox(sandbox.id);
				if (current.moving !== undefined) {
					throw new KantelError(
						"unavailable",
						"The sandbox's move can't be settled yet (a host it used doesn't answer); delete it once it has been",
					);
				}
			}
			// A sandbox is deleted from any state, so the move is refused only once another call has deleted it. A delete
			// already under way (on another gateway, or one that died) is done again: destroying is idempotent, and only one
			// of them writes `deleted`.
			// Never over a move begun since the read above (on another gateway): that is refused as one seen would be.
			// A loss begun and not finished (`losing`, `lostEvent`) is settled first, the one way every caller does
			// (`settleLoss`): where a lost host's fence holds it, it is recorded lost, with its event, before it is deleted,
			// so a delete never consumes a fence without its loss. It never goes `deleting` over one, and one begun since the
			// read above (another gateway's pass) is settled too. A pass that finds it `deleting` begins none.
			const pending = (sandbox: StoredSandbox) => sandbox.losing !== undefined || sandbox.lostEvent !== undefined;
			let began: Awaited<ReturnType<typeof transition>> | undefined;
			for (let tries = 0; tries < 3; tries += 1) {
				if (pending(current)) {
					// Recorded lost, never made again on another host only to be deleted.
					await settleLoss(current, false);
					current = await mustGetSandbox(current.id);
				}
				began = await transition(
					current.id,
					NOT_DELETED,
					(latest) =>
						withState(latest, "deleting", {
							// All another gateway needs to finish it, should this one go: what it was before any delete of it, who
							// asks, and this gateway's claim.
							deleteOwed: {
								at: latest.deleteOwed?.at ?? now(),
								previousState: latest.deleteOwed?.previousState ?? latest.state,
								...madeAt(latest),
								actor: actorOf(principal),
								claimedAt: now(),
							},
						}),
					(latest) => latest.moving === undefined && !pending(latest),
				);
				if ("moved" in began || !pending(began.lost) || began.lost.state === "deleted") break;
				current = began.lost;
			}
			if (began === undefined) throw new KantelError("unavailable", "The sandbox couldn't be deleted; try again");
			if (!("moved" in began)) {
				if (pending(began.lost) && began.lost.state !== "deleted") {
					throw new KantelError("unavailable", "The sandbox's loss is still being recorded; delete it again shortly");
				}
				if (began.lost.moving !== undefined && began.lost.state !== "deleted") {
					throw new KantelError("conflict", "The sandbox is moving to another host; delete it once the move ends");
				}
				return sandboxView(began.lost, principal);
			}
			await completeDelete(began.moved, began.was.deleteOwed === undefined);
			return sandboxView(await mustGetSandbox(current.id), principal);
		});
	}

	const handlers: StopRoutes["handlers"] = {
		stopSandbox: async (principal, { params, body }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			const keepMemory = body.keepMemory === true;
			const settled = () => settledFor(principal, sandbox.id, "sandboxes:write");
			// An isolate's pause is refused below, unless it is becoming a microVM: it cuts nothing off.
			const current = await (keepMemory && !sandbox.capabilities.pause ? settled() : aheadOf(sandbox.id, settled));
			if (keepMemory && !current.capabilities.pause) {
				throw new KantelError("not_supported", "Pausing with memory needs a microVM; stop an isolate instead");
			}
			if ((current.state === "stopped" && !keepMemory) || (current.state === "paused" && keepMemory)) {
				return sandboxView(current, principal);
			}
			// One in `error` on a host (its host lost while it ran, a stop that failed) is stopped too, without its memory:
			// its host ends its machine, or answers its disk where it has none running, rather than the stop being refused
			// until a resume. One in `error` that never got a host has nothing to stop.
			const stopsError = current.state === "error" && current.hostId !== undefined && !keepMemory;
			if (current.state !== "running" && !(current.state === "paused" && !keepMemory) && !stopsError) {
				throw new KantelError("conflict", `The sandbox is ${current.state}`);
			}
			const { work } = await beginStop(current, { keepMemory, actor: principal });
			if (body.wait === true) await work;
			else keepGoing(work, "stop");
			return sandboxView(await mustGetSandbox(sandbox.id), principal);
		},

		deleteSandbox: async (principal, { params, idempotencyKey }) =>
			deleteSandbox(principal, params.sandboxId, idempotencyKey),
	};

	return { handlers, deleteSandbox };
}
