/**
 * Putting a sandbox on a host: which host a create goes on, its placement admitted there before the host is asked, and
 * what becomes of it once the host has answered, has not, or answers too late. A fork is admitted the same way, on its
 * source's host.
 */
import { type Clock, isKantelError, KantelError, placementError } from "@kantel/contracts";
import { DISK_COPY_TIMEOUT_MS, type OnHost, TEMPLATE_BUILD_TIMEOUT_MS } from "./checked-calls.ts";
import type { LinkedCompute, PoolPlacement } from "./compute-link.ts";
import { storedFacts } from "./facts.ts";
import type { ReliableHub } from "./host-calls.ts";
import { answerLost, unanswered, unansweredErrors } from "./host-errors.ts";
import type { HostRoom } from "./host-room.ts";
import { shortId } from "./ids.ts";
import { deletionOf, type LeftCopies, orphanOf } from "./left-copies.ts";
import { mountHandoff, mountsParam } from "./mount-handoff.ts";
import { asReported, type PlacementRecords, type SpokenOn, samePlacement } from "./placement-records.ts";
import { admissionOf, type Chosen, chosenHost, createParams, type Takers, takersOf } from "./placing-choice.ts";
import { failedPlacing, lostCopyOf, putBackLost, refuseTaken, strayToDelete, taken } from "./placing-outcomes.ts";
import {
	HOST_FEATURES,
	type HostEgress,
	type HostGitSigning,
	HostMethods,
	type HostMount,
	type HostMountStatus,
	type HostSandbox,
	type HostStickyDisk,
	type HostTemplateBoot,
	type SandboxTier,
} from "./protocol.ts";
import type { Candidate, Shape } from "./scheduler.ts";
import { notMadeAnyMore, placedAs } from "./send-rules.ts";
import { type HostRecord, type HostStore, isLeftover, type PlacementRecord, type SaidOn } from "./store.ts";

export interface CreateSandboxInput {
	readonly sandboxId?: string;
	/**
	 * The caller's attempt at making this sandbox (`SandboxSpec.attempt`), kept on its placement (`PlacementRecord.attempt`)
	 * so a report of it is known to be about this attempt.
	 */
	readonly attempt?: number;
	readonly tier: SandboxTier;
	/** A microVM's named size, as asked for before shapes. Default `default`; `shape` wins. */
	readonly size?: string;
	/**
	 * A microVM's vCPUs and memory, and its disk where one is chosen, or an isolate's memory (`vcpus` 0). A shape off the
	 * host's named sizes boots from scratch; an isolate's memory is recorded on its host, not enforced.
	 */
	readonly shape?: Shape;
	/**
	 * The organisation or account; isolates of one owner share a VM. An account's own host takes only that
	 * owner's sandboxes, so a sandbox with no owner never goes on one.
	 */
	readonly owner?: string;
	readonly labels?: { readonly [key: string]: string };
	readonly env?: { readonly [key: string]: string };
	readonly sshAuthorizedKeys?: readonly string[];
	readonly egress?: HostEgress;
	/** Orders it against a stop of what had its ID before, still on its way (`HostMethods.stop`). */
	readonly revision?: number;
	readonly gitSigning?: HostGitSigning;
	readonly signingVersion?: number;
	/** Only these hosts may take it (the control plane's eligible hosts: online, not draining, labelled). */
	readonly hostIds?: readonly string[];
	/**
	 * The pool `hostIds` were chosen in: a host in another as it admits it (moved since) refuses it. Absent, or where the
	 * registry doesn't know the host's pool yet, any.
	 */
	readonly poolId?: string;
	/** Start from this snapshot, which is on the one host `hostIds` names. */
	readonly from?: string;
	/** Read-only mounts: those the chosen host can do are sent, the others answered `failed` (`mountHandoff`). */
	readonly mounts?: readonly HostMount[];
	/** Sticky disks (microVMs only): it goes only on a host that runs them (`HOST_FEATURES.stickyDisks`). */
	readonly stickyDisks?: readonly HostStickyDisk[];
	/**
	 * Made from a template (microVMs only); one with a `snapshot` goes on the one host `hostIds` names, which holds it,
	 * and restores it only when it was built as the create's size or shape.
	 */
	readonly template?: HostTemplateBoot;
	/**
	 * Per-host template snapshot IDs (`tsn_…`) when eligible hosts restore different runtime snapshots. When the chosen
	 * host appears here (and did not fall back to `freshHosts`), its entry overrides `template.snapshot`.
	 */
	readonly templateSnapshots?: Readonly<Record<string, string>>;
	/** Per-host base image provenance matching `templateSnapshots`, persisted on admission for lost-create settlement. */
	readonly templateSnapshotImages?: Readonly<Record<string, string>>;
	/**
	 * With a template `snapshot`: the other hosts the create may use, which don't hold it. The emptiest of them boots the
	 * template fresh instead when the hosts holding it would be much fuller (`bootsFreshInstead`); else they're ignored.
	 */
	readonly freshHosts?: readonly string[];
	/**
	 * The sandbox is made again here after its host was lost (`ComputeServiceOptions.hostLostAfterMs`, a sandbox whose
	 * `onHostLost` is `recreate`): its placement is the one that lost host's fence holds (`sandboxes.fence`), or what an
	 * earlier try of this left, and the new one takes it over, owing that host the fenced copy's removal (`cleanup`,
	 * `fenced`), done when it connects again, before it is used. Refused (`conflict`) when the placement is anything
	 * else, or owes another host a removal already. A create that fails puts the fenced placement back as it was.
	 */
	readonly replacesLost?: {
		readonly hostId: string;
		/** Awaited once this create is admitted in the lost copy's place, which no other then is, before its host is asked. */
		readonly onAdmitted?: () => Promise<void>;
	};
}

export interface SandboxPlacement {
	readonly sandbox: HostSandbox;
	readonly hostId: string;
	/** The placement as written once the host answered, so the caller needn't read it back. */
	readonly placement?: PlacementRecord;
	/** Whether the host offers nested virtualisation, so the caller needn't read the host for it. */
	readonly nestedVirtualisation?: boolean;
	/** Each of the input's mounts' status (`MountHandoff.status`); absent when it named none. */
	readonly mounts?: readonly HostMountStatus[];
	/**
	 * The pool its host was in as it admitted it (`admits`), which the sandbox is in: the one asked for, where it was kept
	 * to one, or for one that wasn't, where it landed. Absent where the registry doesn't know the host's pool yet.
	 */
	readonly poolId?: string;
}

/** How many times a create places itself when creates at once take the vCPUs its pool lets the host chosen book. */
const VCPU_PLACE_ATTEMPTS = 3;
const SANDBOX_ID = /^[a-z0-9][a-z0-9_-]{2,62}$/;

/**
 * Refusals of a create's or fork's answer that came after its admission was taken (`settleAdmitted`): what it made is
 * dealt with there, and the placement as it is now (another's) is never removed for it (`unplace`).
 */
const lateErrors = new WeakSet<object>();

export interface PlacingOptions {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "connected" | "expected" | "reached">;
	readonly onHost: OnHost;
	readonly placementOf: PlacementRecords["placementOf"];
	readonly spokenOn: SpokenOn;
	readonly room: Pick<HostRoom, "reservedOn" | "reserve">;
	readonly copies: Pick<LeftCopies, "fenceConnected" | "fenceSoon">;
	readonly compute: LinkedCompute;
	readonly clock: Clock;
	readonly log: (message: string) => void;
	readonly report: (work: Promise<unknown>) => void;
}

export interface Placing {
	create(input: CreateSandboxInput): Promise<SandboxPlacement>;
	/**
	 * The host a create of `input` would go on now, as `create` places it among the hosts it may use, without placing
	 * it: for a create whose snapshot that host fetches first. Refused as `create` would refuse it.
	 */
	choose(input: CreateSandboxInput): Promise<string>;
	fork(
		sandboxId: string,
		input?: {
			readonly newId?: string;
			/** The caller's attempt at making it, as a create's (`CreateSandboxInput.attempt`). */
			readonly attempt?: number;
			/** Of its source as it runs: refused (`conflict`) once that has stopped. */
			readonly live?: boolean;
			/** Its own; absent, its source's, unless `revision` says it has none. */
			readonly egress?: HostEgress;
			/** Orders it as its egress's revision does; with one, no `egress` is the host's default, as for a boot. */
			readonly revision?: number;
			readonly gitSigning?: HostGitSigning;
			readonly clearGitSigning?: boolean;
			readonly signingVersion?: number;
			/** The fork's own environment (its own protected placeholders); absent, its source's. */
			readonly env?: { readonly [key: string]: string };
			/** The fork's mounts, as for a create (`mountHandoff`, with its source's host). */
			readonly mounts?: readonly HostMount[];
			/** The pool it is kept to, as a create's (`CreateSandboxInput.poolId`): its source's host must be in it. */
			readonly poolId?: string;
		},
	): Promise<SandboxPlacement>;
}

const EMPTY_OWNERS: ReadonlySet<string> = new Set();

export function createPlacing(options: PlacingOptions): Placing {
	const { store, hub, onHost, placementOf, spokenOn, compute, clock, log, report } = options;
	const { reservedOn, reserve } = options.room;
	const { fenceConnected, fenceSoon } = options.copies;

	/**
	 * Records what a host said of a create or fork it made, as `settle` does, but only on its own admission as it is now
	 * (its host, and when it was written), so a delete that took the placement meanwhile isn't undone. A create that made
	 * a lost host's sandbox again (`replacing`, `replacesLost`) is recorded on the admission as it is, and only while it
	 * is unfenced, so what changed meanwhile is kept: the lost host's copy removed (`cleanup`), or this host lost in turn
	 * and its copy fenced (LLE-19676). `conflict` where the admission is no longer its own: the answer is too late, and
	 * nothing is deleted by its ID here. Fenced, its host's loss settles the sandbox and its fence deletes the copy; a
	 * newer admission, a move, or a removal owed this host (`cleanup`) is left to that. Deleted meanwhile (a delete took
	 * its placement before its host made it, leaving none, or only another host's copy to remove, `isLeftover`), the
	 * copy it made is recorded fenced on its host (`fenceOrphan`), so its fence deletes it, now or when the host is back,
	 * on any gateway (LLE-19700). Where its host has said more of it in an event by then, such as that its machine ended,
	 * that stands. Where its host has said hello since it answered (`on`), what it said then stands, the
	 * answer's outcome unknown (`answerLost`) if that was that it has none.
	 */
	const settleAdmitted = async (...made: Parameters<typeof recordAdmitted>): Promise<PlacementRecord> => {
		try {
			return await recordAdmitted(...made);
		} catch (error) {
			if (lateErrors.has(error as object)) throw error;
			// Not recorded: its host has what it made, so its placement stays as it was admitted, for the host's event, its
			// next hello or the sandbox's settling to write.
			const lost = answerLost(error);
			lateErrors.add(lost);
			throw lost;
		}
	};

	const recordAdmitted = async (
		admitted: PlacementRecord,
		sandbox: HostSandbox,
		host: HostRecord | undefined,
		replacing: boolean,
		on: SaidOn | undefined,
	): Promise<PlacementRecord> => {
		// Any other state is what its host has said since in an event, such as that its machine ended. A hello that had none
		// of it (`lost`) may have come while it was being made, and is ordered by its connection (`on`).
		const from = [admitted.state, sandbox.state, "lost"];
		const name = host?.name ?? admitted.hostId;
		if (!replacing) {
			// As `settle` writes it, over its own admission only, in one statement.
			const settled = { ...asReported(admitted, sandbox, host, clock.now()), updatedAt: clock.now() };
			if (await store.replacePlacement(settled, on, from)) return settled;
		} else {
			const written = await store.updatePlacement(
				admitted.sandboxId,
				(latest) =>
					samePlacement(latest, admitted) && latest.fenced === undefined && from.includes(latest.state)
						? { ...asReported(latest, sandbox, host, clock.now()), updatedAt: clock.now() }
						: undefined,
				on,
			);
			if (written !== undefined) return written;
		}
		const now = await store.getPlacement(admitted.sandboxId);
		if (now !== undefined && samePlacement(now, admitted) && now.fenced === undefined) {
			if (now.state !== "lost") return now;
			throw new Error(`the host ${name} connected again since, and says it has none`);
		}
		const fenced = await fenceOrphan(admitted);
		if (!fenced) await deleteStray(admitted);
		const late = fenced
			? new KantelError("conflict", `The sandbox was deleted while it was being made on host ${name}`)
			: new KantelError(
					"conflict",
					replacing
						? `The sandbox's host ${name} was lost while it was being made there`
						: `The sandbox was replaced while it was being made on host ${name}`,
				);
		lateErrors.add(late);
		throw late;
	};

	/**
	 * The copy a create or fork made on its host after its admission went, where it can't be fenced there
	 * (`fenceOrphan`) because the sandbox is placed on another host now (a create of the same ID since): deleted on its
	 * host now, which has just answered, where it may be (`strayToDelete`). Best effort: one its host doesn't take is
	 * logged, and deleted as the host next says hello with it (`reconcile`).
	 */
	const deleteStray = async (admitted: PlacementRecord): Promise<void> => {
		const latest = await store.getPlacement(admitted.sandboxId);
		const tellsApart =
			latest?.admission !== admitted.admission &&
			storedFacts((await store.getHost(admitted.hostId))?.facts)?.features?.includes(HOST_FEATURES.admissions) === true;
		if (!strayToDelete(latest, admitted.hostId, tellsApart)) return;
		// Now or never, unless it can only find its own: sent later, it could find what was placed on this host since.
		await onHost(admitted.hostId, HostMethods.delete, deletionOf(admitted), tellsApart ? {} : { once: true }).then(
			() => log(`[hosts] sandbox ${admitted.sandboxId}'s late copy deleted on host ${admitted.hostId}`),
			(error: unknown) => {
				const why = error instanceof Error ? error.message : String(error);
				log(`[hosts] couldn't delete sandbox ${admitted.sandboxId}'s late copy on host ${admitted.hostId}: ${why}`);
			},
		);
	};

	/**
	 * Records the copy a create or fork made on `host` after its sandbox was deleted (its admission taken by the
	 * delete) as fenced there, as a lost host's is: its fence deletes it (`runFences`), now if the host is connected, else
	 * when it is back. Only while the sandbox has no placement left, or only another host's copy to remove (`isLeftover`,
	 * kept as what is owed, `cleanup`), judged in the write: never over a live placement, a move, a new admission, or a
	 * copy owed this host. Its own `createdAt` (now), so a delete that read the admission before never takes it for that
	 * (`delete`'s removal is of the placement it read). Marked `orphan`, with no attempt: a deletion's, never taken for
	 * a loss of its host by the compute plane. Whether it did.
	 */
	const fenceOrphan = async (admitted: PlacementRecord): Promise<boolean> => {
		const hostId = admitted.hostId;
		const at = clock.now();
		const { cleanup: _owed, ...copy } = admitted;
		const orphan = orphanOf(copy, at);
		const over = await store.updatePlacement(admitted.sandboxId, (latest) =>
			isLeftover(latest) && latest.hostId !== hostId ? { ...orphan, cleanup: latest.cleanup } : undefined,
		);
		if (over === undefined && !(await store.insertPlacement(orphan))) return false;
		log(`[hosts] sandbox ${admitted.sandboxId} was deleted as host ${hostId} made it: its copy there is fenced`);
		report(fenceConnected(hostId));
		return true;
	};

	/** Refusals because another create took the last of a host's vCPUs under its pool's cap first (`vcpusTaken`). */
	const vcpusTakenErrors = new WeakSet<object>();
	const vcpusTaken = (hostName: string) => {
		const error = placementError(
			"exhausted",
			"insufficient_capacity",
			`The host ${hostName} booked the vCPUs its pool allows to another sandbox first`,
		);
		vcpusTakenErrors.add(error);
		return error;
	};

	/** Refusals of an admission because its sandbox's placement had changed since it was read: read again, it may go in. */
	const changedErrors = new WeakSet<object>();

	/**
	 * Admits a new placement (a create, a snapshot's restore, a never-placed start, a fork) on its host: the one rule
	 * every one is put under (`admits`), in one write (`placeOnTakingHost`), and only over `over`, the placement it read
	 * and may replace (`refuseTaken`, `lostCopyOf`), as it was: `conflict` (`changedErrors`) once it isn't. Answers the pool its host was in as it took
	 * it, which the sandbox is in. `unavailable`, `host_unavailable`, writing nothing, while the host drains, once it is
	 * revoked, or once it is in another pool than `poolId`.
	 */
	const admit = async (
		placement: PlacementRecord,
		poolId: string | undefined,
		hostName: string,
		maxVcpus: number | undefined,
		over: PlacementRecord | undefined,
	): Promise<{ readonly poolId?: string }> => {
		const admitted = await store.placeOnTakingHost(placement, poolId, maxVcpus, over);
		if (admitted === "vcpus") throw vcpusTaken(hostName);
		if (admitted === "taken") {
			const changed = taken("A sandbox with that ID was placed, or was being deleted, meanwhile; try again");
			changedErrors.add(changed);
			throw changed;
		}
		if (admitted === undefined) {
			throw placementError(
				"unavailable",
				"host_unavailable",
				`The host ${hostName} is draining, or was moved to another pool`,
			);
		}
		return admitted;
	};

	/**
	 * Does with the placement of a create or fork that failed what its failure says (`failedPlacing`), and answers the
	 * error to throw: of one never answered, that its outcome isn't known.
	 */
	const unplace = async (
		placement: PlacementRecord,
		host: HostRecord | undefined,
		error: unknown,
	): Promise<unknown> => {
		const outcome = failedPlacing(error);
		if (outcome === "another's") {
			const left = await store.updatePlacement(placement.sandboxId, (latest) => {
				if (!samePlacement(latest, placement) || latest.fenced !== undefined) return undefined;
				return { ...orphanOf(latest, clock.now()), unidentified: true };
			});
			if (left !== undefined) report(fenceConnected(left.hostId));
			return error;
		}
		if (outcome === "removed") {
			// Its own only: refused late, it may have been given up on, and the sandbox placed again.
			await store.removePlacementIf(placement.sandboxId, (latest) => samePlacement(latest, placement));
			return error;
		}
		const name = host?.name ?? placement.hostId;
		log(`[hosts] host ${placement.hostId} didn't answer for sandbox ${placement.sandboxId}; kept as placed there`);
		const known = new KantelError(
			"unavailable",
			`Host ${name} didn't answer (${error instanceof Error ? error.message : String(error)}): whether it made the sandbox is known once it reconnects`,
		);
		unansweredErrors.add(known);
		return known;
	};

	/**
	 * As a create or fork is asked again of its host (`HostCallOptions.onAskAgain`): whether its admission is still its
	 * own. One the host's hello didn't name is `lost` by it, which it isn't while it is asked for again.
	 */
	const stillStarting = async (admitted: PlacementRecord): Promise<boolean> => {
		const ours = (latest: PlacementRecord) => samePlacement(latest, admitted) && latest.fenced === undefined;
		const again = await store.updatePlacement(admitted.sandboxId, (latest) =>
			ours(latest) && latest.state === "lost" ? { ...latest, state: "starting", updatedAt: clock.now() } : undefined,
		);
		if (again !== undefined) return true;
		const latest = await store.getPlacement(admitted.sandboxId);
		return latest !== undefined && ours(latest);
	};

	/** Refuses a create or fork that waited for its host, never sent, where its admission went meanwhile. */
	const requireStarting = async (admitted: PlacementRecord): Promise<void> => {
		if (!(await stillStarting(admitted))) throw notMadeAnyMore();
	};

	/** Leaves the placement of a create that made a lost host's sandbox again, and failed, as `putBackLost` says. */
	const putBack = async (written: PlacementRecord, previous: PlacementRecord | undefined): Promise<void> => {
		const outcome = (latest: PlacementRecord) => putBackLost(latest, written, previous, clock.now());
		const left = await store.updatePlacement(written.sandboxId, (latest) => {
			const back = outcome(latest);
			return typeof back === "string" ? undefined : back;
		});
		if (left === undefined) await store.removePlacementIf(written.sandboxId, (latest) => outcome(latest) === "removed");
	};

	const poolSettings = (settings: PoolPlacement | undefined) => ({
		...(settings?.vcpusPerCpu === undefined ? {} : { vcpusPerCpu: settings.vcpusPerCpu }),
		...(settings?.balanced === true ? { balanced: true } : {}),
	});

	/** Where a create goes (`takersOf`, `chosenHost`), of `listed`, with what each host that can take it has booked now. */
	async function placeAmong(input: CreateSandboxInput, listed: readonly HostRecord[]): Promise<Takers & Chosen> {
		const takers = takersOf(input, listed);
		const { tier, hosts } = takers;
		const poolIds =
			tier === "microvm" && compute.link?.poolPlacements !== undefined
				? [...new Set(hosts.flatMap((host) => (host.poolId === undefined ? [] : [host.poolId])))]
				: [];
		// Every candidate's booked vCPUs and isolate owners in SQL, alongside its pools' caps in one batch.
		const [summaries, settings] = await Promise.all([
			store.placementSummaries(hosts.map((host) => host.id)),
			poolIds.length > 0 && compute.link?.poolPlacements !== undefined
				? compute.link.poolPlacements(poolIds)
				: Promise.resolve<ReadonlyMap<string, PoolPlacement>>(new Map()),
		]);
		const candidates: Candidate[] = hosts.map((host) => {
			const summary = summaries.get(host.id);
			const held = reservedOn(host);
			return {
				host,
				connected: hub.connected(host.id),
				reservedMemoryMiB: held.memoryMiB,
				reservedDiskGiB: held.diskGiB,
				heldMemory: held.memory,
				owners: summary?.owners ?? EMPTY_OWNERS,
				bookedVcpus: summary?.bookedVcpus ?? 0,
				...poolSettings(host.poolId === undefined ? undefined : settings.get(host.poolId)),
			};
		});
		return { ...takers, ...chosenHost(input, takers, candidates) };
	}

	return {
		async choose(input) {
			return (await placeAmong(input, await store.listHosts())).chosen.host.id;
		},
		async create(input) {
			const sandboxId = input.sandboxId ?? shortId("sbx");
			if (!SANDBOX_ID.test(sandboxId)) throw new KantelError("invalid", "Not a valid sandbox ID");
			// Two reads that don't depend on each other: one round trip.
			const [read, listed] = await Promise.all([store.getPlacement(sandboxId), store.listHosts()]);
			// Made again after its host was lost: over that host's fence, owing it the fenced copy's removal.
			const replacing = input.replacesLost;
			/** The placement it may replace, and what that owes: refused where it may not. */
			const replaceable = (existing: PlacementRecord | undefined) => {
				if (replacing !== undefined) return { existing, owed: lostCopyOf(existing, replacing.hostId, shortId("lst")) };
				refuseTaken(existing, input.attempt);
				return { existing, owed: undefined };
			};
			let over = replaceable(read);
			// Never on the lost host itself.
			const candidates = replacing === undefined ? listed : listed.filter((host) => host.id !== replacing.hostId);
			const placed = async () => {
				const placing = await placeAmong(input, candidates);
				const { chosen } = placing;
				const named = { sandboxId, admission: shortId("adm"), owed: over.owed };
				const placement = admissionOf(input, placing, named, clock.now());
				// Only while its host still takes sandboxes in its pool, and, under its pool's vCPU cap, still has the vCPUs: a
				// drain or move since the hosts were read refuses it, and so do creates at once that took the last vCPUs.
				const admitted = await admit(placement, input.poolId, chosen.host.name, chosen.maxVcpus, over.existing);
				return { placing, placement, admitted };
			};
			// A create another took the vCPUs from places again, on what is booked now: another host, or none.
			let attempt: Awaited<ReturnType<typeof placed>> | undefined;
			let waited = false;
			for (let tries = 1; attempt === undefined; tries++) {
				try {
					attempt = await placed();
				} catch (error) {
					if (error instanceof Object && vcpusTakenErrors.has(error) && tries < VCPU_PLACE_ATTEMPTS) continue;
					if (error instanceof Object && changedErrors.has(error) && tries < VCPU_PLACE_ATTEMPTS) {
						over = replaceable(await store.getPlacement(sandboxId));
						continue;
					}
					// Refused with a host it may use just dropped, which may be the one with room: placed again once one is back.
					if (waited || !isKantelError(error, "exhausted")) throw error;
					waited = true;
					const away = candidates.filter(
						(host) =>
							(input.hostIds === undefined || input.hostIds.includes(host.id)) &&
							!hub.connected(host.id) &&
							hub.expected(host.id, host),
					);
					const back = away.map(async (host) => {
						if (!(await hub.reached(host.id))) throw error;
					});
					await Promise.any(back).catch(() => {
						throw error;
					});
				}
			}
			const { placing, placement, admitted } = attempt;
			const { chosen, template } = placing;
			if (over.owed?.fenced === true) fenceSoon(over.owed.hostId);
			const release = reserve(chosen.host.id, chosen.size.memoryMiB, chosen.size.diskGiB);
			const mounts = mountHandoff(chosen.host.facts?.features, input.mounts);
			let on: SaidOn | undefined;
			try {
				await replacing?.onAdmitted?.();
				const sandbox = await onHost<HostSandbox>(
					chosen.host.id,
					HostMethods.create,
					{ ...createParams(input, placement, placing), ...mountsParam(mounts) },
					// From a template, as long as a build: a fresh boot pulls its base image and runs its setup. From a sandbox's
					// snapshot, as long as its disk takes to copy.
					{
						...(template !== undefined
							? { timeoutMs: TEMPLATE_BUILD_TIMEOUT_MS }
							: input.from !== undefined
								? { timeoutMs: DISK_COPY_TIMEOUT_MS }
								: {}),
						sentFor: { rule: "making", sandboxId: placement.sandboxId, at: placedAs(placement) },
						onAskAgain: () => stillStarting(placement),
						async onSend(waited, again) {
							if (waited && !again) await requireStarting(placement);
							on = await spokenOn(chosen.host.id, waited ? undefined : chosen.host);
						},
					},
					chosen.host,
				);
				const settled = await settleAdmitted(placement, sandbox, chosen.host, replacing !== undefined, on);
				const statuses = mounts.status(sandbox);
				return {
					sandbox,
					hostId: chosen.host.id,
					placement: settled,
					nestedVirtualisation: chosen.host.facts?.nested ?? false,
					...(statuses === undefined ? {} : { mounts: statuses }),
					...admitted,
				};
			} catch (error) {
				if (lateErrors.has(error as object)) throw error;
				// Its host made nothing: the room it was given is free again for what is placed next, its own next try too.
				if (!unanswered(error)) release();
				// What a lost host's fence held is put back: its copy's removal is still owed.
				if (replacing !== undefined && !unanswered(error)) {
					await putBack(placement, over.existing);
					throw error;
				}
				throw await unplace(placement, chosen.host, error);
			}
		},
		async fork(sandboxId, input = {}) {
			const source = await placementOf(sandboxId);
			const newId = input.newId ?? shortId("sbx");
			if (!SANDBOX_ID.test(newId)) throw new KantelError("invalid", "Not a valid sandbox ID");
			const existing = await store.getPlacement(newId);
			refuseTaken(existing, input.attempt);
			const now = clock.now();
			// Its own placement: of its source's, only where it is and what it is made as. Its attempts, moves and upgrades, and
			// what they still owe another host, are the source's alone.
			const placement: PlacementRecord = {
				hostId: source.hostId,
				tier: source.tier,
				size: source.size,
				...(source.owner === undefined ? {} : { owner: source.owner }),
				vcpus: source.vcpus,
				memoryMiB: source.memoryMiB,
				diskGiB: source.diskGiB,
				sandboxId: newId,
				admission: shortId("adm"),
				state: "starting",
				createdAt: now,
				updatedAt: now,
				...(input.attempt === undefined ? {} : { attempt: input.attempt }),
			};
			// Admitted as a create is, on its source's host: refused while that host drains, or once it is in another pool.
			const admitted = await admit(placement, input.poolId, source.hostId, undefined, existing);
			try {
				// The host is read only for a fork with mounts, to know which it can do.
				const features =
					(input.mounts?.length ?? 0) === 0
						? undefined
						: storedFacts((await store.getHost(source.hostId))?.facts)?.features;
				const mounts = mountHandoff(features, input.mounts);
				let on: SaidOn | undefined;
				const sandbox = await onHost<HostSandbox>(
					source.hostId,
					HostMethods.fork,
					{
						sandboxId,
						newId,
						admission: placement.admission,
						snapshotId: shortId("snap"),
						...(input.live === true ? { live: true } : {}),
						...(input.egress === undefined ? {} : { egress: input.egress }),
						...(input.revision === undefined ? {} : { revision: input.revision }),
						...(source.tier !== "microvm"
							? {}
							: {
									...(input.gitSigning === undefined ? {} : { gitSigning: input.gitSigning }),
									...(input.clearGitSigning === true ? { clearGitSigning: true } : {}),
									...(input.signingVersion === undefined ? {} : { signingVersion: input.signingVersion }),
								}),
						...(input.env === undefined ? {} : { env: input.env }),
						...mountsParam(mounts),
					},
					{
						timeoutMs: DISK_COPY_TIMEOUT_MS,
						sentFor: { rule: "making", sandboxId: placement.sandboxId, at: placedAs(placement) },
						onAskAgain: () => stillStarting(placement),
						async onSend(waited, again) {
							if (waited && !again) await requireStarting(placement);
							on = await spokenOn(source.hostId);
						},
					},
				);
				const statuses = mounts.status(sandbox);
				return {
					sandbox,
					hostId: source.hostId,
					placement: await settleAdmitted(placement, sandbox, undefined, false, on),
					...(statuses === undefined ? {} : { mounts: statuses }),
					...admitted,
				};
			} catch (error) {
				if (lateErrors.has(error as object)) throw error;
				throw await unplace(placement, await store.getHost(source.hostId), error);
			}
		},
	};
}
