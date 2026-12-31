/**
 * Boots: a sandbox in `starting` booted by its backend and published as it runs (or in `error`, saying why), and what
 * a start or recovery boots it from and where. The calls that move it to `starting` are `starts.ts`'s, and the creates',
 * moves', upgrades' and recreations'. A boot whose gateway has gone quiet is settled here from what its host has.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError, placementError } from "@kantel/contracts";
import type { Principal } from "./auth.ts";
import {
	type BootOptions,
	isBootDroppedMemory,
	isCreateOutcomeUnknown,
	isStartOutcomeUnknown,
	type Placement,
	type SandboxBackend,
	type SandboxSpec,
	type SandboxTemplateBoot,
} from "./backend.ts";
import { placedBase } from "./base-status.ts";
import type { SandboxClaims } from "./claims.ts";
import type { Commands } from "./commands.ts";
import type { Egress } from "./egress.ts";
import { UNENFORCED, UNSUPPORTED_SIGNING } from "./egress-enforcement.ts";
import { environmentIdsOf } from "./environment-resolution.ts";
import type { EnvironmentSetup, Provisioning } from "./environment-setup.ts";
import type { Events, Said } from "./events.ts";
import type { Failures } from "./failures.ts";
import { HOST_REVOKED_REASON } from "./host-admin.ts";
import type { HostRegistry } from "./host-registry.ts";
import { laterMountsAt, mountsAfter } from "./mount-statuses.ts";
import { pooled } from "./pools.ts";
import { neverPlaced, type SandboxRecords } from "./sandbox-records.ts";
import type { SnapshotBytes } from "./snapshot-bytes.ts";
import { hostRef, refHost } from "./snapshot-refs.ts";
import type { Snapshots } from "./snapshots.ts";
import type { StickyDisks } from "./sticky-disks.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";
import { templateBootImage } from "./templates.ts";
import type { GatewayWork } from "./work.ts";

/** A sandbox whose making from another failed, with nothing left to make it from. */
export const NEVER_MADE =
	"This sandbox was never made from its source, and there's no snapshot left to make it from; fork or create it again";

/**
 * Why a sandbox whose guest agent stopped answering is in `error`: the host's words (how long, whether it is out of
 * memory), and what to do, which a host's reason may already say.
 */
export function unresponsiveReason(reported: string | undefined): string {
	const said = reported?.trim().replace(/\.$/, "") ?? "";
	const why = said === "" ? "Its guest agent stopped answering" : said;
	return /\brecover\b/i.test(why) ? why : `${why}. Recover it: a restart that keeps its disk`;
}

/** How many times a boot sends egress changed while it started (or tries again), before it is stopped instead. */
export const BOOT_RECONCILE_ROUNDS = 5;

/**
 * Template snapshot and image provenance as a placement outcome reports it (both live creates and lost-create
 * settlements, running or ended): a fresh boot clears the snapshot and uses the resolved base; a secondary runtime's
 * snapshot updates both `template.snapshotId` and (for base-image templates) `image`.
 */
export const placedTemplate = (
	sandbox: StoredSandbox,
	placement: Placement,
): Partial<Pick<StoredSandbox, "template" | "image">> => {
	if (placement.bootedFresh === true) {
		return {
			...(sandbox.template === undefined
				? {}
				: {
						template: (() => {
							const { snapshotId: _none, ...rest } = sandbox.template;
							return { ...rest, start: "boot" as const };
						})(),
					}),
			...(sandbox.templateBoot === undefined ? {} : { image: templateBootImage(sandbox.templateBoot) }),
		};
	}
	if (placement.templateSnapshotId !== undefined && sandbox.template !== undefined) {
		return {
			template: { ...sandbox.template, snapshotId: placement.templateSnapshotId, start: "snapshot" as const },
			...(placement.templateImage !== undefined && sandbox.templateBoot?.rootfsKey === undefined
				? { image: placement.templateImage }
				: {}),
		};
	}
	return {};
};

/** A boot's sizing from the record as it moved: its named size and, where it has one, its shape. */
export const sizingOf = (sandbox: StoredSandbox): Pick<BootOptions, "size" | "shape"> => ({
	...(sandbox.size === undefined ? {} : { size: sandbox.size }),
	...(sandbox.shape === undefined ? {} : { shape: sandbox.shape }),
});

/** What the commands a paused sandbox's memory kept running say once a boot of it failed and lost that memory. */
const FAILED_BOOT_LOST_MEMORY =
	"kantel: killed: the sandbox failed to start, and its host let go of the memory it was paused with, and its processes with it\n";

/** What they say once a start of it, never seen through, lost that memory. */
const START_LOST_MEMORY =
	"kantel: killed: the sandbox's start was never seen through, and its host let go of the memory it was paused with, and its processes with it\n";

/**
 * How long a create with no lease (one a gateway from before creates kept them may be at) is left before it counts as
 * quiet, beyond what one with a lease is: as long as that gateway may wait for a host to fetch its snapshot, with
 * nothing placed yet to show for it.
 */
const UNLEASED_CREATE_MS = 15 * 60_000;

/** Whether a boot is all that is under way on a sandbox: `starting`, with no move, upgrade or stop of its own. */
const booting = (sandbox: StoredSandbox): boolean =>
	sandbox.state === "starting" &&
	sandbox.moving === undefined &&
	sandbox.upgrading === undefined &&
	sandbox.stopFor === undefined;

/**
 * A create (or fork) the sweep may settle: one never placed (`neverPlaced`), so a backend's word on its create is the
 * only word there is to wait for.
 */
export const unsettledCreate = (sandbox: StoredSandbox): boolean => booting(sandbox) && neverPlaced(sandbox);

/** An ordinary boot the sweep may settle (a start, resume, recovery or restart on the latest base): one placed before. */
const unsettledStart = (sandbox: StoredSandbox): boolean => booting(sandbox) && !neverPlaced(sandbox);

type Transitioned = Awaited<ReturnType<SandboxRecords["transition"]>>;

export interface BootsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing" | "track">;
	readonly records: Pick<SandboxRecords, "droppedMemory" | "patchSandbox" | "transition" | "withState">;
	readonly claims: Pick<SandboxClaims, "takeOver">;
	readonly hosts: Pick<HostRegistry, "ensureHosts" | "mayShare" | "poolOfSandbox" | "refusesNewVms" | "requireHosts">;
	readonly commands: Pick<Commands, "killDroppedOf" | "sendPendingKills">;
	readonly egress: Pick<
		Egress,
		| "deliverEgress"
		| "deliverSigning"
		| "enforceStop"
		| "environmentsOf"
		| "hasPendingSigning"
		| "pushEgress"
		| "pushSigning"
		| "unenforceable"
	>;
	readonly environmentSetup: Pick<EnvironmentSetup, "provision">;
	readonly snapshots: Pick<Snapshots, "readyRef">;
	readonly snapshotBytes: Pick<SnapshotBytes, "snapshotCopiesOf">;
	readonly stickyDisks: Pick<StickyDisks, "noteStickyRuns" | "stickyAfter" | "stickySpecOf">;
	readonly failures: Failures;
	readonly saying: Events["saying"];
}

/** What a machine was sent of its sandbox's egress and Git signing: their revision, version and state as sent. */
export interface SentConfig {
	readonly egressRevision: number | undefined;
	readonly signingVersion?: number;
	readonly signingState?: string;
}

/** How a boot's sandbox is published once it runs. */
export interface BootPublishing {
	/** What `run` sent, read before it. */
	readonly sent: SentConfig;
	/** The record as this gateway last wrote it, where it did: its publishing may skip reading it (`transition`). */
	readonly written?: StoredSandbox;
	/** What else changes as it is published (an upgrade's microVM: its type, size and image). */
	readonly publishing?: (sandbox: StoredSandbox) => Partial<StoredSandbox>;
	/** Only while this holds is it published or its egress sent (a settlement's claim, `settleLostCreate`). */
	readonly still?: (sandbox: StoredSandbox) => boolean;
	/** What its publishing says after `sandbox.running`. */
	readonly says?: () => readonly Said[];
}

export interface Boots {
	/**
	 * Boots a sandbox with `run`: `began` is the record as it was moved to (or read in) `starting` for this boot. Answers
	 * it running; undefined where it isn't, whatever became of it.
	 */
	boot(began: StoredSandbox, run: () => Promise<Placement>, how: BootPublishing): Promise<StoredSandbox | undefined>;
	/**
	 * `boot`, with the environments' set-up a start or recovery may do once it runs. `began` is the record as this gateway
	 * last wrote it.
	 */
	bootProvisioned(
		began: StoredSandbox,
		run: () => Promise<Placement>,
		provisioning: Provisioning | undefined,
		sent: SentConfig,
	): Promise<StoredSandbox | undefined>;
	/** Boots one its backend has with `booted`, or makes one that was never placed as its create would have. */
	bootAgain(
		sandbox: StoredSandbox,
		boot: BootOptions,
		booted: (boot: BootOptions) => Promise<Placement>,
	): Promise<Placement>;
	/** The hosts a start or recovery may boot it on. */
	hostsToBoot(principal: Principal, sandbox: StoredSandbox): Promise<string[]>;
	/** The snapshot a start or recovery makes it from, if any. */
	latestRef(sandbox: StoredSandbox): Promise<string | undefined>;
	/** The lease an ordinary boot's move to `starting` writes. */
	bootLease(latest: StoredSandbox): Pick<StoredSandbox, "booting">;
	/** Gives a boot with no lease (begun before they were kept) one, said at `at`. */
	leaseStart(sandbox: StoredSandbox, at: number): Promise<StoredSandbox | undefined>;
	/** Settles a boot whose gateway has gone quiet, from what its host has. */
	settleStuckStart(sandbox: StoredSandbox): Promise<void>;
}

export function createBoots(options: BootsOptions): Boots {
	const { store, backend, now, claims, saying } = options;
	const { keepGoing, track } = options.work;
	const { droppedMemory, patchSandbox, transition, withState } = options.records;
	const { ensureHosts, mayShare, poolOfSandbox, refusesNewVms, requireHosts } = options.hosts;
	const { killDroppedOf, sendPendingKills } = options.commands;
	const { fail } = options.failures;
	const {
		deliverEgress,
		deliverSigning,
		enforceStop,
		environmentsOf,
		hasPendingSigning,
		pushEgress,
		pushSigning,
		unenforceable,
	} = options.egress;
	const { provision } = options.environmentSetup;
	const { readyRef } = options.snapshots;
	const { snapshotCopiesOf } = options.snapshotBytes;
	const { noteStickyRuns, stickyAfter, stickySpecOf } = options.stickyDisks;

	/**
	 * The snapshot a start or recovery makes the sandbox from: its newest, or, when it was never placed (its create or
	 * fork failed), the one it was to be made from (none for a plain create: its image, as its create had). A sandbox
	 * made from another that has no such snapshot (a running sandbox's fork) can't be made again here, so it is refused
	 * rather than started empty under its source's name; the same keeps an account's own host's snapshot with the host
	 * (routed there, or refused while it is unreachable).
	 */
	async function latestRef(sandbox: StoredSandbox): Promise<string | undefined> {
		if (sandbox.latestSnapshotId !== undefined) {
			const latest = await store.snapshots.get(sandbox.latestSnapshotId);
			return latest === undefined ? undefined : hostRef(latest);
		}
		if (!neverPlaced(sandbox) || sandbox.source === undefined) return undefined;
		const from = sandbox.source.snapshotId;
		const source = from === undefined ? undefined : await store.snapshots.get(from);
		if (source === undefined) throw new KantelError("conflict", NEVER_MADE);
		return readyRef(source);
	}

	/**
	 * The hosts a start or recovery may boot the sandbox on: as for its create when it was never placed and isn't made
	 * from a snapshot (the account's own hosts first, online ones only), else any qualifying host, so a backend that
	 * holds its disk or snapshot finds its own host among them.
	 */
	async function hostsToBoot(principal: Principal, sandbox: StoredSandbox): Promise<string[]> {
		const affine = !neverPlaced(sandbox) || sandbox.source !== undefined;
		return requireHosts(await ensureHosts(), {
			accountId: sandbox.accountId,
			type: sandbox.type,
			labels: sandbox.hostLabels,
			affine,
			shared: await mayShare(principal),
			pin: sandbox.hostPin,
			// Placed afresh, in its pool again.
			pool: affine ? undefined : await poolOfSandbox(sandbox),
		});
	}

	/**
	 * Boots a sandbox for a start or recovery with `boot`: `booted` where a backend has it, or, when it was never placed
	 * (`neverPlaced`), made as its create would make it (from its source's snapshot, `latestRef`, or its image, or its
	 * template's base and setup as its create resolved them, booted fresh, at its own size and shape), placed as a create
	 * is, since no backend has it to start. `sandbox` is the record as the boot moved it (a restart's new size and shape
	 * included), and `boot` its sizing.
	 */
	async function bootAgain(
		sandbox: StoredSandbox,
		boot: BootOptions,
		booted: (boot: BootOptions) => Promise<Placement>,
	): Promise<Placement> {
		if (!neverPlaced(sandbox)) return booted(boot);
		const stored = sandbox.source === undefined ? sandbox.templateBoot : undefined;
		let template:
			| Omit<SandboxTemplateBoot, "snapshot" | "snapshotHosts" | "hostSnapshots" | "hostSnapshotImages">
			| undefined;
		let eligibleHosts = boot.eligibleHosts;
		if (stored !== undefined) {
			const { holders, ...fresh } = stored;
			template = fresh;
			// A custom image boots only where it was built: on its holders the sandbox may still use.
			if (holders !== undefined) {
				eligibleHosts = holders.filter((hostId) => boot.eligibleHosts.includes(hostId));
				if (eligibleHosts.length === 0) {
					throw placementError(
						"unavailable",
						"host_unavailable",
						"No host this sandbox may use holds its template's image now; make a new sandbox from the template once it's built",
					);
				}
			}
		}
		// From a saved snapshot named by its ID alone: on its holders in its pool, or a host that fetches it, as its create.
		const source =
			sandbox.source?.snapshotId === undefined || boot.fromSnapshot === undefined
				? undefined
				: await store.snapshots.get(sandbox.source.snapshotId);
		let fromCopies: Pick<SandboxSpec, "fromSnapshot" | "snapshotCopies"> = {};
		// Either kind of ref: an older one names its host and is never fetched, but goes on a copy held under it too.
		if (source?.ref !== undefined && (refHost(source.ref) !== undefined || source.hostId !== undefined)) {
			const known = await ensureHosts();
			const poolId = sandbox.poolId ?? source.poolId;
			const copies = await snapshotCopiesOf(source, known, poolId);
			fromCopies = { fromSnapshot: source.ref, snapshotCopies: copies };
			// On a host that would fetch it, it is a new VM there.
			if (sandbox.type === "microvm") {
				const refusing = new Set(known.filter(refusesNewVms).map((host) => host.id));
				for (const holder of copies.holders) refusing.delete(holder.hostId);
				eligibleHosts = eligibleHosts.filter((hostId) => !refusing.has(hostId));
			}
			if (poolId !== undefined) {
				const inPool = new Set(known.filter((host) => host.poolId === poolId).map((host) => host.id));
				eligibleHosts = eligibleHosts.filter((hostId) => inPool.has(hostId));
			}
		}
		const placement = await backend.create({
			...boot,
			...fromCopies,
			// This attempt, as the boot moved it to starting.
			attempt: sandbox.lifecycle ?? 0,
			eligibleHosts,
			// Placed afresh (from its source's snapshot too): in its pool, kept to it as the host admits it.
			...pooled(sandbox.poolId),
			sandboxId: sandbox.id,
			accountId: sandbox.accountId,
			type: sandbox.type,
			subdomain: sandbox.subdomain,
			...(boot.shape === undefined ? {} : { shape: boot.shape }),
			...(sandbox.image === undefined ? {} : { image: sandbox.image }),
			...(template === undefined ? {} : { template: { ...template } }),
			...(await stickySpecOf(sandbox)),
		});
		// Made again from its template's base, its setup run: no longer the snapshot its create was to start from.
		return template === undefined || sandbox.template?.start !== "snapshot"
			? placement
			: { ...placement, bootedFresh: true };
	}

	/**
	 * An ordinary boot's lease (`StoredSandbox.booting`), written with its move to `starting` from `latest`: said now, and,
	 * from paused, what it was paused as, for its settling to put back. Kept from that move on (`claims.keep`), through the
	 * boot's preparation, queueing and publishing, so the sweep, on any gateway, never settles a boot this gateway is still
	 * at. Once it ends with the sandbox still `starting` (its preparation or publish failed, its host's answer was lost),
	 * the lease goes quiet, and the sweep settles it from what its host has (`settleStuckStart`).
	 */
	const bootLease = (latest: StoredSandbox): Pick<StoredSandbox, "booting"> => ({
		booting: {
			heartbeatAt: now(),
			...(latest.state === "paused"
				? {
						paused: {
							...(latest.stoppedAt === undefined ? {} : { stoppedAt: latest.stoppedAt }),
							...(latest.pausedSnapshotId === undefined ? {} : { pausedSnapshotId: latest.pausedSnapshotId }),
							...(latest.size === undefined ? {} : { size: latest.size }),
							...(latest.shape === undefined ? {} : { shape: latest.shape }),
							...(latest.mounts === undefined ? {} : { mounts: latest.mounts }),
							...(latest.mountsAt === undefined ? {} : { mountsAt: latest.mountsAt }),
						},
					}
				: {}),
		},
	});

	/** `boot`, then, once it runs, the provisioning its create would have done (`provisionedAgain`). */
	async function bootProvisioned(
		began: StoredSandbox,
		run: () => Promise<Placement>,
		provisioning: Provisioning | undefined,
		sent: SentConfig,
	): Promise<StoredSandbox | undefined> {
		const booted = await boot(began, run, { sent, written: began });
		if (booted?.state === "running" && provisioning !== undefined)
			await provision(booted.id, provisioning.environments).catch(() => undefined);
		return booted;
	}

	/** Whether a booted machine that has `has` has its sandbox's egress as it is now. */
	const hasEgress = (sandbox: StoredSandbox, has: SentConfig) =>
		backend.updateEgress === undefined || sandbox.egressRevision === has.egressRevision;

	/** Whether it has its Git signing. `sandbox` as it is published: an upgrade's is the microVM it becomes. */
	const hasSigning = (sandbox: StoredSandbox, has: SentConfig) =>
		backend.updateSigning === undefined ||
		sandbox.type !== "microvm" ||
		sandbox.signingFloor === undefined ||
		(has.signingVersion ?? Number.NEGATIVE_INFINITY) >= sandbox.signingFloor;

	/**
	 * Sends a booted machine what its egress or Git signing is made of that changed while it started (a grant, its
	 * environment, the proxy settings, a signing key), where its publishing lost to it: a change skips a starting sandbox,
	 * so it is sent now, before it is running, and again for each change made while that was sent, `publish` tried again
	 * after each. `first` is the first try's outcome, and `machine.has` is kept as what the machine has. Answers the last
	 * try's. One whose egress or signing can't be got there (its host can't enforce or sign, or it fails or keeps changing
	 * for every round) never runs: it is stopped, as `enforceStop` does, never given up on, and answered undefined.
	 */
	async function sendChangesUntilPublished(
		first: Transitioned,
		publish: () => Promise<Transitioned>,
		machine: {
			readonly placement: Placement;
			has: SentConfig;
			readonly published: (sandbox: StoredSandbox) => StoredSandbox;
			readonly fence: (sandbox: StoredSandbox) => boolean;
		},
	): Promise<Transitioned | undefined> {
		const { placement, published, fence } = machine;
		let result = first;
		for (let round = 0; "lost" in result && result.lost.state === "starting" && fence(result.lost); round++) {
			const lost = result.lost;
			const stop = (reason: string) => enforceStop(lost.id, reason, false, lost, placement, published, fence);
			if (round >= BOOT_RECONCILE_ROUNDS) {
				const reason = hasSigning(published(lost), machine.has)
					? "Its egress couldn't be applied to it while it started"
					: "Its Git signing configuration couldn't be applied to it while it started";
				if (await stop(reason)) return undefined;
				result = await publish();
				continue;
			}
			let sendingSigning = false;
			try {
				if (!hasEgress(lost, machine.has)) {
					await deliverEgress(lost);
					machine.has = { ...machine.has, egressRevision: lost.egressRevision };
				}
				if (!hasSigning(published(lost), machine.has)) {
					sendingSigning = true;
					const signing = await deliverSigning(published(lost));
					if (signing !== undefined) {
						machine.has = { ...machine.has, signingVersion: signing.version, signingState: signing.state };
					}
				}
			} catch (error) {
				// Refused for the egress or signing it has still: stopped. One changed since is sent next round.
				if (unenforceable(error) && (await stop(sendingSigning ? UNSUPPORTED_SIGNING : UNENFORCED))) return undefined;
				// A call that didn't get through: tried again, a moment on.
				await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** round));
			}
			result = await publish();
		}
		return result;
	}

	/**
	 * Boots a sandbox in `starting` with `run`, and records `running`, or `error` when it fails; either only while it is
	 * still `starting` in the lifecycle `began` has, so a delete that landed meanwhile (on any gateway) is kept, and one
	 * given up on and started again since is that start's alone, whatever this one comes to.
	 */
	async function boot(
		began: StoredSandbox,
		run: () => Promise<Placement>,
		{ sent, written, publishing, still = () => true, says = () => [] }: BootPublishing,
	): Promise<StoredSandbox | undefined> {
		const sandboxId = began.id;
		const lifecycle = began.lifecycle ?? 0;
		const ours = (sandbox: StoredSandbox) => (sandbox.lifecycle ?? 0) === lifecycle;
		const fence = (sandbox: StoredSandbox) => ours(sandbox) && still(sandbox);
		let placement: Placement;
		const calledAt = now();
		try {
			placement = await run();
		} catch (error) {
			// Its host was sent it and didn't answer (its connection dropped): it may have made it, so it stays starting
			// until the sweep settles it from what the host reports (`settleLostCreate`), never failed on a guess.
			if (isCreateOutcomeUnknown(error)) return undefined;
			// An ordinary boot (one with a lease, `booting`) its host was sent and never answered: it may have booted, or let
			// go of the memory it was paused with, so it stays starting until the sweep settles it from what its host has
			// (`settleStuckStart`), never failed on a guess. One with no lease (a move's start again) fails, as ever.
			if (isStartOutcomeUnknown(error)) {
				return fail(sandboxId, error, "starting", (current) => ours(current) && current.booting === undefined);
			}
			// Failed after its backend let go of the memory it was paused with: the drop is recorded with its `error`, as its
			// publishing would have, and the commands that ran in that memory killed, saying why. A resume had none pending,
			// nor has a retry from `error` of a start that failed before the drop: the backend's word is that the memory went.
			if (isBootDroppedMemory(error)) {
				const failed = await fail(sandboxId, error, "starting", ours, (sandbox) =>
					droppedMemory(sandbox, sandbox.memoryDropping ?? FAILED_BOOT_LOST_MEMORY),
				);
				if (failed !== undefined) await killDroppedOf(failed).catch(() => undefined);
				return failed;
			}
			return fail(sandboxId, error, "starting", ours);
		}
		// Its machine's phases, from this start: none where its backend didn't say, not a previous start's.
		const startup: computeSchema.SandboxStartup | undefined =
			placement.startup === undefined
				? undefined
				: { ...placement.startup, totalMs: Math.max(placement.startup.hostMs, now() - calledAt) };
		// What its publishing changes goes with every outcome once its machine exists: running, stopped for its egress, or
		// `error` with its host revoked. An upgrade's isolate is gone by then, so none of them may say it is one.
		// A drop of its memory pending (`memoryDropping`): its machine booted fresh, so that memory is gone, written as it
		// is published (`memoryDropped`), whatever the outcome.
		const published = (stored: StoredSandbox): StoredSandbox => {
			const dropped =
				stored.memoryDropping === undefined
					? stored
					: { ...stored, ...droppedMemory(stored, stored.memoryDropping), memoryDropping: undefined };
			return publishing === undefined ? dropped : { ...dropped, ...publishing(dropped) };
		};
		// `has`: what its machine has, what the boot sent or what was sent since.
		const machine = { placement, has: sent, published, fence };
		const toRunning = (stored: StoredSandbox) => {
			const sandbox = published(stored);
			const {
				egressRevision: applied,
				signingVersion: signingApplied,
				signingState: signingAppliedState,
			} = machine.has;
			return withState(sandbox, "running", {
				hostId: placement.hostId,
				// The pool its host was in as its backend admitted it there, where it says: the one it was kept to, or for one
				// from before pools, the one it landed in.
				...pooled(placement.poolId),
				// This run's machine, which fences a late report of an earlier one's exit (`reportExit`); none where not said.
				machineAt: placement.machineAt,
				resources: placement.resources ?? sandbox.resources,
				// A microVM's shape is what its machine runs as, where its backend says: a host that can't resize a stopped or
				// live-forked machine keeps the one it had, and its next restart, fork or revival reads that, not a size it asked for.
				...(sandbox.type === "microvm" && placement.resources !== undefined
					? {
							shape: {
								vcpus: placement.resources.vcpus,
								memoryMb: placement.resources.memoryMb,
								// Its disk too, so a fork or a start from its snapshot asks for the disk it has.
								...(placement.resources.diskGb > 0 ? { diskGb: placement.resources.diskGb } : {}),
							},
						}
					: {}),
				...placedTemplate(sandbox, placement),
				capabilities: placement.capabilities,
				// A fresh boot's agent answers; a machine that ran before this answer (a settled create) is as its host said.
				...(placement.reportedHealth?.unresponsive === true
					? { health: "unresponsive" as const, reason: unresponsiveReason(placement.reportedHealth.reason) }
					: { health: "ok" as const }),
				...(placement.reportedHealth?.healthAt === undefined ? {} : { healthAt: placement.reportedHealth.healthAt }),
				startup,
				// What its root file system is now (a rebase moves it on); a backend that doesn't say leaves what it was.
				...placedBase(placement),
				...(placement.stickyDisks === undefined
					? {}
					: { stickyDisks: stickyAfter(sandbox.stickyDisks ?? [], placement.stickyDisks) }),
				...(sandbox.mounts === undefined
					? {}
					: {
							mounts: mountsAfter(sandbox.mounts, placement.mounts, {
								stored: sandbox.mountsAt,
								reported: placement.mountsAt,
							}),
							mountsAt: laterMountsAt(sandbox.mountsAt, placement.mountsAt),
						}),
				...(applied === undefined || (sandbox.egressApplied ?? Number.NEGATIVE_INFINITY) >= applied
					? {}
					: { egressApplied: applied }),
				...(signingApplied === undefined && signingAppliedState === undefined
					? {}
					: signingApplied !== undefined && (sandbox.signingApplied ?? Number.NEGATIVE_INFINITY) > signingApplied
						? {}
						: {
								...(signingApplied === undefined ? {} : { signingApplied }),
								...(signingAppliedState === undefined
									? {}
									: { signingAppliedState: signingAppliedState === "" ? undefined : signingAppliedState }),
							}),
			});
		};
		// Running only if its egress and signing are what its backend has (what the boot sent, at first), on every move to
		// running: the usual case, in one write.
		const upToDate = (sandbox: StoredSandbox) =>
			hasEgress(sandbox, machine.has) && hasSigning(published(sandbox), machine.has);
		// Its host revoked while it booted, by a scan that found it placed there (`strandOn`): its own move from `starting`
		// is its outcome, `error`, whenever it comes (now, or after its egress is reconciled), and its egress isn't waited
		// for. A host another attempt was placed on, or this one before it moved, isn't its host and doesn't count.
		const revokedUnder = (sandbox: StoredSandbox) => sandbox.strandedOn?.includes(placement.hostId) === true;
		const outcome = (sandbox: StoredSandbox) =>
			revokedUnder(sandbox)
				? withState(published(sandbox), "error", {
						reason: HOST_REVOKED_REASON,
						ports: [],
						// A move's record names the host it left until now. One never placed stays so, for a start to make it again.
						...(sandbox.hostId === undefined ? {} : { hostId: placement.hostId }),
					})
				: toRunning(sandbox);
		const ready = (sandbox: StoredSandbox) => fence(sandbox) && (revokedUnder(sandbox) || upToDate(sandbox));
		const said = saying((next) =>
			next.state === "error"
				? [{ type: "sandbox.error", data: { previousState: "starting", reason: HOST_REVOKED_REASON } }]
				: [
						{
							type: "sandbox.running",
							data: { previousState: "starting", ...(startup === undefined ? {} : { startup }) },
						},
						// Running with an agent its host said doesn't answer (a settled create): said as `reportHealth` says it.
						...(next.health === "unresponsive"
							? [{ type: "sandbox.degraded" as const, data: { reason: next.reason } }]
							: []),
						...says(),
					],
		);
		const publish = (expected?: StoredSandbox) => transition(sandboxId, "starting", outcome, ready, said, expected);
		// Its record deleted, or being deleted, while it booted (a delete, or its account's deletion, whose destroy may have
		// come before this machine existed): what booted is destroyed, so no machine outlives its record.
		const orphaned = async () => {
			await backend.destroy(sandboxId).catch(() => undefined);
			return undefined;
		};
		let result: Transitioned | undefined;
		try {
			result = await sendChangesUntilPublished(await publish(written), publish, machine);
		} catch (error) {
			if (error instanceof KantelError && error.code === "not_found") return orphaned();
			throw error;
		}
		if (result === undefined) return undefined;
		// Deleted, or being deleted (whose destroy, on another replica, may have come before this machine existed): either
		// way the machine goes. Destroying is idempotent, so one the delete destroys too is no harm.
		if ("lost" in result) {
			const { state } = result.lost;
			if (state === "deleted" || state === "deleting") return orphaned();
			// A create given up on meanwhile as never made (`settleLostCreate`): the machine it made goes, which would refuse
			// the one a start makes, and which that start, if there has been one, may be making now. So too for one made again
			// after its host was lost, given up on as lost there still: had this machine been taken on, it would be on another.
			const unadopted =
				state === "lost"
					? began.recreating !== undefined && result.lost.hostId === began.recreating.hostId
					: (state === "error" || state === "starting") && neverPlaced(result.lost);
			if (!ours(result.lost) && unadopted) {
				await backend.destroy(sandboxId, { attempt: lifecycle }).catch(() => undefined);
				return undefined;
			}
		}
		if (!("moved" in result)) return undefined;
		const { moved: next, was } = result;
		if (next.state === "error") return undefined;
		// Changed again while that was sent (or committed to an environment before `signingFloor` was written): now it
		// runs, an ordinary update.
		if (next.egressRevision !== machine.has.egressRevision) pushEgress([next]);
		if (
			next.type === "microvm" &&
			(next.signingFloor !== undefined ||
				next.signingAppliedState !== undefined ||
				environmentIdsOf(next).length > 0) &&
			hasPendingSigning(next, await environmentsOf(next))
		) {
			pushSigning([next]);
		}
		// Its memory let go as it was published (a drop pending, or as a move's publishing says): the commands it ran
		// killed, saying why (and by any later read or sweep, if not now).
		if ((next.memoryDropped?.generation ?? 0) > (was.memoryDropped?.generation ?? 0)) {
			await killDroppedOf(next).catch(() => undefined);
		}
		// Its host uses its sticky disks: sent their new heads from now on.
		if (next.stickyDisks !== undefined && next.stickyDisks.length > 0) keepGoing(noteStickyRuns(next), "sticky-runs");
		return next;
	}

	/**
	 * A boot left `starting` with no lease (`booting`): one begun by a gateway from before leases were kept, which may
	 * still be at it. Given one, said now, so it is settled only once it has gone as long quiet as a boot with a lease
	 * would have (`settleStuckStart`), or, a create, longer (`UNLEASED_CREATE_MS`).
	 */
	async function leaseStart(sandbox: StoredSandbox, at: number): Promise<StoredSandbox | undefined> {
		const lifecycle = sandbox.lifecycle ?? 0;
		return patchSandbox(sandbox.id, (latest) =>
			booting(latest) &&
			(latest.lifecycle ?? 0) === lifecycle &&
			latest.booting === undefined &&
			latest.recreating === undefined
				? { ...latest, booting: { heartbeatAt: neverPlaced(latest) ? at + UNLEASED_CREATE_MS : at } }
				: undefined,
		);
	}

	/**
	 * The sweep's settling of an ordinary boot whose gateway has gone quiet (`booting.heartbeatAt`): its publish failed,
	 * its host's answer was lost (`isStartOutcomeUnknown`), or the gateway went, leaving it `starting`. Taken from what its
	 * host has now (`SandboxBackend.settleStart`), never by acting on the host:
	 *
	 * - running there, it runs, published as its boot would have (`boot`: its egress sent again, a memory drop it was due
	 *   recorded and its commands killed, its `sandbox.running` event, its pending set-up);
	 * - stopped there, still holding the memory it was paused with, it is `paused` again, as it was before (its pause's
	 *   time, snapshot, size and mounts), with the host's word on why;
	 * - otherwise (failed there, stopped without that memory, or no longer there) it is `error` with the host's reason, and
	 *   one started from paused that lost that memory has the drop recorded and the commands it ran killed, saying why.
	 *
	 * One whose host can't say yet (starting or stopping it, away, not answering) is left `starting`, quiet again, for a
	 * later sweep.
	 *
	 * Taken on first, as a stuck upgrade is: its lease moved on from the quiet one this sweep read, and kept moving while
	 * its host is asked, so another gateway's sweep leaves it. Each outcome is one write conditional on the boot it read
	 * (its `lifecycle`) and on the lease being this sweep's still, so it never lands over a publish or stop that got there
	 * first, a later boot, the original gateway coming back to it (whose heartbeat moves the lease on), or another
	 * gateway's settling once this one's hold lapsed.
	 */
	async function settleStuckStart(sandbox: StoredSandbox): Promise<void> {
		const settleStart = backend.settleStart;
		if (settleStart === undefined) return;
		const claim = await claims.takeOver("booting", sandbox, unsettledStart);
		if (claim === undefined) return;
		// Each outcome is written only while the lease is the one this sweep holds.
		const held = claim.mine;
		let settled = false;
		try {
			await track([sandbox.id], async () => {
				const outcome = await settleStart.call(backend, sandbox.id);
				if (outcome.state === "pending") return;
				settled = true;
				claim.end();
				const read = await store.sandboxes.get(sandbox.id);
				if (read === undefined || !held(read)) return;
				if (outcome.state === "running") {
					// Resumed: a kill made while it was paused reaches the command its memory kept, as its boot would have sent it.
					if (read.memoryDropping === undefined) await sendPendingKills(sandbox.id).catch(() => undefined);
					// What egress its boot sent isn't known: its boot sends what it has now before it runs.
					const booted = await boot(read, async () => outcome.placement, {
						sent: { egressRevision: undefined },
						still: held,
					});
					// Its environments' files now it runs; their repositories wait for a start by someone who may clone them.
					if (booted?.state === "running") await provision(booted.id, []).catch(() => undefined);
					return;
				}
				const { reason } = outcome;
				// Paused again only where its host has checked the memory it was paused with is there to resume.
				if (outcome.hostState === "stopped" && outcome.memory === "held") {
					await transition(
						sandbox.id,
						"starting",
						(current) => {
							const paused = current.booting?.paused;
							// Its ports as its stop kept them: its relay's exposures are kept for them too (`BootOptions.ports`).
							const restored = withState(current, "paused", {
								reason,
								...(paused === undefined
									? {}
									: {
											pausedSnapshotId: paused.pausedSnapshotId,
											size: paused.size,
											shape: paused.shape,
											mounts: paused.mounts,
											mountsAt: paused.mountsAt,
										}),
							});
							// Paused when it was, not now: its machine has been as its pause left it since.
							const stoppedAt = paused?.stoppedAt ?? current.stoppedAt;
							return stoppedAt === undefined ? restored : { ...restored, stoppedAt };
						},
						held,
						saying(() => [{ type: "sandbox.paused", data: { previousState: "starting", reason } }]),
					);
					return;
				}
				// Started from paused and its memory gone with it: the drop recorded with its `error`, as a boot's would be. A boot
				// begun by an older gateway didn't say it was paused: commands still running say so, as only a pause keeps them.
				const wasPaused =
					read.memoryDropping !== undefined ||
					read.booting?.paused !== undefined ||
					(await store.commands.list({ sandboxId: sandbox.id, state: "running" })).length > 0;
				// Only where its host says that memory is gone: one it can't check is neither promised nor written off, and a
				// resume finds out.
				const lostMemory = (current: StoredSandbox) =>
					outcome.memory === "gone" &&
					(wasPaused || current.memoryDropping !== undefined || current.booting?.paused !== undefined);
				const failed = await fail(sandbox.id, new KantelError("unavailable", reason), "starting", held, (current) =>
					lostMemory(current) ? droppedMemory(current, current.memoryDropping ?? START_LOST_MEMORY) : {},
				);
				if (
					failed?.memoryDropped !== undefined &&
					failed.memoryDropped.generation > (read.memoryDropped?.generation ?? 0)
				) {
					await killDroppedOf(failed).catch(() => undefined);
				}
			});
		} finally {
			claim.end();
			// Not settled (its host can't say yet): let go, quiet as it was, for the next sweep on any gateway.
			if (!settled) await claim.letGo();
		}
	}

	return {
		boot,
		bootProvisioned,
		bootAgain,
		hostsToBoot,
		latestRef,
		bootLease,
		leaseStart,
		settleStuckStart,
	};
}
