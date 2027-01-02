/**
 * The moves an evacuation makes: which of its sandboxes are moved next, each claimed on its record first, as whom, and
 * what became of each. The moves themselves are `moves.ts`'s (`moveToHost`); those under way are the holder's to keep.
 */

import type { computeSchema } from "@kantel/api";
import { loggedAs } from "@kantel/contracts/failure-log";
import type { PersonPrincipal, Principal } from "../auth.ts";
import type { Renewal } from "../claims.ts";
import type { ComputeStore, StoredEvacuation, StoredEvacuationSandbox, StoredSandbox } from "../store.ts";
import { randomSlug } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import { evacuationOutcome } from "./evacuation-outcomes.ts";
import type { EvacuationRecords } from "./evacuation-records.ts";

/** How many sandboxes a host's evacuation moves at once (docs/design/disk-store.md, "Draining a host"). */
const EVACUATION_MOVES = 2;
/** The states a sandbox on a draining host is moved off from; one starting or stopping waits until it is in one. */
const EVACUABLE: ReadonlySet<computeSchema.SandboxState> = new Set(["running", "stopped", "paused"]);

/** An evacuation as the gateway carrying it on holds it. */
export interface HeldEvacuation {
	readonly hostId: string;
	readonly run: string;
	/** The token of its lease, and the lease's renewal. */
	readonly token: string;
	readonly lease: Pick<Renewal, "lost">;
	/** Whom its moves are made as (`evacuatorOf`). */
	readonly evacuator: PersonPrincipal;
	/** This gateway's moves under way, by sandbox. */
	readonly moves: Map<string, Promise<void>>;
}

export interface EvacuationMovesOptions {
	readonly store: ComputeStore;
	readonly work: Pick<GatewayWork, "closed">;
	readonly moveToHost: (
		principal: Principal,
		role: computeSchema.MemberRole,
		sandboxId: string,
		body: computeSchema.MoveSandboxBody,
		from?: string,
	) => Promise<StoredSandbox>;
	readonly records: Pick<EvacuationRecords, "changeEvacuation">;
}

export interface EvacuationMoves {
	evacuatorOf(evacuation: StoredEvacuation): Promise<PersonPrincipal>;
	beginMoves(held: HeldEvacuation, looked: StoredEvacuation, underWay: number): Promise<void>;
}

export function createEvacuationMoves(options: EvacuationMovesOptions): EvacuationMoves {
	const { store, moveToHost } = options;
	const { closed } = options.work;
	const { changeEvacuation } = options.records;

	/**
	 * The person an evacuation's moves are made as: who began it, with the rights they began it with, held to the scopes
	 * of the key or personal access token they began it with (a move that would set up repositories needs `exec`).
	 */
	async function evacuatorOf(evacuation: StoredEvacuation): Promise<PersonPrincipal> {
		const user = await store.users.get(evacuation.by.userId);
		const { scopes } = evacuation.by;
		return {
			kind: "person",
			userId: evacuation.by.userId,
			name: user?.name ?? "",
			superAdmin: evacuation.by.superAdmin,
			personalAccountId: user?.personalAccountId ?? "",
			evacuating: true,
			...(scopes === undefined
				? {}
				: {
						token: {
							id: `evacuation-${evacuation.run}`,
							name: "Host evacuation",
							scopes: [...scopes],
							expiresAt: Number.MAX_SAFE_INTEGER,
						},
					}),
		};
	}

	/**
	 * Moves one sandbox off an evacuation's host as a move does by default, only while it is still there, and writes what
	 * became of it on its claim (`claim`): never on a later claim of it, whoever holds the evacuation then.
	 */
	async function moveOff(
		hostId: string,
		run: string,
		claim: string,
		sandboxId: string,
		evacuator: PersonPrincipal,
	): Promise<void> {
		const ours = (item: StoredEvacuationSandbox) =>
			item.sandboxId === sandboxId && item.state === "moving" && item.claim === claim;
		let ended: (item: StoredEvacuationSandbox) => Partial<StoredEvacuationSandbox> | undefined;
		try {
			const moved = await moveToHost(evacuator, "admin", sandboxId, {}, hostId);
			const outcome: Partial<StoredEvacuationSandbox> =
				moved.hostId !== undefined && moved.hostId !== hostId
					? {
							state: "moved",
							hostId: moved.hostId,
							keptMemory: moved.moved?.keptMemory ?? false,
							...(moved.moved?.restartReason === undefined ? {} : { reason: moved.moved.restartReason }),
						}
					: { state: "failed", reason: "It's still on this host" };
			ended = () => outcome;
		} catch (error) {
			ended = (item) => evacuationOutcome(item, error);
		}
		await changeEvacuation(hostId, run, (sandboxes) =>
			sandboxes.map((item) => {
				if (!ours(item)) return item;
				const outcome = ended(item);
				if (outcome === undefined) return item;
				const { claim: _claim, ...rest } = item;
				return { ...rest, ...outcome };
			}),
		);
	}

	/**
	 * Begins moves of the sandboxes waiting, as `looked` has them, while fewer than `EVACUATION_MOVES` are under way
	 * (`underWay`, as it was read).
	 */
	async function beginMoves(held: HeldEvacuation, looked: StoredEvacuation, underWay: number): Promise<void> {
		const { hostId, run, token, lease, evacuator, moves } = held;
		let free = EVACUATION_MOVES - underWay;
		for (const item of looked.sandboxes) {
			if (free <= 0 || lease.lost() || closed.aborted) return;
			if (item.state !== "waiting") continue;
			const sandbox = await store.sandboxes.get(item.sandboxId);
			if (
				sandbox === undefined ||
				sandbox.hostId !== hostId ||
				!EVACUABLE.has(sandbox.state) ||
				sandbox.moving !== undefined ||
				sandbox.upgrading !== undefined
			) {
				continue;
			}
			// Claimed under the lease, and only while fewer than two are moving as the record is now.
			const claim = randomSlug(10);
			const marked = await changeEvacuation(
				hostId,
				run,
				(sandboxes) =>
					sandboxes.some((other) => other.sandboxId === item.sandboxId && other.state === "waiting") &&
					sandboxes.filter((other) => other.state === "moving").length < EVACUATION_MOVES
						? sandboxes.map((other) =>
								other.sandboxId === item.sandboxId ? { ...other, state: "moving" as const, claim } : other,
							)
						: undefined,
				token,
			);
			if (marked === undefined) continue;
			free--;
			const move = moveOff(hostId, run, claim, item.sandboxId, evacuator)
				.catch(loggedAs("recording an evacuation's move", item.sandboxId))
				.finally(() => moves.delete(item.sandboxId));
			moves.set(item.sandboxId, move);
		}
	}

	return { evacuatorOf, beginMoves };
}
