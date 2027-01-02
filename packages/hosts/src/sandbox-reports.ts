/**
 * What hosts say of the sandboxes on them, in their hellos and events: applied to their placements, and passed on to
 * the compute plane (their bases, guest health, and exits nobody asked for).
 */
import { type Clock, KantelError } from "@kantel/contracts";
import { type OnHost, TEMPLATE_BUILD_TIMEOUT_MS } from "./checked-calls.ts";
import type { LinkedCompute } from "./compute-link.ts";
import type { HostLink } from "./host-links.ts";
import type { LeftCopies } from "./left-copies.ts";
import { asReported, madeFor, type PlacementRecords, samePlacement } from "./placement-records.ts";
import { HOST_FEATURES, type HostEvent, type HostFacts, HostMethods, type HostSandbox } from "./protocol.ts";
import { type HostRecord, type HostStore, isLeftover, type PlacementRecord, type SaidOn } from "./store.ts";

/** How often a host still making a sandbox its hello named is asked what came of it (`followStarting`). */
const STARTING_POLL_MS = 1_000;
/** How many of a hello's sandboxes are taken in at once: well under a gateway's database connections (10 by default). */
const RECONCILED_AT_ONCE = 4;

/**
 * Does `work` for each of `items`, a few at once. Once one fails no more are begun, and it rejects only when those under
 * way have settled: nothing of a hello refused is still being written when the host's next one is taken.
 */
async function eachOf<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
	const left = items.values();
	const failures: unknown[] = [];
	const worker = async () => {
		for (const item of left) {
			await work(item).catch((error: unknown) => failures.push(error));
			if (failures.length > 0) return;
		}
	};
	await Promise.all(Array.from({ length: RECONCILED_AT_ONCE }, worker));
	if (failures.length > 0) throw failures[0];
}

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

/** What the compute plane is to be told of a sandbox by its host's word, and `what` that is, for the log. */
interface Word {
	readonly sandboxId: string;
	readonly what: "has it" | "ended it";
	/** Of an exit, the event that said it; absent, its hello did. */
	readonly event?: HostEvent;
	/** `again`: an earlier try failed, and the host may have said more since, or run it again. */
	say(again: boolean): Promise<unknown>;
}

/** What the compute plane is still to be told of a host's sandboxes, by what one connection of its has said. */
export interface Words {
	/** One of each `what` by sandbox (`wordKey`). */
	readonly waiting: Map<string, Word>;
	/** The last event of each sandbox on it: an exit an earlier one said, or its hello, is older than that. */
	readonly events: Map<string, HostEvent>;
	/** The last word of each sandbox on whether its host has it, until that is taken: an earlier one is older than that. */
	readonly has: Map<string, Word>;
}

const wordKey = ({ sandboxId, what }: Pick<Word, "sandboxId" | "what">) => `${what} ${sandboxId}`;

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
		now: number,
		heldStill: () => Promise<boolean>,
		left: Words,
	): Promise<{ readonly held: Map<string, HostSandbox>; readonly leftovers: ReadonlySet<string> }>;
	onEvent(hostId: string, event: HostEvent): void;
	/**
	 * A host's hello has come: what the compute plane can't take of it goes in the answer, and an earlier hello's is said no
	 * more. Called as each comes, before anything is waited for, so the last to come is the last here however long an
	 * earlier one takes to be reconciled.
	 */
	onHello(hostId: string): Words;
	/** Says again what the compute plane couldn't take of the host's last hello, and of the exits it has said since. */
	onHeartbeat(hostId: string): void;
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

	/** A host sandbox's `baseAt`, when it says one. */
	const baseAtOf = (sandbox: { baseAt?: unknown }): { baseAt?: number } =>
		typeof sandbox.baseAt === "number" && sandbox.baseAt > 0 ? { baseAt: sandbox.baseAt } : {};
	/** A host sandbox's guest health (`HostSandbox.health`), when it says one. */
	const healthOf = (sandbox: { health?: unknown }): string | undefined =>
		typeof sandbox.health === "string" && sandbox.health !== "" ? sandbox.health.slice(0, 40) : undefined;
	/** Why, in words, at most 1,000 characters. */
	const healthReasonOf = (sandbox: { healthReason?: unknown }): string | undefined =>
		typeof sandbox.healthReason === "string" && sandbox.healthReason !== ""
			? sandbox.healthReason.slice(0, 1000)
			: undefined;
	/**
	 * Why a host's report says the sandbox's machine there ended without Kantel asking, in the host's words (at most
	 * 1,000 characters): it is `stopped` or `error` with an `error`. A stop Kantel asked for clears the error, so it has
	 * none; every exit the host didn't cause by a call (its memory guard, an OOM kill, a crash, its restart) has one.
	 */
	const exitOf = (sandbox: { state: string; error?: unknown }): string | undefined =>
		(sandbox.state === "stopped" || sandbox.state === "error") &&
		typeof sandbox.error === "string" &&
		sandbox.error.trim() !== ""
			? sandbox.error.slice(0, 1000)
			: undefined;
	/** Each host's events here whose exit report is still being taken (`onEvent`), which its next hello waits for. */
	const exitsReporting = new Map<string, Set<Promise<void>>>();
	/** Those of its earlier connections, by the map its hello was given (`onHello`): never its own, which wait for it. */
	const exitsBefore = new WeakMap<Words, readonly Promise<void>[]>();
	/**
	 * Hosts' events still being applied to their placement, by sandbox. A delete is answered here once they are, so none is
	 * left to be taken for word on what is placed there next; and one whose answer was lost judges from the placement then
	 * whether its host said it was done (`sandboxes.delete`).
	 */
	const eventsApplying = new Map<string, Promise<void>>();
	/** When it last changed, when the host says. */
	const healthAtOf = (sandbox: { healthAt?: unknown }): number | undefined =>
		typeof sandbox.healthAt === "number" && Number.isSafeInteger(sandbox.healthAt) && sandbox.healthAt > 0
			? sandbox.healthAt
			: undefined;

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

	/**
	 * What each host has said of a sandbox there on its last connection that the compute plane has still to take: that it
	 * hasn't it, or has it again, or that its machine ended. Kept here alone: should this gateway go, or the host connect
	 * elsewhere, its next hello says it all again (that it has it again by `PlacementRecord.returned`). Each hello has a map of
	 * its own from when it comes (`onHello`), which alone its words go back into: one that fails once a later hello has come is
	 * said no more.
	 */
	const unsaid = new Map<string, Words>();
	/** Keeps a word that failed, to be said again: not one its host has said more since, whose own may wait there. */
	const keep = (left: Words, word: Word) => {
		const { sandboxId, what, event } = word;
		if (what === "ended it" ? left.events.get(sandboxId) !== event : left.has.get(sandboxId) !== word) return;
		left.waiting.set(wordKey(word), word);
	};
	/** Says each of `words`, leaving those that fail in `left`, to be said again on the host's next heartbeat. */
	const sayOf = (hostId: string, words: readonly Word[], left: Words, again = false): Promise<void> =>
		eachOf(words, async (word) => {
			const { sandboxId, what } = word;
			if (what === "has it" && !again) left.has.set(sandboxId, word);
			try {
				await word.say(again);
				if (left.has.get(sandboxId) === word) left.has.delete(sandboxId);
			} catch (error) {
				keep(left, word);
				const why = error instanceof Error ? error.message : String(error);
				log(`[hosts] couldn't report whether host ${hostId} ${what}, sandbox ${sandboxId}, to be tried again: ${why}`);
			}
		});

	/** Whether `placement` is still the one a word is of, as `says` it, on the connection that was said on (`heldStill`). */
	const standing =
		(placement: PlacementRecord, heldStill: () => Promise<boolean>, says: (latest: PlacementRecord) => boolean) =>
		async () => {
			if (!(await heldStill())) return false;
			const latest = await store.getPlacement(placement.sandboxId);
			return latest !== undefined && samePlacement(latest, placement) && latest.fenced === undefined && says(latest);
		};

	/**
	 * That a host has a sandbox again: said until the compute plane has it, which its placement then no longer waits for. Only
	 * of the return it was told of, and by the connection that said so (`on`): another's is its own to tell.
	 */
	const backWord = (placement: PlacementRecord, on: SaidOn, heldStill: () => Promise<boolean>): Word => ({
		sandboxId: placement.sandboxId,
		what: "has it",
		async say() {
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
		},
	});

	/** That a sandbox's machine ended on its host at `at`: again, only for a run begun by then, and while it is ended there. */
	const exitWord = (
		placement: PlacementRecord,
		sandbox: HostSandbox,
		error: string,
		at: number,
		heldStill: () => Promise<boolean>,
	): Word => ({
		sandboxId: placement.sandboxId,
		what: "ended it",
		async say(again) {
			const { sandboxId, hostId } = placement;
			const still = standing(placement, heldStill, ({ state }) => state === sandbox.state);
			const said = again ? { at, still } : undefined;
			await compute.link?.reportExit?.(hostId, sandboxId, error, healthAtOf(sandbox), said);
		},
	});

	return {
		ask,
		async reconcile(hostId, sandboxes, facts, reported, now, heldStill, left) {
			// Reconcile: what the host holds is the truth about state; a placement the host no longer has is lost.
			const held = new Map(sandboxes.map((sandbox) => [sandbox.id, sandbox]));
			const bases: { sandboxId: string; base: string; baseAt?: number }[] = [];
			// Its running sandboxes' guest health, where it watches it: one that went unresponsive, or answered again, while
			// it was away is caught up.
			const watchesHealth = facts.features?.includes(HOST_FEATURES.guestHealth) === true;
			// Whether it has a sandbox, where it hasn't, or hadn't, and those that ended: what the compute plane is to be told.
			const words: Word[] = [];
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
				const latest = asReported(placement, sandbox ?? { state: "lost" }, reported, now);
				if (latest !== placement) {
					// One still being made names none (`HOST_FEATURES.making`).
					const tier = sandbox?.tier || placement.tier;
					const taken = await applyReport(placement, tier, sandbox ?? { state: "lost" }, reported, on);
					if (!taken && !(await heldStill())) throw new Error("A newer connection for the host took over");
				}
				// One whose machine ended while the host was away, or that the host's restart ended (`the host restarted while
				// it ran`), is caught up: the compute plane may still have it running.
				const exit = sandbox === undefined ? undefined : exitOf(sandbox);
				if (exit !== undefined && sandbox !== undefined) {
					words.push(exitWord(placement, sandbox, exit, now, heldStill));
				}
				// That it hasn't it is said at every hello, not only as it is found: this gateway may go before it is recorded,
				// and it would be taken to run for good. That it has it again until that is recorded (`returned`).
				const { sandboxId } = placement;
				if (sandbox === undefined) {
					const said = { at: now, still: standing(placement, heldStill, ({ state }) => state === "lost") };
					const say = async () => compute.link?.reportGone?.(hostId, sandboxId, said);
					words.push({ sandboxId, what: "has it", say });
				} else if (placement.state === "lost" || placement.returned !== undefined) {
					words.push(backWord(placement, on, heldStill));
				}
				if (watchesHealth && sandbox?.state === "running" && compute.link?.reportHealth !== undefined) {
					report(
						compute.link.reportHealth(
							hostId,
							placement.sandboxId,
							healthOf(sandbox),
							healthReasonOf(sandbox),
							healthAtOf(sandbox),
						),
					);
				}
				// What its disk is on, where the host says (one without image patching doesn't, and nothing is erased).
				if (typeof sandbox?.base === "string" && sandbox.base !== "") {
					bases.push({ sandboxId: placement.sandboxId, base: sandbox.base, ...baseAtOf(sandbox) });
				}
				held.delete(placement.sandboxId);
			});
			if (bases.length > 0 && compute.link?.recordBases !== undefined) {
				report(compute.link.recordBases(hostId, { sandboxes: bases }));
			}
			// Taken before the host is welcomed, so no call reaches it until they are, after the exits its events here are still
			// reporting (from its last connection): one landing after a start of its sandbox would put the run that start
			// booted in error. Each is also fenced to the machine it names (`healthAt`), which a host that predates sending it
			// doesn't. One that fails is logged, and said again on the host's heartbeats, and the host connects.
			await Promise.allSettled(exitsBefore.get(left) ?? []);
			await sayOf(hostId, words, left);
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
			const link = linkOf(hostId);
			const heldStill = stillHolds(hostId);
			const at = clock.now();
			const exit = exitOf(sandbox);
			const left = unsaid.get(hostId);
			// What it says now is newer than an exit of it the compute plane has still to be told of.
			left?.waiting.delete(wordKey({ sandboxId: sandbox.id, what: "ended it" }));
			// One deleted has no more to say: it isn't kept for as long as its host stays connected.
			if (sandbox.state === "deleted") left?.events.delete(sandbox.id);
			else left?.events.set(sandbox.id, event);
			let applied: () => void = () => undefined;
			const applying = Promise.all([
				eventsApplying.get(sandbox.id),
				new Promise<void>((resolve) => {
					applied = resolve;
				}),
			]).then(() => undefined);
			eventsApplying.set(sandbox.id, applying);
			void applying.then(() => {
				if (eventsApplying.get(sandbox.id) === applying) eventsApplying.delete(sandbox.id);
			});
			const take = async (again: boolean) => {
				// Said after its hello, so judged after that: of one refused, nothing is taken, as the host says hello again.
				if ((await link?.taken) === false) return;
				const placement = await store.getPlacement(sandbox.id);
				// A fenced one is lost, whatever its host says of it: its fence deletes it there.
				if (placement === undefined || placement.hostId !== hostId || placement.fenced !== undefined) return;
				// Nor is what an earlier attempt made this placement's, however late its word is read. It names another; or, from a
				// host that names none, the host has another connection by then. Without one, nothing has been placed there since
				// the event came: the earlier one's delete would still be waiting for it (`eventsApplied`).
				if (!madeFor(placement, sandbox)) return;
				if (typeof sandbox.admission !== "string" && !(await heldStill())) return;
				// Whatever it is of, what the host has said since in a hello is newer.
				const on: SaidOn = { hostId, connection: link?.connection };
				const base = (sandbox as { base?: unknown }).base;
				if (typeof base === "string" && base !== "" && sandbox.state !== "deleted") {
					await compute.link?.recordBases?.(hostId, {
						sandboxes: [{ sandboxId: sandbox.id, base, ...baseAtOf(sandbox as { baseAt?: unknown }) }],
					});
				}
				// The call that caused the event usually recorded it already (a create's `running`). Applied to the placement
				// as it is now, still this host's and of the sandbox's tier: an upgrade's handover since stands.
				const tier = (sandbox as { tier?: unknown }).tier ?? placement.tier;
				if (sandbox.state === "deleted") {
					// What was left here of a sandbox deleted since its upgrade: its isolate is gone, as this host says.
					const leftHere = (latest: PlacementRecord) => isLeftover(latest) && latest.hostId === hostId;
					if (await store.removePlacementIf(sandbox.id, leftHere, on)) return;
					// Only the placement it was said of: one made there since is another machine's.
					const said = (latest: PlacementRecord) => samePlacement(latest, placement) && latest.tier === tier;
					await forgetPlacement(sandbox.id, said, on);
					return;
				}
				// Said again, it is older than whatever its placement has become since.
				const only = (latest: PlacementRecord) => !again || latest.state === sandbox.state || latest.updatedAt <= at;
				if (!(await applyReport(placement, tier, sandbox, await store.getHost(hostId), on, { only }))) return;
				applied();
				if (left !== undefined && (placement.state === "lost" || placement.returned !== undefined)) {
					await sayOf(hostId, [backWord(placement, on, heldStill)], left);
				}
				// A running sandbox's guest health, which a host with `guestHealth` sends an event for each time it changes.
				if (sandbox.state === "running") {
					await compute.link?.reportHealth?.(
						hostId,
						sandbox.id,
						healthOf(sandbox),
						healthReasonOf(sandbox),
						healthAtOf(sandbox),
					);
				}
				// Its machine ended without Kantel asking (its memory guard, an OOM kill, a crash): the compute plane has it
				// running until told.
				if (exit !== undefined) await exitWord(placement, sandbox, exit, at, heldStill).say(again);
			};
			const work = take(false).finally(() => applied());
			// An exit's, until it is taken: the host's next hello here waits for it (`reconcile`). One that fails, wherever it
			// did, is all taken again on the host's heartbeats.
			if (exit !== undefined) {
				work.catch(() => {
					if (left !== undefined) keep(left, { sandboxId: sandbox.id, what: "ended it", event, say: take });
				});
				const reporting = exitsReporting.get(hostId) ?? new Set<Promise<void>>();
				exitsReporting.set(hostId, reporting);
				reporting.add(work);
				void work
					.finally(() => {
						reporting.delete(work);
						if (reporting.size === 0 && exitsReporting.get(hostId) === reporting) exitsReporting.delete(hostId);
					})
					.catch(() => undefined);
			}
			report(work);
		},
		onHello(hostId) {
			const left: Words = { waiting: new Map(), events: new Map(), has: new Map() };
			unsaid.set(hostId, left);
			exitsBefore.set(left, [...(exitsReporting.get(hostId) ?? [])]);
			return left;
		},
		onHeartbeat(hostId) {
			const left = unsaid.get(hostId);
			if (left === undefined || left.waiting.size === 0) return;
			// None is left while they are said, so two heartbeats never say the same one at once.
			const words = [...left.waiting.values()];
			left.waiting.clear();
			report(sayOf(hostId, words, left, true));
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
