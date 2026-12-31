/**
 * An isolate made a microVM of the same ID, on its own host or, its files copied, on another: kept on the isolate's
 * placement before anything is sent, so one whose answer or gateway is lost is settled rather than guessed.
 */
import { UPGRADE_MOVE_LIMITS, UPGRADE_WORKSPACE, upgradeOutcomeUnknown } from "@kantel/compute";
import { type Clock, isKantelError, KantelError, placementError } from "@kantel/contracts";
import { DISK_COPY_TIMEOUT_MS, type OnHost } from "./checked-calls.ts";
import type { ReliableHub } from "./host-calls.ts";
import { unanswered } from "./host-errors.ts";
import type { HostRoom } from "./host-room.ts";
import { shortId } from "./ids.ts";
import type { LeftCopies } from "./left-copies.ts";
import type { PlacementRecords } from "./placement-records.ts";
import { type CreateSandboxInput, type SandboxPlacement, shapeIn } from "./placing.ts";
import {
	GUEST_FEATURES,
	HOST_FEATURES,
	type HostExecResult,
	HostMethods,
	type HostSandbox,
	type HostSize,
	needsEgressPolicy,
} from "./protocol.ts";
import { enforcesPolicy, sane, supportsGitSigning } from "./reported-host.ts";
import { type Candidate, isRefusal, place } from "./scheduler.ts";
import { admits, type HostRecord, type HostStore, type PlacementRecord } from "./store.ts";
import { createWorkspaceFiles } from "./workspace-files.ts";

/**
 * A microVM to make from an isolate (`sandboxes.upgrade`): a microVM create's input, without a template or mounts. One
 * `from` a snapshot goes on the snapshot's host, the one `hostIds` names, as a create from it does.
 */
export type UpgradeSandboxInput = Omit<CreateSandboxInput, "sandboxId" | "tier" | "mounts" | "template">;

/** An upgrade's microVM: its placement, and whether its own host (`host`) or Kantel (`control-plane`) moved its files. */
export interface UpgradedSandbox extends SandboxPlacement {
	readonly path: "host" | "control-plane";
	readonly files: number;
	readonly bytes: number;
}

/** Makes `/workspace` a link to the upgraded files, as root: an empty directory there is replaced. */
const UPGRADE_LINK = `set -e\nif [ -d /workspace ] && [ ! -L /workspace ]; then rmdir /workspace; fi\nln -sfn ${UPGRADE_WORKSPACE} /workspace`;
/** How long an isolate's host may take to hold it still for an upgrade: its wait for a command under way, and more. */
const FREEZE_TIMEOUT_MS = 3 * 60_000;

export interface UpgradesOptions {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "connected">;
	readonly onHost: OnHost;
	readonly records: Pick<PlacementRecords, "placementOf" | "settle">;
	readonly room: Pick<HostRoom, "reservedOn" | "reserve">;
	readonly copies: Pick<LeftCopies, "cleanUpSource" | "oweCleanup">;
	/** How long a gateway's claim on rolling one back lasts. */
	readonly settleLeaseMs: number;
	readonly upgradeTimeoutMs?: number;
	readonly upgradeMoveLimits?: { readonly files: number; readonly bytes: number };
	readonly clock: Clock;
	readonly log: (message: string) => void;
}

export interface Upgrades {
	/**
	 * Makes an isolate a microVM with the same ID and its files: on its own host where that host does it
	 * (`HOST_FEATURES.isolateUpgrade`, with room), else on another that may take it, the files moved by Kantel (up to
	 * `UPGRADE_MOVE_LIMITS`), the isolate deleted from its host once the microVM runs with them. A failure leaves the
	 * isolate as it was, placed where it was. Answers the microVM's placement, how its files went and how many.
	 */
	upgrade(sandboxId: string, input: UpgradeSandboxInput & { readonly operationId: string }): Promise<UpgradedSandbox>;
	/**
	 * Upgrade `operationId`'s outcome, for one whose answer or gateway was lost: done (the microVM, placed), or failed
	 * and rolled back. Rejects while a host it needs can't be reached.
	 */
	settleUpgrade(
		sandboxId: string,
		operationId: string,
	): Promise<
		| { readonly state: "done"; readonly upgraded: UpgradedSandbox }
		| { readonly state: "failed"; readonly reason?: string }
	>;
}

export function createUpgrades(options: UpgradesOptions): Upgrades {
	const { store, hub, onHost, settleLeaseMs, clock, log } = options;
	const { placementOf, settle } = options.records;
	const { reservedOn, reserve } = options.room;
	const { cleanUpSource, oweCleanup } = options.copies;
	const upgradeTimeoutMs = options.upgradeTimeoutMs ?? DISK_COPY_TIMEOUT_MS;
	const moveLimits = options.upgradeMoveLimits ?? UPGRADE_MOVE_LIMITS;
	const { listWorkspace, moveFiles } = createWorkspaceFiles({ onHost, moveLimits });

	/** A microVM's placement as an upgrade makes it: its isolate's, on `host` at `size`. */
	const placementOn = (
		sandboxId: string,
		host: Pick<HostRecord, "id">,
		size: HostSize,
		source: PlacementRecord,
		owner: string | undefined,
	): PlacementRecord => ({
		sandboxId,
		hostId: host.id,
		tier: "microvm",
		size: size.name,
		...(owner === undefined ? (source.owner === undefined ? {} : { owner: source.owner }) : { owner }),
		vcpus: size.vcpus,
		memoryMiB: size.memoryMiB,
		diskGiB: size.diskGiB,
		state: "starting",
		createdAt: source.createdAt,
		updatedAt: clock.now(),
		// The same attempt's sandbox, by the name its host knows it by.
		...(source.attempt === undefined ? {} : { attempt: source.attempt }),
		...(source.admission === undefined ? {} : { admission: source.admission }),
	});

	/** Commits an upgrade its own host did: the placement the microVM's, at `size`. */
	const commitOnHost = async (
		sandboxId: string,
		host: HostRecord,
		size: HostSize,
		sandbox: HostSandbox,
	): Promise<UpgradedSandbox> => {
		const source = await placementOf(sandboxId);
		return {
			sandbox,
			hostId: host.id,
			placement: await settle(placementOn(sandboxId, host, size, source, source.owner), sandbox, host),
			nestedVirtualisation: host.facts?.nested ?? false,
			path: "host",
			files: sandbox.moved?.files ?? 0,
			bytes: sandbox.moved?.bytes ?? 0,
			// Its own host's, which held the isolate all along, so stayed in its pool.
			...(host.poolId === undefined ? {} : { poolId: host.poolId }),
		};
	};

	/** Whether a placement is still the isolate upgrade `operationId` is under way on. */
	const upgradingBy = (placement: PlacementRecord | undefined, operationId: string): placement is PlacementRecord =>
		placement?.tier === "isolate" && placement.upgrade?.operationId === operationId;

	/**
	 * Clears upgrade `operationId` off its isolate's placement (`settling` by `token`, where given), as the placement is
	 * now: its host's reports since are kept, and a placement another gateway settled, or a later upgrade's, is left as
	 * it is. Whether it did.
	 */
	const clearUpgrade = async (sandboxId: string, operationId: string, token?: string): Promise<boolean> =>
		(await store.updatePlacement(sandboxId, (latest) => {
			if (!upgradingBy(latest, operationId)) return undefined;
			if (token !== undefined && latest.upgrade?.settling?.by !== token) return undefined;
			const { upgrade: _done, ...placed } = latest;
			return { ...placed, updatedAt: clock.now() };
		})) !== undefined;

	/**
	 * Rolls back an upgrade that copied files to another host: the microVM made there (or perhaps made: its create's
	 * answer may be lost) deleted, the isolate thawed, its placement as it was.
	 *
	 * Claimed first, in the store every gateway shares (`upgrade.settling`, for `settleLeaseMs`), so only one gateway
	 * sends the compensating calls at a time, and each is sent only while its claim and the upgrade still stand: a
	 * rollback that is late (its gateway slow, its claim lapsed and another's done since, a newer upgrade begun) never
	 * deletes the newer one's microVM or puts back a placement over it. `done` once rolled back; `unreachable` when a
	 * host couldn't be reached (the claim let go, the upgrade left on the placement to be settled later); `busy` while
	 * another gateway has it; `superseded` when it is no longer this rollback's (settled elsewhere).
	 */
	const rollBackCopy = async (
		sandboxId: string,
		sourceHostId: string,
		targetId: string,
		operationId: string,
	): Promise<"done" | "unreachable" | "busy" | "superseded"> => {
		const gone = (error: unknown) => isKantelError(error) && error.code === "not_found";
		const token = shortId("rbk");
		const claimed = await store.updatePlacement(sandboxId, (latest) => {
			if (!upgradingBy(latest, operationId) || latest.upgrade === undefined) return undefined;
			const held = latest.upgrade.settling;
			if (held !== undefined && held.until > clock.now()) return undefined;
			return {
				...latest,
				upgrade: { ...latest.upgrade, settling: { by: token, until: clock.now() + settleLeaseMs } },
			};
		});
		if (claimed === undefined) {
			return upgradingBy(await store.getPlacement(sandboxId), operationId) ? "busy" : "superseded";
		}
		const stillOurs = async () => {
			const read = await store.getPlacement(sandboxId);
			return upgradingBy(read, operationId) && read.upgrade?.settling?.by === token;
		};
		/** Lets the claim go, so the next attempt needn't wait for it to lapse. */
		const letGo = () =>
			store
				.updatePlacement(sandboxId, (latest) => {
					if (!upgradingBy(latest, operationId) || latest.upgrade?.settling?.by !== token) return undefined;
					const { settling: _gone, ...upgrade } = latest.upgrade;
					return { ...latest, upgrade };
				})
				.catch(() => undefined);
		for (const [hostId, method, params] of [
			[targetId, HostMethods.delete, { sandboxId }],
			[sourceHostId, HostMethods.upgradeThaw, { sandboxId, operationId }],
		] as const) {
			if (!(await stillOurs())) return "superseded";
			try {
				await onHost(hostId, method, params);
			} catch (error) {
				if (!gone(error)) {
					await letGo();
					return "unreachable";
				}
			}
		}
		return (await clearUpgrade(sandboxId, operationId, token)) ? "done" : "superseded";
	};

	/**
	 * An upgrade's outcome, settled: one committed (the placement a microVM's) is done; one its own host was doing is
	 * asked of that host, which answers it once ended or rolls back one it never finished; one copying files to another
	 * host is rolled back. Rejects while a host it needs can't be reached.
	 */
	const settleWith = async (
		sandboxId: string,
		operationId: string,
	): Promise<
		| { readonly state: "done"; readonly upgraded: UpgradedSandbox }
		| { readonly state: "failed"; readonly reason?: string }
	> => {
		const placement = await placementOf(sandboxId);
		if (placement.tier === "microvm") {
			const sandbox = await onHost<HostSandbox>(placement.hostId, HostMethods.get, { sandboxId });
			const host = await store.getHost(placement.hostId);
			return {
				state: "done",
				upgraded: {
					sandbox,
					hostId: placement.hostId,
					placement,
					nestedVirtualisation: host?.facts?.nested ?? false,
					path: placement.cleanup === undefined ? "host" : "control-plane",
					files: sandbox.moved?.files ?? 0,
					bytes: sandbox.moved?.bytes ?? 0,
					// The pool of the host it is placed on, which holds it, so can't have moved since it was admitted.
					...(host?.poolId === undefined ? {} : { poolId: host.poolId }),
				},
			};
		}
		const upgrade = placement.upgrade;
		if (upgrade?.operationId !== operationId) return { state: "failed", reason: "The upgrade never began" };
		if (upgrade.phase === "copy") {
			const rolled = await rollBackCopy(sandboxId, placement.hostId, upgrade.target, operationId);
			if (rolled === "unreachable") {
				throw new KantelError("unavailable", "A host the upgrade used can't be reached to roll it back yet");
			}
			// Another gateway's: asked again later, the placement then says what became of it.
			if (rolled !== "done") throw new KantelError("unavailable", "The upgrade is being settled by another gateway");
			return { state: "failed", reason: "The upgrade didn't finish, and was rolled back" };
		}
		const host = await store.getHost(upgrade.target);
		const outcome = await onHost<{ state: string; sandbox?: HostSandbox; error?: string }>(
			upgrade.target,
			HostMethods.upgradeSettle,
			{ sandboxId, operationId },
			// It waits for an upgrade under way there, however long that takes.
			{ timeoutMs: DISK_COPY_TIMEOUT_MS },
		);
		if (outcome.state === "done" && outcome.sandbox !== undefined && host !== undefined && upgrade.size !== undefined) {
			return { state: "done", upgraded: await commitOnHost(sandboxId, sane(host), upgrade.size, outcome.sandbox) };
		}
		// Its host undid it: the isolate's placement as it is now, only while this upgrade is still on it.
		await clearUpgrade(sandboxId, operationId);
		return { state: "failed", ...(outcome.error === undefined ? {} : { reason: outcome.error }) };
	};

	return {
		async upgrade(sandboxId, input) {
			const { operationId } = input;
			const source = await placementOf(sandboxId);
			if (source.tier !== "isolate") throw new KantelError("conflict", "The sandbox is a microVM already");
			if (source.upgrade !== undefined && source.upgrade.operationId !== operationId) {
				throw new KantelError("conflict", "Another upgrade of the sandbox is under way");
			}
			const shape = input.shape === undefined ? undefined : shapeIn(input.shape, "microvm");
			const only = input.hostIds === undefined ? undefined : new Set(input.hostIds);
			if (input.from !== undefined && only?.size !== 1) {
				throw new KantelError("invalid", "A microVM made from a snapshot goes on the snapshot's host");
			}
			const listed = (await store.listHosts())
				.map(sane)
				.filter((host) => only === undefined || only.has(host.id))
				.filter((host) => host.accountId === undefined || host.accountId === input.owner)
				.filter((host) => !needsEgressPolicy(input.egress) || enforcesPolicy(host))
				.filter((host) => input.gitSigning === undefined || supportsGitSigning(host));
			const request = {
				tier: "microvm" as const,
				...(input.size === undefined ? {} : { size: input.size }),
				...(shape === undefined ? {} : { shape }),
				...(input.owner === undefined ? {} : { owner: input.owner }),
				...(input.labels === undefined ? {} : { labels: input.labels }),
			};
			const candidateOf = (host: HostRecord): Candidate => {
				const held = reservedOn(host);
				return {
					host,
					connected: hub.connected(host.id),
					reservedMemoryMiB: held.memoryMiB,
					reservedDiskGiB: held.diskGiB,
					heldMemory: held.memory,
					owners: new Set(),
				};
			};
			/** A create's params for the microVM, as `create` sends them for the size or shape placed. */
			const paramsFor = (chosen: { readonly size: HostSize; readonly custom: boolean }) => ({
				sandboxId,
				// Still that placement's sandbox: a delete of what an earlier attempt made leaves the microVM as it did the isolate.
				...(source.admission === undefined ? {} : { admission: source.admission }),
				tier: "microvm",
				size: chosen.custom ? "" : chosen.size.name,
				...(chosen.custom
					? { vcpus: chosen.size.vcpus, memoryMiB: chosen.size.memoryMiB, diskGiB: chosen.size.diskGiB }
					: {}),
				...(input.from === undefined ? {} : { from: input.from }),
				// Its files go in only through a guest agent that extracts into a real directory alone: the snapshot's own agent
				// (its image's, or the one its memory held) may predate that, and is refused before anything is written.
				...(input.from === undefined ? {} : { guestFeatures: [GUEST_FEATURES.extractRealTarget] }),
				...(input.owner === undefined ? {} : { owner: input.owner }),
				...(input.env === undefined ? {} : { env: input.env }),
				...(input.egress === undefined ? {} : { egress: input.egress }),
				...(input.revision === undefined ? {} : { revision: input.revision }),
				...(input.gitSigning === undefined ? {} : { gitSigning: input.gitSigning }),
				...(input.signingVersion === undefined ? {} : { signingVersion: input.signingVersion }),
			});
			/**
			 * The upgrade, kept on the isolate's placement before anything is sent: where its microVM may be, so one whose
			 * gateway or answer is lost is settled (`settleUpgrade`) rather than guessed.
			 */
			const intend = async (target: HostRecord, size: HostSize, phase: "host" | "copy") => {
				// Only on the isolate it was read as, with no other upgrade on it: never over a newer placement, and never on
				// one a lost host's fence holds (`sandboxes.fence`), whose loss the upgrade would otherwise hold up.
				const written = await store.updatePlacement(sandboxId, (latest) =>
					latest.tier === "isolate" &&
					latest.hostId === source.hostId &&
					latest.fenced === undefined &&
					(latest.upgrade === undefined || latest.upgrade.operationId === operationId)
						? { ...latest, upgrade: { operationId, target: target.id, phase, size }, updatedAt: clock.now() }
						: undefined,
				);
				if (written === undefined) throw new KantelError("conflict", "Another upgrade of the sandbox is under way");
			};
			// Its own host, where it makes microVMs from its isolates: the files go from its blob store into the microVM
			// there, never through Kantel.
			const own = listed.find(
				(host) => host.id === source.hostId && host.facts?.features?.includes(HOST_FEATURES.isolateUpgrade) === true,
			);
			// From a snapshot on the isolate's own host, only that host can make the microVM: one from before it takes a
			// snapshot in an upgrade can't.
			const pinnedHere = input.from !== undefined && only?.has(source.hostId) === true;
			if (pinnedHere && own?.facts?.features?.includes(HOST_FEATURES.isolateUpgradeFrom) !== true) {
				throw placementError(
					"not_supported",
					"host_unavailable",
					"The isolate's host, where the snapshot is, can't make a microVM from a snapshot in an upgrade; upgrade its kantel-host",
				);
			}
			const here = own === undefined ? undefined : place(request, [candidateOf(own)]);
			if (own !== undefined && here !== undefined && !isRefusal(here)) {
				await intend(own, here.size, "host");
				reserve(own.id, here.size.memoryMiB, here.size.diskGiB);
				let made: HostSandbox | undefined;
				try {
					made = await onHost<HostSandbox>(
						own.id,
						HostMethods.upgrade,
						{ ...paramsFor(here), operationId },
						{ timeoutMs: upgradeTimeoutMs },
						own,
					);
				} catch (error) {
					if (unanswered(error)) {
						// Its host may have done it, whatever became of the answer: asked, never guessed.
						const outcome = await settleWith(sandboxId, operationId).catch(() => undefined);
						if (outcome === undefined) {
							throw upgradeOutcomeUnknown(
								`Host ${own.name} didn't answer the upgrade (${error instanceof Error ? error.message : String(error)}), and can't be asked yet what it did`,
							);
						}
						if (outcome.state === "done") return outcome.upgraded;
						throw new KantelError(
							"unavailable",
							`The upgrade didn't happen: ${outcome.reason ?? "its host rolled it back"}`,
						);
					}
					// The host refused it, and rolled back what it did: the isolate is as it was, placed as it was (as it is now,
					// and only while this upgrade is on it).
					await clearUpgrade(sandboxId, operationId);
					// No room there after all: another host, as when it had none to begin with. Any other failure stands, as does
					// any from a snapshot only this host holds.
					if (!isKantelError(error) || (error.code !== "exhausted" && error.code !== "not_supported")) throw error;
					if (pinnedHere) throw error;
					log(`[hosts] host ${own.id} couldn't upgrade ${sandboxId} itself (${error.message}); moving it`);
				}
				if (made !== undefined) {
					// Its host has replaced the isolate: only recording that is left. A failure here is no refusal, and the
					// placement keeps the upgrade (or has the microVM, if the write landed), so it is settled by its ID.
					try {
						return await commitOnHost(sandboxId, own, here.size, made);
					} catch (error) {
						throw upgradeOutcomeUnknown(
							`Host ${own.name} made the microVM, but it couldn't be recorded yet (${error instanceof Error ? error.message : String(error)})`,
						);
					}
				}
			}
			// Another host makes the microVM, under the same ID while the isolate, held still on its own host
			// (`sandbox.upgrade.freeze`: what was under way ended, nothing written after), stays the placement until the
			// files are in; then the placement moves, and the isolate's removal is owed its host until it is done.
			const others = listed.filter(
				(host) => host.id !== source.hostId && host.facts?.features?.includes(HOST_FEATURES.filesExtract) === true,
			);
			// From a snapshot, only a host that asks the snapshot's guest agent what it can do before the files go in
			// (`guestFeatures`): one from before it would ignore that and `realTarget` both.
			const able =
				input.from === undefined
					? others
					: others.filter((host) => host.facts?.features?.includes(HOST_FEATURES.guestFeatures) === true);
			const chosen = place(request, able.map(candidateOf));
			if (isRefusal(chosen) && able.length < others.length && !isRefusal(place(request, others.map(candidateOf)))) {
				throw placementError(
					"not_supported",
					"host_unavailable",
					"The snapshot's host can't check its guest agent before an upgrade's files go in; upgrade its kantel-host",
				);
			}
			if (isRefusal(chosen) && pinnedHere) {
				throw placementError(
					"exhausted",
					"host_unavailable",
					"The isolate's host, where the snapshot is, has no room for the microVM",
				);
			}
			if (isRefusal(chosen)) {
				// From a snapshot it goes only on the snapshot's host, as a create from it does: that host not being up is why.
				throw placementError(
					"exhausted",
					input.from !== undefined && chosen.code === "no_host" ? "host_unavailable" : chosen.code,
					able.length === 0 && input.from === undefined
						? "No host can make a microVM from this isolate: its own host doesn't run microVMs, and no other that may take it does"
						: chosen.reason,
				);
			}
			const sourceHost = sane((await store.getHost(source.hostId)) ?? ({ id: source.hostId } as HostRecord));
			if (sourceHost.facts?.features?.includes(HOST_FEATURES.isolateFreeze) !== true) {
				throw new KantelError(
					"not_supported",
					"The isolate's host can't hold it still for its files to move to another host; upgrade its kantel-host",
				);
			}
			const target = chosen.host;
			// Before the create is sent: a microVM may be there from then on, whatever becomes of its answer.
			await intend(target, chosen.size, "copy");
			// Kept before the host is read again, as a create's placement is kept only on a host taking sandboxes: a drain
			// written before this read refuses it (and its intent goes, nothing sent yet), and one written after finds the
			// intent, so a move of the drained host waits for it (`holds`).
			// (A retry of the same upgrade keeps the intent it may have acted on: its target is counted already.)
			const taking = source.upgrade === undefined ? await store.getHost(target.id) : target;
			if (!admits(taking, input.poolId)) {
				await store.updatePlacement(sandboxId, (latest) => {
					if (latest.upgrade?.operationId !== operationId || latest.upgrade.target !== target.id) return undefined;
					const { upgrade: _intent, ...rest } = latest;
					return rest;
				});
				throw placementError(
					"unavailable",
					"host_unavailable",
					`The host ${target.name} is draining, or was moved to another pool`,
				);
			}
			reserve(target.id, chosen.size.memoryMiB, chosen.size.diskGiB);
			/** Rolls the copy back: only before the placement is the microVM's, while the isolate is still there. */
			const rollBack = async (error: unknown): Promise<never> => {
				// Anything that stops the rollback short of done (its claim or a check of it failing in the store, as much as
				// a host not answering) leaves the outcome unknown, for the settle to finish: never a failure, which compute
				// would take as the isolate put back.
				const rolled = await rollBackCopy(sandboxId, source.hostId, target.id, operationId).catch(
					() => "unreachable" as const,
				);
				if (rolled === "done") throw error;
				throw upgradeOutcomeUnknown(
					rolled === "unreachable"
						? `The upgrade failed (${error instanceof Error ? error.message : String(error)}) and couldn't be rolled back yet: a host didn't answer`
						: `The upgrade failed (${error instanceof Error ? error.message : String(error)}), and another gateway is settling it`,
				);
			};
			let sandbox: HostSandbox;
			let moved: { readonly files: number; readonly bytes: number };
			try {
				await onHost(
					source.hostId,
					HostMethods.upgradeFreeze,
					{ sandboxId, operationId },
					{ timeoutMs: FREEZE_TIMEOUT_MS },
				);
				// Listed before the microVM is made: too much to move is refused without one.
				const listing = await listWorkspace(sandboxId, source.hostId);
				// From a snapshot, as long as its disk takes to copy, as a create from it.
				sandbox = await onHost<HostSandbox>(
					target.id,
					HostMethods.create,
					paramsFor(chosen),
					input.from === undefined ? undefined : { timeoutMs: DISK_COPY_TIMEOUT_MS },
					target,
				);
				moved = await moveFiles(sandboxId, listing, source.hostId, target.id);
				const linked = await onHost<HostExecResult>(target.id, HostMethods.exec, {
					sandboxId,
					argv: ["sh", "-c", UPGRADE_LINK],
					user: "root",
					timeoutMs: 30_000,
				});
				if (linked.exitCode !== 0) {
					throw new KantelError("unavailable", `/workspace couldn't be linked in the microVM: ${linked.stderr.trim()}`);
				}
			} catch (error) {
				return rollBack(error);
			}
			// The microVM is the sandbox now, owing its isolate's host the isolate's removal. A write that fails may still
			// have landed: read back, the placement says which, and only one that never moved is rolled back.
			let placement: PlacementRecord;
			try {
				placement = await settle(
					{
						...placementOn(sandboxId, target, chosen.size, source, input.owner),
						cleanup: { hostId: source.hostId, operationId },
					},
					sandbox,
					target,
				);
			} catch (error) {
				const read = await store.getPlacement(sandboxId).catch(() => undefined);
				if (read?.tier === "microvm" && read.hostId === target.id) placement = read;
				else if (read?.tier === "isolate" && read.upgrade?.operationId === operationId) return rollBack(error);
				else {
					throw upgradeOutcomeUnknown(
						`The microVM's placement couldn't be recorded (${error instanceof Error ? error.message : String(error)}), nor read back yet`,
					);
				}
			}
			// From here the isolate may be deleted: nothing rolls back. A removal not done, or not recorded, stays owed
			// (`cleanup`), done once its host is back.
			const cleaned = await cleanUpSource(source.hostId, sandboxId).catch((error: unknown) => {
				const why = error instanceof Error ? error.message : String(error);
				log(
					`[hosts] the isolate ${sandboxId}'s removal from ${source.hostId} wasn't recorded (${why}); again once it's back`,
				);
				oweCleanup(source.hostId, sandboxId);
				return undefined;
			});
			return {
				sandbox,
				hostId: target.id,
				placement: cleaned ?? placement,
				nestedVirtualisation: target.facts?.nested ?? false,
				path: "control-plane" as const,
				...moved,
				// The target's as it admitted it, once its intent was written.
				...(taking.poolId === undefined ? {} : { poolId: taking.poolId }),
			};
		},
		async settleUpgrade(sandboxId, operationId) {
			return settleWith(sandboxId, operationId);
		},
	};
}
