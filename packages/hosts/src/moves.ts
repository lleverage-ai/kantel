/**
 * A microVM moved to another host in its pool: its copy exported and fetched, the placement switched once it runs
 * there. The move is kept on the placement from before anything is sent until then, so any gateway can settle one that
 * was cut short: switched, it is done; not switched, it is rolled back.
 */
import { upgradeOutcomeUnknown } from "@kantel/compute";
import { type Clock, KantelError, placementError } from "@kantel/contracts";
import { needsOf, refusalOf } from "./call-needs.ts";
import { type OnHost, refusedFor } from "./checked-calls.ts";
import type { LinkedCompute } from "./compute-link.ts";
import type { ReliableHub } from "./host-calls.ts";
import type { HostRoom } from "./host-room.ts";
import type { LeftCopies } from "./left-copies.ts";
import { createMoveCopies } from "./move-copies.ts";
import type { MoveMemoryWay } from "./move-memory.ts";
import { createMoveRecords, type MoveId, moveLiveVersion, movingBy, switchedBy } from "./move-records.ts";
import { createMoveTargets, type MovePlanHost, type MovePlanInput, type MoveTarget } from "./move-targets.ts";
import { asReported, type PlacementRecords } from "./placement-records.ts";
import type { SandboxPlacement } from "./placing.ts";
import {
	type HostDiskLocateParams,
	type HostDiskLocateResult,
	type HostGitSigning,
	HostMethods,
	type HostMountStatus,
	type HostSandbox,
} from "./protocol.ts";
import { offers } from "./reported-host.ts";
import { heldTo } from "./send-rules.ts";
import { admits, type HostRecord, type HostStore, isLeftover, type PlacementRecord } from "./store.ts";

/**
 * A microVM's move to another host in its pool (`sandboxes.move`, docs/design/disk-store.md, "Moving a sandbox to
 * another host"): Kantel's ID for it, which its source exports as the version of the sandbox's object and its target
 * fetches; the hosts it may go to, or the one asked for; whether it runs; and how it starts there.
 */
export interface MoveSandboxInput {
	readonly operationId: string;
	/** Its account: an account's own host takes only that account's sandboxes. */
	readonly owner?: string;
	/** Only these hosts may take it (the control plane's eligible hosts); its own is never one. */
	readonly hostIds?: readonly string[];
	/** The one host asked for, among `hostIds`. */
	readonly to?: string;
	/** The pool it is kept to: the target must be in it as it admits the move, as its own host is. */
	readonly poolId?: string;
	/** Present when the moved sandbox uses host-side Git signing (restricts targets to signing-capable hosts). */
	readonly gitSigning?: HostGitSigning;
	/**
	 * The start's params on the target, for the features it reports, as a boot sends them (its egress, revision and the
	 * mounts that host takes), and how to read the mounts' statuses from its answer.
	 */
	readonly start: (features: readonly string[]) => {
		readonly params: object;
		readonly mounts?: (sandbox: HostSandbox) => readonly HostMountStatus[] | undefined;
	};
	/** Told, with the target, once the sandbox's files are there and it starts there. */
	readonly onStarting?: (hostId: string) => void;
	/**
	 * It runs (`HOST_FEATURES.sandboxMoveRunning` on both hosts): copied as it runs, then stopped without its memory,
	 * copied again over the first copy (only the blocks written since), and started on the target.
	 */
	readonly running?: boolean;
	/**
	 * Awaited, with the target, before a running sandbox is stopped for its final copy: rejects when it may not be
	 * stopped (it changed meanwhile), and the move is rolled back with the sandbox running where it was. What it answers
	 * is called once the sandbox is stopped, as its final copy is made.
	 */
	readonly onStopping?: (hostId: string) => Promise<(() => void) | undefined>;
	/**
	 * Keep its memory (`HOST_FEATURES.sandboxMoveMemory` on both hosts), where the target's CPU and runtime match: a
	 * running sandbox is stopped keeping it, and a paused one's goes, so it carries on there. A target where it can be
	 * kept is chosen first. Elsewhere it restarts, as without.
	 */
	readonly keepMemory?: boolean;
	/**
	 * Awaited once the target is chosen and the move kept on the placement, before anything is sent: the target, and
	 * whether its memory goes too (and why not; the reason names no host). A rejection gives the move up, its intent
	 * cleared, or, where that can't be done (or the move was sent before), rejects `upgradeOutcomeUnknown`, for
	 * `settleMove`.
	 */
	readonly onPlanned?: (hostId: string, memory: MoveMemoryWay) => Promise<void>;
}

export interface MovesOptions {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "connected" | "reached">;
	readonly onHost: OnHost;
	readonly records: Pick<PlacementRecords, "hostOf" | "placementOf" | "sendsBy" | "moment">;
	readonly room: Pick<HostRoom, "reservedOn" | "reserve">;
	readonly copies: Pick<LeftCopies, "cleanUpSource" | "oweCleanup">;
	readonly compute: LinkedCompute;
	/** How long a gateway's claim on rolling one back lasts. */
	readonly settleLeaseMs: number;
	readonly moveReconnectWaitMs?: number;
	/** Aborted as the service closes. */
	readonly closing: Pick<AbortController, "signal">;
	/** Resolves after `ms`, or at once when the service closes. */
	readonly pauseUnlessClosed: (ms: number) => Promise<void>;
	readonly clock: Clock;
	readonly log: (message: string) => void;
}

export interface Moves {
	/**
	 * Moves a stopped microVM to another host in its pool (`HOST_FEATURES.sandboxMove` on both), with its ID: its disk
	 * and sticky drives exported on its host and fetched by the target from it over the pool's mesh, then started there.
	 * The move is kept on the placement before anything is sent, the target reserved, and the placement switched only
	 * once the sandbox runs there; its source's copy is then deleted, owed until that host confirms it. A failure before
	 * the switch rolls it back: the target's copy cancelled, the source's export deleted, the sandbox stopped where it
	 * was. `upgradeOutcomeUnknown` when that can't be done yet (`settleMove` says). Sent again with the same
	 * `operationId`, it goes on with the first.
	 */
	move(sandboxId: string, input: MoveSandboxInput): Promise<SandboxPlacement>;
	/**
	 * A move's dry run: each host a move of the sandbox may take it to now (as `move` would choose among them, room
	 * and all), with what it does with its memory and the pause it would take. Nothing is kept or sent but the
	 * sandbox's host's `sandbox.memory`. Refused as `move` refuses one that can't move.
	 */
	planMove(sandboxId: string, input: MovePlanInput): Promise<readonly MovePlanHost[]>;
	/**
	 * Move `operationId`'s outcome, for one whose answer or gateway was lost: done (switched, the sandbox running on its
	 * new host), or failed and rolled back. Rejects while a host its rollback needs can't be reached.
	 */
	settleMove(
		sandboxId: string,
		operationId: string,
	): Promise<
		| { readonly state: "done"; readonly moved: SandboxPlacement }
		| { readonly state: "failed"; readonly reason?: string }
	>;
	/** `disk.locate` for a move's export, or its memory's, asked by the host it moves to. */
	locateMove(hostId: string, params: HostDiskLocateParams): Promise<HostDiskLocateResult>;
}

/** A move whose target is chosen. */
interface ChosenMove extends MoveId, MoveTarget {
	readonly input: MoveSandboxInput;
	/** The sandbox's placement on its source, as it was read. */
	readonly source: PlacementRecord;
	/** Whether it is a running sandbox's: copied as it runs, stopped, then copied again over that. */
	readonly live: boolean;
}

/** Whether a sandbox may move as its host last said it is: stopped, or running (`live`), or exited since. */
const movable = (state: string, live: boolean) => state === "stopped" || (live && state === "running");

/** Refuses a target that couldn't do what the sandbox is to start with there, as its start would be refused. */
function requireBoots(target: HostRecord, input: Pick<MoveSandboxInput, "start">): void {
	const { params } = input.start(target.facts?.features ?? []);
	const unmet = needsOf(HostMethods.start, params).find((need) => !offers(target, need.feature));
	if (unmet !== undefined) throw refusedFor(HostMethods.start, unmet, refusalOf(target.name, unmet));
}

export function createMoves(options: MovesOptions): Moves {
	const { store, onHost, clock, log } = options;
	const { placementOf, moment } = options.records;
	const { reserve } = options.room;
	const { cleanUpSource, oweCleanup } = options.copies;
	const { clearMove, moveOn, rollBack, movedTo, settleMove } = createMoveRecords(options);
	const { locateMove, grantMove, copyCall, exportOf } = createMoveCopies(options);
	const { chooseTarget, planMove } = createMoveTargets(options);

	/** The placement move `operationId` may go on from: a microVM's, with no other move or upgrade, and nothing owed. */
	async function freeToMove(read: PlacementRecord, operationId: string): Promise<PlacementRecord> {
		const { sandboxId } = read;
		let source = read;
		if (source.tier !== "microvm" || isLeftover(source)) {
			throw new KantelError("conflict", "Only a microVM moves to another host");
		}
		if (source.upgrade !== undefined) throw new KantelError("conflict", "The sandbox is being upgraded");
		if (source.move !== undefined && source.move.operationId !== operationId) {
			throw new KantelError("conflict", "Another move of the sandbox is under way");
		}
		// What an earlier move or upgrade left on another host is deleted first: the switch below owes its source the
		// same, and one placement owes one host at a time.
		if (source.cleanup !== undefined && source.cleanup.hostId !== source.hostId) {
			const owed = source.cleanup.hostId;
			source = (await cleanUpSource(owed, sandboxId)) ?? source;
			if (source.cleanup !== undefined) {
				throw new KantelError(
					"unavailable",
					`What the sandbox's last move left on host ${owed} isn't deleted yet; try again once that host is back`,
				);
			}
		}
		return source;
	}

	/**
	 * Keeps a move on its placement, and says so (`onPlanned`), before anything is sent. Answers it as kept, and the pool
	 * its target is in.
	 */
	async function recordIntent(chosen: ChosenMove) {
		const { sandboxId, operationId, input, source, sourceHost, target, live, way, size } = chosen;
		// The move, kept on the placement before anything is sent: where its copy may be, so one whose gateway or
		// answer is lost is settled (`settleMove`) rather than guessed. Only on the stopped microVM it was read as,
		// with no other move or upgrade on it, and never on one a lost host's fence holds (`sandboxes.fence`).
		const intended = await store.updatePlacement(sandboxId, (latest) =>
			latest.hostId === source.hostId &&
			latest.tier === "microvm" &&
			latest.upgrade === undefined &&
			latest.fenced === undefined &&
			(latest.move === undefined
				? movable(latest.state, live) && latest.cleanup === undefined
				: latest.move.operationId === operationId && latest.move.target === target.id)
				? {
						...latest,
						move: latest.move ?? {
							operationId,
							target: target.id,
							phase: "copy",
							size,
							...(live ? { live: true as const } : {}),
							...(way.kept ? { memory: true as const } : {}),
						},
						updatedAt: clock.now(),
					}
				: undefined,
		);
		if (intended?.move === undefined) {
			throw new KantelError("conflict", "The sandbox changed, or another move of it began; try again");
		}
		// Read again once the intent is written, as an upgrade's target is: a drain or a pool move written before this
		// read refuses it (its intent goes, nothing sent yet), and one written after finds the intent (`holds`).
		const taking = source.move === undefined ? await store.getHost(target.id) : target;
		if (!admits(taking, input.poolId ?? sourceHost.poolId)) {
			await clearMove(sandboxId, operationId);
			throw placementError(
				"unavailable",
				"host_unavailable",
				`The host ${target.name} is draining, or was moved to another pool`,
			);
		}
		// Said before anything is sent: where it goes, and whether its memory goes too (or why it restarts). One the
		// caller can't record gives the move up, its intent cleared.
		try {
			await input.onPlanned?.(target.id, way);
		} catch (error) {
			// Given up only once its intent is gone; a move sent again may have sent things already, and one whose
			// intent couldn't be cleared is still on the placement: either is settled (`settleMove`), never forgotten.
			const cleared = source.move === undefined && (await clearMove(sandboxId, operationId).catch(() => false));
			if (cleared) throw error;
			throw upgradeOutcomeUnknown(
				`The move couldn't be recorded as it began (${error instanceof Error ? error.message : String(error)}), and is settled instead`,
			);
		}
		return { intended: intended.move, poolId: taking?.poolId };
	}

	/**
	 * A running sandbox's first copy, made as it runs, then its stop; each only if the move, as `intended` when it was
	 * sent (again), hasn't got past it.
	 */
	async function copyAsItRuns(chosen: ChosenMove, intended: NonNullable<PlacementRecord["move"]>): Promise<void> {
		const { sandboxId, input, sourceHost, target } = chosen;
		const liveVersion = moveLiveVersion(chosen.operationId);
		// How far a move sent again got: a running sandbox's first copy and stop aren't made again once done (its
		// target's staged first copy goes once its final copy is the sandbox there).
		const reached = intended.phase;
		if (reached === "copy") {
			// Its first copy, made as it runs (a crash-consistent copy, made at once), fetched by the target and kept
			// staged there; its map digest kept for the target's own `disk.locate`.
			const { mapDigest: first } = await exportOf(chosen, sourceHost.id, { version: liveVersion, live: true });
			const copying = await moveOn(chosen, (move) => ({ ...move, liveDigest: first }));
			await copyCall(
				chosen,
				target.id,
				HostMethods.sandboxImport,
				async () => ({
					sandboxId,
					version: liveVersion,
					...(await grantMove(copying, target.id, first, liveVersion)),
					stage: true,
				}),
				target,
			);
			// Then stopped, its memory let go or kept: recorded first, so a rollback from here knows it may have stopped it.
			await moveOn(chosen, (move) => ({ ...move, phase: "stop" }));
		}
		if (reached === "copy" || reached === "stop") {
			const onStopped = await input.onStopping?.(target.id);
			// What it boots with may have changed since its target was chosen: one that couldn't take it isn't worth a stop.
			requireBoots(target, input);
			// Fenced on the source by its first copy there: once a rollback has deleted that, a stop sent late (this
			// gateway stalled as another settled the move and started it again) is refused, never stopping it.
			// Kept, its memory is what its final export copies; a rollback resumes it from that where it was.
			const stop = { sandboxId, memory: intended.memory === true, export: liveVersion };
			await copyCall(chosen, sourceHost.id, HostMethods.stop, async () => stop);
			await moveOn(chosen, (move) => ({ ...move, phase: "final-copy" }));
			onStopped?.();
		}
	}

	/** Copies a sandbox to its target, stopped by now, and starts it there. */
	async function copyAndStart(chosen: ChosenMove, intended: NonNullable<PlacementRecord["move"]>) {
		const { sandboxId, operationId, input, sourceHost, target, live } = chosen;
		const liveVersion = moveLiveVersion(operationId);
		if (live) await copyAsItRuns(chosen, intended);
		// Its export (a running sandbox's over its first copy, which maps only the blocks written since), whose map
		// digest is kept for the target's own `disk.locate` (a grant renewed, a fetch asked again).
		// Its memory too where it is kept, as the same version of its memory's object.
		const keeps = intended.memory === true;
		const { mapDigest, memoryMapDigest: memoryDigest } = await exportOf(chosen, sourceHost.id, {
			version: operationId,
			...(live ? { base: liveVersion } : {}),
			...(keeps ? { memory: true } : {}),
		});
		const recorded = await moveOn(chosen, (move) => ({
			...move,
			mapDigest,
			...(keeps && memoryDigest !== undefined ? { memoryDigest } : {}),
		}));
		await copyCall(
			chosen,
			target.id,
			HostMethods.sandboxImport,
			async () => {
				const location = await grantMove(recorded, target.id, mapDigest, operationId);
				const memoryAt =
					keeps && memoryDigest !== undefined
						? await grantMove(recorded, target.id, memoryDigest, operationId, true)
						: undefined;
				return {
					sandboxId,
					version: operationId,
					...location,
					...(live ? { base: liveVersion } : {}),
					...(memoryAt === undefined
						? {}
						: {
								memory: {
									mapDigest: memoryAt.mapDigest ?? memoryDigest,
									holders: memoryAt.holders,
									grant: memoryAt.grant,
								},
							}),
				};
			},
			target,
		);
		const since = moment();
		await moveOn(chosen, (move) => ({ ...move, phase: "start" }));
		input.onStarting?.(target.id);
		const boot = input.start(target.facts?.features ?? []);
		// With its memory, resumed from it (a start boots on the disk, its memory dropped).
		const sent = { sandboxId, hostId: target.id, since };
		const started = await onHost<HostSandbox>(
			target.id,
			intended.memory === true ? HostMethods.resume : HostMethods.start,
			{ sandboxId, ...boot.params },
			heldTo(options.records, sent, { rule: "moving", operationId }),
			target,
		);
		return { started, mounts: boot.mounts?.(started) };
	}

	/**
	 * The placement switched to the target the sandbox runs on now; the move rolled back, and its error thrown, where it
	 * never switched.
	 */
	async function switchPlacement(chosen: ChosenMove, started: HostSandbox): Promise<PlacementRecord> {
		const { sandboxId, operationId, source, target, size } = chosen;
		// The sandbox runs on its target: the placement switches there in one conditional write, owing its source its
		// copy's removal. A write that fails may still have landed: read back, the placement says which, and only one
		// that never switched is rolled back.
		const switched = (latest: PlacementRecord): PlacementRecord | undefined => {
			if (!movingBy(latest, operationId) || latest.hostId !== source.hostId) return undefined;
			// Never once a rollback has begun (claimed now, or once, and let go when a host didn't answer): it may be
			// cancelling the target's copy as this runs, or have done so.
			if (latest.move?.settling !== undefined || latest.move?.rollingBack === true) return undefined;
			const { move: _done, ...rest } = latest;
			return {
				...asReported(
					{
						...rest,
						hostId: target.id,
						size: size.name,
						vcpus: size.vcpus,
						memoryMiB: size.memoryMiB,
						diskGiB: size.diskGiB,
					},
					started,
					target,
					clock.now(),
				),
				cleanup: { hostId: source.hostId, operationId, tier: "microvm" },
				moved: { operationId, from: source.hostId },
				updatedAt: clock.now(),
			};
		};
		try {
			const written = await store.updatePlacement(sandboxId, switched);
			if (written !== undefined) return written;
			const read = await store.getPlacement(sandboxId);
			if (read?.hostId === target.id && read.moved?.operationId === operationId) return read;
			// Undone meanwhile (a delete, or another gateway's rollback): what was started on the target goes too.
			return rollBack(chosen, new KantelError("conflict", "The sandbox changed while it moved"));
		} catch (error) {
			const read = await store.getPlacement(sandboxId).catch(() => undefined);
			if (read?.hostId === target.id && read.moved?.operationId === operationId) return read;
			if (movingBy(read, operationId)) return rollBack(chosen, error);
			throw upgradeOutcomeUnknown(
				`The moved sandbox's placement couldn't be recorded (${error instanceof Error ? error.message : String(error)}), nor read back yet`,
			);
		}
	}

	return {
		locateMove,
		planMove,
		settleMove,
		async move(sandboxId, input) {
			const { operationId } = input;
			const read = await placementOf(sandboxId);
			// Sent again once it has switched: done, as it is; once its rollback has begun, that is finished instead.
			if (switchedBy(read, operationId)) return movedTo(read);
			if (read.move?.operationId === operationId && read.move.rollingBack === true) {
				const outcome = await settleMove(sandboxId, operationId);
				if (outcome.state === "done") return outcome.moved;
				throw new KantelError("unavailable", `The move didn't happen: ${outcome.reason ?? "it was rolled back"}`);
			}
			const source = await freeToMove(read, operationId);
			// A running sandbox's (its intent says, once written): copied as it runs, stopped, copied again over that.
			const live = source.move === undefined ? input.running === true : source.move.live === true;
			if (source.move === undefined && !movable(source.state, live)) {
				throw new KantelError(
					"conflict",
					`The sandbox is ${source.state} on its host: only a ${live ? "running or stopped" : "stopped"} sandbox moves`,
				);
			}
			const picked = await chooseTarget(source, input, live);
			const { target, size } = picked;
			const chosen: ChosenMove = { sandboxId, operationId, input, source, live, ...picked };
			const { intended, poolId } = await recordIntent(chosen);
			reserve(target.id, size.memoryMiB, size.diskGiB);
			let ran: Awaited<ReturnType<typeof copyAndStart>>;
			try {
				ran = await copyAndStart(chosen, intended);
			} catch (error) {
				return rollBack(chosen, error);
			}
			const { started, mounts } = ran;
			const placement = await switchPlacement(chosen, started);
			// From here its source's copy (and the export) may be deleted: nothing rolls back. A removal not done, or not
			// recorded, stays owed (`cleanup`), done once its host is back.
			const cleaned = await cleanUpSource(source.hostId, sandboxId).catch((error: unknown) => {
				const why = error instanceof Error ? error.message : String(error);
				log(
					`[hosts] the moved sandbox ${sandboxId}'s removal from ${source.hostId} wasn't recorded (${why}); again once it's back`,
				);
				oweCleanup(source.hostId, sandboxId);
				return undefined;
			});
			return {
				sandbox: started,
				hostId: target.id,
				placement: cleaned ?? placement,
				nestedVirtualisation: target.facts?.nested ?? false,
				...(mounts === undefined ? {} : { mounts }),
				...(poolId === undefined ? {} : { poolId }),
			};
		},
	};
}
