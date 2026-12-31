import { AUTOMATIC_SNAPSHOT_TTL_MS, KantelError } from "@kantel/contracts";
import type { AccountFence } from "./account-fence.ts";
import type { Principal } from "./auth.ts";
import { leftByStop, type SandboxBackend } from "./backend.ts";
import type { SandboxClaims } from "./claims.ts";
import type { Commands } from "./commands.ts";
import type { Events } from "./events.ts";
import type { Failures } from "./failures.ts";
import { recordedMachine } from "./machine.ts";
import type { Makers } from "./makers.ts";
import { movingConflict } from "./moves.ts";
import { stoppedBecause } from "./not-running.ts";
import { pooled } from "./pools.ts";
import { pausedMemoryGone, type SandboxRecords } from "./sandbox-records.ts";
import type { SnapshotBytes } from "./snapshot-bytes.ts";
import { madeOnOf, type Snapshots } from "./snapshots.ts";
import type { ComputeStore, StoredSandbox, StoredSnapshot } from "./store.ts";
import { messageOf, randomId } from "./util.ts";
import type { GatewayWork } from "./work.ts";

/** Why a pause's commands were killed when its host stopped the sandbox instead, without its memory. */
const PAUSE_STOPPED_COLD =
	"kantel: killed: the sandbox's host couldn't pause it keeping its memory, so it stopped it, which ended its processes\n";

/** Why a sandbox has no snapshot of its stop, which its host carried out all the same: its reason, and its caller's error. */
const unsavedReason = (error: unknown, left: "paused" | "stopped"): string =>
	`It is ${left}, its disk kept on its host, but the stop couldn't be finished: ${messageOf(error)}`;

/** Why it stopped as well, where Kantel stopped it: both in words, as a code (`auto-stop`) with more after it is neither. */
function whyUnsaved(
	sandbox: StoredSandbox,
	reason: string | undefined,
	error: unknown,
	left: "paused" | "stopped",
): string {
	const unsaved = unsavedReason(error, left);
	if (reason === undefined) return unsaved;
	const why = stoppedBecause({ state: left, reason, idleStopMinutes: sandbox.idleStopMinutes });
	return `${why.charAt(0).toUpperCase()}${why.slice(1)}. ${unsaved}`;
}

/** What a stop adds to the commands it ends: nothing, as whoever asked for it knows. */
const STOPPED_WITH_IT = "";

export interface StopsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "pending" | "track">;
	readonly records: Pick<SandboxRecords, "droppedMemory" | "transition" | "withState">;
	readonly claims: Pick<SandboxClaims, "keep" | "stale">;
	readonly failures: Failures;
	readonly commands: Pick<Commands, "killCommandsOf" | "reconciledCommands">;
	readonly snapshots: Pick<Snapshots, "poolOfTaken">;
	readonly snapshotBytes: Pick<SnapshotBytes, "forgetSnapshot" | "releaseRef">;
	readonly fence: Pick<AccountFence, "holdSnapshot">;
	readonly makers: Pick<Makers, "actorOf">;
	readonly saying: Events["saying"];
}

export interface Stops {
	/**
	 * Moves a sandbox to `stopping`, only while it is as it was read (and `still` holds), and stops it in the background,
	 * or pauses it (`keepMemory`). With `handBack`, the sweep's: one its host didn't answer is left running, for a later
	 * sweep, not in `error`.
	 */
	beginStop(
		sandbox: StoredSandbox,
		keepMemory: boolean,
		reason: string | undefined,
		actor: Principal | undefined,
		still?: (current: StoredSandbox) => boolean,
		handBack?: boolean,
	): Promise<{ readonly work: Promise<void>; readonly stopping: StoredSandbox }>;
	/** Carries out the delete a sandbox just moved to `deleting` is owed. */
	completeDelete(current: StoredSandbox, asked?: boolean): Promise<void>;
	/** Finishes a delete its host was away for, or whose gateway has gone, once it can be. */
	finishOwedDelete(sandbox: StoredSandbox): Promise<void>;
}

export function createStops(options: StopsOptions): Stops {
	const { store, backend, now, claims, saying } = options;
	const { pending, track } = options.work;
	const { droppedMemory, transition, withState } = options.records;
	const { fail } = options.failures;
	const { killCommandsOf, reconciledCommands } = options.commands;
	const { poolOfTaken } = options.snapshots;
	const { forgetSnapshot, releaseRef } = options.snapshotBytes;
	const { holdSnapshot } = options.fence;
	const { actorOf } = options.makers;

	/**
	 * Carries out the delete that `current`, just moved to `deleting`, is owed (`deleteOwed`): the backend destroy,
	 * automatic-snapshot cleanup, and `deleting` → `deleted` transition. Its claim is renewed for as long as this gateway
	 * is at it, waiting its turn included, so another takes it over only once this one has gone. A host that couldn't be
	 * reached leaves it in `error` and owed still, for that host's next reconnect (`reportHostConnection`) or the sweep to
	 * finish rather than leave a running VM stranded; so does any failure once its machine has gone. Any other failure of
	 * a delete that is `asked` for afresh ends it, as its caller is told. Taken over since, it leaves the sandbox to the
	 * gateway at it now, and hasn't failed.
	 */
	async function completeDelete(current: StoredSandbox, asked = false): Promise<void> {
		const claim = claims.keep("deleting", current);
		await claim.over(() => track([current.id], () => destroyClaimed(current, claim.mine, asked)));
	}

	/** Why a delete ends that another call has taken over: its caller is told, unless that call is deleting the sandbox too. */
	const noLongerDeleting = () =>
		new KantelError("conflict", "The sandbox wasn't deleted: another call changed it meanwhile");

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
			const listed = await store.commands.list({ sandboxId: current.id, state: "running" });
			// Those that have ended keep their ends. A paused one's guest can't be asked, nor a lost one's host.
			const left = was === "paused" || was === "lost" ? listed : await reconciledCommands(current.id, listed, true);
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
			for (const snapshot of await store.snapshots.list({ sandboxId: current.id })) {
				if (snapshot.kind === "automatic") {
					await forgetSnapshot(snapshot);
					await releaseRef(snapshot);
				} else {
					// As it is now: forgetting an automatic one may have just passed its memory flag on to it.
					await store.snapshots.update(snapshot.id, (latest) => ({ ...latest, sandboxId: undefined }));
				}
			}
			const deleted = await transition(
				current.id,
				"deleting",
				(latest) =>
					withState(latest, "deleted", {
						ports: [],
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
			const ended = asked && !unreached && !destroyed;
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
		if (sandbox.state === "error" && owed.previousState !== "lost" && backend.hostConnected !== undefined) {
			// Where its record names no host, its create's answer never seen, the one it was placed on.
			const hostId = sandbox.hostId ?? (await backend.placedOn?.(sandbox.id).catch(() => undefined));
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
		keepMemory: boolean,
		reason: string | undefined,
		actor: Principal | undefined,
		still?: (current: StoredSandbox) => boolean,
		handBack = false,
	): Promise<{ readonly work: Promise<void>; readonly stopping: StoredSandbox }> {
		// The record as the move to stopping found it: what is stopped (its type and machine, for its snapshot) and what a
		// handed-back stop puts back, never the caller's earlier read, which an upgrade may have changed since.
		let was = sandbox;
		// Never while it moves (a running sandbox's first copy being made, on any gateway): its move stops it, and it is
		// stopped once it runs where it went.
		const began = await transition(
			sandbox.id,
			sandbox.state,
			(current) => {
				was = current;
				// Whatever it is for, it is claimed, and says what was asked: should this gateway go, the sweep makes it again.
				return withState(current, "stopping", {
					stopClaimedAt: now(),
					stopAsked: { ...(reason === undefined ? {} : { reason }), ...(keepMemory ? { keepMemory } : {}) },
				});
			},
			(current) => current.moving === undefined && (still?.(current) ?? true),
		);
		if (!("moved" in began)) {
			if (began.lost.moving !== undefined) throw movingConflict();
			throw new KantelError("conflict", `The sandbox is ${began.lost.state}`);
		}
		// Whether this is still the stop that is being made: not one whose claim lapsed and was taken over, its sandbox
		// perhaps started again since. Asked before each step that acts, and of each write, whoever began the stop: a
		// gateway held up past its claim touches nothing of what is there now.
		// Its claim is kept while this gateway is at it: saving its disk may take longer than one lasts.
		const claim = claims.keep("stopping", began.moved);
		const ours = claim.mine;
		const work = track([sandbox.id], async () => {
			// How far it is: `before` its host is asked, while it is `asked`, and once it has `taken` the machine down.
			let at: "before" | "asked" | "taken" = "before";
			const stillOurs = async () => {
				const current = await store.sandboxes.get(sandbox.id);
				return current !== undefined && ours(current);
			};
			try {
				// Listed before the check, so those ended below are the run's this stops, never a later one's.
				const listed = await store.commands.list({ sandboxId: sandbox.id, state: "running" });
				if (!(await stillOurs())) return;
				// Brought up to date first, as nothing can be asked once the machine has gone: one that ended keeps its end. A
				// paused sandbox's guest can't be asked.
				const reconcile = was.state !== "paused" && listed.length > 0;
				const left = reconcile ? await reconciledCommands(sandbox.id, listed, true) : listed;
				// A stop someone asked for waits a while for a host that is away, rather than leaving the sandbox in error
				// (#737); a sweep's hands the sandbox back for a later sweep instead (`handBack`).
				if (reconcile && !(await stillOurs())) return;
				at = "asked";
				// Held up from here on, it may reach its host after another gateway has stopped the sandbox and started it again:
				// its revision, older than that start's, has the host refuse it.
				const { egressRevision } = began.moved;
				const taken = await backend
					.stop(sandbox.id, {
						keepMemory,
						waitForHost: !handBack,
						...(egressRevision === undefined ? {} : { egressRevision }),
					})
					.catch((error: unknown) => {
						// Failed with its machine down: stopped all the same, with no snapshot of it.
						const left = leftByStop(error);
						if (left === undefined || !(error instanceof KantelError)) throw error;
						return { memoryKept: left === "paused", memory: false, unsaved: error };
					});
				at = "taken";
				// What it kept: a host that couldn't pause the machine (its Firecracker not answering) stops it cold, and says
				// so (`memory: false`); it is then stopped, not paused, and its commands ended with it.
				const kept = keepMemory && (taken.memory !== false || taken.memoryKept === true);
				// Its commands' processes went with its memory, so they are killed now, and not before: a stop that fails leaves
				// them running, as they are. A pause keeps them in its memory, followed by their IDs once it runs again.
				const why =
					was.state === "paused" ? pausedMemoryGone("stopped") : keepMemory ? PAUSE_STOPPED_COLD : STOPPED_WITH_IT;
				const ended =
					kept ||
					(await killCommandsOf(sandbox.id, { listed: left, note: why, reconcile: false }).then(
						() => true,
						() => false,
					));
				const stoppedAt = now();
				const snapshot: StoredSnapshot | undefined =
					"unsaved" in taken
						? undefined
						: {
								id: randomId("snap"),
								accountId: sandbox.accountId,
								kind: "automatic",
								sandboxId: sandbox.id,
								sandboxType: was.type,
								state: "ready",
								trigger: "stop",
								memory: kept && taken.memory !== false,
								...recordedMachine(was),
								sizeBytes: taken.sizeBytes,
								createdAt: stoppedAt,
								expiresAt: stoppedAt + AUTOMATIC_SNAPSHOT_TTL_MS,
								ref: taken.ref,
								...(taken.hostId === undefined ? {} : { hostId: taken.hostId }),
								...(taken.base === undefined ? {} : { base: taken.base }),
								...madeOnOf(taken),
								...pooled(await poolOfTaken(was, taken.ref)),
							};
				if (snapshot !== undefined) {
					await store.snapshots.put(snapshot);
					await holdSnapshot(snapshot);
				}
				const finished = (current: StoredSandbox) =>
					withState(current, kept ? "paused" : "stopped", {
						// Commands the kill above couldn't write: its memory recorded gone with the stop, so that a later read of one,
						// or the sweep, kills it (`endedWithMemory`).
						...(ended ? {} : droppedMemory(current, why)),
						// None where it couldn't be saved: an earlier one isn't its disk as it is, which its host keeps.
						latestSnapshotId: snapshot?.id,
						latestSnapshotAt: snapshot?.createdAt,
						// Its ports are kept: their exposures outlast the stop (a request is told it is stopped), and its start or
						// resume keeps them as they were, the same URL and token (`BootOptions.ports`).
						pausedSnapshotId: kept ? snapshot?.id : undefined,
						// Why Kantel stopped it (its auto-stop time, a rule), for a call refused while it is stopped; until it starts.
						reason:
							"unsaved" in taken ? whyUnsaved(sandbox, reason, taken.unsaved, kept ? "paused" : "stopped") : reason,
					});
				const said = saying(() => [
					{
						type: kept ? "sandbox.paused" : "sandbox.stopped",
						data: {
							previousState: sandbox.state,
							...(reason === undefined ? {} : { reason }),
							...(actor === undefined ? {} : { actor: actorOf(actor) }),
						},
					},
				]);
				await transition(sandbox.id, "stopping", finished, ours, said);
				// Recorded as it is, and still a failure to whoever asked, such as a restart that needs its disk saved first.
				if ("unsaved" in taken) {
					const { code, details } = taken.unsaved;
					throw new KantelError(code, unsavedReason(taken.unsaved, kept ? "paused" : "stopped"), details);
				}
			} catch (error) {
				// What the host itself refused is an answer; any other failure to ask it (a read of where it is placed, say),
				// isn't.
				const refused = error instanceof KantelError && error.code !== "unavailable";
				const answered = at === "taken" || (at === "asked" && refused);
				// A stop that is owed is the sweep's to make again, whoever began this one: it may have come to be owed since.
				const owed = handBack || (await store.sandboxes.get(sandbox.id).catch(() => undefined))?.stopFor !== undefined;
				if (owed && !answered) {
					// It failed before its host was asked (its commands couldn't be read, say), or the stop wasn't carried out
					// (its host away, its connection lost or replaced on the way, a replica's view of it stale, no answer in
					// time), so the machine may still be running there: it is running again as it was (its stop time and run
					// unchanged), for a later sweep to stop. What the host refused outright (`conflict`, `not_found`, ...) is an
					// error as before. It is decided by the failure, not by whether the host is connected by now, which a
					// reconnection or a stale view could answer either way.
					//
					// One that wasn't running (paused, or in error) isn't said to be: it is left as it is, its claim on it, for
					// the sweep to take up once that lapses, as it does the stop of a gateway that went.
					if (was.state === "paused" || was.state === "error") return;
					await transition(
						sandbox.id,
						"stopping",
						(current) => ({
							...current,
							state: "running",
							runs: was.runs,
							stopsAt: was.stopsAt,
							// The same machine: its guest agent's health (and why) as the stop found it.
							reason: current.health === "unresponsive" ? current.reason : undefined,
						}),
						ours,
					);
					return;
				}
				// Of the record as this is written, too: one that is owed keeps its claim instead, for the sweep, even where it
				// came to be owed only just now or that couldn't be read above.
				await fail(
					sandbox.id,
					error,
					"stopping",
					(current) => ours(current) && (answered || current.stopFor === undefined),
				);
				throw error;
			} finally {
				claim.end();
			}
		});
		return { work, stopping: began.moved };
	}

	return { beginStop, completeDelete, finishOwedDelete };
}
