/**
 * What hosts say of the sandboxes on them, in their hellos and events: applied to their placements, and passed on to
 * the compute plane (their bases, guest health, and exits nobody asked for).
 */
import { type Clock, KantelError } from "@kantel/contracts";
import { type OnHost, TEMPLATE_BUILD_TIMEOUT_MS } from "./checked-calls.ts";
import type { LinkedCompute } from "./compute-link.ts";
import { eachOf } from "./each-of.ts";
import type { HostLink } from "./host-links.ts";
import type { LeftCopies } from "./left-copies.ts";
import { createPendingReports, type HostReport, type PendingReports } from "./pending-reports.ts";
import { asReported, madeFor, type PlacementRecords, samePlacement } from "./placement-records.ts";
import { HOST_FEATURES, type HostEvent, type HostFacts, HostMethods, type HostSandbox } from "./protocol.ts";
import { createReportTurns } from "./report-turns.ts";
import { type HostRecord, type HostStore, isLeftover, type PlacementRecord, type SaidOn } from "./store.ts";

/** How often a host still making a sandbox its hello named is asked what came of it (`followStarting`). */
const STARTING_POLL_MS = 1_000;
/** A sandbox ID Kantel could have placed (`placing.ts`): a host that names any other names none of its own. */
const SANDBOX_ID_MOST = 63;

export interface SandboxReportsOptions {
	readonly store: HostStore;
	readonly onHost: OnHost;
	readonly applyReport: PlacementRecords["applyReport"];
	readonly forgetPlacement: LeftCopies["forgetPlacement"];
	readonly compute: LinkedCompute;
	/** The connection a host is on here now, or was last. */
	readonly linkOf: (hostId: string) => HostLink | undefined;
	/** Whether that is still its last, whenever the answer is called: known too of one a gateway from before `SaidOn` has. */
	readonly stillHolds: (hostId: string) => () => Promise<boolean>;
	/** Aborted as the service closes. */
	readonly closing: Pick<AbortController, "signal">;
	/** Resolves after `ms`, or at once when the service closes. */
	readonly pauseUnlessClosed: (ms: number) => Promise<void>;
	readonly clock: Clock;
	readonly log: (message: string) => void;
	readonly report: (work: Promise<unknown>) => void;
}

/** What a hello is taken with, made as it comes (`onHello`). */
export interface HelloReports {
	/** When it came. All it says is of then, however much later it is written: its host's events since are newer. */
	readonly at: number;
	/** Whether the host has said no other hello here since. Any other says all of this one's again. */
	isLast(): boolean;
	/** What its connection has said that is still to be taken: its own, and its events' from then on. */
	readonly pending: PendingReports;
	/** The exits its host's earlier connections said here that are still being taken. */
	readonly exitsBefore: readonly Promise<void>[];
}

/** What is taken of a sandbox as its host says it. */
interface SaidOfSandbox {
	readonly id: string;
	readonly state: string;
	readonly size?: string | undefined;
	readonly tier?: string | undefined;
	readonly admission?: string | undefined;
	readonly base?: string | undefined;
	readonly baseAt?: number | undefined;
	/** Its guest's health, when the host says one, why in words, and when it last changed. */
	readonly health?: string | undefined;
	readonly healthReason?: string | undefined;
	readonly healthAt?: number | undefined;
	/**
	 * Why its machine there ended without Kantel asking, in the host's words: it is `stopped` or `error` with an `error`. A
	 * stop Kantel asked for clears the error, so it has none; every exit the host didn't cause by a call (its memory guard,
	 * an OOM kill, a crash, its restart) has one.
	 */
	readonly exit?: string | undefined;
}

/** `value` where it is some text, at most `most` characters of it. */
const textOf = (value: unknown, most: number): string | undefined =>
	typeof value === "string" && value !== "" ? value.slice(0, most) : undefined;
const timeOf = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

/**
 * Only what is used, each part of a length Kantel chose: a host may be anyone's, and this is kept until it is taken, where
 * the message it came in is not.
 */
const saidOf = (
	sandbox: { readonly [field in keyof HostSandbox]?: unknown },
	id: string,
	state: string,
): SaidOfSandbox => ({
	id,
	state: state.slice(0, 40),
	size: textOf(sandbox.size, 100),
	tier: textOf(sandbox.tier, 40),
	admission: textOf(sandbox.admission, 100),
	base: textOf(sandbox.base, 1000),
	baseAt: typeof sandbox.baseAt === "number" && sandbox.baseAt > 0 ? sandbox.baseAt : undefined,
	health: textOf(sandbox.health, 40),
	healthReason: textOf(sandbox.healthReason, 1000),
	healthAt: timeOf(sandbox.healthAt),
	exit:
		(state === "stopped" || state === "error") && typeof sandbox.error === "string" && sandbox.error.trim() !== ""
			? textOf(sandbox.error, 1000)
			: undefined,
});

export interface SandboxReports {
	/**
	 * Takes a hello's `sandboxes`, from the host with `facts`, stored as `reported` with the connection it came on. Answers
	 * those with no placement there (`held`), and the copies left there of sandboxes deleted since (`leftovers`). Rejects,
	 * changing no placement, once that connection isn't the host's last (`heldStill`, and `SaidOn` in each write).
	 */
	reconcile(
		hostId: string,
		sandboxes: readonly HostSandbox[],
		facts: HostFacts,
		reported: HostRecord,
		heldStill: () => Promise<boolean>,
		came: HelloReports,
	): Promise<{ readonly held: Map<string, HostSandbox>; readonly leftovers: ReadonlySet<string> }>;
	onEvent(hostId: string, event: HostEvent): void;
	/**
	 * A host's hello has come: what an earlier connection left to be taken isn't any more. Called as each comes, before
	 * anything is waited for, so the last to come is the last here however long an earlier one takes to be reconciled.
	 */
	onHello(hostId: string): HelloReports;
	/** Takes again what couldn't be of the host's last hello, and of its events since. */
	onHeartbeat(hostId: string): void;
	/** Nothing it said is kept: its next hello says it again. */
	onDisconnected(hostId: string): void;
	/**
	 * Asks a placement's host what it has of its sandbox now, and records it on that placement, answered as it is then (the
	 * size its host made, where that isn't the one admitted): `none` where it has none, or is revoked and never says, and
	 * the placement is `lost`. `unsure`, recording nothing, where the placement has changed since it was read as given (a
	 * newer report than this answer, or another attempt's), and where a host that can't say what it is still making
	 * (`HOST_FEATURES.making`) has none before `noneFrom`. Rejects while the host can't be asked.
	 */
	ask(
		placement: PlacementRecord,
		options?: { readonly timeoutMs?: number; readonly noneFrom?: number },
	): Promise<{ readonly sandbox: HostSandbox; readonly placement: PlacementRecord } | "none" | "unsure">;
	/** Follows what the host's hello said it was still making. */
	onWelcomed(hostId: string): void;
	/** Settles once the events of a sandbox that have come here are applied to its placement. */
	eventsApplied(sandboxId: string): Promise<void> | undefined;
}

export function createSandboxReports(options: SandboxReportsOptions): SandboxReports {
	const {
		store,
		onHost,
		applyReport,
		forgetPlacement,
		compute,
		linkOf,
		stillHolds,
		closing,
		pauseUnlessClosed,
		clock,
		log,
		report,
	} = options;

	/**
	 * Each host's events here whose exit is being told of whatever run its sandbox has (`onEvent`). Its next hello waits
	 * for them, as no later run can begin until that is taken.
	 */
	const exitsReporting = new Map<string, Set<Promise<void>>>();
	/**
	 * Hosts' events still being applied to their placement, by sandbox. A delete is answered here once they are, so none is
	 * left to be taken for word on what is placed there next; and one whose answer was lost judges from the placement then
	 * whether its host said it was done (`sandboxes.delete`).
	 */
	const eventsApplying = new Map<string, Promise<void>>();
	const ask: SandboxReports["ask"] = async (placement, { timeoutMs, noneFrom } = {}) => {
		const { sandboxId, hostId } = placement;
		// Its answer is of any moment since: what a gateway asks of the host meanwhile isn't in it.
		const askedAt = clock.now();
		const host = await store.getHost(hostId);
		const answer =
			host === undefined || host.revoked
				? undefined
				: await onHost<HostSandbox>(
						hostId,
						HostMethods.get,
						{ sandboxId },
						timeoutMs === undefined ? undefined : { timeoutMs },
						host,
					).catch((error: unknown) => {
						if (error instanceof KantelError && error.code === "not_found") return undefined;
						throw error;
					});
		const sandbox = answer !== undefined && madeFor(placement, answer) ? answer : undefined;
		if (
			sandbox === undefined &&
			host !== undefined &&
			!host.revoked &&
			host.facts?.features?.includes(HOST_FEATURES.making) !== true &&
			noneFrom !== undefined &&
			clock.now() < noneFrom
		) {
			return "unsure";
		}
		const recorded = await store.updatePlacement(
			sandboxId,
			(latest) => {
				const current =
					samePlacement(latest, placement) &&
					latest.updatedAt === placement.updatedAt &&
					latest.state === placement.state &&
					latest.fenced === undefined;
				return current ? asReported(latest, sandbox ?? { state: "lost" }, host, askedAt) : undefined;
			},
			// An answer that came on a later connection than the one it was on as it was asked: that one's hello says more.
			host === undefined ? undefined : { hostId, connection: host.connection },
		);
		if (recorded === undefined) return "unsure";
		return sandbox === undefined ? "none" : { sandbox, placement: recorded };
	};

	/** What each host's hello named that was made for a placement gone since, deleted once it is welcomed. */
	const straysOn = new Map<string, HostSandbox[]>();
	/** The placements each host's hello said it was still making, followed once it is welcomed (`followStarting`). */
	const startingOn = new Map<string, PlacementRecord[]>();
	/**
	 * What came of a create or fork its host was still making as it said hello: the host carries it on past the link it was
	 * asked on, and one that fails then is said to nobody (the gateway that asked may have gone). Its host is asked, which
	 * answers once it is made; one it then doesn't have is `lost`, as one missing from its hello is. Only while the
	 * placement the hello found is still `starting`, and only while the host stays: its next hello starts again.
	 */
	const followStarting = async (found: PlacementRecord): Promise<void> => {
		while (!closing.signal.aborted) {
			const placement = await store.getPlacement(found.sandboxId);
			if (
				placement === undefined ||
				!samePlacement(placement, found) ||
				placement.state !== "starting" ||
				placement.fenced !== undefined
			) {
				return;
			}
			try {
				await ask(placement, { timeoutMs: TEMPLATE_BUILD_TIMEOUT_MS });
			} catch {
				return;
			}
			await pauseUnlessClosed(STARTING_POLL_MS);
		}
	};

	/** What each host connected here has said that is still to be taken. Each hello has its own, from when it comes. */
	const pendingOn = new Map<string, PendingReports>();
	const turns = createReportTurns();
	/** Whether the connection a host is on here now is still its last here, whenever the answer is called. */
	const lastOn = (hostId: string) => {
		const link = linkOf(hostId);
		return () => linkOf(hostId) === link;
	};
	const pendingOf = (hostId: string) =>
		createPendingReports(
			({ sandboxId }, error, kept) => {
				const why = error instanceof Error ? error.message : String(error);
				const then = kept ? ", to be tried again" : "";
				log(`[hosts] couldn't report what host ${hostId} said of sandbox ${sandboxId}${then}: ${why}`);
			},
			{ hostId, isLast: lastOn(hostId), turns, helloTaken: linkOf(hostId)?.taken },
		);

	/** Whether `placement` is still the one that was said of, as `says` it, on the connection it was said on (`heldStill`). */
	const standing =
		(placement: PlacementRecord, heldStill: () => Promise<boolean>, says: (latest: PlacementRecord) => boolean) =>
		async () => {
			if (!(await heldStill())) return false;
			const latest = await store.getPlacement(placement.sandboxId);
			return latest !== undefined && samePlacement(latest, placement) && latest.fenced === undefined && says(latest);
		};

	/** Tells the compute plane that a host connected without a sandbox placed there, as it said at `at`. */
	const tellGone = async (
		placement: PlacementRecord,
		{
			at,
			isNewest,
			heldStill,
		}: {
			readonly at: number;
			readonly isNewest: () => boolean;
			readonly heldStill: () => Promise<boolean>;
		},
	): Promise<void> => {
		const { sandboxId, hostId } = placement;
		const still = standing(placement, heldStill, ({ state }) => state === "lost");
		await compute.link?.reportGone?.(hostId, sandboxId, { at, isNewest, still });
	};

	/**
	 * Tells the compute plane that a host has a sandbox again, which its placement then no longer waits for. Only of the
	 * return it was told of, and by the connection that said so (`on`): another's is its own to tell.
	 */
	const tellBack = async (placement: PlacementRecord, on: SaidOn, heldStill: () => Promise<boolean>): Promise<void> => {
		const { sandboxId, hostId } = placement;
		if (compute.link?.reportBack === undefined) return;
		/** The return told, once the compute plane has asked whether it stands. */
		let told: number | undefined;
		const still = standing(placement, heldStill, ({ state, returned }) => {
			told = state === "lost" ? undefined : returned;
			return state !== "lost";
		});
		await compute.link.reportBack(hostId, sandboxId, { still });
		if (told === undefined) return;
		const taken = (latest: PlacementRecord) => {
			if (!samePlacement(latest, placement) || latest.returned !== told) return undefined;
			const { returned: _told, ...rest } = latest;
			return rest;
		};
		await store.updatePlacement(sandboxId, taken, on);
	};

	/**
	 * Tells the compute plane that a sandbox's machine ended on its host, as that said at `at`. Told `late`, it is only of
	 * a run begun by then, or published since with nothing said after it (`isNewest`), and while it is ended there.
	 */
	const tellExit = async (
		placement: PlacementRecord,
		said: SaidOfSandbox,
		{
			at,
			late,
			isNewest,
			heldStill,
		}: {
			readonly at: number;
			readonly late: boolean;
			readonly isNewest: () => boolean;
			readonly heldStill: () => Promise<boolean>;
		},
	): Promise<void> => {
		if (said.exit === undefined) return;
		const still = standing(placement, heldStill, ({ state }) => state === said.state);
		const before = late ? { at, isNewest, still } : undefined;
		await compute.link?.reportExit?.(placement.hostId, placement.sandboxId, said.exit, said.healthAt, before);
	};

	/** Tells the compute plane whether a running sandbox's guest agent answers. */
	const tellHealth = async (hostId: string, { id, health, healthReason, healthAt }: SaidOfSandbox): Promise<void> => {
		await compute.link?.reportHealth?.(hostId, id, health, healthReason, healthAt);
	};

	/** Without the parts a host didn't say. */
	const baseOf = ({ id, base, baseAt }: SaidOfSandbox) =>
		base === undefined ? undefined : { sandboxId: id, base, ...(baseAt === undefined ? {} : { baseAt }) };

	return {
		ask,
		async reconcile(hostId, sandboxes, facts, reported, heldStill, { at, isLast, pending, exitsBefore }) {
			// Reconcile: what the host holds is the truth about state; a placement the host no longer has is lost.
			const held = new Map(sandboxes.map((sandbox) => [sandbox.id, sandbox]));
			const bases: { sandboxId: string; base: string; baseAt?: number }[] = [];
			// Its running sandboxes' guest health, where it watches it: one that went unresponsive, or answered again, while
			// it was away is caught up.
			const watchesHealth = facts.features?.includes(HOST_FEATURES.guestHealth) === true;
			// What the compute plane is to be told of its sandboxes: before the host is welcomed (whether it has one, where it
			// hasn't, or hadn't, and those that ended), and of the others their health alone, which nothing waits for.
			const beforeWelcome: HostReport[] = [];
			const healthAlone: HostReport[] = [];
			// What is left here of sandboxes deleted since their upgrade, isolates still to delete (`forgetPlacement`): owed
			// this host, not reconciled as its sandboxes are, on any gateway, after any restart.
			const leftovers = new Set<string>();
			const starting: PlacementRecord[] = [];
			const strays: HostSandbox[] = [];
			const on: SaidOn = { hostId, connection: reported.connection };
			const placements = await store.placementsOn(hostId);
			// Read once another connection had the host, they may be what that one has placed there since.
			if (!(await heldStill())) throw new Error("A newer connection for the host took over");
			await eachOf(placements, async (placement) => {
				if (isLeftover(placement)) {
					leftovers.add(placement.sandboxId);
					held.delete(placement.sandboxId);
					return;
				}
				// Lost with its host (`sandboxes.fence`): nothing the host says of it is taken, as it is deleted there before the
				// host is used (`onFence`).
				if (placement.fenced !== undefined) {
					held.delete(placement.sandboxId);
					return;
				}
				const there = held.get(placement.sandboxId);
				const sandbox = there !== undefined && madeFor(placement, there) ? there : undefined;
				// What an earlier attempt made there, its gateway gone: deleted once the host is welcomed.
				if (there !== undefined && sandbox === undefined) strays.push(there);
				if (sandbox?.state === "starting" && placement.state === "starting") starting.push(placement);
				const latest = asReported(placement, sandbox ?? { state: "lost" }, reported, at);
				if (latest !== placement) {
					// One still being made names none (`HOST_FEATURES.making`).
					const tier = sandbox?.tier || placement.tier;
					const taken = await applyReport(placement, tier, sandbox ?? { state: "lost" }, reported, on, { at });
					if (!taken && !(await heldStill())) throw new Error("A newer connection for the host took over");
				}
				const { sandboxId } = placement;
				held.delete(sandboxId);
				if (sandbox === undefined) {
					// Said at every hello, not only as it is found: this gateway may go before it is recorded, and it would be
					// taken to run for good.
					const { admission } = placement;
					const gone: HostReport = {
						sandboxId,
						admission,
						take: () => tellGone(placement, { at, isNewest: () => pending.isNewest(gone), heldStill }),
					};
					beforeWelcome.push(gone);
					return;
				}
				const said = saidOf(sandbox, sandboxId, sandbox.state);
				// That it has it again is said until that is recorded (`returned`).
				const back = placement.state === "lost" || placement.returned !== undefined;
				const health = watchesHealth && said.state === "running";
				const hostReport: HostReport = {
					sandboxId,
					admission: said.admission,
					ends: said.exit !== undefined,
					async take(late) {
						if (!isLast()) return;
						if (back) await tellBack(placement, on, heldStill);
						// One whose machine ended while the host was away, or that the host's restart ended (`the host restarted
						// while it ran`), is caught up: the compute plane may still have it running.
						const isNewest = () => pending.isNewest(hostReport);
						await tellExit(placement, said, { at, late, isNewest, heldStill });
						if (health && isNewest()) await tellHealth(hostId, said);
					},
				};
				if (back || said.exit !== undefined) beforeWelcome.push(hostReport);
				else if (health) healthAlone.push(hostReport);
				// What its disk is on, where the host says (one without image patching doesn't, and nothing is erased).
				const base = baseOf(said);
				if (base !== undefined) bases.push(base);
			});
			if (bases.length > 0 && compute.link?.recordBases !== undefined) {
				report(compute.link.recordBases(hostId, { sandboxes: bases }));
			}
			// Taken before the host is welcomed, so no call reaches it until they are, after the exits its events here are still
			// reporting (from its last connection): one landing after a start of its sandbox would put the run that start
			// booted in error. Each is also fenced to the machine it names (`healthAt`), which a host that predates sending it
			// doesn't. One that fails is logged, and taken again on the host's heartbeats, and the host connects.
			await Promise.allSettled(exitsBefore);
			await pending.hello(beforeWelcome);
			report(pending.hello(healthAlone));
			if (starting.length > 0) startingOn.set(hostId, starting);
			else startingOn.delete(hostId);
			if (strays.length > 0) straysOn.set(hostId, strays);
			else straysOn.delete(hostId);
			return { held, leftovers };
		},
		onEvent(hostId, event) {
			const sandbox = event.sandbox;
			if (typeof sandbox !== "object" || sandbox === null) return;
			if (typeof sandbox.id !== "string" || typeof sandbox.state !== "string") return;
			if (sandbox.id.length > SANDBOX_ID_MOST) return;
			const said = saidOf(sandbox, sandbox.id, sandbox.state);
			const link = linkOf(hostId);
			const heldStill = stillHolds(hostId);
			const at = clock.now();
			const pending = pendingOn.get(hostId) ?? pendingOf(hostId);
			let applied: () => void = () => undefined;
			const applying = Promise.all([
				eventsApplying.get(said.id),
				new Promise<void>((resolve) => {
					applied = resolve;
				}),
			]).then(() => undefined);
			eventsApplying.set(said.id, applying);
			void applying.then(() => {
				if (eventsApplying.get(said.id) === applying) eventsApplying.delete(said.id);
			});
			/** Its exit is being told, and not as a late one: only the next hello's wait keeps it from a later run. */
			let endsAnyRun = false;
			const take = async (late: boolean) => {
				endsAnyRun = said.exit !== undefined && !late;
				// Said after its hello, so judged after that: of one refused, nothing is taken, as the host says hello again.
				if ((await link?.taken) === false) return;
				const placement = await store.getPlacement(said.id);
				// A fenced one is lost, whatever its host says of it: its fence deletes it there.
				if (placement === undefined || placement.hostId !== hostId || placement.fenced !== undefined) return;
				// Nor is what an earlier attempt made this placement's, however late its word is read. It names another; or, from a
				// host that names none, the host has another connection by then. Without one, nothing has been placed there since
				// the event came: the earlier one's delete would still be waiting for it (`eventsApplied`).
				if (!madeFor(placement, said)) return;
				if (said.admission === undefined && !(await heldStill())) return;
				// Whatever it is of, what the host has said since in a hello is newer.
				const on: SaidOn = { hostId, connection: link?.connection };
				const base = baseOf(said);
				if (base !== undefined && said.state !== "deleted") {
					await compute.link?.recordBases?.(hostId, { sandboxes: [base] });
				}
				// The call that caused the event usually recorded it already (a create's `running`). Applied to the placement
				// as it is now, still this host's and of the sandbox's tier: an upgrade's handover since stands.
				const tier = said.tier ?? placement.tier;
				if (said.state === "deleted") {
					// What was left here of a sandbox deleted since its upgrade: its isolate is gone, as this host says.
					const leftHere = (latest: PlacementRecord) => isLeftover(latest) && latest.hostId === hostId;
					if (await store.removePlacementIf(said.id, leftHere, on)) return;
					// Only the placement it was said of: one made there since is another machine's.
					const saidOfIt = (latest: PlacementRecord) => samePlacement(latest, placement) && latest.tier === tier;
					await forgetPlacement(said.id, saidOfIt, on);
					return;
				}
				const isNewest = () => pending.isNewest(hostReport);
				// Taken late, and not the last the host has said, it is older than whatever a call has made of its placement
				// since. What the host said before it isn't, however late that was written: a report is written as of when it came.
				const only = (latest: PlacementRecord) =>
					!late || isNewest() || latest.state === said.state || latest.updatedAt <= at;
				if (!(await applyReport(placement, tier, said, await store.getHost(hostId), on, { at, only }))) return;
				applied();
				if (placement.state === "lost" || placement.returned !== undefined) await tellBack(placement, on, heldStill);
				// Its health, which a host with `guestHealth` sends an event for each time it changes, is only its newest's to say:
				// a host that doesn't stamp it leaves nothing else to tell an older one by.
				if (said.state === "running" && isNewest()) await tellHealth(hostId, said);
				// Its machine ended without Kantel asking (its memory guard, an OOM kill, a crash): the compute plane has it
				// running until told.
				await tellExit(placement, said, { at, late, isNewest, heldStill });
			};
			const hostReport: HostReport = {
				sandboxId: said.id,
				admission: said.admission,
				ends: said.exit !== undefined,
				once: said.state === "deleted",
				take,
			};
			const work = pending.event(hostReport).finally(() => applied());
			// Begun already, if at all: one that has to wait for its turn is a late one.
			if (endsAnyRun) {
				const reporting = exitsReporting.get(hostId) ?? new Set<Promise<void>>();
				exitsReporting.set(hostId, reporting);
				reporting.add(work);
				void work.finally(() => {
					reporting.delete(work);
					if (reporting.size === 0 && exitsReporting.get(hostId) === reporting) exitsReporting.delete(hostId);
				});
			}
			report(work);
		},
		onHello(hostId) {
			const pending = pendingOf(hostId);
			pendingOn.set(hostId, pending);
			return {
				at: clock.now(),
				isLast: lastOn(hostId),
				pending,
				exitsBefore: [...(exitsReporting.get(hostId) ?? [])],
			};
		},
		onHeartbeat(hostId) {
			const pending = pendingOn.get(hostId);
			if (pending !== undefined) report(pending.retry());
		},
		onDisconnected(hostId) {
			pendingOn.delete(hostId);
		},
		onWelcomed(hostId) {
			const starting = startingOn.get(hostId) ?? [];
			startingOn.delete(hostId);
			for (const placement of starting) report(followStarting(placement));
			const strays = straysOn.get(hostId) ?? [];
			straysOn.delete(hostId);
			for (const { id: sandboxId, admission } of strays) {
				log(`[hosts] sandbox ${sandboxId}'s earlier copy on host ${hostId} is deleted: it was given up on`);
				report(onHost(hostId, HostMethods.delete, { sandboxId, admission }));
			}
		},
		eventsApplied: (sandboxId) => eventsApplying.get(sandboxId),
	};
}
