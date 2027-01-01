import { AUTOMATIC_SNAPSHOT_TTL_MS, KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import type { AccountFence } from "./accounts/account-fence.ts";
import type { Principal } from "./auth.ts";
import { leftByStop, type SandboxBackend, type TakenSnapshot } from "./backend.ts";
import type { SandboxClaims } from "./claims.ts";
import type { CommandHead } from "./commands/command-output.ts";
import type { Commands } from "./commands/commands.ts";
import type { Events } from "./events.ts";
import type { Failures } from "./failures.ts";
import { pooled } from "./hosts/pools.ts";
import { recordedMachine } from "./machine.ts";
import type { Makers } from "./makers.ts";
import { movingConflict } from "./moves.ts";
import { portsAfter } from "./ports-kept.ts";
import { pausedMemoryGone, type SandboxRecords } from "./sandbox-records.ts";
import type { SnapshotBytes } from "./snapshots/snapshot-bytes.ts";
import { madeOnOf } from "./snapshots/snapshot-taking.ts";
import type { Snapshots } from "./snapshots/snapshots.ts";
import {
	failedStopOutcome,
	nothingToStop,
	type StopAsked,
	type StopDone,
	type StopFailed,
	stopOutcome,
} from "./stop-outcomes.ts";
import type { ComputeStore, StoredSandbox, StoredSnapshot } from "./store.ts";
import { inTurns, randomId } from "./util.ts";
import type { GatewayWork } from "./work.ts";

/** How many of a deleted sandbox's snapshots are deleted at once. */
const SNAPSHOTS_AT_ONCE = 4;

export interface StopsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "aheadOf" | "keepGoing" | "pending" | "track">;
	readonly records: Pick<SandboxRecords, "droppedMemory" | "transition" | "withState">;
	readonly claims: Pick<SandboxClaims, "keep" | "stale">;
	readonly failures: Failures;
	readonly commands: Pick<Commands, "killCommandsOf" | "reconciledCommands">;
	readonly snapshots: Pick<Snapshots, "poolOfTaken">;
	readonly snapshotBytes: Pick<SnapshotBytes, "deleteForGood" | "publishSnapshotOf" | "releaseRef">;
	readonly fence: Pick<AccountFence, "holdSnapshot">;
	readonly makers: Pick<Makers, "actorOf">;
	readonly saying: Events["saying"];
}

/** How a sandbox is to be stopped. */
export interface StopOptions {
	/** Paused rather than stopped. */
	readonly keepMemory?: boolean;
	/** Why Kantel stops it; none for a stop someone asked for. */
	readonly reason?: string;
	/** Who asked. */
	readonly actor?: Principal;
	/** Only while this holds is it moved to `stopping`. */
	readonly still?: (current: StoredSandbox) => boolean;
	/** The sweep's kind: one its host didn't answer is left as it was, for a later sweep. */
	readonly handBack?: boolean;
}

/** A stop begun: its sandbox moved to `stopping`, and claimed. */
interface BegunStop extends StopAsked {
	readonly stopping: StoredSandbox;
	/**
	 * The record as the move to stopping found it: what is stopped (its type and machine, for its snapshot) and what a
	 * handed-back stop puts back, never the caller's earlier read, which an upgrade may have changed since.
	 */
	readonly was: StoredSandbox;
	readonly actor: Principal | undefined;
	readonly handBack: boolean;
	/**
	 * Whether this is still the stop that is being made: not one whose claim lapsed and was taken over, its sandbox
	 * perhaps started again since. Asked before each step that acts, and of each write, whoever began the stop: a gateway
	 * held up past its claim touches nothing of what is there now.
	 */
	readonly ours: (current: StoredSandbox) => boolean;
}

/** What a host that couldn't save a snapshot of the machine it took down says instead. */
type Unsaved = StopDone & { readonly unsaved: KantelError };

export interface Stops {
	/**
	 * Moves a sandbox to `stopping`, only while it is as it was read, and stops it in the background, or pauses it.
	 */
	beginStop(
		sandbox: StoredSandbox,
		how: StopOptions,
	): Promise<{ readonly work: Promise<void>; readonly stopping: StoredSandbox }>;
	/** Carries out the delete a sandbox just moved to `deleting` is owed. */
	completeDelete(current: StoredSandbox, asked?: boolean): Promise<void>;
	/** Finishes a delete its host was away for, or whose gateway has gone, once it can be. */
	finishOwedDelete(sandbox: StoredSandbox): Promise<void>;
}

export function createStops(options: StopsOptions): Stops {
	const { store, backend, now, claims, saying } = options;
	const { aheadOf, keepGoing, pending, track } = options.work;
	const { droppedMemory, transition, withState } = options.records;
	const { fail } = options.failures;
	const { killCommandsOf, reconciledCommands } = options.commands;
	const { poolOfTaken } = options.snapshots;
	const { deleteForGood, publishSnapshotOf, releaseRef } = options.snapshotBytes;
	const { holdSnapshot } = options.fence;
	const { actorOf } = options.makers;

	/**
	 * Carries out the delete that `current`, just moved to `deleting`, is owed (`deleteOwed`): the backend destroy,
	 * automatic-snapshot cleanup, and `deleting` → `deleted` transition. Its claim is renewed for as long as this gateway
	 * is at it, waiting its turn included, so another takes it over only once this one has gone. A host that couldn't be
	 * reached leaves it in `error` and owed still, for that host's next reconnect (`reportHostConnection`) or the sweep to
	 * finish rather than leave a running VM stranded; so does any failure once its machine has gone, or of a lost one's,
	 * which has nothing but its delete left. Any other failure of a delete that is `asked` for afresh ends it, as its
	 * caller is told. Taken over since, it leaves the sandbox to the gateway at it now, and hasn't failed.
	 */
	async function completeDelete(current: StoredSandbox, asked = false): Promise<void> {
		const claim = claims.keep("deleting", current);
		await claim.over(() =>
			aheadOf(current.id, () => track([current.id], () => destroyClaimed(current, claim.mine, asked))),
		);
	}

	/** Why a delete ends that another call has taken over: its caller is told, unless that call is deleting the sandbox too. */
	const noLongerDeleting = () =>
		new KantelError("conflict", "The sandbox wasn't deleted: another call changed it meanwhile");

	/**
	 * Deletes a deleted sandbox's automatic snapshots, a few at a time, and has those saved of it stand alone. One on a
	 * host that is away (the sandbox has moved since) goes once that is back. All are seen to before one that failed fails
	 * the delete: none is still under way when it is tried again.
	 */
	async function dropSnapshots(snapshots: readonly StoredSnapshot[]): Promise<void> {
		const ended = await inTurns(snapshots, SNAPSHOTS_AT_ONCE, async (snapshot) => {
			const drop = async () => {
				// Deleted already: its record goes with its bytes.
				if (snapshot.retiring?.settling) return;
				if (snapshot.kind === "automatic") {
					await deleteForGood(snapshot.id);
				} else {
					// As it is now: deleting an automatic one may have just passed its memory flag on to it.
					await store.snapshots.update(snapshot.id, (latest) => ({ ...latest, sandboxId: undefined }));
				}
			};
			return Promise.allSettled([drop()]);
		});
		for (const [end] of ended) if (end.status === "rejected") throw end.reason;
	}

	/** `completeDelete`'s work, once it is its turn. */
	async function destroyClaimed(
		current: StoredSandbox,
		ours: (latest: StoredSandbox) => boolean,
		asked: boolean,
	): Promise<void> {
		const was = current.deleteOwed?.previousState;
		const actor = current.deleteOwed?.actor;
		let destroyed = false;
		try {
			const listed = await store.unendedCommands(current.id);
			// Those that have ended keep their ends. A paused one's guest can't be asked, nor a lost one's host.
			const left = was === "paused" || was === "lost" ? listed : await reconciledCommands(listed, { beforeStop: true });
			// This gateway may have been held up past its claim, and the sandbox be running again since.
			const latest = await store.sandboxes.get(current.id);
			if (latest === undefined || !ours(latest)) throw noLongerDeleting();
			// With the host its record names: a backend whose placement of it went (its host deleted it, and the answer was
			// lost) settles it by that host, rather than leave it in error with nothing to delete.
			// A lost one is deleted on its host by its fence when the host is back (`markLostHosts`): one that host can't
			// be asked about now is deleted all the same.
			// Held up from here on, it may reach its host after the sandbox has been booted again: its revision, older than
			// that boot's, has the host refuse it, as it does a stop (`beginStop`).
			const { hostId, egressRevision } = latest;
			await backend
				.destroy(current.id, {
					...(hostId === undefined ? {} : { hostId }),
					...(egressRevision === undefined ? {} : { egressRevision }),
				})
				.catch((error: unknown) => {
					if (was !== "lost") throw error;
				});
			destroyed = true;
			// With its machine, not before: a delete that fails may leave them running. A paused one's go with its memory.
			await killCommandsOf(current.id, {
				listed: left,
				...(was === "paused" ? { note: pausedMemoryGone("deleted") } : {}),
				reconcile: false,
			});
			await dropSnapshots(await store.snapshots.list({ sandboxId: current.id }));
			const deleted = await transition(
				current.id,
				"deleting",
				(latest) =>
					withState(latest, "deleted", {
						...portsAfter("delete"),
						latestSnapshotId: undefined,
						latestSnapshotAt: undefined,
						pausedSnapshotId: undefined,
						// Kept only to make it again, which a deleted one never is, and often most of its record.
						templateBoot: undefined,
					}),
				ours,
				saying(() => [
					{ type: "sandbox.deleted", data: { previousState: was, ...(actor === undefined ? {} : { actor }) } },
				]),
			);
			if (!("moved" in deleted)) throw noLongerDeleting();
		} catch (error) {
			const unreached = error instanceof KantelError && error.code === "unavailable";
			// Once its machine has gone it is owed whatever failed since, such as a write that ends one of its commands.
			const ended = asked && !unreached && !destroyed && was !== "lost";
			await fail(current.id, error, "deleting", ours, () => (ended ? { deleteOwed: undefined } : {}));
			const left = await store.sandboxes.get(current.id).catch(() => undefined);
			if (left?.state === "deleted" || (left?.state === "deleting" && !ours(left))) return;
			throw error;
		}
	}

	/** Whether an owed delete in `error` or an abandoned `deleting` attempt is eligible to be claimed now. */
	function owedDeleteEligible(sandbox: StoredSandbox): boolean {
		if (
			sandbox.deleteOwed === undefined ||
			sandbox.moving !== undefined ||
			sandbox.losing !== undefined ||
			sandbox.lostEvent !== undefined
		) {
			return false;
		}
		if (sandbox.state === "error") return true;
		return sandbox.state === "deleting" && claims.stale("deleting", sandbox);
	}

	/**
	 * Finishes an owed delete once its host is connected (`reportHostConnection`, `sweep`): one its host was away for, or
	 * one whose gateway went while at it, the first try or a later one, once its claim has run out.
	 */
	async function finishOwedDelete(sandbox: StoredSandbox): Promise<void> {
		const owed = sandbox.deleteOwed;
		if (owed === undefined || pending.has(sandbox.id) || !owedDeleteEligible(sandbox)) return;
		// One whose gateway went while at it is tried whatever its host: `error` if that is away, which a loss can settle. A
		// lost one is deleted without its host, whose fence holds it (`destroyClaimed`).
		if (sandbox.state === "error" && owed.previousState !== "lost") {
			// Where its record names no host, its create's answer never seen, the one it was placed on.
			const hostId = sandbox.hostId ?? (await backend.scheduler?.placedOn(sandbox.id).catch(() => undefined));
			if (hostId !== undefined && !(await backend.hostConnected(hostId).catch(() => false))) {
				// A revoked one never comes back, and its placements are written off without it.
				const host = await store.hosts.get(hostId).catch(() => undefined);
				if (host?.state !== "revoked") return;
			}
		}
		const began = await transition(
			sandbox.id,
			["error", "deleting"],
			(latest) =>
				withState(latest, "deleting", {
					deleteOwed: { ...(latest.deleteOwed ?? owed), claimedAt: now() },
				}),
			owedDeleteEligible,
		);
		if (!("moved" in began)) return;
		await completeDelete(began.moved).catch(() => undefined);
	}

	/**
	 * Puts a running (or paused) sandbox in `stopping` and stops or pauses it in the background; answers once it is
	 * `stopping`, with the work (wrapped, so awaiting the answer doesn't await the work). The move is conditional on the
	 * state `sandbox` was read in: when another call (on any gateway) moved it first, it is `conflict` and nothing is
	 * stopped.
	 */
	async function beginStop(
		sandbox: StoredSandbox,
		{ keepMemory = false, reason, actor, still, handBack = false }: StopOptions,
	): Promise<{ readonly work: Promise<void>; readonly stopping: StoredSandbox }> {
		// Never while it moves (a running sandbox's first copy being made, on any gateway): its move stops it, and it is
		// stopped once it runs where it went.
		const began = await transition(
			sandbox.id,
			sandbox.state,
			// Whatever it is for, it is claimed, and says what was asked: should this gateway go, the sweep makes it again.
			(current) =>
				withState(current, "stopping", {
					stopClaimedAt: now(),
					stopAsked: { ...(reason === undefined ? {} : { reason }), ...(keepMemory ? { keepMemory } : {}) },
				}),
			(current) => current.moving === undefined && (still?.(current) ?? true),
		);
		if (!("moved" in began)) {
			if (began.lost.moving !== undefined) throw movingConflict();
			throw new KantelError("conflict", `The sandbox is ${began.lost.state}`);
		}
		const { moved: stopping, was } = began;
		// Its claim is kept while this gateway is at it: saving its disk may take longer than one lasts.
		const claim = claims.keep("stopping", stopping);
		const stop: BegunStop = { stopping, was, keepMemory, reason, actor, handBack, ours: claim.mine };
		const work = aheadOf(sandbox.id, () => track([sandbox.id], () => claim.over(() => carryOutStop(stop))));
		return { work, stopping };
	}

	/** `beginStop`'s work, once it is its turn. */
	async function carryOutStop(stop: BegunStop): Promise<void> {
		let commands: readonly CommandHead[] | undefined;
		let answer: TakenSnapshot | Unsaved;
		let asked = false;
		try {
			commands = await readyToStop(stop);
			if (commands === undefined) return;
			asked = true;
			answer = await askToStop(stop);
		} catch (error) {
			if (await handedBack(stop, { asked, error })) return;
			throw error;
		}
		// Its machine is down from here on, which nothing that fails makes `error` of. One whose state can't be written is
		// `stopping` still, for the sweep to make again once its claim lapses: its host answers one stopped already.
		const error = await recordStopped(stop, await withSnapshot(stop, answer), commands);
		if (error !== undefined) throw error;
	}

	/** The commands a stop is to end, brought up to date. Undefined: it isn't this gateway's to make any more. */
	async function readyToStop({ stopping, was, ours }: BegunStop): Promise<readonly CommandHead[] | undefined> {
		const stillOurs = async () => {
			const current = await store.sandboxes.get(stopping.id);
			return current !== undefined && ours(current);
		};
		// Listed before the check, so those ended with it are the run's this stops, never a later one's.
		const listed = await store.unendedCommands(stopping.id);
		if (!(await stillOurs())) return undefined;
		// A paused sandbox's guest can't be asked.
		if (was.state === "paused" || listed.length === 0) return listed;
		// Nothing can be asked once the machine has gone: one that ended keeps its end.
		const running = await reconciledCommands(listed, { beforeStop: true });
		return (await stillOurs()) ? running : undefined;
	}

	/** Has the sandbox's host take its machine down: the snapshot it took, or why there is none. */
	async function askToStop({ stopping, keepMemory, handBack }: BegunStop): Promise<TakenSnapshot | Unsaved> {
		// Held up from here on, it may reach its host after another gateway has stopped the sandbox and started it again:
		// its revision, older than that start's, has the host refuse it.
		const { egressRevision } = stopping;
		try {
			return await backend.stop(stopping.id, {
				keepMemory,
				// A stop someone asked for waits a while for a host that is away, rather than leaving the sandbox in error
				// (#737); a sweep's hands the sandbox back for a later sweep instead (`handBack`).
				waitForHost: !handBack,
				...(egressRevision === undefined ? {} : { egressRevision }),
			});
		} catch (error) {
			// Failed with its machine down: stopped all the same, with no snapshot of it.
			const left = leftByStop(error);
			if (left === undefined || !(error instanceof KantelError)) throw error;
			return { memoryKept: left === "paused", memory: false, unsaved: error };
		}
	}

	/**
	 * A stop's answer with the snapshot its host took stored, or with why it couldn't be: the sandbox is stopped as one
	 * whose host couldn't save its disk is. What the host took goes again then, unless a record of it was written after
	 * all: another call may have made a sandbox from it by now, so one that was is never taken back. Bytes that can't be
	 * deleted now are among the few automatic snapshots a host keeps of a sandbox, and go with the next ones or with it.
	 */
	async function withSnapshot(
		{ was, keepMemory }: BegunStop,
		answer: TakenSnapshot | Unsaved,
	): Promise<StopDone & { readonly snapshot?: StoredSnapshot }> {
		if ("unsaved" in answer) return answer;
		const { memory, memoryKept } = answer;
		const at = now();
		const taken: StoredSnapshot & { readonly sandboxId: string } = {
			id: randomId("snap"),
			accountId: was.accountId,
			kind: "automatic",
			sandboxId: was.id,
			sandboxType: was.type,
			state: "ready",
			trigger: "stop",
			memory: keepMemory && memory !== false,
			...recordedMachine(was),
			sizeBytes: answer.sizeBytes,
			createdAt: at,
			expiresAt: at + AUTOMATIC_SNAPSHOT_TTL_MS,
			ref: answer.ref,
			...(answer.hostId === undefined ? {} : { hostId: answer.hostId }),
			...(answer.base === undefined ? {} : { base: answer.base }),
			...madeOnOf(answer),
		};
		try {
			const snapshot = { ...taken, ...pooled(await poolOfTaken(was, taken.ref)) };
			await publishSnapshotOf(snapshot);
			await holdSnapshot(snapshot);
			return { memory, memoryKept, snapshot };
		} catch (error) {
			await releaseRef(taken).catch(loggedAs("deleting a snapshot's bytes", taken.ref));
			if (error instanceof KantelError) return { memory, memoryKept, unsaved: error };
			// Logged as it is, which isn't for the sandbox's record to say.
			keepGoing(Promise.reject(error), "stop-snapshot");
			const unsaved = new KantelError("unavailable", "Kantel couldn't record the snapshot of its disk");
			return { memory, memoryKept, unsaved };
		}
	}

	/** Records what a stop came to, its machine down: its commands' ends and its state. Answers what its caller is told. */
	async function recordStopped(
		stop: BegunStop,
		done: StopDone & { readonly snapshot?: StoredSnapshot },
		commands: readonly CommandHead[],
	): Promise<KantelError | undefined> {
		const { stopping, was, reason, actor, ours } = stop;
		const { snapshot } = done;
		const { state, killedSaying, reason: recorded, error } = stopOutcome(stop, done);
		// Its commands' processes went with its memory, so they are killed now, and not before: a stop that fails leaves
		// them running, as they are. A pause keeps them in its memory, followed by their IDs once it runs again.
		const unended =
			killedSaying !== undefined &&
			(await killCommandsOf(stopping.id, { listed: commands, note: killedSaying, reconcile: false }).then(
				() => false,
				() => true,
			));
		await transition(
			stopping.id,
			"stopping",
			(current) =>
				withState(current, state, {
					// Commands the kill above couldn't write: its memory recorded gone with the stop, so that a later read of one,
					// or the sweep, kills it (`endedWithMemory`).
					...(unended ? droppedMemory(current, killedSaying) : {}),
					// None where it couldn't be saved: an earlier one isn't its disk as it is, which its host keeps.
					latestSnapshotId: snapshot?.id,
					latestSnapshotAt: snapshot?.createdAt,
					// Its ports are kept: their exposures outlast the stop (a request is told it is stopped), and its start or
					// resume keeps them as they were, the same URL and token (`BootOptions.ports`).
					pausedSnapshotId: state === "paused" ? snapshot?.id : undefined,
					// Why it stopped, for a call refused while it is stopped; until it starts.
					reason: recorded,
				}),
			ours,
			saying(() => [
				{
					type: state === "paused" ? "sandbox.paused" : "sandbox.stopped",
					data: {
						previousState: was.state,
						...(reason === undefined ? {} : { reason }),
						...(actor === undefined ? {} : { actor: actorOf(actor) }),
					},
				},
			]),
		);
		return error;
	}

	/** Leaves the sandbox of a stop that failed as `failedStopOutcome` says. Whether it is for the sweep to stop, and no failure. */
	async function handedBack(
		{ stopping, was, handBack, ours }: BegunStop,
		failed: Omit<StopFailed, "owed">,
	): Promise<boolean> {
		// A stop that is owed is the sweep's to make again, whoever began this one: it may have come to be owed since.
		const outcomeOn = (current: StoredSandbox | undefined) =>
			failedStopOutcome({ was }, { ...failed, owed: handBack || current?.stopFor !== undefined });
		const outcome = outcomeOn(await store.sandboxes.get(stopping.id).catch(() => undefined));
		const settled = nothingToStop(failed) ? { stopFor: undefined } : {};
		if (outcome === "error") {
			// Of the record as this is written, too: one that came to be owed only just now, or that couldn't be read above,
			// keeps its claim instead, for the sweep.
			const still = (current: StoredSandbox) => ours(current) && outcomeOn(current) === "error";
			await fail(stopping.id, failed.error, "stopping", still, () => settled);
			return false;
		}
		if (outcome === "handed back") {
			const errored = was.state === "error";
			await transition(
				stopping.id,
				"stopping",
				(current) => ({
					...current,
					...settled,
					state: errored ? "error" : "running",
					runs: was.runs,
					stopsAt: was.stopsAt,
					...(errored ? { placementReason: was.placementReason, stopAsked: undefined } : {}),
					// The same machine: its guest agent's health (and why) as the stop found it.
					reason: errored ? was.reason : current.health === "unresponsive" ? current.reason : undefined,
				}),
				ours,
			);
		}
		return true;
	}

	return { beginStop, completeDelete, finishOwedDelete };
}
