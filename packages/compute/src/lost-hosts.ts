/**
 * Lost hosts: one away past the deadline is fenced, and each of its sandboxes counted as lost, in steps any gateway may
 * take up where another left off. Making a lost sandbox again on another host is `recreations.ts`'s (`recreateLost`).
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { BackendHost, HostSandboxRef, SandboxBackend } from "./backend.ts";
import type { Commands } from "./commands.ts";
import { ANY_TIME, NEVER, SWEEP_AGAIN_MS, soonestWake } from "./due.ts";
import type { Events } from "./events.ts";
import type { HostRegistry } from "./host-registry.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { SnapshotBytes } from "./snapshot-bytes.ts";
import { hostRef, refHost } from "./snapshot-refs.ts";
import type { ComputeStore, StoredHost, StoredSandbox } from "./store.ts";
import { randomId } from "./util.ts";
import type { GatewayWork } from "./work.ts";

/** How long a host may stay disconnected before it counts as lost, by default (`hostLostAfterMs`). */
export const HOST_LOST_AFTER_MS = 5 * 60_000;
/** How often a gateway's sweep looks for hosts past that deadline, at most. */
const HOST_LOST_CHECK_MS = 5_000;
/**
 * How often a gateway's sweep settles every sandbox loss begun and not finished (`StoredSandbox.losing`, `lostEvent`),
 * at most (or each deadline, when that is shorter): those a pass, a host's return or a delete didn't finish.
 */
const LOSS_RECOVERY_MS = 60_000;
/** How long hosts have to come back to a gateway that has just started before it counts any as lost. */
const HOST_RETURN_MS = 2 * 60_000;
/** The deployment setting for `hostLostAfterMs`, in minutes. */
export const HOST_LOST_AFTER_SETTING = "KANTEL_HOST_LOST_AFTER_MINUTES";

/**
 * KANTEL_HOST_LOST_AFTER_MINUTES: how long a host may stay disconnected before it counts as lost (`hostLostAfterMs`),
 * in minutes, at least 1 (fractions allowed); unset or empty, 5. Answers milliseconds. Anything else is refused, so a
 * typo stops the gateway rather than losing hosts early or never.
 */
export function hostLostAfterSetting(raw: string | undefined): number {
	const value = raw?.trim() ?? "";
	if (value === "") return HOST_LOST_AFTER_MS;
	const minutes = Number(value);
	if (!/^\d+(\.\d+)?$/.test(value) || !Number.isFinite(minutes) || minutes < 1) {
		throw new KantelError("invalid", `${HOST_LOST_AFTER_SETTING} is a number of minutes, at least 1`);
	}
	return Math.round(minutes * 60_000);
}
/**
 * The states a lost host's sandbox is moved to `lost` from (`markLostHosts`): a delete under way is left to it, and one
 * already lost stays as it is.
 */
const LOSABLE: readonly computeSchema.SandboxState[] = [
	"starting",
	"running",
	"stopping",
	"stopped",
	"paused",
	"moving",
	"error",
];
/** Whether a sandbox was lost already and only its delete is left (`settleLosing`): there is nothing more to lose. */
const lostToDelete = (sandbox: StoredSandbox): boolean => sandbox.deleteOwed?.previousState === "lost";
/** The attempt a sandbox whose record names no host was last made at: as it is, or as it was when its delete was asked for. */
const lastAttempt = (sandbox: StoredSandbox): number => sandbox.deleteOwed?.attempt ?? sandbox.lifecycle ?? 0;
/** What a lost sandbox's `reason` says. */
export const HOST_LOST_REASON = "its host stayed disconnected past the deadline, and was counted as lost";
/** Why a lost sandbox whose `onHostLost` is `recreate` wasn't made again on another host (`recreationOf`). */
export const NOT_RECREATED = {
	isolate: "an isolate isn't made again on another host",
	pinned: "it is kept to its host",
	left: "it is private, and its person has left the organisation",
	snapshot: "it has no saved snapshot to make it again from",
	host: "no other connected host in its pool can take it",
	copy: "no host it may go on holds its newest saved snapshot, or can fetch it",
	failed: "its create on another host failed",
	limit: "its account runs as many sandboxes as it may",
} as const;
/** A lost sandbox's `reason` where it wasn't made again on another host, saying why. */
export const notRecreated = (why: string): string =>
	`${HOST_LOST_REASON}; it wasn't made again on another host: ${why}`;

export interface LostHostsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** How long a host may be away before it is lost (`ComputeServiceOptions.hostLostAfterMs`). */
	readonly hostLostAfterMs?: number;
	readonly work: Pick<GatewayWork, "pending">;
	readonly records: Pick<SandboxRecords, "transition" | "withState">;
	readonly hosts: Pick<HostRegistry, "ensureHosts">;
	readonly commands: Pick<Commands, "killCommandsOf">;
	readonly snapshotBytes: Pick<SnapshotBytes, "forgetSnapshot" | "releaseRef">;
	readonly emit: Events["emit"];
	/** Begins making a lost sandbox again on another host: whether it could be. */
	readonly recreateLost: (sandbox: StoredSandbox, due: NonNullable<StoredSandbox["lostEvent"]>) => Promise<boolean>;
	/** Finishes one that was made again and runs. */
	readonly finishRecreate: (sandbox: StoredSandbox) => Promise<void>;
}

export interface LostHosts {
	readonly hostLostAfter: number;
	/** Marks lost hosts due by `at` and answers when to look again: once the next host is lost, or in `SWEEP_AGAIN_MS` for
	 * a loss that couldn't be finished (`NEVER` with none). */
	markLostHosts(at: number, how?: { readonly forced?: boolean }): Promise<number>;
	settleLoss(sandbox: StoredSandbox, recreate?: boolean): Promise<void>;
	finishLoss(lost: StoredSandbox, recreate?: boolean): Promise<void>;
	endWithLostHost(sandbox: StoredSandbox, eventId: string): Promise<(current: StoredSandbox) => StoredSandbox>;
	/** Whether a host may delete a fenced sandbox now (`ComputeService.reportSandboxLost`). */
	reportSandboxLost(hostId: string, sandboxId: string, placedFor?: number): Promise<boolean>;
}

export function createLostHosts(options: LostHostsOptions): LostHosts {
	const { store, backend, now, emit, recreateLost, finishRecreate } = options;
	const { pending } = options.work;
	const { transition, withState } = options.records;
	const { ensureHosts } = options.hosts;
	const { killCommandsOf } = options.commands;
	const { forgetSnapshot, releaseRef } = options.snapshotBytes;

	/** How long a host may be away before it is lost (`markLostHosts`). */
	const hostLostAfter = options.hostLostAfterMs ?? HOST_LOST_AFTER_MS;
	if (!Number.isFinite(hostLostAfter) || hostLostAfter <= 0) throw new Error("hostLostAfterMs is a positive duration");
	/**
	 * When this process started, as far as losing hosts goes: a host's time away counts from here at the earliest, so one
	 * that was away only while the control plane was down (a restart, an upgrade) has the whole deadline to come back.
	 */
	const lossCountsFrom = now();
	/** When `markLostHosts` last began a pass. */
	let lostCheckedAt = Number.NEGATIVE_INFINITY;
	/** When `markLostHosts` last settled every loss begun and not finished (`LOSS_RECOVERY_MS`). */
	let lossesRecoveredAt = Number.NEGATIVE_INFINITY;
	/** Whether a `markLostHosts` pass is under way here: one at a time. */
	let markingLost = false;

	/**
	 * When a host that is away counts as lost: `hostLostAfter` past when it was last seen, which is stored, so it holds
	 * across restarts. Never before hosts have had `HOST_RETURN_MS` to come back to this gateway, as it may have been the
	 * one away; unless one before it began that wait lately (`overdueAt`), or starting again often would put it off for
	 * ever. `NEVER` once its sandboxes are marked.
	 */
	function lostDue(host: BackendHost, stored: StoredHost | undefined, at: number) {
		const seen = host.lastSeenAt ?? lossCountsFrom;
		const deadline = seen + hostLostAfter;
		if (stored?.lostMarkedAt !== undefined && stored.lostMarkedAt >= seen)
			return { deadline, waiting: true, due: NEVER };
		const grace = Math.min(HOST_RETURN_MS, hostLostAfter);
		const overdueAt = stored?.overdueAt;
		const waiting = overdueAt !== undefined && overdueAt >= seen && at - overdueAt < 3 * grace;
		const returned = Math.min(lossCountsFrom, waiting ? overdueAt : NEVER) + grace;
		return { deadline, waiting, due: Math.max(deadline, returned) };
	}

	/**
	 * Counts each host away past the deadline (`hostLostAfterMs`) as lost (`loseHost`): its sandboxes are fenced on it, so
	 * it deletes them when it connects again, before it is used (`SandboxBackend.fenceHost`), and move to `lost`, with a
	 * `sandbox.lost` event each. When that is, is `lostDue`'s to say. Every gateway sweeps, and each sandbox's loss has one
	 * owner, its record (`losing`, then `lostEvent`), so one event is stored for each. Every loss begun and not finished is
	 * settled here too (`settleLoss`), every `LOSS_RECOVERY_MS`, whatever became of its host since. One pass at a time.
	 */
	async function markLostHosts(at: number, { forced = false } = {}): Promise<number> {
		if (backend.fenceHost === undefined) return NEVER;
		if (markingLost) return ANY_TIME;
		const interval = Math.min(HOST_LOST_CHECK_MS, hostLostAfter);
		if (!forced && at - lostCheckedAt < interval) return lostCheckedAt + interval;
		lostCheckedAt = at;
		markingLost = true;
		try {
			const needsRecovery = (sandbox: StoredSandbox) =>
				sandbox.losing !== undefined ||
				sandbox.lostEvent !== undefined ||
				(sandbox.recreating !== undefined && sandbox.state !== "starting");
			let recoveringPending = false;
			// Begun and not finished (a gateway stopped, or a write failed): revoked, back or gone from the backend's hosts
			// since. Before the deadline too, as nothing new is begun here.
			if (forced || at - lossesRecoveredAt >= Math.min(LOSS_RECOVERY_MS, hostLostAfter)) {
				lossesRecoveredAt = at;
				const listed = await store.listSandboxesForLossRecovery();
				let acted = false;
				for (const sandbox of listed) {
					// One made again on another host whose finish (its event, its stop again) a gateway didn't see through.
					if (sandbox.recreating !== undefined && sandbox.state !== "starting") {
						if (pending.has(sandbox.id)) recoveringPending = true;
						else {
							acted = true;
							await finishRecreate(sandbox).catch(() => undefined);
						}
					}
					if (sandbox.losing === undefined && sandbox.lostEvent === undefined) continue;
					acted = true;
					await settleLoss(sandbox).catch(() => undefined);
				}
				if (acted && !recoveringPending) {
					recoveringPending = (await store.listSandboxesForLossRecovery()).some(needsRecovery);
				}
			}
			const capabilities = await backend.capabilities();
			const disconnected = capabilities.hosts.filter((host) => host.connected === false);
			const recoveryDue = recoveringPending ? [ANY_TIME] : [];
			if (disconnected.length === 0) return soonestWake(recoveryDue, SWEEP_AGAIN_MS, now());
			let stored = await store.hosts.list();
			// One nobody has listed yet has no record here to keep any of this on.
			if (disconnected.some((host) => !stored.some(({ id }) => id === host.id))) {
				await ensureHosts(Promise.resolve(capabilities));
				stored = await store.hosts.list();
			}
			const storedById = new Map(stored.map((host) => [host.id, host]));
			for (const host of disconnected) {
				const { deadline, waiting, due } = lostDue(host, storedById.get(host.id), at);
				if (due === NEVER || at < deadline) continue;
				if (at < due) {
					if (!waiting) {
						const updated = await store.hosts
							.update(host.id, (current) => ({ ...current, overdueAt: at }))
							.catch(() => undefined);
						if (updated !== undefined) storedById.set(host.id, updated);
					}
					continue;
				}
				// Marked only once all of it is: what is moving or couldn't be written is tried again.
				if (await loseHost(host.id, host.lastSeenAt).catch(() => false)) {
					const updated = await store.hosts
						.update(host.id, (current) => ({ ...current, lostMarkedAt: at }))
						.catch(() => undefined);
					if (updated !== undefined) storedById.set(host.id, updated);
				}
			}
			const after = now();
			const lost = disconnected.map((host) => lostDue(host, storedById.get(host.id), after).due);
			return soonestWake([...recoveryDue, ...lost], SWEEP_AGAIN_MS, after);
		} finally {
			markingLost = false;
		}
	}

	/**
	 * Whether a sandbox goes to `lost` with a lost host: one in a state it may be lost from (`LOSABLE`, so not one being
	 * deleted) and not moving, that its record places on that host; or, with `attempt`, one whose record places it on no
	 * host yet and is still at that attempt (`lifecycle`): a create or fork admitted there whose answer was never seen
	 * (`SandboxBackend.hostSandboxes`), and never a later attempt of it.
	 */
	const losableOn = (hostId: string, sandbox: StoredSandbox, attempt?: number) =>
		LOSABLE.includes(sandbox.state) &&
		!lostToDelete(sandbox) &&
		// A move or an upgrade under way is settled first (each knows of a copy on another host): a later pass takes it.
		sandbox.moving === undefined &&
		sandbox.upgrading === undefined &&
		// Being made again after an earlier loss (`recreating`): never lost to the host it left, whose copy is fenced. Its
		// create admitted on another host that is lost too is lost to that one, as any create is (LLE-19676).
		sandbox.recreating?.hostId !== hostId &&
		(sandbox.hostId === hostId ||
			(sandbox.hostId === undefined && attempt !== undefined && lastAttempt(sandbox) === attempt));

	/**
	 * Whether a placement admitted for `placedFor` (absent: one that names none, such as a fork's) is a sandbox's current
	 * attempt: what `losableOn` takes as its attempt, or undefined when it is an earlier one's.
	 */
	const attemptOf = (sandbox: StoredSandbox, placedFor: number | undefined): number | undefined => {
		const current = lastAttempt(sandbox);
		return placedFor === undefined || placedFor === current ? current : undefined;
	};

	/**
	 * A lost host's sandboxes lost (`markLostHosts`): those its records place on it, and those its backend placed there
	 * whose records don't name a host yet, at the attempt placed there. Each has its intent written first (`intendLoss`),
	 * under the `lastSeenAt` the host was judged lost by (`seenAt`), then all are fenced at once, only while the host is
	 * still unseen since then, then each is settled as its intent says (`settleLosing`), which fences one alone when the
	 * batch failed. One already being lost to this host (an earlier pass's intent) is settled with the rest, under its own.
	 */
	async function loseHost(hostId: string, seenAt: number | undefined): Promise<boolean> {
		const candidates = new Map<string, number | undefined>();
		let deferred = false;
		for (const sandbox of await store.sandboxes.list({ hostId }, { state: [...LOSABLE, "deleting"] })) {
			if (losableOn(hostId, sandbox) || sandbox.losing?.hostId === hostId) candidates.set(sandbox.id, undefined);
			// A delete under way ends in `error` if this host was all it waited for: lost then, by a later pass.
			else if (sandbox.moving !== undefined || sandbox.upgrading !== undefined || sandbox.state === "deleting")
				deferred = true;
		}
		for (const placed of (await backend.hostSandboxes?.(hostId)) ?? []) {
			if (candidates.has(placed.sandboxId)) continue;
			const sandbox = await store.sandboxes.get(placed.sandboxId);
			if (sandbox === undefined || sandbox.hostId !== undefined) continue;
			const attempt = attemptOf(sandbox, placed.attempt);
			if (attempt === undefined) continue;
			if (losableOn(hostId, sandbox, attempt)) candidates.set(sandbox.id, attempt);
			else if (sandbox.state === "deleting") deferred = true;
		}
		let ok = !deferred;
		const intended: StoredSandbox[] = [];
		for (const [sandboxId, attempt] of candidates) {
			const sandbox = await intendLoss(hostId, sandboxId, attempt, seenAt).catch(() => {
				ok = false;
				return undefined;
			});
			// Its delete began since it was read: as one under way then.
			if (sandbox === "deleting") ok = false;
			else if (sandbox !== undefined) intended.push(sandbox);
		}
		if (intended.length === 0) return ok;
		const ours = intended.filter((sandbox) => sandbox.losing?.seenAt === seenAt);
		if (ours.length > 0) {
			await backend
				.fenceHost?.(
					hostId,
					ours.map((sandbox) => sandbox.id),
					seenAt,
				)
				.catch(() => {
					ok = false;
				});
		}
		for (const sandbox of intended) {
			await settleLosing(sandbox).catch(() => {
				ok = false;
			});
		}
		return ok;
	}

	/**
	 * Writes the intent to lose a sandbox with `hostId` (`StoredSandbox.losing`), under the `lastSeenAt` the host was judged
	 * lost by (`seenAt`), before anything fences it, and answers the record holding it: only where it is `losableOn` that host (at `attempt`, for one whose record names no host) and
	 * no other intent is, as it is when written, so a delete that went `deleting` first is never lost, and a delete after
	 * finds the intent (`deleteSandbox`). One already intended for this host is answered as it is, one being deleted as
	 * `deleting`, and any other as undefined.
	 */
	async function intendLoss(
		hostId: string,
		sandboxId: string,
		attempt: number | undefined,
		seenAt: number | undefined,
	): Promise<StoredSandbox | "deleting" | undefined> {
		let intended: StoredSandbox | "deleting" | undefined;
		await store.sandboxes.update(sandboxId, (current) => {
			intended = undefined;
			if (current.losing !== undefined) {
				if (current.losing.hostId === hostId) intended = current;
				return undefined;
			}
			if (!losableOn(hostId, current, attempt)) {
				if (current.state === "deleting") intended = "deleting";
				return undefined;
			}
			const losing = {
				...current,
				losing: {
					hostId,
					...(attempt === undefined ? {} : { attempt }),
					eventId: randomId("evt"),
					// One being made again is lost in the state its first loss found it in, so a further making again comes
					// back as that would have.
					previousState: current.recreating?.previousState ?? current.state,
					at: now(),
					...(seenAt === undefined ? {} : { seenAt }),
				},
			};
			intended = losing;
			return losing;
		});
		return intended;
	}

	/**
	 * Settles a loss begun (`losing`), the one way for every caller (the pass that began it, a later one, the host's return
	 * or a delete), each step safe to do again or at once: where its placement is fenced on the lost host (now, by this
	 * call, or before), it moves to `lost` under the intent, its `sandbox.lost` event's ID and previous state written with
	 * it (`lostEvent`), and its loss is finished (`finishLoss`). One whose delete was asked for (`deleteOwed`) is never
	 * `lost` nor made again: it stays owed its delete, as one lost, which waits for no host (`finishOwedDelete`).
	 *
	 * Where nothing fences it (its host seen since the intent's `seenAt`, so the fence is refused, or its placement no longer there), the intent is dropped and nothing is lost. The
	 * refusal is final: the fence lands only in a write that finds the host unseen since then (`SandboxBackend.fenceHost`),
	 * and one fenced already is answered, so no fence for this intent, another caller's under way included, lands after. A move or an upgrade under
	 * way keeps it, fenced and intended, until settled. Any other failure leaves the intent for a later try.
	 */
	async function settleLosing(sandbox: StoredSandbox): Promise<void> {
		const intent = sandbox.losing;
		if (intent === undefined) return;
		const holds = (fence: HostSandboxRef | undefined) =>
			fence?.sandboxId === sandbox.id &&
			(fence.attempt === undefined || intent.attempt === undefined || fence.attempt === intent.attempt);
		const fencedThere = await backend.fencedOn?.(sandbox.id);
		let fenced = fencedThere?.hostId === intent.hostId && holds(fencedThere);
		if (!fenced) {
			try {
				fenced = ((await backend.fenceHost?.(intent.hostId, [sandbox.id], intent.seenAt)) ?? []).some(holds);
			} catch (error) {
				// Refused, as its host was seen since: back, so not lost.
				if (!(error instanceof KantelError && error.code === "conflict")) throw error;
			}
		}
		if (!fenced) {
			await dropLosing(sandbox.id, intent.eventId);
			return;
		}
		const result = await transition(
			sandbox.id,
			LOSABLE,
			(current) => {
				// One being made again (`recreating`) whose new host is lost too: that making again is over with it.
				const { losing: _, recreating: _recreating, ...rest } = current;
				const owed = current.deleteOwed;
				return withState(rest, owed === undefined ? "lost" : "error", {
					...(owed === undefined ? {} : { deleteOwed: { ...owed, previousState: "lost" as const } }),
					reason: HOST_LOST_REASON,
					ports: [],
					hostId: intent.hostId,
					lostEvent: {
						eventId: intent.eventId,
						previousState: intent.previousState,
						// Its choice as it is lost: made again on another host first (`recreateLost`).
						...(current.onHostLost === "recreate" && owed === undefined ? { recreate: true as const } : {}),
					},
				});
			},
			(current) => current.losing?.eventId === intent.eventId && losableOn(intent.hostId, current, intent.attempt),
		).catch((error: unknown) => {
			// Its record gone meanwhile: nothing to lose.
			if (error instanceof KantelError && error.code === "not_found") return undefined;
			throw error;
		});
		if (result === undefined) return;
		if ("moved" in result) {
			await finishLoss(result.moved);
			return;
		}
		const left = result.lost;
		// Not lost under it: settled by another caller, or deferred by a move or upgrade (both keep it); or no longer the
		// copy fenced (a later attempt of a create), when it goes.
		if (left.losing?.eventId === intent.eventId && left.moving === undefined && left.upgrading === undefined) {
			await dropLosing(sandbox.id, intent.eventId);
		}
	}

	/** Drops a loss's intent (`losing`), only while it is still the one with `eventId`. */
	async function dropLosing(sandboxId: string, eventId: string): Promise<void> {
		await store.sandboxes.update(sandboxId, (current) => {
			if (current.losing?.eventId !== eventId) return undefined;
			const { losing: _, ...rest } = current;
			return rest;
		});
	}

	/**
	 * Settles whatever of a sandbox's loss is begun and not finished: its intent (`settleLosing`), then `finishLoss`.
	 * `recreate` false (its delete): one to be made again on another host is recorded lost instead.
	 */
	async function settleLoss(sandbox: StoredSandbox, recreate = true): Promise<void> {
		if (sandbox.losing !== undefined) await settleLosing(sandbox);
		const latest = await store.sandboxes.get(sandbox.id);
		if (latest?.lostEvent !== undefined) await finishLoss(latest, recreate);
	}

	/**
	 * Finishes a sandbox's loss, the one path for all of it, as its record says it is still owed (`lostEvent`): its
	 * `sandbox.lost` event stored under the ID the record keeps (a retry writes over it rather than add another), its
	 * commands ended (its host can't be asked), and its automatic snapshots on the lost host forgotten, with the record's
	 * pointers to them, as the host deletes their bytes with it (`sandbox.delete`). Only then is the marker cleared: a
	 * failure anywhere leaves it, for a later loss pass, the host's return (`reportSandboxLost`) or its delete to finish.
	 * Each step may be done again.
	 */
	async function finishLoss(lost: StoredSandbox, recreate = true): Promise<void> {
		let sandbox = lost;
		let due = sandbox.lostEvent;
		if (due === undefined) return;
		// To be made again on another host: taken on there (`recreateLost`), or, where it can't be, lost saying why.
		if (due.recreate === true && recreate) {
			if (await recreateLost(sandbox, due)) return;
			const latest = await store.sandboxes.get(sandbox.id);
			if (latest?.lostEvent?.eventId !== due.eventId) return;
			sandbox = latest;
			due = latest.lostEvent;
		}
		const reason = due.reason ?? HOST_LOST_REASON;
		await emit(
			"sandbox.lost",
			sandbox.accountId,
			{ sandbox, data: { previousState: due.previousState, reason } },
			due.eventId,
		);
		const withoutStale = await endWithLostHost(sandbox, due.eventId);
		await store.sandboxes.update(sandbox.id, (current) => {
			if (current.lostEvent?.eventId !== due.eventId) return undefined;
			const { lostEvent: _, ...rest } = withoutStale(current);
			return rest;
		});
	}

	/**
	 * What a sandbox's loss (its `lostEvent`, `eventId`) ends, whether its loss stands or it is made again elsewhere: its
	 * commands (its host can't be asked), and its automatic snapshots on the lost host, forgotten with the record's
	 * pointers to them, as the host deletes their bytes with it (`sandbox.delete`). Each step may be done again. Answers
	 * the rule for those pointers, for the write that clears its marker to keep too.
	 *
	 * Its commands are only the lost machine's: those of its memory as `sandbox` (the lost record) has it
	 * (`memoryDropped.generation`) or before. A sandbox made again moves that generation on as it leaves `lost`
	 * (`recreateLost`), so a pass that read the lost record late never ends a command its replacement runs.
	 */
	async function endWithLostHost(
		sandbox: StoredSandbox,
		eventId: string,
	): Promise<(current: StoredSandbox) => StoredSandbox> {
		const generation = sandbox.memoryDropped?.generation ?? 0;
		const listed = (await store.commands.list({ sandboxId: sandbox.id, state: "running" })).filter(
			(command) => (command.memoryGeneration ?? 0) <= generation,
		);
		await killCommandsOf(sandbox.id, {
			listed,
			note: `kantel: killed: the sandbox was lost: ${HOST_LOST_REASON}\n`,
			reconcile: false,
		});
		// Only those on the lost host: one a move left on another keeps its record and its bytes; saved ones stay.
		const doomed = (await store.snapshots.list({ sandboxId: sandbox.id })).filter(
			(snapshot) =>
				snapshot.kind === "automatic" &&
				sandbox.hostId !== undefined &&
				refHost(hostRef(snapshot) ?? "") === sandbox.hostId,
		);
		// One rule for the record's pointers, kept by every write here as the record is then: none names a snapshot doomed
		// here, or one whose record is gone (a retry's, forgotten by the try it follows). They go before the records, and
		// once more with the marker, so no interruption or concurrent change between leaves one behind.
		const doomedIds = new Set(doomed.map((snapshot) => snapshot.id));
		const missing = new Set<string>();
		const stale = (id: string | undefined) => id !== undefined && (doomedIds.has(id) || missing.has(id));
		const withoutStale = (current: StoredSandbox): StoredSandbox => ({
			...current,
			...(stale(current.latestSnapshotId) ? { latestSnapshotId: undefined, latestSnapshotAt: undefined } : {}),
			...(stale(current.pausedSnapshotId) ? { pausedSnapshotId: undefined } : {}),
		});
		await store.sandboxes.update(sandbox.id, (current) =>
			current.lostEvent?.eventId !== eventId || (!stale(current.latestSnapshotId) && !stale(current.pausedSnapshotId))
				? undefined
				: withoutStale(current),
		);
		for (const snapshot of doomed) {
			await forgetSnapshot(snapshot);
			await releaseRef(snapshot);
		}
		const latest = await store.sandboxes.get(sandbox.id);
		for (const id of [latest?.latestSnapshotId, latest?.pausedSnapshotId]) {
			if (id !== undefined && (await store.snapshots.get(id)) === undefined) missing.add(id);
		}
		await store.sandboxes.update(sandbox.id, (current) =>
			current.lostEvent?.eventId !== eventId || (!stale(current.latestSnapshotId) && !stale(current.pausedSnapshotId))
				? undefined
				: withoutStale(current),
		);
		return withoutStale;
	}

	/** `ComputeService.reportSandboxLost`. */
	async function reportSandboxLost(hostId: string, sandboxId: string, placedFor?: number): Promise<boolean> {
		// The copy is its record's: on the host the record names, or (one naming no host yet) at the attempt placed here.
		const mine = (sandbox: StoredSandbox) =>
			sandbox.hostId !== undefined ? sandbox.hostId === hostId : attemptOf(sandbox, placedFor) !== undefined;
		for (let tries = 0; tries < 3; tries += 1) {
			const read = await store.sandboxes.get(sandboxId);
			if (read === undefined || read.state === "deleted" || read.state === "deleting") return true;
			const lost = read.state === "lost" || lostToDelete(read);
			if (lost && read.lostEvent === undefined) return true;
			// Made again on another host since it was lost here (`recreating`): this copy is no longer its record's.
			if (read.recreating?.hostId === hostId) return true;
			if (!lost) {
				// Another host's record, or a later attempt of a create (the copy is an earlier one's): it goes, unless a move
				// or upgrade under way still needs it.
				if (!mine(read)) return read.moving === undefined && read.upgrading === undefined;
				// Its own, deferred by a move or upgrade: kept, fenced, until that is settled.
				if (read.moving !== undefined || read.upgrading !== undefined) return false;
				// Its intent is there, as every fence has one; one gone meanwhile (dropped by a caller that found its host
				// back) is begun again, so the copy is never deleted while its record is not lost.
				// Under no `seenAt`: its fence is here already, and its host is back, so it never fences anew.
				if (read.losing === undefined && LOSABLE.includes(read.state)) {
					await intendLoss(
						hostId,
						sandboxId,
						read.hostId === undefined ? attemptOf(read, placedFor) : undefined,
						undefined,
					);
				}
			}
			const latest = await store.sandboxes.get(sandboxId);
			if (latest !== undefined) await settleLoss(latest);
		}
		// Not settled yet: the host keeps it, fenced, and its next heartbeat tries again.
		return false;
	}

	return {
		hostLostAfter,
		markLostHosts,
		settleLoss,
		finishLoss,
		endWithLostHost,
		reportSandboxLost,
	};
}
