/**
 * What is still to be deleted on a host: the copy a sandbox's upgrade or move left there (`PlacementRecord.cleanup`),
 * and the sandboxes a lost host's fence holds (`PlacementRecord.fenced`). Each is kept on its placement until its host
 * has deleted it, now or once it is back, on any gateway.
 */
import { type Clock, isKantelError, KantelError } from "@kantel/contracts";
import type { OnHost } from "./checked-calls.ts";
import type { LinkedCompute } from "./compute-link.ts";
import type { HostCallOptions, ReliableHub } from "./host-calls.ts";
import { kantelErrorFromHost } from "./host-errors.ts";
import { shortId } from "./ids.ts";
import { samePlacement } from "./placement-records.ts";
import { HostMethods, type HostSandbox } from "./protocol.ts";
import { type HostStore, isLeftover, type PlacementRecord, type SaidOn } from "./store.ts";

/**
 * How often a connected host's placements are looked at for a fence (`sandboxes.fence`), on a heartbeat: one written by
 * a replica that didn't yet see the host connected to another is carried out within this.
 */
const FENCE_CHECK_MS = 60 * 1000;
/** How long past its delete's time limit a fence's run is waited for (`PlacementRecord.deleter`): a gateway may go. */
const DELETER_GRACE_MS = 10 * 1000;
/** How long a host is given to say what it has under a sandbox's ID (`PlacementRecord.unidentified`). */
const IDENTIFY_MS = 10 * 1000;

/** A host's delete of the copy a placement's own attempt made there, by its name or as one that has none, and no other. */
export function deletionOf({
	sandboxId,
	admission,
}: {
	readonly sandboxId: string;
	readonly admission?: string | undefined;
}): object {
	return { sandboxId, ...(admission === undefined ? { unnamed: true } : { admission }) };
}

/** Calls a host for a fence: over any link it has, or the one it is connecting on (`onFence`). */
export type FenceCall = (method: string, params: unknown, options?: HostCallOptions) => Promise<unknown>;

/**
 * A placement as no more than a copy to be deleted on its host (`PlacementRecord.orphan`), fenced there at `at`. Its own
 * `createdAt`, so what was read of the placement before is never taken for it.
 */
export function orphanOf(placement: PlacementRecord, at: number): PlacementRecord {
	const { move: _move, upgrade: _upgrade, attempt: _attempt, deleter: _deleter, ...copy } = placement;
	return {
		...copy,
		state: "lost",
		fenced: at,
		orphan: true,
		createdAt: Math.max(at, placement.createdAt + 1),
		updatedAt: at,
	};
}

export interface LeftCopiesOptions {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "connected">;
	readonly onHost: OnHost;
	readonly compute: LinkedCompute;
	/** Whether other replicas share the store, any of which may fence a sandbox on a host connected here. */
	readonly clustered: boolean;
	readonly clock: Clock;
	/** The time limit of a delete sent to a host. */
	readonly callTimeoutMs: number;
	readonly log: (message: string) => void;
	readonly report: (work: Promise<unknown>) => void;
}

export interface LeftCopies {
	/**
	 * Fences a lost host's sandboxes (`ComputeService`'s `hostLostAfterMs`): each of `sandboxIds` placed on `hostId` is
	 * kept there as `lost`, taking nothing its host reports, until the host connects again and deletes it, before it is
	 * used (`onFence`). Only while the host hasn't been seen since `seenAt`, the `lastSeenAt` it was judged lost by
	 * (absent: never seen), judged in each fence's own write (`HostStore.updatePlacementUnseen`): its hello moves it, so
	 * once a host has connected again, a fence for that loss is refused (`conflict`) and can never land after, whatever
	 * the host does next. Answers those fenced, now or before: one fenced already is answered whatever its host did since.
	 */
	fence(
		hostId: string,
		sandboxIds: readonly string[],
		seenAt: number | undefined,
	): Promise<readonly { readonly sandboxId: string; readonly attempt?: number }[]>;
	/**
	 * The sandboxes placed on a host, what a lost host's fence may cover: not a copy owed it by another's move or
	 * upgrade, nor one moving. One placed there whose compute record doesn't name it yet (a create or fork admitted
	 * there, its answer never seen) is among them.
	 */
	placedOnHost(hostId: string): Promise<readonly { readonly sandboxId: string; readonly attempt?: number }[]>;
	/** Deletes the copy a sandbox left on a host, by `call` where given: its placement after, unless that has to wait. */
	cleanUpSource(
		hostId: string,
		sandboxId: string,
		call?: (method: string, params: unknown) => Promise<unknown>,
	): Promise<PlacementRecord | undefined>;
	/** Has a host asked on its next heartbeat to delete what a sandbox left there. */
	oweCleanup(hostId: string, sandboxId: string): void;
	/** Removes a placement while `should` says so, all but a copy it still owes another host; by a host's word, said `on` that. */
	forgetPlacement(sandboxId: string, should: (placement: PlacementRecord) => boolean, on?: SaidOn): Promise<boolean>;
	/** Deletes a host's fenced sandboxes with `call`: how many had to be left for a later try. */
	runFences(hostId: string, call: FenceCall): Promise<number>;
	/**
	 * Ends one attempt at making a sandbox, given up on: what it made, or may be making, goes, and another attempt's
	 * placement is left as it is. The placement is made over to its host's fence in one write, and only the fence deletes:
	 * nothing is placed over it until that has ended (`refuseTaken`), and the delete names what the attempt made
	 * (`PlacementRecord.admission`), so one a gateway sends late, or its host carries out late, leaves what a later attempt
	 * made.
	 */
	letGo(sandboxId: string, attempt: number): Promise<void>;
	/** `runFences` for a host connected here, tried again on its heartbeats until it is done. */
	fenceConnected(hostId: string): Promise<void>;
	/** `fenceConnected` now if the host is connected, else once it is. */
	fenceSoon(hostId: string): void;
	/** Takes what a host's hello names of copies left there (`leftovers`, and among `held`) as owed it, and off `held`. */
	onHello(hostId: string, leftovers: ReadonlySet<string>, held: Map<string, HostSandbox>): Promise<void>;
	onHeartbeat(hostId: string, receivedAt: number): void;
	onWelcomed(hostId: string): void;
	onDisconnected(hostId: string): void;
}

export function createLeftCopies(options: LeftCopiesOptions): LeftCopies {
	const { store, hub, onHost, compute, clock, callTimeoutMs, log, report } = options;

	/**
	 * Removes the isolate an upgrade left on `hostId` once its microVM was placed elsewhere (`cleanup`), and clears what
	 * is owed: now, after the upgrade, and when that host is back (its hello names the isolate, its heartbeat sends the
	 * delete). Answers the placement as left, or undefined when the host couldn't do it now.
	 */
	const cleanUpSource = async (
		hostId: string,
		sandboxId: string,
		/** How to reach the host: a lost host's fence's calls, before it is used (`onFence`); else as any call. */
		call?: (method: string, params: unknown) => Promise<unknown>,
	): Promise<PlacementRecord | undefined> => {
		const placement = await store.getPlacement(sandboxId);
		const owed = placement?.cleanup;
		if (owed?.hostId !== hostId) return placement;
		try {
			const params = owed.fenced
				? // A lost host's fenced copy (`replacesLost`) goes as a fence's does, its automatic snapshots with it (the
					// compute plane forgot them with its loss), and only of its tier.
					{ ...deletionOf({ sandboxId, admission: owed.admission }), tier: owed.tier ?? "microvm" }
				: {
						sandboxId,
						// Its snapshots kept: the sandbox lives on, and they stay its, an isolate's (a host from before
						// `keepSnapshots` deletes them as a delete does). A moved microVM's source copy is deleted only as the copy
						// that move exported (`exported`), so a delete sent late never removes a later move's copy back on that host.
						keepSnapshots: true,
						// Only of the tier it left: an upgrade's isolate, never a microVM moved back to that host since.
						tier: owed.tier ?? "isolate",
						...(owed.tier === "microvm" ? { exported: owed.operationId } : {}),
					};
			if (call === undefined) await onHost(hostId, HostMethods.delete, params);
			else {
				try {
					await call(HostMethods.delete, params);
				} catch (error) {
					throw kantelErrorFromHost(error);
				}
			}
		} catch (error) {
			// Before its host is used, one that can't be done keeps it unused, as a fence does.
			if (call !== undefined && !(isKantelError(error) && error.code === "not_found")) throw error;
			if (!(isKantelError(error) && error.code === "not_found")) {
				const why = error instanceof Error ? error.message : String(error);
				log(
					`[hosts] the isolate ${sandboxId} left on ${hostId} by its upgrade wasn't deleted (${why}); again once it's back`,
				);
				oweCleanup(hostId, sandboxId);
				return undefined;
			}
		}
		// The isolate is gone: what was left of a sandbox deleted since (`forgetPlacement`) goes with it, and a live
		// sandbox's placement no longer owes it. A delete that leaves the placement here meanwhile is caught by the second
		// removal.
		// Only what this operation left: a later one's (a move away again) is its own debt.
		const leftoverHere = (latest: PlacementRecord) =>
			isLeftover(latest) && latest.hostId === hostId && latest.cleanup?.operationId === owed.operationId;
		if (await store.removePlacementIf(sandboxId, leftoverHere)) return undefined;
		const cleaned = await store.updatePlacement(sandboxId, (latest) => {
			// Only the debt this deleted: a later one to the same host (a move away again) stays owed.
			if (latest.cleanup?.hostId !== hostId || latest.cleanup.operationId !== owed.operationId) return undefined;
			if (leftoverHere(latest)) return undefined;
			const { cleanup: _done, ...placed } = latest;
			return { ...placed, updatedAt: clock.now() };
		});
		if (cleaned === undefined && (await store.removePlacementIf(sandboxId, leftoverHere))) return undefined;
		return cleaned ?? (await store.getPlacement(sandboxId));
	};

	/**
	 * Removes a sandbox's placement (only while `should` says so), but not an isolate an upgrade left on another host
	 * still to be deleted (`cleanup`): that stays, as the isolate's own record on its host (its `hostId` the cleanup's),
	 * so the host is held (`holds`) and the isolate deleted when it is back, on any gateway, until `cleanUpSource` has
	 * done it. Whether it changed anything.
	 */
	const forgetPlacement = async (
		sandboxId: string,
		should: (placement: PlacementRecord) => boolean,
		on?: SaidOn,
	): Promise<boolean> => {
		const made = (latest: PlacementRecord): PlacementRecord | undefined => {
			const owed = latest.cleanup;
			if (!should(latest) || owed === undefined || owed.hostId === latest.hostId) return undefined;
			// A lost host's fence (`fenced`) was this host's: what is owed the other is deleted as any leftover is.
			const {
				upgrade: _upgrade,
				move: _move,
				fenced: _fenced,
				deleter: _deleter,
				unidentified: _unidentified,
				...rest
			} = latest;
			return {
				...rest,
				hostId: owed.hostId,
				tier: owed.tier ?? "isolate",
				state: "deleting",
				updatedAt: clock.now(),
			};
		};
		const left = await store.updatePlacement(sandboxId, made, on);
		if (left !== undefined) {
			const owedHost = left.hostId;
			oweCleanup(owedHost, sandboxId);
			if (hub.connected(owedHost)) runCleanups(owedHost);
			return true;
		}
		// Never what is left: only `cleanUpSource`, once the isolate is gone, removes that.
		return store.removePlacementIf(sandboxId, (latest) => !isLeftover(latest) && should(latest), on);
	};

	/**
	 * Takes the deleting of a fenced copy on its host for one run (`PlacementRecord.deleter`): undefined where another run
	 * has it, or the copy is gone. Its delete is sent once, within the time limit.
	 */
	const deleterOf = async (fenced: PlacementRecord) => {
		const by = shortId("del");
		const ours = (latest: PlacementRecord) => latest.deleter?.by === by;
		const taken = await store.updatePlacement(fenced.sandboxId, (latest) => {
			const same = samePlacement(latest, fenced) && latest.fenced === fenced.fenced;
			const now = clock.now();
			if (!same || (latest.deleter !== undefined && latest.deleter.until > now)) return undefined;
			return { ...latest, deleter: { by, until: now + IDENTIFY_MS + callTimeoutMs + DELETER_GRACE_MS } };
		});
		if (taken === undefined) return undefined;
		const letGo = () =>
			store.updatePlacement(fenced.sandboxId, (latest) => {
				if (!ours(latest)) return undefined;
				const { deleter: _over, ...rest } = latest;
				return rest;
			});
		return { ours, letGo };
	};

	/**
	 * A late copy as its host has it under its ID, its name recorded before anything is deleted by it: undefined where the
	 * host has none, or another run has the copy by now. Throws while the host can't say, leaving it unidentified: nothing
	 * is deleted on a guess.
	 */
	const identified = async (
		copy: PlacementRecord,
		ours: (latest: PlacementRecord) => boolean,
		call: FenceCall,
	): Promise<PlacementRecord | undefined> => {
		if (copy.unidentified !== true) return copy;
		const { admission } = (await call(
			HostMethods.get,
			{ sandboxId: copy.sandboxId },
			{ once: true, timeoutMs: IDENTIFY_MS },
		)) as Partial<HostSandbox>;
		return store.updatePlacement(copy.sandboxId, (latest) => {
			if (!ours(latest)) return undefined;
			const { unidentified: _known, admission: _own, ...rest } = latest;
			return { ...rest, ...(typeof admission === "string" ? { admission } : {}) };
		});
	};

	/**
	 * Deletes what a lost host's fence (`sandboxes.fence`) left on it: for each fenced placement, the compute plane first
	 * records the sandbox as lost (`ComputeHooks.sandboxLost`: done already, unless a loss pass stopped between the fence
	 * and its record), then the host is asked to delete it with `call`, and then the placement goes, all but a copy still
	 * owed another host (`forgetPlacement`). A sandbox the host doesn't have is done. One whose loss the compute plane
	 * defers (a move or upgrade of it under way), or that another run is deleting (`deleterOf`), is left, fenced and kept,
	 * for a later try (its host's heartbeats): the count of those is answered. Throws once one can't be done, leaving it
	 * and the rest fenced: the host isn't used until they are.
	 */
	const runFences = async (hostId: string, call: FenceCall): Promise<number> => {
		const pending = await store.fencedOn(hostId);
		const fenced = pending.filter((placement) => placement.fenced !== undefined && placement.hostId === hostId);
		let deferred = 0;
		for (const placement of fenced) {
			// A late copy of a deleted sandbox (`orphan`) is only deleted: its sandbox wasn't lost.
			if (
				placement.orphan !== true &&
				(await compute.link?.sandboxLost?.(hostId, placement.sandboxId, placement.attempt)) === false
			) {
				deferred += 1;
				continue;
			}
			const deleter = await deleterOf(placement);
			if (deleter === undefined) {
				deferred += 1;
				continue;
			}
			try {
				const copy = await identified(placement, deleter.ours, call);
				if (copy === undefined) {
					deferred += 1;
					continue;
				}
				await call(HostMethods.delete, deletionOf(copy), { once: true, timeoutMs: callTimeoutMs });
			} catch (error) {
				const converted = kantelErrorFromHost(error);
				if (!(isKantelError(converted) && converted.code === "not_found")) {
					await deleter.letGo();
					throw converted;
				}
			}
			await forgetPlacement(placement.sandboxId, deleter.ours);
			const why = placement.orphan === true ? "where it was no longer wanted" : "which was lost with it";
			log(`[hosts] sandbox ${placement.sandboxId} deleted on host ${hostId}, ${why}`);
		}
		// The fenced copies of sandboxes made again on other hosts since (`replacesLost`): deleted as these are, first.
		for (const placement of pending) {
			if (placement.cleanup?.hostId !== hostId || placement.cleanup.fenced !== true) continue;
			await cleanUpSource(hostId, placement.sandboxId, call);
			log(
				`[hosts] sandbox ${placement.sandboxId}'s copy deleted on host ${hostId}, lost with it: it runs elsewhere now`,
			);
		}
		return deferred;
	};

	/** Hosts with a fence to finish while connected: tried again on each heartbeat until it is done. */
	const fencesDue = new Set<string>();
	/**
	 * When each connected host's placements were last looked at for a fence (`FENCE_CHECK_MS`): one another replica wrote
	 * as the host connected here, before that replica saw it connected, is found within a minute.
	 */
	const fencesCheckedAt = new Map<string, number>();
	/**
	 * Finishes a connected host's fence: one written as it connected, or that failed after it was. Until it is done, the
	 * host may still run those sandboxes, which the compute plane has lost already, so it is tried on every heartbeat.
	 */
	const fenceConnected = async (hostId: string): Promise<void> => {
		if (!hub.connected(hostId)) return;
		fencesDue.delete(hostId);
		try {
			const deferred = await runFences(hostId, (method, params, callOptions) =>
				onHost(hostId, method, params as object, callOptions),
			);
			if (deferred > 0) fencesDue.add(hostId);
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			log(`[hosts] host ${hostId}'s lost sandboxes weren't all deleted (${why}); again on its next heartbeat`);
			fencesDue.add(hostId);
		}
	};

	/** The isolates upgrades left on each host, deleted on its next heartbeat (once it is welcomed). */
	const cleanupsDue = new Map<string, Set<string>>();
	const runCleanups = (hostId: string) => {
		const due = cleanupsDue.get(hostId);
		if (due === undefined) return;
		cleanupsDue.delete(hostId);
		for (const sandboxId of due) {
			report(
				cleanUpSource(hostId, sandboxId).then(
					() => undefined,
					(error: unknown) => {
						// Its placement couldn't be read or written: still owed, on the next heartbeat.
						oweCleanup(hostId, sandboxId);
						throw error;
					},
				),
			);
		}
	};

	const oweCleanup = (hostId: string, sandboxId: string) => {
		cleanupsDue.set(hostId, new Set([...(cleanupsDue.get(hostId) ?? []), sandboxId]));
	};

	const fenceSoon = (hostId: string) => {
		if (hub.connected(hostId)) report(fenceConnected(hostId));
		else fencesDue.add(hostId);
	};

	return {
		cleanUpSource,
		oweCleanup,
		forgetPlacement,
		runFences,
		fenceConnected,
		fenceSoon,
		async letGo(sandboxId, attempt) {
			const left = await store.updatePlacement(sandboxId, (latest) =>
				(latest.attempt ?? 0) !== attempt ||
				// Its host said it has none of it, and a new attempt may be about to take its place.
				latest.state === "lost" ||
				latest.fenced !== undefined ||
				isLeftover(latest) ||
				// One moved or upgraded was taken on: no attempt given up on.
				latest.move !== undefined ||
				latest.upgrade !== undefined
					? undefined
					: orphanOf(latest, clock.now()),
			);
			if (left === undefined) return;
			const { hostId } = left;
			const host = await store.getHost(hostId);
			if (host === undefined || host.revoked) {
				// It never connects again to delete it: written off, as a delete of the sandbox does.
				log(`[hosts] sandbox ${sandboxId}'s attempt ${attempt} written off: its host ${hostId} is revoked`);
				await forgetPlacement(sandboxId, (latest) => samePlacement(latest, left));
				return;
			}
			log(`[hosts] sandbox ${sandboxId}'s attempt ${attempt} was given up on: what it made on host ${hostId} goes`);
			if (hub.connected(hostId)) await fenceConnected(hostId);
			else fenceSoon(hostId);
		},
		async onHello(hostId, leftovers, held) {
			// Isolates upgrades left here, their microVMs placed elsewhere: deleted once it is welcomed. Those already owed it
			// stay owed (one deleted whose removal wasn't recorded, which it no longer names): each is checked when it is done.
			const owed = new Set<string>([...(cleanupsDue.get(hostId) ?? []), ...leftovers]);
			for (const sandboxId of held.keys()) {
				if ((await store.getPlacement(sandboxId))?.cleanup?.hostId === hostId) owed.add(sandboxId);
			}
			for (const sandboxId of owed) held.delete(sandboxId);
			if (owed.size > 0) cleanupsDue.set(hostId, owed);
			else cleanupsDue.delete(hostId);
		},
		onHeartbeat(hostId, receivedAt) {
			runCleanups(hostId);
			if (
				fencesDue.has(hostId) ||
				(options.clustered && receivedAt - (fencesCheckedAt.get(hostId) ?? 0) >= FENCE_CHECK_MS)
			) {
				fencesCheckedAt.set(hostId, receivedAt);
				report(fenceConnected(hostId));
			}
		},
		onWelcomed(hostId) {
			// A fence written after `onFence` read them, while this connection wasn't yet connected: done now.
			fencesCheckedAt.set(hostId, clock.now());
			report(fenceConnected(hostId));
		},
		onDisconnected(hostId) {
			fencesCheckedAt.delete(hostId);
		},
		async fence(hostId, sandboxIds, seenAt) {
			const at = clock.now();
			const fenced: { readonly sandboxId: string; readonly attempt?: number }[] = [];
			for (const sandboxId of sandboxIds) {
				// Never on a host seen since it was judged lost: back, so not lost. Its hello moved `lastSeenAt` before it was
				// used, so a fence that lost to it is refused here, in the write, and never lands after another caller's refusal.
				const written = await store.updatePlacementUnseen(sandboxId, hostId, seenAt, (latest) =>
					latest.hostId !== hostId ||
					latest.fenced !== undefined ||
					isLeftover(latest) ||
					// A move or an upgrade under way owes another host's copy its settling first: never fenced over it.
					latest.move !== undefined ||
					latest.upgrade !== undefined
						? undefined
						: { ...latest, state: "lost", fenced: at, updatedAt: at },
				);
				if (written === "seen") throw new KantelError("conflict", `The host ${hostId} was seen since it was lost`);
				// Fenced on this host, now or by an earlier pass: what the compute plane may lose with it. Never a late copy of a
				// deleted sandbox fenced only to be deleted (`orphan`): its sandbox wasn't lost there.
				const latest = await store.getPlacement(sandboxId);
				if (latest?.hostId === hostId && latest.fenced !== undefined && latest.orphan !== true) {
					fenced.push({ sandboxId, ...(latest.attempt === undefined ? {} : { attempt: latest.attempt }) });
				}
			}
			log(`[hosts] host ${hostId} was lost: ${fenced.length} sandbox(es) fenced, deleted there when it's back`);
			// Back as they were written: fenced now, rather than on its next connection.
			if (hub.connected(hostId)) await fenceConnected(hostId);
			return fenced;
		},
		async placedOnHost(hostId) {
			return (await store.placementsOn(hostId))
				.filter(
					(placement) =>
						placement.hostId === hostId &&
						!isLeftover(placement) &&
						placement.move === undefined &&
						placement.upgrade === undefined &&
						// A late copy of a deleted sandbox, fenced to be deleted (`orphan`), is no sandbox to lose.
						placement.orphan !== true &&
						// One its host said it no longer had is nothing there to lose: an earlier attempt's, say.
						(placement.state !== "lost" || placement.fenced !== undefined),
				)
				.map((placement) => ({
					sandboxId: placement.sandboxId,
					...(placement.attempt === undefined ? {} : { attempt: placement.attempt }),
				}));
		},
	};
}
