/**
 * Creates nobody saw the end of, and creates made again: a create (or fork) whose answer was lost is settled from what
 * its host reports, and a lost sandbox whose `onHostLost` is `recreate` is made again on another host from its newest
 * saved snapshot. Counting a host, and its sandboxes, as lost is `lost-hosts.ts`'s.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { ownerRemains } from "./auth.ts";
import { isCreateOutcomeUnknown, type Placement, type SandboxBackend, type SnapshotCopies } from "./backend.ts";
import { placedBase } from "./base-status.ts";
import { type Boots, placedTemplate, sizingOf } from "./boots.ts";
import type { SandboxClaims } from "./claims.ts";
import type { Egress } from "./egress.ts";
import type { EnvironmentSetup } from "./environment-setup.ts";
import type { Events } from "./events.ts";
import type { HostRegistry } from "./host-registry.ts";
import { HOST_LOST_REASON, type LostHosts, NOT_RECREATED, notRecreated } from "./lost-hosts.ts";
import { backendMounts, pendingMounts } from "./mounts-service.ts";
import { pooled } from "./pools.ts";
import { neverPlaced, type SandboxRecords } from "./sandbox-records.ts";
import type { SnapshotBytes } from "./snapshot-bytes.ts";
import type { StickyDisks } from "./sticky-disks.ts";
import type { Stops } from "./stops.ts";
import type { ComputeStore, StoredSandbox, StoredSnapshot } from "./store.ts";
import { messageOf } from "./util.ts";
import type { GatewayWork } from "./work.ts";

/**
 * How long after its host reported a create whose answer was lost (made, or not) the sweep settles it
 * (`settleLostCreate`): time for a gateway still making it, which got the answer, to record it itself.
 */
export const CREATE_SETTLE_GRACE_MS = 30_000;
/** Why a sandbox made again on another host was stopped again (`stopFor`): it was lost stopped, paused or in error. */
export const RECREATED_STOP_REASON =
	"It was made again on another host after its host was lost, and stopped again as it was before";
/** The states a sandbox made again on another host is left running in; from any other, it is stopped again. */
const RECREATED_RUNNING: readonly computeSchema.SandboxState[] = ["starting", "running", "moving"];

/**
 * A create (or fork) the sweep may settle: `starting`, never placed (`neverPlaced`), and no move, upgrade or stop of
 * its own under way, so a backend's word on its create is the only word there is to wait for.
 */
const unsettledCreate = (sandbox: StoredSandbox): boolean =>
	sandbox.state === "starting" &&
	neverPlaced(sandbox) &&
	sandbox.moving === undefined &&
	sandbox.upgrading === undefined &&
	sandbox.stopFor === undefined;

export interface RecreationsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** Whether a person may use the deployment's shared hosts. Absent: everyone may. */
	readonly sharedHosts?: (userId: string) => Promise<boolean>;
	readonly work: Pick<GatewayWork, "keepGoing" | "pending" | "track">;
	readonly records: Pick<SandboxRecords, "droppedMemory" | "later" | "transition" | "withState">;
	readonly claims: SandboxClaims;
	readonly hosts: Pick<HostRegistry, "ensureHosts" | "poolOfSandbox" | "requireHostsOrNone">;
	readonly lostHosts: Pick<LostHosts, "endWithLostHost" | "finishLoss">;
	readonly egress: Pick<Egress, "backendEgressOf" | "egressFor" | "sentSigningOf">;
	readonly snapshotBytes: Pick<SnapshotBytes, "snapshotCopiesOf">;
	readonly stickyDisks: Pick<StickyDisks, "stickySpecOf">;
	readonly boots: Pick<Boots, "boot" | "fail">;
	readonly stops: Pick<Stops, "beginStop">;
	readonly environmentSetup: Pick<EnvironmentSetup, "provision">;
	readonly emit: Events["emit"];
}

export interface Recreations {
	/** Begins making a lost sandbox again on another host: whether it could be. */
	recreateLost(sandbox: StoredSandbox, due: NonNullable<StoredSandbox["lostEvent"]>): Promise<boolean>;
	/** Finishes one made again that is no longer `starting`. */
	finishRecreate(sandbox: StoredSandbox): Promise<void>;
	/** Settles one being made again whose gateway went quiet, or tries it again. */
	retryStaleRecreate(sandboxId: string): Promise<void>;
	/** Settles a create or fork whose answer was lost, from what its host has reported since. */
	settleLostCreate(sandboxId: string): Promise<void>;
}

export function createRecreations(options: RecreationsOptions): Recreations {
	const { store, backend, now, claims, emit } = options;
	const { keepGoing, pending, track } = options.work;
	const { droppedMemory, later, transition, withState } = options.records;
	const { ensureHosts, poolOfSandbox, requireHostsOrNone } = options.hosts;
	const { endWithLostHost, finishLoss } = options.lostHosts;
	const { backendEgressOf, egressFor, sentSigningOf } = options.egress;
	const { snapshotCopiesOf } = options.snapshotBytes;
	const { stickySpecOf } = options.stickyDisks;
	const { boot, fail } = options.boots;
	const { beginStop } = options.stops;
	const { provision } = options.environmentSetup;

	/**
	 * Where a lost sandbox to be made again (`onHostLost` `recreate`) can be made, as things are now: its newest saved
	 * snapshot (ready, of a microVM), the hosts it may go on (connected, in its pool, as its labels and account allow,
	 * never the lost host), and the hosts holding that snapshot (`snapshotCopiesOf`), one of them eligible or one able to
	 * fetch it. Else why not: an isolate, one kept to its host, the private one of a person who has left, one with no saved
	 * snapshot, or no host to take it.
	 */
	async function recreationOf(
		sandbox: StoredSandbox,
		lostHost: string,
	): Promise<
		{ readonly snapshot: StoredSnapshot; readonly eligibleHosts: string[]; readonly copies: SnapshotCopies } | string
	> {
		if (sandbox.type !== "microvm") return NOT_RECREATED.isolate;
		if (sandbox.hostPin !== undefined) return NOT_RECREATED.pinned;
		// Their leaving stops what of theirs runs, which a lost one doesn't.
		if (sandbox.visibility === "private" && !(await ownerRemains(store, sandbox))) return NOT_RECREATED.left;
		const saved = (await store.snapshots.list({ sandboxId: sandbox.id, kind: "saved", state: "ready" }))
			.filter((snapshot) => snapshot.ref !== undefined && (snapshot.sandboxType ?? "microvm") === "microvm")
			.sort((a, b) => b.createdAt - a.createdAt);
		const snapshot = saved[0];
		if (snapshot === undefined) return NOT_RECREATED.snapshot;
		const hosts = await ensureHosts();
		// Shared hosts as its owner may use them (`mayShare`).
		const shared =
			options.sharedHosts === undefined || sandbox.ownerUserId === undefined
				? true
				: await options.sharedHosts(sandbox.ownerUserId);
		const eligibleHosts = requireHostsOrNone(
			hosts.filter((host) => host.id !== lostHost),
			sandbox.accountId,
			"microvm",
			sandbox.hostLabels,
			false,
			shared,
			false,
			await poolOfSandbox(sandbox),
		);
		if (eligibleHosts.length === 0) return NOT_RECREATED.host;
		const copies = await snapshotCopiesOf(snapshot, hosts, sandbox.poolId ?? snapshot.poolId);
		if (!copies.fetch && !copies.holders.some((holder) => eligibleHosts.includes(holder.hostId))) {
			return NOT_RECREATED.copy;
		}
		return { snapshot, eligibleHosts, copies };
	}

	/**
	 * Makes a lost sandbox whose `onHostLost` was `recreate` again (`finishLoss`), under its ID, on another connected host
	 * in its pool, from its newest saved snapshot. Its loss's end (`endWithLostHost`) first; then, where it can be made
	 * (`recreationOf`), it moves from `lost` to `starting`, never placed, its loss's event ID and previous state kept on it
	 * (`recreating`), and its create goes in the background (`recreate`). Answers whether it was taken on so (by this
	 * call or another); where it can't be made, its loss's record says why (`lostEvent.reason`), and it is answered false,
	 * for its loss to be said.
	 */
	async function recreateLost(sandbox: StoredSandbox, due: NonNullable<StoredSandbox["lostEvent"]>): Promise<boolean> {
		const lostHost = sandbox.hostId;
		const { eventId } = due;
		const ours = (current: StoredSandbox) =>
			current.lostEvent?.eventId === eventId && current.lostEvent.recreate === true;
		await endWithLostHost(sandbox, eventId);
		const refuse = async (why: string): Promise<false> => {
			const reason = notRecreated(why);
			await store.sandboxes.update(sandbox.id, (current) => {
				if (!ours(current) || current.lostEvent === undefined) return undefined;
				const { recreate: _, ...lost } = current.lostEvent;
				return { ...current, reason, lostEvent: { ...lost, reason } };
			});
			return false;
		};
		const plan = lostHost === undefined ? NOT_RECREATED.host : await recreationOf(sandbox, lostHost);
		if (typeof plan === "string" || lostHost === undefined) {
			return refuse(typeof plan === "string" ? plan : NOT_RECREATED.host);
		}
		const began = await transition(
			sandbox.id,
			"lost",
			(current) => {
				const { lostEvent: _, ...rest } = current;
				return withState(rest, "starting", {
					// Never placed: it is made as a create from the snapshot, and its settling is a create's (`settleLostCreate`).
					hostId: undefined,
					latestSnapshotId: undefined,
					latestSnapshotAt: undefined,
					pausedSnapshotId: undefined,
					reason: undefined,
					ports: [],
					...(rest.mounts === undefined ? {} : { mounts: pendingMounts(rest.mounts), mountsAt: undefined }),
					// Its egress read afresh for the boot, as a start's is.
					egressRevision: later(rest.egressRevision),
					// A new machine: the lost one's commands are behind it, and ended as such (`endWithLostHost`, `killDroppedOf`),
					// while those its replacement runs carry the new generation, so no late loss pass ends one of them.
					...droppedMemory(rest, `kantel: killed: the sandbox was lost: ${HOST_LOST_REASON}\n`),
					recreating: {
						hostId: lostHost,
						eventId,
						previousState: due.previousState,
						snapshotId: plan.snapshot.id,
						heartbeatAt: now(),
					},
				});
			},
			ours,
		).catch((error: unknown) => {
			// Its place went as it was lost, and its account has started others since.
			if (error instanceof KantelError && error.code === "exhausted") return undefined;
			throw error;
		});
		if (began === undefined) return refuse(NOT_RECREATED.limit);
		if (!("moved" in began)) return began.lost.recreating?.eventId === eventId;
		keepGoing(recreate(began.moved, plan));
		return true;
	}

	/**
	 * The create of a sandbox being made again (`recreating`, `starting`), from `plan`'s snapshot on one of its hosts, over
	 * the lost host's fence (`SandboxSpec.replacesLost`), as attempt `lifecycle`: its gateway's lease kept fresh
	 * (`recreating.heartbeatAt`) all the while. Running, it is published as any boot is (`boot`), then finished
	 * (`finishRecreate`). A create refused (no room, no copy, its fence changed) puts it back in `lost`, saying why
	 * (`loseRecreation`); one whose outcome isn't known is left `starting`, for the sweep (`settleLostCreate`).
	 */
	async function recreate(
		starting: StoredSandbox,
		plan: Exclude<Awaited<ReturnType<typeof recreationOf>>, string>,
		/** A retry of a quiet gateway's (`retryRecreate`): a `conflict` (its earlier try's create was admitted) leaves it. */
		retry = false,
	): Promise<void> {
		const marker = starting.recreating;
		if (marker === undefined) return;
		const lifecycle = starting.lifecycle ?? 0;
		const claim = claims.keep("recreating", starting);
		// Its create's answer is published only while no loss of its new host has begun (`losing`): that loss settles it.
		const unlost = (current: StoredSandbox) => claim.mine(current) && current.losing === undefined;
		try {
			await track([starting.id], async () => {
				let placement: Placement;
				let egress: Awaited<ReturnType<typeof egressFor>>;
				try {
					const { snapshot, eligibleHosts, copies } = plan;
					if (snapshot.ref === undefined) throw new KantelError("conflict", "The snapshot isn't ready");
					egress = await egressFor(starting.accountId, starting);
					placement = await backend.create({
						sandboxId: starting.id,
						attempt: lifecycle,
						accountId: starting.accountId,
						type: starting.type,
						subdomain: starting.subdomain,
						...sizingOf(starting),
						...(starting.image === undefined ? {} : { image: starting.image }),
						env: starting.env,
						eligibleHosts,
						...pooled(starting.poolId),
						fromSnapshot: snapshot.ref,
						snapshotCopies: copies,
						...backendEgressOf(egress),
						...(starting.mounts === undefined ? {} : { mounts: backendMounts(starting.mounts) }),
						...(await stickySpecOf(starting)),
						replacesLost: { hostId: marker.hostId },
					});
				} catch (error) {
					// Its host's word on it settles it (`settleLostCreate`).
					if (isCreateOutcomeUnknown(error)) return;
					if (retry && error instanceof KantelError && error.code === "conflict") return;
					await loseRecreation(starting.id, claim.mine, notRecreated(`${NOT_RECREATED.failed} (${messageOf(error)})`));
					return;
				}
				const booted = await boot(
					starting.id,
					async () => placement,
					undefined,
					{
						egressRevision: starting.egressRevision,
						...sentSigningOf(egress),
					},
					undefined,
					unlost,
				);
				// Its environments' files now it runs, as a settled create's are; their repositories wait for a start by someone
				// who may clone them.
				if (booted?.state === "running") await provision(booted.id, []).catch(() => undefined);
				if (booted !== undefined) await finishRecreate((await store.sandboxes.get(booted.id)) ?? booted);
			});
		} finally {
			claim.end();
		}
	}

	/**
	 * The sweep's settling of a sandbox being made again whose gateway went quiet at it: as a create whose answer was lost
	 * first (`settleLostCreate`: its host's word, where its create was admitted), then, once that is done and still
	 * nothing settles it, tried again (`retryRecreate`), unless this gateway is at it. Only one whose create its backend
	 * doesn't hold admitted (`createAdmitted`: never sent, refused, or its placement gone, the lost host's fenced copy
	 * deleted as that host came back). One admitted whose host hasn't said yet keeps its attempt for its host's word
	 * (`settleLostCreate`), never planned again over it.
	 */
	async function retryStaleRecreate(sandboxId: string): Promise<void> {
		await settleLostCreate(sandboxId);
		const latest = await store.sandboxes.get(sandboxId);
		if (latest?.recreating === undefined || !unsettledCreate(latest) || pending.has(sandboxId)) return;
		// Its new host being lost (`losing`): that loss settles it, never a retry planned against the host it left.
		if (latest.losing !== undefined) return;
		if (!claims.stale("recreating", latest)) return;
		if ((await backend.createAdmitted?.(sandboxId, latest.lifecycle ?? 0)) === true) return;
		await retryRecreate(latest);
	}

	/**
	 * Tries again the making again of a sandbox whose gateway went quiet at it (`recreating.heartbeatAt`), taken on first
	 * (its lease moved on from the one read), so one gateway does. Its create may never have been sent: it is sent again,
	 * as the same attempt, over the lost host's fence; one whose earlier try was admitted is refused, and its host's word
	 * settles it (`settleLostCreate`). Where it can't be made now, it is lost again, saying why.
	 */
	async function retryRecreate(read: StoredSandbox): Promise<void> {
		const marker = read.recreating;
		if (marker === undefined) return;
		const claim = await claims.takeOver("recreating", read, (current) => current.losing === undefined);
		if (claim === undefined) return;
		// `recreate` keeps it from here.
		claim.end();
		const plan = await recreationOf(claim.sandbox, marker.hostId);
		if (typeof plan === "string") {
			await loseRecreation(read.id, claim.mine, notRecreated(plan));
			return;
		}
		await recreate(claim.sandbox, plan, true);
	}

	/**
	 * Puts a sandbox whose making again failed (`recreating`, `starting`, while `still` holds) back in `lost`, with its
	 * loss's event owed (`lostEvent`, the same ID) saying why, then finishes that loss (`finishLoss`).
	 */
	async function loseRecreation(
		sandboxId: string,
		still: (current: StoredSandbox) => boolean,
		reason: string,
	): Promise<void> {
		const result = await transition(
			sandboxId,
			"starting",
			(current) => {
				const { recreating: marker, ...rest } = current;
				if (marker === undefined) return current;
				return withState(rest, "lost", {
					reason,
					ports: [],
					hostId: marker.hostId,
					lostEvent: { eventId: marker.eventId, previousState: marker.previousState, reason },
				});
			},
			// Never over a loss of its new host begun (`losing`), which settles it: lost, made again, or, where its fence
			// didn't land, dropped, for a later retry (`retryStaleRecreate`).
			(current) => still(current) && current.recreating !== undefined && current.losing === undefined,
		);
		if ("moved" in result) await finishLoss(result.moved, false);
	}

	/**
	 * Finishes a sandbox made again on another host, once it is no longer `starting` (it runs, or its new machine ended):
	 * its `sandbox.recreated` event, under its loss's ID (a retry writes over it), naming the snapshot it was made from;
	 * then its marker cleared, in the one write that makes it owe a stop (`stopFor`, `RECREATED_STOP_REASON`) where it
	 * runs and was lost stopped, paused or in error. That stop is the sweep's durable kind (`stopClaimedAt`, handed back
	 * if its gateway goes), begun here at once. Each step may be done again, by any gateway (the loss pass finds one left).
	 */
	async function finishRecreate(sandbox: StoredSandbox): Promise<void> {
		const marker = sandbox.recreating;
		if (marker === undefined || sandbox.state === "starting") return;
		await emit(
			"sandbox.recreated",
			sandbox.accountId,
			{ sandbox, snapshotId: marker.snapshotId, data: { previousState: marker.previousState } },
			marker.eventId,
		);
		const stopAgain = !RECREATED_RUNNING.includes(marker.previousState);
		const finished = await store.sandboxes.update(sandbox.id, (current) => {
			if (current.recreating?.eventId !== marker.eventId || current.state === "starting") return undefined;
			const { recreating: _, ...rest } = current;
			return stopAgain && rest.state === "running" && rest.stopFor === undefined
				? { ...rest, stopFor: RECREATED_STOP_REASON }
				: rest;
		});
		if (finished?.state !== "running" || finished.stopFor !== RECREATED_STOP_REASON) return;
		// Queued behind whatever is at it now (`track`, never awaited here, so a caller inside one doesn't wait on itself).
		const owed = (current: StoredSandbox) => current.stopFor === RECREATED_STOP_REASON;
		const began = await beginStop(finished, false, RECREATED_STOP_REASON, undefined, owed, true).catch(() => undefined);
		if (began !== undefined) keepGoing(began.work);
	}

	/**
	 * The sweep's settling of a create (or fork) whose answer was lost: its host's connection dropped before it answered
	 * (`isCreateOutcomeUnknown`), or the gateway making it went (a stack object restarted, a replica gone), leaving it
	 * `starting` with no host. Taken from what its host has reported since (`SandboxBackend.settleCreate`: its hello's
	 * sandboxes once it reconnects, or an event), as a report of that machine, never by acting on the host:
	 *
	 * - running there, it runs, published as its boot would have (`boot`: its egress sent again, its guest's health as the
	 *   host has it, its `sandbox.running` event, its pending set-up);
	 * - made there and ended since, it is `error` on that host with the host's reason, as an exit its host reports is
	 *   (`reportExit`): its machine is kept, for a start to boot again or a delete to end;
	 * - not made, it is `error` saying so, never placed, and a start makes it again (`bootAgain`).
	 *
	 * One whose host hasn't said is left `starting`. A report under `CREATE_SETTLE_GRACE_MS` old is left to the gateway
	 * that may still be finishing it.
	 *
	 * Everything is keyed on the attempt it read (`lifecycle`, which every move of its state moves on, and which its create
	 * sent as `SandboxSpec.attempt`). Its evidence is the host's word on that attempt alone: its placement, stamped with
	 * the attempt it was admitted for, and nothing from another attempt or with no stamp (`settleCreate` answers
	 * `pending`). Each outcome is one conditional write over that attempt, and the only call to the host that can follow
	 * (a stop for egress it can't take, `enforceStop`) is sent once a write so fenced has moved it to `stopping`. So any
	 * number of gateways may settle the same attempt at once and one wins, and a late one, or one whose gateway went,
	 * neither reads another attempt's word nor writes over another attempt.
	 */
	async function settleLostCreate(sandboxId: string): Promise<void> {
		const settleCreate = backend.settleCreate;
		if (settleCreate === undefined) return;
		await track([sandboxId], async () => {
			const read = await store.sandboxes.get(sandboxId);
			if (read === undefined || !unsettledCreate(read)) return;
			const lifecycle = read.lifecycle ?? 0;
			// Never while a loss of its host has begun (`losing`), which settles it; one whose fence didn't land drops it.
			const attempt = (current: StoredSandbox) =>
				unsettledCreate(current) && (current.lifecycle ?? 0) === lifecycle && current.losing === undefined;
			const outcome = await settleCreate.call(backend, sandboxId, lifecycle);
			if (outcome.state === "pending" || outcome.reportedAt + CREATE_SETTLE_GRACE_MS > now()) return;
			if (outcome.state === "running") {
				// What egress the lost create sent isn't known: its boot sends what it has now before it runs.
				const booted = await boot(
					sandboxId,
					async () => outcome.placement,
					undefined,
					{ egressRevision: undefined },
					undefined,
					attempt,
				);
				// Its environments' files now it runs; their repositories wait for a start by someone who may clone them.
				if (booted?.state === "running") await provision(booted.id, []).catch(() => undefined);
				return;
			}
			if (outcome.state === "lost") {
				// One being made again on another host (`recreating`) is lost again, saying why.
				if (read.recreating !== undefined) {
					await loseRecreation(sandboxId, attempt, notRecreated(`${NOT_RECREATED.failed} (${outcome.reason})`));
					return;
				}
				await fail(sandboxId, new KantelError("unavailable", outcome.reason), "starting", attempt);
				return;
			}
			const { placement, reason } = outcome;
			const result = await transition(
				sandboxId,
				"starting",
				(current) =>
					withState(current, "error", {
						reason,
						ports: [],
						hostId: placement.hostId,
						...pooled(placement.poolId),
						resources: placement.resources ?? current.resources,
						...placedTemplate(current, placement),
						capabilities: placement.capabilities,
						...(placement.machineAt === undefined ? {} : { machineAt: placement.machineAt }),
						...placedBase(placement),
					}),
				attempt,
			);
			if (!("moved" in result)) return;
			await emit("sandbox.error", result.moved.accountId, {
				sandbox: result.moved,
				data: { previousState: "starting", reason },
			});
		});
	}

	return { recreateLost, finishRecreate, retryStaleRecreate, settleLostCreate };
}
