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
import { answerLost, takenErrors, unanswered, unansweredErrors } from "./host-errors.ts";
import type { HostRoom } from "./host-room.ts";
import { shortId } from "./ids.ts";
import { deletionOf, type LeftCopies, orphanOf } from "./left-copies.ts";
import { mountHandoff, mountsParam } from "./mount-handoff.ts";
import { asReported, type PlacementRecords, samePlacement } from "./placement-records.ts";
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
	needsEgressPolicy,
	type SandboxTier,
} from "./protocol.ts";
import { buildsTemplateImages, enforcesPolicy, runsTemplates, sane, supportsGitSigning } from "./reported-host.ts";
import {
	bootsFreshInstead,
	type Candidate,
	type Placement as HostPlacement,
	isRefusal,
	makesCustomShapes,
	place,
	type Shape,
} from "./scheduler.ts";
import { type HostRecord, type HostStore, isLeftover, type PlacementRecord } from "./store.ts";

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
	readonly replacesLost?: { readonly hostId: string };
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

/** A shape as asked: whole vCPUs (0 for an isolate) and memory in MiB, at least 128, and a microVM's whole GiB of disk. */
export function shapeIn(shape: Shape, tier: SandboxTier): Shape {
	const { vcpus, memoryMiB, diskGiB } = shape;
	if (!Number.isInteger(vcpus) || !Number.isInteger(memoryMiB) || memoryMiB < 128) {
		throw new KantelError("invalid", "A shape is whole vCPUs and at least 128 MiB of memory");
	}
	if (tier === "microvm" ? vcpus < 1 : vcpus !== 0) {
		throw new KantelError("invalid", tier === "microvm" ? "A microVM has at least 1 vCPU" : "An isolate has no vCPUs");
	}
	if (diskGiB === undefined) return { vcpus, memoryMiB };
	if (tier !== "microvm") throw new KantelError("invalid", "An isolate has no disk of its own");
	if (!Number.isInteger(diskGiB) || diskGiB < 1) throw new KantelError("invalid", "A disk is whole GiB, at least 1");
	return { vcpus, memoryMiB, diskGiB };
}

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
	const { store, hub, onHost, placementOf, compute, clock, log, report } = options;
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
	 * on any gateway (LLE-19700).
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
	): Promise<PlacementRecord> => {
		const name = host?.name ?? admitted.hostId;
		if (!replacing) {
			// As `settle` writes it, over its own admission only, in one statement.
			const settled = { ...asReported(admitted, sandbox, host, clock.now()), updatedAt: clock.now() };
			if (await store.replacePlacement(settled)) return settled;
		} else {
			const written = await store.updatePlacement(admitted.sandboxId, (latest) =>
				samePlacement(latest, admitted) && latest.fenced === undefined
					? { ...asReported(latest, sandbox, host, clock.now()), updatedAt: clock.now() }
					: undefined,
			);
			if (written !== undefined) return written;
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
	 * host now, which has just answered. Never where the placement is on that host (its own fence, or a newer admission
	 * there, whose copy has this ID), unless the host tells the two apart (`HOST_FEATURES.admissions`); nor where it owes
	 * that host a copy's removal (which deletes it), or has a move or upgrade under way (which may have a copy there). Best
	 * effort: one its host doesn't take is logged, and deleted as the host next says hello with it (`reconcile`).
	 */
	const deleteStray = async (admitted: PlacementRecord): Promise<void> => {
		const latest = await store.getPlacement(admitted.sandboxId);
		const tellsApart =
			latest?.admission !== admitted.admission &&
			storedFacts((await store.getHost(admitted.hostId))?.facts)?.features?.includes(HOST_FEATURES.admissions) === true;
		if (
			latest === undefined ||
			(latest.hostId === admitted.hostId && (!tellsApart || latest.fenced !== undefined)) ||
			latest.cleanup?.hostId === admitted.hostId ||
			latest.move !== undefined ||
			latest.upgrade !== undefined
		) {
			return;
		}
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
	const taken = (message: string) => {
		const error = new KantelError("conflict", message);
		takenErrors.add(error);
		return error;
	};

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
	 * A create or fork that failed. What the host refused, or a call that never reached it, made nothing: its placement
	 * goes. One sent and never answered may have made the sandbox there, so its placement stays, `starting`, counted on
	 * that host, until the host says: its event once it is made, or its next hello (what it holds, or `lost`). Answers the
	 * error to throw, which says the outcome isn't known.
	 */
	const unplace = async (
		placement: PlacementRecord,
		host: HostRecord | undefined,
		error: unknown,
	): Promise<unknown> => {
		// Its host may have something under its ID already, which can only be an earlier attempt's, made late. The placement
		// becomes that one's, for its fence to find out whose it is and delete it by that: nothing it leaves is untracked.
		if (isKantelError(error, "conflict")) {
			const left = await store.updatePlacement(placement.sandboxId, (latest) => {
				if (!samePlacement(latest, placement) || latest.fenced !== undefined) return undefined;
				return { ...orphanOf(latest, clock.now()), unidentified: true };
			});
			if (left !== undefined) report(fenceConnected(left.hostId));
			return error;
		}
		if (!unanswered(error)) {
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

	/**
	 * Refuses a create or fork whose ID is placed already. One its host has since said it doesn't have (`lost`, by its
	 * hello) may be made again: the compute plane retries a create that went unanswered this way. One still `starting`
	 * from such a create isn't known either way yet; one its host has is there, for a delete to end. A later attempt's
	 * than `attempt` stands whatever became of it: this one was given up on.
	 */
	const refuseTaken = (existing: PlacementRecord | undefined, attempt = 0) => {
		// A copy no longer wanted (`orphan`), or being deleted on its host now, is never placed over: its delete, which
		// names the sandbox alone, would take what is made there.
		if (existing?.orphan === true || existing?.deleter !== undefined) {
			throw taken("A sandbox with that ID is still being deleted on its host; try again later");
		}
		if (existing === undefined) return;
		if ((existing.attempt ?? 0) > attempt) throw taken("The sandbox has been made again since");
		if (existing.state === "lost") return;
		if (existing.state === "starting") {
			throw taken(
				"A sandbox with that ID is being made, or its host hasn't said yet whether it made it; try again once it has",
			);
		}
		throw taken("A sandbox with that ID exists");
	};

	/**
	 * What a create that makes a lost host's sandbox again (`CreateSandboxInput.replacesLost`) owes that host, from its
	 * placement as it is: the fenced copy's removal (`cleanup`, `fenced`) where that host's fence holds it, and owes no
	 * other host anything; what an earlier try of it owes, where that try's host said it doesn't have it (`lost`, never
	 * fenced); nothing where it has no placement (its fence was done, the copy deleted). `conflict` otherwise: a try still
	 * being made, a placement owing another host, or one that isn't this lost host's.
	 */
	const lostCopyOf = (
		existing: PlacementRecord | undefined,
		lostHost: string,
	): PlacementRecord["cleanup"] | undefined => {
		if (existing === undefined) return undefined;
		// A late copy of a deleted sandbox (`orphan`) isn't a lost host's: it is still to be deleted.
		const clear = existing.move === undefined && existing.upgrade === undefined && existing.orphan !== true;
		if (clear && existing.hostId === lostHost && existing.fenced !== undefined && existing.cleanup === undefined) {
			return {
				hostId: lostHost,
				operationId: shortId("lst"),
				tier: existing.tier,
				fenced: true,
				...(existing.admission === undefined ? {} : { admission: existing.admission }),
			};
		}
		const owes = existing.cleanup;
		if (
			clear &&
			existing.hostId !== lostHost &&
			existing.state === "lost" &&
			existing.fenced === undefined &&
			(owes === undefined || (owes.fenced === true && owes.hostId === lostHost))
		) {
			return owes;
		}
		throw new KantelError(
			"conflict",
			existing.state === "starting"
				? "The sandbox is being made again on another host, or its host hasn't said yet whether it made it"
				: "The sandbox's placement isn't the one its lost host's fence holds, or a copy of it on another host is still to be deleted",
		);
	};

	/**
	 * Puts back the placement a create that made a lost host's sandbox again took over (`replacesLost`), once that create
	 * failed: only while the placement is still the one it wrote, so what was fenced stays fenced and its copy's removal
	 * owed. Where there was none, the create's goes.
	 */
	const putBackLost = async (written: PlacementRecord, previous: PlacementRecord | undefined): Promise<void> => {
		const ours = (latest: PlacementRecord) => samePlacement(latest, written) && latest.state === "starting";
		// The fenced copy's removal, done meanwhile (its host back): not owed again.
		const cleaned = (latest: PlacementRecord) => written.cleanup !== undefined && latest.cleanup === undefined;
		// Nothing to put back: there was none, or what was there was that fenced copy, deleted now.
		const gone = (latest: PlacementRecord) =>
			previous === undefined || (cleaned(latest) && previous.hostId === written.cleanup?.hostId);
		const left = await store.updatePlacement(written.sandboxId, (latest) => {
			if (previous === undefined || !ours(latest) || gone(latest)) return undefined;
			if (cleaned(latest)) {
				const { cleanup: _done, ...rest } = previous;
				return { ...rest, updatedAt: clock.now() };
			}
			return { ...previous, updatedAt: clock.now() };
		});
		if (left === undefined) await store.removePlacementIf(written.sandboxId, (latest) => ours(latest) && gone(latest));
	};

	const poolSettings = (settings: PoolPlacement | undefined) => ({
		...(settings?.vcpusPerCpu === undefined ? {} : { vcpusPerCpu: settings.vcpusPerCpu }),
		...(settings?.balanced === true ? { balanced: true } : {}),
	});

	/**
	 * Where a create goes (`place`) among the hosts `input` may use (`hostIds`, of `listed`): its tier and shape checked,
	 * then only hosts that run what it needs (templates, egress policy, sticky disks), and among them the one placement
	 * prefers with room. Refused `exhausted` (a refusal's reason) when none has room, or of the hosts named, none is up.
	 */
	async function placeAmong(
		input: CreateSandboxInput,
		listed: readonly HostRecord[],
	): Promise<{
		readonly tier: SandboxTier;
		readonly shape: Shape | undefined;
		readonly chosen: HostPlacement;
		/** Its template as the host chosen boots it: without its snapshot where an emptier host boots it fresh. */
		readonly template: HostTemplateBoot | undefined;
	}> {
		const tier = input.tier;
		if (tier !== "microvm" && tier !== "isolate") throw new KantelError("invalid", "tier is microvm or isolate");
		const shape = input.shape === undefined ? undefined : shapeIn(input.shape, tier);
		const only = input.hostIds === undefined ? undefined : new Set(input.hostIds);
		// A sandbox's snapshot is on the hosts named: the one it was taken on and those with a copy, or one about to fetch it.
		if (input.from !== undefined && (only === undefined || only.size === 0)) {
			throw new KantelError("invalid", "A sandbox made from a snapshot goes on a host that holds it");
		}
		// The hosts without the template snapshot that may boot it fresh instead.
		const fresh = new Set(
			input.template?.snapshot === undefined || only === undefined
				? []
				: (input.freshHosts ?? []).filter((hostId) => !only.has(hostId)),
		);
		if (input.template !== undefined && tier !== "microvm") {
			throw new KantelError("invalid", "A sandbox made from a template is a microVM");
		}
		// A template snapshot is on the hosts named: the one that built it and those with a copy, any of which restores it.
		if (input.template?.snapshot !== undefined && (only === undefined || only.size === 0)) {
			throw new KantelError("invalid", "A sandbox made from a template snapshot goes on a host that holds it");
		}
		const usable = listed
			.map(sane)
			.filter((host) => only === undefined || only.has(host.id) || fresh.has(host.id))
			// An account's own host takes only that account's sandboxes, whatever the caller named.
			.filter((host) => host.accountId === undefined || host.accountId === input.owner);
		// A template goes only to a host that runs templates; a custom image's only to one that builds them.
		const templating =
			input.template === undefined
				? usable
				: usable.filter(input.template.image === undefined ? runsTemplates : buildsTemplateImages);
		if (templating.length === 0 && usable.length > 0) {
			throw placementError(
				"not_supported",
				"no_host_for_template",
				"No host that could take it runs templates; upgrade kantel-host",
			);
		}
		// Grants and protected variables go only where they are enforced.
		const enforcing = needsEgressPolicy(input.egress) ? templating.filter(enforcesPolicy) : templating;
		if (enforcing.length === 0 && templating.length > 0) {
			throw placementError(
				"not_supported",
				"no_host_enforces_egress",
				"No host that could take it enforces egress grants or protected variables; upgrade kantel-host",
			);
		}
		// Sticky disks go only where they can be attached.
		const sticky = (input.stickyDisks?.length ?? 0) > 0;
		if (sticky && tier !== "microvm") throw new KantelError("invalid", "Sticky disks are a microVM's");
		const stickyHosts = sticky
			? enforcing.filter((host) => host.facts?.features?.includes(HOST_FEATURES.stickyDisks) === true)
			: enforcing;
		if (stickyHosts.length === 0 && enforcing.length > 0) {
			throw placementError(
				"not_supported",
				"no_host_for_type",
				"No host that could take it runs sticky disks; upgrade kantel-host",
			);
		}
		// Host-side Git signing goes only to microVM hosts that support it.
		const wantsGitSigning = input.gitSigning !== undefined && tier === "microvm";
		const hosts = wantsGitSigning ? stickyHosts.filter(supportsGitSigning) : stickyHosts;
		if (hosts.length === 0 && stickyHosts.length > 0) {
			throw placementError(
				"not_supported",
				"no_host_for_type",
				"No host that could take it supports host-side Git signing; upgrade kantel-host",
			);
		}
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
		const request = {
			tier,
			...(input.size === undefined ? {} : { size: input.size }),
			...(shape === undefined ? {} : { shape }),
			...(input.owner === undefined ? {} : { owner: input.owner }),
			...(input.labels === undefined ? {} : { labels: input.labels }),
			// A host holding each disk's head (the version asked for) is preferred.
			...(sticky ? { stickyDisks: input.stickyDisks } : {}),
		};
		let template = input.template;
		let chosen = place(
			request,
			candidates.filter((candidate) => !fresh.has(candidate.host.id)),
		);
		// On a host with the template snapshot, unless that host would be much fuller than the emptiest without it, which
		// boots the template fresh instead. With no room on any host with it, the caller boots it fresh elsewhere.
		let swappedFresh = false;
		if (!isRefusal(chosen) && fresh.size > 0) {
			const instead = place(
				request,
				candidates.filter((candidate) => fresh.has(candidate.host.id)),
			);
			if (!isRefusal(instead) && template !== undefined && bootsFreshInstead(chosen, instead)) {
				const { snapshot: _restore, ...boot } = template;
				template = boot;
				chosen = instead;
				swappedFresh = true;
			}
		}
		if (!isRefusal(chosen) && !swappedFresh && template !== undefined && input.templateSnapshots !== undefined) {
			const hostSnapshot = input.templateSnapshots[chosen.host.id];
			if (hostSnapshot !== undefined) {
				template = { ...template, snapshot: hostSnapshot };
			}
		}
		if (isRefusal(chosen)) {
			// From a snapshot it goes only on the hosts that hold it: those not being up is the reason, not a lack of hosts.
			const pinned = input.from !== undefined || input.template?.snapshot !== undefined;
			const reason = pinned && chosen.code === "no_host" ? "host_unavailable" : chosen.code;
			throw placementError("exhausted", reason, chosen.reason);
		}
		return { tier, shape, chosen, template };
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
				if (replacing !== undefined) return { existing, owed: lostCopyOf(existing, replacing.hostId) };
				refuseTaken(existing, input.attempt);
				return { existing, owed: undefined };
			};
			let over = replaceable(read);
			// Never on the lost host itself.
			const candidates = replacing === undefined ? listed : listed.filter((host) => host.id !== replacing.hostId);
			const sticky = (input.stickyDisks?.length ?? 0) > 0;
			const placed = async () => {
				const { tier, shape, chosen, template } = await placeAmong(input, candidates);
				const now = clock.now();
				const placement: PlacementRecord = {
					sandboxId,
					admission: shortId("adm"),
					hostId: chosen.host.id,
					tier,
					size: chosen.size.name,
					...(input.owner === undefined ? {} : { owner: input.owner }),
					vcpus: chosen.size.vcpus,
					memoryMiB: chosen.size.memoryMiB,
					diskGiB: chosen.size.diskGiB,
					state: "starting",
					createdAt: now,
					updatedAt: now,
					...(input.attempt === undefined ? {} : { attempt: input.attempt }),
					...(template?.snapshot === undefined ? {} : { templateSnapshotId: template.snapshot }),
					...(template?.snapshot !== undefined && input.templateSnapshotImages?.[chosen.host.id] !== undefined
						? { templateImage: input.templateSnapshotImages[chosen.host.id] }
						: {}),
					...(input.template?.snapshot !== undefined && template?.snapshot === undefined
						? { templateBootedFresh: true as const }
						: {}),
					...(over.owed === undefined ? {} : { cleanup: over.owed }),
				};
				// Only while its host still takes sandboxes in its pool, and, under its pool's vCPU cap, still has the vCPUs: a
				// drain or move since the hosts were read refuses it, and so do creates at once that took the last vCPUs.
				const admitted = await admit(placement, input.poolId, chosen.host.name, chosen.maxVcpus, over.existing);
				return { tier, shape, chosen, template, placement, admitted };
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
			const { tier, shape, chosen, template, placement, admitted } = attempt;
			if (over.owed?.fenced === true) fenceSoon(over.owed.hostId);
			const release = reserve(chosen.host.id, chosen.size.memoryMiB, chosen.size.diskGiB);
			const mounts = mountHandoff(chosen.host.facts?.features, input.mounts);
			try {
				const sandbox = await onHost<HostSandbox>(
					chosen.host.id,
					HostMethods.create,
					{
						sandboxId,
						admission: placement.admission,
						tier,
						// A custom shape goes as its numbers (the host names it); a named size by its name.
						size: tier === "isolate" || chosen.custom ? "" : chosen.size.name,
						...(chosen.custom
							? { vcpus: chosen.size.vcpus, memoryMiB: chosen.size.memoryMiB, diskGiB: chosen.size.diskGiB }
							: {}),
						// What an isolate asked for, recorded by a host that knows of it.
						...(tier === "isolate" && shape !== undefined && makesCustomShapes(chosen.host)
							? { memoryMiB: shape.memoryMiB }
							: {}),
						...(input.from === undefined ? {} : { from: input.from }),
						// Its template boots as the size or custom shape placed, restoring its snapshot only if built as that.
						...(template === undefined ? {} : { template }),
						...(input.owner === undefined ? {} : { owner: input.owner }),
						...(input.env === undefined ? {} : { env: input.env }),
						...(input.sshAuthorizedKeys === undefined ? {} : { sshAuthorizedKeys: input.sshAuthorizedKeys }),
						...(input.egress === undefined ? {} : { egress: input.egress }),
						...(input.revision === undefined ? {} : { revision: input.revision }),
						...(input.gitSigning === undefined || tier !== "microvm" ? {} : { gitSigning: input.gitSigning }),
						...(input.signingVersion === undefined || tier !== "microvm"
							? {}
							: { signingVersion: input.signingVersion }),
						...mountsParam(mounts),
						...(sticky ? { stickyDisks: input.stickyDisks } : {}),
					},
					// From a template, as long as a build: a fresh boot pulls its base image and runs its setup. From a sandbox's
					// snapshot, as long as its disk takes to copy.
					{
						...(template !== undefined
							? { timeoutMs: TEMPLATE_BUILD_TIMEOUT_MS }
							: input.from !== undefined
								? { timeoutMs: DISK_COPY_TIMEOUT_MS }
								: {}),
						onAskAgain: () => stillStarting(placement),
					},
					chosen.host,
				);
				const settled = await settleAdmitted(placement, sandbox, chosen.host, replacing !== undefined);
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
					await putBackLost(placement, over.existing);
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
					{ timeoutMs: DISK_COPY_TIMEOUT_MS, onAskAgain: () => stillStarting(placement) },
				);
				const statuses = mounts.status(sandbox);
				return {
					sandbox,
					hostId: source.hostId,
					placement: await settleAdmitted(placement, sandbox, undefined, false),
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
