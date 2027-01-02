/**
 * A move as its placement keeps it: whether it is under way, switched or being rolled back, and what settles one that
 * was cut short.
 */
import { upgradeOutcomeUnknown } from "@kantel/compute";
import { isKantelError, KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import { shortId } from "./ids.ts";
import type { MovesOptions } from "./moves.ts";
import type { SandboxPlacement } from "./placing.ts";
import { HostMethods, type HostSandbox } from "./protocol.ts";
import type { PlacementRecord } from "./store.ts";

/** The version a running sandbox's first copy is exported as, made as it runs: its move's, marked. */
export const moveLiveVersion = (operationId: string): string => `${operationId}-live`;

/** Whether a placement is still the move `operationId` is under way on: the sandbox on its source, not switched. */
export const movingBy = (placement: PlacementRecord | undefined, operationId: string): placement is PlacementRecord =>
	placement?.tier === "microvm" && placement.move?.operationId === operationId;

/** Whether move `operationId` switched the placement (`moved`, kept until another move), its copy deleted or not. */
export const switchedBy = (placement: PlacementRecord | undefined, operationId: string): boolean =>
	placement?.moved !== undefined &&
	placement.moved.operationId === operationId &&
	placement.hostId !== placement.moved.from;

/** Refuses what is to be sent for move `operationId` once it isn't under way, or a rollback of it has begun. */
export function requireMoving(latest: PlacementRecord | undefined, operationId: string): void {
	if (movingBy(latest, operationId) && latest.move?.rollingBack !== true && latest.move?.settling === undefined) return;
	throw new KantelError("conflict", "The move was undone meanwhile");
}

/** One move, by the sandbox it is of and Kantel's ID for it. */
export interface MoveId {
	readonly sandboxId: string;
	readonly operationId: string;
}

export function createMoveRecords(options: Pick<MovesOptions, "store" | "onHost" | "settleLeaseMs" | "clock">) {
	const { store, onHost, settleLeaseMs, clock } = options;

	/**
	 * Clears move `operationId` off its placement (`settling` by `token`, where given), as the placement is now: its
	 * host's reports since are kept, and a placement another gateway settled, or a later move's, is left as it is.
	 * Whether it did.
	 */
	const clearMove = async (sandboxId: string, operationId: string, token?: string): Promise<boolean> =>
		(await store.updatePlacement(sandboxId, (latest) => {
			if (!movingBy(latest, operationId)) return undefined;
			if (token !== undefined && latest.move?.settling?.by !== token) return undefined;
			const { move: _done, ...placed } = latest;
			return { ...placed, updatedAt: clock.now() };
		})) !== undefined;

	/**
	 * Changes the move on the placement, only while it is this one's and no rollback has begun (one that has may be
	 * cancelling the target's copies as this runs).
	 */
	const moveOn = async (
		{ sandboxId, operationId }: MoveId,
		change: (move: NonNullable<PlacementRecord["move"]>) => NonNullable<PlacementRecord["move"]>,
	) => {
		const written = await store.updatePlacement(sandboxId, (latest) =>
			movingBy(latest, operationId) &&
			latest.move !== undefined &&
			latest.move.rollingBack !== true &&
			latest.move.settling === undefined
				? { ...latest, move: change(latest.move) }
				: undefined,
		);
		if (written === undefined) throw new KantelError("conflict", "The move was undone meanwhile");
		return written;
	};

	/**
	 * Rolls back a move that hasn't switched: the target's copy cancelled (`sandbox.import.cancel`: whatever it fetched,
	 * and a sandbox it made or started there, deleted, and never made after by an import still under way), the source's
	 * export deleted (a running sandbox's first copy too), the move cleared off the placement, which never left the
	 * source. A sandbox the move stopped there is left stopped: the compute plane starts it again. Claimed first, as an upgrade's
	 * rollback is (`move.settling`, for `settleLeaseMs`), so only one gateway sends the compensating calls at a time, and
	 * each only while its claim and the move still stand. `done` once rolled back; `unreachable` when a host couldn't be
	 * reached (the claim let go, the move left on the placement to be settled later); `busy` while another gateway has
	 * it; `superseded` when it is no longer this rollback's.
	 */
	const rollBackMove = async (
		sandboxId: string,
		operationId: string,
	): Promise<"done" | "unreachable" | "busy" | "superseded"> => {
		const token = shortId("rbm");
		const claimed = await store.updatePlacement(sandboxId, (latest) => {
			if (!movingBy(latest, operationId) || latest.move === undefined) return undefined;
			const held = latest.move.settling;
			if (held !== undefined && held.until > clock.now()) return undefined;
			return {
				...latest,
				move: {
					...latest.move,
					settling: { by: token, until: clock.now() + settleLeaseMs },
					rollingBack: true,
				},
			};
		});
		if (claimed?.move === undefined) {
			return movingBy(await store.getPlacement(sandboxId), operationId) ? "busy" : "superseded";
		}
		const stillOurs = async () => {
			const read = await store.getPlacement(sandboxId);
			return movingBy(read, operationId) && read.move?.settling?.by === token;
		};
		const letGo = () =>
			store
				.updatePlacement(sandboxId, (latest) => {
					if (!movingBy(latest, operationId) || latest.move?.settling?.by !== token) return undefined;
					const { settling: _gone, ...move } = latest.move;
					return { ...latest, move };
				})
				.catch(() => undefined);
		// A running sandbox's move made a first copy too, as a version of its own.
		const versions = claimed.move.live === true ? [operationId, moveLiveVersion(operationId)] : [operationId];
		for (const [hostId, method] of [
			[claimed.move.target, HostMethods.sandboxImportCancel],
			[claimed.hostId, HostMethods.sandboxExportDelete],
		] as const) {
			if (!(await stillOurs())) return "superseded";
			// A host an operator revoked never connects again: nothing of the move is left there to undo.
			const host = await store.getHost(hostId);
			if (host === undefined || host.revoked) continue;
			for (const version of versions) {
				try {
					await onHost(hostId, method, { sandboxId, version });
				} catch (error) {
					if (!(isKantelError(error) && error.code === "not_found")) {
						await letGo();
						return "unreachable";
					}
				}
			}
		}
		return (await clearMove(sandboxId, operationId, token)) ? "done" : "superseded";
	};

	/**
	 * Rolls a failed move back, and throws its error: only before the placement is switched, with the sandbox still on
	 * its source.
	 */
	const rollBack = async ({ sandboxId, operationId }: MoveId, error: unknown): Promise<never> => {
		const rolled = await rollBackMove(sandboxId, operationId).catch((failed: unknown) => {
			loggedAs("rolling a move back", sandboxId)(failed);
			return "unreachable" as const;
		});
		if (rolled === "done") throw error;
		throw upgradeOutcomeUnknown(
			rolled === "unreachable"
				? `The move failed (${error instanceof Error ? error.message : String(error)}) and couldn't be rolled back yet: a host didn't answer`
				: `The move failed (${error instanceof Error ? error.message : String(error)}), and another gateway is settling it`,
		);
	};

	/**
	 * A switched move's sandbox, as its new host has it, or as its placement does where that host can't say: the switch is
	 * what settles the move, so a host gone since (away, lost or revoked) never holds it up.
	 */
	const movedTo = async (placement: PlacementRecord): Promise<SandboxPlacement> => {
		const { sandboxId, tier, size, createdAt } = placement;
		const sandbox = await onHost<HostSandbox>(placement.hostId, HostMethods.get, { sandboxId }).catch(
			(error: unknown): HostSandbox => {
				if (!isKantelError(error)) throw error;
				return { id: sandboxId, tier, size, state: placement.state as HostSandbox["state"], createdAt };
			},
		);
		const host = await store.getHost(placement.hostId);
		return {
			sandbox,
			hostId: placement.hostId,
			placement,
			nestedVirtualisation: host?.facts?.nested ?? false,
			...(host?.poolId === undefined ? {} : { poolId: host.poolId }),
		};
	};

	/**
	 * A move's outcome, settled: one switched (`moved`) is done; one not switched is rolled back, however far it got.
	 * Rejects while a host its rollback needs can't be reached, or another gateway is settling it.
	 */
	const settleMove = async (
		sandboxId: string,
		operationId: string,
	): Promise<
		| { readonly state: "done"; readonly moved: SandboxPlacement }
		| { readonly state: "failed"; readonly reason?: string }
	> => {
		const placement = await store.getPlacement(sandboxId);
		if (placement === undefined) return { state: "failed", reason: "The sandbox is gone" };
		if (switchedBy(placement, operationId)) return { state: "done", moved: await movedTo(placement) };
		if (!movingBy(placement, operationId)) return { state: "failed", reason: "The move never began, or was undone" };
		const rolled = await rollBackMove(sandboxId, operationId);
		if (rolled === "unreachable") {
			throw new KantelError("unavailable", "A host the move used can't be reached to roll it back yet");
		}
		if (rolled === "busy") throw new KantelError("unavailable", "The move is being settled by another gateway");
		if (rolled === "superseded") {
			// Not this rollback's to finish: switched meanwhile, or another gateway's. Read again.
			const now = await store.getPlacement(sandboxId);
			if (now !== undefined && switchedBy(now, operationId)) return { state: "done", moved: await movedTo(now) };
			if (movingBy(now, operationId)) {
				throw new KantelError("unavailable", "The move is being settled by another gateway");
			}
		}
		return { state: "failed", reason: "The move didn't finish, and was rolled back" };
	};

	return { clearMove, moveOn, rollBack, movedTo, settleMove };
}
