/**
 * Evacuations: a host's sandboxes moved off it, a few at a time, by whichever gateway holds the evacuation's lease, and
 * where each got to. The moves themselves are the service's (`moveToHost`).
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError, placementReasonOf } from "@kantel/contracts";
import type { PersonPrincipal, Principal } from "./auth.ts";
import type { SandboxBackend } from "./backend.ts";
import type { HostRegistry } from "./host-registry.ts";
import { delay } from "./not-running.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import { LISTED_STATES } from "./sandbox-records.ts";
import type { ComputeStore, StoredEvacuation, StoredEvacuationSandbox, StoredHost, StoredSandbox } from "./store.ts";
import { messageOf, randomId, randomSlug } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type MemberRole = computeSchema.MemberRole;

/** What a move whose outcome can't be told yet answers. */
export const MOVE_OUTCOME_UNKNOWN =
	"The move's outcome can't be told yet: a host it used doesn't answer. The sandbox stays moving until Kantel " +
	"settles the move with its hosts, and is then on its new host, running, or stopped where it was";

/** What a move is refused with where no backend moves sandboxes. */
export const MOVE_UNSUPPORTED = "This deployment's hosts don't move sandboxes between them";

/** What an evacuation's move is refused with when its sandbox has left the host meanwhile: reconciled as moved. */
export const MOVED_ELSEWHERE = "The sandbox has left the host being evacuated";
/** How many sandboxes a host's evacuation moves at once (docs/design/disk-store.md, "Draining a host"). */
const EVACUATION_MOVES = 2;
/** How long an evacuation's gateway holds it without saying so before another (the sweep) takes it on. */
export const EVACUATION_LEASE_MS = 60_000;
/** How often an evacuation's gateway says it still holds it. */
const EVACUATION_HEARTBEAT_MS = 15_000;
/** How long an evacuation's gateway waits before it looks at the host again, when no move of its has ended. */
const EVACUATION_TICK_MS = 2_000;
/** How many of a sandbox's moves may end with no answer (their gateway gone) before an evacuation gives it up. */
const EVACUATION_ATTEMPTS = 3;
/** The states a sandbox on a draining host is moved off from; one starting or stopping waits until it is in one. */
const EVACUABLE: ReadonlySet<computeSchema.SandboxState> = new Set(["running", "stopped", "paused"]);

/** An evacuation's counts and state, as the host's summary and its own view have them. */
export function evacuationProgress(evacuation: StoredEvacuation): computeSchema.HostEvacuationProgress {
	const count = (state: StoredEvacuationSandbox["state"]) =>
		evacuation.sandboxes.filter((item) => item.state === state).length;
	return {
		state: evacuation.state,
		...(evacuation.reason === undefined ? {} : { reason: evacuation.reason }),
		startedAt: evacuation.startedAt,
		...(evacuation.endedAt === undefined ? {} : { endedAt: evacuation.endedAt }),
		moved: count("moved"),
		remaining: count("waiting") + count("moving"),
		skipped: count("skipped"),
		failed: count("failed"),
	};
}

type EvacuationRoutes =
	| "startHostEvacuation"
	| "getHostEvacuation"
	| "startAccountHostEvacuation"
	| "getAccountHostEvacuation";

export type EvacuationHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, EvacuationRoutes>;

export interface EvacuationsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing">;
	readonly hosts: Pick<HostRegistry, "accountHostFor" | "connectedHosts" | "ensureHosts" | "hostFor">;
	readonly access: Pick<SandboxAccess, "canSee">;
	/** Drains the host, as `updateHost` does. */
	readonly changeHost: (host: StoredHost, body: { readonly draining: boolean }) => Promise<unknown>;
	readonly moveToHost: (
		principal: Principal,
		role: MemberRole,
		sandboxId: string,
		body: computeSchema.MoveSandboxBody,
		settled?: boolean,
		from?: string,
	) => Promise<StoredSandbox>;
	/** Asks the deployment to wake at a time, for a gateway to carry it on should this one go. */
	readonly wake: (at: number) => Promise<void>;
}

export interface Evacuations {
	readonly handlers: EvacuationHandlers;
	/** The evacuations this gateway is carrying on now. */
	readonly evacuating: { has(hostId: string): boolean };
	carryOnEvacuation(hostId: string): Promise<void>;
	settleEndedEvacuation(evacuation: StoredEvacuation): Promise<StoredEvacuation | undefined>;
}

export function createEvacuations(options: EvacuationsOptions): Evacuations {
	const { store, backend, now, changeHost, moveToHost, wake } = options;
	const { closed, keepGoing } = options.work;
	const { accountHostFor, connectedHosts, ensureHosts, hostFor } = options.hosts;
	const { canSee } = options.access;

	// Evacuations: every sandbox moved off a draining host (docs/design/disk-store.md, "Draining a host").

	/** The hosts whose evacuation this gateway is carrying on. */
	const evacuating = new Set<string>();

	const evacuationDone = (item: StoredEvacuationSandbox) =>
		item.state === "moved" || item.state === "skipped" || item.state === "failed";

	/**
	 * An evacuation as the API answers it. Each sandbox is named only to a caller who may see it now: the deployment's
	 * super-admin (`everyName`), else one who may see its record as it is (`canSee`, in the account where they have
	 * `role`); one gone is judged as it was when taken. One moving says where its move has got, read from its record.
	 */
	async function evacuationView(
		principal: Principal,
		evacuation: StoredEvacuation,
		everyName: boolean,
		role?: MemberRole,
	): Promise<computeSchema.HostEvacuation> {
		const sandboxes = await Promise.all(
			evacuation.sandboxes.map(async (item): Promise<computeSchema.HostEvacuationSandbox> => {
				const record = item.state === "moving" || !everyName ? await store.sandboxes.get(item.sandboxId) : undefined;
				const phase = item.state === "moving" ? record?.moving?.phase : undefined;
				// Its record as it is now, deleted or not; only one gone altogether is judged as it was, and never to a key
				// held to some sandboxes.
				const named =
					everyName ||
					(record !== undefined
						? role !== undefined && (await canSee(principal, record, role))
						: !(principal.kind === "key" && principal.limits.sandboxIds !== undefined) &&
							(item.visibility !== "private" || item.ownerUserId === principal.userId));
				return {
					sandboxId: item.sandboxId,
					...(named && item.name !== undefined ? { name: item.name } : {}),
					type: item.type,
					state: item.state,
					...(phase === undefined ? {} : { phase }),
					...(item.hostId === undefined ? {} : { hostId: item.hostId }),
					...(item.keptMemory === undefined ? {} : { keptMemory: item.keptMemory }),
					...(item.reason === undefined ? {} : { reason: item.reason }),
				};
			}),
		);
		return { hostId: evacuation.id, ...evacuationProgress(evacuation), sandboxes };
	}

	/** A host's last evacuation, `not_found` when it has had none. */
	async function evacuationOf(
		principal: Principal,
		hostId: string,
		everyName: boolean,
		role?: MemberRole,
	): Promise<computeSchema.HostEvacuation> {
		const read = await store.evacuations.get(hostId);
		if (read === undefined) throw new KantelError("not_found", "The host has had no evacuation");
		const evacuation = (await settleEndedEvacuation(read)) ?? read;
		return evacuationView(principal, evacuation, everyName, role);
	}

	/**
	 * `POST /hosts/{hostId}/evacuation`: drains the host, where it isn't draining, and begins moving every sandbox off
	 * it, carried on in the background (`carryOnEvacuation`) by this gateway, and should it go, by the sweep's. The one
	 * running already is answered as it is; one that has ended is begun again, with what is on the host now.
	 */
	async function startEvacuation(
		principal: Principal,
		host: StoredHost,
		everyName: boolean,
		role?: MemberRole,
	): Promise<computeSchema.HostEvacuation> {
		if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
		if (backend.move === undefined) throw new KantelError("not_supported", MOVE_UNSUPPORTED);
		const running = await store.evacuations.get(host.id);
		if (running?.state === "running") return evacuationView(principal, running, everyName, role);
		if (!(await connectedHosts()).has(host.id)) {
			throw new KantelError("unavailable", "The host isn't connected: move its sandboxes off once it is back");
		}
		// Drained first, so no new sandbox lands on it as its sandboxes go.
		if (host.state !== "draining") await changeHost(host, { draining: true });
		// Its sandboxes listed as it begins, so the answer has them: written with the record, before any gateway holds it.
		const sandboxes = (await store.sandboxes.list({ hostId: host.id }, { state: LISTED_STATES })).flatMap((sandbox) => {
			const item = evacuationSandboxOf(host.id, undefined, sandbox, false);
			return item === undefined ? [] : [item];
		});
		const fresh: StoredEvacuation = {
			id: host.id,
			run: randomId("evac"),
			state: "running",
			startedAt: now(),
			by: {
				userId: principal.userId,
				superAdmin: everyName,
				...(principal.kind === "key"
					? { scopes: [...principal.scopes] }
					: principal.token?.scopes === undefined
						? {}
						: { scopes: [...principal.token.scopes] }),
			},
			sandboxes,
		};
		// One at a time: of two calls at once, one begins it and the other answers it.
		const begun =
			((await store.evacuations.insert(fresh))
				? fresh
				: await store.evacuations.update(host.id, (current) => (current.state === "running" ? undefined : fresh))) ??
			(await store.evacuations.get(host.id));
		if (begun === undefined) throw new KantelError("conflict", "The host's evacuation changed as it began; try again");
		keepGoing(carryOnEvacuation(host.id));
		return evacuationView(principal, begun, everyName, role);
	}

	/**
	 * Writes an evacuation's sandboxes as `change` makes them from the record as it is now, only while it is the run
	 * `run`: a write never lands on a later evacuation of the host. With `token`, only while that lease holds it, running,
	 * so a gateway that lost it (its lease run out, another taking it on) looks and begins moves no more; without, a
	 * move's outcome, which lands whoever holds it, and after it ended (undrained as the move went on).
	 */
	function changeEvacuation(
		hostId: string,
		run: string,
		change: (sandboxes: readonly StoredEvacuationSandbox[]) => readonly StoredEvacuationSandbox[] | undefined,
		token?: string,
	): Promise<StoredEvacuation | undefined> {
		return store.evacuations.update(hostId, (current) => {
			if (current.run !== run) return undefined;
			if (
				token !== undefined &&
				(current.state !== "running" || current.lease?.token !== token || current.lease.until <= now())
			) {
				return undefined;
			}
			const sandboxes = change(current.sandboxes);
			return sandboxes === undefined ? undefined : { ...current, sandboxes };
		});
	}

	/** One sandbox of an evacuation as its record is now (`undefined`: gone, so it is left out). */
	function evacuationSandboxOf(
		hostId: string,
		item: StoredEvacuationSandbox | undefined,
		sandbox: StoredSandbox | undefined,
		ours: boolean,
	): StoredEvacuationSandbox | undefined {
		if (sandbox === undefined || sandbox.state === "deleted" || sandbox.state === "deleting") return undefined;
		const base: StoredEvacuationSandbox = item ?? {
			sandboxId: sandbox.id,
			accountId: sandbox.accountId,
			...(sandbox.name === undefined ? {} : { name: sandbox.name }),
			type: sandbox.type,
			visibility: sandbox.visibility,
			ownerUserId: sandbox.ownerUserId,
			state: "waiting",
		};
		if (item !== undefined && evacuationDone(item)) return item;
		// Its move is this gateway's: its outcome is written as it ends.
		if (ours) return base;
		// Moved, by this evacuation or by anyone.
		if (sandbox.hostId !== hostId && sandbox.moving === undefined) {
			return {
				...base,
				state: "moved",
				...(sandbox.hostId === undefined ? {} : { hostId: sandbox.hostId }),
				keptMemory: sandbox.moved?.keptMemory ?? false,
				...(sandbox.moved?.restartReason === undefined ? {} : { reason: sandbox.moved.restartReason }),
			};
		}
		// A move under way, this evacuation's (its gateway gone, for the sweep to settle) or anyone's: waited for.
		if (sandbox.moving !== undefined) return { ...base, state: "moving" };
		const waiting = (from: StoredEvacuationSandbox): StoredEvacuationSandbox => {
			if (sandbox.type !== "microvm") {
				return { ...from, state: "skipped", reason: "An isolate doesn't move to another host" };
			}
			if (sandbox.hostPin !== undefined) {
				return { ...from, state: "skipped", reason: "It's kept to this host: its create named the host" };
			}
			if (sandbox.state === "error") {
				return { ...from, state: "skipped", reason: "It's in error: recover or delete it, then move it" };
			}
			return { ...from, state: "waiting" };
		};
		// This evacuation's move of it, ended with no answer to its gateway (gone): tried again, a few times.
		if (base.state === "moving") {
			const attempts = (base.attempts ?? 0) + 1;
			if (attempts >= EVACUATION_ATTEMPTS) {
				return {
					...base,
					attempts,
					state: "failed",
					reason: `Its move was cut short ${attempts} times; it's where it was`,
				};
			}
			const { claim: _claim, ...unclaimed } = base;
			return waiting({ ...unclaimed, attempts });
		}
		return waiting(base);
	}

	/**
	 * Looks at an evacuation's host again, and writes its sandboxes as they are now (`evacuationSandboxOf`): each on it,
	 * in the order the store has them, those it had that are elsewhere now, and those gone left out. `ours` are this
	 * gateway's moves under way; written only while its lease (`token`) holds it.
	 */
	async function lookAtEvacuation(
		hostId: string,
		run: string,
		token: string,
		ours: ReadonlySet<string>,
	): Promise<StoredEvacuation | undefined> {
		const read = await store.evacuations.get(hostId);
		if (read === undefined || read.run !== run || read.state !== "running") return undefined;
		const onHost = await store.sandboxes.list({ hostId }, { state: LISTED_STATES });
		const records = new Map(onHost.map((sandbox) => [sandbox.id, sandbox]));
		for (const item of read.sandboxes) {
			if (!records.has(item.sandboxId) && !evacuationDone(item)) {
				const elsewhere = await store.sandboxes.get(item.sandboxId);
				if (elsewhere !== undefined) records.set(item.sandboxId, elsewhere);
			}
		}
		return changeEvacuation(
			hostId,
			run,
			(sandboxes) => {
				const known = new Set(sandboxes.map((item) => item.sandboxId));
				const kept = sandboxes.flatMap((item) => {
					if (evacuationDone(item)) return [item];
					const next = evacuationSandboxOf(hostId, item, records.get(item.sandboxId), ours.has(item.sandboxId));
					return next === undefined ? [] : [next];
				});
				const added = onHost.flatMap((sandbox) => {
					if (known.has(sandbox.id)) return [];
					const next = evacuationSandboxOf(hostId, undefined, sandbox, false);
					return next === undefined ? [] : [next];
				});
				return [...kept, ...added];
			},
			token,
		);
	}

	/** Ends an evacuation as `state`, said `reason`, its lease let go. */
	async function endEvacuation(
		hostId: string,
		run: string,
		token: string,
		state: "done" | "failed" | "stopped",
		reason?: string,
	): Promise<void> {
		await store.evacuations.update(hostId, (current) => {
			// Only by the gateway holding it: one that lost it never ends another's.
			if (current.run !== run || current.state !== "running") return undefined;
			if (current.lease?.token !== token || current.lease.until <= now()) return undefined;
			const { lease: _lease, ...rest } = current;
			return { ...rest, state, ...(reason === undefined ? {} : { reason }), endedAt: now() };
		});
	}

	/**
	 * The person an evacuation's moves are made as: who began it, with the rights they began it with, held to the scopes
	 * of the key or personal access token they began it with (a move that would set up repositories needs `exec`).
	 */
	async function evacuatorOf(evacuation: StoredEvacuation): Promise<PersonPrincipal> {
		const user = await store.users.get(evacuation.by.userId);
		const { scopes } = evacuation.by;
		return {
			kind: "person",
			userId: evacuation.by.userId,
			name: user?.name ?? "",
			superAdmin: evacuation.by.superAdmin,
			personalAccountId: user?.personalAccountId ?? "",
			...(scopes === undefined
				? {}
				: {
						token: {
							id: `evacuation-${evacuation.run}`,
							name: "Host evacuation",
							scopes: [...scopes],
							expiresAt: Number.MAX_SAFE_INTEGER,
						},
					}),
		};
	}

	/**
	 * What a move's failure makes of its sandbox in an evacuation: `skipped` where it can't move at all (no other host in
	 * its pool takes it, the account is at its limit, its hosts don't move sandboxes), `waiting` again where it changed
	 * under the move (tried again, a few times), `failed` where the move began and was rolled back. Undefined where its
	 * outcome isn't known yet: it is still moving, and looked at again.
	 */
	function evacuationOutcome(
		item: StoredEvacuationSandbox,
		error: unknown,
	): Pick<StoredEvacuationSandbox, "state" | "reason" | "attempts"> | undefined {
		const reason = messageOf(error);
		if (!(error instanceof KantelError)) return { state: "failed", reason };
		// Not known yet, or moved by another call: looked at again, from its record.
		if (error.message === MOVE_OUTCOME_UNKNOWN || error.message === MOVED_ELSEWHERE) return undefined;
		if (
			placementReasonOf(error) !== undefined ||
			error.code === "exhausted" ||
			error.code === "not_supported" ||
			error.code === "invalid" ||
			error.code === "forbidden"
		) {
			return { state: "skipped", reason };
		}
		if (error.code === "conflict") {
			const attempts = (item.attempts ?? 0) + 1;
			return attempts >= EVACUATION_ATTEMPTS ? { state: "failed", reason, attempts } : { state: "waiting", attempts };
		}
		return { state: "failed", reason };
	}

	/**
	 * Moves one sandbox off an evacuation's host as a move does by default, only while it is still there, and writes what
	 * became of it on its claim (`claim`): never on a later claim of it, whoever holds the evacuation then.
	 */
	async function moveOff(
		hostId: string,
		run: string,
		claim: string,
		sandboxId: string,
		evacuator: PersonPrincipal,
	): Promise<void> {
		const ours = (item: StoredEvacuationSandbox) =>
			item.sandboxId === sandboxId && item.state === "moving" && item.claim === claim;
		let ended: (item: StoredEvacuationSandbox) => Partial<StoredEvacuationSandbox> | undefined;
		try {
			const moved = await moveToHost(evacuator, "admin", sandboxId, {}, false, hostId);
			const outcome: Partial<StoredEvacuationSandbox> =
				moved.hostId !== undefined && moved.hostId !== hostId
					? {
							state: "moved",
							hostId: moved.hostId,
							keptMemory: moved.moved?.keptMemory ?? false,
							...(moved.moved?.restartReason === undefined ? {} : { reason: moved.moved.restartReason }),
						}
					: { state: "failed", reason: "It's still on this host" };
			ended = () => outcome;
		} catch (error) {
			ended = (item) => evacuationOutcome(item, error);
		}
		await changeEvacuation(hostId, run, (sandboxes) =>
			sandboxes.map((item) => {
				if (!ours(item)) return item;
				const outcome = ended(item);
				if (outcome === undefined) return item;
				const { claim: _claim, ...rest } = item;
				return { ...rest, ...outcome };
			}),
		);
	}

	/**
	 * Settles the sandboxes an evacuation that has ended left `moving` (its moves inherited from a gateway gone, or under
	 * way as its host was revoked), from their records: one moving still is left for later, one elsewhere has moved,
	 * and one still on the host failed. Answers what was written, if anything.
	 */
	async function settleEndedEvacuation(evacuation: StoredEvacuation): Promise<StoredEvacuation | undefined> {
		if (evacuation.state === "running") return undefined;
		const moving = evacuation.sandboxes.filter((item) => item.state === "moving");
		if (moving.length === 0) return undefined;
		const records = new Map<string, StoredSandbox | undefined>();
		for (const item of moving) records.set(item.sandboxId, await store.sandboxes.get(item.sandboxId));
		return changeEvacuation(evacuation.id, evacuation.run, (sandboxes) => {
			let changed = false;
			const next = sandboxes.map((item): StoredEvacuationSandbox => {
				if (item.state !== "moving") return item;
				const sandbox = records.get(item.sandboxId);
				if (sandbox?.moving !== undefined) return item;
				changed = true;
				const { claim: _claim, ...rest } = item;
				if (sandbox !== undefined && sandbox.hostId !== evacuation.id && sandbox.state !== "deleted") {
					return {
						...rest,
						state: "moved",
						...(sandbox.hostId === undefined ? {} : { hostId: sandbox.hostId }),
						keptMemory: sandbox.moved?.keptMemory ?? false,
						...(sandbox.moved?.restartReason === undefined ? {} : { reason: sandbox.moved.restartReason }),
					};
				}
				return { ...rest, state: "failed", reason: "Its move didn't finish; it's where it was" };
			});
			return changed ? next : undefined;
		});
	}

	/**
	 * Carries on a host's evacuation, holding it (`lease`, said every `EVACUATION_HEARTBEAT_MS`) so one gateway at a
	 * time does. Each look at the host (`lookAtEvacuation`) takes in what changed, then up to `EVACUATION_MOVES` moves
	 * are under way at once, counting those it finds moving that it didn't begin (a gateway gone, settled by the sweep).
	 * It ends once each sandbox has moved, been skipped or failed, or as the host is undrained (`stopped`, once every move
	 * under way has ended, those taken on included) or revoked (`failed`, once its own have; the rest are settled after,
	 * `settleEndedEvacuation`). While the host isn't connected, it waits. A gateway that dies leaves it held until its lease runs out, and the
	 * sweep then carries it on.
	 */
	async function carryOnEvacuation(hostId: string): Promise<void> {
		if (evacuating.has(hostId)) return;
		const token = randomSlug(12);
		const claimed = await store.evacuations.update(hostId, (current) =>
			current.state !== "running" || (current.lease !== undefined && current.lease.until > now())
				? undefined
				: { ...current, lease: { token, until: now() + EVACUATION_LEASE_MS } },
		);
		if (claimed === undefined) return;
		evacuating.add(hostId);
		// Should this gateway go, another takes it on once this lease runs out.
		wake(claimed.lease?.until ?? now() + EVACUATION_LEASE_MS).catch((error: unknown) =>
			console.error("kantel: could not schedule evacuation wake", error),
		);
		const { run } = claimed;
		let held = true;
		const heartbeat = setInterval(() => {
			store.evacuations
				.update(hostId, (current) =>
					current.lease?.token === token && current.state === "running"
						? { ...current, lease: { token, until: now() + EVACUATION_LEASE_MS } }
						: undefined,
				)
				.then((written) => {
					if (written === undefined) held = false;
				})
				.catch(() => undefined);
		}, EVACUATION_HEARTBEAT_MS);
		(heartbeat as { unref?: () => void }).unref?.();
		const moves = new Map<string, Promise<void>>();
		try {
			const evacuator = await evacuatorOf(claimed);
			// Why it is ending (undrained, revoked): no move begins after, and it ends once those under way have.
			let stopping: { readonly state: "stopped" | "failed"; readonly reason: string } | undefined;
			while (!closed.aborted && held) {
				const host = (await ensureHosts()).find((known) => known.id === hostId);
				if (host === undefined || host.state === "revoked") {
					stopping = { state: "failed", reason: "The host was revoked" };
				} else if (host.state !== "draining") {
					stopping ??= { state: "stopped", reason: "The host was undrained" };
				}
				const looked = await lookAtEvacuation(hostId, run, token, new Set(moves.keys()));
				if (looked === undefined || looked.lease?.token !== token) return;
				// Under way: those its record has moving (this gateway's, and any it took on from one gone), and this one's.
				const underWay = new Set([
					...looked.sandboxes.filter((item) => item.state === "moving").map((item) => item.sandboxId),
					...moves.keys(),
				]);
				if (stopping !== undefined) {
					// A revoked host's moves may never settle: they are settled after it ends (`settleEndedEvacuation`).
					if (moves.size === 0 && (underWay.size === 0 || stopping.state === "failed")) {
						await endEvacuation(hostId, run, token, stopping.state, stopping.reason);
						return;
					}
				} else if (underWay.size === 0 && looked.sandboxes.every(evacuationDone)) {
					await endEvacuation(
						hostId,
						run,
						token,
						looked.sandboxes.some((item) => item.state === "failed") ? "failed" : "done",
					);
					return;
				} else if ((await connectedHosts()).has(hostId)) {
					let free = EVACUATION_MOVES - underWay.size;
					for (const item of looked.sandboxes) {
						if (free <= 0 || !held || closed.aborted) break;
						if (item.state !== "waiting") continue;
						const sandbox = await store.sandboxes.get(item.sandboxId);
						if (
							sandbox === undefined ||
							sandbox.hostId !== hostId ||
							!EVACUABLE.has(sandbox.state) ||
							sandbox.moving !== undefined ||
							sandbox.upgrading !== undefined
						) {
							continue;
						}
						// Claimed under the lease, and only while fewer than two are moving as the record is now.
						const claim = randomSlug(10);
						const marked = await changeEvacuation(
							hostId,
							run,
							(sandboxes) =>
								sandboxes.some((other) => other.sandboxId === item.sandboxId && other.state === "waiting") &&
								sandboxes.filter((other) => other.state === "moving").length < EVACUATION_MOVES
									? sandboxes.map((other) =>
											other.sandboxId === item.sandboxId ? { ...other, state: "moving" as const, claim } : other,
										)
									: undefined,
							token,
						);
						if (marked === undefined) continue;
						free--;
						const move = moveOff(hostId, run, claim, item.sandboxId, evacuator)
							.catch(() => undefined)
							.finally(() => moves.delete(item.sandboxId));
						moves.set(item.sandboxId, move);
					}
				}
				const tick = delay(EVACUATION_TICK_MS);
				await Promise.race([tick.done, ...moves.values()]);
				tick.cancel();
			}
		} finally {
			clearInterval(heartbeat);
			evacuating.delete(hostId);
			// Let go, so another gateway may take it on at once (a move of this one's still under way is waited for there).
			await store.evacuations
				.update(hostId, (current) => {
					if (current.lease?.token !== token) return undefined;
					const { lease: _lease, ...rest } = current;
					return rest;
				})
				.catch(() => undefined);
		}
	}

	const handlers: EvacuationHandlers = {
		startHostEvacuation: async (principal, { params }) =>
			startEvacuation(principal, await hostFor(principal, params.hostId), true),

		getHostEvacuation: async (principal, { params }) =>
			evacuationOf(principal, (await hostFor(principal, params.hostId)).id, true),

		startAccountHostEvacuation: async (principal, { params }) => {
			const { host, acting } = await accountHostFor(principal, params.hostId, "account:admin");
			return startEvacuation(principal, host, false, acting.role);
		},

		getAccountHostEvacuation: async (principal, { params }) => {
			const { host, acting } = await accountHostFor(principal, params.hostId, "account:read");
			return evacuationOf(principal, host.id, false, acting.role);
		},
	};

	return { handlers, evacuating, carryOnEvacuation, settleEndedEvacuation };
}
