/**
 * Making sandboxes on hosts: which hosts each may go on, from a snapshot, a template's or none, in what order they are
 * tried, and what became of a create whose answer was lost. It needs the hosts service, calls to a sandbox's host, and
 * how settings and placements are said, and keeps nothing.
 */
import {
	type BackendSettling,
	type CreateOutcome,
	createOutcomeUnknown,
	type Placement,
	type SandboxBackend,
	type SandboxSpec,
	type SnapshotCopies,
} from "@kantel/compute";
import { isKantelError, KantelError, placementError } from "@kantel/contracts";
import { type BackendCalls, mayUse, pause } from "./backend-calls.ts";
import type { BackendPlacements } from "./backend-placements.ts";
import { type BackendSettings, mountsOf } from "./backend-settings.ts";
import { onHostRef, parseRef } from "./backend-snapshots.ts";
import { hostTemplateBoot } from "./backend-templates.ts";
import { kantelErrorFromHost, refusedTaken, unanswered } from "./host-errors.ts";
import type { CreateSandboxInput } from "./placing.ts";
import { HOST_FEATURES, HOST_UNASKED_MS, type HostSandbox, SNAPSHOT_VERSIONS } from "./protocol.ts";
import type { HostsService } from "./service.ts";

/** What a create whose answer was lost is failed with once its host is known not to have it (`settleCreate`). */
export const CREATE_LOST = "Its host's answer to its create was lost, and the host doesn't have it";

/** What a create whose answer was lost is failed with when its host made it and it ended since (`settleCreate`). */
const CREATE_ENDED = "Its host's answer to its create was lost, and the sandbox the host made has ended since";

/**
 * How long a create waits for the host it chose to fetch the snapshot it starts from: its disk's blocks over the pool's
 * mesh, and the root image it is over first where the host lacks it (a host images release, a template's root
 * filesystem from a peer).
 */
export const SNAPSHOT_FETCH_TIMEOUT_MS = 15 * 60_000;
/** How many hosts a create fetches its snapshot on at most, each one that had no room once it had it passed over. */
const SNAPSHOT_FETCH_TRIES = 3;
/** How often a create waiting for a snapshot's fetch reads whether its host has reported it. */
const SNAPSHOT_FETCH_POLL_MS = 1_000;
/** How long a create waits for what an earlier attempt left in its place to be deleted, by whichever gateway is at it. */
const ENDING_WAIT_MS = 30_000;
const ENDING_POLL_MS = 100;

/**
 * Whether a create from a snapshot restored its memory, as its host's timings say (kantel-host's create from a snapshot
 * times a `restore` of its memory, or a `boot` on its disk alone); undefined where they say neither.
 */
function restoredMemory(sandbox: HostSandbox): boolean | undefined {
	const timings = sandbox.timings;
	if (timings?.restore !== undefined) return true;
	if (timings?.boot !== undefined) return false;
	return undefined;
}

/** The ways to place among `hostIds`: all at once (the registry picks the one with most room), then each in turn. */
const inTurn = (hostIds: readonly string[]): (readonly string[])[] =>
	hostIds.length > 1 ? [hostIds, ...hostIds.map((hostId) => [hostId])] : [hostIds];

export interface BackendCreatesOptions {
	readonly hosts: Pick<HostsService, "diskFetch" | "list" | "objectFetch" | "sandboxes">;
	readonly now: () => number;
	readonly warn: (message: string) => void;
	/** How long a create waits for a snapshot's fetch (default `SNAPSHOT_FETCH_TIMEOUT_MS`). */
	readonly snapshotFetchTimeoutMs?: number;
	readonly calls: Pick<BackendCalls, "featuresOf" | "tierOf">;
	readonly settings: Pick<BackendSettings, "egressOf">;
	readonly placements: BackendPlacements;
}

export interface BackendCreates extends Pick<SandboxBackend, "create" | "fork"> {
	readonly settleCreate: BackendSettling["create"];
}

export function createBackendCreates(options: BackendCreatesOptions): BackendCreates {
	const { hosts, now, warn } = options;
	const { featuresOf, tierOf } = options.calls;
	const { egressOf } = options.settings;
	const { placed, reportedRunning } = options.placements;

	/**
	 * Places and makes one sandbox. From a snapshot, on a host that holds it, or one that fetches it first
	 * (`createFromSnapshot`). A template snapshot is on its host and the others with a copy of it (`snapshotHosts`): the
	 * sandbox goes on one of them. It only speeds a create up, so when they have no room (`exhausted`), or would be much
	 * fuller than another eligible host (`bootsFreshInstead`), the template boots fresh on another eligible host instead
	 * (`bootedFresh`).
	 */
	async function createOne(spec: SandboxSpec): Promise<Placement> {
		const from = spec.fromSnapshot === undefined ? undefined : parseRef(spec.fromSnapshot);
		const templateFrom = spec.template?.snapshot === undefined ? undefined : onHostRef(spec.template.snapshot);
		const hostSnapshotIds =
			spec.template?.hostSnapshots === undefined
				? undefined
				: Object.fromEntries(
						Object.entries(spec.template.hostSnapshots).map(([hostId, ref]) => [hostId, onHostRef(ref).snapshotId]),
					);
		// The hosts with a copy of the template's snapshot that restores there (its own host's, else the others'): the
		// registry places it on the one with the most room.
		const withSnapshot =
			templateFrom === undefined
				? []
				: (spec.template?.snapshotHosts ?? [templateFrom.hostId]).filter((hostId) =>
						spec.eligibleHosts.includes(hostId),
					);
		if (from === undefined && withSnapshot.length === 0 && templateFrom !== undefined) {
			mayUse(templateFrom.hostId, spec.eligibleHosts);
		}
		const mounts = mountsOf(spec.mounts);
		// The service sends the mounts the host it chooses can do, and answers each one's status.
		const input = (
			hostIds: readonly string[],
			templateSnapshot: string | undefined,
			freshHosts: readonly string[] = [],
		): CreateSandboxInput => {
			const resolvedSnapshot =
				templateSnapshot !== undefined && hostIds.length === 1 && hostSnapshotIds !== undefined
					? (hostSnapshotIds[hostIds[0] as string] ?? templateSnapshot)
					: templateSnapshot;
			return {
				sandboxId: spec.sandboxId,
				...(spec.attempt === undefined ? {} : { attempt: spec.attempt }),
				tier: spec.type,
				...(spec.type === "microvm" && spec.size !== undefined && spec.shape === undefined ? { size: spec.size } : {}),
				// A shape is placed as one: on a host with that named size (restored from its template snapshot), or as a
				// custom shape; a template's snapshot is restored only where it was built as that shape. A memory snapshot's
				// host makes it as the snapshot's own size wherever the shape is that machine's, whatever name it resolves to.
				...(spec.shape === undefined
					? {}
					: {
							shape: {
								vcpus: spec.shape.vcpus,
								memoryMiB: spec.shape.memoryMb,
								// A microVM's disk, where one was chosen or kept: else its host gives the shape's.
								...(spec.type === "microvm" && spec.shape.diskGb !== undefined ? { diskGiB: spec.shape.diskGb } : {}),
							},
						}),
				owner: spec.accountId,
				env: spec.env,
				hostIds,
				...(freshHosts.length === 0 ? {} : { freshHosts }),
				...(spec.poolId === undefined ? {} : { poolId: spec.poolId }),
				...(from === undefined ? {} : { from: from.snapshotId }),
				...(spec.template === undefined ? {} : { template: hostTemplateBoot(spec.template, resolvedSnapshot) }),
				...(resolvedSnapshot !== undefined && hostSnapshotIds !== undefined
					? {
							templateSnapshots: hostSnapshotIds,
							...(spec.template?.hostSnapshotImages === undefined
								? {}
								: { templateSnapshotImages: spec.template.hostSnapshotImages }),
						}
					: {}),
				...egressOf(spec.egress),
				...(spec.type !== "microvm"
					? {}
					: {
							...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
							...(spec.signingVersion === undefined ? {} : { signingVersion: spec.signingVersion }),
						}),
				...(mounts === undefined ? {} : { mounts }),
				...(spec.stickyDisks === undefined || spec.stickyDisks.length === 0
					? {}
					: { stickyDisks: spec.stickyDisks.map((disk) => ({ ...disk })) }),
				...(spec.replacesLost === undefined
					? {}
					: {
							replacesLost: { hostId: spec.replacesLost.hostId },
							...(spec.egressRevision === undefined ? {} : { revision: spec.egressRevision }),
						}),
			};
		};
		const create = (
			hostIds: readonly string[],
			templateSnapshot: string | undefined,
			freshHosts: readonly string[] = [],
		) => hosts.sandboxes.create(input(hostIds, templateSnapshot, freshHosts));
		if (from !== undefined) return createFromSnapshot(spec, from, (hostIds) => input(hostIds, undefined));
		if (templateFrom !== undefined) {
			const elsewhere = spec.eligibleHosts.filter((hostId) => !withSnapshot.includes(hostId));
			// All the hosts with it at once (the registry picks the one with most room), the others booting it fresh instead
			// should those be much fuller. Then, should the one it picked refuse for want of room itself (another replica's
			// work), each host with it in turn, restoring there: a refused fresh boot still leaves the restores to try.
			const tries = withSnapshot.length > 1 ? withSnapshot.map((hostId) => [hostId]) : [withSnapshot];
			let refused: unknown;
			for (const [index, hostIds] of [withSnapshot, ...tries].entries()) {
				try {
					const { sandbox, hostId, ...known } = await create(
						hostIds,
						templateFrom.snapshotId,
						index === 0 ? elsewhere : [],
					);
					const placement = await placed(spec.sandboxId, sandbox, hostId, known);
					// On a host without the snapshot, or its host couldn't restore it (gone, broken, made for another machine):
					// booted fresh, running the template's setup.
					if (sandbox.source === "boot" || !withSnapshot.includes(hostId)) {
						return { ...placement, bootedFresh: true };
					}
					const restoredSnapshotId = hostSnapshotIds?.[hostId];
					const restoredImage = spec.template?.hostSnapshotImages?.[hostId];
					return restoredSnapshotId !== undefined && restoredSnapshotId !== templateFrom.snapshotId
						? {
								...placement,
								templateSnapshotId: restoredSnapshotId,
								...(restoredImage === undefined ? {} : { templateImage: restoredImage }),
							}
						: placement;
				} catch (error) {
					if (!isKantelError(error, "exhausted")) throw error;
					refused = error;
				}
			}
			if (elsewhere.length === 0) throw refused;
			const { sandbox, hostId, ...known } = await create(elsewhere, undefined);
			return { ...(await placed(spec.sandboxId, sandbox, hostId, known)), bootedFresh: true };
		}
		const { sandbox, hostId, ...known } = await create(spec.eligibleHosts, undefined);
		return placed(spec.sandboxId, sandbox, hostId, known);
	}

	/**
	 * Places and makes a sandbox from a snapshot (docs/design/disk-store.md, "Phase 3 notes"): on a host holding it with
	 * room (`SandboxSpec.snapshotCopies`, else the host its ref names), those whose copy restores its memory first, each
	 * group all at once (the registry picks the one with most room) and then each in turn, should the one it picked refuse
	 * for want of room itself. With none, and the snapshot one that may be fetched, on another eligible host with room
	 * that fetches it first (`fetchSnapshot`), which its startup reports as `fetchMs`. A copy without the snapshot's memory
	 * boots on its disk, which its startup says (`restoredMemory`).
	 */
	async function createFromSnapshot(
		spec: SandboxSpec,
		from: { readonly hostId?: string; readonly snapshotId: string },
		input: (hostIds: readonly string[]) => CreateSandboxInput,
	): Promise<Placement> {
		const copies: SnapshotCopies | undefined =
			spec.snapshotCopies ??
			(from.hostId === undefined
				? undefined
				: { holders: [{ hostId: from.hostId, memory: false }], memory: false, fetch: false });
		if (copies === undefined || (copies.holders.length === 0 && !copies.fetch)) {
			throw placementError("unavailable", "host_unavailable", "No host holds the snapshot's disk now");
		}
		const holders = copies.holders.filter((holder) => spec.eligibleHosts.includes(holder.hostId));
		const restoring = holders.filter((holder) => holder.memory).map((holder) => holder.hostId);
		const diskOnly = holders.filter((holder) => !holder.memory).map((holder) => holder.hostId);
		const made = async (hostIds: readonly string[], fetchMs?: number): Promise<Placement> => {
			const { sandbox, hostId, ...known } = await hosts.sandboxes.create(input(hostIds));
			const placement = await placed(spec.sandboxId, sandbox, hostId, known);
			if (placement.startup === undefined) return placement;
			return {
				...placement,
				startup: {
					...placement.startup,
					...(fetchMs === undefined ? {} : { fetchMs }),
					// Only a snapshot with memory says: as its host's timings say it started (a restore of the memory, or a boot
					// on the disk), else as its copy there was, one with its memory restoring it.
					...(copies.memory ? { restoredMemory: restoredMemory(sandbox) ?? restoring.includes(hostId) } : {}),
				},
			};
		};
		let refused: unknown;
		for (const group of [restoring, diskOnly]) {
			if (group.length === 0) continue;
			for (const hostIds of inTurn(group)) {
				try {
					return await made(hostIds);
				} catch (error) {
					if (!isKantelError(error, "exhausted")) throw error;
					refused = error;
				}
			}
		}
		// Only a saved snapshot's ID alone is fetched: an older ref's host-local ID may name another snapshot elsewhere.
		const fetchers =
			copies.fetch && from.hostId === undefined
				? await fetchersAmong(spec.eligibleHosts, holders, copies.architectures)
				: [];
		if (fetchers.length === 0) {
			if (refused !== undefined) throw refused;
			const named = copies.holders.map((holder) => holder.hostId).join(", ");
			throw placementError(
				"unavailable",
				"host_unavailable",
				copies.holders.length === 1
					? `The host its disk is on (${named}) can't take it now`
					: `None of the hosts its disk is on (${named}) can take it now`,
			);
		}
		// The one the registry would place it on now, which fetches it; placed there once it has it. One whose fetch fails,
		// or that has no room by then (another create took it while it fetched), is passed over for the next, up to
		// `SNAPSHOT_FETCH_TRIES`; the last one's fetch failing fails the create with its host's error.
		const started = now();
		let left = fetchers;
		for (let tries = 1; ; tries++) {
			const hostId = await hosts.sandboxes.choose(input(left));
			left = left.filter((each) => each !== hostId);
			const last = tries >= SNAPSHOT_FETCH_TRIES || left.length === 0;
			const failed = await fetchSnapshot(hostId, from.snapshotId);
			if (failed !== undefined) {
				if (last) {
					throw new KantelError(
						"unavailable",
						`The host ${hostId} couldn't fetch the snapshot's disk (${failed}): try again, or start it on a host that holds it`,
					);
				}
				warn(`hosts: ${hostId} couldn't fetch snapshot ${from.snapshotId} (${failed}); fetching it on another host`);
				continue;
			}
			try {
				return await made([hostId], now() - started);
			} catch (error) {
				if (!isKantelError(error, "exhausted") || last) throw error;
			}
		}
	}

	/**
	 * The hosts among `eligible` that may fetch a snapshot for a create: those that don't hold it (`holders`), fetch
	 * saved snapshots from their peers (`HOST_FEATURES.snapshotSync`), and are of an architecture a holder serves
	 * (`architectures`, where said).
	 */
	async function fetchersAmong(
		eligible: readonly string[],
		holders: readonly { readonly hostId: string }[],
		architectures: SnapshotCopies["architectures"],
	): Promise<string[]> {
		const others = eligible.filter((hostId) => !holders.some((holder) => holder.hostId === hostId));
		if (others.length === 0) return [];
		const fetching = new Set(
			(await hosts.list({ allocations: false }))
				.filter(
					(host) =>
						host.features.includes(HOST_FEATURES.diskSync) &&
						host.features.includes(HOST_FEATURES.snapshotSync) &&
						(architectures === undefined || (host.arch !== undefined && architectures.includes(host.arch))),
				)
				.map((host) => host.id),
		);
		return others.filter((hostId) => fetching.has(hostId));
	}

	/**
	 * Has `hostId` fetch a saved snapshot's disk from the hosts in its pool that hold it (`disk.fetch`, which the host
	 * answers once it has started, asking `disk.locate` where it is), and waits until the host reports holding it
	 * (`HostCapacity.holdings`, each heartbeat), for `SNAPSHOT_FETCH_TIMEOUT_MS` at most. Answers the host's error instead
	 * once a report received after the host answered lists the fetch as `failed` (`HostCapacity.fetches`): one received
	 * before, however late it was kept, is of an earlier fetch, which this one goes on from. A host that doesn't report
	 * its fetches is waited for until the timeout. Its memory follows on its own where the host restores it; a create
	 * before then boots on the disk.
	 */
	async function fetchSnapshot(hostId: string, snapshotId: string): Promise<string | undefined> {
		const version = SNAPSHOT_VERSIONS.disk;
		const answered = await hosts
			.diskFetch(hostId, { kind: "snapshot", objectId: snapshotId, version })
			.catch((error: unknown) => {
				throw kantelErrorFromHost(error);
			});
		const timeout = options.snapshotFetchTimeoutMs ?? SNAPSHOT_FETCH_TIMEOUT_MS;
		const until = now() + timeout;
		for (;;) {
			const state = await hosts.objectFetch(hostId, "snapshot", snapshotId, version);
			if (state.held) return undefined;
			if (state.fetch?.state === "failed" && state.at !== undefined && state.at > answered) {
				return state.fetch.error ?? "its fetch failed";
			}
			if (now() >= until) {
				throw new KantelError(
					"unavailable",
					`The host ${hostId} didn't fetch the snapshot's disk within ${Math.round(timeout / 60_000)} minutes: try again, or start it on a host that holds it`,
				);
			}
			await pause(SNAPSHOT_FETCH_POLL_MS, undefined);
		}
	}

	/**
	 * A create or fork its host was sent and never answered, or whose answer couldn't be recorded, may have been made
	 * there, so it is settled from what the host says (`settleCreate`), never failed on a guess.
	 */
	async function settledLater<T>(make: () => Promise<T>): Promise<T> {
		try {
			return await make();
		} catch (error) {
			throw isKantelError(error) && unanswered(error) ? createOutcomeUnknown(error) : error;
		}
	}

	/**
	 * Frees the place of a sandbox made again as `attempt`: an earlier attempt was given up on before its gateway came
	 * back and placed it, so what it made, or may be making, goes, and what is being deleted there already is waited for.
	 * Whether the place is free.
	 */
	async function endEarlier({ sandboxId, attempt = 0 }: SandboxSpec): Promise<boolean> {
		const until = now() + ENDING_WAIT_MS;
		for (let ended = false; ; ) {
			const placement = await hosts.sandboxes.placement(sandboxId);
			if (placement === undefined) return true;
			if (placement.orphan === true) {
				if (now() >= until) return false;
				await pause(ENDING_POLL_MS, undefined);
				continue;
			}
			const earlier = placement.attempt ?? 0;
			if (ended || placement.fenced !== undefined || earlier >= attempt) return false;
			await hosts.sandboxes.delete(sandboxId, { attempt: earlier });
			ended = true;
		}
	}

	return {
		async create(spec) {
			return settledLater(async () => {
				try {
					return await createOne(spec);
				} catch (error) {
					// Never for one made again after its host was lost, whose tries are all the same attempt.
					if (!refusedTaken(error) || spec.replacesLost !== undefined) throw error;
					if (!(await endEarlier(spec))) throw error;
					return createOne(spec);
				}
			});
		},
		async settleCreate(sandboxId, attempt, { lastAt, gone }): Promise<CreateOutcome> {
			const found = await hosts.sandboxes.placement(sandboxId);
			// Word on this attempt only: its placement, admitted for it, never another attempt's (a previous one, lost or
			// ended). One that names none is a first attempt's, by a gateway from before forks said theirs.
			if (found === undefined || (found.attempt ?? 0) !== attempt) return { state: "unplaced" };
			// Lost with its host (`BackendScheduler.fence`): the loss settles it, never a retry or a fail here.
			if (found.fenced !== undefined) return { state: "pending" };
			const reportedAt = found.updatedAt;
			// Its host hasn't said, or said it had none (`lost`) before its gateway was last at it, which says nothing of what
			// the gateway has asked of the host since: that gateway may be waiting for its answer.
			const unsaid = found.state === "starting" || found.state === "lost";
			const said = found.state === "lost" && reportedAt > lastAt;
			if (unsaid && !said && !gone) return { state: "pending" };
			// As the host has it now, never on its earlier word that it had none. One that can't say what it is making may be
			// at it for a while yet, unless it said hello without it since and ends its calls with their link (no `operations`).
			const over = said && !(await featuresOf(found.hostId)).includes(HOST_FEATURES.operations);
			const answer = await hosts.sandboxes.ask(found, unsaid && !over ? { noneFrom: lastAt + HOST_UNASKED_MS } : {});
			if (answer === "none") return { state: "lost", reason: CREATE_LOST, reportedAt };
			if (answer === "unsure" || answer.sandbox.state === "starting") return { state: "pending" };
			// Of the size its host made, which its admission didn't know.
			const { sandbox, placement } = answer;
			const templateOutcome =
				placement.templateBootedFresh === true ||
				(placement.templateSnapshotId !== undefined && sandbox.source === "boot")
					? { bootedFresh: true as const }
					: placement.templateSnapshotId !== undefined
						? {
								templateSnapshotId: placement.templateSnapshotId,
								...(placement.templateImage === undefined ? {} : { templateImage: placement.templateImage }),
							}
						: {};
			if (sandbox.state !== "running") {
				// Made, and ended since: kept there as the host has it, for a start to boot again.
				const error =
					typeof sandbox.error === "string" && sandbox.error !== "" ? `: ${sandbox.error.slice(0, 1000)}` : "";
				return {
					state: "ended",
					placement: { ...(await placed(sandboxId, sandbox, placement.hostId, { placement })), ...templateOutcome },
					reason: `${CREATE_ENDED} (${String(sandbox.state)}${error}): start it to boot it again`,
					reportedAt,
				};
			}
			const settled = await reportedRunning(sandboxId, sandbox, placement);
			return { state: "running", placement: { ...settled, ...templateOutcome }, reportedAt };
		},
		async fork(source, targets: readonly SandboxSpec[]): Promise<Placement[]> {
			const out: Placement[] = [];
			if (source.snapshot !== undefined) {
				for (const target of targets) {
					out.push(await settledLater(() => createOne({ ...target, fromSnapshot: source.snapshot })));
				}
				return out;
			}
			// A live fork pauses the source for its snapshot only; forks stay on the source's host.
			const { hostId: sourceHost, tier: sourceTier } = await tierOf(source.sandboxId);
			for (const target of targets) mayUse(sourceHost, target.eligibleHosts);
			for (const target of targets) {
				const mounts = mountsOf(target.mounts);
				const microvmFork = sourceTier === "microvm" && target.type === "microvm";
				const revised = target.egressRevision === undefined ? {} : { revision: target.egressRevision };
				const fork = async () => {
					const { sandbox, hostId, ...known } = await hosts.sandboxes.fork(source.sandboxId, {
						newId: target.sandboxId,
						// Its source may be stopped by the time its host is asked, and have only an older snapshot there.
						live: true,
						...(target.attempt === undefined ? {} : { attempt: target.attempt }),
						// None is said too, as an egress with no rules (the host's default): with no `egress` at all, a host from
						// before a fork's revision said so gives it its source's, which may hold rules removed since.
						egress: egressOf(target.egress).egress ?? revised,
						...revised,
						...(!microvmFork
							? {}
							: {
									...(target.gitSigning === undefined ? {} : { gitSigning: { ...target.gitSigning } }),
									...(target.clearGitSigning === true ? { clearGitSigning: true } : {}),
									...(target.signingVersion === undefined ? {} : { signingVersion: target.signingVersion }),
								}),
						// Its own placeholders, not its source's: the host gives the guest this environment.
						env: target.env,
						...(mounts === undefined ? {} : { mounts }),
						// Admitted on its source's host only while that host is in the fork's pool.
						...(target.poolId === undefined ? {} : { poolId: target.poolId }),
					});
					return placed(target.sandboxId, sandbox, hostId, known);
				};
				out.push(await settledLater(fork));
			}
			return out;
		},
	};
}
